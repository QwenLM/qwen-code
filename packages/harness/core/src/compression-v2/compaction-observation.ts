/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Compression domain telemetry event reporters.
 *
 * Each exported interface defines the authoritative field contract for a
 * compression-domain active event. The TypeScript compiler enforces that every
 * call site provides the correct fields — making code the source of truth.
 *
 * All reporters route through `telemetry.record` and use
 * event names registered in `EVENT_NAMES`.
 */

import type { ForkedAgentCompletion } from '../core/forkedAgent.js';
import type { CompactionRequestTraceEnvelope } from './compaction-request-trace.js';
import {
  CompressionStatus,
  type ChatCompressionInfo,
} from '../core/turn-events.js';
import { getForkCompletionBillingTelemetry } from '../model-request/credit-telemetry.js';
import type {
  AutoCompactPolicyObservation,
  CompactModelSource,
} from './types.js';

import { withActiveTaskId } from '../utils/active-task-id.js';

// ─────────────────────────────────────────────────────────────────────────────
// Cross-event state context
// ─────────────────────────────────────────────────────────────────────────────

export interface CompressionTelemetryContext {
  /** Session-scoped compression sequence number (1-based after first compact) */
  compactSeq: number;
  /** Iteration index at which the last compaction occurred (-1 = never) */
  lastCompactIterationIndex: number;
  /** When > 0, the next loop iteration should emit post_compaction_turn */
  pendingPostCompactSeq: number;
  /** Current iteration index — set by agent-loop before each compress() call */
  currentIterationIndex: number;
}

export function createCompressionTelemetryContext(): CompressionTelemetryContext {
  return {
    compactSeq: 0,
    lastCompactIterationIndex: -1,
    pendingPostCompactSeq: 0,
    currentIterationIndex: 0,
  };
}

