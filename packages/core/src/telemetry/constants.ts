/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export const SERVICE_NAME = 'qwen-code';

/**
 * Usage statistics collection endpoint (Alibaba Cloud RUM). Shared so the
 * headless first-run notice names the same host the logger uploads to.
 */
export const USAGE_STATS_HOSTNAME = 'gb4w8c3ygj-default-sea.rum.aliyuncs.com';
export enum TelemetryTarget {
  GCP = 'gcp',
  LOCAL = 'local',
}

export const DEFAULT_TELEMETRY_TARGET = TelemetryTarget.LOCAL;
export const DEFAULT_OTLP_ENDPOINT = 'http://localhost:4317';

export const EVENT_USER_PROMPT = 'qwen-code.user_prompt';
export const EVENT_USER_RETRY = 'qwen-code.user_retry';
export const EVENT_TOOL_CALL = 'qwen-code.tool_call';
export const EVENT_API_REQUEST = 'qwen-code.api_request';
export const EVENT_API_ERROR = 'qwen-code.api_error';
export const EVENT_API_CANCEL = 'qwen-code.api_cancel';
export const EVENT_API_RESPONSE = 'qwen-code.api_response';
export const EVENT_CLI_CONFIG = 'qwen-code.config';
export const EVENT_SESSION_START = 'session.start';
export const EVENT_SESSION_END = 'session.end';
export const EVENT_EXTENSION_DISABLE = 'qwen-code.extension_disable';
export const EVENT_EXTENSION_ENABLE = 'qwen-code.extension_enable';
export const EVENT_EXTENSION_INSTALL = 'qwen-code.extension_install';
export const EVENT_EXTENSION_UNINSTALL = 'qwen-code.extension_uninstall';
export const EVENT_EXTENSION_UPDATE = 'qwen-code.extension_update';
export const EVENT_FLASH_FALLBACK = 'qwen-code.flash_fallback';
export const EVENT_RIPGREP_FALLBACK = 'qwen-code.ripgrep_fallback';
export const EVENT_RIPGREP_RUNTIME_RECOVERY =
  'qwen-code.ripgrep_runtime_recovery';
export const EVENT_NEXT_SPEAKER_CHECK = 'qwen-code.next_speaker_check';
export const EVENT_SLASH_COMMAND = 'qwen-code.slash_command';
export const EVENT_IDE_CONNECTION = 'qwen-code.ide_connection';
export const EVENT_CHAT_COMPRESSION = 'qwen-code.chat_compression';
export const EVENT_INVALID_CHUNK = 'qwen-code.chat.invalid_chunk';
export const EVENT_CONTENT_RETRY = 'qwen-code.chat.content_retry';
export const EVENT_CONTENT_RETRY_FAILURE =
  'qwen-code.chat.content_retry_failure';
export const EVENT_PROTOCOL_TAG_SANITIZED =
  'qwen-code.chat.protocol_tag_sanitized';
// Phase 4b — HTTP-status retry telemetry emitted by `retryWithBackoff` for
// 429 / 5xx errors at LLM call sites. Distinct from EVENT_CONTENT_RETRY,
// which is fired by llmChat for InvalidStreamError retries on a separate
// retry budget. See docs/design/telemetry-llm-request-timing-design.md.
export const EVENT_API_RETRY = 'qwen-code.api_retry';
export const EVENT_CONVERSATION_FINISHED = 'qwen-code.conversation_finished';
export const EVENT_MALFORMED_JSON_RESPONSE =
  'qwen-code.malformed_json_response';
export const EVENT_FILE_OPERATION = 'qwen-code.file_operation';
export const EVENT_MODEL_SLASH_COMMAND = 'qwen-code.slash_command.model';
export const EVENT_SUBAGENT_EXECUTION = 'qwen-code.subagent_execution';
export const EVENT_GOAL_STATE = 'qwen-code.goal_state';
export const EVENT_SKILL_LAUNCH = 'qwen-code.skill_launch';
export const EVENT_AUTH = 'qwen-code.auth';
export const EVENT_USER_FEEDBACK = 'qwen-code.user_feedback';
export const EVENT_TOOL_OUTPUT_TRUNCATED = 'qwen-code.tool_output_truncated';

export const DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH = 1024 * 1024;
export const SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT = 100 * 1024 * 1024;

export function isValidSensitiveSpanAttributeMaxLength(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT
  );
}

// Prompt Suggestion Events
export const EVENT_PROMPT_SUGGESTION = 'qwen-code.prompt_suggestion';
export const EVENT_SPECULATION = 'qwen-code.speculation';

