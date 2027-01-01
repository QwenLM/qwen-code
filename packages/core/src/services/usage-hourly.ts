/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  UsageDashboard,
  UsageDashboardSources,
} from './usage-dashboard-service.js';
import {
  getTokenUsageExecutionRecords,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  ledgerMonthDropped,
  normalizedOutputTokens,
  recordTotalTokens,
  streamLedgerMonth,
  type TokenUsageDailyByModel,
  type TokenUsageRecord,
} from './tokenUsageService.js';

export interface UsageHourly {
  date: string;
  partial: boolean;
  hours: Array<{
    hour: number;
    status: 'past' | 'current' | 'future' | 'skipped';
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    requests: number;
    sessions: number;
    models: Array<{ model: string; totalTokens: number }>;
  }>;
}

interface Bucket {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  sessions: Set<string>;
  models: Map<string, number>;
}

type Day = Map<number, Bucket>;
type Month = { days: Map<string, Day>; partial: boolean };
const counters = [
  'requests',
  'inputTokens',
  'outputTokens',
  'cachedTokens',
  'totalTokens',
] as const;

function bucketFor(day: Day, hour: number): Bucket {
  let bucket = day.get(hour);
  if (!bucket) {
    bucket = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      sessions: new Set(),
      models: new Map(),
    };
    day.set(hour, bucket);
  }
  return bucket;
}

function add(
  day: Day,
  row: TokenUsageRecord,
  now: number,
  localDateKey: (timestamp: number) => string,
): void {
  const time = Date.parse(row.timestamp);
  if (
    !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/i.test(row.timestamp) ||
    !Number.isFinite(time) ||
    time > now ||
    localDateKey(time) !== row.localDate ||
    [
      row.inputTokens,
      row.outputTokens,
      row.cachedTokens,
      row.thoughtsTokens,
      row.totalTokens,
    ].some((n) => !Number.isSafeInteger(n) || n < 0)
  )
    return;
  const bucket = bucketFor(day, new Date(time).getHours());
  const output = normalizedOutputTokens(row);
  const tokens = recordTotalTokens(row, output);
  bucket.requests++;
  bucket.inputTokens += row.inputTokens;
  bucket.outputTokens += output;
  bucket.cachedTokens += row.cachedTokens;
  bucket.totalTokens += tokens;
  bucket.sessions.add(row.sessionId);
  bucket.models.set(row.model, (bucket.models.get(row.model) ?? 0) + tokens);
}

function addErrorRequestBuckets(
  errorRecords: UsageDashboardSources['errorRecords'],
  date: string,
  nowMs: number,
  localDateKey: (timestamp: number) => string,
  day: Day,
): number {
  let placed = 0;
  for (const entry of errorRecords ?? []) {
    if (entry.localDate !== date) continue;
    const time = Date.parse(entry.timestamp);
    if (
      !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/i.test(entry.timestamp) ||
      !Number.isFinite(time) ||
      time > nowMs ||
      localDateKey(time) !== entry.localDate
    ) {
      continue;
    }
    const bucket = bucketFor(day, new Date(time).getHours());
    bucket.requests += 1;
    if (entry.sessionId) bucket.sessions.add(entry.sessionId);
    placed += 1;
  }
  return placed;
}

// Each root table belongs to one snapshot. Share in-flight reads and retain
// only sparse buckets for the two most recently visited fallback months.
const fallback = new WeakMap<
  TokenUsageDailyByModel,
  Map<string, Promise<Month>>
>();
function loadFallback(
  table: TokenUsageDailyByModel,
  month: string,
  now: number,
  localDateKey: (timestamp: number) => string,
): Promise<Month> {
  const cache = fallback.get(table) ?? new Map<string, Promise<Month>>();
  fallback.set(table, cache);
  let pending = cache.get(month);
  cache.delete(month);
  if (!pending) {
    const complete = isCompleteLedgerExecutionEvidence(table);
    const days = new Map<string, Day>();
    pending = streamLedgerMonth(table, month, (row) => {
      if (
        (complete && row.executionId) ||
        row.localDate.slice(0, 7) !== month ||
        !table.has(row.localDate)
      )
        return;
      const day = days.get(row.localDate) ?? new Map<number, Bucket>();
      days.set(row.localDate, day);
      add(day, row, now, localDateKey);
    }).then(
      (partial) => ({ days, partial }),
      () => ({ days: new Map(), partial: true }),
    );
  }
  cache.set(month, pending);
  if (cache.size > 2) cache.delete(cache.keys().next().value!);
  return pending;
}

