/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createWorkerGateway } from './gateway-server.js';
import { TERMINAL_LOST_CLOSE_CODE } from './stream-registry.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const tenantId = 'tenant';
const actorId = 'owner';
const connectionId = 'reusable';
const headers = actorHeaders(tenantId, actorId);
const provider = { Authorization: 'Bearer test-provider' };
const capabilities = ['files/1', 'workspace/git/1'];
const offline = {
  status: 503,
  json: { error: { code: 'personal_worker_offline' } },
};

async function setup(offlineGraceMs?: number) {
  let now = 1_800_000_000_000;
  let nextReadDriftMs = 0;
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'test-provider',
    offlineGraceMs,
    sweepIntervalMs: 0,
    now: () => {
      const current = now;
      if (nextReadDriftMs !== 0) {
        now += nextReadDriftMs;
        nextReadDriftMs = 0;
      }
      return current;
    },
  });
  cleanups.push(() => gateway.close());
  const { publicUrl, workerService, streamRegistry, store } = gateway;
  const { nodeId, deviceToken } = workerService.enrollWithToken(
    workerService.createEnrollmentToken(tenantId, actorId),
  );
  const connect = async (
    onRequest?: Parameters<typeof connectSimulatedWorker>[0]['onRequest'],
  ) => {
    const worker = await connectSimulatedWorker({
      publicUrl,
      deviceToken,
      connectionId,
      capabilities,
      onRequest,
    });
    cleanups.push(() => worker.close());
    return worker;
  };
  const node = () => store.findNodeById(tenantId, nodeId)!;
  const management = `${publicUrl}/v1/personal-workers`;
  const probe = () =>
    postJson(
      `${management}/probe-directory`,
      { nodeId, path: '/repo' },
      headers,
    );
  return {
    gateway,
    nodeId,
    connect,
    node,
    management,
    probe,
    auth: { Authorization: `Bearer ${deviceToken}` },
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
    driftClockAfterNextRead: (ms: number) => {
      nextReadDriftMs = ms;
    },
    live: () => streamRegistry.hasActiveStream(tenantId, nodeId),
  };
}

it('expires a silent OPEN socket before a sweep, keeps the lease adoptable and recovers on the same stream', async () => {
  const { gateway, nodeId, connect, node, management, probe, advance, live } =
    await setup();
  const { workerService, providerUrl, proxyOrigin, store } = gateway;
  const runtime = {
    leaseId: 'lease',
    runtimeInstanceId: 'rt',
    runtimeIncarnation: 'inc',
  };
  const worker = await connect(({ kind }) => ({
    status: 200,
    body: JSON.stringify(
      kind === 'REGISTER_STORAGE'
        ? { allowed: true, canonicalRoot: '/repo' }
        : { ...runtime, state: 'alive' },
    ),
  }));
  const workspace = await workerService.registerWorkspace({
    tenantId,
    actorId,
    nodeId,
    path: '/repo',
  });
  const boot = buildJavaProvisionBody({
    ...workspace,
    ...runtime,
    handle: 'handle',
    leaseToken: 'secret',
    leaseEpoch: 1,
    provisionRequestId: 'provision',
  });
  const provision = () => postJson(`${providerUrl}/provision`, boot, provider);
  const git = () =>
    postJson(
      `${providerUrl}/workspace-git`,
      {
        protocolVersion: 1,
        scope: {
          tenantId,
          workspaceId: workspace.workspaceId,
          cwdRelative: '.',
        },
        storage: {
          providerId: workspace.providerId,
          physicalKey: workspace.physicalKey,
          registrationRevision: 1,
          mountRoot: workspace.virtualMountRoot,
        },
        git: { protocolVersion: 1, operation: 'status' },
      },
      provider,
    );
  const observe = (path: string) =>
    postJson(
      `${providerUrl}/${path}`,
      { protocolVersion: 1, handle: 'handle' },
      provider,
    );
  const leaseHeaders = {
    Authorization: 'Bearer secret',
    'X-Qwen-Managed-Lease-Id': 'lease',
    'X-Qwen-Managed-Lease-Epoch': '1',
  };
  advance(45_000);
  expect(workerService.sweepStaleState()).toBe(0);
  expect(live()).toBe(true);
  expect((await provision()).json['state']).toBe('RUNNING');
  advance(1);
  expect(node().onlineState).toBe('ONLINE');
  expect(worker.ws.readyState).toBe(WebSocket.OPEN);
  const nodes = await fetch(`${management}/nodes`, { headers });
  expect(await nodes.json()).toMatchObject({
    nodes: [{ nodeId, online: false, onlineState: 'OFFLINE' }],
  });
  expect(live()).toBe(false);
  expect(await git()).toMatchObject(offline);
  expect(await probe()).toMatchObject(offline);
  expect(await provision()).toMatchObject(offline);
  expect(
    await postJson(
      `${proxyOrigin}/internal/managed-runtime/v2/execute`,
      {},
      leaseHeaders,
    ),
  ).toMatchObject(offline);
  expect(workerService.sweepStaleState()).toBe(1);
  expect(node().onlineState).toBe('OFFLINE');
  expect(await git()).toMatchObject(offline);
  for (const route of ['observe', 'reattach']) {
    expect((await observe(route)).json).toEqual({
      protocolVersion: 1,
      handle: 'handle',
      state: 'UNKNOWN',
    });
  }
  expect(store.findLeaseById('lease')?.state).toBe('RUNNING');
  expect(
    store.findWorkspaceById(tenantId, workspace.workspaceId)?.storageRef,
  ).toBe(workspace.storageRef);
  expect(worker.receivedRequests.map(({ kind }) => kind)).toEqual([
    'REGISTER_STORAGE',
    'PROVISION',
  ]);
  const ack = once(worker.ws, 'message');
  worker.sendFrame({
    type: 'heartbeat',
    connectionId,
    capabilities: ['files/1'],
  });
  await ack;
  expect(live()).toBe(true);
  expect(await git()).toMatchObject({
    status: 409,
    json: { error: { code: 'workspace_git_unsupported' } },
  });
  expect((await observe('reattach')).json).toMatchObject({
    state: 'RUNNING',
    storage: { storageRef: workspace.storageRef },
  });
});