// Workflow Events (#4721)
export const EVENT_WORKFLOW_KEYWORD = 'qwen-code.workflow_keyword';
export const EVENT_WORKFLOW_RUN = 'qwen-code.workflow_run';
export const EVENT_WORKFLOW_SIZE_WARNING = 'qwen-code.workflow_size_warning';

// Arena Events
export const EVENT_ARENA_SESSION_STARTED = 'qwen-code.arena_session_started';
export const EVENT_ARENA_AGENT_COMPLETED = 'qwen-code.arena_agent_completed';
export const EVENT_ARENA_SESSION_ENDED = 'qwen-code.arena_session_ended';

// Performance Events
export const EVENT_STARTUP_PERFORMANCE = 'qwen-code.startup.performance';
export const EVENT_MEMORY_USAGE = 'qwen-code.memory.usage';
export const EVENT_PERFORMANCE_BASELINE = 'qwen-code.performance.baseline';
export const EVENT_PERFORMANCE_REGRESSION = 'qwen-code.performance.regression';

// Managed Auto-Memory Events
export const EVENT_MEMORY_EXTRACT = 'qwen-code.memory.extract';
export const EVENT_MEMORY_DREAM = 'qwen-code.memory.dream';
export const EVENT_MEMORY_RECALL = 'qwen-code.memory.recall';
export const EVENT_MEMORY_RECALL_DELIVERY = 'qwen-code.memory.recall.delivery';
export const EVENT_MEMORY_SEARCH = 'qwen-code.memory.search';
export const EVENT_MEMORY_MIGRATION = 'qwen-code.memory.migration';
export const EVENT_MEMORY_RECALL_MODE_TRANSITION =
  'qwen-code.memory.recall_mode_transition';

// Session Tracing Span Names
export const SPAN_INTERACTION = 'qwen-code.interaction';
export const SPAN_LLM_REQUEST = 'qwen-code.llm_request';
export const SPAN_TOOL = 'qwen-code.tool';
export const SPAN_TOOL_EXECUTION = 'qwen-code.tool.execution';
/** Brackets the time a tool spends in `awaiting_approval` waiting on the user. */
export const SPAN_TOOL_BLOCKED_ON_USER = 'qwen-code.tool.blocked_on_user';
/** Wraps each pre/post-tool-use hook fire site for per-hook latency / decision tracking. */
export const SPAN_HOOK = 'qwen-code.hook';
/**
 * Wraps a single subagent invocation. Parents the LLM/tool/hook spans the
 * subagent emits, so concurrent subagents (parallel AGENT tool calls) get
 * isolated subtrees instead of interleaving under the parent interaction
 * (#3731 Phase 3).
 */
export const SPAN_SUBAGENT = 'qwen-code.subagent';

// Tool failure kind span attribute and vocabulary — shared across
// coreToolScheduler, session-tracing, and telemetry docs so the
// write sites and documented values cannot drift.
export const TOOL_FAILURE_KIND_ATTRIBUTE = 'tool.failure_kind';
export const TOOL_FAILURE_KIND_CANCELLED = 'cancelled';
export const TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED = 'pre_hook_blocked';
export const TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED =
  'invocation_guard_denied';
export const TOOL_FAILURE_KIND_POST_HOOK_STOPPED = 'post_hook_stopped';
export const TOOL_FAILURE_KIND_TOOL_ERROR = 'tool_error';
export const TOOL_FAILURE_KIND_TOOL_EXCEPTION = 'tool_exception';
export const TOOL_FAILURE_KIND_PERMISSION_DENIED = 'permission_denied';
export const TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED =
  'permission_hook_denied';
export const TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED = 'plan_mode_blocked';
export const TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED =
  'non_interactive_denied';
export const TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED =
  'background_agent_denied';
export const TOOL_FAILURE_KIND_TIMEOUT = 'timeout';

export type ToolFailureKind =
  | typeof TOOL_FAILURE_KIND_CANCELLED
  | typeof TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED
  | typeof TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED
  | typeof TOOL_FAILURE_KIND_POST_HOOK_STOPPED
  | typeof TOOL_FAILURE_KIND_TOOL_ERROR
  | typeof TOOL_FAILURE_KIND_TOOL_EXCEPTION
  | typeof TOOL_FAILURE_KIND_PERMISSION_DENIED
  | typeof TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED
  | typeof TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED
  | typeof TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED
  | typeof TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED
  | typeof TOOL_FAILURE_KIND_TIMEOUT;

