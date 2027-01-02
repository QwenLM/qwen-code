/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getCronFilePath,
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  startScheduledTaskKeepalive,
  rehydrateScheduledTaskSessions,
} from './scheduled-task-keepalive.js';
import { registerScheduledTaskDelivery } from './routes/scheduled-tasks.js';
import {
  getScheduledTaskWebhooksFilePath,
  getScheduledTaskWebhookDeliveriesFilePath,
} from './scheduled-task-webhooks.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';

function task(over: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 't',
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
    ...over,
  };
}

describe('scheduled-task keepalive', () => {
  let scratch: string;
  let workspace: string;
  let beats: string[];
  let loads: string[];
  const bridge = {
    recordHeartbeat: (id: string) => {
      beats.push(id);
    },
    loadSession: async (req: { sessionId: string }) => {
      loads.push(req.sessionId);
    },
    resumeSession: async (req: { sessionId: string }) => {
      loads.push(req.sessionId);
    },
    spawnOrAttach: async () => {
      throw new Error('spawnOrAttach not mocked');
    },
    closeSession: async () => {
      throw new Error('closeSession not mocked');
    },
    updateSessionMetadata: () => {
      throw new Error('updateSessionMetadata not mocked');
    },
  };

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-keepalive-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    Storage.setRuntimeBaseDir(scratch);
    beats = [];
    loads = [];
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it.each([
    ['config', getScheduledTaskWebhooksFilePath],
    ['deliveries', getScheduledTaskWebhookDeliveriesFilePath],
  ] as const)(
    'reconciles a webhook %s change before the next heartbeat',
    async (_, resolveFile) => {
      const runtimeBaseDir = path.join(scratch, 'pinned');
      const file = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
        resolveFile(workspace),
      );
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const onTasksRead = vi.fn();
      const keepalive = startScheduledTaskKeepalive({
        bridge,
        boundWorkspace: workspace,
        runtimeBaseDir,
        intervalMs: 60_000,
        onTasksRead,
      });
      try {
        await fsp.writeFile(file, '{}');
        await vi.waitFor(() => expect(onTasksRead).toHaveBeenCalledWith([]), {
          timeout: 2500,
        });
      } finally {
        keepalive.stop();
      }
    },
  );

  it('binds a newly written durable task before the next heartbeat', async () => {
    const runtimeBaseDir = path.join(scratch, 'pinned');
    const file = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspace),
    );
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const spawnOrAttach = vi.fn(async () => ({ sessionId: 'new-session' }));
    const keepalive = startScheduledTaskKeepalive({
      bridge: { ...bridge, spawnOrAttach },
      boundWorkspace: workspace,
      runtimeBaseDir,
      intervalMs: 60_000,
    });
    try {
      await fsp.writeFile(file, JSON.stringify([task({ id: 'unbound' })]));
      await vi.waitFor(
        () => {
          expect(spawnOrAttach).toHaveBeenCalledWith(
            expect.objectContaining({ sourceId: 'unbound' }),
          );
          expect(keepalive.activeWork).toBe(false);
        },
        { timeout: 2500 },
      );
      const [bound] = await Storage.runWithResolvedRuntimeBaseDir(
        runtimeBaseDir,
        () => readCronTasks(workspace),
      );
      expect(bound?.sessionId).toBe('new-session');
      expect(spawnOrAttach).toHaveBeenCalledTimes(1);
    } finally {
      keepalive.stop();
    }
  });

  it('heartbeats each distinct bound session, skipping unbound tasks', async () => {
    const onTasksRead = vi.fn();
    await updateCronTasks(workspace, () => [
      task({
        id: 'a',
        sessionId: 'sess-1',
        delivery: {
          kind: 'channel',
          target: {
            channelName: 'dingtalk',
            type: 'user',
            id: 'user-1',
          },
        },
      }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c', sessionId: 'sess-1' }), // same session as 'a'
      task({ id: 'd' }), // unbound — no session to keep alive
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
      onTasksRead,
    });
    await ka.tick();
    ka.stop();
    // Deduped to the distinct bound sessions; the unbound task is skipped.
    expect(beats.sort()).toEqual(['sess-1', 'sess-2']);
    expect(onTasksRead).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 'a', sessionId: 'sess-1' }),
      ]),
    );
  });

  it('skips heartbeat and revive for disabled tasks (keeps them reap-able)', async () => {
    // A disabled task's session is intentionally left for the idle reaper — the
    // keepalive must NOT heartbeat it (which would pin it resident) and must NOT
    // revive it. This guards the `enabled === false` filter: covers both a
    // user-disabled task and one disabled by archiving (`disabledByArchive`).
    await updateCronTasks(workspace, () => [
      task({ id: 'on', sessionId: 'sess-live' }),
      task({
        id: 'off',
        sessionId: 'sess-archived',
        enabled: false,
        disabledByArchive: true,
      }),
      task({ id: 'off2', sessionId: 'sess-userdisabled', enabled: false }),
    ]);
    // Tripwire: heartbeating a disabled session would throw here, which the tick
    // then "recovers" from by attempting a revive — so a regression that stopped
    // filtering disabled tasks would surface in BOTH `beats` and `loads`.
    const guarded = {
      recordHeartbeat: (id: string) => {
        if (id !== 'sess-live') {
          throw new Error(`unexpected heartbeat for disabled session ${id}`);
        }
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: guarded,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(beats).toEqual(['sess-live']); // only the enabled task's session
    expect(loads).toEqual([]); // no revive attempted for any disabled session
  });

  it('does not heartbeat or revive a bound legacy `condition` task (never pinned)', async () => {
    // A legacy precondition task fails closed — the scheduler can never fire it,
    // so keepalive must not pin its session resident (no heartbeat) nor revive
    // it. The `condition` field predates the current DurableCronTask shape, so it
    // is attached off-type to model a task written by a pre-removal version.
    await updateCronTasks(workspace, () => [
      task({ id: 'live', sessionId: 'sess-live' }),
      task({
        id: 'legacy',
        sessionId: 'sess-legacy',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    const guarded = {
      recordHeartbeat: (id: string) => {
        if (id !== 'sess-live') {
          throw new Error(`unexpected heartbeat for legacy session ${id}`);
        }
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: guarded,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(beats).toEqual(['sess-live']); // only the fireable task's session
    expect(loads).toEqual([]); // no revive attempted for the legacy task
  });

  it('does not bind an unbound legacy `condition` task', async () => {
    await updateCronTasks(workspace, () => [
      task({
        id: 'legacy-unbound',
        prompt: 'guarded',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    let spawnCount = 0;
    const noSpawn = {
      ...bridge,
      spawnOrAttach: async () => {
        spawnCount++;
        return { sessionId: 'should-not-spawn' };
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: noSpawn,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawnCount).toBe(0);
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBeUndefined(); // still unbound
  });

  it('does not rename a bound legacy `condition` task', async () => {
    await updateCronTasks(workspace, () => [
      task({
        id: 'legacy-bound',
        sessionId: 'legacy-sess',
        prompt: 'guarded',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const naming = {
      ...bridge,
      recordHeartbeat: () => {
        // Legacy tasks are excluded from the bound set, so no heartbeat should
        // be attempted for this session in the first place.
        throw new Error('unexpected heartbeat for legacy session');
      },
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(names).toEqual([]); // legacy task is never renamed
  });

  it('heartbeats nothing (and does not throw) when there are no tasks', async () => {
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    expect(ka.activeWork).toBe(false);
    const tick = ka.tick();
    expect(ka.activeWork).toBe(true);
    ka.stop();
    expect(ka.activeWork).toBe(true);
    await expect(tick).resolves.toBeUndefined();
    expect(ka.activeWork).toBe(false);
    expect(beats).toEqual([]);
  });

  it('revives a non-resident session and keeps heartbeating siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const readMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockResolvedValue({
        sourceType: 'scheduled_task',
        sourceId: 'a',
      });
    const loadRequests: unknown[] = [];
    const reviving = {
      recordHeartbeat: (id: string) => {
        if (id === 'sess-1') throw new Error('not resident');
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        loadRequests.push(req);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    // sess-1's heartbeat failed (reaper let it go) → reloaded to resume its
    // scheduler; sess-2 was resident and still got its heartbeat.
    expect(loads).toEqual(['sess-1']);
    expect(beats).toEqual(['sess-2']);
    expect(loadRequests).toEqual([
      {
        sessionId: 'sess-1',
        workspaceCwd: workspace,
        sourceType: 'scheduled_task',
        sourceId: 'a',
      },
    ]);
    readMetadata.mockRestore();
  });

  it('a failed revive is swallowed and does not block siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const reviving = {
      recordHeartbeat: (id: string) => {
        if (id === 'sess-1') throw new Error('not resident');
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        if (req.sessionId === 'sess-1') throw new Error('transcript gone');
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await expect(ka.tick()).resolves.toBeUndefined();
    ka.stop();
    expect(loads).toEqual(['sess-1']); // revive attempted despite failing
    expect(beats).toEqual(['sess-2']); // sibling unaffected
  });

  it('backs off a failing revive instead of retrying it every tick', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const reviving = {
      recordHeartbeat: () => {
        throw new Error('not resident');
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        throw new Error('transcript gone');
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick(); // revive fails → backoff set (~intervalMs)
    await ka.tick(); // still within backoff → revive skipped
    ka.stop();
    expect(loads).toEqual(['sess-1']); // only the first pass tried
  });

  it('does not spawn a duplicate revive while a prior one is still in flight', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    let releaseLoad: (() => void) | undefined;
    const reviving = {
      recordHeartbeat: () => {
        throw new Error('not resident');
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        // Hang: loadSession isn't abortable, so it keeps running past the timeout.
        await new Promise<void>((resolve) => {
          releaseLoad = resolve;
        });
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 5, // tiny backoff so it expires quickly
      reviveTimeoutMs: 5, // revive times out fast, but the load keeps hanging
    });
    await ka.tick(); // revive starts + times out at 5ms; load still hanging
    await new Promise((r) => setTimeout(r, 30)); // let the backoff expire
    await ka.tick(); // past backoff, but the load is still in flight → skip
    ka.stop();
    expect(loads).toEqual(['sess-1']); // no duplicate spawn
    releaseLoad?.(); // let the hung load settle (cleanup)
  });

  it('does not preempt the default bridge restore deadline', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1' }),
      ]);
      let releaseLoad: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const restoring = {
        ...bridge,
        recordHeartbeat: () => {
          throw new Error('not resident');
        },
        resumeSession: async () => {
          markStarted?.();
          await new Promise<void>((resolve) => {
            releaseLoad = resolve;
          });
        },
      };
      const ka = startScheduledTaskKeepalive({
        bridge: restoring,
        boundWorkspace: workspace,
        intervalMs: 60_000,
      });
      let settled = false;
      const tick = ka.tick().finally(() => {
        settled = true;
      });
      await started;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      releaseLoad?.();
      await tick;
      ka.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() is idempotent', async () => {
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    ka.stop();
    expect(() => ka.stop()).not.toThrow();
  });

  it('revives through the worktree-aware restore callback when provided', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1', sessionOwnedByTask: false }),
    ]);
    const restoreSession = vi.fn().mockResolvedValue(undefined);
    const resumeSession = vi
      .fn()
      .mockRejectedValue(new Error('raw resume bypassed worktree restore'));
    const ka = startScheduledTaskKeepalive({
      bridge: {
        ...bridge,
        recordHeartbeat: () => {
          throw new Error('not resident');
        },
        resumeSession,
      },
      restoreSession,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    try {
      await ka.tick();
      expect(restoreSession).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        workspaceCwd: workspace,
      });
      expect(resumeSession).not.toHaveBeenCalled();
    } finally {
      ka.stop();
    }
  });

  it('retries at the next tick after load refusals and keeps the failure count', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1', sessionOwnedByTask: false }),
      ]);
      // Phase-accurate cadence test:
      // 1. Seed one genuine failure (failures -> 1, backoff 1x interval).
      // 2. After that backoff elapses, hit two load refusals whose settle
      //    takes 40 ms. Advance to the NEXT tick's exact phase (intervalMs
      //    after tick start, i.e. intervalMs - 40 after settle): arming
      //    nextAttemptAt at `Date.now() + intervalMs` would skip a whole tick.
      // 3. Follow with a second genuine failure: keeping the seeded count
      //    raises failures 1 -> 2 (backoff 2x interval = 20_000 ms); resetting
      //    failures to 0 on a load refusal would only back off 1x (10_000 ms).
      const attemptTimes: number[] = [];
      const outcomes: Array<'genuine' | 'load' | 'ok'> = [
        'genuine',
        'load',
        'load',
        'genuine',
        'ok',
      ];
      let step = 0;
      const restoreSession = vi.fn(async () => {
        attemptTimes.push(Date.now());
        vi.setSystemTime(Date.now() + 40);
        const outcome = outcomes[step++] ?? 'ok';
        if (outcome === 'load') {
          throw new SystemOverloadedError('cpu_load', 2.5, 20);
        }
        if (outcome === 'genuine') {
          throw new Error('transcript gone');
        }
        return undefined;
      });
      const ka = startScheduledTaskKeepalive({
        bridge: {
          ...bridge,
          recordHeartbeat: () => {
            throw new Error('not resident');
          },
        },
        restoreSession,
        boundWorkspace: workspace,
        intervalMs: 10_000,
      });
      ka.stop();
      // Tick 1 at T=0: genuine failure #1 (settles at T+40 -> nextAttemptAt T+10_040).
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(1);

      // Tick 2 at T=10_040 (past 1x backoff): load refusal #1 (settles T+10_080).
      vi.setSystemTime(attemptTimes[0] + 10_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(2);

      // Tick 3 at exact next cadence (T+20_040 = tick2Start + 10_000, only
      // 9_960 ms after settle): load refusal #2 must NOT be skipped.
      vi.setSystemTime(attemptTimes[1] + 10_000);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(3);

      // Tick 4 at exact next cadence (tick3Start + 10_000): genuine failure #2
      // (settles at +40 ms; failures 1 -> 2 => backoff 20_000 ms).
      vi.setSystemTime(attemptTimes[2] + 10_000);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(4);
      const secondGenuineAt = attemptTimes[3];

      // One interval + settle later (10_040 ms): still suppressed because
      // failures stayed at 1 through the load refusals and became 2 (20_000 ms).
      vi.setSystemTime(secondGenuineAt + 10_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(4);

      // Two intervals + settle later (20_040 ms): now allowed and succeeds.
      vi.setSystemTime(secondGenuineAt + 20_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(5);
      ka.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rehydrates through the worktree-aware restore callback when provided', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const restoreSession = vi.fn().mockResolvedValue(undefined);
    const resumeSession = vi
      .fn()
      .mockRejectedValue(new Error('raw resume bypassed worktree restore'));

    const res = await rehydrateScheduledTaskSessions({
      bridge: { resumeSession },
      restoreSession,
      boundWorkspace: workspace,
    });

    expect(res).toEqual({ loaded: ['sess-1'], failed: [] });
    expect(restoreSession).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: workspace,
    });
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it('rehydrate loads each distinct bound session, skipping unbound', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c', sessionId: 'sess-1' }), // same session as 'a'
      task({ id: 'd' }), // unbound
    ]);
    const readMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockImplementation(async (sessionId) => ({
        sourceType: 'scheduled_task',
        sourceId: `task-for-${sessionId}`,
      }));
    const loaded: Array<{
      sessionId: string;
      sourceType?: string;
      sourceId?: string;
    }> = [];
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async (req) => {
          loaded.push(req);
        },
      },
      boundWorkspace: workspace,
    });
    expect(loaded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: 'sess-1',
          sourceType: 'scheduled_task',
          sourceId: 'task-for-sess-1',
        }),
        expect.objectContaining({
          sessionId: 'sess-2',
          sourceType: 'scheduled_task',
          sourceId: 'task-for-sess-2',
        }),
      ]),
    );
    expect(res.loaded.sort()).toEqual(['sess-1', 'sess-2']);
    expect(res.failed).toEqual([]);
    readMetadata.mockRestore();
  });

  it('rehydrate records a gone session as failed but keeps loading siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'gone' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const errors: string[] = [];
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async (req) => {
          if (req.sessionId === 'gone') throw new Error('missing transcript');
        },
      },
      boundWorkspace: workspace,
      onError: (sid) => errors.push(sid),
    });
    expect(res.loaded).toEqual(['sess-2']);
    expect(res.failed).toEqual(['gone']);
    expect(errors).toEqual(['gone']);
  });

  it('rehydrate is a no-op when there are no tasks', async () => {
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          throw new Error('should not be called');
        },
      },
      boundWorkspace: workspace,
    });
    expect(res).toEqual({ loaded: [], failed: [] });
  });

  it('skips load-admission refusals during rehydrate without recording failure or alerting', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const onError = vi.fn();
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async ({ sessionId }) => {
          if (sessionId === 'sess-1') {
            throw new SystemOverloadedError('cpu_load', 3.0, 5);
          }
        },
      },
      boundWorkspace: workspace,
      onError,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(res.failed).toEqual([]);
    expect(res.loaded).toEqual(['sess-2']);
  });

  it('rehydrates in bounded batches, not all sessions at once', async () => {
    // Each loadSession forks a child; loading all (up to 50) at once would spike
    // the host. Seed more sessions than the concurrency cap and assert the
    // in-flight count never exceeds it.
    const many = Array.from({ length: 12 }, (_, i) =>
      task({ id: `t${i}`, sessionId: `s${i}` }),
    );
    await updateCronTasks(workspace, () => many);
    let inFlight = 0;
    let maxInFlight = 0;
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
        },
      },
      boundWorkspace: workspace,
    });
    expect(res.loaded).toHaveLength(12); // all still loaded
    expect(maxInFlight).toBeLessThanOrEqual(4); // but batched, never all at once
  });

  it('completes the sweep even when loads hang past the timeout (never wedges)', async () => {
    // loadSession isn't abortable. If a worker awaited each hung load until it
    // truly settled, enough never-settling loads would pin every worker and the
    // whole boot sweep would never complete — later task sessions would never
    // rehydrate. The timeout must free the worker to drain the rest of the queue;
    // a hung load is recorded failed and left running in the background. This is
    // the regression guard for that pre-fix deadlock: with the old "await the
    // load after timeout" behavior this test would hang and time out.
    const many = Array.from({ length: 12 }, (_, i) =>
      task({ id: `t${i}`, sessionId: `s${i}` }),
    );
    await updateCronTasks(workspace, () => many);
    let started = 0;
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        // Never resolves — a genuinely hung, non-abortable load.
        resumeSession: () => {
          started++;
          return new Promise<void>(() => {});
        },
      },
      boundWorkspace: workspace,
      loadTimeoutMs: 20,
    });
    expect(res.failed).toHaveLength(12); // every session recorded failed...
    expect(res.loaded).toHaveLength(0);
    expect(started).toBe(12); // ...and every queued session was still attempted
  });

  it('does not preempt the default bridge restore deadline during rehydrate', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1' }),
      ]);
      let releaseLoad: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const rehydrate = rehydrateScheduledTaskSessions({
        bridge: {
          resumeSession: async () => {
            markStarted?.();
            await new Promise<void>((resolve) => {
              releaseLoad = resolve;
            });
          },
        },
        boundWorkspace: workspace,
      });
      let settled = false;
      void rehydrate.finally(() => {
        settled = true;
      });
      await started;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      releaseLoad?.();
      await expect(rehydrate).resolves.toEqual({
        loaded: ['sess-1'],
        failed: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('disables an overflowing rehydrate watchdog delay', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      },
      boundWorkspace: workspace,
      loadTimeoutMs: 2_147_483_648,
    });
    expect(res).toEqual({ loaded: ['sess-1'], failed: [] });
  });

  it('binds an unbound task to a dedicated session and writes sessionId to disk', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'unbound-1', prompt: 'check build' }),
    ]);
    const spawns: unknown[] = [];
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const binding = {
      ...bridge,
      spawnOrAttach: async (req: unknown) => {
        spawns.push(req);
        return { sessionId: 'new-sess-1' };
      },
      closeSession: async () => {},
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: binding,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toEqual({
      workspaceCwd: workspace,
      sessionScope: 'thread',
      sourceType: 'scheduled_task',
      sourceId: 'unbound-1',
    });
    expect(names).toHaveLength(1);
    expect(names[0]![0]).toBe('new-sess-1');
    expect(names[0]![1].displayName).toBe('check build');
    expect(names[0]![1].titleSource).toBe('auto');
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('new-sess-1');
  });

  it('renames task-owned sessions once without renaming caller-owned ones', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'bound-1', sessionId: 'existing-sess', prompt: 'lint' }),
      task({
        id: 'caller-bound',
        sessionId: 'caller-sess',
        sessionOwnedByTask: false,
      }),
    ]);
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const naming = {
      ...bridge,
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    await ka.tick();
    ka.stop();
    expect(names).toHaveLength(1);
    expect(names[0]![0]).toBe('existing-sess');
    expect(names[0]![1].displayName).toBe('lint');
    expect(names[0]![1].titleSource).toBe('auto');
  });

  it('does not bind disabled unbound tasks', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'disabled-unbound', enabled: false }),
    ]);
    let spawnCount = 0;
    const noSpawn = {
      ...bridge,
      spawnOrAttach: async () => {
        spawnCount++;
        return { sessionId: 'should-not-spawn' };
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: noSpawn,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawnCount).toBe(0);
  });

  it('still binds a task when updateSessionMetadata fails', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'name-fail', prompt: 'test prompt' }),
    ]);
    const naming = {
      ...bridge,
      spawnOrAttach: async () => ({ sessionId: 'bound-despite-naming-fail' }),
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('metadata service down');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('bound-despite-naming-fail');
  });

  it('rolls back the spawned session when the task vanishes before write', async () => {
    // Seed an unbound task, then replace it with a different task between the
    // keepalive's read and the updateCronTasks callback — simulating a
    // concurrent delete. The spawned session must be closed AND its persisted
    // transcript removed.
    const closed: string[] = [];
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const rollbackBridge = {
      ...bridge,
      spawnOrAttach: async () => {
        // Simulate concurrent deletion: remove the task from disk right after
        // spawn returns (before updateCronTasks's read-modify-write).
        await updateCronTasks(workspace, () => []);
        return { sessionId: 'orphan-sess' };
      },
      closeSession: async (id: string) => {
        closed.push(id);
      },
      markSessionCatalogChanged: vi.fn(),
      updateSessionMetadata: () => {},
    };
    await updateCronTasks(workspace, () => [
      task({ id: 'will-vanish', prompt: 'doomed' }),
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge: rollbackBridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(closed).toContain('orphan-sess');
    expect(removeSpy).toHaveBeenCalledWith('orphan-sess');
    // The persisted removal succeeded, so the catalog clock advances.
    expect(rollbackBridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    removeSpy.mockRestore();
  });

  it('rolls back when another process binds the task before write', async () => {
    // Another keepalive/process binds the same task between our spawn and
    // our updateCronTasks lock. Our spawned session must be rolled back.
    const closed: string[] = [];
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const raceBridge = {
      ...bridge,
      spawnOrAttach: async () => {
        // Simulate another process binding the task.
        await updateCronTasks(workspace, (list) =>
          list.map((t) =>
            t.id === 'raced' ? { ...t, sessionId: 'other-sess' } : t,
          ),
        );
        return { sessionId: 'our-orphan' };
      },
      closeSession: async (id: string) => {
        closed.push(id);
      },
      markSessionCatalogChanged: vi.fn(),
      updateSessionMetadata: () => {},
    };
    await updateCronTasks(workspace, () => [
      task({ id: 'raced', prompt: 'contested' }),
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge: raceBridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(closed).toContain('our-orphan');
    // The persisted removal succeeded, so the catalog clock advances.
    expect(raceBridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    // The other process's sessionId is preserved.
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('other-sess');
    removeSpy.mockRestore();
  });

  it('a hung spawnOrAttach does not stall subsequent ticks', async () => {
    // spawnOrAttach is not abortable — if it hangs, the keepalive must time
    // out and move on so later ticks can still heartbeat/revive other
    // sessions. Use a tiny interval so the backoff expires fast.
    await updateCronTasks(workspace, () => [
      task({ id: 'hung', prompt: 'will hang' }),
      task({ id: 'ok', sessionId: 'healthy-sess', prompt: 'fine' }),
    ]);
    let releaseSpawn: (() => void) | undefined;
    const hungBridge = {
      ...bridge,
      spawnOrAttach: () =>
        new Promise<{ sessionId: string }>((resolve) => {
          releaseSpawn = () => resolve({ sessionId: 'late-sess' });
        }),
      closeSession: async () => {},
      updateSessionMetadata: () => {},
    };
    const ka = startScheduledTaskKeepalive({
      bridge: hungBridge,
      boundWorkspace: workspace,
      intervalMs: 50,
      spawnTimeoutMs: 50,
    });
    // First tick: spawn hangs → timeout fires → tick completes.
    await ka.tick();
    // healthy-sess should still get heartbeated despite the hung spawn.
    expect(beats).toContain('healthy-sess');
    ka.stop();
    // Clean up the hung spawn.
    releaseSpawn?.();
  });

  it('waits for close before deleting a late spawned transcript', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'hung', prompt: 'will resolve late' }),
    ]);
    let resolveSpawn!: (value: { sessionId: string }) => void;
    let finishClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const closeSession = vi.fn(() => closeGate);
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const ka = startScheduledTaskKeepalive({
      bridge: {
        ...bridge,
        spawnOrAttach: () =>
          new Promise<{ sessionId: string }>((resolve) => {
            resolveSpawn = resolve;
          }),
        closeSession,
      },
      boundWorkspace: workspace,
      intervalMs: 50,
      spawnTimeoutMs: 5,
    });

    await ka.tick();
    resolveSpawn({ sessionId: 'late-sess' });
    await vi.waitFor(() =>
      expect(closeSession).toHaveBeenCalledWith('late-sess'),
    );
    expect(removeSpy).not.toHaveBeenCalled();

    finishClose();
    await vi.waitFor(() => expect(removeSpy).toHaveBeenCalledWith('late-sess'));
    ka.stop();
    removeSpy.mockRestore();
  });

  it('rehydration onTasksRead populates the authorization store for delivery-enabled tasks', async () => {
    const authorizations = new ChannelDeliveryAuthorizationStore();
    await updateCronTasks(workspace, () => [
      task({
        id: 'del-1',
        sessionId: 'sess-del',
        recurring: true,
        lastFiredAt: 1_700_000_000_000,
        delivery: {
          kind: 'channel',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      }),
      task({
        id: 'multi',
        sessionId: 'sess-multi',
        recurring: true,
        lastFiredAt: 1_700_000_000_000,
        deliveries: [
          {
            kind: 'channel',
            target: { channelName: 'group-A', type: 'chat', id: 'default' },
          },
          {
            kind: 'channel',
            target: { channelName: 'group-B', type: 'chat', id: 'default' },
          },
        ],
      }),
      task({ id: 'no-del', sessionId: 'sess-plain' }),
    ]);

    const result = await rehydrateScheduledTaskSessions({
      bridge,
      boundWorkspace: workspace,
      onTasksRead: (tasks) => {
        for (const t of tasks) {
          registerScheduledTaskDelivery(authorizations, workspace, t);
        }
      },
    });

    expect(result.loaded).toContain('sess-del');
    const firedAt = 1_700_000_000_000 + 60_000;
    expect(result.loaded).toContain('sess-multi');
    expect(
      authorizations.consume(workspace, {
        sessionId: 'sess-multi',
        deliveryId: `multi:${firedAt}`,
        source: 'scheduled',
        taskId: 'multi',
        firedAt,
        targets: [
          { channelName: 'group-A', type: 'chat', id: 'default' },
          { channelName: 'group-B', type: 'chat', id: 'default' },
        ],
      }),
    ).toBe(true);
    expect(
      authorizations.consume(workspace, {
        sessionId: 'sess-del',
        deliveryId: `del-1:${firedAt}`,
        source: 'scheduled',
        taskId: 'del-1',
        firedAt,
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      }),
    ).toBe(true);
  });
});
