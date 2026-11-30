/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import type { ToolCallEvent } from './types.js';

export type ToolTimeRange = readonly [startMs: number, endMs: number];

export const PROMPT_HOOK_ID = 'prompt_hook';

interface ToolHookApiTiming {
  sessionId: string;
  ranges: ToolTimeRange[] | undefined;
}

const toolHookApiTiming = new AsyncLocalStorage<ToolHookApiTiming>();

export async function runWithToolHookApiTiming<T>(
  sessionId: string,
  ranges: ToolTimeRange[],
  run: () => Promise<T>,
): Promise<T> {
  const timing: ToolHookApiTiming = { sessionId, ranges };
  try {
    return await toolHookApiTiming.run(timing, run);
  } finally {
    // Detached async resources can keep the timing scope alive after the call.
    timing.ranges = undefined;
  }
}

export function recordToolHookApiTiming(
  sessionId: string,
  event: { prompt_id: string; duration_ms: number },
): void {
  if (event.prompt_id !== PROMPT_HOOK_ID || event.duration_ms <= 0) return;
  const timing = toolHookApiTiming.getStore();
  if (timing?.sessionId === sessionId && timing.ranges) {
    const end = Date.now();
    timing.ranges.push([end - event.duration_ms, end]);
  }
}

export function getToolHookDurationOverlap(
  name: string,
  call: ToolTimeRange,
  hookApiRanges: readonly ToolTimeRange[],
): number | undefined {
  if (hookApiRanges.length === 0) return undefined;
  switch (canonicalToolName(name)) {
    case ToolNames.AGENT:
    case ToolNames.WORKFLOW:
    case ToolNames.ADVISOR:
    case ToolNames.EXEC:
      // Wrapper timings already exclude outer hooks.
      return undefined;
    default: {
      const overlap = getToolDurationAttribution(
        call,
        call,
        hookApiRanges,
      ).duration_overlap_ms;
      return overlap || undefined;
    }
  }
}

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
