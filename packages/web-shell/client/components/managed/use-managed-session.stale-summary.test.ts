// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A `/sessions/get` that loses the ordering race must not erase counters the
 * list already applied.
 */

import { expect, it } from 'vitest';
import { carrySummaryMetricsOnStaleRead } from './use-managed-session';

const retryStatus = {
  attempt: 2,
  maxRetries: 5,
  delayMs: 1_000,
  retryAt: 0,
};

it('keeps the applied retry state and counters when a stale read omits them', () => {
  const carried = carrySummaryMetricsOnStaleRead(
    { lastTurnStartedAt: 100 },
    {
      retryStatus,
      queuedMessageCount: 3,
      hasRunningBackgroundTasks: true,
      childSessionCount: 2,
      lastTurnStartedAt: 150,
    },
  );
  expect(carried.retryStatus).toEqual(retryStatus);
  expect(carried.queuedMessageCount).toBe(3);
  expect(carried.hasRunningBackgroundTasks).toBe(true);
  expect(carried.childSessionCount).toBe(2);
  expect(carried.lastTurnStartedAt).toBe(150);
});

it('never moves the turn start time backwards', () => {
  const carried = carrySummaryMetricsOnStaleRead(
    { lastTurnStartedAt: 200 },
    { lastTurnStartedAt: 150 },
  );
  expect(carried.lastTurnStartedAt).toBe(200);
});
