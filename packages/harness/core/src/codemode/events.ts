/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sessionLogger } from '../utils/sessionLogger.js';
import { firstMcpSuccessTelemetry } from '../tools/discovery-stats.js';
import { bucketMcpListResultCount } from '../tools/mcp-lazy/telemetry.js';

import { classifyCodeModeError, isFailedCall } from './report.js';
import type { CodeModeExposure } from './settings.js';
import type {
  ScriptCallSummary,
  ScriptErrorKind,
  ScriptSearchStats,
  ScriptStatus,
  ScriptUsage,
} from './types.js';

export type CodeModeWaitReason = 'completed' | 'timer' | 'input';
export type CodeModeCancelReason =
  | 'explicit'
  | 'interrupt'
  | 'turn_end'
  | 'session_reset';

/** The call an event is attributed to. */
export interface CodeModeEventOrigin {
  sessionId?: string;
  promptId?: string;
  callId?: string;
  mode?: CodeModeExposure;
}

export interface CodeModeScriptEvent extends ScriptUsage {
  cellId: string;
  status: ScriptStatus | 'running';
  errorKind?: ScriptErrorKind;
  calls: ScriptCallSummary[];
  pendingCalls: number;
  durationMs: number;
  /** Output returned by this response, not the cell's total. */
  outputBytes: number;
  truncated: boolean;
  search?: ScriptSearchStats;
  unshownImages?: number;
  waitReason?: CodeModeWaitReason;
  yieldMs?: number;
  /** Who stopped the script; reported only when it was cancelled. */
  cancelReason?: CodeModeCancelReason;
  /** The script ended without its result reaching the model. */
  undelivered?: boolean;
}

const logIds = (origin: CodeModeEventOrigin) => ({
  session_id: origin.sessionId,
  turn_id: origin.promptId,
  tool_call_id: origin.callId,
});

/** One script response in the session log and remote telemetry; counts and enums only. */
export function emitCodeModeScriptEvent(
  origin: CodeModeEventOrigin,
  event: CodeModeScriptEvent,
): void {
  const errorKind = classifyCodeModeError({
    status: event.status,
    errorKind: event.errorKind,
    calls: event.calls,
  });
  const failedCalls = event.calls.filter(isFailedCall).length;
  const durationMs = Math.round(event.durationMs);
  const cancelReason =
    event.status === 'cancelled' ? event.cancelReason : undefined;
  const { search } = event;
  sessionLogger.event({
    level: 'info',
    kind: 'tool',
    type: event.status === 'running' ? 'codemode.yielded' : 'codemode.completed',
    ids: logIds(origin),
    data: {
      status: event.status,
      ...(errorKind ? { error_kind: errorKind } : {}),
      cell_id: event.cellId,
      ...(origin.mode ? { mode: origin.mode } : {}),
      duration_ms: durationMs,
      calls: event.calls.length,
      failed_calls: failedCalls,
      pending_calls: event.pendingCalls,
      output_bytes: event.outputBytes,
      truncated: event.truncated,
      result_bytes: event.resultBytes,
      lookups: event.lookups,
      ...(event.waitReason ? { wait_reason: event.waitReason } : {}),
      ...(event.yieldMs === undefined ? {} : { yield_ms: event.yieldMs }),
      ...(cancelReason ? { cancel_reason: cancelReason } : {}),
      ...(event.undelivered ? { undelivered: true } : {}),
      ...(search
        ? {
            search_calls: search.calls,
            search_empty: search.resultBuckets.filter(
              (bucket) => bucket === bucketMcpListResultCount(0),
            ).length,
            search_result_buckets: search.resultBuckets,
            search_namespace_calls: search.namespaceCalls,
            search_called_ranks: search.calledRanks,
            ...firstMcpSuccessTelemetry(search.firstMcpSuccess),
          }
        : {}),
      ...(event.unshownImages ? { unshown_images: event.unshownImages } : {}),
    },
  });

}

/** A direct call refused because a running cell owns its agent's tool execution. */
export function emitCodeModeGuardRejected(
  origin: CodeModeEventOrigin,
  toolName: string,
  toolOrigin: 'mcp' | 'builtin',
): void {
  sessionLogger.event({
    level: 'info',
    kind: 'tool',
    type: 'codemode.guard_rejected',
    ids: logIds(origin),
    data: {
      tool_name: toolName,
      tool_origin: toolOrigin,
      ...(origin.mode ? { mode: origin.mode } : {}),
    },
  });

}
