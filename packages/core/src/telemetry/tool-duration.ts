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

const PERMISSION_CLASSIFIER_PROMPT_IDS = new Set([
  'side-query:permission_classifier_stage1',
  'side-query:permission_classifier_stage2',
  'side-query:permission_classifier_main',
]);

interface ToolApiTiming {
  sessionId: string;
  owner: { prompt_id: string; call_id: string };
  ranges: ToolTimeRange[] | undefined;
  notification?: PermissionNotificationTiming;
}

const toolApiTiming = new AsyncLocalStorage<ToolApiTiming>();

export function getToolApiOwnerPromptId(sessionId: string): string | undefined {
  const timing = toolApiTiming.getStore();
  return timing?.sessionId === sessionId ? timing.owner.prompt_id : undefined;
}

export async function runWithToolApiTiming<T>(
  sessionId: string,
  ranges: ToolTimeRange[],
  owner: ToolApiTiming['owner'],
  run: () => Promise<T>,
  notification?: PermissionNotificationTiming,
): Promise<T> {
  const timing: ToolApiTiming = { sessionId, ranges, owner, notification };
  try {
    return await toolApiTiming.run(timing, run);
  } finally {
    // Detached async resources can keep the timing scope alive after the call.
    timing.ranges = undefined;
    notification?.close();
  }
}

export function recordToolApiTiming(
  sessionId: string,
  event: { prompt_id: string; duration_ms: number },
): ToolApiTiming['owner'] | undefined {
  if (!PERMISSION_CLASSIFIER_PROMPT_IDS.has(event.prompt_id)) return undefined;
  const timing = toolApiTiming.getStore();
  if (timing?.sessionId !== sessionId || !timing.ranges) return undefined;
  if (event.duration_ms > 0) {
    const end = Date.now();
    timing.ranges.push([end - event.duration_ms, end]);
  }
  return timing.owner;
}

export function recordPromptHookTiming(
  sessionId: string,
  event: { prompt_id: string; duration_ms: number },
): ToolApiOverlapAdjustment | undefined {
  if (event.prompt_id !== PROMPT_HOOK_ID || !(event.duration_ms > 0))
    return undefined;
  const timing = toolApiTiming.getStore();
  if (timing?.sessionId !== sessionId || !timing.ranges) return undefined;
  const end = Date.now();
  const range: ToolTimeRange = [end - event.duration_ms, end];
  timing.ranges.push(range);
  return timing.notification?.recordRange(range, timing.owner);
}

export interface ToolApiOverlapDelta {
  functionName: string;
  overlapMs: number;
  attributedDeltaMs: number;
}

export interface ToolApiOverlapAdjustment extends ToolApiOverlapDelta {
  promptId: string;
  callId: string;
  additional?: ToolApiOverlapDelta[];
}

export class FinalizedToolApiTiming {
  private readonly ranges: ToolTimeRange[];

  constructor(
    private readonly name: string,
    private readonly call: ToolTimeRange,
    countedRanges: readonly ToolTimeRange[],
    private overlap: number | undefined,
  ) {
    this.ranges = [...countedRanges];
  }

  recordRange(range: ToolTimeRange): ToolApiOverlapDelta | undefined {
    const { name, call, ranges, overlap } = this;
    ranges.push(range);
    const covered = getToolApiDurationOverlap(name, call, ranges);
    if (covered === undefined || covered <= (overlap ?? 0)) return undefined;
    this.overlap = covered;
    const overlapMs = covered - (overlap ?? 0);
    return {
      functionName: name,
      overlapMs,
      attributedDeltaMs:
        overlap === undefined ? call[1] - call[0] - covered : -overlapMs,
    };
  }
}

export class PermissionNotificationTiming {
  private tools?: Array<{
    timing: FinalizedToolApiTiming;
    queuedUntil?: number;
  }> = [];

  get pending(): boolean {
    return this.tools !== undefined;
  }

  close(): void {
    this.tools = undefined;
  }

  finishTool(
    name: string,
    call: ToolTimeRange,
    countedRanges: readonly ToolTimeRange[],
    overlap: number | undefined,
  ): void {
    if (this.tools) {
      const timing = new FinalizedToolApiTiming(
        name,
        call,
        countedRanges,
        overlap,
      );
      this.tools = [{ timing }];
    }
  }

  trackTool(timing: FinalizedToolApiTiming, queuedUntil?: number): void {
    if (queuedUntil === undefined) this.tools?.unshift({ timing });
    else this.tools?.push({ timing, queuedUntil });
  }

  recordRange(
    range: ToolTimeRange,
    owner: ToolApiTiming['owner'],
  ): ToolApiOverlapAdjustment | undefined {
    const [start, end] = range;
    const deltas: ToolApiOverlapDelta[] = [];
    for (const { timing, queuedUntil } of this.tools ?? []) {
      const clippedEnd = Math.min(end, queuedUntil ?? end);
      if (clippedEnd <= start) continue;
      const delta = timing.recordRange([start, clippedEnd]);
      if (delta) deltas.push(delta);
    }
    const [first, ...additional] = deltas;
    if (!first) return undefined;
    // Carry corrections on the API event so replay never subtracts work
    // for a notification that did not produce a recorded API result.
    return {
      ...first,
      promptId: owner.prompt_id,
      callId: owner.call_id,
      ...(additional.length ? { additional } : {}),
    };
  }
}

export function getToolApiDurationOverlap(
  name: string,
  call: ToolTimeRange,
  apiRanges: readonly ToolTimeRange[],
): number | undefined {
  if (apiRanges.length === 0) return undefined;
  switch (canonicalToolName(name)) {
    case ToolNames.AGENT:
    case ToolNames.WORKFLOW:
    case ToolNames.ADVISOR:
    case ToolNames.EXEC:
      // Wrapper timings already exclude work outside their execution window.
      return undefined;
    default: {
      const overlap = getToolDurationAttribution(
        call,
        call,
        apiRanges,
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