it('does not let a stale socket claim, reply to or fail a same-ID poll request', async () => {
  const { gateway, nodeId, connect, advance, probe, live, auth, node } =
    await setup(100);
  const worker = await connect();
  const message = once(worker.ws, 'message');
  const first = probe();
  await message;
  advance(101);
  const url = `${gateway.publicUrl}/v1/worker/v1`;
  const poll = postJson(
    `${url}/poll`,
    { connectionId, waitMillis: 1000, capabilities: ['files/1'] },
    auth,
  );
  await vi.waitFor(() => expect(node().capabilities).toEqual(['files/1']));
  const second = probe();
  const { json } = await poll;
  expect(json['requests']).toMatchObject([{ kind: 'PROBE_DIR' }]);
  const [{ requestId }] = json['requests'] as [{ requestId: string }];
  expect(worker.receivedRequests).toHaveLength(1);
  expect((await worker.closedPromise).code).toBe(4409);
  expect(
    gateway.relayCoordinator.submitReply(
      tenantId,
      nodeId,
      requestId,
      connectionId,
      { status: 500, headers: {} },
      Symbol('stale'),
    ),
  ).toBe(false);
  expect(live()).toBe(false);
  expect(node().capabilities).toEqual(['files/1']);
  expect(await first).toMatchObject({
    status: 503,
    json: { error: { code: 'personal_worker_stream_replaced' } },
  });
  const reply = await postJson(
    `${url}/requests/${requestId}:reply`,
    { connectionId, status: 200, body: '{"allowed":true}' },
    auth,
  );
  expect(reply.json['accepted']).toBe(true);
  expect(await second).toMatchObject({ status: 200, json: { allowed: true } });
  expect(node().onlineState).toBe('ONLINE');
  advance(101);
  expect(await probe()).toMatchObject(offline);
});

