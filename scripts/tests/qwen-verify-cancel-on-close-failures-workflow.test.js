/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { withSweepHarness } from './qwen-verify-cancel-on-close-fixtures.js';

describe('qwen-verify-cancel-on-close failures', () => {
  const expectedAttemptedFinalize = [
    '1001',
    '1002',
    '1014',
    '1006',
    '1007',
    '1010',
    '1018',
    '1019',
    '1020',
    '46409969008',
    '2001',
  ];

  it('grades stuck and unreadable runs and hands their IDs to the guarded finalizer', () => {
    withSweepHarness((invoke) => {
      // Neither cancel lands: warn, count as failed, never claim success.
      const never = invoke({ STUB_RUN_STATUS_MODE: 'never' }, 1);
      expect(never.summary).not.toContain('cancelled 10 active verify run(s)');
      expect(never.summary).toContain('did not terminate after force-cancel');
      expect(never.stdout).toContain(
        '::warning::Run 1001 has not completed after the bounded cancel/force-cancel poll',
      );
      // Pin the single-POST force-cancel guard (`if [ "$probe" = 1 ]`) AND the
      // full 12 x 5 s poll deadline so neither can silently collapse or spam.
      expect(never.forceAttempts.filter((id) => id === '1001')).toHaveLength(1);
      expect(never.forceAttempts).toHaveLength(10);
      expect(never.statusReads.filter((id) => id === '1001')).toHaveLength(12);
      expect(never.sleepArgs.filter((a) => a === '5')).toHaveLength(120);
      // Ten non-terminated candidates plus both failed inspections. Those
      // two are operation failures, not ordinary "already done" skips.
      expect(never.summary).toContain('failed 12');
      expect(never.finalizeIds).toEqual(expectedAttemptedFinalize);

      // R2-4: no readable status at all is reported as UNCONFIRMED, not as
      // a definite "did not terminate" verdict.
      const unreadableAll = invoke({ STUB_RUN_STATUS_MODE: 'unreadable' }, 1);
      expect(unreadableAll.stdout).toContain(
        '::warning::Could not confirm whether run 1001 terminated',
      );
      expect(unreadableAll.summary).toContain('termination unconfirmed');
      expect(unreadableAll.summary).toContain('failed 12');
      expect(unreadableAll.summary).not.toContain(
        'did not terminate after force-cancel',
      );
      // R1-1: unconfirmed arms still hand off the run ids so finalize's own
      // `run_now == completed` re-read can close out any late-landing cancel
      // while leaving genuinely live runs untouched.
      expect(unreadableAll.finalizeIds).toEqual(expectedAttemptedFinalize);

      // R3-3: readable early then unreadable to the deadline is UNCONFIRMED,
      // not a definite "did not terminate" verdict — and must say "was readable
      // earlier in the poll", not "status unreadable throughout the poll".
      const lateUnreadable = invoke(
        {
          STUB_RUN_STATUS_MODE: 'readable_then_fail',
        },
        1,
      );
      expect(lateUnreadable.summary).toContain('termination unconfirmed');
      expect(lateUnreadable.summary).toContain('failed 12');
      expect(lateUnreadable.summary).not.toContain(
        'did not terminate after force-cancel',
      );
      expect(lateUnreadable.stdout).toContain(
        'was readable earlier in the poll',
      );
      expect(lateUnreadable.summary).not.toContain(
        'Run 1001: status unreadable throughout the poll',
      );
      expect(lateUnreadable.finalizeIds).toEqual(expectedAttemptedFinalize);
    });
  });

  it('distinguishes force-cancel refusals, throttles, and mixed failures', () => {
    withSweepHarness((invoke) => {
      // R4-2: a throttle on every force attempt has an explicit result.
      // One live run throttled (2001), the rest on primary 403. Only 2001 may be
      // classified as throttled — collapsing that outcome to generic 'refused' must fail here.
      const throttledAll = invoke(
        {
          STUB_RUN_STATUS_MODE: 'never',
          STUB_FORCE_LIMIT_ALWAYS: '1',
        },
        1,
      );
      expect(throttledAll.stdout).toContain(
        'force-cancel was THROTTLED for run 2001',
      );
      expect(throttledAll.summary).toContain(
        'Run 2001: force-cancel throttled on every attempt (secondary rate limit).',
      );
      expect(throttledAll.summary).toContain('failed 12');
      expect(throttledAll.finalizeIds).toEqual(expectedAttemptedFinalize);
      expect(
        throttledAll.forceAttempts.filter((id) => id === '2001'),
      ).toHaveLength(3);
      expect(
        throttledAll.forceAttempts.filter((id) => id === '1001'),
      ).toHaveLength(1);
      expect(throttledAll.sleepArgs.filter((arg) => arg === '20')).toHaveLength(
        2,
      );
      const throttleThenRefused = invoke(
        {
          STUB_RUN_STATUS_MODE: 'never',
          STUB_FORCE_THEN_403: '1',
        },
        1,
      );
      expect(
        throttleThenRefused.forceAttempts.filter((id) => id === '2001'),
      ).toHaveLength(2);
      expect(throttleThenRefused.summary).toContain(
        'force-cancel refused for run 2001',
      );
      expect(throttleThenRefused.summary).toContain('failed 12');
      expect(throttleThenRefused.summary).not.toContain(
        'Run 2001: force-cancel throttled on every attempt',
      );
      const throttleThen500 = invoke(
        {
          STUB_RUN_STATUS_MODE: 'never',
          STUB_FORCE_THEN_500: '1',
        },
        1,
      );
      expect(
        throttleThen500.forceAttempts.filter((id) => id === '2001'),
      ).toHaveLength(3);
      expect(
        throttleThen500.sleepArgs.filter((arg) => arg === '20'),
      ).toHaveLength(1);
      expect(throttleThen500.sleepArgs).toContain('2');
      expect(throttleThen500.summary).toContain(
        'force-cancel failed after retries for run 2001',
      );
      expect(throttleThen500.summary).toContain('failed 12');
      expect(throttleThen500.summary).not.toContain(
        'Failed to cancel run 2001',
      );
      expect(throttleThen500.stdout).not.toContain('Failed to cancel run 2001');
      expect(throttleThen500.summary).not.toContain(
        'Run 2001: force-cancel throttled on every attempt',
      );
      const fiveHundredThenThrottle = invoke(
        {
          STUB_RUN_STATUS_MODE: 'never',
          STUB_FORCE_500_THEN_THROTTLE: '1',
        },
        1,
      );
      expect(
        fiveHundredThenThrottle.forceAttempts.filter((id) => id === '2001'),
      ).toHaveLength(3);
      expect(fiveHundredThenThrottle.summary).toContain(
        'Run 2001: force-cancel was still throttled on the final attempt.',
      );
      expect(fiveHundredThenThrottle.summary).not.toContain(
        'Run 2001: force-cancel throttled on every attempt',
      );
      expect(fiveHundredThenThrottle.summary).toContain('failed 12');

      // R1-1: a REFUSED force-cancel is reported as refused, with its
      // stderr, and must not claim the POST was accepted.
      const refused = invoke(
        {
          STUB_RUN_STATUS_MODE: 'needs_force',
          STUB_FORCE_REFUSE: '1',
        },
        1,
      );
      expect(refused.stdout).toContain(
        '::warning::force-cancel was REFUSED for run 1001',
      );
      expect(refused.stdout).not.toContain('accepted cancel and force-cancel');
      expect(refused.summary).toContain('force-cancel refused for run 1001');
      expect(refused.summary).toContain('failed 12');

      // The finalizer re-reads attempted runs before closing their receipts.
      expect(refused.finalizeIds).toEqual(expectedAttemptedFinalize);
    });
  });
});
