/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type http from 'node:http';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { sendBridgeError } from './server/error-response.js';
import {
  createSubSessionPrepareCoordinator,
  SubSessionPrepareError,
} from './sub-session-prepare.js';
import { registerSessionMcpPrepareRoutes } from './routes/session-mcp-prepare.js';
import { registerSseEventsRoutes } from './routes/sse-events.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';

function makeHarness() {
  const app = express();
  app.use(express.json());
  const subSessionPrepare = createSubSessionPrepareCoordinator();
  const addSessionRuntimeMcpServer = vi.fn(
    async (
      sessionId: string,
      name: string,
      _config: unknown,
      clientId?: string,
    ) => ({
      name,
      sessionId,
      transport: 'stdio' as const,
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: clientId ?? '',
    }),
  );
  const removeSessionRuntimeMcpServer = vi.fn(
    async (_sessionId: string, name: string, clientId?: string) => ({
      name,
      removed: true as const,
      wasShadowingSettings: false,
      originatorClientId: clientId ?? '',
    }),
  );
  const summaries = new Map<
    string,
    { sessionId: string; parentSessionId?: string }
  >([
    ['parent-1', { sessionId: 'parent-1' }],
    ['child-1', { sessionId: 'child-1', parentSessionId: 'parent-1' }],
  ]);

  const bridge = {
    knownClientIds: () => new Set(['client-owner', 'client-observer']),
    isKnownClientId: vi.fn(
      (sessionId: string, clientId: string) =>
        sessionId === 'parent-1' &&
        (clientId === 'client-owner' || clientId === 'client-observer'),
    ),
    getSessionSummary: vi.fn((sessionId: string) => {
      const summary = summaries.get(sessionId);
      if (!summary) {
        throw new SessionNotFoundError(sessionId);
      }
      return summary;
    }),
    getSessionOwnerClientId: vi.fn((sessionId: string) =>
      sessionId === 'parent-1' ? 'client-owner' : undefined,
    ),
    publishSessionControlEvent: vi.fn(() => 1),
    addSessionRuntimeMcpServer,
    removeSessionRuntimeMcpServer,
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: 'ws-1',
    workspaceCwd: '/ws/primary',
    primary: true,
    trusted: true,
    bridge,
  } as unknown as WorkspaceRuntime;

  const secondaryBridge = {
    knownClientIds: () => new Set(['sec-client']),
    isKnownClientId: vi.fn(
      (sid: string, cid: string) => sid === 'child-sec' && cid === 'sec-client',
    ),
    getSessionSummary: vi.fn((sid: string) => {
      if (sid === 'child-sec') {
        return { sessionId: 'child-sec', parentSessionId: 'parent-1' };
      }
      throw new SessionNotFoundError(sid);
    }),
    getSessionOwnerClientId: vi.fn((sid: string) =>
      sid === 'child-sec' ? 'sec-client' : undefined,
    ),
    addSessionRuntimeMcpServer,
    removeSessionRuntimeMcpServer,
  } as unknown as AcpSessionBridge;

  const secondaryRuntime = {
    workspaceId: 'ws-2',
    workspaceCwd: '/ws/secondary',
    primary: false,
    trusted: true,
    bridge: secondaryBridge,
  } as unknown as WorkspaceRuntime;

  const workspaceRegistry = {
    primaryEntry: { state: 'active', current: { runtime } },
    listAllEntries: () => [
      { state: 'active', current: { runtime } },
      { state: 'active', current: { runtime: secondaryRuntime } },
    ],
    resolveLiveSessionOwner: (sessionId: string) =>
      summaries.has(sessionId)
        ? { kind: 'found', runtime }
        : sessionId === 'child-sec'
          ? { kind: 'found', runtime: secondaryRuntime }
          : { kind: 'not_found' },
    getByWorkspaceId: (id: string) =>
      id === 'ws-1' ? runtime : id === 'ws-2' ? secondaryRuntime : undefined,
    getEntryByWorkspaceId: (id: string) => {
      const rt =
        id === 'ws-1' ? runtime : id === 'ws-2' ? secondaryRuntime : undefined;
      return rt ? { state: 'active', current: { runtime: rt } } : undefined;
    },
  } as unknown as WorkspaceRegistry;

  registerSessionMcpPrepareRoutes(app, {
    workspaceRegistry,
    subSessionPrepare,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {},
    sendBridgeError,
  });

  return {
    app,
    bridge,
    subSessionPrepare,
    addSessionRuntimeMcpServer,
    removeSessionRuntimeMcpServer,
  };
}

