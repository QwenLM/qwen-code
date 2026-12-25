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
  registerSessionRoutes(app, {
    boundWorkspace: registry.primary.workspaceCwd,
    bridge: registry.primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_ids, fn) => await fn(),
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

  it('serves live ACP snapshot, falls back to disk on ACP failure, and validates query params', async () => {
    const getSessionSwarmStatus = vi
      .fn()
      .mockResolvedValueOnce({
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
            createdAt: 1,
            updatedAt: 2,
            head: 3,
            revision: 4,
            rosterKey: 'rk-1',
          },
          members: [],
          plan: null,
          head: 3,
          posts: [],
          incremental: true,
        },
      })
      .mockRejectedValueOnce(new Error('methodNotFound'));

    const app = makeApp([
      makeRuntime({
        workspaceId: 'ws-primary',
        workspaceCwd: tempRoot,
        primary: true,
        liveSessionIds: new Set(['sess-live']),
        getSessionSwarmStatus,
      }),
    ]);

    const liveRes = await request(app)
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
    expect(liveRes.body).toMatchObject({
      state: 'live',
      incremental: true,
      head: 3,
    });

    readSwarmSnapshotMock.mockResolvedValue({
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk-5',
      head: 5,
      revision: 5,
      swarmId: 'sw-disk',
    });
    const diskRes = await request(app)
      .get('/session/sess-live/swarm')
      .query({ swarmId: 'sw-disk', etag: 'etag-disk-5', sinceSeq: '0' })
      .expect(200);
    expect(readSwarmSnapshotMock).toHaveBeenCalledWith('sess-live', {
      swarmId: 'sw-disk',
      etag: 'etag-disk-5',
      sinceSeq: 0,
    });
    expect(diskRes.body).toMatchObject({
      state: 'persisted',
      unchanged: true,
      head: 5,
    });

    for (const bad of [
      { sinceSeq: '-1' },
      { sinceSeq: 'abc' },
      { swarmId: '../escape' },
      { etag: '   ' },
    ]) {
      await request(app).get('/session/sess-live/swarm').query(bad).expect(400);
    }
  });

  it('enforces live-session-owner isolation across workspaces and fails closed on unknown sessions', async () => {
    const primaryStatus = vi.fn();
    const secondaryStatus = vi.fn().mockResolvedValue({
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'sess-secondary',
      snapshot: { state: 'not_found', unchanged: false, swarm: null },
    });
    const app = makeApp([
      makeRuntime({
        workspaceId: 'ws-primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set(['sess-primary']),
        getSessionSwarmStatus: primaryStatus,
      }),
      makeRuntime({
        workspaceId: 'ws-secondary',
        workspaceCwd: path.join(tempRoot, 'secondary'),
        primary: false,
        liveSessionIds: new Set(['sess-secondary']),
        getSessionSwarmStatus: secondaryStatus,
      }),
    ]);

    const secondaryRes = await request(app)
      .get('/session/sess-secondary/swarm')
      .expect(200);
    expect(secondaryRes.body).toEqual({
      state: 'not_found',
      unchanged: false,
      swarm: null,
    });
    expect(primaryStatus).not.toHaveBeenCalled();

    await request(app).get('/session/sess-unknown/swarm').expect(404);
    expect(primaryStatus).not.toHaveBeenCalled();
    expect(readSwarmSnapshotMock).not.toHaveBeenCalled();
  });
});
