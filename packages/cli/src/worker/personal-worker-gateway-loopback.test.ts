/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from '@qwen-code/serve/managed-workspace-activation.js';
import { computeManagedContextDigest } from '@qwen-code/serve/managed-workspace-binding.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PersonalWorkerAgent,
  type RelayedWorkerReply,
  type RelayedWorkerRequest,
} from './personal-worker-agent.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';

type MockGatewayHarness = Awaited<ReturnType<typeof startMockWorkerGateway>>;

const harnesses: Array<{ close(): Promise<void> }> = [];
const agents: PersonalWorkerAgent[] = [];
const tempDirs: string[] = [];
const originalTmpdir = process.env['TMPDIR'];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const agent of agents.splice(0)) {
    await agent.stop().catch(() => {});
  }
  for (const harness of harnesses.splice(0)) {
    await harness.close().catch(() => {});
  }
  if (originalTmpdir === undefined) {
    delete process.env['TMPDIR'];
  } else {
    process.env['TMPDIR'] = originalTmpdir;
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function startMockWorkerGateway(options?: {
  expectedToken?: string;
  rejectWs?: boolean;
  nodeId?: string;
}) {
  const nodeId = options?.nodeId ?? 'pw_node_1';
  const expectedToken =
    options?.expectedToken ?? `qpw_test_${randomUUID().replaceAll('-', '')}`;
  const rejectWs = options?.rejectWs === true;
  let activeWs: WebSocket | null = null;
  let welcomeCount = 0;
  const welcomeWaiters: Array<{ target: number; resolve: () => void }> = [];
  const hellos: Array<Record<string, unknown>> = [];
  const pendingReplies = new Map<
    string,
    { resolve: (reply: RelayedWorkerReply) => void }
  >();
  const queuedLongPoll: RelayedWorkerRequest[] = [];
  let longPollWaiter: (() => void) | undefined;
  const terminalChannels = new Map<
    string,
    {
      opened: boolean;
      output: string;
      closed?: { code: number; reason: string };
      openedResolve?: () => void;
      closedResolve?: (info: { code: number; reason: string }) => void;
      outputWaiters: Array<{ marker: string; resolve: (buf: string) => void }>;
    }
  >();

  const resolveReply = (reqId: string, body: Record<string, unknown>) => {
    const pending = pendingReplies.get(reqId);
    if (!pending) return;
    pendingReplies.delete(reqId);
    pending.resolve({
      connectionId: String(body['connectionId'] ?? ''),
      status: Number(body['status'] ?? 200),
      headers: (body['headers'] as Record<string, string>) ?? {},
      ...(typeof body['body'] === 'string' ? { body: body['body'] } : {}),
      ...(typeof body['errorCode'] === 'string'
        ? { errorCode: body['errorCode'] }
        : {}),
    });
  };

  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw
        ? (JSON.parse(raw) as Record<string, unknown>)
        : ({} as Record<string, unknown>);
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.headers['authorization'] !== `Bearer ${expectedToken}`) {
        json(401, { code: 'worker_token_invalid' });
        return;
      }
      if (url.pathname === '/v1/worker/v1/poll') {
        const respond = () =>
          json(200, {
            nodeId: 'pw_node_1',
            requests: queuedLongPoll.splice(0, 4),
          });
        if (queuedLongPoll.length > 0) {
          respond();
          return;
        }
        const timer = setTimeout(() => {
          longPollWaiter = undefined;
          if (!res.writableEnded) respond();
        }, 200);
        longPollWaiter = () => {
          clearTimeout(timer);
          longPollWaiter = undefined;
          if (!res.writableEnded) respond();
        };
        return;
      }
      if (
        url.pathname.startsWith('/v1/worker/v1/requests/') &&
        url.pathname.endsWith(':reply')
      ) {
        const reqId = decodeURIComponent(
          url.pathname.slice(
            '/v1/worker/v1/requests/'.length,
            -':reply'.length,
          ),
        );
        resolveReply(reqId, body);
        json(200, { accepted: true, requestId: reqId });
        return;
      }
      json(404, { code: 'not_found' });
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (rejectWs || url.pathname !== '/v1/worker/v1/stream') {
      socket.write(
        `HTTP/1.1 ${rejectWs ? '502 Bad Gateway' : '404 Not Found'}\r\nContent-Length: 0\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
    if (req.headers['authorization'] !== `Bearer ${expectedToken}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.close(4409, 'worker_connection_replaced');
      }
      activeWs = ws;
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString('utf8')) as Record<
          string,
          unknown
        >;
        const type = frame['type'];
        if (type === 'hello') {
          hellos.push(frame);
          ws.send(
            JSON.stringify({
              type: 'welcome',
              nodeId,
              connectionId: frame['connectionId'],
              tokenGeneration: 1,
            }),
          );
          welcomeCount += 1;
          for (let i = welcomeWaiters.length - 1; i >= 0; i--) {
            if (welcomeCount >= welcomeWaiters[i]!.target) {
              welcomeWaiters.splice(i, 1)[0]!.resolve();
            }
          }
          return;
        }
        if (type === 'heartbeat') {
          ws.send(JSON.stringify({ type: 'heartbeat.ack', now: Date.now() }));
          return;
        }
        if (type === 'reply') {
          resolveReply(String(frame['requestId'] ?? ''), frame);
          return;
        }
        const ch = terminalChannels.get(String(frame['channelId'] ?? ''));
        if (!ch) return;
        if (type === 'terminal.opened') {
          ch.opened = true;
          ch.openedResolve?.();
        } else if (
          type === 'terminal.data' &&
          typeof frame['data'] === 'string'
        ) {
          ch.output +=
            frame['encoding'] === 'base64'
              ? Buffer.from(frame['data'], 'base64').toString('utf8')
              : frame['data'];
          for (let i = ch.outputWaiters.length - 1; i >= 0; i--) {
            if (ch.output.includes(ch.outputWaiters[i]!.marker)) {
              ch.outputWaiters.splice(i, 1)[0]!.resolve(ch.output);
            }
          }
        } else if (type === 'terminal.closed') {
          ch.closed = {
            code: Number(frame['code'] ?? 4003),
            reason: String(frame['reason'] ?? ''),
          };
          ch.closedResolve?.(ch.closed);
        }
      });
      ws.on('close', () => {
        if (activeWs === ws) activeWs = null;
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const withTimeout = <T>(
    label: string,
    ms: number,
    register: (resolve: (value: T) => void) => void,
    onTimeout?: () => void,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        onTimeout?.();
        reject(new Error(`${label} timed out`));
      }, ms);
      register((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });

  const waitReply = (requestId: string, label: string) =>
    withTimeout<RelayedWorkerReply>(
      `${label} ${requestId}`,
      15_000,
      (resolve) => pendingReplies.set(requestId, { resolve }),
      () => pendingReplies.delete(requestId),
    );

  const harness = {
    baseUrl: `http://127.0.0.1:${port}`,
    expectedToken,
    hellos,
    waitForWelcome: (target = 1) =>
      welcomeCount >= target
        ? Promise.resolve()
        : withTimeout<void>(`welcome #${target}`, 10_000, (resolve) =>
            welcomeWaiters.push({ target, resolve: () => resolve(undefined) }),
          ),
    sendRequestOverWs(req: RelayedWorkerRequest) {
      if (!activeWs || activeWs.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('No active worker WS connection'));
      }
      const pending = waitReply(req.requestId, 'WS request');
      activeWs.send(JSON.stringify({ type: 'request', request: req }));
      return pending;
    },
    queueLongPollRequest(req: RelayedWorkerRequest) {
      const pending = waitReply(req.requestId, 'Long-poll request');
      queuedLongPoll.push(req);
      longPollWaiter?.();
      return pending;
    },
    openTerminalOverWs(params: {
      channelId: string;
      runtimeInstanceId: string;
      leaseToken: string;
      leaseId: string;
      leaseEpoch: number;
      sessionId: string;
      terminalId: string;
      cwd?: string;
      replay?: string;
    }) {
      const ch = {
        opened: false,
        output: '',
        outputWaiters: [] as Array<{
          marker: string;
          resolve: (buf: string) => void;
        }>,
        openedResolve: undefined as (() => void) | undefined,
        closedResolve: undefined as
          | ((info: { code: number; reason: string }) => void)
          | undefined,
        closed: undefined as { code: number; reason: string } | undefined,
      };
      terminalChannels.set(params.channelId, ch);
      activeWs?.send(JSON.stringify({ type: 'terminal.open', ...params }));
      return {
        sendText: (data: string) =>
          activeWs?.send(
            JSON.stringify({
              type: 'terminal.data',
              channelId: params.channelId,
              encoding: 'utf8',
              data,
            }),
          ),
        closeChannel: () =>
          activeWs?.send(
            JSON.stringify({
              type: 'terminal.close',
              channelId: params.channelId,
              code: 1000,
              reason: 'client_done',
            }),
          ),
        waitForOpened: () =>
          ch.opened
            ? Promise.resolve()
            : withTimeout<void>('terminal.opened', 10_000, (resolve) => {
                ch.openedResolve = () => resolve(undefined);
              }),
        waitForOutput: (marker: string) =>
          ch.output.includes(marker)
            ? Promise.resolve(ch.output)
            : withTimeout<string>(`terminal "${marker}"`, 10_000, (resolve) =>
                ch.outputWaiters.push({ marker, resolve }),
              ),
        waitForClosed: () =>
          ch.closed
            ? Promise.resolve(ch.closed)
            : withTimeout<{ code: number; reason: string }>(
                'terminal.closed',
                10_000,
                (resolve) => {
                  ch.closedResolve = resolve;
                },
              ),
      };
    },
    forceDropWs(code = 1011, reason = 'simulated_drop') {
      activeWs?.close(code, reason);
    },
    async close() {
      activeWs?.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
  harnesses.push(harness);
  return harness;
}

function makeBootDocument(
  mountRoot: string,
  overrides?: Record<string, unknown>,
) {
  return {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: `rt-pw-${randomUUID().slice(0, 8)}`,
    runtimeIncarnation: `inc-pw-${randomUUID().slice(0, 8)}`,
    leaseId: `lease-pw-${randomUUID().slice(0, 8)}`,
    provisionRequestId: `prov-pw-${randomUUID().slice(0, 8)}`,
    epoch: 1,
    token: 'k'.repeat(43),
    tenantId: 'tenant-personal',
    workspaceId: 'pw_ws_1',
    workspaceGeneration: '1',
    storageId: 'pw_ws_1',
    mountRoot,
    capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
    isolationClass: 'session',
    ...overrides,
  };
}

function makeRuntimeHeaders(boot: ReturnType<typeof makeBootDocument>) {
  return {
    authorization: `Bearer ${boot.token}`,
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': boot.leaseId,
    'x-qwen-managed-lease-epoch': String(boot.epoch),
    'x-qwen-personal-runtime-instance': boot.runtimeInstanceId,
  };
}

function wsPost(
  gateway: MockGatewayHarness,
  kind: RelayedWorkerRequest['kind'],
  routePath: string,
  payload: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json' },
  method = 'POST',
): Promise<RelayedWorkerReply> {
  return gateway.sendRequestOverWs({
    requestId: `req-${randomUUID().slice(0, 8)}`,
    kind,
    method,
    path: routePath,
    headers,
    body: JSON.stringify(payload),
  });
}

async function installAndActivate(
  gateway: MockGatewayHarness,
  boot: ReturnType<typeof makeBootDocument>,
  rtHeaders: Record<string, string>,
  sessionId: string,
  cwdRelative = '.',
): Promise<void> {
  const binding = {
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    workspaceGeneration: boot.workspaceGeneration,
    storageId: boot.storageId,
    cwdRelative,
    contextRevision: '1',
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
  };
  const contextDigest = computeManagedContextDigest(binding);
  expect(
    (
      await wsPost(
        gateway,
        'RUNTIME_HTTP',
        '/internal/managed-runtime/v3/context',
        {
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          operationId: `install-${sessionId}`,
          sessionId,
          binding,
          contextDigest,
        },
        rtHeaders,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await wsPost(
        gateway,
        'RUNTIME_HTTP',
        WORKSPACE_ACTIVATION_ROUTE.path,
        {
          protocolVersion: 1,
          sessionId,
          contextDigest,
          contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
          profile: WORKSPACE_EXECUTION_PROFILE,
          operation: 'activate',
        },
        rtHeaders,
      )
    ).status,
  ).toBe(200);
}

async function execTool(
  gateway: MockGatewayHarness,
  rtHeaders: Record<string, string>,
  sessionId: string,
  callId: string,
  toolName: string,
  input: Record<string, string>,
) {
  const reference = {
    sessionId,
    promptId: 'p1',
    callId,
    argsDigest: managedToolDigest(input),
  };
  const reply = await wsPost(
    gateway,
    'RUNTIME_HTTP',
    '/internal/managed-runtime/v2/execute',
    { protocolVersion: 2, reference, toolName, input },
    rtHeaders,
  );
  return { reference, reply };
}

describe('PersonalWorkerAgent real loopback worker-gateway integration', () => {
  it('lists only immediate allowed child directories and keeps denied paths opaque', async () => {
    const root = await makeTempDir('qwen-pw-list-root-');
    const outside = await makeTempDir('qwen-pw-list-outside-');
    const inside = path.join(root, 'inside');
    await fs.mkdir(inside);
    await fs.mkdir(path.join(inside, 'grandchild'));
    await fs.writeFile(path.join(root, 'README.md'), 'ignore me');
    await fs.mkdir(path.join(root, 'repo '));
    if (process.platform !== 'win32') {
      await fs.symlink(outside, path.join(root, 'escape'));
      await fs.mkdir(path.join(root, 'bad\\name'));
      await fs.symlink(inside, path.join(root, 'bad\nlink'));
    }

    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'pw_node_list',
        deviceToken: 'token',
        displayName: 'List Laptop',
        allowedRoots: [root],
        allowShell: false,
      },
      clientVersion: '0.31.0',
    });
    agents.push(agent);
    expect(agent.capabilities()).toContain('files/list-dir/1');

    const list = (targetPath: string) =>
      agent.handleRequest({
        requestId: randomUUID(),
        kind: 'LIST_DIR',
        method: 'POST',
        path: '/list-directory',
        headers: {},
        body: JSON.stringify({ path: targetPath }),
      });

    const allowed = await list(root);
    expect(allowed.status).toBe(200);
    const allowedBody = JSON.parse(allowed.body!);
    expect(allowedBody).toEqual({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: root,
      diskFreeBytes: expect.any(Number),
      directories: [{ name: 'inside', canonicalPath: inside }],
      truncated: false,
    });

    const outsideExisting = await list(outside);
    const outsideMissing = await list(`${outside}-missing`);
    expect(outsideExisting.body).toBe(outsideMissing.body);
    expect(JSON.parse(outsideExisting.body!)).toEqual({
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
      directories: [],
      truncated: false,
    });
  });

  it('caps directory listing results at 256 entries', async () => {
    const root = await makeTempDir('qwen-pw-list-cap-');
    await Promise.all(
      Array.from({ length: 257 }, (_, index) =>
        fs.mkdir(path.join(root, `child-${String(index).padStart(3, '0')}`)),
      ),
    );
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:1',
        nodeId: 'pw_node_list_cap',
        deviceToken: 'token',
        displayName: 'List Cap Laptop',
        allowedRoots: [root],
        allowShell: false,
      },
      clientVersion: '0.31.0',
    });
    agents.push(agent);

    const reply = await agent.handleRequest({
      requestId: randomUUID(),
      kind: 'LIST_DIR',
      method: 'POST',
      path: '/list-directory',
      headers: {},
      body: JSON.stringify({ path: root }),
    });
    const body = JSON.parse(reply.body!);
    expect(reply.status).toBe(200);
    expect(body.directories).toHaveLength(256);
    expect(body.truncated).toBe(true);
  });

  it('reports only session files leases over managed IPC even with shell enabled', async () => {
    const gateway = await startMockWorkerGateway();
    const workspace = await makeTempDir('qwen-pw-ipc-');
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: gateway.baseUrl,
        nodeId: 'pw_node_1',
        deviceToken: gateway.expectedToken,
        displayName: 'IPC',
        allowedRoots: [workspace],
        allowShell: true,
      },
      clientVersion: '0.31.0',
    });
    const send = vi.fn();
    const ipc = new EventEmitter();
    vi.stubEnv('QWEN_MANAGED_WORKER_IPC', '1');
    vi.stubGlobal(
      'process',
      Object.create(process, {
        connected: { value: true },
        send: { value: send },
        on: { value: ipc.on.bind(ipc) },
        off: { value: ipc.off.bind(ipc) },
      }),
    );
    const running = agent.start();
    const files = makeBootDocument(workspace, {
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    try {
      await gateway.waitForWelcome(1);
      for (const boot of [files, makeBootDocument(workspace)]) {
        expect(
          (
            await wsPost(gateway, 'PROVISION', '/provision', {
              canonicalRoot: workspace,
              boot,
            })
          ).status,
        ).toBe(200);
      }
      ipc.emit('message', 'worker.listFiles');
      expect(send.mock.lastCall?.[0]).toEqual({
        type: 'worker.files',
        leases: [
          {
            storageId: files.storageId,
            leaseId: files.leaseId,
            runtimeInstanceId: files.runtimeInstanceId,
          },
        ],
      });
    } finally {
      await agent.stop();
      await running;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    expect(ipc.listenerCount('message')).toBe(0);
  });

  it('runs full WSS lifecycle: externalStorage provision, file R/W, live PTY terminal, reconnect, cross-agent 4409 takeover + publication:stop-drained auto-retirement', async () => {
    vi.stubEnv('SHELL', undefined);
    const gateway = await startMockWorkerGateway();
    const workspace = await makeTempDir('qwen-pw-e2e-ws-');
    const outside = await makeTempDir('qwen-pw-e2e-out-');
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: gateway.baseUrl,
      nodeId: 'pw_node_1',
      deviceToken: gateway.expectedToken,
      displayName: 'E2E Laptop',
      allowedRoots: [workspace],
      allowShell: true,
    };
    const agent = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
      initialReconnectDelayMs: 50,
      maxReconnectDelayMs: 150,
      heartbeatIntervalMs: 5_000,
      drainedRuntimeRetireMs: 150,
    });
    agents.push(agent);

    const abort = new AbortController();
    const runPromise = agent.start(abort.signal);
    await gateway.waitForWelcome(1);
    expect(gateway.hellos[0]?.['allowedRoots']).toEqual([workspace]);

    // 1. PROBE_DIR & REGISTER_STORAGE
    const probe = await wsPost(gateway, 'PROBE_DIR', '/probe-directory', {
      path: workspace,
    });
    expect(probe.status).toBe(200);
    expect(JSON.parse(probe.body!)).toMatchObject({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: workspace,
      diskFreeBytes: expect.any(Number),
    });

    const register = await wsPost(
      gateway,
      'REGISTER_STORAGE',
      '/register-storage',
      { path: workspace, displayName: 'Repo' },
    );
    expect(register.status).toBe(200);
    const { markerId } = await workspaceIdentity(workspace);
    expect(JSON.parse(register.body!)).toMatchObject({
      allowed: true,
      canonicalRoot: workspace,
      markerId,
    });
    const again = await wsPost(
      gateway,
      'REGISTER_STORAGE',
      '/register-storage',
      { path: workspace },
    );
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body!).markerId).toBe(markerId);

    // 2. PROVISION with externalStorage (scoped per-test TMPDIR for hermetic spool assertion)
    const spoolRoot = await makeTempDir('qwen-pw-spool-');
    process.env['TMPDIR'] = spoolRoot;
    const spoolsBefore = new Set(
      (await fs.readdir(spoolRoot)).filter((n) =>
        n.startsWith('qwen-managed-external-pub-'),
      ),
    );
    const boot = makeBootDocument(workspace);
    const externalStorage = {
      kind: 'external',
      physicalKey: 'pk-e2e-1',
      aliasPath: '/personal/pw_ws_1',
      mountRoot: '/personal/pw_ws_1',
      registrationRevision: 1,
    };
    const prov = await wsPost(gateway, 'PROVISION', '/provision', {
      canonicalRoot: workspace,
      boot,
      externalStorage,
    });
    expect(prov.status).toBe(200);
    const createdSpools = (await fs.readdir(spoolRoot)).filter(
      (n) => n.startsWith('qwen-managed-external-pub-') && !spoolsBefore.has(n),
    );
    expect(createdSpools).toHaveLength(1);
    const ready = JSON.parse(prov.body!) as {
      runtimeInstanceId: string;
      publication?: { url: string; paths: string[] };
    };
    expect(ready.runtimeInstanceId).toBe(boot.runtimeInstanceId);
    const expectedPublicationPaths = [
      '/internal/managed-runtime/v2/publication:begin',
      '/internal/managed-runtime/v2/publication:read',
      '/internal/managed-runtime/v2/publication:renew',
      '/internal/managed-runtime/v2/publication:ack',
      '/internal/managed-runtime/v2/publication:discard',
      '/internal/managed-runtime/v2/publication:stop-drained',
    ];
    expect(ready.publication?.paths).toEqual(expectedPublicationPaths);
    expect(EXTERNAL_PUBLICATION_ROUTES.map((r) => r.path)).toEqual(
      expectedPublicationPaths,
    );
    for (const p of expectedPublicationPaths) {
      expect(PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(p)).toBe(true);
    }

    // 3. File write/read + acknowledge over RUNTIME_HTTP
    const rtHeaders = makeRuntimeHeaders(boot);
    const sessionId = 'sess-e2e-1';
    const subdir = 'project';
    const project = path.join(workspace, subdir);
    await fs.mkdir(project);
    await installAndActivate(gateway, boot, rtHeaders, sessionId, subdir);

    const { reference: writeRef, reply: writeReply } = await execTool(
      gateway,
      rtHeaders,
      sessionId,
      'call-write',
      'write_file',
      { file_path: 'demo.txt', content: 'hello-through-gateway' },
    );
    expect(writeReply.status).toBe(200);
    expect(await fs.readFile(path.join(project, 'demo.txt'), 'utf8')).toBe(
      'hello-through-gateway',
    );

    const { reference: readRef, reply: readReply } = await execTool(
      gateway,
      rtHeaders,
      sessionId,
      'call-read',
      'read_file',
      { file_path: 'demo.txt' },
    );
    expect(readReply.status).toBe(200);
    expect(readReply.body).toContain('hello-through-gateway');

    for (const ref of [writeRef, readRef]) {
      expect(
        (
          await wsPost(
            gateway,
            'RUNTIME_HTTP',
            '/internal/managed-runtime/v2/acknowledge',
            { protocolVersion: 2, reference: ref },
            rtHeaders,
          )
        ).status,
      ).toBe(200);
    }

    // 4. Interactive PTY terminal (cwd=sessionId) + out-of-scope cwd rejection
    if (process.platform !== 'win32') {
      const badTerm = gateway.openTerminalOverWs({
        channelId: 'ch-bad-cwd',
        runtimeInstanceId: boot.runtimeInstanceId,
        leaseToken: boot.token,
        leaseId: boot.leaseId,
        leaseEpoch: boot.epoch,
        sessionId,
        terminalId: 'term-bad',
        cwd: outside,
      });
      expect(await badTerm.waitForClosed()).toMatchObject({
        code: 4003,
        reason: 'cwd_out_of_scope',
      });

      const terminal = {
        runtimeInstanceId: boot.runtimeInstanceId,
        leaseToken: boot.token,
        leaseId: boot.leaseId,
        leaseEpoch: boot.epoch,
        sessionId,
        terminalId: 'term-live-1',
        cwd: workspace,
      };
      const unbound = gateway.openTerminalOverWs({
        ...terminal,
        channelId: 'ch-unbound',
      });
      expect(await unbound.waitForClosed()).toEqual({
        code: 4003,
        reason: 'local_terminal_http_409',
      });

      // TerminalHolds.admit: terminal- + SHA-256('sess-e2e-1:term-live-1').
      const ttySessionId =
        'terminal-3060646d1d1329376e46061575c351ab6ea690d2a1f1a9fb8f1f3206e4f0d6fd';
      await installAndActivate(gateway, boot, rtHeaders, ttySessionId, subdir);
      const term = gateway.openTerminalOverWs({
        ...terminal,
        channelId: 'ch-live-1',
      });
      await term.waitForOpened();
      const marker = `personal-pty-ok=${project};`;
      term.sendText(`printf 'personal-pty-ok=%s;\\n' "$(pwd -P)"\r`);
      expect(await term.waitForOutput(marker)).toContain(marker);
      term.closeChannel();
    }

    // 5. Disconnect and reconnect with backoff; runtime stays alive and observable
    gateway.forceDropWs(1011, 'network_glitch');
    await gateway.waitForWelcome(2);
    const obs = await wsPost(gateway, 'OBSERVE', '/observe', {
      runtimeInstanceId: boot.runtimeInstanceId,
    });
    expect(obs.status).toBe(200);
    expect(JSON.parse(obs.body!)).toMatchObject({
      state: 'alive',
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
    });

    // 6. Agent B takes over connection (4409 sent to Agent A), then forwards
    // publication:stop-drained + idempotent retry to A's runtime via presence.
    // A must schedule retirement via presence and exit cleanly once retired.
    const agentB = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
      drainedRuntimeRetireMs: 150,
    });
    agents.push(agentB);
    const abortB = new AbortController();
    const runB = agentB.start(abortB.signal);
    await gateway.waitForWelcome(3);

    const drainHeaders = {
      ...rtHeaders,
      'x-qwen-managed-storage-revision': String(
        externalStorage.registrationRevision,
      ),
      'x-qwen-managed-runtime-incarnation': boot.runtimeIncarnation,
    };
    if (process.platform !== 'win32') {
      // Closing the WS relay channel in step 4 keeps the PTY alive for
      // reconnect; stop-drained must fail closed until the terminal terminates.
      const busy = await wsPost(
        gateway,
        'RUNTIME_HTTP',
        '/internal/managed-runtime/v2/publication:stop-drained',
        { protocolVersion: 2, channel: 'all' },
        drainHeaders,
      );
      expect(busy.status).toBe(409);
      expect(JSON.parse(busy.body!)).toMatchObject({
        code: 'managed_runtime_busy',
      });

      const terminated = await wsPost(
        gateway,
        'RUNTIME_HTTP',
        '/internal/managed-runtime/v3/terminals',
        {
          protocolVersion: 1,
          runtimeSessionId: sessionId,
          operation: {
            kind: 'terminal-terminate',
            operationId: 'op-term-stop-1',
            targetOperationId: 'term-live-1',
            sessionKey: { tenantId: boot.tenantId, sessionId },
          },
        },
        rtHeaders,
      );
      expect(terminated.status).toBe(200);
      expect(JSON.parse(terminated.body!)).toMatchObject({
        operation: { operationId: 'term-live-1', state: 'exited' },
      });
    }
    const drained = await wsPost(
      gateway,
      'RUNTIME_HTTP',
      '/internal/managed-runtime/v2/publication:stop-drained',
      { protocolVersion: 2, channel: 'all' },
      drainHeaders,
    );
    expect(drained.status).toBe(200);
    const drainedBody = JSON.parse(drained.body!) as Record<string, unknown>;
    expect(drainedBody).toMatchObject({
      protocolVersion: 2,
      state: 'drained',
      proof: { kind: 'external-publication' },
    });

    const drainedRetry = await wsPost(
      gateway,
      'RUNTIME_HTTP',
      '/internal/managed-runtime/v2/publication:stop-drained',
      { protocolVersion: 2, channel: 'all' },
      drainHeaders,
    );
    expect(drainedRetry.status).toBe(200);
    expect(JSON.parse(drainedRetry.body!)).toEqual(drainedBody);

    await runPromise;
    expect(agent.activeRuntimeCount).toBe(0);
    const obsAfter = await wsPost(gateway, 'OBSERVE', '/observe', {
      runtimeInstanceId: boot.runtimeInstanceId,
    });
    expect(JSON.parse(obsAfter.body!)).toMatchObject({ state: 'absent' });
    await expect(
      fs.stat(path.join(spoolRoot, createdSpools[0]!)),
    ).rejects.toThrow();
    await expect(fetch(ready.publication!.url)).rejects.toThrow();

    abortB.abort();
    await runB;
    expect(gateway.hellos).toHaveLength(3);
  }, 30_000);

  it('falls back to HTTPS long-polling when WebSocket upgrade is unavailable', async () => {
    const gateway = await startMockWorkerGateway({ rejectWs: true });
    const workspace = await makeTempDir('qwen-pw-lp-ws-');
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: gateway.baseUrl,
        nodeId: 'pw_node_lp',
        deviceToken: gateway.expectedToken,
        displayName: 'LP Laptop',
        allowedRoots: [workspace],
        allowShell: false,
      },
      clientVersion: '0.31.0',
      pollWaitMillis: 500,
      wsRetryIntervalMs: 60_000,
    });
    agents.push(agent);

    const abort = new AbortController();
    const runPromise = agent.start(abort.signal);

    const reply = await gateway.queueLongPollRequest({
      requestId: 'req-lp-probe',
      kind: 'PROBE_DIR',
      method: 'POST',
      path: '/probe-directory',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspace }),
    });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body!)).toMatchObject({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: workspace,
    });

    abort.abort();
    await runPromise;
  });

  it('enforces negative security controls: path escapes, non-oracle probes, route bypasses, and --no-shell lockdown', async () => {
    const gateway = await startMockWorkerGateway({ nodeId: 'pw_node_sec' });
    const workspace = await makeTempDir('qwen-pw-sec-ws-');
    const workspace2 = await makeTempDir('qwen-pw-sec-ws2-');
    const outside = await makeTempDir('qwen-pw-sec-out-');
    await fs.writeFile(path.join(workspace, 'ok.txt'), 'allowed-file', 'utf8');

    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: gateway.baseUrl,
        nodeId: 'pw_node_sec',
        deviceToken: gateway.expectedToken,
        displayName: 'Locked Laptop',
        allowedRoots: [workspace, workspace2],
        allowShell: false,
      },
      clientVersion: '0.31.0',
    });
    agents.push(agent);

    const abort = new AbortController();
    const runPromise = agent.start(abort.signal);
    await gateway.waitForWelcome(1);

    // 0. Wire-level non-oracle PROBE_DIR: existing vs missing outside paths are byte-identical
    const probeOutExists = await wsPost(
      gateway,
      'PROBE_DIR',
      '/probe-directory',
      {
        path: outside,
      },
    );
    const probeOutMissing = await wsPost(
      gateway,
      'PROBE_DIR',
      '/probe-directory',
      {
        path: `${outside}-does-not-exist`,
      },
    );
    expect(probeOutExists.status).toBe(200);
    expect(probeOutMissing.status).toBe(200);
    expect(probeOutExists.body).toBe(probeOutMissing.body);
    expect(JSON.parse(probeOutExists.body!)).toEqual({
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
    });

    // 1. Outside canonicalRoot, cross-root boot.mountRoot mismatch (both allowed), and symlink escape rejected
    for (const payload of [
      { canonicalRoot: outside, boot: makeBootDocument(outside) },
      { canonicalRoot: workspace, boot: makeBootDocument(workspace2) },
    ]) {
      expect(
        (await wsPost(gateway, 'PROVISION', '/provision', payload)).status,
      ).toBe(403);
    }
    if (process.platform !== 'win32') {
      const symlinkEscape = path.join(workspace, 'escape');
      await fs.symlink(outside, symlinkEscape);
      expect(
        (
          await wsPost(gateway, 'PROVISION', '/provision', {
            canonicalRoot: symlinkEscape,
            boot: makeBootDocument(symlinkEscape),
          })
        ).status,
      ).toBe(403);
    }

    // 2. Provision valid --no-shell runtime
    const boot = makeBootDocument(workspace);
    expect(
      (
        await wsPost(gateway, 'PROVISION', '/provision', {
          canonicalRoot: workspace,
          boot,
          externalStorage: {
            kind: 'external',
            physicalKey: 'pk-sec-1',
            aliasPath: '/personal/pw_ws_1',
            mountRoot: '/personal/pw_ws_1',
            registrationRevision: 1,
          },
        })
      ).status,
    ).toBe(200);

    const rtHeaders = makeRuntimeHeaders(boot);

    // 3. Unauthorized routes, normalization bypasses, and control-plane confusion rejected
    for (const badPath of [
      '/admin/secrets',
      '/stop',
      '/provision',
      '/internal/managed-runtime/v3/../v3/attest',
      '/internal/managed-runtime/v3/%2e%2e/v3/attest',
      '//evil.example/internal/managed-runtime/v3/attest',
      '/internal/managed-runtime/v3/user-shell',
      '/internal/managed-runtime/v3/shell',
    ]) {
      const denied = await wsPost(
        gateway,
        'RUNTIME_HTTP',
        badPath,
        {},
        rtHeaders,
      );
      expect(denied.status).toBe(403);
      expect(denied.errorCode).toBe('route_not_allowed');
    }

    // Disallowed HTTP method rejected with 405; runtime stays alive after /stop over RUNTIME_HTTP.
    const badMethod = await wsPost(
      gateway,
      'RUNTIME_HTTP',
      '/internal/managed-runtime/v3/attest',
      {},
      rtHeaders,
      'CONNECT',
    );
    expect(badMethod.status).toBe(405);
    expect(badMethod.errorCode).toBe('method_not_allowed');
    expect(agent.activeRuntimeCount).toBe(1);

    // Conflicting provision identity for same runtimeInstanceId returns 409.
    const conflictProv = await wsPost(gateway, 'PROVISION', '/provision', {
      canonicalRoot: workspace,
      boot: {
        ...boot,
        leaseId: 'lease-different',
        runtimeIncarnation: 'inc-different',
      },
    });
    expect(conflictProv.status).toBe(409);
    expect(conflictProv.errorCode).toBe('runtime_identity_conflict');

    // Positive control under --no-shell: read_file succeeds; managed_automation_gate is blocked.
    const noShellSession = 'sess-noshell-read';
    await installAndActivate(gateway, boot, rtHeaders, noShellSession);
    const { reply: readReply } = await execTool(
      gateway,
      rtHeaders,
      noShellSession,
      'c-ns-read',
      'read_file',
      { file_path: 'ok.txt' },
    );
    expect(readReply.status).toBe(200);
    expect(readReply.body).toContain('allowed-file');

    const gateMarker = path.join(workspace, 'gate-pwned.txt');
    const { reply: gateReply } = await execTool(
      gateway,
      rtHeaders,
      noShellSession,
      'c-ns-gate',
      'managed_automation_gate',
      { gate: `printf bypass > ${JSON.stringify(gateMarker)}` },
    );
    expect(gateReply.status).not.toBe(200);
    await expect(fs.stat(gateMarker)).rejects.toThrow();

    // 4. Terminal open under --no-shell rejected with local_policy_denied
    const deniedTerm = gateway.openTerminalOverWs({
      channelId: 'ch-denied',
      runtimeInstanceId: boot.runtimeInstanceId,
      leaseToken: boot.token,
      leaseId: boot.leaseId,
      leaseEpoch: boot.epoch,
      sessionId: 'sess-denied',
      terminalId: 'term-denied',
    });
    expect(await deniedTerm.waitForClosed()).toMatchObject({
      code: 4003,
      reason: 'local_policy_denied',
    });

    abort.abort();
    await runPromise;
  });
});
