/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-tool-call check sequence.
 *
 * A recheck or a hook retry runs the permission pipeline again for the same
 * tool_call_id, and the two runs must stay distinguishable in telemetry. Each
 * session owns its own tracker, so `toolCallId` is the whole key — a shared
 * tracker would have to fold the session id in and, worse, would let one busy
 * session evict another's entry past the cap and make a later recheck report
 * sequence 1 again.
 *
 * The cap remains because a long session would still grow its own map without
 * limit.
 */

/** Counts checks per tool call within one session. */
export interface PermissionCheckSeqTracker {
  /** The 1-based sequence number of the next check for this tool call. */
  next(toolCallId: string): number;
}

const MAX_TRACKED_TOOL_CALLS = 2000;

export function createPermissionCheckSeqTracker(): PermissionCheckSeqTracker {
  const byToolCall = new Map<string, number>();
  return {
    next(toolCallId: string): number {
      const next = (byToolCall.get(toolCallId) ?? 0) + 1;
      if (byToolCall.size >= MAX_TRACKED_TOOL_CALLS) {
        const oldest = byToolCall.keys().next().value;
        if (oldest !== undefined && oldest !== toolCallId) {
          byToolCall.delete(oldest);
        }
      }
      byToolCall.set(toolCallId, next);
      return next;
    },
  };
}
