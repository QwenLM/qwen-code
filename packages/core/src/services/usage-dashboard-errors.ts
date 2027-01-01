/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MODEL_FAILURE_REASON_UNKNOWN,
  type ModelFailureReason,
} from '../telemetry/constants.js';
import type { TokenUsageDayModelTotals } from './tokenUsageService.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';
import type { ApiErrorLedgerRecord } from './usage-error-ledger.js';

/** One failure-reason bucket over the selected range. */
export interface UsageDashboardErrorReason {
  reason: ModelFailureReason;
  count: number;
  /** Fraction of failed requests in [0, 1]. */
  share: number;
}

/** One day's failure count and failure rate across the selected range. */
export interface UsageDashboardErrorDay {
  date: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1] (0 when requests is 0). */
  errorRate: number;
}

/** Per-model failure breakdown over the selected range. */
export interface UsageDashboardErrorModel {
  model: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1]. */
  errorRate: number;
  topReason: ModelFailureReason;
}

/** Aggregated model request failure metrics for the selected range. */
export interface UsageDashboardErrors {
  totalRequests: number;
  totalFailed: number;
  /** totalFailed / totalRequests in [0, 1]. */
  errorRate: number;
  byReason: UsageDashboardErrorReason[];
  daily: UsageDashboardErrorDay[];
  byModel: UsageDashboardErrorModel[];
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function incrementMapCount<K>(
  map: Map<K, number>,
  key: K,
  delta: number,
): void {
  if (delta <= 0) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

interface RecordErrorUnit {
  model: string;
  startTime: number;
  endTime: number;
  day: string;
  count: number;
  requestExecutionIds?: ReadonlySet<string>;
  matched: number;
}

function compareRecordUnits(
  a: RecordErrorUnit,
  b: RecordErrorUnit,
  tsMs: number,
): number {
  const contains = (unit: RecordErrorUnit): boolean =>
    Number.isFinite(tsMs) &&
    Number.isFinite(unit.startTime) &&
    Number.isFinite(unit.endTime) &&
    unit.startTime <= tsMs &&
    tsMs <= unit.endTime;
  const aContains = contains(a) ? 1 : 0;
  const bContains = contains(b) ? 1 : 0;
  if (aContains !== bContains) return bContains - aContains;
  const aDuration = a.endTime - a.startTime;
  const bDuration = b.endTime - b.startTime;
  if (
    Number.isFinite(aDuration) &&
    Number.isFinite(bDuration) &&
    aDuration !== bDuration
  ) {
    return aDuration - bDuration;
  }
  if (a.endTime !== b.endTime) return b.endTime - a.endTime;
  return a.day.localeCompare(b.day);
}

function pickRecordUnit(
  units: readonly RecordErrorUnit[],
  tsMs: number,
): RecordErrorUnit {
  if (units.length === 1) return units[0]!;
  return [...units].sort((a, b) => compareRecordUnits(a, b, tsMs))[0]!;
}

export function buildUsageDashboardErrors(params: {
  windowRecords: readonly UsageSummaryRecord[];
  attributionRecords?: readonly UsageSummaryRecord[];
  errorRecords?: readonly ApiErrorLedgerRecord[];
  table: ReadonlyMap<string, ReadonlyMap<string, TokenUsageDayModelTotals>>;
  windowModels: ReadonlyMap<string, TokenUsageDayModelTotals>;
  dailyDates: readonly string[];
  rangeStartKey: string;
  rangeEndKey: string;
  baseRequests: number;
}): UsageDashboardErrors {
  const {
    windowRecords,
    attributionRecords = windowRecords,
    errorRecords,
    table,
    windowModels,
    dailyDates,
    rangeStartKey,
    rangeEndKey,
    baseRequests,
  } = params;

  // Match ledger rows to individual run-summary units (execution IDs first,
  // then the run's [startTime, timestamp] window) so each ledger row offsets
  // at most one record and historical runs keep their failures on their own
  // day instead of being absorbed by a later run in the same session.
  const recordUnits: RecordErrorUnit[] = [];
  const unitsBySessionModel = new Map<string, RecordErrorUnit[]>();
  const recordErrorsByDay = new Map<string, number>();
  const recordErrorsByModel = new Map<string, number>();
  const reasonCounts = new Map<ModelFailureReason, number>();
  const modelReasons = new Map<string, Map<ModelFailureReason, number>>();
  const failedByDay = new Map<string, number>();
  const failedByModel = new Map<string, number>();

  const addModelReason = (
    model: string,
    reason: ModelFailureReason,
    count: number,
  ) => {
    if (count <= 0) return;
    incrementMapCount(reasonCounts, reason, count);
    let reasons = modelReasons.get(model);
    if (!reasons) {
      reasons = new Map();
      modelReasons.set(model, reasons);
    }
    incrementMapCount(reasons, reason, count);
  };

  const recordFailure = (day: string, model: string, count: number) => {
    if (count <= 0) return;
    incrementMapCount(failedByDay, day, count);
    incrementMapCount(failedByModel, model, count);
  };

  let totalRecordErrors = 0;
  for (const record of attributionRecords) {
    if (!record.models) continue;
    const day = localDateKey(record.timestamp);
    const inRange = day >= rangeStartKey && day <= rangeEndKey;
    const requestExecutionIds =
      Array.isArray(record.requestExecutionIds) &&
      record.requestExecutionIds.length > 0
        ? new Set(record.requestExecutionIds)
        : undefined;
    for (const [model, metrics] of Object.entries(record.models)) {
      const count = metrics.errors ?? 0;
      if (count <= 0) continue;
      if (inRange) {
        incrementMapCount(recordErrorsByDay, day, count);
        incrementMapCount(recordErrorsByModel, model, count);
        totalRecordErrors += count;
      }
      const unit: RecordErrorUnit = {
        model,
        startTime: record.startTime,
        endTime: record.timestamp,
        day,
        count,
        requestExecutionIds,
        matched: 0,
      };
      recordUnits.push(unit);
      const sessionKey = `${record.sessionId}\0${model}`;
      const units = unitsBySessionModel.get(sessionKey);
      if (units) units.push(unit);
      else unitsBySessionModel.set(sessionKey, [unit]);
    }
  }

  if (errorRecords) {
    const timeFallbackEntries: ApiErrorLedgerRecord[] = [];
    for (const entry of errorRecords) {
      const tsMs = Date.parse(entry.timestamp);
      const candidates = unitsBySessionModel.get(
        `${entry.sessionId}\0${entry.model}`,
      );
      let matchedUnit: RecordErrorUnit | undefined;
      if (candidates && candidates.length > 0 && entry.executionId) {
        const idMatches = candidates.filter((unit) =>
          unit.requestExecutionIds?.has(entry.executionId!),
        );
        if (idMatches.length > 0) {
          matchedUnit = pickRecordUnit(idMatches, tsMs);
        }
      }
      if (matchedUnit) matchedUnit.matched += 1;
      else timeFallbackEntries.push(entry);
    }
    const unitIndex = new Map<RecordErrorUnit, number>();
    recordUnits.forEach((unit, index) => unitIndex.set(unit, index));
    const timeFallbackItems: Array<{
      entry: ApiErrorLedgerRecord;
      tsMs: number;
      unitIndices: number[];
    }> = [];
    for (const entry of timeFallbackEntries) {
      const tsMs = Date.parse(entry.timestamp);
      const candidates = unitsBySessionModel.get(
        `${entry.sessionId}\0${entry.model}`,
      );
      const hasEntryId = Boolean(entry.executionId);
      const unitIndices = (candidates ?? [])
        .filter((unit) => {
          if (hasEntryId && unit.requestExecutionIds) return false;
          if (
            !Number.isFinite(tsMs) ||
            !Number.isFinite(unit.startTime) ||
            !Number.isFinite(unit.endTime)
          ) {
            return false;
          }
          return unit.startTime <= tsMs && tsMs <= unit.endTime;
        })
        .map((unit) => unitIndex.get(unit))
        .filter((index): index is number => index !== undefined)
        .sort(
          (a, b) =>
            compareRecordUnits(recordUnits[a]!, recordUnits[b]!, tsMs) || a - b,
        );
      timeFallbackItems.push({ entry, tsMs, unitIndices });
    }
    timeFallbackItems.sort((a, b) => {
      if (a.unitIndices.length !== b.unitIndices.length) {
        return a.unitIndices.length - b.unitIndices.length;
      }
      const aNaN = Number.isNaN(a.tsMs);
      const bNaN = Number.isNaN(b.tsMs);
      if (aNaN !== bNaN) return aNaN ? 1 : -1;
      if (!aNaN && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
      return (
        a.entry.id.localeCompare(b.entry.id) ||
        (a.entry.executionId ?? '').localeCompare(b.entry.executionId ?? '')
      );
    });

    // Capacitated bipartite matching via augmenting paths so time fallback can
    // relocate an earlier greedy choice when a later row only fits one run.
    // Entries with one candidate consume capacity in place because they can
    // never be relocated; entries with spare capacity assign directly, and each
    // run is visited at most once per search. Together this keeps a single run
    // with many unresolved failures linear instead of rescanning assignments.
    const candidateIndices = timeFallbackItems.map((item) => item.unitIndices);
    const capacities = recordUnits.map((unit) =>
      Math.max(0, unit.count - unit.matched),
    );
    const fixedMatched = new Array<number>(recordUnits.length).fill(0);
    const assignedEntries: number[][] = recordUnits.map(() => []);
    const visitedUnits = new Int32Array(recordUnits.length);
    let searchId = 0;
    const augment = (entryIndex: number): boolean => {
      for (const u of candidateIndices[entryIndex]!) {
        if (visitedUnits[u] === searchId) continue;
        visitedUnits[u] = searchId;
        const assigned = assignedEntries[u]!;
        if (fixedMatched[u]! + assigned.length < capacities[u]!) {
          assigned.push(entryIndex);
          return true;
        }
        for (let i = 0; i < assigned.length; i++) {
          if (augment(assigned[i]!)) {
            assigned[i] = entryIndex;
            return true;
          }
        }
      }
      return false;
    };
    for (let e = 0; e < candidateIndices.length; e++) {
      const candidates = candidateIndices[e]!;
      if (candidates.length === 0) continue;
      if (candidates.length === 1) {
        const u = candidates[0]!;
        if (fixedMatched[u]! + assignedEntries[u]!.length < capacities[u]!) {
          fixedMatched[u] += 1;
        }
        continue;
      }
      searchId += 1;
      augment(e);
    }
    for (let u = 0; u < recordUnits.length; u++) {
      recordUnits[u]!.matched += fixedMatched[u]! + assignedEntries[u]!.length;
    }
    for (const entry of errorRecords) {
      if (entry.localDate < rangeStartKey || entry.localDate > rangeEndKey) {
        continue;
      }
      recordFailure(entry.localDate, entry.model, 1);
      addModelReason(entry.model, entry.failureReason, 1);
    }
  }

  let totalFailed = 0;
  for (const failed of failedByDay.values()) totalFailed += failed;

  for (const unit of recordUnits) {
    if (unit.day < rangeStartKey || unit.day > rangeEndKey) continue;
    const surplus = Math.max(0, unit.count - unit.matched);
    if (surplus <= 0) continue;
    addModelReason(unit.model, MODEL_FAILURE_REASON_UNKNOWN, surplus);
    recordFailure(unit.day, unit.model, surplus);
    totalFailed += surplus;
  }

  // `baseRequests` already contains legacy record errors once; replace them
  // with the reconciled failure total so every denominator stays consistent
  // with the per-day and per-model failure counts.
  const totalRequests = Math.max(
    totalFailed,
    baseRequests - totalRecordErrors + totalFailed,
  );
  const errorRate = totalRequests > 0 ? totalFailed / totalRequests : 0;

  const byReason: UsageDashboardErrorReason[] = [...reasonCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => ({
      reason,
      count,
      share: totalFailed > 0 ? count / totalFailed : 0,
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  const daily: UsageDashboardErrorDay[] = dailyDates.map((date) => {
    let dayBaseRequests = 0;
    const dayModels = table.get(date);
    if (dayModels) {
      for (const totals of dayModels.values()) {
        dayBaseRequests += totals.requests;
      }
    }
    const failed = failedByDay.get(date) ?? 0;
    const legacyErrors = recordErrorsByDay.get(date) ?? 0;
    const dayRequests = Math.max(
      failed,
      dayBaseRequests - legacyErrors + failed,
    );
    return {
      date,
      failed,
      requests: dayRequests,
      errorRate: dayRequests > 0 ? failed / dayRequests : 0,
    };
  });

  const byModel: UsageDashboardErrorModel[] = [...failedByModel.entries()]
    .filter(([, failed]) => failed > 0)
    .map(([model, failed]) => {
      const legacyErrors = recordErrorsByModel.get(model) ?? 0;
      const modelRequests = Math.max(
        failed,
        (windowModels.get(model)?.requests ?? 0) - legacyErrors + failed,
      );
      const reasons = modelReasons.get(model);
      let topReason: ModelFailureReason = MODEL_FAILURE_REASON_UNKNOWN;
      let topCount = -1;
      if (reasons) {
        for (const [reason, count] of reasons.entries()) {
          if (
            count > topCount ||
            (count === topCount && reason.localeCompare(topReason) < 0)
          ) {
            topReason = reason;
            topCount = count;
          }
        }
      }
      return {
        model,
        failed,
        requests: modelRequests,
        errorRate: modelRequests > 0 ? failed / modelRequests : 0,
        topReason,
      };
    })
    .sort(
      (a, b) =>
        b.failed - a.failed ||
        b.errorRate - a.errorRate ||
        a.model.localeCompare(b.model),
    );

  return {
    totalRequests,
    totalFailed,
    errorRate,
    byReason,
    daily,
    byModel,
  };
}
