/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
import {
  mockApprovalTurn,
  sleep,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';

const TURN_ID = 'turn_waiting';

// The idle delays stay at their defaults, so only the drain can park a Turn.
describe('drain of a Turn that waits for an approval', () => {
  useHostedTextSession();

  beforeEach(() => {
    state.wakeDispatch = true;
    state.suspensionPlacementRelease = true;
    state.actionParking = true;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    return () => {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    };
  });

  async function waitForApproval(server: Server): Promise<string> {
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        toolProfile: 'hosted-workspace-files/1',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
        managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
        harnessPlacement: {
          instanceId: 'pod-a',
          bootId: BOOT_ID,
          placementEpoch: 1,
        },
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        eventDelivery: { mode: 'ingest', turnId: TURN_ID },
      })
      .expect(202);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), {
      timeout: 5000,
    });
    return clientId;
  }

  const drain = (server: Server) =>
    headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({ operationId: randomUUID(), expectedBootId: BOOT_ID })
      .expect(202);

  const expectReleased = (server: Server, clientId: string) =>
    vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );

  it('parks the Turn at once and releases the Session', async () => {
    const server = await app(true, 'pod-a');
    const clientId = await waitForApproval(server);
    await sleep(600);
    expect((await statusOf(server, clientId)).status).toBe(200);

    await drain(server);
    await expectReleased(server, clientId);

    expect(state.ownershipTransitions).toEqual([
      'quiesce',
      'seal',
      'ingest:parked',
      'release',
    ]);
    expect(state.wakeStamps).toEqual([
      expect.objectContaining({
        parkedTurn: expect.objectContaining({ promptId: PROMPT_ID }),
      }),
    ]);
  });

  it('keeps the Turn when the control plane does not park it', async () => {
    state.actionParking = false;
    const server = await app(true, 'pod-a');
    const clientId = await waitForApproval(server);
    await drain(server);
    await sleep(1200);
    expect((await statusOf(server, clientId)).status).toBe(200);
    expect(state.ownershipTransitions).toEqual([]);

    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    await expectReleased(server, clientId);
  });
});