// Model attempt failure reason attribute and closed vocabulary — shared across
// session-tracing, api_error/api_retry events, and telemetry docs so exported
// traces carry a display-safe reason code while raw error messages stay excluded.
export const MODEL_FAILURE_REASON_ATTRIBUTE = 'failure_reason';
export const MODEL_FAILURE_REASON_CANCELLED = 'cancelled';
export const MODEL_FAILURE_REASON_AUTHENTICATION_FAILED =
  'authentication_failed';
export const MODEL_FAILURE_REASON_PERMISSION_DENIED = 'permission_denied';
export const MODEL_FAILURE_REASON_PAYMENT_REQUIRED = 'payment_required';
export const MODEL_FAILURE_REASON_QUOTA_EXCEEDED = 'quota_exceeded';
export const MODEL_FAILURE_REASON_RATE_LIMITED = 'rate_limited';
export const MODEL_FAILURE_REASON_CONTEXT_LENGTH_EXCEEDED =
  'context_length_exceeded';
export const MODEL_FAILURE_REASON_CONTENT_FILTERED = 'content_filtered';
export const MODEL_FAILURE_REASON_NOT_FOUND = 'not_found';
export const MODEL_FAILURE_REASON_INVALID_REQUEST = 'invalid_request';
export const MODEL_FAILURE_REASON_TIMEOUT = 'timeout';
export const MODEL_FAILURE_REASON_OVERLOADED = 'overloaded';
export const MODEL_FAILURE_REASON_SERVICE_UNAVAILABLE = 'service_unavailable';
export const MODEL_FAILURE_REASON_SERVER_ERROR = 'server_error';
export const MODEL_FAILURE_REASON_NETWORK_ERROR = 'network_error';
export const MODEL_FAILURE_REASON_INVALID_RESPONSE = 'invalid_response';
export const MODEL_FAILURE_REASON_UNKNOWN = 'unknown';

export const MODEL_FAILURE_REASONS = new Set([
  MODEL_FAILURE_REASON_CANCELLED,
  MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_PAYMENT_REQUIRED,
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_CONTEXT_LENGTH_EXCEEDED,
  MODEL_FAILURE_REASON_CONTENT_FILTERED,
  MODEL_FAILURE_REASON_NOT_FOUND,
  MODEL_FAILURE_REASON_INVALID_REQUEST,
  MODEL_FAILURE_REASON_TIMEOUT,
  MODEL_FAILURE_REASON_OVERLOADED,
  MODEL_FAILURE_REASON_SERVICE_UNAVAILABLE,
  MODEL_FAILURE_REASON_SERVER_ERROR,
  MODEL_FAILURE_REASON_NETWORK_ERROR,
  MODEL_FAILURE_REASON_INVALID_RESPONSE,
  MODEL_FAILURE_REASON_UNKNOWN,
] as const);

export type ModelFailureReason =
  | typeof MODEL_FAILURE_REASON_CANCELLED
  | typeof MODEL_FAILURE_REASON_AUTHENTICATION_FAILED
  | typeof MODEL_FAILURE_REASON_PERMISSION_DENIED
  | typeof MODEL_FAILURE_REASON_PAYMENT_REQUIRED
  | typeof MODEL_FAILURE_REASON_QUOTA_EXCEEDED
  | typeof MODEL_FAILURE_REASON_RATE_LIMITED
  | typeof MODEL_FAILURE_REASON_CONTEXT_LENGTH_EXCEEDED
  | typeof MODEL_FAILURE_REASON_CONTENT_FILTERED
  | typeof MODEL_FAILURE_REASON_NOT_FOUND
  | typeof MODEL_FAILURE_REASON_INVALID_REQUEST
  | typeof MODEL_FAILURE_REASON_TIMEOUT
  | typeof MODEL_FAILURE_REASON_OVERLOADED
  | typeof MODEL_FAILURE_REASON_SERVICE_UNAVAILABLE
  | typeof MODEL_FAILURE_REASON_SERVER_ERROR
  | typeof MODEL_FAILURE_REASON_NETWORK_ERROR
  | typeof MODEL_FAILURE_REASON_INVALID_RESPONSE
  | typeof MODEL_FAILURE_REASON_UNKNOWN;

export function isModelFailureReason(
  value: unknown,
): value is ModelFailureReason {
  return (
    typeof value === 'string' &&
    MODEL_FAILURE_REASONS.has(value as ModelFailureReason)
  );
}

export function sanitizeModelFailureReason(value: unknown): ModelFailureReason {
  return isModelFailureReason(value) ? value : MODEL_FAILURE_REASON_UNKNOWN;
}
