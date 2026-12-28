/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import supertest from 'supertest';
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
import { mountHostedHarnessSubsystem } from './hosted-harness-mount.js';
import {
  attachHostedHarnessWorkPull,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';
import {
  FakeImportBackend,
  makeStartBody,
  sampleMultiTurnJsonl,
} from './hosted-session-import.test-helper.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { createServeApp } from './server.js';

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const DEFAULT_CAPABILITIES = { v: 1, features: ['hosted_harness_private_v1'] };
const contract = {
  ...createHostedHarnessContract(DIGEST, BOOT_ID, [], 'pod-a', true),
  instanceId: 'pod-a',
};

type Reply = { status: number; body: unknown } | undefined;

const servers = new Set<Server>();
const stops = new Set<() => Promise<void>>();
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all([...stops].map((stop) => stop()));
  stops.clear();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function controlPlane(
  answer: (
    poll: number,
    body: Record<string, unknown>,
  ) => Reply | Promise<Reply>,
) {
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
  app.post('/internal/managed-harness-work/v1/poll', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    polls.push({ body });
    const reply = await answer(polls.length, body);
    if (reply && !res.writableEnded) {
      res.status(reply.status).json(reply.body);
    }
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
  it('polls with freeImportSlots isolated from freeSlots/turnSlots, suppresses while unanswered, and dispatches /start asynchronously', async () => {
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
    let releasePoll2!: () => void;
    const poll2Gate = new Promise<void>((resolve) => {
      releasePoll2 = resolve;
    });
    const java = await controlPlane(async (poll, body) => {
      if (poll === 1) {
        return { status: 200, body: { claims: [], requests: [startRequest] } };
      }
      if (poll === 2) {
        await poll2Gate;
        return { status: 200, body: { claims: [], requests: [] } };
      }
      return body['freeImportSlots'] === 1
        ? undefined
        : { status: 200, body: { claims: [], requests: [] } };
    });

    let remainingImportSlots = 2;
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const received: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`, async (req, res) => {
      received.push(req.body);
      await startGate;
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
        preparationSlots: () => 1,
        importSlots: () => remainingImportSlots,
        turnSlots: () => 0,
        owns: () => false,
        stopWriterRenewal: () => {},
        pauseMs: 10,
      }),
    );

    await vi.waitFor(() => expect(received).toEqual([{ importId: 'imp-1' }]));
    // While /start is still gated (unanswered), the poll loop MUST keep running
    // asynchronously, suppressing only freeImportSlots to 0 without affecting preparationSlots.
    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    expect(java.replies).toHaveLength(0);
    expect(java.polls[0]!.body).toMatchObject({
      freeSlots: 0,
      preparationSlots: 1,
      freeImportSlots: 2,
      turnSlots: 0,
    });
    expect(java.polls[0]!.body['features']).toContain(
      HOSTED_SESSION_IMPORT_FEATURE,
    );
    expect(java.polls[1]!.body).toMatchObject({
      preparationSlots: 1,
      freeImportSlots: 0,
    });

    releaseStart();
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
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
    releasePoll2();
    await vi.waitFor(() =>
      expect(
        java.polls.slice(2).some((poll) => poll.body['freeImportSlots'] === 1),
      ).toBe(true),
    );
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

  it('keeps freeImportSlots independent when a package preparation is unanswered and waits for active imports during drain', async () => {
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
    const closeImports = vi.fn(async () => {});
    const attached = attachHostedHarnessWorkPull({
      app,
      workUrl: java.url,
      instanceId: 'pod-a',
      token: 'harness-secret',
      host: '127.0.0.1',
      getPort: () => 0,
      contract,
      drainTimeoutMs: () => 2_000,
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
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));

    // Start drain while an import is still active: drain MUST wait without
    // calling closeImports prematurely, then finish promptly once activeImports
    // naturally reaches 0 well ahead of the 2s deadline.
    let drainSettled = false;
    const draining = attached.drainHostedHarness().then(() => {
      drainSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(drainSettled).toBe(false);
    expect(closeImports).not.toHaveBeenCalled();

    activeImports = 0;
    await draining;
    expect(drainSettled).toBe(true);
    expect(closeImports).toHaveBeenCalledTimes(1);
  });

  it('allows /internal/hosted-session-imports/start through the real hosted-harness createServeApp path wall and completes a polled import', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-hosted-import-app-'));
    tempDirs.push(dir);

    const data = sampleMultiTurnJsonl();
    const backend = new FakeImportBackend(data);
    const polls: Array<Record<string, unknown>> = [];
    const replies: Array<{
      target: string;
      body: { status: number; body: string | null };
    }> = [];
    let dispatched = false;
    let bootId = '';
    let storeBaseUrl = '';

    const controlApp = express();
    controlApp.use(express.json({ limit: '4mb' }));
    controlApp.post('/internal/managed-harness-work/v1/poll', (req, res) => {
      const body = req.body as Record<string, unknown>;
      polls.push(body);
      if (typeof body['bootId'] === 'string') {
        bootId = body['bootId'];
      }
      if (
        !dispatched &&
        body['capabilities'] !== undefined &&
        Number(body['freeImportSlots']) > 0
      ) {
        dispatched = true;
        const startBody = makeStartBody(data, {
          source: {
            internalSourcePath:
              '/internal/managed-session-store/v1/session-imports/imp_019abcdef/source',
            byteLength: data.byteLength,
          },
          store: {
            baseUrl: storeBaseUrl,
            tenantId: 'tenant-a',
            workspaceId: 'ws-a',
            writerId: bootId,
            writerToken: 'w'.repeat(40),
            allowInsecureHttp: true,
            leaseDurationMs: 60_000,
          },
        });
        res.status(200).json({
          claims: [],
          requests: [
            {
              requestId: 'polled-import-1',
              tenantId: 'tenant-a',
              sessionId: null,
              placementEpoch: 0,
              method: 'POST',
              path: `${HOSTED_SESSION_IMPORT_PREFIX}/start`,
              headers: {
                'content-type': 'application/json',
                [HOSTED_HARNESS_PROTOCOL_HEADER]: '1',
                [HOSTED_HARNESS_BOOT_ID_HEADER]: bootId,
              },
              body: Buffer.from(JSON.stringify(startBody)).toString('base64'),
            },
          ],
        });
        return;
      }
      res.status(200).json({ claims: [], requests: [] });
    });
    controlApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        replies.push({
          target: req.params.target,
          body: req.body as { status: number; body: string | null },
        });
        res.status(204).end();
      },
    );
    // Forward all session-import and session-store HTTP requests to FakeImportBackend.
    controlApp.use('/internal/managed-session-store/v1', async (req, res) => {
      const targetUrl = `${storeBaseUrl}${req.originalUrl}`;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key] = value;
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const upstream = await backend.fetch(targetUrl, {
        method: req.method,
        headers,
        ...(hasBody ? { body: JSON.stringify(req.body) } : {}),
      });
      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.send(buf);
    });

    storeBaseUrl = await listen(controlApp);
    vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_URL', storeBaseUrl);
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'pod-real-app');
    vi.stubEnv('QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS', '1500');

    const realApp = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        profile: 'hosted-harness',
        token: 'harness-secret',
        requireAuth: true,
        serveWebShell: false,
        hostedHarnessCapabilityDigest: DIGEST,
      },
      undefined,
      {
        boundWorkspace: dir,
        primaryWorkspaceTrusted: true,
        mountHostedHarnessSubsystem,
      } as never,
    );
    stops.add(() => getServeAppLifecycle(realApp).close());

    // Direct POST without contract headers reaches the contract middleware (426),
    // proving the hosted-harness path wall in server.ts admits the prefix.
    const directMissingHeaders = await supertest(realApp)
      .post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer harness-secret')
      .send({});
    expect(directMissingHeaders.status).toBe(426);

    // Real work-poll local dispatch delivers /start → 202 → batches → seal → :complete.
    await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 5_000 });
    expect(replies[0]).toMatchObject({
      target: 'polled-import-1:reply',
      body: { status: 202 },
    });
    await vi.waitFor(() => expect(backend.completions).toHaveLength(1), {
      timeout: 5_000,
    });
    expect(backend.failures).toHaveLength(0);
    expect(backend.sealCount).toBe(1);
    expect(polls[0]!['features']).toContain(HOSTED_SESSION_IMPORT_FEATURE);
  });
});
