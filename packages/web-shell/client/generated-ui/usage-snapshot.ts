/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonUsageDashboard,
  DaemonUsageRange,
} from '@qwen-code/sdk/daemon';

const MAX_SNAPSHOT_AGE_MS = 5 * 60_000;
const observedAtByDashboard = new WeakMap<object, number>();

export interface UsageSelection {
  range: DaemonUsageRange;
  date?: string;
  dashboard: Pick<
    DaemonUsageDashboard,
    'range' | 'date' | 'generatedAt' | 'dataAsOf' | 'serverTime' | 'summary'
  >;
}

export interface UsageSnapshot {
  data: Readonly<{
    scope: 'daemon';
    range: 'today' | 'selected-day' | 'week' | 'month';
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    thoughtsTokens: number;
    requests: number;
    sessions: number;
    toolCalls: number;
    linesAdded: number;
    linesRemoved: number;
    cacheReadRate: number;
  }>;
  expiresAt: number;
  key: string;
}

export type UsageSnapshotInspection =
  | { ok: true; snapshot: UsageSnapshot }
  | { ok: false; reason: 'invalid' | 'expired' | 'clock-skew' };

export function observeUsageDashboard(
  dashboard: UsageSelection['dashboard'],
  now = Date.now(),
): number {
  const existing = observedAtByDashboard.get(dashboard);
  if (existing !== undefined) return existing;
  observedAtByDashboard.set(dashboard, now);
  return now;
}

export function inspectUsageSnapshot(
  { range, date, dashboard }: UsageSelection,
  now = Date.now(),
): UsageSnapshotInspection {
  if (
    !['today', 'week', 'month'].includes(range) ||
    dashboard.range !== range ||
    dashboard.date !== date ||
    (date !== undefined && !/^\d{4}-\d\d-\d\d$/.test(date)) ||
    !dashboard.summary
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const generated = Date.parse(dashboard.generatedAt);
  const dataAsOf =
    dashboard.dataAsOf === undefined
      ? generated
      : Date.parse(dashboard.dataAsOf);
  if (![generated, dataAsOf].every(Number.isFinite)) {
    return { ok: false, reason: 'invalid' };
  }
  const parsedServerTime =
    dashboard.serverTime === undefined ? NaN : Date.parse(dashboard.serverTime);
  const hasServerClock = Number.isFinite(parsedServerTime);
  const serverNow = hasServerClock ? parsedServerTime : now;
  if (generated > serverNow || dataAsOf > serverNow) {
    return { ok: false, reason: 'clock-skew' };
  }

  // Re-aggregating cached sources must not renew their lifetime.
  const ageMs = serverNow - Math.min(generated, dataAsOf);
  if (ageMs >= MAX_SNAPSHOT_AGE_MS) return { ok: false, reason: 'expired' };
  // Anchor server-relative age at first local observation across rerenders.
  const observedAt = hasServerClock
    ? observeUsageDashboard(dashboard, now)
    : now;
  const expiresAt = observedAt + (MAX_SNAPSHOT_AGE_MS - ageMs);
  if (expiresAt <= now) return { ok: false, reason: 'expired' };

  const {
    totalTokens,
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtsTokens,
    requests,
    sessions,
    toolCalls,
    linesAdded,
    linesRemoved,
    cacheReadRate,
  } = dashboard.summary;
  const totals = {
    totalTokens,
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtsTokens,
    requests,
    sessions,
    toolCalls,
    linesAdded,
    linesRemoved,
  };
  // Fixed fields and safe integers bound the payload without truncating a row.
  if (
    Object.values(totals).some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    ) ||
    !Number.isFinite(cacheReadRate) ||
    cacheReadRate < 0 ||
    cacheReadRate > 1
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const data = Object.freeze({
    scope: 'daemon' as const,
    range: date ? ('selected-day' as const) : range,
    ...totals,
    cacheReadRate,
  });
  return {
    ok: true,
    snapshot: {
      data,
      expiresAt,
      key: JSON.stringify([range, date, generated, data]),
    },
  };
}

export function usageSnapshot(
  selection: UsageSelection,
): UsageSnapshot | undefined {
  const inspected = inspectUsageSnapshot(selection);
  return inspected.ok ? inspected.snapshot : undefined;
}
