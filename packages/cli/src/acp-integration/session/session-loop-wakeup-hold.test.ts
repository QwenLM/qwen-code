/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import {
  CronScheduler,
  type CronJob,
} from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import { Session } from './Session.js';
import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockClient,
  mockConfig,
  mockSettings,
  session,
  setTestSession,
} from './__tests__/session-test-fixture.js';

describe('Session LoopWakeup active-work holds', () => {
  setupSessionTests();

  const loopHold = { category: 'session', id: 'loop-wakeup' };

  function createReportingSession(): { getChanges: () => number } {
    session.dispose();
    let changes = 0;
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        () => {
          changes++;
        },
      ),
    );
    return { getChanges: () => changes };
  }

  it('holds active work for pending and queued LoopWakeup entries until cleared or disabled', () => {
    createReportingSession();
    let hasPendingWakeups = true;
    let schedulerDisabled = false;
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue({
      get disabled() {
        return schedulerDisabled;
      },
      get hasPendingWakeups() {
        return hasPendingWakeups;
      },
      list: () => [],
      hasGatesInFlight: () => false,
      stop: vi.fn(),
    });

    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);
    expect(
      session.collectActiveWorkHolds({ includeScheduledTasks: true }),
    ).toContainEqual(loopHold);
    expect(session.isIdle()).toBe(false);
    expect(session.hasStandaloneRelocationBlockers()).toBe(false);

    schedulerDisabled = true;
    expect(session.collectActiveWorkHolds()).not.toContainEqual(loopHold);

    schedulerDisabled = false;
    hasPendingWakeups = false;
    expect(session.collectActiveWorkHolds()).not.toContainEqual(loopHold);
    expect(session.isIdle()).toBe(true);

    (
      session as unknown as { cronQueue: Array<{ source: string }> }
    ).cronQueue.push({ source: 'loop' });
    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);
    expect(session.hasStandaloneRelocationBlockers()).toBe(false);

    mockConfig.isCronEnabled = vi.fn().mockReturnValue(false);
    expect(session.collectActiveWorkHolds()).not.toContainEqual(loopHold);
  });

  it('defers preferences to the next prompt and keeps a passive wakeup through cancellation', async () => {
    const scheduler = new CronScheduler();
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    mockConfig.setWorkspaceModelPreferences = vi.fn();
    scheduler.scheduleWakeup(60, 'still pending');

    expect(session.isIdle()).toBe(false);
    expect(
      session.reloadWorkspaceModelPreferences({ reasoningEffort: 'high' }),
    ).toBe(false);
    expect(mockConfig.setWorkspaceModelPreferences).not.toHaveBeenCalled();

    await expect(session.cancelPendingPrompt()).rejects.toThrow(
      'Not currently generating',
    );
    expect(scheduler.hasPendingWakeups).toBe(true);

    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    await session.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'continue' }],
    });
    expect(mockConfig.setWorkspaceModelPreferences).toHaveBeenCalledWith(
      {},
      'high',
      false,
    );
    scheduler.stop();
  });

  it('carries the hold from scheduled wakeup through automatic turn completion and releases afterward', async () => {
    const { getChanges } = createReportingSession();
    const scheduler = new CronScheduler();
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    const wakeup = scheduler.scheduleWakeup(60, 'run wakeup turn');
    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);

    let resolveStream!: (value: ReturnType<typeof createEmptyStream>) => void;
    const streamReady = new Promise<ReturnType<typeof createEmptyStream>>(
      (resolve) => {
        resolveStream = resolve;
      },
    );
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      // During the automatic turn, active-turn holds keep the session alive
      // even after the one-shot wakeup has left CronScheduler.wakeups.
      expect(scheduler.hasPendingWakeups).toBe(false);
      expect(session.collectActiveWorkHolds()).toContainEqual({
        category: 'session',
        id: 'session:active-turn',
      });
      expect(session.hasStandaloneRelocationBlockers()).toBe(true);
      return streamReady;
    });

    const startSpy = vi.spyOn(scheduler, 'start');
    session.startCronScheduler();
    await vi.waitFor(() => {
      expect(startSpy).toHaveBeenCalledOnce();
    });

    const changesBeforeFire = getChanges();
    scheduler.tick(new Date(wakeup.scheduledFor));
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });

    resolveStream(createEmptyStream());
    await vi.waitFor(() => {
      expect(session.collectActiveWorkHolds()).toEqual([]);
    });
    expect(getChanges()).toBeGreaterThan(changesBeforeFire);
    expect(session.isIdle()).toBe(true);
    scheduler.stop();
  });

  it('keeps holds continuous across a self-paced wakeup turn that re-arms mid-turn', async () => {
    createReportingSession();
    const scheduler = new CronScheduler();
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    const first = scheduler.scheduleWakeup(60, 'first hop');
    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);

    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      // While thinking, the running turn itself holds the session open.
      expect(scheduler.hasPendingWakeups).toBe(false);
      expect(session.collectActiveWorkHolds()).toContainEqual({
        category: 'session',
        id: 'session:active-turn',
      });
      // Re-arm mid-turn before the turn completes.
      scheduler.scheduleWakeup(60, 'second hop');
      expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);
      return createEmptyStream();
    });

    const startSpy = vi.spyOn(scheduler, 'start');
    session.startCronScheduler();
    await vi.waitFor(() => {
      expect(startSpy).toHaveBeenCalledOnce();
    });

    scheduler.tick(new Date(first.scheduledFor));
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
    await vi.waitFor(() => {
      expect(session.collectActiveWorkHolds()).toEqual([loopHold]);
    });
    expect(session.isIdle()).toBe(false);
    scheduler.stop();
  });

  it('notifies active-work changes on deferred-queue duplicate overwrite and loop eviction', async () => {
    const { getChanges } = createReportingSession();
    const scheduler = new CronScheduler();
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    let capturedOnFire: ((job: CronJob) => void) | null = null;
    vi.spyOn(scheduler, 'start').mockImplementation((onFire) => {
      capturedOnFire = onFire;
    });
    vi.spyOn(scheduler, 'hasPendingWork', 'get').mockReturnValue(true);

    // Defer unrelated automatic turns via todoStopGuard and mark loop-1 as a
    // pre-existing baseline wakeup so it takes the unrelated deduplication and
    // overflow-eviction paths in #enqueueCronPrompt.
    const internal = session as unknown as {
      cronQueue: unknown[];
      todoStopGuard: { readonly blocksUnrelatedAutomaticTurns: boolean };
      todoStopGuardBackgroundBaseline: { wakeups: Set<string> };
    };
    vi.spyOn(
      internal.todoStopGuard,
      'blocksUnrelatedAutomaticTurns',
      'get',
    ).mockReturnValue(true);
    internal.todoStopGuardBackgroundBaseline.wakeups.add('loop-1');

    session.startCronScheduler();
    await vi.waitFor(() => {
      expect(capturedOnFire).not.toBeNull();
    });

    const fire = (id: string, cronExpr: string): void => {
      const now = Date.now();
      capturedOnFire!({
        id,
        cronExpr,
        prompt: `task-${id}`,
        recurring: cronExpr !== '@wakeup',
        createdAt: now,
        expiresAt: now + 60_000,
        jitterMs: 0,
        durable: false,
      });
    };

    fire('loop-1', '@wakeup');
    expect(internal.cronQueue).toHaveLength(1);
    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);

    // Duplicate overwrite takes the !shouldAppend path and must still notify.
    const changesBeforeDup = getChanges();
    fire('loop-1', '@wakeup');
    expect(internal.cronQueue).toHaveLength(1);
    expect(getChanges()).toBeGreaterThan(changesBeforeDup);
    expect(session.collectActiveWorkHolds()).toContainEqual(loopHold);

    // Overflowing the deferred unrelated queue (cap 20) with non-loop cron jobs
    // evicts the oldest unrelated item (loop-1) and must release the hold + notify.
    const changesBeforeEvict = getChanges();
    for (let i = 0; i < 20; i++) {
      fire(`cron-${i}`, '*/5 * * * *');
    }
    expect(session.collectActiveWorkHolds()).not.toContainEqual(loopHold);
    expect(getChanges()).toBeGreaterThan(changesBeforeEvict);
  });
});
