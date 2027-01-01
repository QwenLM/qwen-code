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
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createTeamFile } from '@qwen-code/qwen-code-core/agents/team/teamHelpers.js';
import {
  createTask,
  updateTask,
} from '@qwen-code/qwen-code-core/agents/team/tasks.js';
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
import { registerSessionRoutes } from './session.js';

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  liveSessionIds?: ReadonlySet<string>;
  getSessionTeamStatus?: AcpSessionBridge['getSessionTeamStatus'];
}): WorkspaceRuntime {
  const bridge = {
    getSessionSummary: vi.fn((sessionId: string) => {
      if (opts.liveSessionIds?.has(sessionId)) {
        return { sessionId, hasActivePrompt: false };
      }
      throw new SessionNotFoundError(sessionId);
    }),
    ...(opts.getSessionTeamStatus
      ? { getSessionTeamStatus: opts.getSessionTeamStatus }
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

describe('GET /session/:id/team', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-session-team-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(tempRoot, '.qwen'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('returns live team status from the owning ACP bridge when supported', async () => {
    const getSessionTeamStatus = vi.fn().mockResolvedValue({
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'sess-live',
      state: 'live',
      team: {
        name: 'alpha',
        description: 'Build feature',
        createdAt: 1_700_000_001_000,
        leadAgentId: 'leader@alpha',
        leadSessionId: 'sess-live',
        members: [
          {
            agentId: 'leader@alpha',
            name: 'leader',
            isLead: true,
            status: 'idle',
          },
          {
            agentId: 'worker@alpha',
            name: 'worker',
            isLead: false,
            status: 'running',
            currentActivity: 'Running tests',
          },
        ],
        tasks: [
          {
            id: '1',
            subject: 'Verify parser',
            description: 'Check edge cases',
            owner: 'worker',
            status: 'in_progress',
            blocks: [],
            blockedBy: [],
            submissionState: 'submitted',
            verificationState: 'pending',
          },
        ],
        updatedAt: 1_700_000_005_000,
      },
    });
    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set(['sess-live']),
      getSessionTeamStatus,
    });
    const app = makeApp([runtime]);

    const res = await request(app)
      .get('/session/sess-live/team')
      .query({ teamName: 'alpha', createdAt: '1700000001000' })
      .expect(200);

    expect(getSessionTeamStatus).toHaveBeenCalledWith('sess-live', {
      teamName: 'alpha',
      createdAt: 1_700_000_001_000,
    });
    expect(res.body.state).toBe('live');
    expect(res.body.team.members[1].currentActivity).toBe('Running tests');
    expect(res.body.team.tasks[0]).toMatchObject({
      submissionState: 'submitted',
      verificationState: 'pending',
    });
  });

  it('falls back to persisted team files and enforces session and createdAt isolation', async () => {
    const sessionId = 'sess-disk';
    await createTeamFile('alpha', {
      name: 'alpha',
      description: 'Persisted team',
      createdAt: 2_000_000,
      leadAgentId: 'leader@alpha',
      leadSessionId: sessionId,
      members: [
        {
          agentId: 'qa@alpha',
          name: 'qa',
          agentType: 'reviewer',
          joinedAt: 2_000_100,
          cwd: tempRoot,
          tmuxPaneId: '',
          isActive: false,
          subscriptions: [],
        },
      ],
    });
    const task = await createTask('alpha', {
      subject: 'Check rollout',
      description: 'Review flags',
      owner: 'qa',
      metadata: { submissionState: 'submitted' },
    });
    await updateTask('alpha', task.id, { status: 'completed' });

    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set([sessionId, 'sess-other']),
    });
    const app = makeApp([runtime]);

    const ok = await request(app)
      .get(`/session/${sessionId}/team`)
      .query({ teamName: 'alpha', createdAt: '2000000' })
      .expect(200);
    expect(ok.body.state).toBe('persisted');
    expect(ok.body.team.name).toBe('alpha');
    expect(ok.body.team.tasks[0]).toMatchObject({
      id: task.id,
      submissionState: 'submitted',
    });
    expect(ok.body.team.tasks[0].verificationState).toBeUndefined();

    const replaced = await request(app)
      .get(`/session/${sessionId}/team`)
      .query({ teamName: 'alpha', createdAt: '1000000' })
      .expect(200);
    expect(replaced.body).toEqual({ state: 'replaced', team: null });

    const crossSession = await request(app)
      .get('/session/sess-other/team')
      .query({ teamName: 'alpha', createdAt: '2000000' })
      .expect(200);
    expect(crossSession.body).toEqual({ state: 'ended', team: null });
  });

  it('rejects invalid query params and unknown sessions', async () => {
    const runtime = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: tempRoot,
      primary: true,
      liveSessionIds: new Set(['sess-1']),
    });
    const app = makeApp([runtime]);

    await request(app)
      .get('/session/sess-1/team')
      .query({ createdAt: 'not-a-number' })
      .expect(400);

    await request(app).get('/session/unknown-session/team').expect(404);
  });
});
