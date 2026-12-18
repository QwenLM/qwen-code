/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  BridgeEvent,
  SessionReplaySnapshot,
} from '@qwen-code/acp-bridge/eventBus';
import { Storage } from '@qwen-code/qwen-code-core';
import { mountAcpHttp } from './index.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createSubSessionPrepareCoordinator,
  type SubSessionPrepareCoordinator,
} from '../sub-session-prepare.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
  >('@qwen-code/serve/support/utils/stdioHelpers.js');
  return {
    ...actual,
    writeStderrLine: vi.fn(),
  };
});

interface PushIterable {
  iterable: AsyncIterable<BridgeEvent>;
  push: (e: Omit<BridgeEvent, 'v'>) => void;
  end: () => void;
}

function pushQueue(signal?: AbortSignal): PushIterable {
  const buf: BridgeEvent[] = [];
  let resolveNext: (() => void) | undefined;
  let done = false;
  let nextId = 1;
  const wake = () => {
    resolveNext?.();
    resolveNext = undefined;
  };
  signal?.addEventListener('abort', () => {
    done = true;
    wake();
  });
  const iterable: AsyncIterable<BridgeEvent> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (buf.length) yield buf.shift()!;
        if (done) return;
        await new Promise<void>((r) => (resolveNext = r));
      }
    },
  };
  return {
    iterable,
    push: (e) => {
      buf.push({ v: 1, id: nextId++, ...e } as BridgeEvent);
      wake();
    },
    end: () => {
      done = true;
      wake();
    },
  };
}

const TEST_WORKSPACE = path.resolve('/ws');

class FakeBridge {
  queues = new Map<string, PushIterable>();
  promptBehavior:
    | ((
        sessionId: string,
        q: PushIterable,
        signal?: AbortSignal,
      ) => Promise<unknown>)
    | undefined;
  spawnSessionId = 'sess-1';
  spawnAttached = false;
  spawnClientId: string | undefined = 'client-1';
  suspendClientWorkflowApprovals =
    vi.fn<HttpAcpBridge['suspendClientWorkflowApprovals']>();
  knownClientIdSet = new Set<string>();
  catalogRevision = 0;
  readonly catalogGeneration = 'transport-sub-prepare-catalog';
  getSessionCatalogVersion() {
    return {
      generation: this.catalogGeneration,
      revision: this.catalogRevision,
    };
  }
  markSessionCatalogChanged() {
    this.catalogRevision += 1;
  }

  async spawnOrAttach(req: { sessionId?: string }) {
    return {
      sessionId: req.sessionId ?? this.spawnSessionId,
      workspaceCwd: TEST_WORKSPACE,
      attached: this.spawnAttached,
      clientId: this.spawnClientId,
    };
  }

  async resumeSession(req: { sessionId: string }) {
    return {
      sessionId: req.sessionId,
      workspaceCwd: TEST_WORKSPACE,
      attached: true,
      clientId: 'client-resume',
      state: { resumed: true },
    };
  }

  getSessionSummary(sessionId: string) {
    if (sessionId === 'sess-1') {
      return {
        sessionId,
        workspaceCwd: TEST_WORKSPACE,
        attached: true,
        clientId: this.spawnClientId,
      };
    }
    throw new SessionNotFoundError(sessionId);
  }

  listWorkspaceSessions() {
    return [];
  }

  getSessionReplaySnapshot(
    _sessionId: string,
  ): SessionReplaySnapshot | undefined {
    return undefined;
  }

  subscribeEvents(
    sessionId: string,
    opts?: { signal?: AbortSignal; lastEventId?: number; epoch?: string },
  ) {
    const q = pushQueue(opts?.signal);
    this.queues.set(sessionId, q);
    return q.iterable;
  }

  sendPrompt(sessionId: string, _req: unknown, signal?: AbortSignal) {
    const q = this.queues.get(sessionId);
    if (this.promptBehavior && q) {
      return Promise.resolve(this.promptBehavior(sessionId, q, signal));
    }
    return Promise.resolve({ stopReason: 'end_turn' });
  }

  getSessionLastEventId(_sessionId: string): number | undefined {
    return undefined;
  }

  getSessionEventEpoch(_sessionId: string): string {
    return 'fake-epoch';
  }

  sessionRuntimeMcpAdds: Array<{
    sessionId: string;
    name: string;
    config: Record<string, unknown>;
    originatorClientId?: string;
  }> = [];
  sessionRuntimeMcpRemoves: Array<{
    sessionId: string;
    name: string;
    originatorClientId?: string;
  }> = [];
  publishedControlEvents: Array<{
    sessionId: string;
    event: { type: string; data: Record<string, unknown> };
  }> = [];

  getSessionOwnerClientId(sessionId: string) {
    return sessionId === 'sess-1' ? this.spawnClientId : undefined;
  }

  publishSessionControlEvent(
    sessionId: string,
    event: { type: string; data: Record<string, unknown> },
  ) {
    this.publishedControlEvents.push({ sessionId, event });
    return 1;
  }

