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
import { writeCronTasks, type DurableCronTask } from './cronTasksFile.js';

const DAY = 24 * 60 * 60 * 1000;
const at = (h: number, m: number, sec = 0) => new Date(2025, 0, 15, h, m, sec);

const internals = (scheduler: CronScheduler) =>
  scheduler as unknown as {
    pendingPersist: Promise<void>;
    pendingRelease: Promise<void>;
    loadFileTasks: (handleMissed: boolean) => Promise<void>;
  };

describe('CronScheduler queued fire cancellation signals', () => {
  describe('session jobs', () => {
    let scheduler: CronScheduler;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(at(10, 0, 0));
      scheduler = new CronScheduler(null);
    });

    afterEach(() => {
      scheduler.destroy();
      vi.useRealTimers();
    });

    it('counts a job as work of the chain that created it until it can no longer fire', () => {
      const add = (cron: string, recurring: boolean, chain: string) => {
        const job = scheduler.create(cron, 'check the batch', recurring);
        job.jitterMs = 0;
        job.createdByWorkChainId = chain;
        return job;
      };
      add('*/2 * * * *', true, 'expiring').expiresAt = at(10, 4).getTime();
      add('2 10 * * *', false, 'one-shot');
      const deleted = add('*/2 * * * *', true, 'deleted');
      add('*/2 * * * *', true, 'disabled');
      const pending = () =>
        ['expiring', 'one-shot', 'deleted', 'disabled', 'other'].filter(
          (chain) => scheduler.hasWorkFromChain(chain),
        );
      const fired: CronJob[] = [];
      scheduler.start((job) => fired.push(job));

      expect(pending()).toEqual([
        'expiring',
        'one-shot',
        'deleted',
        'disabled',
      ]);
      scheduler.tick(at(10, 2, 1));
      expect(fired.map((job) => job.createdByWorkChainId).sort()).toEqual([
        'deleted',
        'disabled',
        'expiring',
        'one-shot',
      ]);
      expect(pending()).toEqual(['expiring', 'deleted', 'disabled']);

      scheduler.cancelSessionCron(deleted.id);
      scheduler.tick(at(10, 4, 1));
      expect(pending()).toEqual(['disabled']);

      scheduler.disable();
      expect(pending()).toEqual([]);
    });

    it.each([
      { method: 'delete', recurring: false },
      { method: 'delete', recurring: true },
      { method: 'cancelSessionCron', recurring: false },
      { method: 'cancelSessionCron', recurring: true },
    ] as const)(
      '$method notifies after removing an unfired session cron (recurring=$recurring)',
      async ({ method, recurring }) => {
        const job = scheduler.create('* * * * *', 'check the batch', recurring);
        job.createdByWorkChainId = 'chain-1';
        const onCancelled = vi.fn(() => {
          expect(scheduler.hasWorkFromChain('chain-1')).toBe(false);
        });
        const onFire = vi.fn();
        scheduler.setJobCancelledListener(onCancelled);
        scheduler.start(onFire);
        expect(scheduler.hasWorkFromChain('chain-1')).toBe(true);

        expect(await scheduler[method](job.id)).toBe(true);
        expect(onCancelled).toHaveBeenCalledOnce();
        expect(onFire).not.toHaveBeenCalled();

        expect(await scheduler[method](job.id)).toBe(false);
        expect(onCancelled).toHaveBeenCalledOnce();
      },
    );

    it('aborts cancelSignal on delete() and cancelSessionCron() for recurring jobs while preserving one-shots, expired final fires, and wakeups', async () => {
      const cancelledCalls = vi.fn();
      scheduler.setJobCancelledListener(cancelledCalls);

      const recurring = scheduler.create('*/2 * * * *', 'shared prompt', true);
      recurring.jitterMs = 0;
      const recurring2 = scheduler.create(
        '*/2 * * * *',
        'second recurring',
        true,
      );
      recurring2.jitterMs = 0;
      const oneShot = scheduler.create('2 10 * * *', 'shared prompt', false);
      oneShot.jitterMs = 0;
      const expiring = scheduler.create('*/2 * * * *', 'shared prompt', true);
      expiring.jitterMs = 0;
      expiring.expiresAt = at(10, 4, 0).getTime();
      const wakeup = scheduler.scheduleWakeup(120, 'wakeup prompt');

      const fired: CronJob[] = [];
      scheduler.start((job) => fired.push(job));

      // First tick at 10:02 fires recurring, recurring2, oneShot, expiring (non-final), and wakeup.
      scheduler.tick(at(10, 2, 1));
      // Second tick at 10:04 fires recurring again, recurring2 again, and expiring's final fire.
      scheduler.tick(at(10, 4, 1));

      const recurringFires = fired.filter((j) => j.id === recurring.id);
      const recurring2Fires = fired.filter((j) => j.id === recurring2.id);
      const oneShotFires = fired.filter((j) => j.id === oneShot.id);
      const expiringFires = fired.filter((j) => j.id === expiring.id);
      const wakeupFires = fired.filter((j) => j.id === wakeup.id);

      expect(recurringFires).toHaveLength(2);
      expect(recurring2Fires).toHaveLength(2);
      expect(oneShotFires).toHaveLength(1);
      expect(expiringFires).toHaveLength(2);
      expect(wakeupFires).toHaveLength(1);

      expect(recurringFires[0]!.cancelSignal).toBeDefined();
      expect(recurringFires[0]!.cancelSignal?.aborted).toBe(false);
      expect(recurringFires[1]!.cancelSignal).toBe(
        recurringFires[0]!.cancelSignal,
      );
      expect(oneShotFires[0]!.cancelSignal).toBeUndefined();
      expect(wakeupFires[0]!.cancelSignal).toBeUndefined();
      expect(expiringFires[0]!.cancelSignal?.aborted).toBe(false);
      expect(expiringFires[1]!.cancelSignal).toBeUndefined();

      expect(await scheduler.delete(recurring.id)).toBe(true);
      expect(cancelledCalls).toHaveBeenCalledTimes(1);
      expect(recurringFires.every((j) => j.cancelSignal?.aborted)).toBe(true);
      expect(recurring2Fires.every((j) => !j.cancelSignal?.aborted)).toBe(true);

      expect(scheduler.cancelSessionCron(recurring2.id)).toBe(true);
      expect(cancelledCalls).toHaveBeenCalledTimes(2);
      expect(recurring2Fires.every((j) => j.cancelSignal?.aborted)).toBe(true);

      expect(oneShotFires[0]!.cancelSignal?.aborted).toBeFalsy();
      expect(expiringFires.every((j) => !j.cancelSignal?.aborted)).toBe(true);
      expect(wakeupFires[0]!.cancelSignal?.aborted).toBeFalsy();
    });

    it('attaches cancelSignal to settled gated recurring fires and omits it for gated one-shots', async () => {
      vi.useRealTimers();
      const gatedScheduler = new CronScheduler(null, DAY, {
        runGate: async () => ({
          kind: 'output',
          stdout: 'changed',
          durationMs: 1,
          truncated: false,
        }),
      });
      try {
        const recurring = gatedScheduler.create(
          '* * * * *',
          'gated recurring',
          true,
          'echo changed',
        );
        const oneShot = gatedScheduler.create(
          '* * * * *',
          'gated one-shot',
          false,
          'echo changed',
        );
        recurring.jitterMs = 0;
        oneShot.jitterMs = 0;

        const fired: CronJob[] = [];
        gatedScheduler.start((job) => fired.push(job));

        gatedScheduler.tick(new Date(Date.now() + 61_000));
        await vi.waitFor(() => expect(fired).toHaveLength(2));

        const recurringFire = fired.find((j) => j.id === recurring.id)!;
        const oneShotFire = fired.find((j) => j.id === oneShot.id)!;
        expect(recurringFire.cancelSignal?.aborted).toBe(false);
        expect(oneShotFire.cancelSignal).toBeUndefined();

        await gatedScheduler.delete(recurring.id);
        expect(recurringFire.cancelSignal?.aborted).toBe(true);
        expect(oneShotFire.cancelSignal?.aborted).toBeFalsy();
      } finally {
        gatedScheduler.destroy();
      }
    });
  });

  describe('durable jobs', () => {
    let tmpDir: string;
    let scheduler: CronScheduler;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-cancel-durable-'));
      Storage.setRuntimeBaseDir(tmpDir);
      scheduler = new CronScheduler(tmpDir);
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      scheduler.destroy();
      await internals(scheduler).pendingPersist;
      await internals(scheduler).pendingRelease;
      Storage.setRuntimeBaseDir(null);
      await fs.rm(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
    });

    async function load(tasks: DurableCronTask[], sessionId = 'session-1') {
      await writeCronTasks(tmpDir, tasks);
      await scheduler.enableDurable(sessionId);
    }

    it('aborts on durable disable reload and creates a fresh signal after re-enable', async () => {
      const now = Math.floor(Date.now() / 60_000) * 60_000;
      await load([
        {
          id: 'dur-toggle',
          cron: '* * * * *',
          prompt: 'durable check',
          recurring: true,
          createdAt: now,
          lastFiredAt: now,
        },
      ]);
      const loaded = scheduler.list()[0]!;
      loaded.jitterMs = 0;

      const fired: CronJob[] = [];
      const onCancelled = vi.fn();
      scheduler.setJobCancelledListener(onCancelled);
      scheduler.start((job) => fired.push(job));

      scheduler.tick(new Date(now + 61_000));
      expect(fired).toHaveLength(1);
      expect(fired[0]!.cancelSignal?.aborted).toBe(false);

      await writeCronTasks(tmpDir, [
        {
          id: 'dur-toggle',
          cron: '* * * * *',
          prompt: 'durable check',
          recurring: true,
          createdAt: now,
          lastFiredAt: now + 60_000,
          enabled: false,
        },
      ]);
      await internals(scheduler).loadFileTasks(false);
      expect(fired[0]!.cancelSignal?.aborted).toBe(true);
      expect(onCancelled).toHaveBeenCalledTimes(1);

      await writeCronTasks(tmpDir, [
        {
          id: 'dur-toggle',
          cron: '* * * * *',
          prompt: 'durable check',
          recurring: true,
          createdAt: now,
          lastFiredAt: now + 60_000,
          enabled: true,
        },
      ]);
      await internals(scheduler).loadFileTasks(false);
      const reloaded = scheduler.list()[0]!;
      reloaded.jitterMs = 0;
      scheduler.tick(new Date(now + 121_000));
      expect(fired).toHaveLength(2);
      expect(fired[1]!.cancelSignal?.aborted).toBe(false);
      expect(fired[0]!.cancelSignal?.aborted).toBe(true);
    });
  });
});
