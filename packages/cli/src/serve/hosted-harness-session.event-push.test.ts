/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';

const EPOCH = BOOT_ID.replaceAll('-', '_');
const PLACEMENT = {
  instanceId: 'pod-a',
  bootId: BOOT_ID,
  placementEpoch: 7,
};

async function createSession(
  server: Awaited<ReturnType<typeof app>>,
  options: { placement?: boolean; toolProfile?: string } = {},
) {
  const created = await headers(supertest(server).post('/session'))
    .send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        ...(options.placement ? { writerToken: 'a'.repeat(32) } : {}),
      },
      ...(options.placement ? { harnessPlacement: PLACEMENT } : {}),
      ...(options.toolProfile ? { toolProfile: options.toolProfile } : {}),
    })
    .expect(200);
  return created.body.clientId as string;
}

function push(
  server: Awaited<ReturnType<typeof app>>,
  clientId: string,
  overrides: Record<string, unknown> = {},
) {
  return headers(supertest(server).post(`/session/${SESSION_ID}/events/push`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      turnId: PROMPT_ID,
      promptId: PROMPT_ID,
      eventEpoch: EPOCH,
      afterSequence: 0,
      ...overrides,
    });
}

async function submit(
  server: Awaited<ReturnType<typeof app>>,
  clientId: string,
) {
  const prompt = [{ type: 'text', text: 'hello' }];
  await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    })
    .expect(202);
}

describe('Hosted Harness events push', () => {
  useHostedTextSession();
  it('replays a settled Turn through the existing pusher without ordinary mutation admission', async () => {
    const server = await app();
    const clientId = await createSession(server);
    await submit(server, clientId);
    await vi.waitFor(async () => {
      const transcript = await headers(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(
        (transcript.body.events as Array<{ type: string }>).some(
          (event) => event.type === 'turn_complete',
        ),
      ).toBe(true);
    });
    state.ingestRequests.length = 0;
    state.authorizeOrdinary.mockClear();

    await push(server, clientId).expect(200, { accepted: true });
    await vi.waitFor(() => {
      const events = state.ingestRequests.flatMap(
        (request) => request['events'] as Array<{ type: string }>,
      );
      expect(events.some((event) => event.type === 'turn_complete')).toBe(true);
    });
    expect(state.ingestRequests[0]).toMatchObject({
      eventEpoch: EPOCH,
      turnId: PROMPT_ID,
      promptId: PROMPT_ID,
      afterSequence: 0,
    });
    expect(state.authorizeOrdinary).not.toHaveBeenCalled();

    await push(server, clientId, { eventEpoch: 'wrong' }).expect(409, {
      error: 'hosted_event_epoch_mismatch',
      code: 'hosted_event_epoch_mismatch',
    });
    await push(server, clientId, {
      afterSequence: Number.MAX_SAFE_INTEGER,
    }).expect(400, {
      error: 'invalid_event_cursor',
      code: 'invalid_event_cursor',
    });
    await push(server, clientId, { turnId: '' }).expect(400, {
      error: 'invalid_event_push',
      code: 'invalid_event_push',
    });
    expect(state.authorizeOrdinary).not.toHaveBeenCalled();
  });

  it('admits recovery and cancellation push while the instance is quiescing', async () => {
    const server = await app(false, 'pod-a');
    const clientId = await createSession(server, { placement: true });
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    await submit(server, clientId);
    await vi.waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body.recoveryBlocked).toBe(true);
    });
    await headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({
        expectedBootId: BOOT_ID,
        operationId: '55555555-5555-4555-8555-555555555555',
      })
      .expect(202);
    state.ingestRequests.length = 0;
    state.authorizeOrdinary.mockClear();

    await push(server, clientId).expect(200, { accepted: true });
    await vi.waitFor(() =>
      expect(state.ingestRequests.length).toBeGreaterThan(0),
    );
    expect(state.authorizeOrdinary).not.toHaveBeenCalled();
  });

  it('keeps settled replay resident and replaceable while quiescing', async () => {
    const server = await app(false, 'pod-a');
    const clientId = await createSession(server, { placement: true });
    await submit(server, clientId);
    await vi.waitFor(async () => {
      const transcript = await headers(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(
        (transcript.body.events as Array<{ type: string }>).some(
          (event) => event.type === 'turn_complete',
        ),
      ).toBe(true);
    });
    state.ingestRequests.length = 0;
    await push(server, clientId).expect(200, { accepted: true });

    await headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({
        expectedBootId: BOOT_ID,
        operationId: '55555555-5555-4555-8555-555555555555',
      })
      .expect(202);
    await push(server, clientId).expect(200, { accepted: true });
    const snapshot = await headers(
      supertest(server).get('/internal/hosted-harness/v1/instance'),
    ).expect(200);
    expect(snapshot.body).toMatchObject({
      state: 'QUIESCING',
      counters: { attachedSessions: 1 },
    });
  });

  it('keeps the lifecycle gate closed while an operation owns the Session', async () => {
    const server = await app(true);
    const clientId = await createSession(server, {
      toolProfile: 'hosted-workspace-files/1',
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        lifecycleProtocolVersion: 1,
        lifecycleAuthority: {
          operationId: '66666666-6666-4666-8666-666666666666',
          claimGeneration: 1,
        },
      })
      .expect(200);
    state.ingestRequests.length = 0;

    await push(server, clientId).expect(409, {
      error: 'hosted_lifecycle_operation_active',
      code: 'hosted_lifecycle_operation_active',
    });
    expect(state.ingestRequests).toHaveLength(0);
  });

  it('stops writer renewal only for the tracked placement epoch', async () => {
    const server = await app(false, 'pod-a');
    await createSession(server, { placement: true });
    const registration = (
      server as typeof server & {
        harnessRegistration: {
          stopWriterRenewal: (id: string, placementEpoch: number) => boolean;
        };
      }
    ).harnessRegistration;

    registration.stopWriterRenewal(SESSION_ID, 6);
    expect(state.writerRenewalStops).toBe(0);
    registration.stopWriterRenewal(SESSION_ID, 7);
    expect(state.writerRenewalStops).toBe(1);
  });
});
