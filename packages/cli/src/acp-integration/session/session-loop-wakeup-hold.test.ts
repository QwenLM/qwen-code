/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';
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

    mockConfig.isCronEnabled = vi.fn().mockReturnValue(false);
    expect(session.collectActiveWorkHolds()).not.toContainEqual(loopHold);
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
});
