/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Request } from 'express';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  SessionService,
  SessionOrganizationService,
  Storage,
  getCronFilePath,
  readCronTasks,
  cronTaskLegacyDeletionId,
  removeCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  BridgeClientRequestContext,
  CloseSessionOpts,
} from '@qwen-code/acp-bridge';
import {
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
  createScheduledTaskWithExistingSession,
  scheduledTaskSessionName,
  resetLoopWakeupSkipWarningsForTesting,
  setLoopWakeupsAggregationDeadlineForTesting,
} from './scheduled-tasks.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { removeTasksForSessions } from '../scheduled-task-session-lifecycle.js';
import { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';

const stderrLines = vi.hoisted(() => [] as string[]);

vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/stdioHelpers.js')>()),
  writeStderrLine: (line: string) => stderrLines.push(line),
}));

function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}

const CALLER_SESSION_ID = '10000000-0000-4000-8000-000000000001';
const MISSING_SESSION_ID = '10000000-0000-4000-8000-000000000002';
const OTHER_SESSION_ID = '10000000-0000-4000-8000-000000000003';
const BUSY_SESSION_ID = '10000000-0000-4000-8000-000000000004';
const SECONDARY_SESSION_ID = '10000000-0000-4000-8000-000000000005';

/** Stub session bridge: mints sequential fake session ids and records spawns /
 * closes so tests can assert binding and rollback without a real child. */
interface StubBridge {
  spawnOrAttach(req: {
    workspaceCwd: string;
    modelServiceId?: string;
    sessionScope?: 'single' | 'thread';
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<{ sessionId: string; modelApplied?: boolean }>;
  sendPrompt(
    sessionId: string,
    req: { sessionId: string; prompt: Array<{ type: 'text'; text: string }> },
    signal?: AbortSignal,
    context?: { onPromptAdmitted?: () => void },
  ): Promise<unknown>;
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<unknown>;
  ensureDefaultSessionPersisted(sessionId: string): Promise<void>;
  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      titleSource?: 'manual' | 'auto';
    },
  ): unknown;
  getSessionSummary(sessionId: string): {
    sessionId: string;
    workspaceCwd: string;
    hasActivePrompt: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  };
  listWorkspaceSessions(workspaceCwd: string): Array<{
    sessionId: string;
    workspaceCwd: string;
  }>;
  getSessionWakeupStatus(sessionId: string): Promise<{
    v: 1;
    sessionId: string;
    pendingWakeup: null | {
      id: string;
      fireAtMs: number;
      createdAt: number;
      prompt: string;
      todoWorkChainId?: string;
    };
  }>;
  wakeupBySession: Map<
    string,
    {
      id: string;
      fireAtMs: number;
      createdAt: number;
      prompt: string;
      todoWorkChainId?: string;
    }
  >;
  wakeupFailSessions: Set<string>;
  wakeupStatusCalls: string[];
  listSessionsError?: Error | null;
  liveSessions: Map<
    string,
    {
      sessionId: string;
      workspaceCwd: string;
      hasActivePrompt: boolean;
      pendingInteractionCount?: number;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    }
  >;
  markSessionCatalogChanged: ReturnType<typeof vi.fn>;
  spawned: string[];
  spawnScopes: Array<'single' | 'thread' | undefined>;
  spawnSources: Array<{ sourceType?: string; sourceId?: string }>;
  spawnParents: Array<string | undefined>;
  spawnModels: Array<string | undefined>;
  prompts: Array<{ sessionId: string; text: string }>;
  closed: string[];
  closeOptions: Array<CloseSessionOpts | undefined>;
  persisted: string[];
  named: Array<{
    sessionId: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
  }>;
  failNext: boolean | Error;
  modelApplied?: boolean;
  persistenceError?: Error;
}

