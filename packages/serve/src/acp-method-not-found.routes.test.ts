/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { reduceGoalControl } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import { SessionTranscriptSnapshotUnavailableError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import {
  SessionConflictError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import { AcpDispatcher } from './acp-http/dispatch.js';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { makeOptions } from './daemon-status.test-helpers.js';
import { registerGoalsRoutes } from './routes/goals.js';
import { finalizeWorktreeEntryAfterSpawn } from './routes/worktree-initial-cwd.js';
import {
  readWorkspaceSessionContext,
  readWorkspaceSessionGoal,
} from './server/workspace-session-context.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  stopCreatedApps,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';

const execFileAsync = promisify(execFile);

function wireMethodNotFound(method: string): Record<string, unknown> {
  return {
    code: -32601,
    message: `"Method not found": ${method}`,
    data: { method },
  };
}

const HOST = `127.0.0.1:${baseOpts.port}`;
const ORIGIN = `http://${HOST}`;

afterEach(async () => {
  await stopCreatedApps();
});

async function seedPersistedSession(
  wsDir: string,
  sid: string,
  opts: {
    withActiveGoal?: boolean;
    objective?: string;
    archiveDuplicate?: boolean;
  } = {},
) {
  const chatsDir = path.join(new Storage(wsDir).getProjectDir(), 'chats');
  await fs.mkdir(chatsDir, { recursive: true });
  const userUuid = `${sid}-user-1`;
  const lines = [
    JSON.stringify({
      uuid: userUuid,
      parentUuid: null,
      sessionId: sid,
      timestamp: '2026-06-01T12:00:00.000Z',
      type: 'user',
      cwd: wsDir,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }),
  ];
  if (opts.withActiveGoal) {
    const goalRecord = reduceGoalControl(null, {
      request: {
        action: 'create',
        objective: opts.objective ?? 'Keep tests green',
      },
      now: 1_750_000_000_000,
      nextGoalId: 'goal-1',
      cursor: { recordId: userUuid },
    });
    lines.push(
      JSON.stringify({
        uuid: `${sid}-goal-1`,
        parentUuid: userUuid,
        sessionId: sid,
        timestamp: '2026-06-01T12:00:01.000Z',
        type: 'system',
        subtype: 'goal_state',
        cwd: wsDir,
        version: '1.0.0',
        systemPayload: {
          v: 2,
          cause: 'create',
          snapshot: { v: 2, goal: goalRecord, activity: 'idle' },
        },
      }),
    );
  }
  const content = lines.join('\n') + '\n';
  await fs.writeFile(path.join(chatsDir, `${sid}.jsonl`), content);
  if (opts.archiveDuplicate) {
    const archiveDir = path.join(chatsDir, 'archive');
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, `${sid}.jsonl`), content);
  }
}