it('rejects new terminal upgrades and closes stale channels when a stream expires or is superseded', async () => {
  const { gateway, nodeId, connect, advance, live } = await setup(100);
  const { workerService, providerUrl, proxyOrigin, streamRegistry } = gateway;
  const runtime = {
    leaseId: 'lease-term',
    runtimeInstanceId: 'rt-term',
    runtimeIncarnation: 'inc-term',
  };
  let closedTerminal = 0;
  const openTerminal = async () =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `${proxyOrigin.replace(/^http/, 'ws')}/internal/managed-runtime/v3/terminal?terminalId=t1`,
        {
          headers: {
            Authorization: 'Bearer secret',
            'X-Qwen-Managed-Lease-Id': 'lease-term',
            'X-Qwen-Managed-Lease-Epoch': '1',
          },
        },
      );
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.close();
        resolve(101);
      });
    });
  const old = await connect(({ kind }) => ({
    status: 200,
    body: JSON.stringify(
      kind === 'REGISTER_STORAGE'
        ? { allowed: true, canonicalRoot: '/repo' }
        : { ...runtime, state: 'alive' },
    ),
  }));
  const workspace = await workerService.registerWorkspace({
    tenantId,
    actorId,
    nodeId,
    path: '/repo',
  });
  await postJson(
    `${providerUrl}/provision`,
    buildJavaProvisionBody({
      ...workspace,
      ...runtime,
      handle: 'term-handle',
      leaseToken: 'secret',
      leaseEpoch: 1,
      provisionRequestId: 'prov-term',
    }),
    provider,
  );
  const channelId = streamRegistry.openTerminalChannel({
    tenantId,
    nodeId,
    runtimeInstanceId: 'rt-term',
    leaseToken: 'secret',
    leaseId: 'lease-term',
    leaseEpoch: 1,
    sessionId: 'sess-1',
    terminalId: 't1',
    listener: {
      onOpened: () => {},
      onText: () => {},
      onBinary: () => {},
      onClosed: () => {
        closedTerminal++;
      },
    },
  });
  expect(channelId).toBeTruthy();
  advance(101);
  expect(live()).toBe(false);
  expect(await openTerminal()).toBe(503);
  expect(old.terminalFrames).toHaveLength(1);
  const next = await connect();
  expect((await old.closedPromise).code).toBe(4409);
  expect(closedTerminal).toBe(1);
  expect(next.terminalFrames).toHaveLength(0);
  expect(streamRegistry.countTerminalChannels(tenantId, nodeId)).toBe(0);
});

it('fences a replaced stream even when the new socket reuses its connectionId', async () => {
  const { gateway, connect, advance, probe, live, node, nodeId } =
    await setup(100);
  const old = await connect();
  const message = once(old.ws, 'message');
  const pending = probe();
  await message;
  advance(101);
  expect(live()).toBe(false);
  const next = await connect(() => ({ status: 200, body: '{}' }));
  expect((await old.closedPromise).code).toBe(4409);
  expect(await pending).toMatchObject({
    status: 503,
    json: { error: { code: 'personal_worker_stream_replaced' } },
  });
  expect(node().onlineState).toBe('ONLINE');
  expect(live()).toBe(true);
  expect((await probe()).status).toBe(200);
  expect(next.receivedRequests).toHaveLength(1);
  advance(101);
  gateway.workerService.revokeNode(tenantId, actorId, nodeId);
  expect((await next.closedPromise).code).toBe(4401);
});

it('evicts a half-open same-ID WSS stream when the worker falls back to HTTPS long-poll before offlineGraceMs expires', async () => {
  const { gateway, nodeId, connect, advance, probe, live, auth, node } =
    await setup(45_000);
  const worker = await connect();
  advance(34_000);
  expect(live()).toBe(true);
  let closedTerminal: [number, string] | null = null;
  const channelId = gateway.streamRegistry.openTerminalChannel({
    tenantId,
    nodeId,
    runtimeInstanceId: 'rt',
    leaseToken: 'secret',
    leaseId: 'lease',
    leaseEpoch: 1,
    sessionId: 'sess',
    terminalId: 'term',
    listener: {
      onOpened: () => {},
      onText: () => {},
      onBinary: () => {},
      onClosed: (code, reason) => {
        closedTerminal = [code, reason];
      },
    },
  });
  expect(channelId).toBeTruthy();
  const url = `${gateway.publicUrl}/v1/worker/v1`;
  const poll = postJson(
    `${url}/poll`,
    { connectionId, waitMillis: 1000, capabilities: ['files/1'] },
    auth,
  );
  await vi.waitFor(() => expect(node().capabilities).toEqual(['files/1']));
  expect((await worker.closedPromise).code).toBe(4409);
  expect(live()).toBe(false);
  expect(closedTerminal).toEqual([TERMINAL_LOST_CLOSE_CODE, 'superseded']);
  expect(gateway.streamRegistry.countTerminalChannels(tenantId, nodeId)).toBe(
    0,
  );
  const req = probe();
  const { json } = await poll;
  expect(json['requests']).toMatchObject([{ kind: 'PROBE_DIR' }]);
  const [{ requestId }] = json['requests'] as [{ requestId: string }];
  expect(worker.receivedRequests).toHaveLength(0);
  const reply = await postJson(
    `${url}/requests/${requestId}:reply`,
    { connectionId, status: 200, body: '{"allowed":true}' },
    auth,
  );
  expect(reply.json['accepted']).toBe(true);
  expect(await req).toMatchObject({ status: 200, json: { allowed: true } });
});

