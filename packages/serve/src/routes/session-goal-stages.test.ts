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
import {
  createTask,
  updateTask,
} from '@qwen-code/qwen-code-core/agents/team/tasks.js';
import { getGoalStagesListName } from '@qwen-code/qwen-code-core/agents/team/goal-stages.js';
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
}): WorkspaceRuntime {
  const bridge = {
    getSessionSummary: vi.fn((sessionId: string) => {
      if (opts.liveSessionIds?.has(sessionId)) {
        return { sessionId, hasActivePrompt: false };
      }
      throw new SessionNotFoundError(sessionId);
    }),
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

describe('GET /session/:id/goal-stages', () => {
  let tempRoot: string;
  let globalQwenDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-goal-stages-'));
    globalQwenDir = path.join(tempRoot, '.qwen');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(globalQwenDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('returns empty stages when no persisted stages exist', async () => {
    const primary = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: path.join(tempRoot, 'primary'),
      primary: true,
      liveSessionIds: new Set(['sess-empty']),
    });

    const res = await request(makeApp([primary])).get(
      '/session/sess-empty/goal-stages',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stages: [] });
  });

  it('returns persisted stage items with metadata fields and omits undefined optionals', async () => {
    const sessionId = 'sess_Persisted_1';
    const listName = getGoalStagesListName(sessionId);
    const stage1 = await createTask(listName, {
      subject: 'Gather benchmark baseline',
      description: 'Collect p50/p95 latency numbers',
      activeForm: 'Gathering benchmark baseline',
      metadata: {
        summary: 'Baseline p95 is 180ms across 10k requests',
        artifactIds: ['art-bench-1', 'art-bench-2'],
        extraInternalField: 'ignored-in-response',
      },
    });
    const stage2 = await createTask(listName, {
      subject: 'Approve rollout window',
      description: 'Wait for operator sign-off before canary',
      metadata: {
        pendingAction: 'Confirm canary deployment window',
      },
    });
    await updateTask(listName, stage1.id, {
      status: 'completed',
      addBlocks: [stage2.id],
    });
    await updateTask(listName, stage2.id, {
      status: 'in_progress',
      addBlockedBy: [stage1.id],
    });

    const primary = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: path.join(tempRoot, 'primary'),
      primary: true,
      liveSessionIds: new Set([sessionId]),
    });

    const res = await request(makeApp([primary])).get(
      `/session/${sessionId}/goal-stages`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      stages: [
        {
          id: stage1.id,
          subject: 'Gather benchmark baseline',
          description: 'Collect p50/p95 latency numbers',
          activeForm: 'Gathering benchmark baseline',
          status: 'completed',
          blocks: [stage2.id],
          blockedBy: [],
          summary: 'Baseline p95 is 180ms across 10k requests',
          artifactIds: ['art-bench-1', 'art-bench-2'],
        },
        {
          id: stage2.id,
          subject: 'Approve rollout window',
          description: 'Wait for operator sign-off before canary',
          status: 'in_progress',
          blocks: [],
          blockedBy: [stage1.id],
          pendingAction: 'Confirm canary deployment window',
        },
      ],
    });
    expect('pendingAction' in res.body.stages[0]).toBe(false);
    expect('metadata' in res.body.stages[0]).toBe(false);
    expect('activeForm' in res.body.stages[1]).toBe(false);
    expect('summary' in res.body.stages[1]).toBe(false);
    expect('artifactIds' in res.body.stages[1]).toBe(false);
  });

  it('enforces live session ownership and returns 404 for unknown sessions', async () => {
    const secondarySessionId = 'sess-secondary';
    await createTask(getGoalStagesListName(secondarySessionId), {
      subject: 'Secondary stage',
      description: 'Owned by secondary workspace runtime',
      metadata: { summary: 'Done in secondary' },
    });
    const unloadedSessionId = 'sess-unloaded';
    await createTask(getGoalStagesListName(unloadedSessionId), {
      subject: 'Persisted but unloaded stage',
      description: 'Must not leak before session is loaded',
    });

    const primary = makeRuntime({
      workspaceId: 'primary',
      workspaceCwd: path.join(tempRoot, 'primary'),
      primary: true,
      liveSessionIds: new Set(['sess-primary']),
    });
    const secondary = makeRuntime({
      workspaceId: 'secondary',
      workspaceCwd: path.join(tempRoot, 'secondary'),
      primary: false,
      liveSessionIds: new Set([secondarySessionId]),
    });

    const singleWorkspaceApp = makeApp([primary]);
    const singleMissing = await request(singleWorkspaceApp).get(
      '/session/unknown-session/goal-stages',
    );
    expect(singleMissing.status).toBe(404);

    const singleUnloaded = await request(singleWorkspaceApp).get(
      `/session/${unloadedSessionId}/goal-stages`,
    );
    expect(singleUnloaded.status).toBe(404);

    const app = makeApp([primary, secondary]);
    const missing = await request(app).get(
      '/session/unknown-session/goal-stages',
    );
    expect(missing.status).toBe(404);

    const owned = await request(app).get(
      `/session/${secondarySessionId}/goal-stages`,
    );
    expect(owned.status).toBe(200);
    expect(owned.body.stages).toHaveLength(1);
    expect(owned.body.stages[0]).toMatchObject({
      subject: 'Secondary stage',
      summary: 'Done in secondary',
    });
  });

  describe('POST /session/:id/goal-stages/ack', () => {
    it('acknowledges a single stage pendingAction without touching other stages', async () => {
      const sessionId = 'sess-ack-single';
      const listName = getGoalStagesListName(sessionId);
      const stage1 = await createTask(listName, {
        subject: 'Stage 1',
        description: 'First stage',
        metadata: {
          summary: 'Stage 1 ready',
          pendingAction: 'Approve stage 1',
        },
      });
      const stage2 = await createTask(listName, {
        subject: 'Stage 2',
        description: 'Second stage',
        metadata: { pendingAction: 'Approve stage 2' },
      });

      const primary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set([sessionId]),
      });

      const res = await request(makeApp([primary]))
        .post(`/session/${sessionId}/goal-stages/ack`)
        .send({ stageId: stage1.id, pendingAction: 'Approve stage 1' });

      expect(res.status).toBe(200);
      expect(res.body.stages).toHaveLength(2);
      expect(res.body.stages[0]).toMatchObject({
        id: stage1.id,
        summary: 'Stage 1 ready',
      });
      expect('pendingAction' in res.body.stages[0]).toBe(false);
      expect(res.body.stages[1]).toMatchObject({
        id: stage2.id,
        pendingAction: 'Approve stage 2',
      });
    });

    it('acknowledges all stages when stageId is omitted (including empty body)', async () => {
      const sessionId = 'sess-ack-all';
      const listName = getGoalStagesListName(sessionId);
      await createTask(listName, {
        subject: 'Stage 1',
        description: 'First',
        metadata: { pendingAction: 'Confirm 1' },
      });
      await createTask(listName, {
        subject: 'Stage 2',
        description: 'Second',
        metadata: { pendingAction: 'Confirm 2' },
      });

      const primary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set([sessionId]),
      });

      const res = await request(makeApp([primary])).post(
        `/session/${sessionId}/goal-stages/ack`,
      );

      expect(res.status).toBe(200);
      expect(res.body.stages).toHaveLength(2);
      expect('pendingAction' in res.body.stages[0]).toBe(false);
      expect('pendingAction' in res.body.stages[1]).toBe(false);
    });

    it('preserves a newer pendingAction when expected pendingAction does not match', async () => {
      const sessionId = 'sess-ack-mismatch';
      const listName = getGoalStagesListName(sessionId);
      const stage = await createTask(listName, {
        subject: 'Stage 1',
        description: 'First',
        metadata: { pendingAction: 'Confirm v2 rollout' },
      });

      const primary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set([sessionId]),
      });

      const res = await request(makeApp([primary]))
        .post(`/session/${sessionId}/goal-stages/ack`)
        .send({ stageId: stage.id, pendingAction: 'Confirm v1 rollout' });

      expect(res.status).toBe(200);
      expect(res.body.stages[0]).toMatchObject({
        id: stage.id,
        pendingAction: 'Confirm v2 rollout',
      });
    });

    it('returns 400 on invalid payloads', async () => {
      const sessionId = 'sess-ack-invalid';
      const primary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set([sessionId]),
      });
      const app = makeApp([primary]);

      for (const body of [
        { stageId: '' },
        { stageId: '../bad' },
        { stageId: 'not-numeric' },
        { pendingAction: '   ' },
        { unexpected: true },
      ]) {
        const res = await request(app)
          .post(`/session/${sessionId}/goal-stages/ack`)
          .send(body);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: 'Invalid goal stage acknowledgement request',
          code: 'invalid_goal_stage_ack_request',
        });
      }
    });

    it('returns 404 for unknown or unloaded sessions in single-workspace mode without mutating disk', async () => {
      const unloadedSessionId = 'sess-ack-unloaded';
      const listName = getGoalStagesListName(unloadedSessionId);
      await createTask(listName, {
        subject: 'Unloaded stage',
        description: 'Must stay untouched',
        metadata: { pendingAction: 'Do not clear' },
      });

      const primary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set(['sess-other']),
      });
      const app = makeApp([primary]);

      const unknownRes = await request(app)
        .post('/session/unknown-session/goal-stages/ack')
        .send({});
      expect(unknownRes.status).toBe(404);

      const unloadedRes = await request(app)
        .post(`/session/${unloadedSessionId}/goal-stages/ack`)
        .send({});
      expect(unloadedRes.status).toBe(404);

      const reloadedPrimary = makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: path.join(tempRoot, 'primary'),
        primary: true,
        liveSessionIds: new Set([unloadedSessionId]),
      });
      const after = await request(makeApp([reloadedPrimary])).get(
        `/session/${unloadedSessionId}/goal-stages`,
      );
      expect(after.status).toBe(200);
      expect(after.body.stages[0]?.pendingAction).toBe('Do not clear');
    });
  });
});