describe('ACP -32601 goal persistence alignment', () => {
  it('serves persisted active goals on /session/:id/goal and /goals when getSessionGoal returns -32601', async () => {
    const wsDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-goals-')),
    );
    const sidWithGoal = '22222222-3333-4444-5555-666666666661';
    const sidEmpty = '22222222-3333-4444-5555-666666666662';
    try {
      await seedPersistedSession(wsDir, sidWithGoal, { withActiveGoal: true });
      await seedPersistedSession(wsDir, sidEmpty, { withActiveGoal: false });
      const probed: string[] = [];
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: wsDir,
          createdAt: '2026-06-01T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        }),
        getSessionGoalImpl: async (sessionId) => {
          probed.push(sessionId);
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      });
      bridge.listWorkspaceSessions = () => [
        {
          sessionId: sidWithGoal,
          workspaceCwd: wsDir,
          createdAt: '2026-06-01T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        },
        {
          sessionId: sidEmpty,
          workspaceCwd: wsDir,
          createdAt: '2026-06-01T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        },
      ];

      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });

      const single = await request(app)
        .get(`/session/${sidWithGoal}/goal`)
        .set('Host', HOST);
      expect(single.status).toBe(200);
      expect(single.body.snapshot?.goal?.objective).toBe('Keep tests green');
      expect(single.body.readOnly).toBe(true);

      const listing = await request(app).get('/goals').set('Host', HOST);
      expect(listing.status).toBe(200);
      expect(probed).toContain(sidWithGoal);
      expect(probed).toContain(sidEmpty);
      expect(listing.body.droppedCount).toBe(0);
      expect(listing.body.goals).toHaveLength(1);
      expect(listing.body.goals[0]).toMatchObject({
        sessionId: sidWithGoal,
        condition: 'Keep tests green',
        readOnly: true,
      });
    } finally {
      await fs.rm(wsDir, { recursive: true, force: true });
    }
  });

  it('runs persisted -32601 goal reads concurrently, excludes complete goals, and records conflicts/errors in droppedCount', async () => {
    const app = express();
    const sessions = [
      's-active',
      's-complete',
      's-conflict',
      's-throw',
      's-empty',
    ].map((sessionId) => ({
      sessionId,
      workspaceCwd: WS_BOUND,
      createdAt: '2026-06-01T12:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    }));

    const activeRecord = reduceGoalControl(null, {
      request: { action: 'create', objective: 'Active persisted goal' },
      now: 1_750_000_000_000,
      nextGoalId: 'goal-active',
      cursor: { recordId: 'u1' },
    })!;
    const completeRecord = {
      ...activeRecord,
      goalId: 'goal-complete',
      objective: 'Done goal',
      status: 'complete' as const,
    };

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let waitForSecond!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      waitForSecond = resolve;
    });

    registerGoalsRoutes(app, {
      boundWorkspace: WS_BOUND,
      bridge: {
        listWorkspaceSessions: () => sessions,
        getSessionGoal: async () => {
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      },
      readPersistedGoal: async (sessionId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (sessionId === 's-active') {
            releaseFirst();
            await bothEntered;
            return { v: 2, goal: activeRecord, activity: 'idle' };
          }
          if (sessionId === 's-complete') {
            await firstEntered;
            waitForSecond();
            return { v: 2, goal: completeRecord, activity: 'idle' };
          }
          if (sessionId === 's-conflict') return 'conflict';
          if (sessionId === 's-throw') throw new Error('disk read failed');
          return undefined;
        } finally {
          inFlight -= 1;
        }
      },
    });

    const res = await request(app).get('/goals');
    expect(res.status).toBe(200);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(res.body.droppedCount).toBe(2);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0]).toMatchObject({
      sessionId: 's-active',
      condition: 'Active persisted goal',
      readOnly: true,
    });
  });

  it('retries persisted goal read once on SessionTranscriptSnapshotUnavailableError and scopes qualified /workspaces/:ws/goals', async () => {
    const app = express();
    const activeRecord = reduceGoalControl(null, {
      request: { action: 'create', objective: 'Retryable race goal' },
      now: 1_750_000_000_000,
      nextGoalId: 'goal-race',
      cursor: { recordId: 'u1' },
    })!;
    let readCalls = 0;
    registerGoalsRoutes(app, {
      boundWorkspace: WS_BOUND,
      bridge: {
        listWorkspaceSessions: () => [
          {
            sessionId: 's-race',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-06-01T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
        getSessionGoal: async () => {
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      },
      readPersistedGoal: async (sessionId) => {
        readCalls += 1;
        if (readCalls === 1) {
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        return { v: 2, goal: activeRecord, activity: 'idle' };
      },
    });
    const retryRes = await request(app).get('/goals');
    expect(retryRes.status).toBe(200);
    expect(readCalls).toBe(2);
    expect(retryRes.body.droppedCount).toBe(0);
    expect(retryRes.body.goals).toHaveLength(1);
    expect(retryRes.body.goals[0]).toMatchObject({
      sessionId: 's-race',
      condition: 'Retryable race goal',
      readOnly: true,
    });

    const primaryDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-qgoals-pri-')),
    );
    const secondaryDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-qgoals-sec-')),
    );
    const sidPrimary = '44444444-5555-6666-7777-888888888881';
    const sidSecondary = '44444444-5555-6666-7777-888888888882';
    try {
      await seedPersistedSession(primaryDir, sidPrimary, {
        withActiveGoal: true,
        objective: 'Primary-only goal',
      });
      await seedPersistedSession(secondaryDir, sidSecondary, {
        withActiveGoal: true,
        objective: 'Secondary-only goal',
      });
      const primaryBridge = fakeBridge({
        getSessionGoalImpl: async () => {
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      });
      const secondaryBridge = fakeBridge({
        getSessionGoalImpl: async () => {
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      });
      secondaryBridge.listWorkspaceSessions = () => [
        {
          sessionId: sidSecondary,
          workspaceCwd: secondaryDir,
          createdAt: '2026-06-01T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          pendingInteractionCount: 0,
          hasTurnError: false,
        },
      ];
      const serveApp = createServeApp(
        { ...baseOpts, workspace: primaryDir },
        undefined,
        {
          workspaceRegistry: createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'primary-ws',
              workspaceCwd: primaryDir,
              primary: true,
              bridge: primaryBridge,
            }),
            makeWorkspaceRuntimeForTest({
              workspaceId: 'secondary-ws',
              workspaceCwd: secondaryDir,
              primary: false,
              bridge: secondaryBridge as unknown as AcpSessionBridge,
            }),
          ]),
        },
      );
      const qRes = await request(serveApp)
        .get('/workspaces/secondary-ws/goals')
        .set('Host', HOST);
      expect(qRes.status).toBe(200);
      expect(qRes.body.droppedCount).toBe(0);
      expect(qRes.body.goals).toHaveLength(1);
      expect(qRes.body.goals[0]).toMatchObject({
        sessionId: sidSecondary,
        condition: 'Secondary-only goal',
        readOnly: true,
      });
    } finally {
      await fs.rm(primaryDir, { recursive: true, force: true });
      await fs.rm(secondaryDir, { recursive: true, force: true });
    }
  });
});