function makeStubBridge(): StubBridge {
  let seq = 0;
  const bridge: StubBridge = {
    spawned: [],
    spawnScopes: [],
    spawnSources: [],
    spawnParents: [],
    spawnModels: [],
    prompts: [],
    closed: [],
    closeOptions: [],
    persisted: [],
    named: [],
    markSessionCatalogChanged: vi.fn(),
    failNext: false,
    liveSessions: new Map(),
    wakeupBySession: new Map(),
    wakeupFailSessions: new Set(),
    wakeupStatusCalls: [],
    listSessionsError: null,
    async spawnOrAttach(req) {
      if (bridge.failNext) {
        const error = bridge.failNext;
        bridge.failNext = false;
        throw error === true ? new Error('spawn failed') : error;
      }
      const sessionId = `sess-${++seq}`;
      bridge.spawned.push(sessionId);
      bridge.spawnScopes.push(req.sessionScope);
      bridge.spawnParents.push(req.parentSessionId);
      bridge.spawnModels.push(req.modelServiceId);
      bridge.spawnSources.push({
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
        ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
      });
      bridge.liveSessions.set(sessionId, {
        sessionId,
        workspaceCwd: req.workspaceCwd,
        hasActivePrompt: false,
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
      });
      return {
        sessionId,
        ...(req.modelServiceId !== undefined &&
        bridge.modelApplied !== undefined
          ? { modelApplied: bridge.modelApplied }
          : {}),
      };
    },
    async sendPrompt(sessionId, req, _signal, context) {
      bridge.prompts.push({ sessionId, text: req.prompt[0]?.text ?? '' });
      context?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' };
    },
    async closeSession(sessionId, _context, opts) {
      bridge.closed.push(sessionId);
      bridge.closeOptions.push(opts);
      bridge.liveSessions.delete(sessionId);
      return undefined;
    },
    async ensureDefaultSessionPersisted(sessionId: string) {
      if (bridge.persistenceError) throw bridge.persistenceError;
      if (!bridge.liveSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      bridge.persisted.push(sessionId);
    },
    updateSessionMetadata(sessionId, metadata) {
      bridge.named.push({ sessionId, ...metadata });
      return metadata;
    },
    getSessionSummary(sessionId) {
      const summary = bridge.liveSessions.get(sessionId);
      if (!summary) throw new SessionNotFoundError(sessionId);
      return summary;
    },
    listWorkspaceSessions(workspaceCwd) {
      if (bridge.listSessionsError) throw bridge.listSessionsError;
      return [...bridge.liveSessions.values()]
        .filter((summary) => summary.workspaceCwd === workspaceCwd)
        .map((summary) => ({
          sessionId: summary.sessionId,
          workspaceCwd: summary.workspaceCwd,
        }));
    },
    async getSessionWakeupStatus(sessionId) {
      bridge.wakeupStatusCalls.push(sessionId);
      if (bridge.wakeupFailSessions.has(sessionId)) {
        throw new Error(`session ${sessionId} no longer exists`);
      }
      const pending = bridge.wakeupBySession.get(sessionId);
      return {
        v: 1 as const,
        sessionId,
        pendingWakeup: pending ? { ...pending } : null,
      };
    },
  };
  return bridge;
}

function addLiveSession(
  bridge: StubBridge,
  sessionId: string,
  workspaceCwd: string,
  options: {
    busy?: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } = {},
): void {
  bridge.liveSessions.set(sessionId, {
    sessionId,
    workspaceCwd,
    hasActivePrompt: options.busy === true,
    ...(options.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: options.pendingInteractionCount }
      : {}),
    ...(options.parentSessionId !== undefined
      ? { parentSessionId: options.parentSessionId }
      : {}),
    ...(options.sourceType ? { sourceType: options.sourceType } : {}),
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
}

interface Harness {
  app: express.Application;
  scratch: string;
  workspace: string;
  bridge: StubBridge;
  cleanupSession: ReturnType<typeof vi.fn>;
  channelDeliveryAuthorizations: ChannelDeliveryAuthorizationStore;
}

async function makeHarness(
  runtimeTrusted?: boolean,
  generationGuard?: WorkspaceRuntime['generationGuard'],
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-route-'));
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(workspace, { recursive: true });
  // The durable tasks file lands under the runtime base dir, not the real
  // ~/.qwen — redirect it into the scratch dir for the duration of the test.
  Storage.setRuntimeBaseDir(scratch);

  const bridge = makeStubBridge();
  const channelDeliveryAuthorizations = new ChannelDeliveryAuthorizationStore();
  const getRuntime =
    runtimeTrusted === undefined
      ? undefined
      : () =>
          ({
            workspaceId: 'primary',
            workspaceCwd: workspace,
            sessionRuntimeBaseDir: scratch,
            primary: true,
            trusted: runtimeTrusted,
            bridge,
            generationGuard,
          }) as unknown as WorkspaceRuntime;
  const cleanupSession = vi.fn(
    async (_runtime: WorkspaceRuntime, sessionId: string) => {
      await bridge.closeSession(sessionId);
      await new SessionService(workspace, {
        runtimeBaseDir: scratch,
      }).removeSession(sessionId);
    },
  );
  const app = express();
  app.use(express.json());
  registerScheduledTasksRoutes(app, {
    boundWorkspace: workspace,
    // Non-strict mutate is a passthrough (matches the loopback web-shell).
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge,
    channelDeliveryAuthorizations,
    ...(getRuntime ? { getRuntime, cleanupSession } : {}),
  });
  return {
    app,
    scratch,
    workspace,
    bridge,
    cleanupSession,
    channelDeliveryAuthorizations,
  };
}

async function teardown(h: Harness): Promise<void> {
  Storage.setRuntimeBaseDir(null);
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

function closeGenerationDuringCronCommit(): WorkspaceRuntime['generationGuard'] {
  let open = true;
  let checks = 0;
  return {
    get closed() {
      return !open;
    },
    assertOpen() {
      checks += 1;
      if (!open) {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      }
      if (checks === 3) queueMicrotask(() => (open = false));
    },
    close() {
      open = false;
    },
  };
}

describe('scheduled-tasks routes', () => {
  let h: Harness;

  beforeEach(async () => {
    stderrLines.length = 0;
    resetLoopWakeupSkipWarningsForTesting();
    setLoopWakeupsAggregationDeadlineForTesting(undefined);
    h = await makeHarness();
  });

  afterEach(async () => {
    await teardown(h);
  });

  it('rejects primary scheduled-task writes after trust is revoked', async () => {
    await teardown(h);
    h = await makeHarness(false);

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'blocked' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(h.bridge.spawned).toHaveLength(0);
  });

  it('returns 503 and removes the new session when generation closes after spawn', async () => {
    await teardown(h);
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });
    const spawn = h.bridge.spawnOrAttach.bind(h.bridge);
    h.bridge.spawnOrAttach = async (input) => {
      const session = await spawn(input);
      generationOpen = false;
      return session;
    };

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.cleanupSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: h.workspace }),
      'sess-1',
    );
    expect(h.bridge.closed).toEqual(['sess-1']);
    await expect(
      fsp.readFile(getCronFilePath(h.workspace), 'utf8'),
    ).rejects.toThrow();
  });

  it('does not spawn a session when generation closes during the cap precheck', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks === 2) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridge.spawned).toEqual([]);
  });

  it('rolls back the task and session when generation closes after commit', async () => {
    await teardown(h);
    let checks = 0;
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        checks += 1;
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
        if (checks === 5) {
          queueMicrotask(() => {
            generationOpen = false;
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridge.closed).toEqual(['sess-1']);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  const create = (body: Record<string, unknown>) =>
    request(h.app).post('/scheduled-tasks').send(body);

  it('returns an empty list initially', async () => {
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, tasks: [], wakeups: [] });
  });

  it('creates a task (normalized view) and lists it', async () => {
    const res = await create({
      name: 'Digest',
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Digest',
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      recurring: true,
      enabled: true,
      sessionMode: 'persistent',
    });
    expect(typeof res.body.id).toBe('string');

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toHaveLength(1);
    expect(list.body.tasks[0].id).toBe(res.body.id);
  });

  it('creates a gated task: the view carries the gate, the file carries its downgrade fuse', async () => {
    const res = await create({
      cron: '*/2 * * * *',
      prompt: 'handle the events below',
      gate: '  ./probe.sh --gate  ',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      gate: './probe.sh --gate',
      gateStatus: null,
      recurring: true,
      enabled: true,
    });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
    const plain = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(plain.body).toMatchObject({ gate: null, gateStatus: null });
  });

  it('rejects an invalid gate and a gate on a one-shot, creating nothing', async () => {
    // The wrapper forms reach the same `backgroundsAnyPart` check as
    // `cron_create`: an `&` inside the script, behind a prefix too.
    for (const gate of [
      '',
      '   ',
      'sleep 5 &',
      "bash -c './probe.sh &'",
      "nohup bash -c './probe.sh &'",
      '# waiting for the token',
      'x'.repeat(2049),
      7,
    ]) {
      const res = await create({ cron: '0 9 * * *', prompt: 'p', gate });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_gate');
    }
    const oneShot = await create({
      cron: '30 14 28 2 *',
      prompt: 'p',
      recurring: false,
      gate: './probe.sh',
    });
    expect(oneShot.status).toBe(400);
    expect(oneShot.body.code).toBe('gate_requires_recurring');
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  it('sets, replaces and clears a gate via PATCH, starting its status over', async () => {
    const created = await create({ cron: '*/2 * * * *', prompt: 'p' });
    const id = created.body.id as string;

    const set = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './probe.sh' });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ gate: './probe.sh', gateStatus: null });

    // A status the scheduler recorded for the old command does not describe
    // the new one.
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((t) =>
        t.id === id
          ? {
              ...t,
              gateStatus: {
                lastAt: 1_700_000_000_000,
                lastOutcome: 'quiet',
                quietSinceDelivery: 3,
                consecutiveFailures: 0,
              },
            }
          : t,
      ),
    );
    const same = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './probe.sh', prompt: 'p2' });
    expect(same.body.gateStatus).toMatchObject({ quietSinceDelivery: 3 });
    const replaced = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './other.sh' });
    expect(replaced.body).toMatchObject({
      gate: './other.sh',
      gateStatus: null,
    });
    expect((await readCronTasks(h.workspace))[0]).toMatchObject({
      gate: './other.sh',
      condition: './other.sh',
    });

    const oneShot = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ recurring: false });
    expect(oneShot.status).toBe(400);
    expect(oneShot.body.code).toBe('gate_requires_recurring');

    const cleared = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ gate: null, gateStatus: null });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).not.toHaveProperty('gate');
    expect(stored).not.toHaveProperty('condition');
    expect(stored).not.toHaveProperty('gateStatus');

    const invalid = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: 'sleep 5 &' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_gate');
  });

  it('keeps an existing one-shot gated task editable and refuses only a new one-shot gate', async () => {
    // Such a task comes from an older daemon or a hand edit: other edits and
    // clearing the gate must still go through.
    await seedTask({
      id: 'oneshot-gated',
      cron: '30 14 28 2 *',
      prompt: 'p',
      recurring: false,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: true,
      sessionId: 'sess-oneshot-gated',
      gate: './probe.sh',
      condition: './probe.sh',
    });
    const disable = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ enabled: false });
    expect(disable.status).toBe(200);
    // A client that re-sends fields it did not change makes no new one-shot
    // gate either.
    const resent = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ prompt: 'p2', gate: './probe.sh', recurring: false });
    expect(resent.status).toBe(200);
    const regate = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ gate: './other.sh' });
    expect(regate.status).toBe(400);
    expect(regate.body.code).toBe('gate_requires_recurring');
    const cleared = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ gate: null });
    expect(cleared.status).toBe(200);
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).not.toHaveProperty('gate');
    expect(stored).not.toHaveProperty('condition');
    expect(stored).toMatchObject({ enabled: false, prompt: 'p2' });
  });

  it('refuses a gate edit on a legacy guarded task so its condition is never stripped', async () => {
    await seedTask({
      id: 'legacy-guard',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-guard',
      condition: 'only when files changed',
    });
    for (const body of [{ gate: './probe.sh' }, { gate: null }]) {
      const res = await request(h.app)
        .patch('/scheduled-tasks/legacy-guard')
        .send(body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('task_legacy_unsupported');
    }
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({ condition: 'only when files changed' });
    expect(stored).not.toHaveProperty('gate');
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0]).toMatchObject({ enabled: false, gate: null });
  });

  it('asks the model to run the gate itself on a manual per-run fire', async () => {
    const created = await create({
      cron: '*/2 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      gate: './probe.sh --gate',
    });
    expect(created.status).toBe(201);
    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );
    expect(run.status).toBe(200);
    const text = h.bridge.prompts[0]?.text ?? '';
    expect(text).toContain('Trigger: manual');
    expect(text).toContain('Manual run of a gated scheduled task.');
    // Sent as written: permission rules match the command the model runs.
    expect(text).toContain('\n./probe.sh --gate\n');
    expect(text).toMatch(/\n\nreview the next PR$/);
  });

  it('dispatches each manual per-run fire into a fresh child session', async () => {
    const created = await create({
      name: 'Review PRs',
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    expect(created.body.sessionMode).toBe('per_run');
    const controllerSessionId = created.body.sessionId as string;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(childSessionId).not.toBe(controllerSessionId);
    expect(h.bridge.spawnParents[1]).toBe(controllerSessionId);
    expect(h.bridge.spawnSources[1]).toEqual({
      sourceType: 'default',
      sourceId: `scheduled_task_run:${created.body.id}`,
    });
    expect(h.bridge.named[1]).toEqual({
      sessionId: childSessionId,
      // Task label + local trigger time, so runs are told apart in the list.
      displayName: expect.stringMatching(
        /^Review PRs · \d{2}-\d{2} \d{2}:\d{2}$/,
      ),
      titleSource: 'auto',
    });
    expect(h.bridge.prompts).toHaveLength(1);
    expect(h.bridge.prompts[0]).toMatchObject({ sessionId: childSessionId });
    expect(h.bridge.prompts[0]?.text).toContain('Scheduled task: Review PRs');
    expect(h.bridge.prompts[0]?.text).toContain(`Task ID: ${created.body.id}`);
    expect(h.bridge.prompts[0]?.text).toContain('Schedule: 0 * * * *');
    expect(h.bridge.prompts[0]?.text).toContain('Trigger: manual');
    expect(h.bridge.prompts[0]?.text).toContain(
      'This is a scheduled task run. Execute the instructions below now.',
    );
    expect(h.bridge.prompts[0]?.text).toMatch(/\n\nreview the next PR$/);
    expect(run.body.runs.at(-1)).toMatchObject({
      kind: 'manual',
      sessionId: childSessionId,
    });
    const stored = await readCronTasks(h.workspace);
    expect(stored[0]?.sessionMode).toBe('per_run');
    expect(stored[0]?.runs?.at(-1)?.sessionId).toBe(childSessionId);
  });

  it('applies the saved model and group to each manual per-run session', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });
    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(h.bridge.spawnModels[1]).toBe('qwen-max(openai)');
    expect(
      (await organization.readSnapshot()).sessions.get(childSessionId),
    ).toMatchObject({ groupId: group.id });
    expect(h.bridge.markSessionCatalogChanged).toHaveBeenCalled();
  });

  it('runs without a group when the saved group was deleted', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: group.id,
    });
    await organization.deleteGroup(group.id);

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(h.bridge.prompts).toContainEqual(
      expect.objectContaining({ sessionId: childSessionId }),
    );
    expect(
      (await organization.readSnapshot()).sessions.has(childSessionId),
    ).toBe(false);
    expect(stderrLines).toContainEqual(
      expect.stringMatching(/could not be assigned.*group not found/i),
    );
  });

  it('edits a task when the dialog re-sends its deleted group', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'original prompt',
      sessionMode: 'per_run',
      groupId: group.id,
    });
    await organization.deleteGroup(group.id);

    const updated = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({
        prompt: 'updated prompt',
        sessionMode: 'per_run',
        groupId: group.id,
      });

    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      prompt: 'updated prompt',
      groupId: group.id,
    });

    const rejected = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ groupId: 'another-missing-group' });

    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('group_not_found');
  });

  it('answers 404, not group_not_found, when the task id does not exist', async () => {
    // The missing-group probe runs before the mutation, so without an
    // explicit ordering the handler's own 404 was masked by the 400.
    const res = await request(h.app)
      .patch('/scheduled-tasks/no-such-task')
      .send({ groupId: 'missing-group' });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  it('rejects a missing group before creating the task session', async () => {
    const res = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: 'missing-group',
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('group_not_found');
    expect(h.bridge.spawned).toEqual([]);
  });

  it('validates per-run routing fields before creating the task session', async () => {
    const persistent = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'persistent',
      modelServiceId: 'qwen-max(openai)',
    });
    const emptyModel = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: '',
    });
    const longGroup = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: 'g'.repeat(MAX_CRON_TASK_ROUTING_ID_LENGTH + 1),
    });
    const unsafeModel = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: 'model\nqwen serve: forged',
    });

    expect(persistent.status).toBe(400);
    expect(persistent.body.code).toBe('session_routing_requires_per_run');
    expect(emptyModel.status).toBe(400);
    expect(emptyModel.body.code).toBe('invalid_model_service_id');
    expect(longGroup.status).toBe(400);
    expect(longGroup.body.code).toBe('invalid_group_id');
    expect(unsafeModel.status).toBe(400);
    expect(unsafeModel.body.code).toBe('invalid_model_service_id');
    expect(h.bridge.spawned).toEqual([]);
  });

  it('updates and clears per-run model and group routing', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
    });

    const updated = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({
        modelServiceId: 'qwen-max(openai)',
        groupId: group.id,
      });

    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });

    const unsafeGroup = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ groupId: 'group\nqwen serve: forged' });
    expect(unsafeGroup.status).toBe(400);
    expect(unsafeGroup.body.code).toBe('invalid_group_id');

    const persistent = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ sessionMode: 'persistent' });
    expect(persistent.status).toBe(200);
    expect(persistent.body).toMatchObject({
      sessionMode: 'persistent',
      modelServiceId: null,
      groupId: null,
    });
  });

  it('restores a per-run one-shot when fresh-session admission fails', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    h.bridge.failNext = true;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs).toHaveLength(1);
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
  });

  it('does not let a failed owner delete veto one-shot restoration', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(owned.status).toBe(201);
    const withFailedDispatch = await request(h.app)
      .patch(`/scheduled-tasks/${owned.body.id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(withFailedDispatch.status).toBe(200);
    const id = owned.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let genBeforeDelete: number | undefined;
    let staleDeleteStatus: number | undefined;
    let genAfterDelete: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const readGen = async () => {
        let generation: number | undefined;
        await updateCronTasks(h.workspace, (tasks) => tasks, {
          observeDeletionIds: [id],
          onDeletionGenerations: (generations) => {
            generation = generations.get(id);
          },
        });
        return generation;
      };
      genBeforeDelete = await readGen();
      const staleDelete = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({
          expectedSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        });
      staleDeleteStatus = staleDelete.status;
      genAfterDelete = await readGen();
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksDuringDispatch).toEqual([]);
    expect(genBeforeDelete).toBe(0);
    expect(staleDeleteStatus).toBe(404);
    expect(genAfterDelete).toBe(0);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        prompt: 'owned one-shot',
        sessionId: owned.body.sessionId,
        enabled: false,
        sessionMode: 'per_run',
      }),
    ]);
  });

  it('honours a legacy bare delete after consuming an owner-qualified run', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner-qualified consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    expect(created.status).toBe(201);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let childSessionId: string | undefined;
    let spawnParentSessionId: string | undefined;
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deleteStatus: number | undefined;
    let bareDeletionGeneration: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      childSessionId = child.sessionId;
      spawnParentSessionId = req.parentSessionId;
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const deleted = await request(h.app).delete(
        `/scheduled-tasks/${created.body.id}`,
      );
      deleteStatus = deleted.status;
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [created.body.id],
        onDeletionGenerations: (generations) => {
          bareDeletionGeneration = generations.get(created.body.id);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${created.body.id}/run`)
      .query({ expectedSessionId: created.body.sessionId });

    expect(childSessionId).not.toBe(created.body.sessionId);
    expect(spawnParentSessionId).toBe(created.body.sessionId);
    expect(tasksDuringDispatch).toEqual([]);
    expect(deleteStatus).toBe(404);
    expect(bareDeletionGeneration).toBe(1);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('does not restore a consumed one-shot after its owner deletes it again', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'same-owner consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(owned.status).toBe(201);
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${owned.body.id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(patched.status).toBe(200);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let duplicateDeleteStatus: number | undefined;
    let ownerDeletionGeneration: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const duplicateDelete = await request(h.app)
        .delete(`/scheduled-tasks/${owned.body.id}`)
        .query({ expectedSessionId: owned.body.sessionId });
      duplicateDeleteStatus = duplicateDelete.status;
      const deletionKey = JSON.stringify([owned.body.sessionId, owned.body.id]);
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [deletionKey],
        onDeletionGenerations: (generations) => {
          ownerDeletionGeneration = generations.get(deletionKey);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${owned.body.id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksDuringDispatch).toEqual([]);
    expect(duplicateDeleteStatus).toBe(404);
    expect(ownerDeletionGeneration).toBe(1);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it.each([
    { scenario: 'corrupt-rebuild', expectRestored: false },
    { scenario: 'eviction', expectRestored: false },
    { scenario: 'intact-no-delete', expectRestored: true },
    { scenario: 'intact-unrelated-delete', expectRestored: true },
  ] as const)(
    'rejects failed-dispatch restoration when deletion history is lost ($scenario)',
    async ({ scenario, expectRestored }) => {
      addLiveSession(
        h.bridge,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        h.workspace,
      );
      const owned = await create({
        cron: '0 0 1 1 *',
        prompt: `one-shot ${scenario}`,
        recurring: false,
        sessionMode: 'per_run',
        sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        modelServiceId: 'missing-model',
      });
      expect(owned.status).toBe(201);
      const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
      let deleteStatus: number | undefined;
      vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(
        async (req) => {
          const child = await originalSpawn(req);
          tasksDuringDispatch = await readCronTasks(h.workspace);
          if (scenario === 'corrupt-rebuild') {
            const deleted = await request(h.app)
              .delete(`/scheduled-tasks/${owned.body.id}`)
              .query({ expectedSessionId: owned.body.sessionId });
            deleteStatus = deleted.status;
            await fsp.writeFile(
              `${getCronFilePath(h.workspace)}.deletions`,
              '{corrupt',
            );
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: ['unrelated-after-corrupt'],
            });
          } else if (scenario === 'eviction') {
            const deleted = await request(h.app)
              .delete(`/scheduled-tasks/${owned.body.id}`)
              .query({ expectedSessionId: owned.body.sessionId });
            deleteStatus = deleted.status;
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: Array.from(
                { length: 10_000 },
                (_, i) => `evict-route-${i}`,
              ),
            });
          } else if (scenario === 'intact-unrelated-delete') {
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: ['unrelated-intact'],
            });
          }
          return { ...child, modelApplied: false };
        },
      );

      let runStatus: number | undefined;
      let runCode: string | undefined;
      try {
        const run = await request(h.app)
          .post(`/scheduled-tasks/${owned.body.id}/run`)
          .query({ expectedSessionId: owned.body.sessionId });
        runStatus = run.status;
        runCode = run.body.code;
      } finally {
        warn.mockRestore();
      }

      expect(tasksDuringDispatch).toEqual([]);
      if (scenario === 'corrupt-rebuild' || scenario === 'eviction') {
        expect(deleteStatus).toBe(404);
      }
      expect(runStatus).toBe(500);
      expect(runCode).toBe('scheduled_task_session_dispatch_failed');

      const remaining = await readCronTasks(h.workspace);
      if (expectRestored) {
        expect(remaining).toHaveLength(1);
        expect(remaining[0]).toMatchObject({
          id: owned.body.id,
          enabled: false,
        });
      } else {
        expect(remaining).toEqual([]);
      }
    },
  );

  it('honours an owner-qualified delete after a legacy run consumed the task', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'legacy consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    expect(owned.status).toBe(201);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deleteStatus: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const deleted = await request(h.app)
        .delete(`/scheduled-tasks/${owned.body.id}`)
        .query({ expectedSessionId: owned.body.sessionId });
      deleteStatus = deleted.status;
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(
      `/scheduled-tasks/${owned.body.id}/run`,
    );

    expect(tasksDuringDispatch).toEqual([]);
    expect(deleteStatus).toBe(404);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('keeps another owner’s delete from vetoing a one-shot recovery', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner B delete',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner A one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-id';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(patched.status).toBe(200);
    const generationOf = async (key: readonly unknown[]) => {
      const guardKey = JSON.stringify(key);
      let generation: number | undefined;
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [guardKey],
        onDeletionGenerations: (generations) => {
          generation = generations.get(guardKey);
        },
      });
      return generation;
    };
    const keys = [
      [other.body.sessionId, id],
      [owned.body.sessionId, id],
    ] as const;
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let sessionIdsDuringDispatch: Array<string | undefined> = [];
    let removedStatus: number | undefined;
    let generationsAfterDelete: Array<number | undefined> = [];
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      sessionIdsDuringDispatch = (await readCronTasks(h.workspace)).map(
        (task) => task.sessionId,
      );
      const removed = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({ expectedSessionId: other.body.sessionId });
      removedStatus = removed.status;
      generationsAfterDelete = await Promise.all(keys.map(generationOf));
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(sessionIdsDuringDispatch).toEqual([other.body.sessionId]);
    expect(removedStatus).toBe(200);
    expect(generationsAfterDelete).toEqual([1, 0]);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  it('rejects bracketed array expectedSessionId query spellings without mutating the task file', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'keep untouched',
      recurring: true,
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const beforeBytes = await fsp.readFile(
      getCronFilePath(h.workspace),
      'utf8',
    );

    const delBracketArray = await request(h.app).delete(
      `/scheduled-tasks/${id}?expectedSessionId[0]=a&expectedSessionId[1]=b`,
    );
    expect(delBracketArray.status).toBe(400);
    expect(delBracketArray.body.code).toBe('invalid_expected_session_id');

    const delEncodedBracket = await request(h.app).delete(
      `/scheduled-tasks/${id}?expectedSessionId%5B0%5D=sessB`,
    );
    expect(delEncodedBracket.status).toBe(400);
    expect(delEncodedBracket.body.code).toBe('invalid_expected_session_id');

    const patchBracket = await request(h.app)
      .patch(`/scheduled-tasks/${id}?expectedSessionId[]=a`)
      .send({ enabled: false });
    expect(patchBracket.status).toBe(400);
    expect(patchBracket.body.code).toBe('invalid_expected_session_id');

    const runBracket = await request(h.app).post(
      `/scheduled-tasks/${id}/run?expectedSessionId[0]=a`,
    );
    expect(runBracket.status).toBe(400);
    expect(runBracket.body.code).toBe('invalid_expected_session_id');

    expect(await fsp.readFile(getCronFilePath(h.workspace), 'utf8')).toBe(
      beforeBytes,
    );
  });

  it('restores a failed one-shot despite a same-id task from another owner', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-one-shot';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    h.bridge.failNext = true;

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(run.status).toBe(500);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(2);
    expect(
      stored.find((task) => task.sessionId === owned.body.sessionId),
    ).toMatchObject({
      id,
      enabled: false,
      recurring: false,
      sessionMode: 'per_run',
    });
  });

  it('restores a failed one-shot after a same-id sibling session is deleted', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-one-shot';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksAfterSessionRemoval: Awaited<ReturnType<typeof readCronTasks>> =
      [];
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      await removeTasksForSessions(h.workspace, [other.body.sessionId]);
      tasksAfterSessionRemoval = await readCronTasks(h.workspace);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksAfterSessionRemoval).toEqual([]);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  it('deletes an unbound sibling without vetoing bound recovery', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    await create({
      cron: '0 0 1 1 *',
      prompt: 'unbound sibling',
      recurring: true,
    });
    const id = 'shared-unbound-bound';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({
        ...task,
        id,
        sessionId: task.id === owned.body.id ? owned.body.sessionId : undefined,
      })),
    );
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    const ownerKey = JSON.stringify([owned.body.sessionId, id]);
    let childSessionId: string | undefined;
    let spawnParentSessionId: string | undefined;
    let remainingBeforeDelete: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deletedStatus: number | undefined;
    let deletedBody: unknown;
    let tasksAfterDelete: Awaited<ReturnType<typeof readCronTasks>> = [];
    let observed = new Map<string, number>();
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      childSessionId = child.sessionId;
      spawnParentSessionId = req.parentSessionId;
      remainingBeforeDelete = await readCronTasks(h.workspace);
      const deleted = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({ expectedSessionId: '' });
      deletedStatus = deleted.status;
      deletedBody = deleted.body;
      tasksAfterDelete = await readCronTasks(h.workspace);
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [
          JSON.stringify([null, id]),
          ownerKey,
          id,
          `session:${owned.body.sessionId}`,
        ],
        onDeletionGenerations: (generations) => {
          observed = new Map(generations);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(childSessionId).not.toBe(owned.body.sessionId);
    expect(spawnParentSessionId).toBe(owned.body.sessionId);
    expect(remainingBeforeDelete).toHaveLength(1);
    expect(remainingBeforeDelete[0]?.sessionId).toBeUndefined();
    expect(deletedStatus).toBe(200);
    expect(deletedBody).toEqual({ deleted: true, id });
    expect(tasksAfterDelete).toEqual([]);
    expect(observed.get(JSON.stringify([null, id]))).toBe(1);
    expect(observed.get(ownerKey)).toBe(0);
    expect(observed.get(id)).toBe(0);
    expect(observed.get(`session:${owned.body.sessionId}`)).toBe(0);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  it.each(['ordinary-legacy', '[json-legacy'])(
    'restores a failed one-shot after an unqualified legacy run: %s',
    async (taskId) => {
      addLiveSession(h.bridge, OTHER_SESSION_ID, h.workspace);
      const owned = await create({
        cron: '0 0 1 1 *',
        prompt: 'legacy guarded recovery',
        recurring: false,
        sessionMode: 'per_run',
        sessionId: OTHER_SESSION_ID,
        modelServiceId: 'missing-model',
      });
      expect(owned.status).toBe(201);
      await updateCronTasks(h.workspace, (tasks) =>
        tasks.map((task) => ({ ...task, id: taskId })),
      );
      const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
      vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(
        async (req) => ({
          ...(await originalSpawn(req)),
          modelApplied: false,
        }),
      );

      const run = await request(h.app).post(
        `/scheduled-tasks/${encodeURIComponent(taskId)}/run`,
      );

      expect(run.status).toBe(500);
      expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
      expect(await readCronTasks(h.workspace)).toEqual([
        expect.objectContaining({
          id: taskId,
          sessionId: OTHER_SESSION_ID,
          enabled: false,
        }),
      ]);
    },
  );

  it('does not confuse a legacy id with another owner’s deletion guard', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'guarded owner recovery',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    expect(owned.status).toBe(201);
    const id = 'victim';
    const collisionId = JSON.stringify([owned.body.sessionId, id]);
    await updateCronTasks(h.workspace, (tasks) => {
      const original = tasks[0]!;
      return [
        { ...original, id },
        {
          ...original,
          id: collisionId,
          prompt: 'unbound legacy identifier',
          sessionId: undefined,
          sessionMode: undefined,
          recurring: true,
        },
      ];
    });
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let collisionDeleteStatus: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      const deleted = await request(h.app).delete(
        `/scheduled-tasks/${encodeURIComponent(collisionId)}`,
      );
      collisionDeleteStatus = deleted.status;
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(collisionDeleteStatus).toBe(200);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
    let generations = new Map<string, number>();
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [collisionId, cronTaskLegacyDeletionId(collisionId)],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations.get(collisionId)).toBe(0);
    expect(generations.get(cronTaskLegacyDeletionId(collisionId))).toBe(1);
  });

  it('attributes same-timestamp per-run outcomes to their expected owners', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned recurring',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-recurring';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let otherRun;
    let ownedRun;
    try {
      [otherRun, ownedRun] = await Promise.all([
        request(h.app)
          .post(`/scheduled-tasks/${id}/run`)
          .query({ expectedSessionId: other.body.sessionId }),
        request(h.app)
          .post(`/scheduled-tasks/${id}/run`)
          .query({ expectedSessionId: owned.body.sessionId }),
      ]);
    } finally {
      clock.mockRestore();
    }

    expect(otherRun?.status).toBe(200);
    expect(ownedRun?.status).toBe(200);
    const otherChild = otherRun?.body.runs?.at(-1)?.sessionId;
    const ownedChild = ownedRun?.body.runs?.at(-1)?.sessionId;
    expect(otherChild).toBeDefined();
    expect(ownedChild).toBeDefined();
    expect(otherChild).not.toBe(ownedChild);
    const stored = await readCronTasks(h.workspace);
    expect(
      stored
        .find((task) => task.sessionId === other.body.sessionId)
        ?.runs?.find((run) => run.at === 1_700_000_000_000)?.sessionId,
    ).toBe(otherChild);
    expect(
      stored
        .find((task) => task.sessionId === owned.body.sessionId)
        ?.runs?.find((run) => run.at === 1_700_000_000_000)?.sessionId,
    ).toBe(ownedChild);
  });

  it('attributes sequential same-owner, same-timestamp runs to their own children', async () => {
    const created = await create({
      cron: '0 0 * * *',
      prompt: 'same-instant recurring run',
      recurring: true,
      sessionMode: 'per_run',
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let first;
    let second;
    try {
      first = await request(h.app)
        .post(`/scheduled-tasks/${created.body.id}/run`)
        .query({ expectedSessionId: created.body.sessionId });
      second = await request(h.app)
        .post(`/scheduled-tasks/${created.body.id}/run`)
        .query({ expectedSessionId: created.body.sessionId });
    } finally {
      clock.mockRestore();
    }

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const childIds = [first, second].map(
      (run) => run.body.runs.at(-1)?.sessionId,
    );
    expect(new Set(childIds).size).toBe(2);
    const [stored] = await readCronTasks(h.workspace);
    expect(stored?.runs).toHaveLength(2);
    expect(stored?.runs?.map((run) => run.sessionId)).toEqual(childIds);
  });

  it('preserves overload coding when task creation needs a fresh child', async () => {
    h.bridge.failNext = new SystemOverloadedError('cpu_load', 2.5, 20);

    const response = await create({
      cron: '0 0 1 1 *',
      prompt: 'requires a fresh task child',
      recurring: true,
    });

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
    expect(h.bridge.spawned).toEqual([]);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('preserves overload coding for refused per-run children', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const boundBefore = [...h.bridge.spawned];
    expect(boundBefore).toHaveLength(1);
    h.bridge.failNext = new SystemOverloadedError('cpu_load', 2.5, 20);

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(503);
    expect(run.headers['retry-after']).toBe('15');
    expect(run.body).toMatchObject({
      error:
        'System overloaded (cpu_load: load ratio 2.50, event-loop p99 20 ms); new sessions are paused until load subsides',
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
    expect([...h.bridge.spawned]).toEqual(boundBefore);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
  });

  it('keeps a failed per-run one-shot paused until explicitly re-enabled', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const spawnsAfterFailure = h.bridge.spawned.length;

    const retry = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('task_disabled');
    expect(h.bridge.spawned).toHaveLength(spawnsAfterFailure);
    expect((await readCronTasks(h.workspace))[0]?.runs).toHaveLength(1);
    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);

    const rerun = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(rerun.status).toBe(200);
    expect(h.bridge.prompts).toHaveLength(1);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('re-enabling a dispatch-failed one-shot keeps its consumed anchors', async () => {
    // Re-seating the anchor would point a date-pinned cron at its next
    // occurrence (up to a year out) and strand the retry — the tick's
    // candidate window only spans the jitter around now. Keeping the
    // consumed slot lets the scheduler's missed-one-shot pass deliver the
    // retry (confirm-first) on the next reload.
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const stored = (await readCronTasks(h.workspace))[0];
    expect(stored?.enabled).toBe(false);
    expect(stored?.runs?.[0]?.sessionDispatchFailed).toBe(true);

    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true });

    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);
    expect(enabled.body.createdAt).toBe(stored?.createdAt);
    expect(enabled.body.lastFiredAt).toBe(stored?.lastFiredAt);
  });

  it('a schedule edit alongside the re-enable still re-seats a dispatch-failed one-shot', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const stored = (await readCronTasks(h.workspace))[0];

    const now = Date.now();
    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true, cron: '0 9 * * *' });

    // A new schedule is a fresh intent: the task fires at its next
    // occurrence, not as a missed retry of the consumed slot.
    expect(enabled.status).toBe(200);
    expect(enabled.body.createdAt).toBeGreaterThanOrEqual(now - 5_000);
    expect(enabled.body.createdAt).not.toBe(stored?.createdAt);
  });

  it('does not restore a per-run one-shot deleted during failed model selection', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    const id = created.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      expect(await readCronTasks(h.workspace)).toEqual([]);
      expect(await removeCronTasks(h.workspace, [id])).toBe(0);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.prompts).toEqual([]);
    expect(h.bridge.closed).toContain('sess-2');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('does not restore a per-run one-shot whose parent is deleted during dispatch', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    const id = created.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      expect(await readCronTasks(h.workspace)).toEqual([]);
      expect(req.parentSessionId).toBe(created.body.sessionId);
      await removeTasksForSessions(h.workspace, [req.parentSessionId!]);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.prompts).toEqual([]);
    expect(h.bridge.closed).toContain('sess-2');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('restores a per-run one-shot when prompt admission rejects asynchronously', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      groupId: group.id,
    });
    h.bridge.sendPrompt = vi.fn(() =>
      Promise.reject(new SessionNotFoundError('sess-2')),
    );

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.closed).toContain('sess-2');
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs).toHaveLength(1);
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
    expect((await organization.readSnapshot()).sessions.has('sess-2')).toBe(
      false,
    );
  });

  it('fails a per-run dispatch when the selected model is not applied', async () => {
    const created = await create({
      cron: '0 * * * *',
      prompt: 'run with the selected model',
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    h.bridge.modelApplied = false;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.closed).toContain('sess-2');
    expect(h.bridge.prompts).toEqual([]);
    expect((await readCronTasks(h.workspace))[0]?.runs?.at(-1)).toMatchObject({
      sessionDispatchFailed: true,
    });
  });

  it('restores a consumed one-shot even when an unrelated write lands during dispatch', async () => {
    // The one-shot is removed from the store before dispatch so it cannot race
    // its scheduled slot. The undo must not be gated on the file still being
    // byte-identical: a recurring task's tick persist, a keepalive binding, or
    // another client's PATCH can land inside the dispatch window, and an
    // equality-gated undo would destroy a schedule that never executed.
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    h.bridge.spawnOrAttach = async (req) => {
      // An unrelated task appears on the same workspace file mid-dispatch.
      await updateCronTasks(h.workspace, (tasks) => [
        ...tasks,
        {
          id: 'concurrent-task',
          cron: '0 9 * * *',
          prompt: 'unrelated',
          recurring: true,
          createdAt: 1_700_000_000_000,
          lastFiredAt: 1_700_000_000_000,
          sessionId: CALLER_SESSION_ID,
        },
      ]);
      await spawnOrAttach(req);
      throw new Error('spawn failed');
    };

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    const stored = await readCronTasks(h.workspace);
    // The failed task remains visible alongside the unrelated write.
    expect(stored.map((t) => t.id).sort()).toEqual(
      ['concurrent-task', created.body.id].sort(),
    );
    expect(stored.find((t) => t.id === created.body.id)).toMatchObject({
      recurring: false,
      sessionMode: 'per_run',
    });
  });

  it('rejects a per-run conversion on a task with no bound session', async () => {
    // Tool-created durable tasks start unbound (`cron_create` omits sessionId)
    // and the dialog offers Edit unconditionally. Accepting the conversion
    // would leave a task whose every manual run 500s with a phantom failed-run
    // record until the keepalive heartbeat binds it.
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'unbound-task',
        cron: '0 9 * * *',
        prompt: 'unbound',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
      },
    ]);

    const res = await request(h.app)
      .patch('/scheduled-tasks/unbound-task')
      .send({ sessionMode: 'per_run' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_mode_requires_bound_session');
    const stored = await readCronTasks(h.workspace);
    expect(stored.find((t) => t.id === 'unbound-task')?.sessionMode).toBe(
      undefined,
    );
  });

  it('rejects invalid or channel-delivery per-run session modes', async () => {
    const invalid = await create({
      cron: '0 * * * *',
      prompt: 'p',
      sessionMode: 'new',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_session_mode');

    const delivery = await create({
      cron: '0 * * * *',
      prompt: 'p',
      sessionMode: 'per_run',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'u1' },
      },
    });
    expect(delivery.status).toBe(400);
    expect(delivery.body.code).toBe('session_mode_delivery_unsupported');
    expect(h.bridge.spawned).toEqual([]);
  });

  it('creates and persists a task with channel delivery', async () => {
    const delivery = {
      kind: 'channel',
      target: {
        channelName: 'dingtalk',
        type: 'user' as const,
        id: 'user-1',
      },
    };

    const res = await create({
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      delivery,
    });

    expect(res.status).toBe(201);
    expect(res.body.delivery).toEqual(delivery);
    const firedAt = res.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: res.body.sessionId,
        deliveryId: `${res.body.id}:${firedAt}`,
        source: 'scheduled',
        taskId: res.body.id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(true);
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].delivery).toEqual(delivery);
  });

  describe('multiple Channel deliveries', () => {
    const targets = [
      { channelName: 'project-room', type: 'chat' as const, id: 'default' },
      { channelName: 'messaging-bot', type: 'user' as const, id: ' u1 ' },
    ];
    const deliveries = targets.map((target) => ({ kind: 'channel', target }));

    it.each(['dedicated', 'existing'])(
      'persists and authorizes the set for a %s session',
      async (session) => {
        if (session === 'existing')
          addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
        const created = await create({
          cron: '0 9 * * *',
          prompt: 'summary',
          ...(session === 'existing' ? { sessionId: CALLER_SESSION_ID } : {}),
          deliveries,
        });
        expect(created.status).toBe(201);
        const { id, sessionId, lastFiredAt } = created.body;
        expect(created.body.deliveries).toEqual(deliveries);
        expect(created.body).not.toHaveProperty('delivery');
        const listed = await request(h.app).get('/scheduled-tasks');
        expect(listed.body.tasks[0].deliveries).toEqual(deliveries);
        const [stored] = await readCronTasks(h.workspace);
        expect(stored?.deliveries).toEqual(deliveries);
        expect(stored).not.toHaveProperty('delivery');

        const firedAt = lastFiredAt + 60_000;
        const fire = {
          taskId: id,
          firedAt,
          sessionId,
          source: 'scheduled' as const,
          deliveryId: `${id}:${firedAt}`,
        };
        expect(
          h.channelDeliveryAuthorizations.consume(h.workspace, {
            ...fire,
            target: targets[0]!,
          }),
        ).toBe(false);
        expect(
          h.channelDeliveryAuthorizations.consume(h.workspace, {
            ...fire,
            targets,
          }),
        ).toBe(true);
      },
    );

    it('preserves the set on unrelated edits and prevents legacy clients overwriting it', async () => {
      const created = await create({
        cron: '0 9 * * *',
        prompt: 'p',
        deliveries,
      });
      const url = `/scheduled-tasks/${created.body.id}`;
      for (const legacy of [deliveries[0], null]) {
        const rejected = await request(h.app)
          .patch(url)
          .send({ name: 'lost update', delivery: legacy });
        expect(rejected.status).toBe(409);
        expect(rejected.body.code).toBe(
          'scheduled_task_multi_delivery_required',
        );
      }
      const [persisted] = await readCronTasks(h.workspace);
      expect(persisted?.deliveries).toEqual(deliveries);
      expect(persisted?.name).toBeUndefined();

      const edited = await request(h.app).patch(url).send({ name: 'new name' });
      expect(edited.status).toBe(200);
      expect(edited.body.deliveries).toEqual(deliveries);
      const single = await request(h.app)
        .patch(url)
        .send({ deliveries: [deliveries[1]] });
      expect(single.status).toBe(200);
      expect(single.body.deliveries).toEqual([deliveries[1]]);
      expect(single.body.delivery).toEqual(deliveries[1]);
      const [storedSingle] = await readCronTasks(h.workspace);
      expect(storedSingle?.delivery).toEqual(deliveries[1]);
      expect(storedSingle).not.toHaveProperty('deliveries');

      const multiple = await request(h.app).patch(url).send({ deliveries });
      expect(multiple.status).toBe(200);
      expect(multiple.body).not.toHaveProperty('delivery');
      const blockedMode = await request(h.app)
        .patch(url)
        .send({ sessionMode: 'per_run' });
      expect(blockedMode.status).toBe(409);
      expect(blockedMode.body.code).toBe('session_mode_delivery_unsupported');
      const cleared = await request(h.app)
        .patch(url)
        .send({ deliveries: [], sessionMode: 'per_run' });
      expect(cleared.status).toBe(200);
      expect(cleared.body.deliveries).toEqual([]);
      expect(cleared.body).not.toHaveProperty('delivery');
      const firedAt = created.body.lastFiredAt + 60_000;
      expect(
        h.channelDeliveryAuthorizations.consume(h.workspace, {
          sessionId: created.body.sessionId,
          taskId: created.body.id,
          firedAt,
          deliveryId: `${created.body.id}:${firedAt}`,
          source: 'scheduled',
          targets,
        }),
      ).toBe(false);
    });

    it.each([
      { delivery: deliveries[0], deliveries: [] },
      { deliveries: null },
      {
        deliveries: [
          deliveries[0],
          { kind: 'channel', target: { ...targets[0], id: 'another' } },
        ],
      },
      { deliveries: [{ kind: 'channel', target: { ...targets[1], id: '' } }] },
      {
        deliveries: Array.from({ length: 17 }, (_, index) => ({
          kind: 'channel',
          target: { channelName: `room-${index}`, type: 'chat', id: 'default' },
        })),
      },
    ])(
      'rejects malformed delivery lists on create and patch',
      async (fields) => {
        const badCreate = await create({
          cron: '0 9 * * *',
          prompt: 'p',
          ...fields,
        });
        expect(badCreate.status).toBe(400);
        expect(badCreate.body.code).toBe('channel_delivery_invalid');
        expect(h.bridge.spawned).toEqual([]);
        const created = await create({
          cron: '0 9 * * *',
          prompt: 'p',
          delivery: deliveries[0],
        });
        const badPatch = await request(h.app)
          .patch(`/scheduled-tasks/${created.body.id}`)
          .send(fields);
        expect(badPatch.status).toBe(400);
        expect(badPatch.body.code).toBe('channel_delivery_invalid');
        const [stored] = await readCronTasks(h.workspace);
        expect(stored?.delivery).toEqual(deliveries[0]);
      },
    );

    it('admits a per-run task only with an empty list', async () => {
      const input = { cron: '0 9 * * *', prompt: 'p', sessionMode: 'per_run' };
      const nonempty = await create({ ...input, deliveries });
      expect(nonempty.status).toBe(400);
      expect(nonempty.body.code).toBe('session_mode_delivery_unsupported');
      const empty = await create({ ...input, deliveries: [] });
      expect(empty.status).toBe(201);
      expect(empty.body.deliveries).toEqual([]);
    });
  });

  it('rejects malformed delivery before creating a task session', async () => {
    const res = await create({
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      delivery: {
        kind: 'channel',
        channelName: 'dingtalk',
        target: { type: 'user', id: 'user-1' },
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('channel_delivery_invalid');
    expect(h.bridge.spawned).toEqual([]);
  });

  it('updates delivery via PATCH (sole field)', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const newDelivery = {
      kind: 'channel',
      target: { channelName: 'feishu', type: 'chat' as const, id: 'chat-2' },
    };
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: newDelivery });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toEqual(newDelivery);

    // The authorization store reflects the new target.
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: newDelivery.target,
      }),
    ).toBe(true);
    // The old target's authorization is revoked.
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: {
          channelName: 'dingtalk',
          type: 'user' as const,
          id: 'user-1',
        },
      }),
    ).toBe(false);
  });

  it('clears delivery via PATCH with null', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: null });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toBeUndefined();

    // The authorization is revoked — a delivery against the old target fails.
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: {
          channelName: 'dingtalk',
          type: 'user' as const,
          id: 'user-1',
        },
      }),
    ).toBe(false);
  });

  it('rejects malformed delivery via PATCH (400, task unchanged)', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: { kind: 'channel', bad: true } });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('channel_delivery_invalid');

    // The stored delivery is untouched.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].delivery).toEqual({
      kind: 'channel',
      target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
    });
  });

  it('adds delivery to a task that had none via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(created.status).toBe(201);
    expect(created.body.delivery).toBeUndefined();
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const delivery = {
      kind: 'channel',
      target: { channelName: 'feishu', type: 'user' as const, id: 'user-9' },
    };
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toEqual(delivery);

    // The authorization store now accepts deliveries for the new target.
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(true);
  });

  it('binds a created task to a freshly minted session', async () => {
    const res = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(201);
    // The task carries the id of the session the bridge minted for it.
    expect(h.bridge.spawned).toHaveLength(1);
    expect(res.body.sessionId).toBe(h.bridge.spawned[0]);
    expect(h.bridge.spawnSources).toEqual([
      { sourceType: 'scheduled_task', sourceId: res.body.id },
    ]);
    // And it's persisted on disk, not just in the response.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].sessionId).toBe(h.bridge.spawned[0]);
    // No teardown on the happy path.
    expect(h.bridge.closed).toEqual([]);
  });

  it('uses the bridge from the captured runtime generation', async () => {
    const runtimeBridge = makeStubBridge();
    const liveBridge = makeStubBridge();
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      bridge: liveBridge,
      getRuntime: () =>
        ({
          workspaceId: 'primary',
          workspaceCwd: h.workspace,
          primary: true,
          trusted: true,
          bridge: runtimeBridge,
        }) as unknown as WorkspaceRuntime,
    });

    const res = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });

    expect(res.status).toBe(201);
    expect(runtimeBridge.spawned).toEqual([res.body.sessionId]);
    expect(liveBridge.spawned).toEqual([]);
  });

  it('allows a prompt-only edit of a per_run task where dispatch is unavailable', async () => {
    // The edit dialog prefills and re-sends the task's own sessionMode on every
    // PATCH. Gating on the raw value would make a per_run task already on disk
    // unsavable wherever task-session management is off — the user could only
    // save by switching to persistent, silently changing its run semantics.
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'seeded-per-run',
        cron: '0 9 * * *',
        prompt: 'before',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
        sessionMode: 'per_run',
      },
    ]);
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no bridge — fresh-session dispatch is unavailable here
    });

    const res = await request(app)
      .patch('/scheduled-tasks/seeded-per-run')
      .send({ prompt: 'after', sessionMode: 'per_run' });

    expect(res.status).toBe(200);
    const stored = await readCronTasks(h.workspace);
    expect(stored.find((t) => t.id === 'seeded-per-run')).toMatchObject({
      prompt: 'after',
      sessionMode: 'per_run',
    });

    // An actual conversion is still refused where dispatch is unavailable.
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'seeded-persistent',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
      },
    ]);
    const converted = await request(app)
      .patch('/scheduled-tasks/seeded-persistent')
      .send({ sessionMode: 'per_run' });
    expect(converted.status).toBe(409);
    expect(converted.body.code).toBe('session_mode_unavailable');
  });

  it('creates an unbound task without a bridge but rejects requested binding', async () => {
    // Mirrors createServeApp passing no bridge when resident task-session
    // management is off: binding a task to a session nothing keeps resident /
    // reloads would leave it dormant, so those callers get unbound tasks.
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no bridge
    });
    const res = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBeNull(); // unbound — fires via shared owner
    expect(h.bridge.spawned).toEqual([]); // nothing was spawned

    const rejected = await request(app).post('/scheduled-tasks').send({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('session_binding_unavailable');

    const perRun = await request(app).post('/scheduled-tasks').send({
      cron: '0 11 * * *',
      prompt: 'p',
      sessionMode: 'per_run',
    });
    expect(perRun.status).toBe(409);
    expect(perRun.body.code).toBe('session_mode_unavailable');
  });

  it('rejects requested binding when management is off even with an active runtime bridge', async () => {
    // Mirrors the production createServeApp wiring exactly: getRuntime is
    // always wired to the primary runtime (active, carrying a bridge), while
    // deps `bridge` is undefined because manageScheduledTaskSessions is off.
    // The runtime bridge must NOT re-enable session binding in that case —
    // nothing would keep the bound session resident or rehydrate it after a
    // daemon restart, so caller-session requests fail closed with 409.
    const runtimeBridge = makeStubBridge();
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no deps bridge — resident task-session management is off
      getRuntime: () =>
        ({
          workspaceId: 'primary',
          workspaceCwd: h.workspace,
          primary: true,
          trusted: true,
          bridge: runtimeBridge,
        }) as unknown as WorkspaceRuntime,
    });

    const unbound = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(unbound.status).toBe(201);
    expect(unbound.body.sessionId).toBeNull(); // unbound — fires via shared owner
    expect(runtimeBridge.spawned).toEqual([]); // nothing was spawned

    const rejected = await request(app).post('/scheduled-tasks').send({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('session_binding_unavailable');
    expect(runtimeBridge.spawned).toEqual([]);
    // The rejected POST persisted nothing — only the unbound task remains.
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({ id: unbound.body.id }),
    ]);
  });

  it('reuses a caller-owned session without minting or renaming it', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);

    const res = await create({
      name: 'Digest',
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBe(CALLER_SESSION_ID);
    expect(h.bridge.spawned).toEqual([]);
    expect(h.bridge.persisted).toEqual([CALLER_SESSION_ID]);
    expect(h.bridge.named).toEqual([]);
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        sessionId: CALLER_SESSION_ID,
        sessionOwnedByTask: false,
      }),
    ]);

    await request(h.app)
      .patch(`/scheduled-tasks/${res.body.id}`)
      .send({ name: 'Renamed task' })
      .expect(200);
    expect(h.bridge.named).toEqual([]);
  });

  it('fails closed when existing-session persistence is unavailable', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    delete (h.bridge as Partial<StubBridge>).ensureDefaultSessionPersisted;

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_binding_unavailable');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('does not bind a task when the session transcript cannot be persisted', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.persistenceError = new Error('disk full');

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('session_persistence_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('returns 404 when the session disappears during persistence', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.ensureDefaultSessionPersisted = async (sessionId) => {
      h.bridge.liveSessions.delete(sessionId);
      throw new SessionNotFoundError(sessionId);
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('returns 503 when the runtime generation closes during persistence', async () => {
    await teardown(h);
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.ensureDefaultSessionPersisted = async () => {
      generationOpen = false;
      throw new Error('channel closed');
    };

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('rejects invalid, missing, and busy caller sessions', async () => {
    const invalid = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: 'not-a-uuid',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_session_id');

    const missing = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: MISSING_SESSION_ID,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('session_not_found');

    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const busy = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: BUSY_SESSION_ID,
    });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('session_busy');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('rejects a pending interaction and ineligible session sources', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace, {
      pendingInteractionCount: 1,
    });
    const pending = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(pending.status).toBe(409);
    expect(pending.body.code).toBe('session_busy');

    h.bridge.liveSessions.delete(CALLER_SESSION_ID);
    for (const [index, options] of [
      { parentSessionId: 'parent-1' },
      { sourceType: 'channel' },
      { sourceType: 'standalone' },
      { sourceType: 'live_voice' },
      { sourceType: 'unknown' },
      { sourceId: 'source-1' },
    ].entries()) {
      const sessionId = `10000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`;
      addLiveSession(h.bridge, sessionId, h.workspace, options);
      const response = await create({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId,
      });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('session_source_ineligible');
    }
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('allows the trusted cron-tool path to bind its active caller session', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });

    const task = await createScheduledTaskWithExistingSession(
      {
        workspaceCwd: h.workspace,
        runtimeBaseDir: h.scratch,
        bridge: h.bridge,
      },
      {
        sessionId: BUSY_SESSION_ID,
        cron: '0 9 * * *',
        prompt: 'continue',
        recurring: true,
      },
      { source: 'cron-tool', assertCallerPromptActive: () => undefined },
    );

    expect(task).toEqual(
      expect.objectContaining({
        sessionId: BUSY_SESSION_ID,
        sessionOwnedByTask: false,
      }),
    );
    expect(task.lastFiredAt).not.toBeNull();
    expect(task.lastFiredAt! % 60_000).toBe(0);
    expect(h.bridge.persisted).toEqual([]);
  });

  it('rejects a generated id collision when binding an existing session', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const existing = {
      id: 'aaaaaaaa',
      cron: '0 9 * * *',
      prompt: 'other-owner',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionId: 'session-b',
    };
    await updateCronTasks(h.workspace, () => [existing]);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await expect(
        createScheduledTaskWithExistingSession(
          {
            workspaceCwd: h.workspace,
            runtimeBaseDir: h.scratch,
            bridge: h.bridge,
          },
          {
            sessionId: BUSY_SESSION_ID,
            cron: '0 9 * * *',
            prompt: 'continue',
            recurring: true,
          },
          { source: 'cron-tool', assertCallerPromptActive: () => undefined },
        ),
      ).rejects.toMatchObject({ code: 'scheduled_task_id_conflict' });
    } finally {
      random.mockRestore();
    }
    expect(await readCronTasks(h.workspace)).toEqual([existing]);
  });

  it('stores a gate and its fuse for the cron-tool path and validates it like the route', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const target = {
      workspaceCwd: h.workspace,
      runtimeBaseDir: h.scratch,
      bridge: h.bridge,
    };
    const options = {
      source: 'cron-tool' as const,
      assertCallerPromptActive: () => undefined,
    };

    await expect(
      createScheduledTaskWithExistingSession(
        target,
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
          gate: 'sleep 5 &',
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'invalid_gate' });
    await expect(
      createScheduledTaskWithExistingSession(
        target,
        {
          sessionId: BUSY_SESSION_ID,
          cron: '30 14 28 2 *',
          prompt: 'continue',
          recurring: false,
          gate: './probe.sh',
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'gate_requires_recurring' });
    expect(await readCronTasks(h.workspace)).toEqual([]);

    const task = await createScheduledTaskWithExistingSession(
      target,
      {
        sessionId: BUSY_SESSION_ID,
        cron: '*/2 * * * *',
        prompt: 'continue',
        recurring: true,
        gate: ' ./probe.sh --gate ',
      },
      options,
    );
    expect(task).toMatchObject({
      sessionId: BUSY_SESSION_ID,
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
    expect((await readCronTasks(h.workspace))[0]).toMatchObject({
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
  });

  it('rechecks the exact caller prompt inside the task-file lock', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    let activePromptId = 'prompt-a';
    const assertCallerPromptActive = vi.fn(() => {
      if (activePromptId !== 'prompt-a') throw new Error('stale prompt');
      activePromptId = 'prompt-b';
    });

    await expect(
      createScheduledTaskWithExistingSession(
        {
          workspaceCwd: h.workspace,
          runtimeBaseDir: h.scratch,
          bridge: h.bridge,
        },
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
        },
        { source: 'cron-tool', assertCallerPromptActive },
      ),
    ).rejects.toThrow('stale prompt');
    expect(assertCallerPromptActive).toHaveBeenCalledTimes(2);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('keeps pending interactions ineligible on the trusted cron-tool path', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, {
      busy: true,
      pendingInteractionCount: 1,
    });

    await expect(
      createScheduledTaskWithExistingSession(
        {
          workspaceCwd: h.workspace,
          runtimeBaseDir: h.scratch,
          bridge: h.bridge,
        },
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
        },
        { source: 'cron-tool', assertCallerPromptActive: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'session_busy' });
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('rejects sessions reserved for scheduled tasks', async () => {
    addLiveSession(h.bridge, OTHER_SESSION_ID, h.workspace, {
      sourceType: 'scheduled_task',
    });

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: OTHER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_already_bound');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('rejects a session already bound to another task', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'existing-task',
        cron: '0 9 * * *',
        prompt: 'existing',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
      },
    ]);

    const res = await create({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_already_bound');
    expect(await readCronTasks(h.workspace)).toHaveLength(1);
  });

  it('carries a gate into a task bound to the caller session', async () => {
    // The bound-session branch hands the body to the existing-session
    // creator: the gate and its downgrade fuse must reach the stored task.
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
      gate: './probe.sh',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ gate: './probe.sh', gateStatus: null });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({
      sessionId: CALLER_SESSION_ID,
      gate: './probe.sh',
      condition: './probe.sh',
    });
  });

  it('binds a caller session at most once across concurrent creates', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);

    const responses = await Promise.all([
      create({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId: CALLER_SESSION_ID,
      }),
      create({
        cron: '0 10 * * *',
        prompt: 'q',
        sessionId: CALLER_SESSION_ID,
      }),
    ]);

    expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(responses.find((res) => res.status === 409)?.body.code).toBe(
      'session_already_bound',
    );
    expect(await readCronTasks(h.workspace)).toHaveLength(1);
  });

  it('leaves the caller session open when the task write fails', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_write_failed');
    expect(h.bridge.closed).toEqual([]);
    expect(h.cleanupSession).not.toHaveBeenCalled();
  });

  it('fails cleanly when the session disappears before commit', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const getSummary = h.bridge.getSessionSummary.bind(h.bridge);
    let calls = 0;
    h.bridge.getSessionSummary = (sessionId) => {
      calls += 1;
      if (calls === 2) throw new SessionNotFoundError(sessionId);
      return getSummary(sessionId);
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.closed).toEqual([]);
  });

  it('returns 500 when session lookup fails unexpectedly', async () => {
    h.bridge.getSessionSummary = () => {
      throw new Error('lookup failed');
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  it('mints the task session with thread scope (never reuses the shared session)', async () => {
    // The daemon default scope is 'single' (attach to the shared workspace
    // session). A task MUST get its own isolated session, so the route forces
    // 'thread' — otherwise two tasks / a task + open chat would collide.
    await create({ cron: '0 9 * * *', prompt: 'p' });
    await create({ cron: '0 10 * * *', prompt: 'q' });
    expect(h.bridge.spawnScopes).toEqual(['thread', 'thread']);
    // Distinct sessions — no attach/reuse.
    expect(new Set(h.bridge.spawned).size).toBe(2);
  });

  it('names the bound session after the task (name preferred over prompt)', async () => {
    const named = await create({
      name: 'Digest',
      cron: '0 9 * * *',
      prompt: 'summarize the day',
    });
    expect(h.bridge.named).toEqual([
      {
        sessionId: named.body.sessionId,
        displayName: 'Digest',
        titleSource: 'auto',
      },
    ]);

    const unnamed = await create({ cron: '0 9 * * *', prompt: 'do the thing' });
    expect(h.bridge.named[1]).toEqual({
      sessionId: unnamed.body.sessionId,
      displayName: 'do the thing',
      titleSource: 'auto',
    });
  });

  it('returns 500 and writes nothing when the session cannot be minted', async () => {
    h.bridge.failNext = true;
    const res = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
    // The task must not land on disk without its session.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
  });

  it('rolls back the minted session (close + remove) when the commit fails', async () => {
    // Corrupt the tasks file so the spawn SUCCEEDS but the authoritative write
    // throws → the rollback must both close the live child AND remove the
    // persisted session, or a rejected create leaks an orphan session.
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      const res = await create({ cron: '0 9 * * *', prompt: 'p' });
      expect(res.status).toBe(500);
      expect(h.bridge.spawned).toHaveLength(1); // spawn happened
      expect(h.bridge.closed).toEqual([h.bridge.spawned[0]]); // closed
      expect(removeSpy).toHaveBeenCalledWith(h.bridge.spawned[0]); // and removed
      // The persisted removal changes the catalog, so the catalog clock must
      // advance with it.
      expect(h.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('does not mark the catalog when the rollback removal is a no-op', async () => {
    // Same failure shape as the rollback test above, but the persisted session
    // is already gone — a no-op removal carries no catalog change and must not
    // advance the version.
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(false);
    try {
      const res = await create({ cron: '0 9 * * *', prompt: 'p' });
      expect(res.status).toBe(500);
      expect(h.bridge.closed).toEqual([h.bridge.spawned[0]]);
      expect(h.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('rejects an unparseable cron', async () => {
    const res = await create({ cron: 'not a cron', prompt: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_cron');
  });

  it('rejects a syntactically-valid but impossible cron (Feb 30)', async () => {
    // parseCron accepts "0 0 30 2 *" but nextFireTime rejects it — the route
    // runs both, so a task that could never fire is refused.
    const res = await create({ cron: '0 0 30 2 *', prompt: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_cron');
  });

  it('returns 500 when the tasks file is corrupt', async () => {
    // A file that exists but does not parse is corruption, not an empty
    // schedule; the route surfaces it rather than hiding the user's tasks.
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'NOT JSON {{{', 'utf8');
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_read_failed');
    // The client message must stay generic — no leak of the internal file path.
    expect(res.body.error).toBe(
      'Failed to read scheduled tasks (the tasks file may be corrupt)',
    );
    expect(res.body.error).not.toContain(file);
  });

  it('rejects a whitespace-only prompt', async () => {
    const res = await create({ cron: '0 9 * * *', prompt: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prompt');
  });

  it('toggles enabled via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: false });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(false);

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].enabled).toBe(false);
  });

  it('clears the name when patched to an empty string', async () => {
    const created = await create({
      name: 'Named',
      cron: '0 9 * * *',
      prompt: 'p',
    });
    const id = created.body.id as string;
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ name: '' });
    expect(patch.status).toBe(200);
    expect(patch.body.name).toBeNull();
  });

  it('404s when patching a missing task', async () => {
    const res = await request(h.app)
      .patch('/scheduled-tasks/missing1')
      .send({ enabled: false });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  it('preserves a missing PATCH response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app)
      .patch('/scheduled-tasks/missing1')
      .send({ enabled: false });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
    expect(checks).toBe(1);
  });

  it('does not create task storage when deleting from a workspace without a task file', async () => {
    const directory = path.dirname(getCronFilePath(h.workspace));
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const deleted = await request(h.app).delete(
      '/scheduled-tasks/missing-task',
    );

    expect(deleted.status).toBe(404);
    expect(deleted.body.code).toBe('task_not_found');
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('scopes duplicate-id mutations to the expected session', async () => {
    const tasks = [
      {
        id: 'shared-id',
        cron: '0 9 * * *',
        prompt: 'PROMPT_B',
        recurring: true,
        enabled: true,
        createdAt: 0,
        lastFiredAt: 0,
        sessionId: 'session-b',
        sessionOwnedByTask: false,
      },
      {
        id: 'shared-id',
        cron: '0 9 * * *',
        prompt: 'PROMPT_A',
        recurring: true,
        enabled: true,
        createdAt: 0,
        lastFiredAt: 0,
        sessionId: 'session-a',
        sessionOwnedByTask: false,
      },
    ];
    await updateCronTasks(h.workspace, () => tasks);

    const run = await request(h.app)
      .post('/scheduled-tasks/shared-id/run')
      .query({ expectedSessionId: 'session-a' });
    expect(run.status).toBe(200);
    expect(run.body.sessionId).toBe('session-a');
    expect(run.body.prompt).toBe('PROMPT_A');

    const toggle = await request(h.app)
      .patch('/scheduled-tasks/shared-id')
      .query({ expectedSessionId: 'session-a' })
      .send({ enabled: false });
    expect(toggle.status).toBe(200);
    expect(toggle.body).toMatchObject({
      id: 'shared-id',
      sessionId: 'session-a',
      prompt: 'PROMPT_A',
      enabled: false,
    });

    const deletion = await request(h.app)
      .delete('/scheduled-tasks/shared-id')
      .query({ expectedSessionId: 'session-a' });
    expect(deletion.status).toBe(200);
    expect(await readCronTasks(h.workspace)).toEqual([tasks[0]]);
    expect(h.bridge.closed).toEqual([]);
  });

  it.each(['patch', 'run', 'delete'] as const)(
    'rejects an ambiguous legacy %s without an owner',
    async (method) => {
      const tasks = [
        {
          id: 'shared-id',
          cron: '0 9 * * *',
          prompt: 'PROMPT_B',
          recurring: true,
          enabled: true,
          createdAt: 0,
          lastFiredAt: 0,
          sessionId: 'session-b',
          sessionOwnedByTask: false,
        },
        {
          id: 'shared-id',
          cron: '0 9 * * *',
          prompt: 'PROMPT_A',
          recurring: true,
          enabled: true,
          createdAt: 0,
          lastFiredAt: 0,
          sessionId: 'session-a',
          sessionOwnedByTask: false,
        },
      ];
      await updateCronTasks(h.workspace, () => tasks);

      const response =
        method === 'patch'
          ? await request(h.app)
              .patch('/scheduled-tasks/shared-id')
              .send({ enabled: false })
          : method === 'run'
            ? await request(h.app).post('/scheduled-tasks/shared-id/run')
            : await request(h.app).delete('/scheduled-tasks/shared-id');

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ambiguous_scheduled_task_id');
      expect(await readCronTasks(h.workspace)).toEqual(tasks);
      expect(h.bridge.closed).toEqual([]);
    },
  );

  it('does not mutate a unique task for a different expected session', async () => {
    const task = {
      id: 'unique-id',
      cron: '0 9 * * *',
      prompt: 'PROMPT_A',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionId: 'session-a',
      sessionOwnedByTask: false,
    };
    await updateCronTasks(h.workspace, () => [task]);

    const response = await request(h.app)
      .patch('/scheduled-tasks/unique-id')
      .query({ expectedSessionId: 'session-b' })
      .send({ enabled: false });

    expect(response.status).toBe(404);
    expect(await readCronTasks(h.workspace)).toEqual([task]);
  });

  it('distinguishes an unbound owner and rejects malformed owner selectors', async () => {
    const task = {
      id: 'unbound-id',
      cron: '0 9 * * *',
      prompt: 'PROMPT_A',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionOwnedByTask: false,
    };
    await updateCronTasks(h.workspace, () => [task]);

    const allowed = await request(h.app)
      .patch('/scheduled-tasks/unbound-id')
      .query({ expectedSessionId: '' })
      .send({ enabled: false });
    expect(allowed.status).toBe(200);
    expect(allowed.body.sessionId).toBeNull();

    const malformed = await request(h.app)
      .patch('/scheduled-tasks/unbound-id')
      .query({ expectedSessionId: ['a', 'b'] })
      .send({ enabled: true });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_expected_session_id');
    expect((await readCronTasks(h.workspace))[0]!.enabled).toBe(false);
  });

  it('refuses a generated id collision without appending a duplicate', async () => {
    const existing = {
      id: 'aaaaaaaa',
      cron: '0 9 * * *',
      prompt: 'existing',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
    };
    await updateCronTasks(h.workspace, () => [existing]);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const response = await create({ cron: '0 9 * * *', prompt: 'new' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('scheduled_task_id_conflict');
    } finally {
      random.mockRestore();
    }
    expect(await readCronTasks(h.workspace)).toEqual([existing]);
  });

  it('deletes a task, then 404s on repeat', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    let deletionGeneration: number | undefined;
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(0);

    const del = await request(h.app).delete(`/scheduled-tasks/${id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true, id });
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(1);
    // The task's dedicated session is offered a conditional close with it;
    // production retains it while work holds it.
    expect(h.bridge.closed).toEqual([created.body.sessionId]);
    expect(h.bridge.closeOptions).toEqual([
      {
        closeIfUnheld: true,
        reason: 'scheduled_task_deleted',
      },
    ]);

    const again = await request(h.app).delete(`/scheduled-tasks/${id}`);
    expect(again.status).toBe(404);
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(2);
    // A no-op delete (already gone) closes nothing further.
    expect(h.bridge.closed).toEqual([created.body.sessionId]);
  });

  it('keeps a caller-owned session open when its task is deleted', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    const deleted = await request(h.app).delete(
      `/scheduled-tasks/${created.body.id}`,
    );

    expect(deleted.status).toBe(200);
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.closed).toEqual([]);
    expect(h.bridge.getSessionSummary(CALLER_SESSION_ID).sessionId).toBe(
      CALLER_SESSION_ID,
    );
  });

  it('preserves a missing DELETE response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app).delete('/scheduled-tasks/missing1');

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
    expect(checks).toBe(1);
  });

  it('records a manual run: advances lastFiredAt and appends a manual run', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    const id = created.body.id as string;
    const before = created.body.lastFiredAt as number;

    const res = await request(h.app).post(`/scheduled-tasks/${id}/run`);
    expect(res.status).toBe(200);
    expect(res.body.lastFiredAt).toBeGreaterThan(before);
    expect(res.body.runs).toHaveLength(1);
    expect(res.body.runs[0].kind).toBe('manual');
    // The manual run is tagged with the task's bound session.
    expect(res.body.runs[0].sessionId).toBe(created.body.sessionId);
  });

  it('404s a manual run for an unknown task', async () => {
    const res = await request(h.app).post(
      '/scheduled-tasks/does-not-exist/run',
    );
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  it('refuses a manual run for a disabled task (409, no phantom record)', async () => {
    await seedTask({
      id: 'off1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
    });
    const res = await request(h.app).post('/scheduled-tasks/off1/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
    // No run recorded and lastFiredAt untouched.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].runs).toEqual([]);
    expect(list.body.tasks[0].lastFiredAt).toBe(1_700_000_000_000);
  });

  it('refuses a manual run for an archive-disabled task (409)', async () => {
    await seedTask({
      id: 'arch3',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch3',
    });
    const res = await request(h.app).post('/scheduled-tasks/arch3/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
  });

  it('reports a legacy guarded task (still-on-disk `condition`) as disabled on GET, fail-closed', async () => {
    // A task written by a pre-removal version as an isolated run with a
    // `condition` precondition — the field is no longer part of DurableCronTask,
    // so it lives on disk as an unknown key (isValidTask ignores it). Even
    // though its on-disk `enabled` is true, the REST list must fail it CLOSED:
    // reported disabled with no next-run, so the management UI never shows it
    // active or offers a Run affordance for a task the scheduler refuses to fire.
    await seedTask({
      id: 'legacy-guard',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-guard',
      condition: 'only when files changed',
    });
    // A normal enabled task, appended alongside, for contrast.
    const normal = await create({ cron: '0 9 * * *', prompt: 'ok' });
    expect(normal.status).toBe(201);

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    const legacy = res.body.tasks.find(
      (t: { id: string }) => t.id === 'legacy-guard',
    );
    expect(legacy.enabled).toBe(false); // fail-closed despite on-disk enabled:true
    expect(legacy.nextRunAt).toBeNull(); // no next-run advertised
    // The ordinary task is unaffected — enabled with a real next-run.
    const ok = res.body.tasks.find(
      (t: { id: string }) => t.id === normal.body.id,
    );
    expect(ok.enabled).toBe(true);
    expect(typeof ok.nextRunAt).toBe('number');
  });

  it('refuses a manual run for a legacy guarded task (409 task_legacy_unsupported, no record)', async () => {
    // The direct `/run` path is a second fail-closed guard: the task's on-disk
    // `enabled` may still be true, so the disabled check is not enough. Running
    // it here would execute the prompt with its removed safety gate ignored.
    await seedTask({
      id: 'legacy-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-run',
      condition: 'only when files changed',
    });
    const res = await request(h.app).post('/scheduled-tasks/legacy-run/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    // The message points at re-creating the task / the create_sub_session path.
    expect(res.body.error).toContain('create_sub_session');
    // No phantom run recorded and lastFiredAt untouched.
    const list = await request(h.app).get('/scheduled-tasks');
    const t = list.body.tasks.find(
      (x: { id: string }) => x.id === 'legacy-run',
    );
    expect(t.runs).toEqual([]);
    expect(t.lastFiredAt).toBe(1_700_000_000_000);
  });

  it('preserves a no-write legacy rejection when the generation closes', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    await seedTask({
      id: 'legacy-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-run',
      condition: 'only when files changed',
    });

    const res = await request(h.app).post('/scheduled-tasks/legacy-run/run');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    expect(checks).toBe(1);
  });

  it('refuses to enable a legacy guarded task via PATCH (409 task_legacy_unsupported)', async () => {
    // `toView` reports the task disabled, so the only PATCH the UI sends is the
    // Enable toggle. Accepting it (200) would read back disabled again — an
    // Enable control that can never succeed with no error. Reject it instead.
    await seedTask({
      id: 'legacy-enable',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: false,
      sessionId: 'sess-legacy-enable',
      condition: 'only when files changed',
    });
    const res = await request(h.app)
      .patch('/scheduled-tasks/legacy-enable')
      .send({ enabled: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    // The task stays disabled on disk (no write) and still reads back disabled.
    const list = await request(h.app).get('/scheduled-tasks');
    const t = list.body.tasks.find(
      (x: { id: string }) => x.id === 'legacy-enable',
    );
    expect(t.enabled).toBe(false);
  });

  it('preserves a legacy PATCH rejection when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    await seedTask({
      id: 'legacy-enable',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: false,
      sessionId: 'sess-legacy-enable',
      condition: 'only when files changed',
    });

    const res = await request(h.app)
      .patch('/scheduled-tasks/legacy-enable')
      .send({ enabled: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    expect(checks).toBe(1);
  });

  it('removes a ONE-SHOT task on manual run (so the scheduler cannot fire it again)', async () => {
    await seedTask({
      id: 'os-run',
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    });
    const res = await request(h.app).post('/scheduled-tasks/os-run/run');
    expect(res.status).toBe(200);
    expect(res.body.runs.at(-1).kind).toBe('manual'); // run recorded in response
    expect(res.body.nextRunAt).toBeNull(); // consumed — no future fire advertised
    // The one-shot is gone from the store — its single fire already happened.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
  });

  it('revokes channel delivery when a manual run consumes a one-shot task', async () => {
    const delivery = {
      kind: 'channel',
      target: {
        channelName: 'dingtalk',
        type: 'user' as const,
        id: 'user-1',
      },
    };
    const created = await create({
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      delivery,
    });

    const res = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(res.status).toBe(200);
    const firedAt = res.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: created.body.sessionId,
        deliveryId: `${created.body.id}:${firedAt}`,
        source: 'scheduled',
        taskId: created.body.id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(false);
  });

  it('keeps a RECURRING task on manual run (only stamps lastFiredAt)', async () => {
    await seedTask({
      id: 'rec-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    });
    const res = await request(h.app).post('/scheduled-tasks/rec-run/run');
    expect(res.status).toBe(200);
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toHaveLength(1); // still scheduled
  });

  it('rejects a create past the max-tasks cap without spawning a session', async () => {
    for (let i = 0; i < 50; i++) {
      const r = await create({ cron: '0 9 * * *', prompt: `p${i}` });
      expect(r.status).toBe(201);
    }
    const over = await create({ cron: '0 9 * * *', prompt: 'overflow' });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('max_tasks_reached');
    // The cap is pre-checked BEFORE spawning, so an over-cap create never mints
    // a session — no orphan task session to roll back (spawned stays at 50).
    expect(h.bridge.spawned).toHaveLength(50);
    expect(h.bridge.closed).toEqual([]);
  });

  it('preserves a concurrent max-tasks response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 3) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tasks = Array.from({ length: 49 }, (_, index) => ({
      id: `task-${index}`,
      cron: '0 9 * * *',
      prompt: `prompt-${index}`,
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    }));
    await fsp.writeFile(file, JSON.stringify(tasks), 'utf8');
    const spawnOrAttach = h.bridge.spawnOrAttach;
    h.bridge.spawnOrAttach = async (req) => {
      const session = await spawnOrAttach(req);
      await fsp.writeFile(
        file,
        JSON.stringify([
          ...tasks,
          {
            id: 'concurrent-task',
            cron: '0 9 * * *',
            prompt: 'concurrent prompt',
            recurring: true,
            createdAt: 1_700_000_000_000,
            lastFiredAt: 1_700_000_000_000,
            enabled: true,
          },
        ]),
        'utf8',
      );
      return session;
    };

    const res = await create({ cron: '0 9 * * *', prompt: 'overflow' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('max_tasks_reached');
    expect(checks).toBe(3);
    expect(h.bridge.spawned).toEqual(['sess-1']);
    expect(h.bridge.closed).toEqual(['sess-1']);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(50);
    expect(stored.at(-1)?.id).toBe('concurrent-task');
  });

  it('updates cron / prompt / recurring via PATCH', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'orig',
      recurring: true,
    });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: '30 12 * * 1-5', prompt: 'updated', recurring: false });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({
      cron: '30 12 * * 1-5',
      prompt: 'updated',
      recurring: false,
    });

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0]).toMatchObject({
      cron: '30 12 * * 1-5',
      prompt: 'updated',
      recurring: false,
    });
  });

  it('renames the bound session to follow the task name via PATCH', async () => {
    const created = await create({
      name: 'Old',
      cron: '0 9 * * *',
      prompt: 'p',
    });
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;
    expect(h.bridge.named).toEqual([
      { sessionId: sid, displayName: 'Old', titleSource: 'auto' },
    ]);

    // Renaming the task re-labels its session.
    const rename = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ name: 'New' });
    expect(rename.status).toBe(200);
    expect(h.bridge.named).toContainEqual({
      sessionId: sid,
      displayName: 'New',
      titleSource: 'auto',
    });

    // A bare cron edit does NOT re-touch the session name.
    const count = h.bridge.named.length;
    await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: '0 10 * * *' });
    expect(h.bridge.named).toHaveLength(count);

    // Clearing the name falls the session label back to the prompt.
    await request(h.app).patch(`/scheduled-tasks/${id}`).send({ name: '' });
    expect(h.bridge.named).toContainEqual({
      sessionId: sid,
      displayName: 'p',
      titleSource: 'auto',
    });
  });

  it('rejects an invalid cron via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: 'nope' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('invalid_cron');
    // The bad PATCH must not have mutated the stored cron.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].cron).toBe('0 9 * * *');
  });

  it('rejects a PATCH with no updatable fields', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    const patch = await request(h.app).patch(`/scheduled-tasks/${id}`).send({});
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('empty_patch');
  });

  it('enforces POST field limits and boolean types', async () => {
    const longPrompt = await create({
      cron: '0 9 * * *',
      prompt: 'x'.repeat(100_001),
    });
    expect(longPrompt.status).toBe(400);
    expect(longPrompt.body.code).toBe('invalid_prompt');

    const longName = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      name: 'n'.repeat(201),
    });
    expect(longName.status).toBe(400);
    expect(longName.body.code).toBe('invalid_name');

    const badRecurring = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      recurring: 'yes',
    });
    expect(badRecurring.status).toBe(400);
    expect(badRecurring.body.code).toBe('invalid_recurring');

    const badEnabled = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      enabled: 1,
    });
    expect(badEnabled.status).toBe(400);
    expect(badEnabled.body.code).toBe('invalid_enabled');
  });

  it('rejects a POST carrying the removed `runMode` field (400 unsupported_field, nothing created)', async () => {
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      runMode: 'isolated',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_field');
    // The message names the field and points to the create_sub_session path.
    expect(res.body.error).toContain('runMode');
    expect(res.body.error).toContain('create_sub_session');
    // The task must not land on disk, and no session is spawned for it.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  it('rejects a POST carrying the removed `condition` field (400 unsupported_field, nothing created)', async () => {
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      condition: 'only when files changed',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_field');
    expect(res.body.error).toContain('condition');
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  it('rejects a PATCH carrying the removed `runMode` field (400 unsupported_field, task unchanged)', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'orig' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ prompt: 'updated', runMode: 'isolated' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('unsupported_field');
    expect(patch.body.error).toContain('runMode');

    // The rejected PATCH must not have mutated the stored task.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].prompt).toBe('orig');
  });

  it('rejects a PATCH carrying the removed `condition` field (400 unsupported_field, task unchanged)', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'orig' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ prompt: 'updated', condition: 'x' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('unsupported_field');
    expect(patch.body.error).toContain('condition');

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].prompt).toBe('orig');
  });

  // Seeds the on-disk file directly so a task can carry a real prior fire.
  const seedTask = async (task: Record<string, unknown>) => {
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify([task]), 'utf8');
  };

  const staleMutationTask = () => ({
    id: 'stale-task',
    cron: '0 9 * * *',
    prompt: 'original',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: 1_700_000_000_000,
    enabled: true,
    sessionId: 'stale-session',
  });

  it('rolls back a PATCH that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app)
      .patch('/scheduled-tasks/stale-task')
      .send({ prompt: 'stale update' });

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
  });

  it('rolls back a DELETE that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app).delete('/scheduled-tasks/stale-task');

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
    expect(h.bridge.closed).toEqual([]);
  });

  it('rolls back a manual run that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app).post('/scheduled-tasks/stale-task/run');

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
  });

  it('normalizes a legacy task (no name/enabled) on GET', async () => {
    // Pre-fields format, as tool-created tasks were written before this PR.
    await seedTask({
      id: 'leg1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // Backward compatibility: absent name → null, absent enabled → true.
    expect(res.body.tasks[0]).toMatchObject({
      id: 'leg1',
      name: null,
      enabled: true,
    });
    // Absent runs normalizes to an empty array (never undefined on the wire).
    expect(res.body.tasks[0].runs).toEqual([]);
  });

  it('surfaces on-disk run history on GET', async () => {
    await seedTask({
      id: 'h1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_540_000,
      runs: [
        { at: 1_700_000_480_000, kind: 'scheduled' },
        { at: 1_700_000_540_000, kind: 'catch-up' },
      ],
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.tasks[0].runs).toEqual([
      { at: 1_700_000_480_000, kind: 'scheduled' },
      { at: 1_700_000_540_000, kind: 'catch-up' },
    ]);
  });

  it('computes nextRunAt for an enabled task and nulls it when disabled', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(created.status).toBe(201);
    // Enabled → a concrete future fire time.
    expect(typeof created.body.nextRunAt).toBe('number');
    expect(created.body.nextRunAt).toBeGreaterThan(Date.now());

    // Disabling drops it — a paused task has no next run.
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ enabled: false });
    expect(patched.status).toBe(200);
    expect(patched.body.nextRunAt).toBeNull();

    // Re-enabling brings it back.
    const reenabled = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ enabled: true });
    expect(typeof reenabled.body.nextRunAt).toBe('number');
  });

  it('rejects a task whose run history is malformed (fix-or-delete)', async () => {
    // A present-but-corrupt `runs` routes through the same read failure as any
    // other corrupt field rather than being silently dropped.
    await seedTask({
      id: 'bad1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      runs: [{ at: 'not-a-number' }],
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_read_failed');
  });

  it('re-enabling a previously-fired task resumes from now (no catch-up)', async () => {
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000; // a genuine past fire
    await seedTask({
      id: 'r1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/r1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(true);
    // lastFiredAt advanced to ~now so the scheduler won't catch up the fires
    // it "missed" while paused.
    expect(patch.body.lastFiredAt).toBeGreaterThan(firedAt);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  it('re-enabling a recurring task disabled before its first run also resumes from now', async () => {
    // A task paused before ever firing must not catch-up its missed slot on
    // re-enable — every recurring false→true transition is stamped to now.
    const createdAt = 1_700_000_000_000;
    const createdMinute = createdAt - (createdAt % 60_000);
    await seedTask({
      id: 'n1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: createdMinute, // never actually fired
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/n1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.lastFiredAt).toBeGreaterThan(createdMinute);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  it('re-enabling a one-shot task re-seats its anchor (not fired as missed + deleted)', async () => {
    // A one-shot paused past its slot then re-enabled must fire at its NEXT
    // occurrence, not be read as a missed one-shot on the next reload and
    // silently deleted. Pin the clock at local midnight so the projected 09:00
    // is hours out and the <=90s early one-shot jitter can't undercut `now`.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000; // long past
      await seedTask({
        id: 'o1',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: false,
        createdAt,
        lastFiredAt: createdAt,
        enabled: false,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/o1')
        .send({ enabled: true });
      expect(patch.status).toBe(200);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('editing an enabled recurring task cron re-seats the anchor to now (no catch-up on save)', async () => {
    // A bare cron edit must not let the next file-watch reload retroactively
    // fire an already-past slot of the NEW expression — critical for a bound
    // task, whose catch-up runs on every reload, not just initial load.
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000; // a genuine past fire
    await seedTask({
      id: 'c1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
      sessionId: 'sess-x',
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/c1')
      .send({ cron: '30 8 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('30 8 * * *');
    expect(patch.body.lastFiredAt).toBeGreaterThan(firedAt);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  it('a cosmetically-different but equivalent cron does NOT re-seat the anchor', async () => {
    // `0 9 * * *` → `00 9 * * *` fires identically; re-seating would drop a
    // legitimately-pending catch-up. The comparison is on the effective schedule.
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000;
    await seedTask({
      id: 'eq1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/eq1')
      .send({ cron: '00 9 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('00 9 * * *'); // stored verbatim
    expect(patch.body.lastFiredAt).toBe(firedAt); // anchor untouched
  });

  it('editing only the prompt of an enabled recurring task leaves the anchor untouched', async () => {
    // A non-schedule edit must NOT disturb the firing anchor.
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000;
    await seedTask({
      id: 'p2',
      cron: '0 9 * * *',
      prompt: 'orig',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/p2')
      .send({ prompt: 'updated' });
    expect(patch.status).toBe(200);
    expect(patch.body.prompt).toBe('updated');
    expect(patch.body.lastFiredAt).toBe(firedAt); // schedule untouched
  });

  it('flipping a one-shot task to recurring re-seats the anchor to now', async () => {
    // The anchor source flips from createdAt to lastFiredAt, so re-seat it.
    const createdAt = 1_700_000_000_000;
    await seedTask({
      id: 'x1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: false,
      createdAt,
      lastFiredAt: createdAt - (createdAt % 60_000),
      enabled: true,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/x1')
      .send({ recurring: true });
    expect(patch.status).toBe(200);
    expect(patch.body.recurring).toBe(true);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  it('flipping recurring→one-shot re-seats createdAt so it fires next, not as missed', async () => {
    // A long-ago createdAt would make the new one-shot read as a MISSED slot the
    // scheduler fires + deletes immediately. Re-seating createdAt to now points
    // its next fire at the upcoming occurrence instead.
    //
    // Pin the clock at local midnight so the projected 09:00 is hours out: a
    // one-shot landing on :00/:30 is jittered EARLY by up to 90s, so a real clock
    // inside that window makes nextRunAt legitimately land before `now`. Fake
    // only Date so supertest's real timers keep working.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000;
      const firedAt = createdAt + 3 * 86_400_000;
      await seedTask({
        id: 'r2o',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt,
        lastFiredAt: firedAt,
        enabled: true,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/r2o')
        .send({ recurring: false });
      expect(patch.status).toBe(200);
      expect(patch.body.recurring).toBe(false);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated
      // The upcoming 09:00, minus at most the 90s early jitter.
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-seats a schedule edit made while DISABLED (so a later re-enable is not a missed fire)', async () => {
    // Edit a disabled one-shot's cron in one request, re-enable in another. The
    // re-seat must happen at edit time (even disabled), or the re-enable — which
    // has no schedule change of its own — leaves a weeks-old anchor that fires
    // + deletes the task immediately.
    const createdAt = 1_700_000_000_000;
    await seedTask({
      id: 'do1',
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      createdAt,
      lastFiredAt: createdAt,
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/do1')
      .send({ cron: '30 8 1 1 *' });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(false); // still disabled
    expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated now
  });

  it('editing an ENABLED one-shot cron re-seats createdAt (fires next, not as missed)', async () => {
    // Pin the clock at local midnight so the yearly projection is months out and
    // the <=90s early one-shot jitter on a :00/:30 landing can't undercut `now`.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000; // long past
      await seedTask({
        id: 'eo1',
        cron: '0 9 1 1 *',
        prompt: 'p',
        recurring: false,
        createdAt,
        lastFiredAt: createdAt,
        enabled: true,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/eo1')
        .send({ cron: '30 8 1 1 *' });
      expect(patch.status).toBe(200);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence
      // A yearly cron is up to ~366 days out from the pinned midnight; the bound
      // rejects a far-future anchor without assuming which year the test runs in.
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 366 * 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects re-enabling an archive-disabled task via PATCH (409, no write)', async () => {
    // Disabled BY archiving its session — re-enabling here would show it enabled
    // while the session stays archived and can't fire. Must unarchive instead.
    await seedTask({
      id: 'arch1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch',
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/arch1')
      .send({ enabled: true });
    expect(patch.status).toBe(409);
    expect(patch.body.code).toBe('task_session_archived');
    // The file was not mutated — the task stays disabled with its marker.
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].enabled).toBe(false);
  });

  it('still allows re-enabling a user-disabled task (no archive marker) via PATCH', async () => {
    // enabled:false WITHOUT disabledByArchive = the user's own off switch.
    await seedTask({
      id: 'usr1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/usr1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(true);
  });

  it('lets an archive-disabled task be edited in other ways (cron) without re-enabling', async () => {
    // Only enabled:true is blocked; a cron edit that leaves it disabled is fine.
    await seedTask({
      id: 'arch2',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch2',
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/arch2')
      .send({ cron: '30 8 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('30 8 * * *');
    expect(patch.body.enabled).toBe(false); // still disabled
  });

  it('reports pending loop wakeups of live sessions; tasks format unchanged', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupBySession.set('sess-b', {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
      todoWorkChainId: 'chain-1',
    });

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // tasks: the same toView array as before wakeups existed.
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body.tasks[0]).toMatchObject({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      enabled: true,
    });
    // wakeups: fields 1:1 from the session-side status.
    expect(res.body.wakeups).toEqual([
      {
        sessionId: 'sess-b',
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'check the docker slot',
        todoWorkChainId: 'chain-1',
      },
    ]);
  });

  it('skips a session that dies mid-aggregation (200, not 500)', async () => {
    await teardown(h);
    h = await makeHarness(true);
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'still alive',
    });
    h.bridge.wakeupFailSessions.add('sess-b');

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([
      {
        sessionId: 'sess-a',
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'still alive',
      },
    ]);
    // The skip count rides in the response; the daemon log keeps one
    // first-occurrence line that names the session.
    expect(res.body.wakeupsSkipped).toBe(1);
    expect(
      stderrLines.some(
        (line) =>
          line.includes('sess-b') && line.includes('wakeup status unreadable'),
      ),
    ).toBe(true);
  });

  it('logs a wedged session once and keeps counting its skips in responses', async () => {
    await teardown(h);
    h = await makeHarness(true);
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    addLiveSession(h.bridge, 'sess-b', h.workspace);
    h.bridge.wakeupFailSessions.add('sess-b');

    const first = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(first.status).toBe(200);
    expect(first.body.wakeupsSkipped).toBe(1);
    const skippedLines = () =>
      stderrLines.filter((line) => line.includes('sess-b'));
    expect(skippedLines()).toHaveLength(1);

    // A second poll of the same wedged session: the count repeats, the line does not.
    const second = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(second.status).toBe(200);
    expect(second.body.wakeupsSkipped).toBe(1);
    expect(skippedLines()).toHaveLength(1);

    // A different wedged session earns its own first-occurrence line.
    addLiveSession(h.bridge, 'sess-c', h.workspace);
    h.bridge.wakeupFailSessions.add('sess-c');
    const third = await request(h.app).get('/scheduled-tasks?view=wakeups');
    expect(third.status).toBe(200);
    expect(third.body.wakeupsSkipped).toBe(2);
    expect(stderrLines.filter((line) => line.includes('sess-c'))).toHaveLength(
      1,
    );
  });

  it('a wedged sibling loses only itself when the deadline cuts the sweep', async () => {
    // Nine instantly-read sessions (no pending wakeup) plus one armed
    // session sharing a chunk with a session whose status call never
    // settles. The route must report exactly the wedged session as
    // skipped, keep the armed sibling's wakeup in the response, and log
    // one first-occurrence line — the clean reads must not be
    // reclassified as skipped, and the settled sibling must not be
    // discarded with its wedged chunk.
    await teardown(h);
    h = await makeHarness(true);
    for (let i = 1; i <= 8; i += 1) {
      addLiveSession(h.bridge, `clean-${i}`, h.workspace);
    }
    addLiveSession(h.bridge, 'wedged', h.workspace);
    addLiveSession(h.bridge, 'armed', h.workspace);
    h.bridge.wakeupBySession.set('armed', {
      id: 'wake-armed',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'loop tick',
    });
    const realStatus = h.bridge.getSessionWakeupStatus.bind(h.bridge);
    h.bridge.getSessionWakeupStatus = (sessionId) =>
      sessionId === 'wedged'
        ? new Promise<never>(() => {
            /* wedged forever */
          })
        : realStatus(sessionId);
    // Shrink the aggregation deadline so the wedged read expires in real
    // time; faking the clock would race the route's own HTTP round-trip.
    setLoopWakeupsAggregationDeadlineForTesting(300);
    try {
      const res = await request(h.app).get('/scheduled-tasks?view=wakeups');
      expect(res.status).toBe(200);
      expect(res.body.wakeups).toEqual([
        {
          sessionId: 'armed',
          fireAtMs: 1_700_000_060_000,
          createdAt: 1_700_000_000_000,
          prompt: 'loop tick',
        },
      ]);
      expect(res.body.wakeupsSkipped).toBe(1);
      const skipLines = stderrLines.filter((line) =>
        line.includes('wakeup status unreadable'),
      );
      expect(skipLines).toHaveLength(1);
      expect(skipLines[0]).toContain('wedged');
    } finally {
      setLoopWakeupsAggregationDeadlineForTesting(undefined);
    }
  });

  it('reports wakeups: [] when no live sessions exist', async () => {
    await teardown(h);
    h = await makeHarness(true);
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([]);
  });

  it('reports wakeups: [] for a target without a wakeups bridge', async () => {
    // The default harness has no runtime -> wakeupsBridge is undefined.
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'never queried',
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([]);
  });

  it('serves ?view=wakeups even when the tasks file is corrupt', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'still here',
    });
    await fsp.writeFile(getCronFilePath(h.workspace), 'CORRUPT {{{', 'utf8');

    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'wakeups' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      wakeups: [
        {
          sessionId: 'sess-a',
          fireAtMs: 1_700_000_060_000,
          createdAt: 1_700_000_000_000,
          prompt: 'still here',
        },
      ],
    });
  });

  it('serves ?view=tasks without asking the bridge for wakeup statuses', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    addLiveSession(h.bridge, 'sess-a', h.workspace);
    h.bridge.wakeupBySession.set('sess-a', {
      id: 'lw-a',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'never queried',
    });

    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'tasks' });
    expect(res.status).toBe(200);
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body).not.toHaveProperty('wakeups');
    expect(h.bridge.wakeupStatusCalls).toEqual([]);
  });

  it('rejects an unknown ?view with 400', async () => {
    const res = await request(h.app)
      .get('/scheduled-tasks')
      .query({ view: 'bogus' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_view');
  });

  it('answers 200 with wakeups: [] when the aggregation itself fails', async () => {
    await teardown(h);
    h = await makeHarness(true);
    await seedTask({
      id: 't1',
      cron: '0 9 * * *',
      prompt: 'digest',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
    });
    h.bridge.listSessionsError = new Error('ACP child wedged');

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // The tasks half of the response is untouched by the aggregation fault.
    expect(res.body.tasks).toHaveLength(1);
    expect(res.body.wakeups).toEqual([]);
    // The daemon log names the aggregation — not the tasks file. Assert on
    // the message the tasks-half catch actually writes to stderr (the
    // "may be corrupt" wording lives only in the JSON body).
    expect(
      stderrLines.some(
        (line) =>
          line.includes('wakeup aggregation failed') &&
          line.includes('ACP child wedged'),
      ),
    ).toBe(true);
    expect(
      stderrLines.some((line) =>
        line.includes('failed to read the tasks file'),
      ),
    ).toBe(false);
  });
});

describe('scheduledTaskSessionName', () => {
  it('keeps the title flat and collapses whitespace', () => {
    expect(scheduledTaskSessionName('  Daily   digest ')).toBe('Daily digest');
  });

  it('strips terminal control sequences (else the bridge guard drops the rename)', () => {
    // The CSI sequence is flattened to a space (and collapsed), leaving no
    // control char to trip the bridge's title guard.
    const name = scheduledTaskSessionName('ab\x1b[31mc');
    expect(name).toBe('ab c');
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x1f\x7f-\x9f]/.test(name)).toBe(false);
  });

  it('truncates on a code-point boundary (no lone surrogate)', () => {
    // 59 ASCII then an emoji straddling the 60-char cap — a naive slice would
    // split its surrogate pair, leaving an orphaned high surrogate.
    const name = scheduledTaskSessionName('x'.repeat(59) + '\u{1F600}tail');
    for (let i = 0; i < name.length; i++) {
      const c = name.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = name.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true); // always paired
      }
    }
    expect(name.endsWith('…')).toBe(true);
  });

  it('strips Unicode bidi override/isolate chars (Trojan-Source reordering defense)', () => {
    // The bridge's title guard only rejects C0/DEL, so bidi controls (all
    // > 0x9f) slip through and would visually reorder the label in renderers
    // that honor bidi. Inputs are built from code points so this test file
    // itself carries no reordering controls.
    const RLO = String.fromCodePoint(0x202e); // right-to-left override
    expect(scheduledTaskSessionName(`inv${RLO}fdp.exe`)).toBe('invfdp.exe');
    // Every isolate (U+2066 LRI, U+2067 RLI, U+2068 FSI, U+2069 PDI) too.
    const isolates = [0x2066, 0x2067, 0x2068, 0x2069]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`a${isolates}b`)).toBe('ab');
    // And the remaining embedding/override chars (U+202A-U+202D).
    const embeds = [0x202a, 0x202b, 0x202c, 0x202d]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`x${embeds}y`)).toBe('xy');
    // And the standalone directional marks (U+061C ALM, U+200E LRM, U+200F RLM),
    // which are also Bidi_Control but invisible rather than reordering.
    const marks = [0x061c, 0x200e, 0x200f]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`m${marks}n`)).toBe('mn');
  });
});

// ── Workspace-qualified routes ──────────────────────────────────────────────

interface QualifiedRuntime {
  workspaceId: string;
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
  trusted: boolean;
  provenance?: 'existing' | 'live-conversation';
  bridge: StubBridge;
}

interface QualifiedHarness {
  app: express.Application;
  scratch: string;
  primary: QualifiedRuntime;
  secondary: QualifiedRuntime;
  untrusted: QualifiedRuntime;
  activity: ConversationRuntimeActivityGate;
  workspaceRegistry: WorkspaceRegistry;
}

/** A registry stub exposing only what the qualified route resolver touches:
 * lookup by id, lookup by cwd, and list (for the mismatch fallback). */
function makeStubRegistry(runtimes: QualifiedRuntime[]): WorkspaceRegistry {
  const asRuntime = (r: QualifiedRuntime) => r as unknown as WorkspaceRuntime;
  const entries = runtimes.map((runtime, index) => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: index === 0,
    removable: index !== 0,
    get internal() {
      return runtime.provenance === 'live-conversation';
    },
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active' as const,
    current: {
      generationId: 1,
      policyRevision: 'test',
      runtime: asRuntime(runtime),
      guard: {
        closed: false,
        assertOpen: () => {},
        close: () => {},
      },
    },
    configuredRevision: 'test',
    appliedRevision: 'test',
  }));
  return {
    list: () =>
      runtimes
        .filter((runtime) => runtime.provenance !== 'live-conversation')
        .map(asRuntime),
    listEntries: () => entries.filter((entry) => !entry.internal),
    listAll: () => runtimes.map(asRuntime),
    listAllEntries: () => entries,
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getManagedEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getByWorkspaceId: (id: string) => {
      const found = runtimes.find((r) => r.workspaceId === id);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((r) => r.workspaceCwd === cwd);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getManagedByWorkspaceId: (id: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceId === id);
      return found ? asRuntime(found) : undefined;
    },
    getManagedByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceCwd === cwd);
      return found ? asRuntime(found) : undefined;
    },
    resolveLiveSessionOwner: (sessionId: string) => {
      const matches = runtimes.filter((runtime) => {
        try {
          runtime.bridge.getSessionSummary(sessionId);
          return true;
        } catch (error) {
          if (error instanceof SessionNotFoundError) return false;
          throw error;
        }
      });
      if (matches.length === 0) return { kind: 'not_found' };
      if (matches.length === 1) {
        return { kind: 'found', runtime: asRuntime(matches[0]!) };
      }
      return { kind: 'ambiguous', runtimes: matches.map(asRuntime) };
    },
  } as unknown as WorkspaceRegistry;
}

async function makeQualifiedHarness(): Promise<QualifiedHarness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-wsq-'));
  Storage.setRuntimeBaseDir(scratch);

  const mkRuntime = async (
    name: string,
    trusted: boolean,
  ): Promise<QualifiedRuntime> => {
    const workspaceCwd = path.join(scratch, name);
    await fsp.mkdir(workspaceCwd, { recursive: true });
    return {
      workspaceId: `id-${name}`,
      workspaceCwd,
      sessionRuntimeBaseDir: path.join(scratch, `runtime-${name}`),
      trusted,
      bridge: makeStubBridge(),
    };
  };

  const primary = await mkRuntime('primary', true);
  const secondary = await mkRuntime('secondary', true);
  const untrusted = await mkRuntime('untrusted', false);
  const runtimes = [primary, secondary, untrusted];
  const activity = new ConversationRuntimeActivityGate();
  const workspaceRegistry = makeStubRegistry(runtimes);

  const app = express();
  app.use(express.json());
  // Both surfaces share the app, as in the real server: the primary's own
  // cron file behind `/scheduled-tasks`, every workspace behind the qualified
  // route. `bridge`-per-runtime comes from the registry.
  registerScheduledTasksRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge: primary.bridge,
    getRuntime: () => primary as unknown as WorkspaceRuntime,
    workspaceRegistry,
  });
  registerWorkspaceQualifiedScheduledTasksRoutes(app, {
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    manageScheduledTaskSessions: true,
    conversationRuntimeActivity: activity,
  });
  return {
    app,
    scratch,
    primary,
    secondary,
    untrusted,
    activity,
    workspaceRegistry,
  };
}

describe('workspace-qualified scheduled-tasks routes', () => {
  let h: QualifiedHarness;

  beforeEach(async () => {
    h = await makeQualifiedHarness();
  });
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(h.scratch, { recursive: true, force: true });
  });

  const qualified = (id: string) => `/workspaces/${id}/scheduled-tasks`;
  const cronFilePath = (runtime: QualifiedRuntime) =>
    Storage.runWithResolvedRuntimeBaseDir(runtime.sessionRuntimeBaseDir, () =>
      getCronFilePath(runtime.workspaceCwd),
    );

  it('creates a task in the targeted workspace, isolated from the primary', async () => {
    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'secondary work' });
    expect(res.status).toBe(201);
    // The bound session was minted through the SECONDARY workspace's bridge.
    expect(h.secondary.bridge.spawned).toHaveLength(1);
    expect(h.primary.bridge.spawned).toHaveLength(0);

    // It lands in the secondary's list, and NOT the primary's.
    const secList = await request(h.app).get(
      qualified(h.secondary.workspaceId),
    );
    expect(secList.body.tasks).toHaveLength(1);
    expect(secList.body.tasks[0].prompt).toBe('secondary work');
    const primaryList = await request(h.app).get('/scheduled-tasks');
    expect(primaryList.body.tasks).toHaveLength(0);
  });

  it('reuses a live-conversation session on the qualified endpoint', async () => {
    h.secondary.provenance = 'live-conversation';
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId: SECONDARY_SESSION_ID,
      });

    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBe(SECONDARY_SESSION_ID);
    expect(h.secondary.bridge.spawned).toEqual([]);
  });

  it('serves the targeted workspace pending loop wakeups over the qualified route', async () => {
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );
    h.secondary.bridge.wakeupBySession.set(SECONDARY_SESSION_ID, {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
    });

    const res = await request(h.app)
      .get(qualified(h.secondary.workspaceId))
      .query({ view: 'wakeups' });

    expect(res.status).toBe(200);
    expect(res.body.wakeups).toEqual([
      {
        sessionId: SECONDARY_SESSION_ID,
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'check the docker slot',
      },
    ]);
    // The wakeup read went to the SECONDARY runtime's bridge only.
    expect(h.secondary.bridge.wakeupStatusCalls).toEqual([
      SECONDARY_SESSION_ID,
    ]);
    expect(h.primary.bridge.wakeupStatusCalls).toEqual([]);
  });

  it('serves wakeups over the qualified route without session management enabled', async () => {
    // wakeupsBridge is runtime.bridge on the qualified surface regardless of
    // manageScheduledTaskSessions — pin that: a deployment that leaves task
    // session management off still surfaces pending loop wakeups.
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedScheduledTasksRoutes(app, {
      workspaceRegistry: h.workspaceRegistry,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      manageScheduledTaskSessions: false,
      conversationRuntimeActivity: h.activity,
    });
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );
    h.secondary.bridge.wakeupBySession.set(SECONDARY_SESSION_ID, {
      id: 'lw-1',
      fireAtMs: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      prompt: 'check the docker slot',
    });

    const res = await request(app)
      .get(qualified(h.secondary.workspaceId))
      .query({ view: 'wakeups' });

    expect(res.status).toBe(200);
    expect(res.body.wakeups).toHaveLength(1);
    expect(res.body.wakeups[0].sessionId).toBe(SECONDARY_SESSION_ID);
  });

  it('rejects a foreign session on the primary endpoint', async () => {
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: SECONDARY_SESSION_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('session_workspace_mismatch');
    expect(h.primary.bridge.spawned).toEqual([]);
  });

  it('rejects a session claimed by two runtimes as ambiguous', async () => {
    addLiveSession(
      h.primary.bridge,
      SECONDARY_SESSION_ID,
      h.primary.workspaceCwd,
    );
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: SECONDARY_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('ambiguous_session_owner');
    expect(h.primary.bridge.spawned).toEqual([]);
    expect(h.secondary.bridge.spawned).toEqual([]);
  });

  it('maps owner lookup failures to a session error', async () => {
    h.workspaceRegistry.resolveLiveSessionOwner = () => {
      throw new Error('owner lookup failed');
    };

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
  });

  it('preserves the retry hint for an unavailable session owner', async () => {
    h.workspaceRegistry.resolveLiveSessionOwner = () => ({
      kind: 'unavailable',
    });

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(res.headers['retry-after']).toBe('1');
  });

  it('writes to the targeted workspace’s own cron file on disk', async () => {
    await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    const onDisk = JSON.parse(
      await fsp.readFile(cronFilePath(h.secondary), 'utf-8'),
    );
    expect(onDisk).toHaveLength(1);
    // Neither the primary runtime nor the process-global fallback was touched.
    await expect(
      fsp.readFile(cronFilePath(h.primary), 'utf-8'),
    ).rejects.toThrow();
    await expect(
      fsp.readFile(getCronFilePath(h.secondary.workspaceCwd), 'utf-8'),
    ).rejects.toThrow();
  });

  it('patches / runs / deletes a task addressed by its workspace', async () => {
    const created = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p', name: 'orig' });
    const id = created.body.id as string;

    const patched = await request(h.app)
      .patch(`${qualified(h.secondary.workspaceId)}/${id}`)
      .send({ name: 'renamed' });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('renamed');

    const ran = await request(h.app)
      .post(`${qualified(h.secondary.workspaceId)}/${id}/run`)
      .send();
    expect(ran.status).toBe(200);
    expect(ran.body.lastFiredAt).toBeGreaterThan(0);

    const del = await request(h.app)
      .delete(`${qualified(h.secondary.workspaceId)}/${id}`)
      .send();
    expect(del.status).toBe(200);
    const after = await request(h.app).get(qualified(h.secondary.workspaceId));
    expect(after.body.tasks).toHaveLength(0);
  });

  it('resolves a workspace by absolute path too', async () => {
    const res = await request(h.app)
      .post(qualified(encodeURIComponent(h.secondary.workspaceCwd)))
      .send({ cron: '0 9 * * *', prompt: 'via path' });
    expect(res.status).toBe(201);
    expect(h.secondary.bridge.spawned).toHaveLength(1);
  });

  it('rejects an unknown workspace with 400 workspace_mismatch', async () => {
    const res = await request(h.app).get(qualified('id-nope')).send();
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
  });

  it('rejects an untrusted workspace with 403, without spawning', async () => {
    const res = await request(h.app)
      .post(qualified(h.untrusted.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(h.untrusted.bridge.spawned).toHaveLength(0);
  });

  it('rejects generic task creation in the Conversations workspace', async () => {
    h.secondary.provenance = 'live-conversation';

    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'must not create a root session' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('live_session_creation_reserved');
    expect(h.secondary.bridge.spawned).toHaveLength(0);
    await expect(
      fsp.readFile(getCronFilePath(h.secondary.workspaceCwd), 'utf-8'),
    ).rejects.toThrow();
  });

  it('fails closed before internal task reads when the activity gate is absent', async () => {
    h.secondary.provenance = 'live-conversation';
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedScheduledTasksRoutes(app, {
      workspaceRegistry: makeStubRegistry([
        h.primary,
        h.secondary,
        h.untrusted,
      ]),
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      manageScheduledTaskSessions: true,
    });

    const response = await request(app).get(qualified(h.secondary.workspaceId));

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('conversation_runtime_unavailable');
  });

  it('holds the Conversations activity lease for the whole delete handler', async () => {
    const created = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    const taskId = created.body.id as string;
    h.secondary.provenance = 'live-conversation';
    let finishClose: (() => void) | undefined;
    const closePending = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const originalClose = h.secondary.bridge.closeSession.bind(
      h.secondary.bridge,
    );
    vi.spyOn(h.secondary.bridge, 'closeSession').mockImplementation(
      async (sessionId) => {
        await originalClose(sessionId);
        await closePending;
      },
    );

    const deletion = request(h.app)
      .delete(`${qualified(h.secondary.workspaceId)}/${taskId}`)
      .then((response) => response);
    await vi.waitFor(() => expect(h.secondary.bridge.closed).toHaveLength(1));
    let drained = false;
    const drain = h.activity.sealAndWait().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    finishClose?.();
    expect((await deletion).status).toBe(200);
    await drain;
    expect(drained).toBe(true);

    const late = await request(h.app).get(qualified(h.secondary.workspaceId));
    expect(late.status).toBe(503);
    expect(late.body.code).toBe('daemon_draining');
  });
});