it('does not renew presence or capabilities on a mismatched heartbeat', async () => {
  const { connect, advance, node, live } = await setup(100);
  const worker = await connect();
  const before = node();
  advance(101);
  worker.sendFrame({
    type: 'heartbeat',
    connectionId: 'other',
    capabilities: ['fg-shell/1'],
  });
  expect((await worker.closedPromise).code).toBe(4400);
  expect(live()).toBe(false);
  expect(node().lastHeartbeatAt).toBe(before.lastHeartbeatAt);
  expect(node().capabilities).toEqual(before.capabilities);
});

it('rejects tokenless HTTP replies to WSS-claimed requests while accepting the WSS reply', async () => {
  const { gateway, connect, probe, auth } = await setup();
  const worker = await connect();
  const pending = probe();
  await vi.waitFor(() => expect(worker.receivedRequests).toHaveLength(1));
  const requestId = String(worker.receivedRequests[0]!['requestId']);
  const url = `${gateway.publicUrl}/v1/worker/v1/requests/${requestId}:reply`;
  const rejected = await postJson(
    url,
    { connectionId, status: 500, body: '{}' },
    auth,
  );
  expect(rejected.json['accepted']).toBe(false);
  worker.sendFrame({
    type: 'reply',
    requestId,
    status: 200,
    body: '{"allowed":true}',
  });
  expect(await pending).toMatchObject({
    status: 200,
    json: { allowed: true },
  });
});

it('pauses work admission on a live different-ID WSS stream for poll fallback without closing it', async () => {
  const { gateway, connect, advance, probe, auth, node, live } =
    await setup(45_000);
  const worker = await connect();
  advance(10_000);
  expect(live()).toBe(true);
  const url = `${gateway.publicUrl}/v1/worker/v1`;
  const poll = postJson(
    `${url}/poll`,
    {
      connectionId: 'new-connection',
      waitMillis: 1000,
      capabilities: ['files/1'],
    },
    auth,
  );
  await vi.waitFor(() =>
    expect(node().activeConnectionId).toBe('new-connection'),
  );
  expect(worker.ws.readyState).toBe(WebSocket.OPEN);
  expect(live()).toBe(false);
  const req = probe();
  void req.catch(() => {});
  const { json } = await poll;
  expect(json['requests']).toMatchObject([{ kind: 'PROBE_DIR' }]);
  const [{ requestId }] = json['requests'] as [{ requestId: string }];
  expect(worker.receivedRequests).toHaveLength(0);
  const reply = await postJson(
    `${url}/requests/${requestId}:reply`,
    {
      connectionId: 'new-connection',
      status: 200,
      body: '{"allowed":true}',
    },
    auth,
  );
  expect(reply.json['accepted']).toBe(true);
  expect(await req).toMatchObject({ status: 200, json: { allowed: true } });
  const ack = once(worker.ws, 'message');
  worker.sendFrame({ type: 'heartbeat', connectionId, capabilities });
  await ack;
  expect(live()).toBe(true);
  const next = probe();
  void next.catch(() => {});
  await vi.waitFor(() => expect(worker.receivedRequests).toHaveLength(1));
  worker.sendFrame({
    type: 'reply',
    requestId: worker.receivedRequests[0]!['requestId'],
    status: 200,
    body: '{"allowed":true}',
  });
  expect(await next).toMatchObject({
    status: 200,
    json: { allowed: true },
  });
});

