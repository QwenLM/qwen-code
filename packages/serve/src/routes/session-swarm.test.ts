/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-bridge/status';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';

const { readSwarmSnapshotMock } = vi.hoisted(() => ({
  readSwarmSnapshotMock: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/agents/swarm/swarm-store.js', () => ({
  readSwarmSnapshot: readSwarmSnapshotMock,
}));

import { registerSessionRoutes } from './session.js';

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  liveSessionIds?: ReadonlySet<string>;
  getSessionSwarmStatus?: AcpSessionBridge['getSessionSwarmStatus'];
}): WorkspaceRuntime {
  const bridge = {
    getSessionSummary: vi.fn((sessionId: string) => {
      if (opts.liveSessionIds?.has(sessionId)) {
        return { sessionId, hasActivePrompt: false };
      }
      throw new SessionNotFoundError(sessionId);
    }),
    ...(opts.getSessionSwarmStatus
      ? { getSessionSwarmStatus: opts.getSessionSwarmStatus }
      : {}),
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: true,
    bridge,
    sessionRuntimeBaseDir: path.join(opts.workspaceCwd, '.runtime'),
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      if (err instanceof SessionNotFoundError) {
        res.status(404).json({
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return;
      }
      res.status(500).json({ error: String(err) });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

describe('GET /session/:id/swarm', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-session-swarm-'));
    readSwarmSnapshotMock.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('returns live swarm snapshot from the owning ACP bridge with query forwarding', async () => {
    const getSessionSwarmStatus = vi.fn().mockResolvedValue({
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'sess-live',
      snapshot: {
        state: 'live',
        unchanged: false,
        etag: 'etag-4',
        revision: 4,
        rosterKey: 'rk-1',
        swarm: {
          swarmId: 'sw-1',
          sessionId: 'sess-live',
          title: 'Parallel Fix',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          head: 3,
          revision: 4,
          rosterKey: 'rk-1',
        },
        members: [
          {
            name: 'worker-1',
            role: 'worker',
            addedBy: 'coordinator',
            agentId: 'agent-1',
            workspaceMode: 'share',
            workspacePath: tempRoot,
            state: 'working',
            activity: 'Running vitest',
            awaitingApproval: false,
            postsCount: 1,
            lastPostSeq: 3,
            lastReadSeq: 2,
            lastNudgedSeq: 2,
            createdAt: 1_700_000_001_000,
          },
        ],
        plan: null,
        head: 3,
        posts: [
          {
            seq: 3,
            agent: 'worker-1',
            text: '@coordinator done',
            mentions: ['coordinator'],
            all: false,
            refs: [],
            ts: 1_700_000_009_000,
          },
        ],
        incremental: true,
      },
    });

    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set(['sess-live']),
      getSessionSwarmStatus,
    });
    const app = makeApp([runtime]);

    const res = await request(app)
      .get('/session/sess-live/swarm')
      .query({
        swarmId: 'sw-1',
        sinceSeq: '2',
        etag: 'etag-3',
        rosterKey: 'rk-1',
      })
      .expect(200);

    expect(getSessionSwarmStatus).toHaveBeenCalledWith('sess-live', {
      swarmId: 'sw-1',
      sinceSeq: 2,
      etag: 'etag-3',
      rosterKey: 'rk-1',
    });
    expect(readSwarmSnapshotMock).not.toHaveBeenCalled();
    expect(res.body.state).toBe('live');
    expect(res.body.incremental).toBe(true);
    expect(res.body.posts).toHaveLength(1);
    expect(res.body.members[0].lastReadSeq).toBe(2);
  });

  it('supports etag unchanged:true responses and falls back to disk readSwarmSnapshot when ACP bridge fails', async () => {
    const getSessionSwarmStatus = vi
      .fn()
      .mockRejectedValue(new Error('methodNotFound'));
    readSwarmSnapshotMock.mockResolvedValue({
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk-5',
      head: 5,
      revision: 5,
      swarmId: 'sw-disk',
    });

    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set(['sess-disk']),
      getSessionSwarmStatus,
    });
    const app = makeApp([runtime]);

    const res = await request(app)
      .get('/session/sess-disk/swarm')
      .query({ swarmId: 'sw-disk', etag: 'etag-disk-5', sinceSeq: '0' })
      .expect(200);

    expect(readSwarmSnapshotMock).toHaveBeenCalledWith('sess-disk', {
      swarmId: 'sw-disk',
      etag: 'etag-disk-5',
      sinceSeq: 0,
    });
    expect(res.body).toEqual({
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk-5',
      head: 5,
      revision: 5,
      swarmId: 'sw-disk',
    });
  });

  it('enforces live-session-owner isolation across workspaces and fails closed for unknown sessions', async () => {
    const primaryStatus = vi.fn();
    const secondaryStatus = vi.fn().mockResolvedValue({
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'sess-secondary',
      snapshot: { state: 'not_found', unchanged: false, swarm: null },
    });

    const primary = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: path.join(tempRoot, 'primary'),
      primary: true,
      liveSessionIds: new Set(['sess-primary']),
      getSessionSwarmStatus: primaryStatus,
    });
    const secondary = makeRuntime({
      workspaceId: 'ws-secondary',
      workspaceCwd: path.join(tempRoot, 'secondary'),
      primary: false,
      liveSessionIds: new Set(['sess-secondary']),
      getSessionSwarmStatus: secondaryStatus,
    });
    const app = makeApp([primary, secondary]);

    // Routes to owning secondary workspace, never primary.
    const secondaryRes = await request(app)
      .get('/session/sess-secondary/swarm')
      .expect(200);
    expect(secondaryRes.body).toEqual({
      state: 'not_found',
      unchanged: false,
      swarm: null,
    });
    expect(secondaryStatus).toHaveBeenCalledOnce();
    expect(primaryStatus).not.toHaveBeenCalled();

    // Unknown session fails closed with 404 (never falls back to primary).
    await request(app).get('/session/sess-unknown/swarm').expect(404);
    expect(primaryStatus).not.toHaveBeenCalled();
    expect(readSwarmSnapshotMock).not.toHaveBeenCalled();
  });

  it('rejects invalid query parameters with 400', async () => {
    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set(['sess-1']),
    });
    const app = makeApp([runtime]);

    await request(app)
      .get('/session/sess-1/swarm')
      .query({ sinceSeq: '-1' })
      .expect(400);
    await request(app)
      .get('/session/sess-1/swarm')
      .query({ sinceSeq: 'abc' })
      .expect(400);
    await request(app)
      .get('/session/sess-1/swarm')
      .query({ swarmId: '../escape' })
      .expect(400);
    await request(app)
      .get('/session/sess-1/swarm')
      .query({ etag: '   ' })
      .expect(400);
  });
});
