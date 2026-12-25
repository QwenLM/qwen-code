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

function hasValidUniqueIds(ids: readonly string[] | undefined): boolean {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === 'string' && id.length > 0) &&
    new Set(ids).size === ids.length
  );
}

function hasValidExecutionIdentity(record: UsageSummaryRecord): boolean {
  if (
    !hasValidUniqueIds(record.requestExecutionIds) ||
    !hasValidUniqueIds(record.successfulRequestExecutionIds)
  ) {
    return false;
  }
  const requestIds = new Set(record.requestExecutionIds!);
  return record.successfulRequestExecutionIds!.every((id) =>
    requestIds.has(id),
  );
}

export function preferEqualTimestampRecord(
  candidate: UsageSummaryRecord,
  current: UsageSummaryRecord,
): boolean {
  if (
    Number.isFinite(candidate.startTime) &&
    Number.isFinite(current.startTime)
  ) {
    const candidateCounters = usageCountersCover(candidate, current);
    const currentCounters = usageCountersCover(current, candidate);
    if (candidateCounters && !currentCounters) return true;
    if (currentCounters && !candidateCounters) return false;
    if (
      candidate.startTime === current.startTime &&
      candidateCounters &&
      currentCounters
    ) {
      const candidateIdentity = hasValidExecutionIdentity(candidate);
      const currentIdentity = hasValidExecutionIdentity(current);
      if (candidateIdentity !== currentIdentity) return candidateIdentity;
    }
    if (
      candidate.startTime <= current.startTime &&
      (requestIdsStrictlyContain(candidate, current) ||
        lacksRequestIds(candidate)) &&
      candidateCounters
    ) {
      return true;
    }
    if (
      current.startTime <= candidate.startTime &&
      (requestIdsStrictlyContain(current, candidate) ||
        lacksRequestIds(current)) &&
      currentCounters
    ) {
      return false;
    }
  }
  return false;
}
