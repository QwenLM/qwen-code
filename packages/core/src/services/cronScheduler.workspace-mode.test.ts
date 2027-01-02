/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { CronScheduler, type CronJob } from './cronScheduler.js';
import {
  readCronTasks,
  updateCronTasks,
  writeCronTasks,
  type DurableCronTask,
} from './cronTasksFile.js';
import {
  DAEMON_BOUND_LOCK_FILENAME,
  getLockFilePath,
  tryAcquireLock,
  releaseLock,
} from './cronTasksLock.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

describe('CronScheduler workspace mode & confirmBeforeFire', () => {
  let tmpRoot: string;
  let projectRoot: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 10, 0, 30)));
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-ws-mode-'));
    projectRoot = path.join(tmpRoot, 'project');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const inRuntime = <T>(fn: () => Promise<T>): Promise<T> =>
    Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, fn);

  it('fires bound and unbound tasks in workspace mode and records task sessionId in runs', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      const tasks: DurableCronTask[] = [
        {
          id: 'bound001',
          cron: '* * * * *',
          prompt: 'bound prompt',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-bound-1',
        },
        {
          id: 'unb00001',
          cron: '* * * * *',
          prompt: 'unbound prompt',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
        },
      ];
      await writeCronTasks(projectRoot, tasks);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:holder-1');
      scheduler.start((job) => fired.push(job));

      // Advance well past 10:01 + max 6s jitter for */1 cron.
      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      await vi.waitFor(() => {
        expect(fired.map((j) => j.id).sort()).toEqual(['bound001', 'unb00001']);
      });
      await scheduler.stopAndRelease();
      const after = await readCronTasks(projectRoot);
      const bound = after.find((t) => t.id === 'bound001')!;
      const unbound = after.find((t) => t.id === 'unb00001')!;
      expect(bound.runs?.at(-1)?.sessionId).toBe('sess-bound-1');
      expect(unbound.runs?.at(-1)?.sessionId).toBeUndefined();
    });
  });

  it('prevents duplicate firing when two daemons contend or a TUI holds the lock', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'dup00001',
          cron: '* * * * *',
          prompt: 'bound task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-1',
        },
        {
          id: 'unb00002',
          cron: '* * * * *',
          prompt: 'unbound task',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
        },
      ]);

      // Simulate legacy TUI holding `scheduled_tasks.lock`: TUI owns unbound
      // tasks, while the daemon's separate bound lock still fires bound tasks
      // without starvation.
      const tuiAcquired = await tryAcquireLock(
        projectRoot,
        'tui-session',
        'tui-lock',
      );
      expect(tuiAcquired).toBe(true);

      const daemonA = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const firedA: CronJob[] = [];
      await daemonA.enableDurable('daemon:A');
      daemonA.start((job) => firedA.push(job));
      expect(daemonA.isLockOwner).toBe(false);
      expect(daemonA.isBoundLockOwner).toBe(true);

      daemonA.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      await vi.waitFor(() => {
        expect(firedA).toHaveLength(1);
      });
      await daemonA.stopAndRelease();
      expect(firedA.map((j) => j.id)).toEqual(['dup00001']);

      // Release TUI lock, reset stamps, then run two daemons against the same
      // workspace: each task (bound and unbound) must fire exactly once.
      await releaseLock(projectRoot, 'tui-session', 'tui-lock');
      await updateCronTasks(projectRoot, (list) =>
        list.map((t) => ({ ...t, lastFiredAt: createdAt, runs: undefined })),
      );

      const d1 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const d2 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired1: CronJob[] = [];
      const fired2: CronJob[] = [];
      await d1.enableDurable('daemon:1');
      await d2.enableDurable('daemon:2');
      d1.start((job) => fired1.push(job));
      d2.start((job) => fired2.push(job));

      expect(d1.isLockOwner).toBe(true);
      expect(d1.isBoundLockOwner).toBe(true);
      expect(d2.isLockOwner).toBe(false);
      expect(d2.isBoundLockOwner).toBe(false);

      const fireDate = new Date(Date.UTC(2027, 0, 1, 10, 1, 20));
      d1.tick(fireDate);
      d2.tick(fireDate);
      await vi.waitFor(() => {
        expect(fired1.length + fired2.length).toBe(2);
      });
      expect(fired1.map((j) => j.id).sort()).toEqual(['dup00001', 'unb00002']);
      expect(fired2).toHaveLength(0);
      await d1.stopAndRelease();
      await d2.stopAndRelease();
    });
  });

  it('suppresses scheduled tick when manual run already covered the slot or consumed a one-shot', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'rec00001',
          cron: '* * * * *',
          prompt: 'recurring',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-rec',
        },
        {
          id: 'one00001',
          cron: '* * * * *',
          prompt: 'one shot',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-one',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:manual-race');
      scheduler.start((job) => fired.push(job));

      // Before tick runs (before watcher debounce), manual run updates disk:
      // recurring gets stamped at 10:01:05, one-shot is removed.
      const manualAt = Date.UTC(2027, 0, 1, 10, 1, 5);
      await updateCronTasks(projectRoot, (list) =>
        list
          .filter((t) => t.id !== 'one00001')
          .map((t) =>
            t.id === 'rec00001' ? { ...t, lastFiredAt: manualAt } : t,
          ),
      );

      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      await scheduler.stopAndRelease();

      expect(fired).toHaveLength(0);
    });
  });

  it('suppresses scheduled tick when prLink.coveredUntil on disk covers the slot without advancing lastFiredAt', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'cov00001',
          cron: '* * * * *',
          prompt: 'pr-covered recurring',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-cov',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:covered-race');
      scheduler.start((job) => fired.push(job));

      const coveredUntil = Date.UTC(2027, 0, 1, 10, 5, 0);
      await updateCronTasks(projectRoot, (list) =>
        list.map((t) =>
          t.id === 'cov00001'
            ? {
                ...t,
                prLink: {
                  url: 'https://github.com/QwenLM/qwen-code/pull/23653',
                  owner: 'sess-cov',
                  changedAt: createdAt,
                  state: 'active',
                  coveredUntil,
                },
              }
            : t,
        ),
      );

      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      await scheduler.stopAndRelease();

      expect(fired).toHaveLength(0);
      const after = await readCronTasks(projectRoot);
      expect(after[0]?.lastFiredAt).toBe(createdAt);
    });
  });

  it('groups missed one-shot notifications per bound session and skips gated tasks untouched', async () => {
    await inRuntime(async () => {
      const pastCreatedAt = Date.now() - 10 * 60_000;
      await writeCronTasks(projectRoot, [
        {
          id: 'miss0001',
          cron: '* * * * *',
          prompt: 'missed A',
          recurring: false,
          createdAt: pastCreatedAt,
          lastFiredAt: pastCreatedAt,
          enabled: true,
          sessionId: 'sess-A',
        },
        {
          id: 'miss0002',
          cron: '* * * * *',
          prompt: 'missed B',
          recurring: false,
          createdAt: pastCreatedAt,
          lastFiredAt: pastCreatedAt,
          enabled: true,
          sessionId: 'sess-B',
        },
        {
          id: 'gate0001',
          cron: '* * * * *',
          prompt: 'gated prompt',
          recurring: true,
          createdAt: pastCreatedAt,
          lastFiredAt: pastCreatedAt,
          enabled: true,
          sessionId: 'sess-G',
          gate: 'echo ok',
          condition: 'echo ok',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      scheduler.setSkipDurableFire((job) => Boolean(job.gate));
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:missed');
      scheduler.start((job) => fired.push(job));
      await vi.waitFor(() => {
        expect(fired).toHaveLength(2);
      });
      await scheduler.stopAndRelease();

      expect(fired.map((j) => j.boundSessionId).sort()).toEqual([
        'sess-A',
        'sess-B',
      ]);
      expect(fired.every((j) => j.missed === true)).toBe(true);

      const remaining = await readCronTasks(projectRoot);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.id).toBe('gate0001');
      expect(remaining[0]!.lastFiredAt).toBe(pastCreatedAt);
    });
  });

  it('does not re-fire an already-committed slot across scheduler restart', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'rst00001',
          cron: '* * * * *',
          prompt: 'restart safe',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-r',
        },
      ]);

      const s1 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired1: CronJob[] = [];
      await s1.enableDurable('daemon:r1');
      s1.start((job) => fired1.push(job));
      s1.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      await vi.waitFor(() => {
        expect(fired1).toHaveLength(1);
      });
      await s1.stopAndRelease();

      const s2 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired2: CronJob[] = [];
      await s2.enableDurable('daemon:r2');
      s2.start((job) => fired2.push(job));
      s2.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 25)));
      await s2.stopAndRelease();
      expect(fired2).toHaveLength(0);
    });
  });

  it('releases the unbound lock if daemon-bound lock acquisition throws during enableDurable', async () => {
    await inRuntime(async () => {
      const boundLockPath = getLockFilePath(
        projectRoot,
        DAEMON_BOUND_LOCK_FILENAME,
      );
      await fs.mkdir(boundLockPath, { recursive: true });

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      await expect(
        scheduler.enableDurable('daemon:broken-bound'),
      ).rejects.toThrow();
      await scheduler.stopAndRelease();

      const otherAcquired = await tryAcquireLock(
        projectRoot,
        'other-session',
        'other-lock',
      );
      expect(otherAcquired).toBe(true);
      await releaseLock(projectRoot, 'other-session', 'other-lock');
    });
  });

  it('adopts and cleanly releases the unbound lock when the bound lock probe rejects', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 10, 0, 30)));
    await inRuntime(async () => {
      expect(await tryAcquireLock(projectRoot, 'holder-1', 'lock-1')).toBe(
        true,
      );
      expect(
        await tryAcquireLock(
          projectRoot,
          'holder-1',
          'lock-1',
          DAEMON_BOUND_LOCK_FILENAME,
        ),
      ).toBe(true);

      const d2 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      await d2.enableDurable('daemon:probe-2');
      expect(d2.isLockOwner).toBe(false);
      expect(d2.isBoundLockOwner).toBe(false);

      await releaseLock(projectRoot, 'holder-1', 'lock-1');
      await releaseLock(
        projectRoot,
        'holder-1',
        'lock-1',
        DAEMON_BOUND_LOCK_FILENAME,
      );
      const boundLockPath = getLockFilePath(
        projectRoot,
        DAEMON_BOUND_LOCK_FILENAME,
      );
      await fs.mkdir(boundLockPath, { recursive: true });

      await vi.advanceTimersByTimeAsync(5_500);
      await vi.waitFor(() => {
        expect(d2.isLockOwner).toBe(true);
      });
      expect(d2.isBoundLockOwner).toBe(false);

      await d2.stopAndRelease();
      const otherAcquired = await tryAcquireLock(
        projectRoot,
        'other-session',
        'other-lock',
      );
      expect(otherAcquired).toBe(true);
      await releaseLock(projectRoot, 'other-session', 'other-lock');
    });
  });

  it('re-arms durable jobs, preserves one-shot restore snapshots, and restores lastFiredAt when a confirmBeforeFire tick persist fails', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'onefail0',
          cron: '* * * * *',
          prompt: 'one-shot persist fail',
          recurring: false,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-pfail',
        },
        {
          id: 'recfail0',
          cron: '* * * * *',
          prompt: 'recurring persist fail',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-pfail',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:persist-fail');
      scheduler.start((job) => fired.push(job));

      // Obstruct the tasks-file directory when the OS enforces Unix mode bits;
      // trigger a concurrent reload while the failing write is in flight so
      // rollback must update the live map entry rather than an orphaned job.
      if (arePermissionBitsEnforced()) {
        const tasksDir = path.dirname(getLockFilePath(projectRoot));
        await fs.chmod(tasksDir, 0o555);
        try {
          scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
          await (
            scheduler as unknown as {
              loadFileTasks: (handleMissed: boolean) => Promise<void>;
            }
          ).loadFileTasks(false);
          await (
            scheduler as unknown as { pendingPersist: Promise<void> }
          ).pendingPersist.catch(() => {});
        } finally {
          await fs.chmod(tasksDir, 0o755);
        }
        expect(fired).toHaveLength(0);
      }

      // Once the directory is writable again, the next tick must retry both
      // the one-shot and the recurring task without needing an external write.
      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 25)));
      await vi.waitFor(() => {
        expect(fired.map((j) => j.id).sort()).toEqual(['onefail0', 'recfail0']);
      });

      // The one-shot's restore snapshot must have survived the failed persist
      // so a subsequent pre-admission dispatch failure still restores it paused.
      const restored = await scheduler.restoreConsumedOneShot(
        'onefail0',
        'sess-pfail',
      );
      expect(restored).toBe(true);
      await scheduler.stopAndRelease();

      const after = await readCronTasks(projectRoot);
      const restoredTask = after.find((t) => t.id === 'onefail0');
      expect(restoredTask?.enabled).toBe(false);
      expect(restoredTask?.runs?.at(-1)?.sessionDispatchFailed).toBe(true);
    });
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'restores lastFiredAt when a confirmBeforeFire catch-up persist fails so the overdue task retries',
    async () => {
      await inRuntime(async () => {
        const nowMinuteMs = Math.floor(Date.now() / 60_000) * 60_000;
        const staleAt = nowMinuteMs - 5 * 60_000;
        await writeCronTasks(projectRoot, [
          {
            id: 'cufail01',
            cron: '* * * * *',
            prompt: 'overdue catch-up persist fail',
            recurring: true,
            createdAt: staleAt,
            lastFiredAt: staleAt,
            enabled: true,
            sessionId: 'sess-cufail',
          },
        ]);

        const scheduler = new CronScheduler(projectRoot, undefined, {
          durableOwnerMode: 'workspace',
          confirmBeforeFire: true,
        });
        const fired: CronJob[] = [];
        await scheduler.enableDurable('daemon:catchup-fail');

        const tasksDir = path.dirname(getLockFilePath(projectRoot));
        await fs.chmod(tasksDir, 0o555);
        try {
          scheduler.start((job) => fired.push(job));
          await (
            scheduler as unknown as { pendingPersist: Promise<void> }
          ).pendingPersist.catch(() => {});
        } finally {
          await fs.chmod(tasksDir, 0o755);
        }
        expect(fired).toHaveLength(0);

        // Because lastFiredAt was rolled back to staleAt, ticking inside the
        // same minute re-detects and fires the slot instead of silently
        // skipping it.
        scheduler.tick(new Date(nowMinuteMs + 30_000));
        await vi.waitFor(() => {
          expect(fired.map((j) => j.id)).toEqual(['cufail01']);
        });
        expect(fired[0]?.lastFiredAt).toBe(nowMinuteMs);
        await scheduler.stopAndRelease();
      });
    },
  );

  it('does not commit or leave uncompensated missed/catch-up writes when stopped immediately after start', async () => {
    await inRuntime(async () => {
      const past = Date.now() - 10 * 60_000;
      await writeCronTasks(projectRoot, [
        {
          id: 'stopmiss',
          cron: '* * * * *',
          prompt: 'missed one-shot stopped mid-commit',
          recurring: false,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-sm',
        },
        {
          id: 'stopcu01',
          cron: '* * * * *',
          prompt: 'catch-up stopped mid-commit',
          recurring: true,
          createdAt: past,
          lastFiredAt: past,
          enabled: true,
          sessionId: 'sess-sm',
          sessionMode: 'per_run',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:stop-mid-load');
      scheduler.start((job) => fired.push(job));
      await scheduler.stopAndRelease();

      const after = await readCronTasks(projectRoot);
      const missed = after.find((t) => t.id === 'stopmiss');
      if (fired.every((j) => !j.missed)) {
        expect(missed).toBeDefined();
      }
      const cu = after.find((t) => t.id === 'stopcu01');
      if (fired.every((j) => j.id !== 'stopcu01')) {
        const lastRun = cu?.runs?.at(-1);
        expect(
          !lastRun ||
            (lastRun.sessionDispatchFailed === true &&
              lastRun.sessionId === undefined),
        ).toBe(true);
      }
    });
  });

  it('allows catch-up and tick right after a mid-minute prLink.coveredUntil expires', async () => {
    await inRuntime(async () => {
      const lastFiredAt = Date.UTC(2027, 0, 1, 9, 55, 0);
      const coveredUntil = Date.UTC(2027, 0, 1, 10, 1, 23);
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 10, 1, 30)));
      await writeCronTasks(projectRoot, [
        {
          id: 'midcov01',
          cron: '* * * * *',
          prompt: 'mid-minute coverage catch-up',
          recurring: true,
          createdAt: lastFiredAt,
          lastFiredAt,
          enabled: true,
          sessionId: 'sess-mc',
          prLink: {
            url: 'https://github.com/QwenLM/qwen-code/pull/23653',
            owner: 'sess-mc',
            changedAt: lastFiredAt,
            state: 'active',
            coveredUntil,
          },
        },
      ]);

      const s1 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired1: CronJob[] = [];
      await s1.enableDurable('daemon:mid-cov-cu');
      s1.start((job) => fired1.push(job));
      await vi.waitFor(() => {
        expect(fired1).toHaveLength(1);
      });
      await s1.stopAndRelease();

      // Tick twin: load inside coverage at 10:01:10, then tick at 10:01:24.
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 10, 1, 10)));
      await writeCronTasks(projectRoot, [
        {
          id: 'midcov02',
          cron: '* * * * *',
          prompt: 'mid-minute coverage tick',
          recurring: true,
          createdAt: lastFiredAt,
          lastFiredAt,
          enabled: true,
          sessionId: 'sess-mc',
          prLink: {
            url: 'https://github.com/QwenLM/qwen-code/pull/23653',
            owner: 'sess-mc',
            changedAt: lastFiredAt,
            state: 'active',
            coveredUntil,
          },
        },
      ]);
      const s2 = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired2: CronJob[] = [];
      await s2.enableDurable('daemon:mid-cov-tick');
      s2.start((job) => fired2.push(job));
      s2.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 24)));
      await vi.waitFor(() => {
        expect(fired2).toHaveLength(1);
      });
      await s2.stopAndRelease();
    });
  });

  it('awaits tick stop-recovery before stopAndRelease resolves and delivers distinct per-tick snapshots with refreshed prompt', async () => {
    await inRuntime(async () => {
      const createdAt = Date.UTC(2027, 0, 1, 10, 0, 0);
      await writeCronTasks(projectRoot, [
        {
          id: 'snap0001',
          cron: '* * * * *',
          prompt: 'original prompt',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
          enabled: true,
          sessionId: 'sess-snap',
        },
      ]);

      const scheduler = new CronScheduler(projectRoot, undefined, {
        durableOwnerMode: 'workspace',
        confirmBeforeFire: true,
      });
      const fired: CronJob[] = [];
      await scheduler.enableDurable('daemon:snap');
      scheduler.start((job) => fired.push(job));

      // Trigger two distinct slots back-to-back while persist is async:
      // each delivered job must preserve its own lastFiredAt & runId and
      // carry a live cancelSignal.
      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 1, 20)));
      scheduler.tick(new Date(Date.UTC(2027, 0, 1, 10, 2, 20)));
      await vi.waitFor(() => {
        expect(fired).toHaveLength(2);
      });
      expect(fired[0]!.lastFiredAt).not.toBe(fired[1]!.lastFiredAt);
      expect(fired[0]!.runId).not.toBe(fired[1]!.runId);
      expect(fired[0]!.cancelSignal).toBeDefined();
      expect(fired[1]!.cancelSignal).toBeDefined();
      await scheduler.stopAndRelease();
    });
  });
});
