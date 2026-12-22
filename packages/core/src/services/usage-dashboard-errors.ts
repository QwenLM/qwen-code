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

export function buildUsageDashboardErrors(params: {
  windowRecords: readonly UsageSummaryRecord[];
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
    errorRecords,
    table,
    windowModels,
    dailyDates,
    rangeStartKey,
    rangeEndKey,
    baseRequests,
  } = params;

  const ledgerByDayModel = new Map<string, number>();
  const recordByDayModel = new Map<string, number>();
  const reasonCounts = new Map<ModelFailureReason, number>();
  const modelReasons = new Map<string, Map<ModelFailureReason, number>>();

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

  if (errorRecords) {
    for (const entry of errorRecords) {
      if (entry.localDate < rangeStartKey || entry.localDate > rangeEndKey) {
        continue;
      }
      const key = `${entry.localDate}\0${entry.model}`;
      incrementMapCount(ledgerByDayModel, key, 1);
      addModelReason(entry.model, entry.failureReason, 1);
    }
  }

  for (const record of windowRecords) {
    if (!record.models) continue;
    const day = localDateKey(record.timestamp);
    for (const [model, metrics] of Object.entries(record.models)) {
      const count = metrics.errors ?? 0;
      if (count <= 0) continue;
      const key = `${day}\0${model}`;
      incrementMapCount(recordByDayModel, key, count);
    }
  }

  const allDayModelKeys = new Set<string>([
    ...ledgerByDayModel.keys(),
    ...recordByDayModel.keys(),
  ]);
  const failedByDay = new Map<string, number>();
  const failedByModel = new Map<string, number>();
  const uncountedByDay = new Map<string, number>();
  const uncountedByModel = new Map<string, number>();
  let totalFailed = 0;
  let totalUncounted = 0;

  for (const key of allDayModelKeys) {
    const sep = key.indexOf('\0');
    const day = key.slice(0, sep);
    const model = key.slice(sep + 1);
    const ledgerCount = ledgerByDayModel.get(key) ?? 0;
    const recordCount = recordByDayModel.get(key) ?? 0;
    const effectiveFailed = Math.max(ledgerCount, recordCount);

    // Reconcile historical session records that predate the API error ledger
    // without double-counting errors already captured in the ledger:
    // - Record-only errors surface as `unknown` in the reason breakdown.
    // - Ledger-only errors are already counted as failures; add their surplus
    //   to the request denominator so failures never exceed requests.
    if (recordCount > ledgerCount) {
      addModelReason(
        model,
        MODEL_FAILURE_REASON_UNKNOWN,
        recordCount - ledgerCount,
      );
    } else if (ledgerCount > recordCount) {
      const extra = ledgerCount - recordCount;
      incrementMapCount(uncountedByDay, day, extra);
      incrementMapCount(uncountedByModel, model, extra);
      totalUncounted += extra;
    }

    incrementMapCount(failedByDay, day, effectiveFailed);
    incrementMapCount(failedByModel, model, effectiveFailed);
    totalFailed += effectiveFailed;
  }

  const totalRequests = Math.max(totalFailed, baseRequests + totalUncounted);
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
    const dayRequests = Math.max(
      failed,
      dayBaseRequests + (uncountedByDay.get(date) ?? 0),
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
      const modelRequests = Math.max(
        failed,
        (windowModels.get(model)?.requests ?? 0) +
          (uncountedByModel.get(model) ?? 0),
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
