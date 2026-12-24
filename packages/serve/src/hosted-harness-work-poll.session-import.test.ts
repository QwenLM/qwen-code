/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_SESSION_IMPORT_FEATURE,
  HOSTED_SESSION_IMPORT_PREFIX,
} from './hosted-harness-contract.js';
import {
  createHostedHarnessLocalDispatch,
  type HostedHarnessLocalDispatch,
} from './hosted-harness-local-dispatch.js';
import {
  attachHostedHarnessWorkPull,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_CAPABILITIES = { v: 1, features: ['hosted_harness_private_v1'] };
const contract = {
  ...createHostedHarnessContract(
    `sha256:${'a'.repeat(64)}`,
    BOOT_ID,
    [],
    'pod-a',
    true,
  ),
  instanceId: 'pod-a',
};

type Reply = { status: number; body: unknown } | undefined;

const servers = new Set<Server>();
const stops = new Set<() => Promise<void>>();

afterEach(async () => {
  await Promise.all([...stops].map((stop) => stop()));
  stops.clear();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function controlPlane(answer: (poll: number) => Reply) {
  const polls: Array<{ body: Record<string, unknown> }> = [];
  const replies: Array<{ target: string; body: Record<string, unknown> }> = [];
  const app = express();
  app.use(express.json());
  app.post('/internal/managed-harness-work/v1/requests/:target', (req, res) => {
    replies.push({
      target: req.params.target,
      body: req.body as Record<string, unknown>,
    });
    res.status(204).end();
  });
  app.post('/internal/managed-harness-work/v1/poll', (req, res) => {
    polls.push({ body: req.body as Record<string, unknown> });
    const reply = answer(polls.length);
    if (reply) res.status(reply.status).json(reply.body);
  });
  return { url: new URL(await listen(app)), polls, replies };
}

function localDispatch(app: express.Express): HostedHarnessLocalDispatch {
  return createHostedHarnessLocalDispatch(app, {
    token: 'harness-secret',
    host: () => '127.0.0.1:0',
  });
}

describe('Hosted Harness work poll session-import slots', () => {
  it('polls with freeImportSlots isolated from freeSlots/turnSlots and dispatches /start asynchronously', async () => {
    const startRequest = {
      requestId: 'imp-req-1',
      tenantId: 'tenant-a',
      sessionId: null,
      placementEpoch: 0,
      method: 'POST',
      path: `${HOSTED_SESSION_IMPORT_PREFIX}/start`,
      headers: {
        'content-type': 'application/json',
        [HOSTED_HARNESS_PROTOCOL_HEADER]: '1',
        [HOSTED_HARNESS_BOOT_ID_HEADER]: BOOT_ID,
      },
      body: Buffer.from(JSON.stringify({ importId: 'imp-1' })).toString(
        'base64',
      ),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [startRequest] } }
        : undefined,
    );

    let remainingImportSlots = 2;
    const received: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`, (req, res) => {
      received.push(req.body);
      remainingImportSlots -= 1;
      res.status(202).json({ accepted: true, importId: 'imp-1' });
    });

    stops.add(
      startHostedHarnessWorkPoll({
        workUrl: java.url,
        dispatch: localDispatch(app),
        token: 'harness-secret',
        contract,
        freeSlots: () => 0,
        preparationSlots: () => 0,
        importSlots: () => remainingImportSlots,
        turnSlots: () => 0,
        owns: () => false,
        stopWriterRenewal: () => {},
        pauseMs: 10,
      }),
    );

    await vi.waitFor(() => expect(received).toEqual([{ importId: 'imp-1' }]));
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(java.polls[0]!.body).toMatchObject({
      freeSlots: 0,
      preparationSlots: 0,
      freeImportSlots: 2,
      turnSlots: 0,
    });
    expect(java.polls[0]!.body['features']).toContain(
      HOSTED_SESSION_IMPORT_FEATURE,
    );
    expect(java.replies[0]).toMatchObject({
      target: 'imp-req-1:reply',
      body: {
        tenantId: 'tenant-a',
        bootId: BOOT_ID,
        status: 202,
        body: Buffer.from(
          JSON.stringify({ accepted: true, importId: 'imp-1' }),
        ).toString('base64'),
      },
    });
    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    expect(java.polls[1]!.body['freeImportSlots']).toBe(1);
  });

  it('answers 503 hosted_session_import_unavailable when local /start dispatch fails', async () => {
    const startRequest = {
      requestId: 'imp-req-fail',
      tenantId: 'tenant-a',
      sessionId: null,
      placementEpoch: 0,
      method: 'POST',
      path: `${HOSTED_SESSION_IMPORT_PREFIX}/start`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [startRequest] } }
        : undefined,
    );

    const app = express();
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`, (req) => {
      req.socket.destroy();
    });

    stops.add(
      startHostedHarnessWorkPoll({
        workUrl: java.url,
        dispatch: localDispatch(app),
        token: 'harness-secret',
        contract,
        freeSlots: () => 0,
        importSlots: () => 2,
        owns: () => false,
        stopWriterRenewal: () => {},
        pauseMs: 10,
      }),
    );

    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(java.replies[0]).toMatchObject({
      target: 'imp-req-fail:reply',
      body: {
        status: 503,
        body: Buffer.from(
          JSON.stringify({ code: 'hosted_session_import_unavailable' }),
        ).toString('base64'),
      },
    });
  });

  it('keeps freeImportSlots independent when a package preparation is unanswered and closes imports on drain', async () => {
    const prepRequest = {
      requestId: 'prep-slow',
      tenantId: 'tenant-a',
      sessionId: null,
      placementEpoch: 0,
      method: 'POST',
      path: '/internal/hosted-harness/v1/managed-packages/linked/preview',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    let finishPrep!: () => void;
    const prepGate = new Promise<void>((resolve) => {
      finishPrep = resolve;
    });
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [prepRequest] } }
        : undefined,
    );

    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post(prepRequest.path, async (_req, res) => {
      await prepGate;
      res.status(200).json({ ok: true });
    });

    let activeImports = 1;
    const closeImports = vi.fn(async () => {
      activeImports = 0;
    });
    const attached = attachHostedHarnessWorkPull({
      app,
      workUrl: java.url,
      instanceId: 'pod-a',
      token: 'harness-secret',
      host: '127.0.0.1',
      getPort: () => 0,
      contract,
      drainTimeoutMs: () => 50,
      ordinary: {
        instanceState: () => 'ACCEPTING',
        suspensionStats: () => ({
          cleanSuspensions: 0,
          revertedAttempts: 0,
          eligibilityFailures: 0,
          blockedTeardowns: 0,
          reconciledGates: 0,
          openBusyRefusals: 0,
          coldOpens: 0,
          coldOpenTotalMs: 0,
          coldOpenStoreMs: 0,
          mcpReadyMs: 0,
          approvalColdOpens: 0,
          approvalColdOpenTotalMs: 0,
          approvalColdOpenStoreMs: 0,
          approvalRecoveryStarts: 0,
          approvalRecoveryStartMs: 0,
          parkRefusals: {},
        }),
        freeClaimSlots: () => 0,
        freeTurnSlots: () => undefined,
        owns: () => false,
        stopWriterRenewal: () => {},
        peekSuspensionReport: () => undefined,
        beginDrain: () => {},
        isDrained: () => true,
      },
      preparation: {
        freeSlots: () => 2,
        activeCount: () => 0,
        close: async () => {},
      },
      sessionImports: {
        freeSlots: () => 2 - activeImports,
        activeCount: () => activeImports,
        close: closeImports,
      },
    });
    stops.add(attached.stopHostedWorkPoll);

    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    // While the slow package preparation is unanswered, preparationSlots drops
    // to 0, while freeImportSlots still advertises its free import capacity.
    expect(java.polls[1]!.body['preparationSlots']).toBe(0);
    expect(java.polls[1]!.body['freeImportSlots']).toBe(1);

    finishPrep();
    await attached.drainHostedHarness();
    expect(closeImports).toHaveBeenCalledTimes(1);
  });
});