it('uses the persisted heartbeat timestamp for stream liveness, terminal admission, and poll takeover', async () => {
  const {
    gateway,
    nodeId,
    connect,
    node,
    probe,
    auth,
    setNow,
    driftClockAfterNextRead,
    live,
  } = await setup(45_000);
  const worker = await connect();
  driftClockAfterNextRead(1);
  const ack = once(worker.ws, 'message');
  worker.sendFrame({ type: 'heartbeat', connectionId, capabilities });
  await ack;
  const persisted = node().lastHeartbeatAt;
  expect(persisted).toBe(1_800_000_000_000);
  setNow(persisted + 45_000);
  expect(live()).toBe(true);
  expect(
    gateway.streamRegistry.openTerminalChannel({
      tenantId,
      nodeId,
      runtimeInstanceId: 'rt',
      leaseToken: 'secret',
      leaseId: 'lease',
      leaseEpoch: 1,
      sessionId: 'sess',
      terminalId: 'term',
      listener: {
        onOpened: () => {},
        onText: () => {},
        onBinary: () => {},
        onClosed: () => {},
      },
    }),
  ).toBeTruthy();
  setNow(persisted + 45_001);
  expect(live()).toBe(false);
  expect(
    gateway.streamRegistry.openTerminalChannel({
      tenantId,
      nodeId,
      runtimeInstanceId: 'rt',
      leaseToken: 'secret',
      leaseId: 'lease',
      leaseEpoch: 1,
      sessionId: 'sess',
      terminalId: 'term-2',
      listener: {
        onOpened: () => {},
        onText: () => {},
        onBinary: () => {},
        onClosed: () => {},
      },
    }),
  ).toBeNull();
  const url = `${gateway.publicUrl}/v1/worker/v1`;
  const poll = postJson(
    `${url}/poll`,
    {
      connectionId: 'other-connection',
      waitMillis: 1000,
      capabilities: ['files/1'],
    },
    auth,
  );
  await vi.waitFor(() =>
    expect(node().activeConnectionId).toBe('other-connection'),
  );
  expect((await worker.closedPromise).code).toBe(4409);
  expect(gateway.streamRegistry.countTerminalChannels(tenantId, nodeId)).toBe(
    0,
  );
  const req = probe();
  const { json } = await poll;
  expect(json['requests']).toMatchObject([{ kind: 'PROBE_DIR' }]);
  const [{ requestId }] = json['requests'] as [{ requestId: string }];
  const reply = await postJson(
    `${url}/requests/${requestId}:reply`,
    {
      connectionId: 'other-connection',
      status: 200,
      body: '{"allowed":true}',
    },
    auth,
  );
  expect(reply.json['accepted']).toBe(true);
  expect(await req).toMatchObject({ status: 200, json: { allowed: true } });
  expect(worker.receivedRequests).toHaveLength(0);
});

it.each([
  { operation: 'status', sweep: false, takeover: false },
  { operation: 'diff', sweep: true, takeover: false },
  { operation: 'status', sweep: false, takeover: true },
  { operation: 'diff', sweep: true, takeover: true },
] as const)(
  'checks the Git $operation owner after expiry (sweep=$sweep, takeover=$takeover)',
  async ({ operation, sweep, takeover }) => {
    const { gateway, nodeId, connect, node, probe, advance, auth } =
      await setup(100);
    const { workerService } = gateway;
    let releaseGit!: (reply: Record<string, unknown>) => void;
    const gitGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseGit = resolve;
    });
    const worker = await connect((req) => {
      if (req['kind'] === 'REGISTER_STORAGE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: '/repo',
            markerId: 'marker',
          }),
        };
      }
      if (req['kind'] === 'WORKSPACE_GIT') {
        return gitGate;
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      };
    });
    const workspace = await workerService.registerWorkspace({
      tenantId,
      actorId,
      nodeId,
      path: '/repo',
    });
    expect(workspace.markerId).toBe('marker');
    const gitRequest = workerService.workspaceGit(
      tenantId,
      actorId,
      workspace.workspaceId,
      operation,
    );
    await vi.waitFor(() =>
      expect(
        worker.receivedRequests.filter(
          (req) => req['kind'] === 'WORKSPACE_GIT',
        ),
      ).toHaveLength(1),
    );
    if (takeover) {
      const poll = await postJson(
        `${gateway.publicUrl}/v1/worker/v1/poll`,
        { connectionId: 'other', waitMillis: 0 },
        auth,
      );
      expect(poll.status).toBe(200);
      expect(node().activeConnectionId).toBe('other');
    }
    advance(101);
    if (sweep) {
      expect(workerService.sweepStaleState()).toBe(1);
      expect(node().onlineState).toBe('OFFLINE');
    }
    releaseGit({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        branch: 'main',
        changed: 2,
        ...(operation === 'diff' ? { diff: 'patch' } : {}),
      }),
    });
    if (takeover) {
      await expect(gitRequest).rejects.toMatchObject({
        status: 409,
        code: 'workspace_changed',
      });
    } else {
      expect(await gitRequest).toEqual(
        operation === 'diff'
          ? { branch: 'main', changed: 2, diff: 'patch' }
          : { branch: 'main', changed: 2 },
      );
    }
    expect(await probe()).toMatchObject(offline);
    await expect(
      workerService.workspaceGit(
        tenantId,
        actorId,
        workspace.workspaceId,
        operation,
      ),
    ).rejects.toMatchObject({ status: 503, code: 'personal_worker_offline' });
  },
);
