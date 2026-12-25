/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UsageSummaryRecord } from './usageHistoryService.js';

function requestIdsStrictlyContain(
  superset: UsageSummaryRecord,
  subset: UsageSummaryRecord,
): boolean {
  const supersetIds = superset.requestExecutionIds;
  const subsetIds = subset.requestExecutionIds;
  if (
    !Array.isArray(supersetIds) ||
    !Array.isArray(subsetIds) ||
    subsetIds.length === 0 ||
    !supersetIds.every((id) => typeof id === 'string' && id.length > 0) ||
    !subsetIds.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return false;
  }
  const supersetSet = new Set(supersetIds);
  const subsetSet = new Set(subsetIds);
  return (
    supersetSet.size > subsetSet.size &&
    [...subsetSet].every((id) => supersetSet.has(id))
  );
}

// Model execution identity does not prove best-effort tool/file telemetry survived.
export function toolsAndFilesCoverRun(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
): boolean {
  if (
    !rebuilt.tools?.byName ||
    !run.tools?.byName ||
    !rebuilt.files ||
    !run.files
  ) {
    return false;
  }
  return (
    rebuilt.tools.totalCalls >= run.tools.totalCalls &&
    rebuilt.tools.totalSuccess >= run.tools.totalSuccess &&
    rebuilt.tools.totalFail >= run.tools.totalFail &&
    Object.entries(run.tools.byName).every(([name, counters]) => {
      const full = rebuilt.tools.byName[name];
      return (
        full &&
        full.count >= counters.count &&
        full.success >= counters.success &&
        full.fail >= counters.fail
      );
    }) &&
    rebuilt.files.linesAdded >= run.files.linesAdded &&
    rebuilt.files.linesRemoved >= run.files.linesRemoved
  );
}

export function usageCountersCover(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
): boolean {
  const fields = [
    'requests',
    'errors',
    'inputTokens',
    'outputTokens',
    'cachedTokens',
    'thoughtsTokens',
    'totalTokens',
  ] as const;
  if (!run.models || !rebuilt.models) return false;
  return (
    Object.entries(run.models).every(([model, counters]) => {
      const full = rebuilt.models[model];
      return (
        full &&
        fields.every((field) => (full[field] ?? 0) >= (counters[field] ?? 0))
      );
    }) && toolsAndFilesCoverRun(rebuilt, run)
  );
}

export function shadowPruneCovers(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
): boolean {
  if (!run.models || !rebuilt.models) return false;
  let exceeds = false;
  for (const [model, counters] of Object.entries(run.models)) {
    const covered = rebuilt.models[model]?.totalTokens ?? 0;
    const needed = counters.totalTokens ?? 0;
    if (covered < needed) return false;
    if (covered > needed) exceeds = true;
  }
  return exceeds || toolsAndFilesCoverRun(rebuilt, run);
}

export function rebuildCoversRun(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
  allowLaterStart = false,
): boolean {
  // Exit/persist is a separate clock from the last transcript event.
  if (!allowLaterStart && rebuilt.startTime > run.startTime) return false;
  if (run.requestExecutionIds && rebuilt.requestExecutionIds) {
    const rebuiltIds = new Set(rebuilt.requestExecutionIds);
    if (!run.requestExecutionIds.every((id) => rebuiltIds.has(id))) {
      return false;
    }
  }
  if (!!run.requestExecutionIds !== !!rebuilt.requestExecutionIds) return false;
  return usageCountersCover(rebuilt, run);
}

function lacksRequestIds(record: UsageSummaryRecord): boolean {
  const ids = record.requestExecutionIds;
  return ids === undefined || (Array.isArray(ids) && ids.length === 0);
}

export function preferEqualTimestampRecord(
  candidate: UsageSummaryRecord,
  current: UsageSummaryRecord,
): boolean {
  if (
    Number.isFinite(candidate.startTime) &&
    Number.isFinite(current.startTime)
  ) {
    if (
      candidate.startTime <= current.startTime &&
      (requestIdsStrictlyContain(candidate, current) ||
        (lacksRequestIds(candidate) && usageCountersCover(candidate, current)))
    ) {
      return true;
    }
    if (
      current.startTime <= candidate.startTime &&
      (requestIdsStrictlyContain(current, candidate) ||
        (lacksRequestIds(current) && usageCountersCover(current, candidate)))
    ) {
      return false;
    }
  }
  return (
    current.salvageUnverified === true && candidate.salvageUnverified !== true
  );
}
