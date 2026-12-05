/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { createSubSessionPrepareCoordinator } from './sub-session-prepare.js';
import { registerSessionMcpPrepareRoutes } from './routes/session-mcp-prepare.js';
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
        const err = new Error(`No session ${sessionId}`);
        err.name = 'SessionNotFoundError';
        throw err;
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

  const workspaceRegistry = {
    primaryEntry: { state: 'active', current: { runtime } },
    listAllEntries: () => [{ state: 'active', current: { runtime } }],
    resolveLiveSessionOwner: (sessionId: string) =>
      summaries.has(sessionId)
        ? { kind: 'found', runtime }
        : { kind: 'not_found' },
    getByWorkspaceId: (id: string) => (id === 'ws-1' ? runtime : undefined),
    getEntryByWorkspaceId: (id: string) =>
      id === 'ws-1' ? { state: 'active', current: { runtime } } : undefined,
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
      const status =
        err instanceof Error && err.name === 'SessionNotFoundError' ? 404 : 500;
      res.status(status).json({ error: String(err) });
    },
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
    expect(
      subSessionPrepare.hasRegistration(
        '/ws/primary',
        'parent-1',
        'client-owner',
      ),
    ).toBe(true);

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
    subSessionPrepare.register('/ws/primary', 'parent-1', 'client-owner');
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
    subSessionPrepare.register('/ws/primary', 'parent-1', 'client-owner');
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

    subSessionPrepare.register('/ws/primary', 'parent-1', 'client-owner');
    const pendingClose = subSessionPrepare.prepare({
      parentBridge: bridge,
      parentWorkspaceCwd: '/ws/primary',
      parentSessionId: 'parent-1',
      ownerClientId: 'client-owner',
      childSessionId: 'child-2',
      childWorkspaceCwd: '/ws/primary',
      timeoutMs: 30_000,
    });
    subSessionPrepare.handleWorkspaceClosed('/ws/primary');
    await expect(pendingClose).rejects.toThrow(/workspace closed/i);
    expect(
      subSessionPrepare.hasRegistration(
        '/ws/primary',
        'parent-1',
        'client-owner',
      ),
    ).toBe(false);
  });

  it('validates X-Qwen-Client-Id on workspace-qualified /workspaces/:workspace/session/:id/* routes', async () => {
    const { app, subSessionPrepare } = makeHarness();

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
    expect(
      subSessionPrepare.hasRegistration(
        '/ws/primary',
        'parent-1',
        'client-owner',
      ),
    ).toBe(true);
  });
});
