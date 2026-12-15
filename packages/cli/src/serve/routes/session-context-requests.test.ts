/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { ServeSessionContextRequestsStatus } from '@qwen-code/acp-bridge/status';
import { registerSessionContextRequestRoutes } from './session-context-requests.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceSessionOwnerResolution,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';

function makeSnapshot(
  sessionId: string,
  enabled = false,
): ServeSessionContextRequestsStatus {
  return {
    v: 1,
    sessionId,
    available: true,
    enabled,
    captureBoundary: 'pre_provider_adapter',
    limits: {
      maxRequests: 12,
      maxEntriesPerRequest: 80,
      maxPreviewChars: 240,
      maxSessionBytes: 262144,
    },
    truncated: false,
    estimatedMemoryBytes: 0,
    requests: [],
    compressions: [],
  };
}

function buildApp(opts: {
  ownerKind: WorkspaceSessionOwnerResolution['kind'];
  trusted?: boolean;
  singleWorkspace?: boolean;
}) {
  const getSessionContextRequestsStatus = vi.fn(async (id: string) =>
    makeSnapshot(id, false),
  );
  const setSessionContextRequestsCapture = vi.fn(
    async (id: string, action: 'enable' | 'disable' | 'clear') =>
      makeSnapshot(id, action === 'enable'),
  );

  const runtime = {
    workspaceId: 'ws-1',
    workspaceCwd: '/tmp/ws-1',
    primary: true,
    trusted: opts.trusted ?? true,
    generation: 1,
    bridge: {
      getSessionContextRequestsStatus,
      setSessionContextRequestsCapture,
    },
  } as unknown as WorkspaceRuntime;

  const secondaryRuntime = {
    ...runtime,
    workspaceId: 'ws-2',
    workspaceCwd: '/tmp/ws-2',
    primary: false,
  } as unknown as WorkspaceRuntime;

  const ownerResult: WorkspaceSessionOwnerResolution =
    opts.ownerKind === 'found'
      ? { kind: 'found', runtime }
      : opts.ownerKind === 'ambiguous'
        ? { kind: 'ambiguous', runtimes: [runtime, secondaryRuntime] }
        : { kind: opts.ownerKind };

  const primaryEntry = {
    workspaceId: 'ws-1',
    workspaceCwd: '/tmp/ws-1',
    state: 'active' as const,
    current: { runtime },
  };
  const secondaryEntry = {
    workspaceId: 'ws-2',
    workspaceCwd: '/tmp/ws-2',
    state: 'active' as const,
    current: { runtime: secondaryRuntime },
  };

  const workspaceRegistry = {
    primaryEntry,
    resolveLiveSessionOwner: vi.fn(() => ownerResult),
    listAllEntries: vi.fn(() =>
      opts.singleWorkspace ? [primaryEntry] : [primaryEntry, secondaryEntry],
    ),
    getManagedEntryByWorkspaceId: vi.fn((id: string) =>
      id === 'ws-1' ? primaryEntry : secondaryEntry,
    ),
  } as unknown as WorkspaceRegistry;

  const archiveCoordinator = {
    runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<void>) =>
      fn(),
    ),
  } as unknown as SessionArchiveCoordinator;

  const app = express();
  app.use(express.json());
  registerSessionContextRequestRoutes(app, {
    workspaceRegistry,
    archiveCoordinator,
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res, err) => {
      res.status(500).json({ error: String(err) });
    },
  });

  return {
    app,
    getSessionContextRequestsStatus,
    setSessionContextRequestsCapture,
  };
}

describe('registerSessionContextRequestRoutes', () => {
  const validId = '11111111-1111-4111-8111-111111111111';

  it('serves GET and POST capture routes with Cache-Control: no-store for the live owner', async () => {
    const {
      app,
      getSessionContextRequestsStatus,
      setSessionContextRequestsCapture,
    } = buildApp({ ownerKind: 'found' });

    const getRes = await request(app).get(
      `/session/${validId}/context-requests`,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers['cache-control']).toBe('no-store');
    expect(getRes.body.enabled).toBe(false);
    expect(getSessionContextRequestsStatus).toHaveBeenCalledWith(validId);

    const postRes = await request(app)
      .post(`/session/${validId}/context-requests/capture`)
      .send({ action: 'enable' });
    expect(postRes.status).toBe(200);
    expect(postRes.headers['cache-control']).toBe('no-store');
    expect(postRes.body.enabled).toBe(true);
    expect(setSessionContextRequestsCapture).toHaveBeenCalledWith(
      validId,
      'enable',
    );
  });

  it('rejects invalid capture actions with 400 and never calls the bridge', async () => {
    const { app, setSessionContextRequestsCapture } = buildApp({
      ownerKind: 'found',
    });

    const res = await request(app)
      .post(`/session/${validId}/context-requests/capture`)
      .send({ action: 'raw_dump' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
    expect(setSessionContextRequestsCapture).not.toHaveBeenCalled();
  });

  it('returns 404 when session has no live owner and never falls back to primary', async () => {
    const { app, getSessionContextRequestsStatus } = buildApp({
      ownerKind: 'not_found',
    });

    const res = await request(app).get(`/session/${validId}/context-requests`);
    expect(res.status).toBe(404);
    expect(getSessionContextRequestsStatus).not.toHaveBeenCalled();
  });

  it('fails closed with 403 on untrusted workspaces in both single and multi-workspace modes', async () => {
    for (const singleWorkspace of [true, false]) {
      const { app, getSessionContextRequestsStatus } = buildApp({
        ownerKind: 'found',
        trusted: false,
        singleWorkspace,
      });

      const res = await request(app).get(
        `/session/${validId}/context-requests`,
      );
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(getSessionContextRequestsStatus).not.toHaveBeenCalled();
    }
  });

  it('returns 500 ambiguous_session_owner on ambiguous ownership and 503 when unavailable', async () => {
    const ambiguous = buildApp({ ownerKind: 'ambiguous' });
    const ambRes = await request(ambiguous.app).get(
      `/session/${validId}/context-requests`,
    );
    expect(ambRes.status).toBe(500);
    expect(ambRes.body.code).toBe('ambiguous_session_owner');
    expect(ambiguous.getSessionContextRequestsStatus).not.toHaveBeenCalled();

    const unavailable = buildApp({ ownerKind: 'unavailable' });
    const unavailRes = await request(unavailable.app).get(
      `/session/${validId}/context-requests`,
    );
    expect(unavailRes.status).toBe(503);
    expect(unavailable.getSessionContextRequestsStatus).not.toHaveBeenCalled();
  });
});
