/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallEvent } from './types.js';

export type ToolTimeRange = readonly [startMs: number, endMs: number];

export function getToolDurationAttribution(
  call: ToolTimeRange,
  execution: ToolTimeRange,
  children: readonly ToolTimeRange[],
  unallocated: readonly ToolTimeRange[] = [],
): Pick<ToolCallEvent, 'duration_attributed_ms' | 'duration_overlap_ms'> {
  const start = Math.max(call[0], execution[0]);
  const end = Math.min(call[1], execution[1]);
  if (!(start <= end)) return {};

  const coveredDuration = (ranges: readonly ToolTimeRange[]) => {
    let duration = 0;
    let coveredUntil = start;
    for (const [rangeStart, rangeEnd] of ranges.toSorted(([a], [b]) => a - b)) {
      const from = Math.max(coveredUntil, rangeStart);
      const to = Math.min(end, rangeEnd);
      if (to > from) {
        duration += to - from;
        coveredUntil = to;
      }
    }
    return duration;
  };

  const overlap = coveredDuration(children);
  const excluded = unallocated.length
    ? coveredDuration([...children, ...unallocated])
    : overlap;
  return {
    duration_attributed_ms: end - start - excluded,
    duration_overlap_ms: overlap,
  };
}
