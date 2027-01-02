/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readCronTasks,
  updateCronTasks,
  writeCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  releaseLock,
  tryAcquireLock,
} from '@qwen-code/qwen-code-core/services/cronTasksLock.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  startDaemonScheduledTaskScheduler,
  type DaemonScheduledTaskBridge,
} from './scheduled-task-scheduler.js';

function createFakeBridge(workspaceCwd: string) {
  const resident = new Set<string>();
  const busySessions = new Set<string>();
  const sentPrompts: Array<{
    sessionId: string;
    text: string;
    signal?: AbortSignal;
    queuedWhileBusy: boolean;
  }> = [];
  const spawned: Array<{
    sessionId: string;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
    modelServiceId?: string;
  }> = [];
  const restored: string[] = [];
  let spawnCounter = 0;

  const bridge: DaemonScheduledTaskBridge = {
    recordHeartbeat: vi.fn(),
    resumeSession: vi.fn(async (req) => {
      restored.push(req.sessionId);
      resident.add(req.sessionId);
      return { sessionId: req.sessionId };
    }),
    spawnOrAttach: vi.fn(async (req) => {
      spawnCounter++;
      const sessionId = `spawned-${spawnCounter}`;
      resident.add(sessionId);
      spawned.push({
        sessionId,
        parentSessionId: req.parentSessionId,
        sourceType: req.sourceType,
        sourceId: req.sourceId,
        modelServiceId: req.modelServiceId,
      });
      return { sessionId, modelApplied: true };
    }),
    closeSession: vi.fn(async (sessionId) => {
      resident.delete(sessionId);
    }),
    updateSessionMetadata: vi.fn(),
    getSessionSummary: vi.fn((sessionId) => {
      if (!resident.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        workspaceCwd,
        hasActivePrompt: busySessions.has(sessionId),
      };
    }),
    sendPrompt: vi.fn(async (sessionId, req, signal, context) => {
      if (!resident.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      const text = req.prompt
        .map((p: { type: string; text: string }) => p.text)
        .join('\n');
      sentPrompts.push({
        sessionId,
        text,
        signal,
        queuedWhileBusy: busySessions.has(sessionId),
      });
      context?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' };
    }),
  };

  return { bridge, resident, busySessions, sentPrompts, spawned, restored };
}

describe('startDaemonScheduledTaskScheduler', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 10, 0, 30)));
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-cron-sched-'));
    workspaceCwd = path.join(tmpRoot, 'project');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const inRuntime = <T>(fn: () => Promise<T>): Promise<T> =>
    Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, fn);

  const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for condition');
  };

  it('restores a non-resident bound session and sends a normal prompt on tick', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'task0001',
          cron: '* * * * *',
          prompt: 'Check build status',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-cold',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await controller.stopAndRelease();

    expect(fake.restored).toEqual(['sess-cold']);
    expect(fake.sentPrompts[0]).toMatchObject({
      sessionId: 'sess-cold',
      text: 'Check build status',
      queuedWhileBusy: false,
    });
  });

  it('queues prompt when session is busy without interrupting active turn', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'busy0001',
          cron: '* * * * *',
          prompt: 'Queued check',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-busy',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-busy');
    fake.busySessions.add('sess-busy');

    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await controller.stopAndRelease();

    expect(fake.restored).toEqual([]);
    expect(fake.sentPrompts[0]).toMatchObject({
      sessionId: 'sess-busy',
      text: 'Queued check',
      queuedWhileBusy: true,
    });
  });

  it('runs overdue catch-up and missed one-shot confirm-first notification', async () => {
    const past = Date.now() - 10 * 60_000;
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'catch001',
          cron: '* * * * *',
          prompt: 'Catch up recurring',
          recurring: true,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-catch',
        },
        {
          id: 'miss0001',
          cron: '* * * * *',
          prompt: 'Missed one-shot prompt',
          recurring: false,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-miss',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;
    await waitFor(() => fake.sentPrompts.length === 2);
    await controller.stopAndRelease();

    const catchPrompt = fake.sentPrompts.find(
      (p) => p.sessionId === 'sess-catch',
    );
    const missPrompt = fake.sentPrompts.find(
      (p) => p.sessionId === 'sess-miss',
    );
    expect(catchPrompt?.text).toBe('Catch up recurring');
    expect(missPrompt?.text).toContain('Do NOT execute');
    expect(missPrompt?.text).toContain('Missed one-shot prompt');

    const remaining = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(remaining.map((t) => t.id)).toEqual(['catch001']);
    expect(remaining[0]!.runs?.at(-1)?.kind).toBe('catch-up');
  });

  it('dispatches per_run tasks to a fresh session with trigger=scheduled and annotates run', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'prun0001',
          name: 'Nightly audit',
          cron: '* * * * *',
          prompt: 'Audit repo',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-parent',
          sessionMode: 'per_run',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    await controller.stopAndRelease();

    expect(fake.spawned).toHaveLength(1);
    expect(fake.spawned[0]!.parentSessionId).toBe('sess-parent');
    expect(fake.sentPrompts[0]!.sessionId).toBe(fake.spawned[0]!.sessionId);
    expect(fake.sentPrompts[0]!.text).toContain('Trigger: scheduled');
    expect(fake.sentPrompts[0]!.text).toContain('Audit repo');

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(after[0]!.runs?.at(-1)?.sessionId).toBe(fake.spawned[0]!.sessionId);
  });

  it('annotates run session for unbound recurring per_run tasks after binding', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'unbprun1',
          name: 'Unbound per-run',
          cron: '* * * * *',
          prompt: 'Audit unbound',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionMode: 'per_run',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    await controller.stopAndRelease();

    expect(fake.spawned).toHaveLength(2);
    const ownerSessionId = fake.spawned[0]!.sessionId;
    const childSessionId = fake.spawned[1]!.sessionId;
    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(after[0]!.sessionId).toBe(ownerSessionId);
    expect(after[0]!.runs?.at(-1)?.sessionId).toBe(childSessionId);
  });

  it('binds unbound tasks and skips disabled or gated tasks without advancing lastFiredAt', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'unb00001',
          cron: '* * * * *',
          prompt: 'Unbound task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
        },
        {
          id: 'dis00001',
          cron: '* * * * *',
          prompt: 'Disabled task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: false,
          sessionId: 'sess-disabled',
        },
        {
          id: 'gate0001',
          cron: '* * * * *',
          prompt: 'Gated task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-gated',
          gate: 'git status -s',
          condition: 'git status -s',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    await controller.stopAndRelease();

    expect(fake.sentPrompts).toHaveLength(1);
    expect(fake.sentPrompts[0]!.text).toBe('Unbound task');

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    const unbound = after.find((t) => t.id === 'unb00001')!;
    const gated = after.find((t) => t.id === 'gate0001')!;
    const disabled = after.find((t) => t.id === 'dis00001')!;
    expect(unbound.sessionId).toBe(fake.spawned[0]!.sessionId);
    expect(gated.lastFiredAt).toBe(createdAt);
    expect(gated.runs).toBeUndefined();
    expect(disabled.lastFiredAt).toBe(createdAt);
  });

  it('runs channel-delivery tasks in session with an unsupported channel notice', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'chan0001',
          cron: '* * * * *',
          prompt: 'Send daily digest',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-chan',
          delivery: {
            kind: 'channel',
            target: { channelName: 'telegram', type: 'chat', id: 'chat-42' },
          },
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const notices: Array<{
      taskId: string;
      sessionId: string;
      targets: string[];
    }> = [];
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
      onChannelDeliveryUnsupported: (info) => notices.push(info),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await controller.stopAndRelease();

    expect(notices).toHaveLength(1);
    expect(notices[0]!.taskId).toBe('chan0001');
    expect(fake.sentPrompts[0]!.text).toContain('Channel delivery');
    expect(fake.sentPrompts[0]!.text).toContain('not yet supported');
    expect(fake.sentPrompts[0]!.text).toContain('Send daily digest');
  });

  it('prevents duplicate fire across two daemons, TUI lock without starving bound tasks, and stops cleanly on generation close', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'race0001',
          cron: '* * * * *',
          prompt: 'Bound task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-race',
        },
        {
          id: 'unbtui01',
          cron: '* * * * *',
          prompt: 'Unbound task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
        },
      ]),
    );

    // 1. Legacy TUI holds `scheduled_tasks.lock`: unbound task is skipped (TUI
    // owns it), while bound task still fires via daemon-only bound lock.
    await inRuntime(() => tryAcquireLock(workspaceCwd, 'tui-1', 'tui-lock'));
    const fakeTui = createFakeBridge(workspaceCwd);
    const cTui = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fakeTui.bridge,
      restoreSession: (req) => fakeTui.bridge.resumeSession(req),
    });
    await cTui.ready;
    await inRuntime(async () => {
      cTui.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fakeTui.sentPrompts.length === 1);
    await cTui.stopAndRelease();
    expect(fakeTui.sentPrompts.map((p) => p.text)).toEqual(['Bound task']);
    await inRuntime(() => releaseLock(workspaceCwd, 'tui-1', 'tui-lock'));

    // 2. Two daemons open same workspace -> each task fires exactly once.
    await inRuntime(() =>
      updateCronTasks(workspaceCwd, (tasks) =>
        tasks.map((t) => ({ ...t, lastFiredAt: createdAt, runs: undefined })),
      ),
    );
    const fakeA = createFakeBridge(workspaceCwd);
    const fakeB = createFakeBridge(workspaceCwd);
    const cA = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fakeA.bridge,
      restoreSession: (req) => fakeA.bridge.resumeSession(req),
    });
    const cB = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fakeB.bridge,
      restoreSession: (req) => fakeB.bridge.resumeSession(req),
    });
    await Promise.all([cA.ready, cB.ready]);
    const fireAt = new Date(Date.UTC(2027, 0, 1, 10, 1, 20));
    await inRuntime(async () => {
      cA.scheduler.tick(fireAt);
      cB.scheduler.tick(fireAt);
    });
    await waitFor(
      () => fakeA.sentPrompts.length + fakeB.sentPrompts.length === 2,
    );
    await Promise.all([cA.stopAndRelease(), cB.stopAndRelease()]);
    expect(fakeA.sentPrompts.length + fakeB.sentPrompts.length).toBe(2);

    // 3. Closed generation suppresses dispatch even if ticked.
    await inRuntime(() =>
      updateCronTasks(workspaceCwd, (tasks) =>
        tasks.map((t) => ({ ...t, lastFiredAt: createdAt })),
      ),
    );
    let generationClosed = false;
    const fakeGen = createFakeBridge(workspaceCwd);
    const cGen = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fakeGen.bridge,
      restoreSession: (req) => fakeGen.bridge.resumeSession(req),
      assertGenerationOpen: () => {
        if (generationClosed) throw new Error('generation closed');
      },
    });
    await cGen.ready;
    generationClosed = true;
    await inRuntime(async () => {
      cGen.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await new Promise((r) => setTimeout(r, 80));
    await cGen.stopAndRelease();
    expect(fakeGen.sentPrompts).toHaveLength(0);
  });

  it('restores paused one-shots and marks recurring dispatchFailed on pre-admission failure without restoring admitted one-shots', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'onefail1',
          cron: '* * * * *',
          prompt: 'One-shot restore fails',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-missing',
        },
        {
          id: 'oneok001',
          cron: '* * * * *',
          prompt: 'One-shot admitted then turn errors',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-admitted',
        },
        {
          id: 'recfail1',
          cron: '* * * * *',
          prompt: 'Recurring pre-admission fail',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-recfail',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-admitted');
    fake.resident.add('sess-recfail');
    fake.bridge.sendPrompt = vi.fn(async (sessionId, _req, _sig, ctx) => {
      if (sessionId === 'sess-admitted') {
        ctx?.onPromptAdmitted?.();
        throw new Error('post-admission model timeout');
      }
      throw new Error('pre-admission transport failure');
    });

    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: async (req) => {
        if (req.sessionId === 'sess-missing') {
          throw new Error('session archived');
        }
        return fake.bridge.resumeSession(req);
      },
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await new Promise((r) => setTimeout(r, 150));
    await controller.stopAndRelease();

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    // Pre-admission failed one-shot is restored paused with sessionDispatchFailed.
    const restoredOneShot = after.find((t) => t.id === 'onefail1');
    expect(restoredOneShot).toBeDefined();
    expect(restoredOneShot?.enabled).toBe(false);
    expect(restoredOneShot?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);

    // Post-admission failed one-shot is NOT restored (at-most-once preserved).
    expect(after.find((t) => t.id === 'oneok001')).toBeUndefined();

    // Pre-admission failed recurring run is marked sessionDispatchFailed
    // without a sessionId so Web Shell raises attention instead of rendering a
    // fallback session label.
    const failedRec = after.find((t) => t.id === 'recfail1');
    expect(failedRec?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
    expect(failedRec?.runs?.at(-1)?.sessionId).toBeUndefined();
  });

  it('restores a per_run one-shot when fresh-session creation and fallback both fail before admission', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'prunfail',
          cron: '* * * * *',
          prompt: 'One-shot per_run fallback fail',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-owner',
          sessionMode: 'per_run',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.bridge.spawnOrAttach = vi.fn(async () => {
      throw new Error('fresh session spawn failed');
    });
    fake.bridge.sendPrompt = vi.fn(async () => {
      throw new Error('fallback pre-admission failure');
    });

    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: async () => {
        throw new Error('owner session restore failed');
      },
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await new Promise((r) => setTimeout(r, 150));
    await controller.stopAndRelease();

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    const restored = after.find((t) => t.id === 'prunfail');
    expect(restored).toBeDefined();
    expect(restored?.enabled).toBe(false);
    expect(restored?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
  });

  it('honors recurringMaxAgeMs setting and lets QWEN_CODE_CRON_MAX_AGE_DAYS override it', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const eightDaysAgo = Date.UTC(2027, 0, 1, 10, 0, 0) - 8 * dayMs;
    const recentFire = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'aged0001',
          cron: '* * * * *',
          prompt: 'Long-lived recurring task',
          recurring: true,
          createdAt: eightDaysAgo,
          lastFiredAt: recentFire,
          enabled: true,
          sessionId: 'sess-aged',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-aged');
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
      recurringMaxAgeMs: 30 * dayMs,
      runtimeEnv: {},
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(() => fake.sentPrompts.length === 1);
    await controller.stopAndRelease();

    // Still present on disk (not deleted as final at 7-day default).
    const afterSetting = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(afterSetting.find((t) => t.id === 'aged0001')).toBeDefined();

    // Now env var QWEN_CODE_CRON_MAX_AGE_DAYS=5 overrides recurringMaxAgeMs=30d
    // so the 8-day-old task fires one final time and is removed.
    const fakeEnv = createFakeBridge(workspaceCwd);
    fakeEnv.resident.add('sess-aged');
    const envController = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fakeEnv.bridge,
      restoreSession: (req) => fakeEnv.bridge.resumeSession(req),
      recurringMaxAgeMs: 30 * dayMs,
      runtimeEnv: { QWEN_CODE_CRON_MAX_AGE_DAYS: '5' },
    });
    await envController.ready;

    await inRuntime(async () => {
      envController.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 2, 20)));
    });
    await waitFor(() => fakeEnv.sentPrompts.length === 1);
    await envController.stopAndRelease();

    const afterEnv = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(afterEnv.find((t) => t.id === 'aged0001')).toBeUndefined();
  });

  it('stopAndRelease awaits in-flight aborted one-shot restore before resolving', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'stopone1',
          cron: '* * * * *',
          prompt: 'Aborted during shutdown',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-stop',
        },
      ]),
    );

    let sendStarted!: () => void;
    const sendStartedPromise = new Promise<void>((r) => {
      sendStarted = r;
    });
    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-stop');
    fake.bridge.sendPrompt = vi.fn(async (_sessionId, _req, signal) => {
      sendStarted();
      await new Promise<void>((_, reject) => {
        if (signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
      return { stopReason: 'end_turn' };
    });

    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await sendStartedPromise;
    expect(controller.activeWork).toBe(true);

    await controller.stopAndRelease();
    expect(controller.activeWork).toBe(false);

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    const restored = after.find((t) => t.id === 'stopone1');
    expect(restored).toBeDefined();
    expect(restored?.enabled).toBe(false);
    expect(restored?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
  });

  it('delivers unbound aged-out final recurring fire, restores failed missed one-shots, and skips /loop sentinels', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const eightDaysAgo = Date.now() - 8 * dayMs;
    const past = Date.now() - 10 * 60_000;
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'unbfinal',
          cron: '* * * * *',
          prompt: 'Unbound aged-out final run',
          recurring: true,
          createdAt: eightDaysAgo,
          lastFiredAt: past,
          enabled: true,
        },
        {
          id: 'missfail',
          cron: '* * * * *',
          prompt: 'Missed one-shot whose restore fails',
          recurring: false,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-miss-fail',
        },
        {
          id: 'loopsent',
          cron: '* * * * *',
          prompt: '<<autonomous-loop>>',
          recurring: true,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-loop',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: async (req) => {
        if (req.sessionId === 'sess-miss-fail') {
          throw new Error('archived session');
        }
        return fake.bridge.resumeSession(req);
      },
      recurringMaxAgeMs: 7 * dayMs,
      runtimeEnv: {},
    });
    await controller.ready;
    await waitFor(() =>
      fake.sentPrompts.some((p) => p.text === 'Unbound aged-out final run'),
    );
    await new Promise((r) => setTimeout(r, 80));
    await controller.stopAndRelease();

    // Unbound final fire delivered; raw loop sentinel never sent.
    expect(
      fake.sentPrompts.some((p) => p.text.includes('<<autonomous-loop>>')),
    ).toBe(false);

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    // Unbound final was deleted after delivery; failed missed one-shot restored paused.
    expect(after.find((t) => t.id === 'unbfinal')).toBeUndefined();
    const restoredMissed = after.find((t) => t.id === 'missfail');
    expect(restoredMissed?.enabled).toBe(false);
    expect(restoredMissed?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
    // Loop sentinel stayed untouched on disk.
    const sentinel = after.find((t) => t.id === 'loopsent');
    expect(sentinel?.enabled).toBe(true);
    expect(sentinel?.lastFiredAt).toBe(past);
  });

  it('cancels in-flight per_run fresh-session dispatch and tears down child when stopped before sendPrompt', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'pruncanc',
          cron: '* * * * *',
          prompt: 'Cancelled per_run',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-owner',
          sessionMode: 'per_run',
        },
      ]),
    );

    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((r) => {
      releaseSpawn = r;
    });
    let spawnStarted!: () => void;
    const spawnStartedPromise = new Promise<void>((r) => {
      spawnStarted = r;
    });

    const fake = createFakeBridge(workspaceCwd);
    const cleaned: string[] = [];
    fake.bridge.spawnOrAttach = vi.fn(async () => {
      spawnStarted();
      await spawnGate;
      fake.resident.add('child-cancelled');
      return { sessionId: 'child-cancelled', modelApplied: true };
    });

    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
      cleanupSession: async (sessionId) => {
        cleaned.push(sessionId);
      },
      drainTimeoutMs: 2_000,
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await spawnStartedPromise;

    const stopping = controller.stopAndRelease();
    releaseSpawn();
    await stopping;

    expect(fake.sentPrompts).toHaveLength(0);
    expect(cleaned).toContain('child-cancelled');
  });

  it('falls back to 7-day default on invalid QWEN_CODE_CRON_MAX_AGE_DAYS and honors bounded drainTimeoutMs', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const eightDaysAgo = Date.UTC(2027, 0, 1, 10, 0, 0) - 8 * dayMs;
    const recentFire = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'badenv01',
          cron: '* * * * *',
          prompt: 'Invalid env fallback',
          recurring: true,
          createdAt: eightDaysAgo,
          lastFiredAt: recentFire,
          enabled: true,
          sessionId: 'sess-badenv',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-badenv');
    fake.bridge.sendPrompt = vi.fn(
      async () => new Promise<{ stopReason: string }>(() => {}),
    );
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
      recurringMaxAgeMs: 30 * dayMs,
      runtimeEnv: { QWEN_CODE_CRON_MAX_AGE_DAYS: 'not-a-number' },
      drainTimeoutMs: 50,
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(
      () =>
        (fake.bridge.sendPrompt as ReturnType<typeof vi.fn>).mock.calls
          .length === 1,
    );

    // Hung sendPrompt must not wedge stopAndRelease past drainTimeoutMs.
    await controller.stopAndRelease();

    // Invalid env fell back to 7-day default (not 30-day override), so the
    // 8-day-old recurring task fired final and was removed from disk.
    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    expect(after.find((t) => t.id === 'badenv01')).toBeUndefined();
  });

  it('restores an aged-out recurring per_run task paused when final dispatch fails before admission', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const eightDaysAgo = Date.UTC(2027, 0, 1, 10, 0, 0) - 8 * dayMs;
    const recentFire = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'perfin01',
          cron: '* * * * *',
          prompt: 'Aged-out per_run final fire',
          recurring: true,
          createdAt: eightDaysAgo,
          lastFiredAt: recentFire,
          enabled: true,
          sessionId: 'sess-perfin',
          sessionMode: 'per_run',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-perfin');
    fake.bridge.spawnOrAttach = vi.fn(async () => {
      throw new Error('fresh session spawn failed');
    });
    fake.bridge.sendPrompt = vi.fn(async () => {
      throw new Error('fallback transport failed before admission');
    });
    const controller = startDaemonScheduledTaskScheduler({
      workspaceCwd,
      runtimeBaseDir,
      bridge: fake.bridge,
      restoreSession: (req) => fake.bridge.resumeSession(req),
      recurringMaxAgeMs: 7 * dayMs,
    });
    await controller.ready;

    await inRuntime(async () => {
      controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
    });
    await waitFor(
      () =>
        (fake.bridge.sendPrompt as ReturnType<typeof vi.fn>).mock.calls
          .length === 1,
    );
    await controller.stopAndRelease();

    const after = await inRuntime(() => readCronTasks(workspaceCwd));
    const restored = after.find((t) => t.id === 'perfin01');
    expect(restored).toBeDefined();
    expect(restored?.enabled).toBe(false);
    expect(restored?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
  });

  it('logs to stderr when restoreConsumedOneShot resolves false on pre-admission failure', async () => {
    const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
    await inRuntime(() =>
      writeCronTasks(workspaceCwd, [
        {
          id: 'decl0001',
          cron: '* * * * *',
          prompt: 'Declined restore one-shot',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-decl',
        },
      ]),
    );

    const fake = createFakeBridge(workspaceCwd);
    fake.resident.add('sess-decl');
    fake.bridge.sendPrompt = vi.fn(async () => {
      throw new Error('pre-admission transport fail');
    });

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const controller = startDaemonScheduledTaskScheduler({
        workspaceCwd,
        runtimeBaseDir,
        bridge: fake.bridge,
        restoreSession: (req) => fake.bridge.resumeSession(req),
      });
      await controller.ready;
      vi.spyOn(
        controller.scheduler,
        'restoreConsumedOneShot',
      ).mockResolvedValue(false);

      await inRuntime(async () => {
        controller.scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      });
      await waitFor(
        () =>
          (fake.bridge.sendPrompt as ReturnType<typeof vi.fn>).mock.calls
            .length === 1,
      );
      await controller.stopAndRelease();

      const stderrOutput = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stderrOutput).toContain('decl0001');
      expect(stderrOutput).toContain('could not restore consumed one-shot');
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