describe('ACP -32601 secondary route and helper branches', () => {
  it('cleans up prepared worktree and returns 501 when worktree branch rejects with -32601', async () => {
    const repo = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-wt-branch-')),
    );
    try {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repo,
      });
      await execFileAsync('git', ['config', 'user.name', 'Test'], {
        cwd: repo,
      });
      await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
      await execFileAsync('git', ['add', '.'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

      const bridge = fakeBridge({
        summaryImpl: (sessionId) => {
          if (sessionId !== 'source-session') {
            throw new SessionNotFoundError(sessionId);
          }
          return {
            sessionId,
            workspaceCwd: repo,
            createdAt: '2026-06-01T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
            pendingInteractionCount: 0,
            hasTurnError: false,
          };
        },
      });
      bridge.getSessionExecutionSnapshot = () => ({
        workspaceCwd: repo,
        effectiveCwd: repo,
      });
      bridge.branchSession = vi
        .fn()
        .mockRejectedValue(wireMethodNotFound('qwen/control/session/branch'));

      const app = createServeApp({ ...baseOpts, workspace: repo }, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });

      const res = await request(app)
        .post('/session/source-session/branch')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({ worktree: { slug: 'unported-wt' } });

      expect(res.status).toBe(501);
      expect(res.body).toMatchObject({
        code: 'not_implemented',
        method: 'qwen/control/session/branch',
      });
      const wtPath = path.join(repo, '.qwen', 'worktrees', 'unported-wt');
      expect(existsSync(wtPath)).toBe(false);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('emits not_implemented SSE error frames on session and workspace generate routes', async () => {
    const bridge = fakeBridge();
    bridge.generateSessionContent = async function* () {
      throw wireMethodNotFound('qwen/control/session/generate');
      yield { type: 'done' } as never;
    };
    bridge.generateWorkspaceContent = async function* () {
      throw wireMethodNotFound('qwen/control/workspace/generate');
      yield { type: 'done' } as never;
    };

    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const created = await request(app)
      .post('/session')
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ cwd: WS_BOUND });
    const sessionId = created.body.sessionId as string;

    const sessionGen = await request(app)
      .post(`/session/${sessionId}/generate`)
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ prompt: 'summarize' });
    expect(sessionGen.status).toBe(200);
    expect(sessionGen.text).toContain('"code":"not_implemented"');
    expect(sessionGen.text).toContain('qwen/control/session/generate');

    const wsGen = await request(app)
      .post('/workspace/generate')
      .set('Host', HOST)
      .set('Origin', ORIGIN)
      .send({ prompt: 'summarize' });
    expect(wsGen.status).toBe(200);
    expect(wsGen.text).toContain('"code":"not_implemented"');
    expect(wsGen.text).toContain('qwen/control/workspace/generate');
  });

  it('preserves -32601 in AcpDispatcher for _qwen/workspace/memory/remember', async () => {
    type Deps = ConstructorParameters<typeof AcpDispatcher>;
    const dispatcher = new AcpDispatcher(
      {
        isWorkspaceMemoryRememberAvailable: async () => {
          throw wireMethodNotFound(
            'qwen/control/workspace/memory/remember/availability',
          );
        },
      } as unknown as Deps[0],
      '/workspace',
      () => ({}),
      {} as Deps[3],
      {} as Deps[4],
      {} as Deps[5],
    );

    const send = vi.fn();
    await dispatcher.handle(
      { sendConn: send, clientId: 'c1' } as unknown as Parameters<
        AcpDispatcher['handle']
      >[0],
      {
        jsonrpc: '2.0',
        id: 1,
        method: '_qwen/workspace/memory/remember',
        params: { content: 'save this' },
      },
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: -32601,
          data: expect.objectContaining({
            errorKind: 'not_implemented',
            httpStatus: 501,
            method: 'qwen/control/workspace/memory/remember/availability',
          }),
        }),
      }),
    );
  });

  it('degrades daemon-status workspace.mcp and workspace.tools cleanly on -32601', async () => {
    const options = makeOptions();
    options.workspace.getWorkspaceMcpStatus = async () => {
      throw wireMethodNotFound('qwen/status/workspace/mcp');
    };
    options.bridge.getWorkspaceToolsStatus = async () => {
      throw wireMethodNotFound('qwen/status/workspace/tools');
    };
    const status = await buildDaemonStatusResponse('full', options);
    expect(status.full?.workspace['mcp']?.status).toBe('ok');
    expect(status.full?.workspace['tools']?.status).toBe('ok');
  });

  it('falls back to persisted context/goal and surfaces SessionConflictError on conflict', async () => {
    const wsDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-ws-ctx-')),
    );
    const sidOk = '33333333-4444-5555-6666-777777777771';
    const sidConflict = '33333333-4444-5555-6666-777777777772';
    try {
      await seedPersistedSession(wsDir, sidOk, { withActiveGoal: true });
      await seedPersistedSession(wsDir, sidConflict, {
        withActiveGoal: true,
        archiveDuplicate: true,
      });
      const bridge = fakeBridge({
        sessionContextImpl: async () => {
          throw wireMethodNotFound('qwen/status/session/context');
        },
        getSessionGoalImpl: async () => {
          throw wireMethodNotFound('qwen/control/session/goal/get');
        },
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'ws-ctx',
        workspaceCwd: wsDir,
        primary: true,
        bridge,
      });

      const ctx = await readWorkspaceSessionContext(runtime, sidOk, true);
      expect(ctx.source).toBe('persisted');

      const goal = await readWorkspaceSessionGoal(runtime, sidOk, true);
      expect(goal.source).toBe('persisted');
      expect(goal.snapshot.goal?.objective).toBe('Keep tests green');

      await expect(
        readWorkspaceSessionContext(runtime, sidConflict, true),
      ).rejects.toBeInstanceOf(SessionConflictError);
      await expect(
        readWorkspaceSessionGoal(runtime, sidConflict, true),
      ).rejects.toBeInstanceOf(SessionConflictError);
    } finally {
      await fs.rm(wsDir, { recursive: true, force: true });
    }
  });

  it('rolls back orphan session and worktree before returning 501 from finalizeWorktreeEntryAfterSpawn on -32601', async () => {
    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-wt-init-')),
    );
    try {
      const wtDir = path.join(tmpRoot, 'wt');
      await fs.mkdir(wtDir, { recursive: true });
      const events: string[] = [];
      let statusCode = 0;
      let body: unknown;
      const res = {
        status: (code: number) => {
          events.push(`status:${code}`);
          statusCode = code;
          return {
            json: (payload: unknown) => {
              body = payload;
            },
          };
        },
      };
      const deleteOrphanSession = vi.fn(async () => {
        events.push('deleteOrphanSession');
        return true;
      });
      const removeWorktree = vi.fn(async () => {
        events.push('removeWorktree');
        return { success: true as const };
      });
      const result = await finalizeWorktreeEntryAfterSpawn({
        bridge: {
          changeSessionCwd: vi.fn(async () => {
            throw wireMethodNotFound('qwen/control/session/cd');
          }),
          setSessionWorktree: vi.fn(),
        },
        session: { sessionId: 's-wt', workspaceCwd: tmpRoot },
        workspaceCwd: tmpRoot,
        worktreeMeta: { slug: 'wt', path: wtDir, branch: 'wt-branch' },
        allowedRoots: [tmpRoot],
        deleteOrphanSession,
        removeWorktree,
        res,
        daemonLog: undefined,
      });
      expect(result).toBeUndefined();
      expect(statusCode).toBe(501);
      expect(body).toMatchObject({
        code: 'not_implemented',
        method: 'qwen/control/session/cd',
      });
      expect(deleteOrphanSession).toHaveBeenCalledTimes(1);
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'deleteOrphanSession',
        'removeWorktree',
        'status:501',
      ]);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns 501 not_implemented from workspace memory import batches on -32601', async () => {
    const primaryBridge = fakeBridge();
    const secondaryBridge = fakeBridge();
    secondaryBridge.isWorkspaceMemoryRememberAvailable = async () => {
      throw wireMethodNotFound(
        'qwen/control/workspace/memory/remember/availability',
      );
    };
    const primaryRuntime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-ws',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge: primaryBridge,
    });
    const secondaryDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-mem-import-')),
    );
    try {
      const secondaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'secondary-ws',
        workspaceCwd: secondaryDir,
        primary: false,
        bridge: secondaryBridge as unknown as AcpSessionBridge,
      });
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: createWorkspaceRegistry([
          primaryRuntime,
          secondaryRuntime,
        ]),
      });

      const res = await request(app)
        .post('/workspaces/secondary-ws/memory/import/batches')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({ source: { kind: 'text', text: 'remember this' } });
      expect(res.status).toBe(501);
      expect(res.body).toMatchObject({
        code: 'not_implemented',
        method: 'qwen/control/workspace/memory/remember/availability',
      });
    } finally {
      await fs.rm(secondaryDir, { recursive: true, force: true });
    }
  });

  it('degrades workspace-qualified /workspaces/:ws/runtime/mcp, tools, and skills routes on -32601', async () => {
    const primaryBridge = fakeBridge();
    const secondaryBridge = fakeBridge({
      workspaceMcpImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp');
      },
      workspaceMcpToolsImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp_tools');
      },
      workspaceMcpResourcesImpl: async () => {
        throw wireMethodNotFound('qwen/status/workspace/mcp_resources');
      },
    });
    secondaryBridge.getWorkspaceToolsStatus = async () => {
      throw wireMethodNotFound('qwen/status/workspace/tools');
    };
    secondaryBridge.getWorkspaceRuntimeLifecycleSnapshot = () => ({
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      activeWork: false,
    });
    secondaryBridge.queryWorkspaceStatus = async (method) => {
      throw wireMethodNotFound(method);
    };

    const primaryRuntime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-ws',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge: primaryBridge,
    });
    const secondaryDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-sec-ws-')),
    );
    try {
      const secondaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'secondary-ws',
        workspaceCwd: secondaryDir,
        primary: false,
        bridge: secondaryBridge as unknown as AcpSessionBridge,
        workspaceService: {
          getWorkspaceMcpStatus: async () => {
            throw wireMethodNotFound('qwen/status/workspace/mcp');
          },
          getWorkspaceSkillsRuntimeStatus: async () => {
            throw wireMethodNotFound('qwen/status/workspace/skills');
          },
        } as unknown as ReturnType<
          typeof makeWorkspaceRuntimeForTest
        >['workspaceService'],
      });
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: createWorkspaceRegistry([
          primaryRuntime,
          secondaryRuntime,
        ]),
      });

      const mcp = await request(app)
        .get('/workspaces/secondary-ws/runtime/mcp')
        .set('Host', HOST);
      expect(mcp.status).toBe(200);
      expect(mcp.body).toMatchObject({
        workspaceCwd: secondaryDir,
        initialized: false,
        servers: [],
      });

      const tools = await request(app)
        .get('/workspaces/secondary-ws/runtime/mcp/srv/tools')
        .set('Host', HOST);
      expect(tools.status).toBe(200);
      expect(tools.body).toMatchObject({
        workspaceCwd: secondaryDir,
        serverName: 'srv',
        initialized: false,
        runtimeEpoch: 4,
        acpChannelLive: false,
        tools: [],
        errors: [{ kind: 'mcp_tools', status: 'not_started' }],
      });

      const resources = await request(app)
        .get('/workspaces/secondary-ws/runtime/mcp/srv/resources')
        .set('Host', HOST);
      expect(resources.status).toBe(200);
      expect(resources.body).toMatchObject({
        workspaceCwd: secondaryDir,
        serverName: 'srv',
        initialized: false,
        runtimeEpoch: 4,
        acpChannelLive: false,
        resources: [],
        errors: [{ kind: 'mcp_resources', status: 'not_started' }],
      });

      const wsTools = await request(app)
        .get('/workspaces/secondary-ws/tools')
        .set('Host', HOST);
      expect(wsTools.status).toBe(200);
      expect(wsTools.body).toMatchObject({
        workspaceCwd: secondaryDir,
        initialized: true,
        acpChannelLive: true,
        tools: [],
      });

      const qMcp = await request(app)
        .get('/workspaces/secondary-ws/mcp')
        .set('Host', HOST);
      expect(qMcp.status).toBe(200);
      expect(qMcp.body).toMatchObject({
        workspaceCwd: secondaryDir,
        initialized: false,
        servers: [],
      });

      const qMcpTools = await request(app)
        .get('/workspaces/secondary-ws/mcp/srv/tools')
        .set('Host', HOST);
      expect(qMcpTools.status).toBe(200);
      expect(qMcpTools.body).toMatchObject({
        workspaceCwd: secondaryDir,
        serverName: 'srv',
        initialized: false,
        runtimeEpoch: 4,
        acpChannelLive: false,
        tools: [],
        errors: [{ kind: 'mcp_tools', status: 'not_started' }],
      });

      const qMcpResources = await request(app)
        .get('/workspaces/secondary-ws/mcp/srv/resources')
        .set('Host', HOST);
      expect(qMcpResources.status).toBe(200);
      expect(qMcpResources.body).toMatchObject({
        workspaceCwd: secondaryDir,
        serverName: 'srv',
        initialized: false,
        runtimeEpoch: 4,
        acpChannelLive: false,
        resources: [],
        errors: [{ kind: 'mcp_resources', status: 'not_started' }],
      });

      const skills = await request(app)
        .get('/workspaces/secondary-ws/runtime/skills')
        .set('Host', HOST);
      expect(skills.status).toBe(200);
      expect(skills.body).toMatchObject({
        workspaceCwd: secondaryDir,
        initialized: false,
        skills: [],
      });
    } finally {
      await fs.rm(secondaryDir, { recursive: true, force: true });
    }
  });

  it('persists experimental.sessionWorkflow and returns 200 with requiresRestart when live push rejects with -32601', async () => {
    const wsDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-sw-setting-')),
    );
    try {
      const bridge = fakeBridge();
      const published: unknown[] = [];
      bridge.publishWorkspaceEvent = (event) => {
        published.push(event);
      };
      bridge.invokeWorkspaceCommand = async (method, ..._args) => {
        throw wireMethodNotFound(method);
      };
      const persistSetting = vi.fn(
        async (_ws: string, _scope: unknown, _key: string, value: unknown) => {
          await fs.mkdir(path.join(wsDir, '.qwen'), { recursive: true });
          await fs.writeFile(
            path.join(wsDir, '.qwen', 'settings.json'),
            JSON.stringify({ experimental: { sessionWorkflow: value } }),
          );
        },
      );
      const app = createServeApp({ ...baseOpts, workspace: wsDir }, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
        persistSetting,
      });

      const res = await request(app)
        .post('/workspace/settings')
        .set('Host', HOST)
        .set('Origin', ORIGIN)
        .send({
          scope: 'workspace',
          key: 'experimental.sessionWorkflow',
          value: true,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        key: 'experimental.sessionWorkflow',
        scope: 'workspace',
        value: true,
        requiresRestart: true,
      });
      const persisted = JSON.parse(
        await fs.readFile(path.join(wsDir, '.qwen', 'settings.json'), 'utf-8'),
      ) as { experimental?: { sessionWorkflow?: boolean } };
      expect(persisted.experimental?.sessionWorkflow).toBe(true);
      expect(published).toContainEqual(
        expect.objectContaining({
          type: 'settings_changed',
          data: expect.objectContaining({
            key: 'experimental.sessionWorkflow',
            value: true,
            scope: 'workspace',
          }),
        }),
      );

      const secDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'serve-acp-sw-qsetting-')),
      );
      try {
        const secBridge = fakeBridge();
        const secPublished: unknown[] = [];
        secBridge.publishWorkspaceEvent = (event) => {
          secPublished.push(event);
        };
        secBridge.invokeWorkspaceCommand = async (method, ..._args) => {
          throw wireMethodNotFound(method);
        };
        const qPersist = vi.fn(
          async (
            targetWs: string,
            _scope: unknown,
            _key: string,
            value: unknown,
          ) => {
            await fs.mkdir(path.join(targetWs, '.qwen'), { recursive: true });
            await fs.writeFile(
              path.join(targetWs, '.qwen', 'settings.json'),
              JSON.stringify({ experimental: { sessionWorkflow: value } }),
            );
          },
        );
        const qApp = createServeApp(
          { ...baseOpts, workspace: wsDir },
          undefined,
          {
            persistSetting: qPersist,
            workspaceRegistry: createWorkspaceRegistry([
              makeWorkspaceRuntimeForTest({
                workspaceId: 'primary-ws',
                workspaceCwd: wsDir,
                primary: true,
                bridge: fakeBridge(),
              }),
              makeWorkspaceRuntimeForTest({
                workspaceId: 'secondary-ws',
                workspaceCwd: secDir,
                primary: false,
                bridge: secBridge as unknown as AcpSessionBridge,
              }),
            ]),
          },
        );
        const qRes = await request(qApp)
          .post('/workspaces/secondary-ws/settings')
          .set('Host', HOST)
          .set('Origin', ORIGIN)
          .send({
            scope: 'workspace',
            key: 'experimental.sessionWorkflow',
            value: true,
          });
        expect(qRes.status).toBe(200);
        expect(qRes.body).toMatchObject({
          key: 'experimental.sessionWorkflow',
          scope: 'workspace',
          value: true,
          requiresRestart: true,
        });
        expect(qPersist).toHaveBeenCalledWith(
          secDir,
          'Workspace',
          'experimental.sessionWorkflow',
          true,
          expect.any(Function),
        );
        expect(secPublished).toContainEqual(
          expect.objectContaining({
            type: 'settings_changed',
            data: expect.objectContaining({
              key: 'experimental.sessionWorkflow',
              value: true,
              scope: 'workspace',
            }),
          }),
        );
      } finally {
        await fs.rm(secDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(wsDir, { recursive: true, force: true });
    }
  });
});
