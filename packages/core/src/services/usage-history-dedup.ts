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
      requestIdsStrictlyContain(candidate, current)
    ) {
      return true;
    }
    if (
      current.startTime <= candidate.startTime &&
      requestIdsStrictlyContain(current, candidate)
    ) {
      return false;
    }
  }
  return (
    current.salvageUnverified === true && candidate.salvageUnverified !== true
  );
}
