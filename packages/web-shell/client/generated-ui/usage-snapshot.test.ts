/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { inspectUsageSnapshot, type UsageSelection } from './usage-snapshot';

const serverTime = '2026-12-14T12:05:00Z';
const now = Date.parse(serverTime);
const dashboard = {
  range: 'week',
  generatedAt: serverTime,
  serverTime,
  summary: {
    totalTokens: 1,
    inputTokens: 1,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    requests: 1,
    sessions: 1,
    toolCalls: 0,
    linesAdded: 0,
    linesRemoved: 0,
    cacheReadRate: 0,
  },
} satisfies UsageSelection['dashboard'];

it.each([serverTime, undefined])(
  'uses the older timestamp with serverTime=%s',
  (clock) => {
    const inspect = (generatedAt: string, dataAsOf?: string) =>
      inspectUsageSnapshot(
        {
          range: 'week',
          dashboard: { ...dashboard, generatedAt, dataAsOf, serverTime: clock },
        },
        now,
      );
    const expired = '2026-12-14T12:00:00Z';
    expect(inspect(serverTime, expired)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(inspect(expired, serverTime)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(inspect(serverTime)).toMatchObject({
      ok: true,
      snapshot: { expiresAt: now + 300_000 },
    });
    expect(inspect(serverTime, 'invalid')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(inspect(serverTime, '2026-12-14T12:05:01Z')).toEqual({
      ok: false,
      reason: 'clock-skew',
    });
  },
);

it('anchors only the remaining source lifetime locally without sharing timestamps', () => {
  const selection = {
    range: 'week',
    dashboard: { ...dashboard, dataAsOf: '2026-12-14T12:00:01Z' },
  } satisfies UsageSelection;
  const result = inspectUsageSnapshot(selection, 0);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.snapshot.expiresAt).toBe(1000);
  expect(result.snapshot.data).toEqual({
    scope: 'daemon',
    range: 'week',
    ...dashboard.summary,
  });
  expect(inspectUsageSnapshot(selection, 1000)).toEqual({
    ok: false,
    reason: 'expired',
  });
});