describe('session runtime MCP and sub-session prepare routes (#19254)', () => {
  it('enforces authoritative owner on prepare registration and rejects observers with 403', async () => {
    const { app, subSessionPrepare } = makeHarness();

    const denied = await request(app)
      .post('/session/parent-1/sub-session-prepare')
      .set('X-Qwen-Client-Id', 'client-observer')
      .send({});
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('not_session_owner');

    const ok = await request(app)
      .post('/session/parent-1/sub-session-prepare')
      .set('X-Qwen-Client-Id', 'client-owner')
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, enabled: true });
    expect(subSessionPrepare.hasRegistration('/ws/primary', 'parent-1')).toBe(
      true,
    );

    const disabled = await request(app)
      .delete('/session/parent-1/sub-session-prepare')
      .set('X-Qwen-Client-Id', 'client-owner');
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ ok: true, enabled: false, removed: true });
  });

  it('authorizes parent owner to attach/remove session runtime MCP on spawned child session', async () => {
    const { app, addSessionRuntimeMcpServer, removeSessionRuntimeMcpServer } =
      makeHarness();

    const forbidden = await request(app)
      .post('/session/child-1/mcp/servers')
      .set('X-Qwen-Client-Id', 'client-observer')
      .send({ name: 'host-browser', config: { command: 'node' } });
    expect(forbidden.status).toBe(403);
    expect(addSessionRuntimeMcpServer).not.toHaveBeenCalled();

    const added = await request(app)
      .post('/session/child-1/mcp/servers')
      .set('X-Qwen-Client-Id', 'client-owner')
      .send({ name: 'host-browser', config: { command: 'node' } });
    expect(added.status).toBe(200);
    expect(addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'child-1',
      'host-browser',
      { command: 'node' },
      'client-owner',
    );

    const removed = await request(app)
      .delete('/session/child-1/mcp/servers/host-browser')
      .set('X-Qwen-Client-Id', 'client-owner');
    expect(removed.status).toBe(200);
    expect(removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'child-1',
      'host-browser',
      'client-owner',
    );
  });

  it('rejects non-owner ack with 403, unknown requestId with 404, and fails closed on stream disconnect', async () => {
    const { app, bridge, subSessionPrepare } = makeHarness();
    subSessionPrepare.register('/ws/primary', 'parent-1');
    subSessionPrepare.activeStreamConnect(
      '/ws/primary',
      'parent-1',
      'client-owner',
    );

    let capturedRequestId = '';
    vi.mocked(bridge.publishSessionControlEvent!).mockImplementationOnce(
      (_sid, event) => {
        capturedRequestId = (event.data as { requestId: string }).requestId;
        return 1;
      },
    );

    const pending = subSessionPrepare.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-1',
      childWorkspaceCwd: '/ws/primary',
      timeoutMs: 5_000,
    });
    expect(capturedRequestId).toBeTruthy();

    const wrongClient = await request(app)
      .post(`/session/parent-1/sub-session-prepare/${capturedRequestId}`)
      .set('X-Qwen-Client-Id', 'client-observer')
      .send({ action: 'ready' });
    expect(wrongClient.status).toBe(403);
    expect(wrongClient.body.code).toBe('forbidden_prepare_client');

    const missing = await request(app)
      .post('/session/parent-1/sub-session-prepare/does-not-exist')
      .set('X-Qwen-Client-Id', 'client-owner')
      .send({ action: 'ready' });
    expect(missing.status).toBe(404);

    subSessionPrepare.activeStreamDisconnect(
      '/ws/primary',
      'parent-1',
      'client-owner',
    );
    await expect(pending).rejects.toThrow(/stream disconnected/i);
  });

  it('immediately rejects in-flight prepare on unregister and handleWorkspaceClosed', async () => {
    const { bridge, subSessionPrepare } = makeHarness();
    subSessionPrepare.register('/ws/primary', 'parent-1');
    subSessionPrepare.activeStreamConnect(
      '/ws/primary',
      'parent-1',
      'client-owner',
    );

    const pendingUnreg = subSessionPrepare.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-1',
      childWorkspaceCwd: '/ws/primary',
      timeoutMs: 30_000,
    });
    const unreg = subSessionPrepare.unregister(
      '/ws/primary',
      'parent-1',
      'client-owner',
    );
    expect(unreg).toEqual({ enabled: false, removed: true });
    await expect(pendingUnreg).rejects.toThrow(/unregistered/i);

    subSessionPrepare.register('/ws/primary', 'parent-1');
    subSessionPrepare.register('/ws/secondary', 'parent-sec');
    const pendingClose = subSessionPrepare.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-2',
      childWorkspaceCwd: '/ws/primary',
      timeoutMs: 30_000,
    });
    const pendingOtherWs = subSessionPrepare.prepare({
      parentBridge: {
        getSessionOwnerClientId: () => 'client-sec',
        publishSessionControlEvent: vi.fn(() => 1),
      } as unknown as AcpSessionBridge,
      parentWorkspaceCwd: '/ws/secondary',
      parentSessionId: 'parent-sec',
      ownerClientId: 'client-sec',
      childSessionId: 'child-sec',
      childWorkspaceCwd: '/ws/secondary',
      timeoutMs: 30_000,
    });
    subSessionPrepare.handleWorkspaceClosed('/ws/primary');
    await expect(pendingClose).rejects.toThrow(/workspace closed/i);
    expect(subSessionPrepare.hasRegistration('/ws/primary', 'parent-1')).toBe(
      false,
    );
    expect(
      subSessionPrepare.hasRegistration('/ws/secondary', 'parent-sec'),
    ).toBe(true);
    subSessionPrepare.handleWorkspaceClosed('/ws/secondary');
    await expect(pendingOtherWs).rejects.toThrow(/workspace closed/i);
  });

  it('validates X-Qwen-Client-Id on workspace-qualified /workspaces/:workspace/session/:id/* routes', async () => {
    const { app, subSessionPrepare, addSessionRuntimeMcpServer } =
      makeHarness();

    const invalid = await request(app)
      .post('/workspaces/ws-1/session/parent-1/sub-session-prepare')
      .set('X-Qwen-Client-Id', 'unknown-client')
      .send({});
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_client_id');

    const ok = await request(app)
      .post('/workspaces/ws-1/session/parent-1/sub-session-prepare')
      .set('X-Qwen-Client-Id', 'client-owner')
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, enabled: true });
    expect(subSessionPrepare.hasRegistration('/ws/primary', 'parent-1')).toBe(
      true,
    );

    // R5-28: non-primary workspace-qualified route (/workspaces/ws-2/...)
    const secondaryOk = await request(app)
      .post('/workspaces/ws-2/session/child-sec/mcp/servers')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ name: 'sec-mcp', config: { command: 'node' } });
    expect(secondaryOk.status).toBe(200);
    expect(addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'child-sec',
      'sec-mcp',
      { command: 'node' },
      'sec-client',
    );
  });

  it('allows 40 concurrent prepares by default, enforces explicit maxPendingPerSession, handles prepare_no_subscriber and abort ack, and emits all 6 payload fields (#19254 F1/R3-1/R3-9/R3-11/R3-17)', async () => {
    const events: Array<Record<string, unknown>> = [];
    const bridge = {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(
        (
          _sid: string,
          event: { type: string; data: Record<string, unknown> },
        ) => {
          events.push(event.data);
          return 1;
        },
      ),
    } as unknown as AcpSessionBridge;

    const coordinator = createSubSessionPrepareCoordinator();
    coordinator.register('/ws/primary', 'parent-1');

    const pending40 = Array.from({ length: 40 }, (_, i) =>
      coordinator.prepare({
        parentBridge: bridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        ownerClientId: 'client-owner',
        childSessionId: `child-${i}`,
        childWorkspaceCwd: '/ws/secondary',
        timeoutMs: 30_000,
      }),
    );
    expect(events).toHaveLength(40);
    expect(events[0]).toEqual({
      sessionId: 'parent-1',
      requestId: expect.any(String),
      parentSessionId: 'parent-1',
      childSessionId: 'child-0',
      workspaceCwd: '/ws/secondary',
      parentWorkspaceCwd: '/ws/primary',
    });
    for (const ev of events) {
      const ack = coordinator.acknowledge({
        workspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        requestId: String(ev['requestId']),
        clientId: 'client-owner',
        action: 'ready',
      });
      expect(ack).toEqual({ ok: true, acknowledged: true, action: 'ready' });
    }
    await Promise.all(pending40);

    // Explicit maxPendingPerSession limit rejects overflow with prepare_limit_exceeded.
    const capped = createSubSessionPrepareCoordinator({
      maxPendingPerSession: 1,
    });
    capped.register('/ws/primary', 'parent-1');
    const first = capped.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-a',
      childWorkspaceCwd: '/ws/primary',
      timeoutMs: 30_000,
    });
    await expect(
      capped.prepare({
        parentBridge: bridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        ownerClientId: 'client-owner',
        childSessionId: 'child-b',
        childWorkspaceCwd: '/ws/primary',
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({ code: 'prepare_limit_exceeded' });
    const lastReqId = String(events[events.length - 1]?.['requestId']);
    capped.acknowledge({
      workspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      requestId: lastReqId,
      clientId: 'client-owner',
      action: 'abort',
      reason: 'host setup failed',
    });
    await expect(first).rejects.toMatchObject({
      code: 'prepare_aborted',
      message: 'host setup failed',
    });

    // Zero live subscribers rejects immediately with prepare_no_subscriber.
    const noSubBridge = {
      getSessionOwnerClientId: () => 'client-owner',
      publishSessionControlEvent: vi.fn(() => 0),
    } as unknown as AcpSessionBridge;
    await expect(
      coordinator.prepare({
        parentBridge: noSubBridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        ownerClientId: 'client-owner',
        childSessionId: 'child-nosub',
        childWorkspaceCwd: '/ws/primary',
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({ code: 'prepare_no_subscriber' });
  });

  it('authorizes direct child client, cross-workspace parent owner, and rejects untrusted secondary workspace (#19254 R3-12/R3-13/R3-19)', async () => {
    const app = express();
    app.use(express.json());
    const subSessionPrepare = createSubSessionPrepareCoordinator();
    const addChildMcp = vi.fn(
      async (sid: string, name: string, _c: unknown, cid?: string) => ({
        name,
        sessionId: sid,
        transport: 'stdio' as const,
        replaced: false,
        shadowedSettings: false,
        toolCount: 1,
        originatorClientId: cid ?? '',
      }),
    );

    const primaryBridge = {
      knownClientIds: () => new Set(['parent-owner']),
      isKnownClientId: (sid: string, cid: string) =>
        sid === 'parent-1' && cid === 'parent-owner',
      getSessionSummary: (sid: string) => {
        if (sid === 'parent-1') return { sessionId: 'parent-1' };
        throw Object.assign(new Error('missing'), {
          name: 'SessionNotFoundError',
        });
      },
      getSessionOwnerClientId: (sid: string) =>
        sid === 'parent-1' ? 'parent-owner' : undefined,
    } as unknown as AcpSessionBridge;

    const secondaryClientIds = new Set(['child-direct-client']);
    const secondaryBridge = {
      knownClientIds: () => secondaryClientIds,
      isKnownClientId: (sid: string, cid: string) =>
        sid === 'child-sec' && cid === 'child-direct-client',
      getSessionSummary: (sid: string) => {
        if (sid === 'child-sec') {
          return { sessionId: 'child-sec', parentSessionId: 'parent-1' };
        }
        throw Object.assign(new Error('missing'), {
          name: 'SessionNotFoundError',
        });
      },
      getSessionOwnerClientId: () => undefined,
      addSessionRuntimeMcpServer: addChildMcp,
    } as unknown as AcpSessionBridge;

    const untrustedBridge = {
      knownClientIds: () => new Set(['parent-owner']),
      getSessionSummary: () => ({
        sessionId: 'child-untrusted',
        parentSessionId: 'parent-1',
      }),
      addSessionRuntimeMcpServer: vi.fn(),
    } as unknown as AcpSessionBridge;

    const primaryRuntime = {
      workspaceId: 'ws-1',
      workspaceCwd: '/ws/primary',
      primary: true,
      trusted: true,
      bridge: primaryBridge,
    } as unknown as WorkspaceRuntime;
    const secondaryRuntime = {
      workspaceId: 'ws-2',
      workspaceCwd: '/ws/secondary',
      primary: false,
      trusted: true,
      bridge: secondaryBridge,
    } as unknown as WorkspaceRuntime;
    const untrustedRuntime = {
      workspaceId: 'ws-3',
      workspaceCwd: '/ws/untrusted',
      primary: false,
      trusted: false,
      bridge: untrustedBridge,
    } as unknown as WorkspaceRuntime;

    let parentRuntime = primaryRuntime;
    const workspaceRegistry = {
      primaryEntry: { state: 'active', current: { runtime: primaryRuntime } },
      listAllEntries: () => [
        { state: 'active', current: { runtime: primaryRuntime } },
        { state: 'active', current: { runtime: secondaryRuntime } },
        { state: 'active', current: { runtime: untrustedRuntime } },
      ],
      resolveLiveSessionOwner: (sid: string) => {
        if (sid === 'parent-1')
          return { kind: 'found', runtime: parentRuntime };
        if (sid === 'child-sec')
          return { kind: 'found', runtime: secondaryRuntime };
        if (sid === 'child-untrusted') {
          return { kind: 'found', runtime: untrustedRuntime };
        }
        return { kind: 'not_found' };
      },
      getByWorkspaceId: (id: string) =>
        id === 'ws-1'
          ? primaryRuntime
          : id === 'ws-2'
            ? secondaryRuntime
            : id === 'ws-3'
              ? untrustedRuntime
              : undefined,
      getEntryByWorkspaceId: (id: string) => {
        const rt =
          id === 'ws-1'
            ? primaryRuntime
            : id === 'ws-2'
              ? secondaryRuntime
              : id === 'ws-3'
                ? untrustedRuntime
                : undefined;
        return rt ? { state: 'active', current: { runtime: rt } } : undefined;
      },
    } as unknown as WorkspaceRegistry;

    registerSessionMcpPrepareRoutes(app, {
      workspaceRegistry,
      subSessionPrepare,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object'
          ? (req.body as Record<string, unknown>)
          : {},
      sendBridgeError: (res, err) => {
        res.status(500).json({ error: String(err) });
      },
    });

    // Direct child-session client succeeds.
    const directRes = await request(app)
      .post('/session/child-sec/mcp/servers')
      .set('X-Qwen-Client-Id', 'child-direct-client')
      .send({ name: 'direct-mcp', config: { command: 'node' } });
    expect(directRes.status).toBe(200);
    expect(addChildMcp).toHaveBeenCalledWith(
      'child-sec',
      'direct-mcp',
      { command: 'node' },
      'child-direct-client',
    );

    // Cross-workspace parent owner succeeds via qualified route.
    const crossRes = await request(app)
      .post('/workspaces/ws-2/session/child-sec/mcp/servers')
      .set('X-Qwen-Client-Id', 'parent-owner')
      .send({ name: 'parent-mcp', config: { command: 'node' } });
    expect(crossRes.status).toBe(200);
    expect(addChildMcp).toHaveBeenCalledWith(
      'child-sec',
      'parent-mcp',
      { command: 'node' },
      'parent-owner',
    );

    parentRuntime = { ...untrustedRuntime, bridge: primaryBridge };
    addChildMcp.mockClear();
    const requestFromUntrustedParent = () =>
      request(app)
        .post('/workspaces/ws-2/session/child-sec/mcp/servers')
        .set('X-Qwen-Client-Id', 'parent-owner')
        .send({ name: 'parent-mcp', config: { command: 'node' } });
    expect((await requestFromUntrustedParent()).status).toBe(400);
    secondaryClientIds.add('parent-owner');
    expect((await requestFromUntrustedParent()).status).toBe(403);
    expect(addChildMcp).not.toHaveBeenCalled();

    // Untrusted secondary workspace is rejected with 403 untrusted_workspace.
    const untrustedRes = await request(app)
      .post('/session/child-untrusted/mcp/servers')
      .set('X-Qwen-Client-Id', 'parent-owner')
      .send({ name: 'blocked-mcp', config: { command: 'node' } });
    expect(untrustedRes.status).toBe(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');
  });

  it('returns 404 session_not_found on unknown session for qualified MCP add/delete routes (#19254 R4-5)', async () => {
    const { app } = makeHarness();

    const addRes = await request(app)
      .post('/workspaces/ws-1/session/missing-session/mcp/servers')
      .set('X-Qwen-Client-Id', 'client-owner')
      .send({ name: 'mcp-1', config: { command: 'node' } });
    expect(addRes.status).toBe(404);

    const delRes = await request(app)
      .delete('/workspaces/ws-1/session/missing-session/mcp/servers/mcp-1')
      .set('X-Qwen-Client-Id', 'client-owner');
    expect(delRes.status).toBe(404);
  });

  it('connects and releases subSessionPrepare stream tracking on real SSE route open/close (#19254 R3-14)', async () => {
    const app = express();
    const subSessionPrepare = createSubSessionPrepareCoordinator();
    const published: Array<{ type: string; payload: Record<string, unknown> }> =
      [];

    let resolveStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      resolveStream = resolve;
    });

    const sseBridge = {
      knownClientIds: () => new Set(['client-owner']),
      isKnownClientId: (sid: string, cid: string) =>
        sid === 'parent-1' && cid === 'client-owner',
      getSessionOwnerClientId: () => 'client-owner',
      getSessionEventEpoch: () => '1',
      subscribeEvents: () =>
        (async function* () {
          await streamGate;
          yield {
            id: 1,
            type: 'ready',
            timestamp: Date.now(),
            data: {},
          };
        })(),
      publishSessionControlEvent: (
        _sid: string,
        event: { type: string; data: unknown },
      ) => {
        published.push({
          type: event.type,
          payload: event.data as Record<string, unknown>,
        });
        return 1;
      },
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: '/ws/primary',
      primary: true,
      trusted: true,
      bridge: sseBridge,
    } as unknown as WorkspaceRuntime;

    const workspaceRegistry = {
      primaryEntry: { state: 'active', current: { runtime } },
      listAllEntries: () => [{ state: 'active', current: { runtime } }],
      resolveLiveSessionOwner: (sid: string) =>
        sid === 'parent-1' ? { kind: 'found', runtime } : { kind: 'not_found' },
      getByWorkspaceId: (id: string) => (id === 'ws-1' ? runtime : undefined),
      getEntryByWorkspaceId: (id: string) =>
        id === 'ws-1' ? { state: 'active', current: { runtime } } : undefined,
    } as unknown as WorkspaceRegistry;

    registerSseEventsRoutes(app, {
      bridge: sseBridge,
      workspaceRegistry,
      sendBridgeError: (res, err) => {
        res.status(500).json({ error: String(err) });
      },
      resolveSubagentSessionRuntime: async () => undefined,
      subSessionPrepare,
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected tcp address');
    }

    try {
      subSessionPrepare.register('/ws/primary', 'parent-1');
      const ac = new AbortController();
      const resp = await fetch(
        `http://127.0.0.1:${addr.port}/session/parent-1/events`,
        {
          headers: { 'X-Qwen-Client-Id': 'client-owner' },
          signal: ac.signal,
        },
      );
      expect(resp.status).toBe(200);

      // Prepare succeeds immediately while the live SSE stream is registered.
      const prepPromise = subSessionPrepare.prepare({
        parentBridge: sseBridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        childSessionId: 'child-sse',
        childWorkspaceCwd: '/ws/primary',
        ownerClientId: 'client-owner',
        timeoutMs: 2000,
      });
      expect(published).toHaveLength(1);

      // Aborting the client SSE stream disconnects active stream tracking and
      // rejects pending prepares with prepare_client_disconnected.
      ac.abort();
      await resp.body?.cancel().catch(() => {});
      await expect(prepPromise).rejects.toMatchObject({
        code: 'prepare_client_disconnected',
      });
    } finally {
      resolveStream();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves opt-in across temporary detach while clearing on session close, enforces min(maxPendingPerSession), requires active owner stream, and maps SubSessionPrepareError via sendBridgeError (#19254 R5-1/R5-2/R5-15/R5-29)', async () => {
    // R5-1 & R5-13: real sendBridgeError maps SubSessionPrepareError to 504/429/409.
    const errApp = express();
    errApp.get('/err/:code', (req, res) => {
      const code = req.params['code'] as
        | 'prepare_timeout'
        | 'prepare_limit_exceeded'
        | 'prepare_aborted';
      sendBridgeError(res, new SubSessionPrepareError(code, `err:${code}`));
    });
    for (const [code, expectedStatus] of [
      ['prepare_timeout', 504],
      ['prepare_limit_exceeded', 429],
      ['prepare_aborted', 409],
    ] as const) {
      const r = await request(errApp).get(`/err/${code}`);
      expect(r.status).toBe(expectedStatus);
      expect(r.body).toEqual({ code, error: `err:${code}` });
    }

    // R5-29 & R5-15 & R5-2: coordinator cap wins via Math.min, owner stream is required when enabled, and handleClientDetached keeps opt-in until handleSessionClosed.
    const { bridge } = makeHarness();
    const strictCoord = createSubSessionPrepareCoordinator({
      maxPendingPerSession: 1,
      requireActiveOwnerStream: true,
    });
    strictCoord.register('/ws/primary', 'parent-1');

    // Only observer stream exists -> prepare_no_subscriber.
    strictCoord.activeStreamConnect(
      '/ws/primary',
      'parent-1',
      'client-observer',
    );
    await expect(
      strictCoord.prepare({
        parentBridge: bridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        ownerClientId: 'client-owner',
        childSessionId: 'child-1',
        childWorkspaceCwd: '/ws/primary',
        maxPendingPerSession: 10,
      }),
    ).rejects.toMatchObject({ code: 'prepare_no_subscriber' });

    // Owner stream connects -> first prepare enters pending, second hits coordinator cap 1.
    strictCoord.activeStreamConnect('/ws/primary', 'parent-1', 'client-owner');
    const p1 = strictCoord.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-1',
      childWorkspaceCwd: '/ws/primary',
      maxPendingPerSession: 10,
      timeoutMs: 5_000,
    });
    await expect(
      strictCoord.prepare({
        parentBridge: bridge,
        parentWorkspaceCwd: '/ws/primary',
        parentSessionId: 'parent-1',
        ownerClientId: 'client-owner',
        childSessionId: 'child-2',
        childWorkspaceCwd: '/ws/primary',
        maxPendingPerSession: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'prepare_limit_exceeded' });

    // Temporary detach rejects p1 but preserves registration for owner reconnect; handleSessionClosed removes it.
    strictCoord.handleClientDetached('/ws/primary', 'parent-1', 'client-owner');
    await expect(p1).rejects.toMatchObject({
      code: 'prepare_client_disconnected',
    });
    expect(strictCoord.hasRegistration('/ws/primary', 'parent-1')).toBe(true);
    strictCoord.handleSessionClosed('/ws/primary', 'parent-1');
    expect(strictCoord.hasRegistration('/ws/primary', 'parent-1')).toBe(false);
  });
});