  async addSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ) {
    this.sessionRuntimeMcpAdds.push({
      sessionId,
      name,
      config,
      originatorClientId,
    });
    return {
      name,
      transport: 'stdio' as const,
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: originatorClientId ?? '',
    };
  }

  async removeSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    originatorClientId?: string,
  ) {
    this.sessionRuntimeMcpRemoves.push({
      sessionId,
      name,
      originatorClientId,
    });
    return {
      name,
      removed: true as const,
      wasShadowingSettings: false,
      originatorClientId: originatorClientId ?? '',
    };
  }

  publishWorkspaceEvent() {}

  knownClientIds() {
    return new Set(this.knownClientIdSet);
  }
}

const fakeWorkspace = {
  async getWorkspaceMcpStatus() {
    return { ok: true, v: 1, workspaceCwd: TEST_WORKSPACE };
  },
} as unknown as DaemonWorkspaceService;

async function* readSse(
  res: Response,
  signal: AbortSignal,
): AsyncGenerator<unknown> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  signal.addEventListener('abort', () => void reader.cancel().catch(() => {}));
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      if (dataLine) yield JSON.parse(dataLine.slice('data: '.length));
    }
  }
}

async function takeFrames(
  res: Response,
  n: number,
  timeoutMs = 15_000,
): Promise<unknown[]> {
  const out: unknown[] = [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    for await (const f of readSse(res, ac.signal)) {
      out.push(f);
      if (out.length >= n) break;
    }
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return out;
}

describe('ACP Streamable HTTP sub-session prepare & session MCP transport (#19254)', () => {
  const boundWorkspace = TEST_WORKSPACE;
  let server: Server;
  let base: string;
  let bridge: FakeBridge;
  let subSessionPrepare: SubSessionPrepareCoordinator;
  let previousRuntimeDir: string | undefined;
  let runtimeDir: string;

  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-prepare-'));
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    bridge = new FakeBridge();
    const app = express();
    app.use(express.json());
    const workspaceRememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    const archiveCoordinator = new SessionArchiveCoordinator();
    subSessionPrepare = createSubSessionPrepareCoordinator({
      requireActiveOwnerStream: true,
    });
    mountAcpHttp(app, bridge as unknown as HttpAcpBridge, {
      boundWorkspace,
      workspace: fakeWorkspace,
      enabled: true,
      workspaceRememberLane,
      archiveCoordinator,
      subSessionPrepare,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          {
            workspaceCwd: boundWorkspace,
            runtimeBaseDir: Storage.getRuntimeBaseDir(),
          },
        ],
      }),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  async function initialize(): Promise<string> {
    const res = await fetch(`${base}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(200);
    const connId = res.headers.get('acp-connection-id');
    expect(connId).toBeTruthy();
    const body = (await res.json()) as {
      result: { protocolVersion: number };
    };
    expect(body.result.protocolVersion).toBe(1);
    return connId!;
  }

  function post(connId: string, msg: unknown) {
    return fetch(`${base}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connId,
      },
      body: JSON.stringify(msg),
    });
  }

  function openStream(connId: string, sessionId?: string) {
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      'acp-connection-id': connId,
    };
    if (sessionId) headers['acp-session-id'] = sessionId;
    return fetch(`${base}/acp`, { headers });
  }

  it('_qwen/session/mcp/servers/add and remove validate server name and authorize owned sessions', async () => {
    const connId = await initialize();
    const streamRes = openStream(connId);
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 70,
      method: 'session/new',
      params: {},
    });
    await new Promise((r) => setTimeout(r, 30));
    // Invalid server name (whitespace) must be rejected before calling bridge.
    await post(connId, {
      jsonrpc: '2.0',
      id: 71,
      method: '_qwen/session/mcp/servers/add',
      params: { sessionId: 'sess-1', name: 'a b', config: { command: 'x' } },
    });
    // Missing session must be rejected with 404 session_not_found.
    await post(connId, {
      jsonrpc: '2.0',
      id: 72,
      method: '_qwen/session/mcp/servers/add',
      params: {
        sessionId: 'missing-sess',
        name: 'host-browser',
        config: { command: 'node' },
      },
    });
    // Existing session owned by another connection must be rejected with 403 forbidden_session_client.
    const otherConnId = await initialize();
    const otherStreamRes = openStream(otherConnId);
    await new Promise((r) => setTimeout(r, 30));
    await post(otherConnId, {
      jsonrpc: '2.0',
      id: 720,
      method: '_qwen/session/mcp/servers/add',
      params: {
        sessionId: 'sess-1',
        name: 'host-browser',
        config: { command: 'node' },
      },
    });
    // Owned session add + remove succeed.
    await post(connId, {
      jsonrpc: '2.0',
      id: 73,
      method: '_qwen/session/mcp/servers/add',
      params: {
        sessionId: 'sess-1',
        name: 'host-browser',
        config: { command: 'node' },
      },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 74,
      method: '_qwen/session/mcp/servers/remove',
      params: { sessionId: 'sess-1', name: 'host-browser' },
    });
    const frames = await takeFrames(await streamRes, 5);
    const otherFrames = await takeFrames(await otherStreamRes, 1);
    expect(frames[1]).toMatchObject({
      id: 71,
      error: { code: -32602, data: { code: 'invalid_server_name' } },
    });
    expect(frames[2]).toMatchObject({
      id: 72,
      error: {
        code: -32602,
        data: { httpStatus: 404, code: 'session_not_found' },
      },
    });
    expect(otherFrames[0]).toMatchObject({
      id: 720,
      error: {
        code: -32602,
        data: { httpStatus: 403, code: 'forbidden_session_client' },
      },
    });
    expect(frames[3]).toMatchObject({
      id: 73,
      result: { name: 'host-browser', toolCount: 1 },
    });
    expect(frames[4]).toMatchObject({
      id: 74,
      result: { name: 'host-browser', removed: true },
    });
    expect(bridge.sessionRuntimeMcpAdds).toHaveLength(1);
    expect(bridge.sessionRuntimeMcpAdds[0]?.originatorClientId).toBeTruthy();
    expect(bridge.sessionRuntimeMcpRemoves).toHaveLength(1);
    expect(bridge.sessionRuntimeMcpRemoves[0]?.originatorClientId).toBe(
      bridge.sessionRuntimeMcpAdds[0]?.originatorClientId,
    );
  });

  it('_qwen/session/sub_session_prepare enable, ack (unknown 404), and disable work over ACP', async () => {
    const connId = await initialize();
    const streamRes = openStream(connId);
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 75,
      method: 'session/new',
      params: {},
    });
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 76,
      method: '_qwen/session/sub_session_prepare/enable',
      params: { sessionId: 'sess-1' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 77,
      method: '_qwen/session/sub_session_prepare/ack',
      params: {
        sessionId: 'sess-1',
        requestId: 'missing-req',
        action: 'abort',
        reason: 'host unavailable',
      },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 78,
      method: '_qwen/session/sub_session_prepare/disable',
      params: { sessionId: 'sess-1' },
    });
    const frames = await takeFrames(await streamRes, 4);
    expect(frames[1]).toMatchObject({
      id: 76,
      result: { ok: true, enabled: true },
    });
    expect(frames[2]).toMatchObject({
      id: 77,
      error: { data: { httpStatus: 404 } },
    });
    expect(frames[3]).toMatchObject({
      id: 78,
      result: { ok: true, enabled: false, removed: true },
    });
  });

  it('_qwen/session/sub_session_prepare ack ready settles pending prepare and SSE disconnect cancels it (#19254 R5-16/R5-17)', async () => {
    const connId = await initialize();
    const streamRes = openStream(connId);
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 79,
      method: 'session/new',
      params: {},
    });
    await new Promise((r) => setTimeout(r, 30));
    const sessStream = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 80,
      method: '_qwen/session/sub_session_prepare/enable',
      params: { sessionId: 'sess-1' },
    });
    const resolvedStream = await streamRes;

    // R5-16: ack action='ready' resolves pending prepare().
    const pendingReady = subSessionPrepare.prepare({
      parentBridge: bridge as unknown as HttpAcpBridge,
      parentWorkspaceCwd: boundWorkspace,
      parentSessionId: 'sess-1',
      ownerClientId: bridge.spawnClientId!,
      childSessionId: 'child-ready',
      childWorkspaceCwd: boundWorkspace,
      timeoutMs: 5_000,
    });
    const readyEvent = bridge.publishedControlEvents.at(-1)?.event.data as {
      requestId: string;
    };
    expect(readyEvent?.requestId).toBeTruthy();
    await post(connId, {
      jsonrpc: '2.0',
      id: 81,
      method: '_qwen/session/sub_session_prepare/ack',
      params: {
        sessionId: 'sess-1',
        requestId: readyEvent.requestId,
        action: 'ready',
      },
    });
    await expect(pendingReady).resolves.toBeUndefined();
    const ackFrames = await takeFrames(resolvedStream, 3);
    expect(ackFrames[2]).toMatchObject({
      id: 81,
      result: { ok: true, acknowledged: true, action: 'ready' },
    });

    // R5-17: closing the owning SSE session stream triggers activeStreamDisconnect.
    const pendingDisconnect = subSessionPrepare.prepare({
      parentBridge: bridge as unknown as HttpAcpBridge,
      parentWorkspaceCwd: boundWorkspace,
      parentSessionId: 'sess-1',
      ownerClientId: bridge.spawnClientId!,
      childSessionId: 'child-disc',
      childWorkspaceCwd: boundWorkspace,
      timeoutMs: 5_000,
    });
    await sessStream.body?.cancel();
    await expect(pendingDisconnect).rejects.toMatchObject({
      code: 'prepare_client_disconnected',
    });
  });
});