/** Maps an existing compression result to a stable telemetry category. */
export function getCompressionFailureReason(info: ChatCompressionInfo): string {
  if (info.failureReason) {
    return info.failureReason;
  }

  switch (info.compressionStatus) {
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      return 'inflated_token_count';
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return 'token_count_error';
    case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
      return 'empty_summary';
    case CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED:
      return 'precompact_blocked';
    case CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST:
      return 'model_request_failed';
    default:
      return 'unknown_compression_failure';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// #1 compaction_event — full/forced compaction completed
// ─────────────────────────────────────────────────────────────────────────────

/** Window observations shared by snapshots and compaction results. */
export interface CompactContextWindowObservation {
  /** Present only for non-forced automatic threshold decisions. */
  auto_compact_policy?: AutoCompactPolicyObservation;
  configured_tokens?: number;
  session_effective_tokens?: number;
  compact_effective_tokens?: number;
}

export interface CompactionEventParams {
  /** Versioned per-attempt/recovery observations; independent of billing totals. */
  compact_request_trace_json?: CompactionRequestTraceEnvelope;
  force?: boolean;
  task_id?: string;
  compact_model_request_ids: string[];
  compact_model_request_stats_json: {
    total_count: number;
    billable_count: number;
    non_billable_count: number;
    unclassified_count: number;
  };
  avg_ttft_ms?: number;
  model_duration_ms?: number;
  avg_model_duration_ms?: number;
  thinking_tokens?: number;
  finish_reason?: string;
  compact_seq: number;
  trigger: 'auto' | 'manual_slash' | 'manual_param' | 'reactive';
  before_token_count: number;
  after_token_count: number;
  true_after_token_count: number;
  compression_ratio: number;
  duration_ms: number;
  status: 'success' | 'failed' | 'noop';
  /** Failure cause, or summary_parse_* response shape on success. */
  failure_reason?: string;
  error_code?: string;
  status_code?: number;
  is_auto: boolean;
  auto_compress_threshold?: number;
  will_retrigger: boolean;
  is_recompaction: boolean;
  turns_since_previous: number;
  compact_token_usage_json: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  };
  compact_credits?: number;
  prompt_cache_sharing_enabled: boolean;
  compact_model?: string;
  session_model?: string;
  compact_model_source?:
    | 'current'
    | 'explicit'
    | 'custom_provider'
    | 'sdk-policy'
    | 'fixed';
  compact_context_window_json: CompactContextWindowObservation;
  ptl_attempts?: number;
  has_started_streaming?: boolean;
  retry_enabled?: boolean;
}

export type CompactionObservedFields = Pick<
  CompactionEventParams,
  | 'compact_model_request_ids'
  | 'compact_model_request_stats_json'
  | 'avg_ttft_ms'
  | 'model_duration_ms'
  | 'avg_model_duration_ms'
  | 'thinking_tokens'
  | 'finish_reason'
  | 'compact_token_usage_json'
  | 'compact_credits'
  | 'prompt_cache_sharing_enabled'
  | 'compact_model'
  | 'compact_model_source'
  | 'auto_compress_threshold'
  | 'compact_context_window_json'
>;

export interface CompactionTelemetryCollector {
  readonly fields: CompactionObservedFields;
  recordAutoCompactThreshold(threshold: number): void;
  recordResolvedRequest(request: {
    model: string;
    source?: CompactModelSource;
    contextWindow?: number;
  }): void;
  recordForkCompletion(completion: ForkedAgentCompletion): void;
}

/**
 * Collects raw values at the point where compression actually uses them.
 * The pipeline only forwards `fields`; this collector never selects a
 * compression strategy or changes a compression result.
 */
export function createCompactionTelemetryCollector(): CompactionTelemetryCollector {
  const fields: CompactionObservedFields = {
    compact_model_request_ids: [],
    compact_model_request_stats_json: {
      total_count: 0,
      billable_count: 0,
      non_billable_count: 0,
      unclassified_count: 0,
    },
    model_duration_ms: 0,
    thinking_tokens: 0,
    compact_token_usage_json: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    },
    compact_context_window_json: {},
    prompt_cache_sharing_enabled: false,
  };
  let ttftTotalMs = 0;
  let completedModelRequestCount = 0;

  return {
    fields,
    recordAutoCompactThreshold(threshold) {
      fields.auto_compress_threshold = threshold;
    },
    recordResolvedRequest(request) {
      fields.compact_model = request.model;
      if (request.source !== undefined) {
        fields.compact_model_source = request.source;
      }
      if (request.contextWindow !== undefined) {
        fields.compact_context_window_json.compact_effective_tokens =
          request.contextWindow;
      }
    },
    recordForkCompletion(completion) {
      fields.prompt_cache_sharing_enabled = true;
      fields.compact_model = completion.model;
      fields.compact_model_request_ids = Array.from(
        new Set([
          ...(fields.compact_model_request_ids ?? []),
          ...completion.modelRequestIds,
          ...completion.modelRequests.map((request) => request.requestId),
          ...(completion.requestId ? [completion.requestId] : []),
        ]),
      );
      fields.compact_model_request_stats_json.total_count =
        fields.compact_model_request_ids.length;
      completedModelRequestCount += completion.modelRequests.length;
      ttftTotalMs += completion.modelRequests.reduce(
        (total, request) => total + request.ttftMs,
        0,
      );
      fields.model_duration_ms =
        (fields.model_duration_ms ?? 0) +
        completion.modelRequests.reduce(
          (total, request) => total + request.durationMs,
          0,
        );
      const completedCount = completedModelRequestCount;
      fields.avg_ttft_ms =
        completedCount > 0
          ? Math.round(ttftTotalMs / completedCount)
          : undefined;
      fields.avg_model_duration_ms =
        completedCount > 0
          ? Math.round((fields.model_duration_ms ?? 0) / completedCount)
          : undefined;
      fields.thinking_tokens =
        (fields.thinking_tokens ?? 0) +
        completion.modelRequests.reduce(
          (total, request) => total + request.thinkingTokens,
          0,
        );
      fields.finish_reason =
        completion.modelRequests.at(-1)?.finishReason ?? fields.finish_reason;
      fields.compact_token_usage_json.input_tokens +=
        completion.totalUsage.input_tokens;
      fields.compact_token_usage_json.output_tokens +=
        completion.totalUsage.output_tokens;
      fields.compact_token_usage_json.cache_read_tokens +=
        completion.totalUsage.cache_read_input_tokens;
      fields.compact_token_usage_json.cache_write_tokens +=
        completion.totalUsage.cache_creation_input_tokens;

      const billing = getForkCompletionBillingTelemetry(completion);

      fields.compact_model_request_stats_json.billable_count +=
        billing.billableRequestCount;
      fields.compact_model_request_stats_json.non_billable_count +=
        billing.nonBillableRequestCount;
      fields.compact_model_request_stats_json.unclassified_count = Math.max(
        0,
        fields.compact_model_request_stats_json.total_count -
          fields.compact_model_request_stats_json.billable_count -
          fields.compact_model_request_stats_json.non_billable_count,
      );
      if (billing.credits !== undefined) {
        fields.compact_credits =
          (fields.compact_credits ?? 0) + billing.credits;
      }
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// #2 compaction_retry — PTL or streaming retry attempt
// ─────────────────────────────────────────────────────────────────────────────

export interface CompactionRetryParams {
  task_id?: string;
  retry_type: 'ptl' | 'streaming';
  attempt: number;
  before_token_count: number;
  dropped_messages?: number;
  remaining_messages?: number;
  has_started_streaming?: boolean;
}

export function buildCompactionRetryAttributes(
  params: CompactionRetryParams,
): Record<string, unknown> {
  return withActiveTaskId({ ...params });
}

// ─────────────────────────────────────────────────────────────────────────────
// #5 post_compaction_turn — first turn after auto-compaction (effect anchor)
// ─────────────────────────────────────────────────────────────────────────────

export interface PostCompactionTurnParams {
  compact_seq: number;
  turns_elapsed: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// #6 context_window_exceeded — context tokens exceed model limit
// ─────────────────────────────────────────────────────────────────────────────

export interface ContextWindowExceededParams {
  task_id?: string;
  max_tokens: number;
  current_tokens: number;
  overflow_tokens: number;
}

export function buildContextWindowExceededAttributes(
  params: ContextWindowExceededParams,
): Record<string, unknown> {
  return withActiveTaskId({ ...params });
}