export async function aggregateHourly(
  sources: UsageDashboardSources,
  dashboard: UsageDashboard,
  localDateKey: (timestamp: number) => string,
  fingerprint: (row: TokenUsageRecord) => string | undefined,
): Promise<UsageHourly> {
  const now = new Date(dashboard.generatedAt);
  const today = localDateKey(now.getTime());
  const date = dashboard.date ?? today;
  const month = date.slice(0, 7);
  const day: Day = new Map();
  let partial = false;
  let expectedRequests = 0;
  const seen = new Set<string>();
  for (const { ledgerDaily } of sources.runtimeScopes ?? [sources]) {
    if (ledgerMonthDropped(ledgerDaily, month)) partial = true;
    const models = ledgerDaily.get(date);
    if (!models?.size) continue;
    for (const totals of models.values()) expectedRequests += totals.requests;
    // Scoped daily totals have already subtracted copies; evidence still
    // contains the original rows. Replay only the daily loader's deductions.
    let needsFile = !isCompleteLedgerExecutionEvidence(ledgerDaily);
    if (!needsFile) {
      for (const model of models.keys()) {
        for (const row of getTokenUsageExecutionRecords(
          ledgerDaily,
          date,
          model,
        ) ?? []) {
          const key = sources.runtimeScopes && fingerprint(row);
          if (key && seen.has(key)) continue;
          if (key) seen.add(key);
          add(day, row, now.getTime(), localDateKey);
        }
        if (getTokenUsageUnidentifiedSessionIds(ledgerDaily, date, model))
          needsFile = true;
      }
    }
    if (needsFile) {
      const result = await loadFallback(
        ledgerDaily,
        month,
        now.getTime(),
        localDateKey,
      );
      if (result.partial) partial = true;
      for (const [hour, detail] of result.days.get(date) ?? []) {
        const bucket = bucketFor(day, hour);
        for (const key of counters) bucket[key] += detail[key];
        for (const id of detail.sessions) bucket.sessions.add(id);
        for (const [model, tokens] of detail.models)
          bucket.models.set(model, (bucket.models.get(model) ?? 0) + tokens);
      }
    }
  }
  const placedErrorRequests = addErrorRequestBuckets(
    sources.errorRecords,
    date,
    now.getTime(),
    localDateKey,
    day,
  );
  const sessions = new Set<string>();
  const modelTotals = new Map<string, number>();
  const hours: UsageHourly['hours'] = Array.from({ length: 24 }, (_, hour) => {
    const start = new Date(`${date}T${String(hour).padStart(2, '0')}:00:00`);
    const skipped =
      start.getHours() !== hour || localDateKey(start.getTime()) !== date;
    const bucket = bucketFor(day, hour);
    if (bucket.sessions.delete('')) partial = true;
    for (const id of bucket.sessions) sessions.add(id);
    for (const [model, tokens] of bucket.models)
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + tokens);
    return {
      ...bucket,
      hour,
      status: skipped
        ? 'skipped'
        : date === today && hour === now.getHours()
          ? 'current'
          : start > now
            ? 'future'
            : 'past',
      sessions: bucket.sessions.size,
      models: [...bucket.models]
        .map(([model, totalTokens]) => ({ model, totalTokens }))
        .sort((a, b) => b.totalTokens - a.totalTokens),
    };
  });
  const { summary } = dashboard;
  for (const key of counters) {
    if (hours.reduce((sum, h) => sum + h[key], 0) !== summary[key])
      partial = true;
  }
  if (
    expectedRequests + placedErrorRequests !== summary.requests ||
    sessions.size !== summary.sessions ||
    dashboard.models.some(
      ({ model, totalTokens }) => (modelTotals.get(model) ?? 0) !== totalTokens,
    )
  )
    partial = true;
  return { date, partial, hours };
}
