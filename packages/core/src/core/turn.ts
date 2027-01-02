/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  Part,
  PartListUnion,
  GenerateContentResponse,
  FunctionCall,
  FunctionDeclaration,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { CompressionStatus } from './compression-status.js';
import { FinishReason } from './genai-compat.js';
import type {
  ToolCallConfirmationDetails,
  ToolArtifact,
  ToolResultBoundaryArtifact,
  ToolResult,
  ToolResultDisplay,
} from '../tools/tools.js';
import type { ProjectCodeModeResult } from '../code-mode/tool-call-runtime.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { getResponseText } from '../utils/partUtils.js';
import { reportError } from '../utils/errorReporting.js';
import { resolveApiErrorRequestId } from '../utils/errorParsing.js';
import {
  subscriptionQuotaFromError,
  type SubscriptionQuotaDisplay,
} from '../utils/subscription-quota.js';
import {
  getErrorMessage,
  getErrorStatus,
  UnauthorizedError,
  toFriendlyError,
} from '../utils/errors.js';
import { LlmRequestPreparationError } from './llm-chat-helpers.js';
import type {
  LlmChat,
  LlmChatSendOptions,
  LlmPreparedRequest,
  LlmPreparedRequestCallback,
} from './llm-chat.js';
import { getActiveTurnTiming } from './turn-timing-tracker.js';
import { bindRetryWaitObserver } from '../utils/retry-wait.js';
import type { RetryInfo } from '../utils/rateLimit.js';
import type { RetryDiagnostics } from '../utils/retryErrorClassification.js';
import {
  getThoughtSummary,
  getThoughtText,
  type ThoughtSummary,
} from '../utils/thoughtUtils.js';
import { type LoopStopDetail, LoopType } from '../telemetry/types.js';
import { StalledToolError } from './stalled-tool-guard.js';
import type {
  GoalSnapshotV2,
  GoalStateCause,
  GoalTurnPermit,
} from '../goals/goal-protocol.js';
import { getProviderToolCallId } from './toolCallIdUtils.js';
import { toolCallArgumentsWereIncomplete } from './incomplete-tool-call-args.js';
import { isFunctionCallStreamingReady } from './streaming-tool-call-boundary.js';
import {
  getToolCallPreparations,
  type ToolCallPreparation,
} from './tool-call-preparation.js';

export { CompressionStatus } from './compression-status.js';

const ERROR_REPORT_HISTORY_TAIL_COUNT = 8;
const ERROR_REPORT_TEXT_PREVIEW_CHARS = 200;

// Define a structure for tools passed to the server
export interface ServerTool {
  name: string;
  schema: FunctionDeclaration;
  // The execute method signature might differ slightly or be wrapped
  execute(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
}

export enum LlmEventType {
  Content = 'content',
  ToolCallRequest = 'tool_call_request',
  ToolCallPreparation = 'tool_call_preparation',
  ToolCallResponse = 'tool_call_response',
  ToolCallConfirmation = 'tool_call_confirmation',
  UserCancelled = 'user_cancelled',
  Error = 'error',
  ChatCompressed = 'chat_compressed',
  Thought = 'thought',
  MaxSessionTurns = 'max_session_turns',
  SessionTokenLimitExceeded = 'session_token_limit_exceeded',
  Finished = 'finished',
  LoopDetected = 'loop_detected',
  Citation = 'citation',
  Retry = 'retry',
  HookSystemMessage = 'hook_system_message',
  GoalSettlementFailed = 'goal_settlement_failed',
  UserPromptSubmitBlocked = 'user_prompt_submit_blocked',
  StopHookLoop = 'stop_hook_loop',
  GoalState = 'goal_state',
  /** The system switched to a fallback model after the primary (or prior
   *  fallback) exhausted retries on a capacity/availability error. */
  ModelFallback = 'model_fallback',
}

/** @deprecated Use `LlmEventType`; retained until a future major release. */
export { LlmEventType as GeminiEventType };

export type ServerLlmRetryEvent = {
  type: LlmEventType.Retry;
  retryInfo?: RetryInfo;
  /** Allowlisted scalar classification for headless/operator diagnostics.
   * Present only on retry decisions that otherwise surface no reason. */
  retryDiagnostics?: RetryDiagnostics;
  /** When true, the retry is a continuation (recovery) rather than a fresh
   *  restart. The UI should keep accumulated text so the continuation appends. */
  isContinuation?: boolean;
  /** The output-token limit the retry raised to after a truncated attempt. */
  maxOutputTokensEscalated?: number;
};

export type ServerLlmModelFallbackEvent = {
  type: LlmEventType.ModelFallback;
  /** The model that exhausted its retry budget. */
  fromModel: string;
  /** The model the system is switching to. */
  toModel: string;
  /** HTTP status code that triggered the fallback (e.g. 429, 503, 529). */
  statusCode?: number;
  /** 1-based index of the fallback in the configured chain. */
  fallbackIndex: number;
};

export interface StructuredError {
  message: string;
  subscriptionQuota?: SubscriptionQuotaDisplay;
  status?: number;
  /**
   * Provider request id (e.g. the `x-request-id` response header openai-node
   * stamps onto every APIError), resolved here while the original Error is
   * still whole. Downstream formatters only ever receive this structured
   * value, so an id not captured at this point is unrecoverable.
   */
  requestId?: string;
}

export interface LlmErrorEventValue {
  error: StructuredError;
}

const structuredErrorCauses = new WeakMap<StructuredError, unknown>();

/**
 * The error a `Turn`'s `Error` event was built from, as the provider threw
 * it, for a host that reports it the way a direct `LlmChat` send does.
 */
export function getStructuredErrorCause(error: StructuredError): unknown {
  return structuredErrorCauses.get(error);
}

export interface SessionTokenLimitExceededValue {
  currentTokens: number;
  limit: number;
  message: string;
}

export interface LlmFinishedEventValue {
  reason: FinishReason | undefined;
  usageMetadata: GenerateContentResponseUsageMetadata | undefined;
  finishMessage?: string;
}

/**
 * Provenance of a tool-call request. Set exclusively by in-process callers
 * when they construct the {@link ToolCallRequestInfo} — it is NEVER parsed
 * from tool parameters, wire protocols, or model output, and it is NEVER
 * inferred from `isClientInitiated`. A missing origin fails closed as
 * `{ kind: 'model' }` (the least-privileged origin).
 *
 * `fixed_policy` marks calls issued by the omni fixed-policy orchestrator:
 * they bypass the interactive permission flow (no confirmation dialog, no
 * plan/auto classification) but still honor PreToolUse hooks and the
 * PermissionManager tool-enablement check.
 */
export type ToolExecutionOrigin =
  | { kind: 'model' }
  | { kind: 'client' }
  | {
      kind: 'fixed_policy';
      /** ID of the fixed policy that issued this call. */
      policyId: string;
      /** Pipeline stage the policy ran in. */
      stage: 'preprocessing' | 'transport_guard';
    };

/**
 * Raw, successful media-policy tool artifacts captured by the scheduler
 * BEFORE PostToolUse hook artifacts are merged in — hook-produced artifacts
 * must never impersonate policy outputs. Carried on
 * {@link ToolCallResponseInfo.policyArtifacts} for the fixed-policy
 * orchestrator (and the model-call artifact bridge) to consume.
 */
export interface PolicyArtifactBatch {
  /** Canonical tool name that produced the artifacts. */
  toolName: string;
  /** The call id of the invocation (the orchestrator uses its staging
   * invocation id as the call id, so this keys the staging directory). */
  invocationId: string;
  /** Origin the call executed under (missing origins fail closed to model
   * before this batch is built, so this is always concrete). */
  executionOrigin: ToolExecutionOrigin;
  /** The tool's own `ToolResult.artifacts`, unmerged and in order. */
  artifacts: ToolArtifact[];
}
/** @deprecated Use `LlmErrorEventValue`; retained until a future major release. */
export type GeminiErrorEventValue = LlmErrorEventValue;

/** @deprecated Use `LlmFinishedEventValue`; retained until a future major release. */
export type GeminiFinishedEventValue = LlmFinishedEventValue;

export interface ToolCallRequestInfo {
  callId: string;
  /**
   * Original tool-call id emitted by the provider/model. When present, this is
   * the idempotency key for suppressing duplicate provider tool calls.
   */
  providerCallId?: string;
  name: string;
  args: Record<string, unknown>;
  isClientInitiated: boolean;
  prompt_id: string;
  response_id?: string;
  /** Set to true when the LLM response was truncated due to max_tokens. */
  wasOutputTruncated?: boolean;
  /**
   * The output-token budget at the moment a max_tokens cut truncated this
   * call's arguments; present only when `wasOutputTruncated` is true and both
   * numbers were knowable. Lets the scheduler's rejection name the budget so
   * the model can size each part of a split write (#16417).
   */
  outputBudgetAtTruncation?: { usedTokens: number; limitTokens: number };
  /**
   * Set to true when this call's arguments arrived unterminated and were
   * repaired into shape, but the output token limit was *not* what cut them.
   * The data-loss guard needs this fact; the user-visible wording needs the
   * distinction. See `incomplete-tool-call-args.ts`.
   */
  hadIncompleteArguments?: boolean;
  /**
   * True when this tool call arrived from an authoritative per-call stream
   * completion boundary (e.g. OpenAI Responses `response.output_item.done`)
   * with cleanly parsed arguments and is therefore eligible for speculative
   * streaming dispatch.
   */
  streamingReady?: boolean;
  goalContext?: GoalTurnPermit;
  /**
   * Provenance of this request. Only set by in-process callers; absent on
   * every request materialized from model output or a wire protocol.
   * Consumers treat a missing value as `{ kind: 'model' }` (fail closed).
   */
  executionOrigin?: ToolExecutionOrigin;
  /** Parent model tool call for a programmatically dispatched child call. */
  parentCallId?: string;
  source?: 'model' | 'code_mode';
  /** Exact tools an exec call may dispatch for a restricted agent. */
  codeModeAllowedToolNames?: readonly string[];
}

export type ToolExecutionStatus =
  | 'not_started'
  | 'success'
  | 'error'
  | 'cancelled';

export interface ToolCallResponseInfo {
  /** Identifies a scheduler-appended rule reminder even when the tool output also contains tags. */
  ruleReminderDigest?: string;
  projectCodeModeResult?: ProjectCodeModeResult;
  callId: string;
  responseParts: Part[];
  resultDisplay: ToolResultDisplay | undefined;
  error: Error | undefined;
  errorType: ToolErrorType | undefined;
  executionStatus?: ToolExecutionStatus;
  contentLength?: number;
  persistedOutputFiles?: string[];
  modelOverride?: string;
  terminateTurn?: boolean;
  /**
   * A tool hook returned `continue: false` without blocking: the turn ends
   * after this batch, and this is the reason shown to the user.
   */
  hookStopReason?: string;
  /**
   * Set only when the call was denied because it needed user approval and the
   * session had no way to ask for it (non-interactive mode). Headless front
   * ends use it to suggest an approval mode; every other denial, such as a
   * hook block, a deny rule, or a hook or Mod ask that only a person can
   * answer, reports its own reason instead.
   */
  approvalRequired?: true;
  visionBridgeNotice?: string;
  artifacts?: ToolArtifact[];
  /**
   * Raw successful artifacts of a media-policy tool, captured before
   * PostToolUse hook artifact merging. Absent for non-media-policy tools,
   * failed calls, and calls that produced no artifacts.
   */
  policyArtifacts?: PolicyArtifactBatch;
  boundaryArtifact?: ToolResultBoundaryArtifact;
}

function normalizeRequestParts(req: PartListUnion): Part[] {
  const parts = Array.isArray(req) ? req : [req];
  return parts.map((part) =>
    typeof part === 'string' ? { text: part } : (part as Part),
  );
}

function summarizeParts(parts: Part[]): {
  partCount: number;
  functionCalls: string[];
  functionResponses: string[];
  textPreview: string;
} {
  return {
    partCount: parts.length,
    functionCalls: parts
      .map((part) => part.functionCall?.name)
      .filter((name): name is string => typeof name === 'string'),
    functionResponses: parts
      .map((part) => part.functionResponse?.name)
      .filter((name): name is string => typeof name === 'string'),
    textPreview: (() => {
      let textPreview = '';
      for (const part of parts) {
        if (typeof part.text !== 'string' || part.thought) continue;
        const remaining = ERROR_REPORT_TEXT_PREVIEW_CHARS - textPreview.length;
        if (remaining <= 0) break;
        textPreview += part.text.slice(0, remaining);
      }
      return textPreview;
    })(),
  };
}

function summarizeHistoryEntry(content: Content) {
  return {
    role: content.role,
    ...summarizeParts(content.parts ?? []),
  };
}

function buildApiErrorReportContext(chat: LlmChat, req: PartListUnion) {
  const requestParts = normalizeRequestParts(req);
  return {
    history: {
      rawLength: chat.getHistoryLength(),
      tail: chat
        .getHistoryTailShallow(
          ERROR_REPORT_HISTORY_TAIL_COUNT,
          /* curated */ true,
        )
        .map(summarizeHistoryEntry),
    },
    request: summarizeParts(requestParts),
  };
}

function duplicateProviderToolCallMessage(providerCallId: string): string {
  return (
    `Duplicate provider tool call id "${providerCallId}" was already handled. ` +
    `The duplicate tool call was ignored and not executed again. If you ` +
    `intended to run this tool again, re-issue the call with a new unique ` +
    `tool-call id (or explicitly different arguments).`
  );
}

export function createDuplicateProviderToolCallResponse(
  request: ToolCallRequestInfo,
): ToolCallResponseInfo {
  const providerCallId = request.providerCallId ?? request.callId;
  const message = duplicateProviderToolCallMessage(providerCallId);
  return createNotStartedToolErrorResponse(request, message);
}

export const TOOL_LOOP_SKIPPED_METADATA = 'toolLoopSkipped';
export const TOOL_LOOP_SKIPPED_MESSAGE =
  'Tool skipped because the model repeated a tool-call id.';

export function createNotStartedToolErrorResponse(
  request: ToolCallRequestInfo,
  message: string,
  errorType: ToolErrorType = ToolErrorType.EXECUTION_FAILED,
): ToolCallResponseInfo {
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: { error: message },
        },
      },
    ],
    resultDisplay: message,
    error: new Error(message),
    errorType,
    executionStatus: 'not_started',
  };
}

export function markDuplicateProviderToolCallResponseSent(
  providerCallId: string,
  duplicateProviderToolCallResponseIds: Set<string>,
): void {
  duplicateProviderToolCallResponseIds.add(providerCallId);
}

/**
 * Finds the first tool call in `items` that must trip the repeated-duplicate
 * circuit breaker. `isReplayOfHandled` decides whether an item replays an
 * already-handled call (same provider id AND same (name, args) fingerprint
 * — see `isReplayOfHandledToolCall`); an id collision with different args is
 * not a replay and never trips the breaker. A replay trips it once a
 * synthetic duplicate response was already sent for its provider id, or when
 * the same handled id replays more than once within one batch.
 */
export function findRepeatedDuplicateProviderToolCall<T>(
  items: readonly T[],
  getProviderCallId: (item: T) => string | undefined,
  isReplayOfHandled: (item: T) => boolean,
  duplicateProviderToolCallResponseIds: ReadonlySet<string>,
): T | undefined {
  const repeatedProviderIds = new Map<string, number>();
  for (const item of items) {
    const providerCallId = getProviderCallId(item);
    if (!providerCallId || !isReplayOfHandled(item)) {
      continue;
    }
    repeatedProviderIds.set(
      providerCallId,
      (repeatedProviderIds.get(providerCallId) ?? 0) + 1,
    );
  }

  return items.find((item) => {
    const providerCallId = getProviderCallId(item);
    return (
      providerCallId !== undefined &&
      isReplayOfHandled(item) &&
      (duplicateProviderToolCallResponseIds.has(providerCallId) ||
        (repeatedProviderIds.get(providerCallId) ?? 0) > 1)
    );
  });
}

export interface ServerToolCallConfirmationDetails {
  request: ToolCallRequestInfo;
  details: ToolCallConfirmationDetails;
}

export type ServerLlmContentPart =
  | { text: string }
  | {
      inlineData: {
        data: string;
        mimeType: string;
        displayName?: string;
      };
    };

export type ServerLlmContentEvent = {
  type: LlmEventType.Content;
  value: string;
  /** Ordered display parts, present only when the chunk contains an image. */
  parts?: ServerLlmContentPart[];
};

export type ServerLlmThoughtEvent = {
  type: LlmEventType.Thought;
  value: ThoughtSummary;
  /** The chunk's thought text as the model sent it. */
  text?: string;
};

export type ServerLlmToolCallRequestEvent = {
  type: LlmEventType.ToolCallRequest;
  value: ToolCallRequestInfo;
  /** The function call the request was built from, as the stream sent it. */
  functionCall?: FunctionCall;
};

/** A tool call the model started streaming, before its arguments arrive. */
export type ServerLlmToolCallPreparationEvent = {
  type: LlmEventType.ToolCallPreparation;
  value: ToolCallPreparation;
};

export type ServerLlmToolCallResponseEvent = {
  type: LlmEventType.ToolCallResponse;
  value: ToolCallResponseInfo;
};

export type ServerLlmToolCallConfirmationEvent = {
  type: LlmEventType.ToolCallConfirmation;
  value: ServerToolCallConfirmationDetails;
};

export type ServerLlmUserCancelledEvent = {
  type: LlmEventType.UserCancelled;
};

export type ServerLlmErrorEvent = {
  type: LlmEventType.Error;
  value: LlmErrorEventValue;
};

export function isCompressionFailureStatus(
  status: CompressionStatus | null | undefined,
): boolean {
  return (
    status === CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT ||
    status === CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR ||
    status === CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY ||
    status === CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED ||
    status === CompressionStatus.COMPRESSION_FAILED_API_ERROR ||
    status === CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE
  );
}

/**
 * Why an auto-compaction fired. Drives the user-facing notice so a
 * screenshot-overflow trigger isn't mislabeled as "approached the token
 * limit", a 413-driven compaction isn't mislabeled as a token overflow
 * (#10380), and a repetitive-tool-calls recovery reports why it ran (#20673).
 * Undefined on NOOP / failure paths and for callers that don't set it.
 */
export type CompactionTriggerReason =
  | 'token_limit'
  | 'image_overflow'
  | 'payload_overflow'
  | 'repetitive_tool_calls'
  | 'stalled_tool_calls'
  | 'manual';

export interface ChatCompressionInfo {
  /** Synthetic prefix length; retained original operations follow it. */
  summaryPrefixLength?: number;
  originalTokenCount: number;
  newTokenCount: number;
  /**
   * Whether originalTokenCount came from a local estimate rather than an
   * API-reported prompt count. The two compression paths measure on
   * different scales (see #9309): /compress-fast anchors on the last
   * API-reported prompt count (system prompt + tools + history) while a
   * later /compress re-estimates history-only once the stored count is
   * estimate-derived, so UIs must not present the numbers as one chain.
   */
  originalTokenCountIsEstimated?: boolean;
  /** Whether newTokenCount ultimately came from a local estimate. */
  newTokenCountIsEstimated?: boolean;
  compressionStatus: CompressionStatus;
  triggerReason?: CompactionTriggerReason;
  hookBlockReason?: string;
  /** Set when the compaction model was swapped for the main model at runtime. */
  warning?: string;
  /**
   * Allowlisted diagnostic summary (e.g. `HTTP 429 (rate-limit)`, `ETIMEDOUT`)
   * when `compressionStatus === CompressionStatus.COMPRESSION_FAILED_API_ERROR`.
   * Derived via `toRetryDiagnostics` so raw provider bodies never reach UIs.
   */
  apiErrorDetail?: string;
}

export type ServerLlmChatCompressedEvent = {
  type: LlmEventType.ChatCompressed;
  value: ChatCompressionInfo | null;
};

export type ServerLlmMaxSessionTurnsEvent = {
  type: LlmEventType.MaxSessionTurns;
};

export type ServerLlmSessionTokenLimitExceededEvent = {
  type: LlmEventType.SessionTokenLimitExceeded;
  value: SessionTokenLimitExceededValue;
};

export type ServerLlmFinishedEvent = {
  type: LlmEventType.Finished;
  value: LlmFinishedEventValue;
};

export type ServerLlmLoopDetectedEvent = {
  type: LlmEventType.LoopDetected;
  // The loop type is optional so historical call sites that don't produce one
  // (tests, fixtures) stay valid. Real emissions in client.ts always populate
  // it so downstream consumers can surface a concrete reason to the user.
  value?: {
    loopType: LoopType;
  } & LoopStopDetail;
};

export type ServerLlmCitationEvent = {
  type: LlmEventType.Citation;
  value: string;
};

export type ServerLlmHookSystemMessageEvent = {
  type: LlmEventType.HookSystemMessage;
  value: string;
  isStopReason?: true;
};

export type ServerLlmGoalSettlementFailedEvent = {
  type: LlmEventType.GoalSettlementFailed;
  value: string;
};

export type ServerLlmUserPromptSubmitBlockedEvent = {
  type: LlmEventType.UserPromptSubmitBlocked;
  value: {
    reason: string;
    originalPrompt: string;
  };
};

export type ServerLlmStopHookLoopEvent = {
  type: LlmEventType.StopHookLoop;
  value: {
    iterationCount: number;
    reasons: string[];
    stopHookCount: number;
  };
};

export type ServerLlmGoalStateEvent = {
  type: LlmEventType.GoalState;
  value: GoalSnapshotV2;
  cause?: GoalStateCause;
};

// The original union type, now composed of the individual types
export type ServerLlmStreamEvent =
  | ServerLlmGoalStateEvent
  | ServerLlmChatCompressedEvent
  | ServerLlmCitationEvent
  | ServerLlmContentEvent
  | ServerLlmErrorEvent
  | ServerLlmFinishedEvent
  | ServerLlmGoalSettlementFailedEvent
  | ServerLlmHookSystemMessageEvent
  | ServerLlmUserPromptSubmitBlockedEvent
  | ServerLlmStopHookLoopEvent
  | ServerLlmLoopDetectedEvent
  | ServerLlmMaxSessionTurnsEvent
  | ServerLlmModelFallbackEvent
  | ServerLlmThoughtEvent
  | ServerLlmToolCallConfirmationEvent
  | ServerLlmToolCallPreparationEvent
  | ServerLlmToolCallRequestEvent
  | ServerLlmToolCallResponseEvent
  | ServerLlmUserCancelledEvent
  | ServerLlmSessionTokenLimitExceededEvent
  | ServerLlmRetryEvent;

/**
 * Whether a stream event restarts the current attempt from scratch: the
 * failed attempt's partial output is discarded and streamed again.
 */
export function isAttemptRestartEvent(event: ServerLlmStreamEvent): boolean {
  return (
    event.type === LlmEventType.Retry ||
    event.type === LlmEventType.ModelFallback
  );
}

/** @deprecated Use `ServerLlmRetryEvent`; retained until a future major release. */
export type ServerGeminiRetryEvent = ServerLlmRetryEvent;
/** @deprecated Use `ServerLlmModelFallbackEvent`; retained until a future major release. */
export type ServerGeminiModelFallbackEvent = ServerLlmModelFallbackEvent;
/** @deprecated Use `ServerLlmContentPart`; retained until a future major release. */
export type ServerGeminiContentPart = ServerLlmContentPart;
/** @deprecated Use `ServerLlmContentEvent`; retained until a future major release. */
export type ServerGeminiContentEvent = ServerLlmContentEvent;
/** @deprecated Use `ServerLlmThoughtEvent`; retained until a future major release. */
export type ServerGeminiThoughtEvent = ServerLlmThoughtEvent;
/** @deprecated Use `ServerLlmToolCallRequestEvent`; retained until a future major release. */
export type ServerGeminiToolCallRequestEvent = ServerLlmToolCallRequestEvent;
/** @deprecated Use `ServerLlmToolCallResponseEvent`; retained until a future major release. */
export type ServerGeminiToolCallResponseEvent = ServerLlmToolCallResponseEvent;
/** @deprecated Use `ServerLlmToolCallConfirmationEvent`; retained until a future major release. */
export type ServerGeminiToolCallConfirmationEvent =
  ServerLlmToolCallConfirmationEvent;
/** @deprecated Use `ServerLlmUserCancelledEvent`; retained until a future major release. */
export type ServerGeminiUserCancelledEvent = ServerLlmUserCancelledEvent;
/** @deprecated Use `ServerLlmErrorEvent`; retained until a future major release. */
export type ServerGeminiErrorEvent = ServerLlmErrorEvent;
/** @deprecated Use `ServerLlmChatCompressedEvent`; retained until a future major release. */
export type ServerGeminiChatCompressedEvent = ServerLlmChatCompressedEvent;
/** @deprecated Use `ServerLlmMaxSessionTurnsEvent`; retained until a future major release. */
export type ServerGeminiMaxSessionTurnsEvent = ServerLlmMaxSessionTurnsEvent;
/** @deprecated Use `ServerLlmSessionTokenLimitExceededEvent`; retained until a future major release. */
export type ServerGeminiSessionTokenLimitExceededEvent =
  ServerLlmSessionTokenLimitExceededEvent;
/** @deprecated Use `ServerLlmFinishedEvent`; retained until a future major release. */
export type ServerGeminiFinishedEvent = ServerLlmFinishedEvent;
/** @deprecated Use `ServerLlmLoopDetectedEvent`; retained until a future major release. */
export type ServerGeminiLoopDetectedEvent = ServerLlmLoopDetectedEvent;
/** @deprecated Use `ServerLlmCitationEvent`; retained until a future major release. */
export type ServerGeminiCitationEvent = ServerLlmCitationEvent;
/** @deprecated Use `ServerLlmHookSystemMessageEvent`; retained until a future major release. */
export type ServerGeminiHookSystemMessageEvent =
  ServerLlmHookSystemMessageEvent;
/** @deprecated Use `ServerLlmUserPromptSubmitBlockedEvent`; retained until a future major release. */
export type ServerGeminiUserPromptSubmitBlockedEvent =
  ServerLlmUserPromptSubmitBlockedEvent;
/** @deprecated Use `ServerLlmStopHookLoopEvent`; retained until a future major release. */
export type ServerGeminiStopHookLoopEvent = ServerLlmStopHookLoopEvent;
/** @deprecated Use `ServerLlmGoalStateEvent`; retained until a future major release. */
export type ServerGeminiGoalStateEvent = ServerLlmGoalStateEvent;
/** @deprecated Use `ServerLlmStreamEvent`; retained until a future major release. */
export type ServerGeminiStreamEvent = ServerLlmStreamEvent;

function getDisplayContentParts(
  response: GenerateContentResponse,
): ServerLlmContentPart[] {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const displayParts: ServerLlmContentPart[] = [];

  for (const part of parts) {
    if (part.thought) {
      continue;
    }
    if (typeof part.text === 'string' && part.text.length > 0) {
      displayParts.push({ text: part.text });
    }
    const inlineData = part.inlineData;
    if (
      inlineData?.mimeType?.trim().toLowerCase().startsWith('image/') &&
      typeof inlineData.data === 'string' &&
      inlineData.data.length > 0
    ) {
      displayParts.push({
        inlineData: {
          data: inlineData.data,
          mimeType: inlineData.mimeType,
          ...(typeof inlineData.displayName === 'string'
            ? { displayName: inlineData.displayName }
            : {}),
        },
      });
    }
  }

  return displayParts;
}

// A turn manages the agentic loop turn within the server context.
/** Options for one {@link Turn.run} a surface sends on its own `LlmChat`. */
export interface TurnRunOptions {
  /** The caller supplied only tool results before runtime context was added. */
  toolResultsOnly?: boolean;
  /** Request fields the round sends, such as its tools. */
  requestConfig?: Pick<GenerateContentConfig, 'tools' | 'maxOutputTokens'>;
  /**
   * Propagate request and stream errors unchanged, including rejections
   * caused by cancellation. If a stream event arrives with an aborted signal,
   * the turn yields `UserCancelled`.
   */
  throwErrors?: boolean;
  /** The stream is ready to iterate after send-time preparation. */
  onStreamReady?: () => void;
  /** Each chunk's parsed text and metadata, before yielding its events. */
  onChunk?: (chunk: {
    text: string;
    thoughtText: string;
    responseId?: string;
    usageMetadata?: GenerateContentResponseUsageMetadata;
  }) => void;
}

export class Turn {
  readonly pendingToolCalls: ToolCallRequestInfo[] = [];
  private pendingCitations = new Set<string>();
  finishReason: FinishReason | undefined = undefined;
  private currentResponseId?: string;
  private readonly goalContext?: GoalTurnPermit;

  constructor(
    private readonly chat: LlmChat,
    private readonly prompt_id: string,
    goalContext?: GoalTurnPermit,
    private readonly promptIdentity?: string,
    private readonly retractDeliveredOutputOnRetry?: boolean,
    private readonly onPreparedRequest?: LlmPreparedRequestCallback,
    private readonly yieldsToolCallPreparations?: boolean,
    private readonly suppressedHookContext?: string,
    private readonly onModelRequestDispatched?: () => void,
    private readonly isExplicitRetry?: boolean,
    private readonly isSessionTurn?: boolean,
    private readonly ledgerTurnKey?: string,
    private readonly retractToolCallsOnRetry?: boolean,
    private readonly deliveredNotificationTurn?: boolean,
    private readonly onChannelSample?: LlmChatSendOptions['onChannelSample'],
    private readonly reportAllHttpRetries?: boolean,
  ) {
    this.goalContext = goalContext ? { ...goalContext } : undefined;
  }
  // The run method yields simpler events suitable for server logic
  async *run(
    model: string,
    req: PartListUnion,
    signal: AbortSignal,
    prepared?: LlmPreparedRequest,
    runOptions?: TurnRunOptions,
  ): AsyncGenerator<ServerLlmStreamEvent> {
    try {
      // Note: This assumes `sendMessageStream` yields events like
      // { type: StreamEventType.RETRY } or { type: StreamEventType.CHUNK, value: GenerateContentResponse }
      // Membership in the model-availability ledger is decided by the sender
      // (LlmClient sets isSessionTurn for the live turn's own sends), not
      // inferred from "went through Turn": background rounds built on Turn
      // (turnModelRound) leave it unset. The remaining fields stay conditional.
      const sendOptions = {
        ...(runOptions?.toolResultsOnly ? { toolResultsOnly: true } : {}),
        ...(this.reportAllHttpRetries ? { reportAllHttpRetries: true } : {}),
        ...(this.isSessionTurn ? { isSessionTurn: true } : {}),
        ...(this.isSessionTurn && this.onChannelSample
          ? { onChannelSample: this.onChannelSample }
          : {}),
        ...(this.onPreparedRequest
          ? { onPreparedRequest: this.onPreparedRequest }
          : {}),
        ...(this.onModelRequestDispatched
          ? { onModelRequestDispatched: this.onModelRequestDispatched }
          : {}),
        ...(this.suppressedHookContext
          ? { suppressedHookContext: this.suppressedHookContext }
          : {}),
        ...(this.promptIdentity ? { promptId: this.promptIdentity } : {}),
        ...(this.retractDeliveredOutputOnRetry
          ? { retractDeliveredOutputOnRetry: true }
          : {}),
        ...(this.retractToolCallsOnRetry
          ? { retractToolCallsOnRetry: true }
          : {}),
        ...(this.isExplicitRetry ? { isExplicitRetry: true } : {}),
        ...(this.ledgerTurnKey ? { ledgerTurnKey: this.ledgerTurnKey } : {}),
        ...(this.deliveredNotificationTurn
          ? { deliveredNotificationTurn: true }
          : {}),
      };
      const responseStream = prepared
        ? await this.chat.sendPreparedMessageStream(
            prepared,
            this.prompt_id,
            signal,
            this.onPreparedRequest,
            this.isSessionTurn ? this.onChannelSample : undefined,
          )
        : await this.chat.sendMessageStream(
            model,
            {
              message: req,
              config: {
                abortSignal: signal,
                ...runOptions?.requestConfig,
              },
            },
            this.prompt_id,
            this.goalContext,
            sendOptions,
          );

      runOptions?.onStreamReady?.();
      const turnTiming = getActiveTurnTiming(this.prompt_id);
      const observedStream = turnTiming
        ? bindRetryWaitObserver(
            (event) => turnTiming.onRetryWait(event),
            responseStream,
          )
        : responseStream;
      for await (const streamEvent of observedStream) {
        if (signal?.aborted) {
          yield { type: LlmEventType.UserCancelled };
          return;
        }

        // Handle the new RETRY event: clear accumulated state from the
        // previous attempt to avoid duplicate tool calls and stale metadata.
        if (streamEvent.type === 'retry') {
          this.pendingToolCalls.length = 0;
          this.pendingCitations.clear();
          this.finishReason = undefined;
          yield {
            type: LlmEventType.Retry,
            retryInfo: streamEvent.retryInfo,
            retryDiagnostics: streamEvent.retryDiagnostics,
            isContinuation: streamEvent.isContinuation,
            ...(streamEvent.maxOutputTokensEscalated !== undefined
              ? {
                  maxOutputTokensEscalated:
                    streamEvent.maxOutputTokensEscalated,
                }
              : {}),
          };
          continue; // Skip to the next event in the stream
        }

        // Surface model fallback transitions from the chat stream as the
        // top-level ModelFallback event. The UI uses this to notify the user
        // that the system switched to a different model due to capacity issues.
        if (streamEvent.type === 'model_fallback') {
          // Clear accumulated state from the failed model's partial response
          this.pendingToolCalls.length = 0;
          this.pendingCitations.clear();
          this.finishReason = undefined;
          this.currentResponseId = undefined;
          yield {
            type: LlmEventType.ModelFallback,
            fromModel: streamEvent.info.fromModel,
            toModel: streamEvent.info.toModel,
            statusCode: streamEvent.info.statusCode,
            fallbackIndex: streamEvent.info.fallbackIndex,
          };
          continue;
        }

        // Surface auto-compaction that fired inside chat.sendMessageStream
        // as the top-level ChatCompressed event so existing UI handlers stay
        // connected. This bridge is the primary path for auto-compaction
        // events; manual /compress emits its own ChatCompressed in
        // LlmClient.tryCompressChat.
        if (streamEvent.type === 'compressed') {
          yield {
            type: LlmEventType.ChatCompressed,
            value: streamEvent.info,
          };
          continue;
        }

        // Assuming other events are chunks with a `value` property
        const resp = streamEvent.value as GenerateContentResponse;
        if (!resp) continue; // Skip if there's no response body

        // Track the current response ID for tool call correlation
        if (resp.responseId) {
          this.currentResponseId = resp.responseId;
        }
        const thoughtText = getThoughtText(resp);
        const thoughtSummary = getThoughtSummary(resp, thoughtText);
        const text = getResponseText(resp) ?? '';
        runOptions?.onChunk?.({
          text,
          thoughtText,
          responseId: resp.responseId,
          usageMetadata: resp.usageMetadata,
        });
        if (thoughtSummary) {
          turnTiming?.markMilestone('ttft');
          yield {
            type: LlmEventType.Thought,
            value: thoughtSummary,
            text: thoughtText,
          };
        }

        const displayParts = getDisplayContentParts(resp);
        const hasImage = displayParts.some((part) => 'inlineData' in part);
        if (text || hasImage) {
          turnTiming?.markMilestone('ttft');
          if (text.length > 0) {
            turnTiming?.markMilestone('firstVisibleText');
          }
          yield {
            type: LlmEventType.Content,
            value: text,
            ...(hasImage ? { parts: displayParts } : {}),
          };
        }

        if (this.yieldsToolCallPreparations) {
          for (const preparation of getToolCallPreparations(resp)) {
            turnTiming?.markMilestone('ttft');
            yield {
              type: LlmEventType.ToolCallPreparation,
              value: preparation,
            };
          }
        }

        // Handle function calls (requesting tool execution)
        const functionCalls = resp.functionCalls ?? [];
        for (const fnCall of functionCalls) {
          const event = this.handlePendingFunctionCall(fnCall);
          if (event) {
            turnTiming?.markMilestone('ttft');
            yield event;
          }
        }

        for (const citation of getCitations(resp)) {
          this.pendingCitations.add(citation);
        }

        // Check if response was truncated or stopped for various reasons
        const finishReason = resp.candidates?.[0]?.finishReason;
        const finishMessage = resp.candidates?.[0]?.finishMessage;

        // This is the key change: Only yield 'Finished' if there is a finishReason.
        if (finishReason) {
          // Mark pending tool calls so downstream can distinguish
          // truncation from real parameter errors.
          if (finishReason === FinishReason.MAX_TOKENS) {
            for (const tc of this.pendingToolCalls) {
              tc.wasOutputTruncated = true;
              // Record the budget numbers alongside the truncation mark so
              // the rejection can tell the model how large each part of a
              // split write should be (#16417). The limit is whatever the
              // send layer actually used — clamp, escalation, or user
              // override.
              const budget = outputBudgetAtTruncation(
                resp.usageMetadata,
                this.chat.getLastRequestMaxOutputTokens?.(),
              );
              if (budget) tc.outputBudgetAtTruncation = budget;
            }
          }

          if (this.pendingCitations.size > 0) {
            yield {
              type: LlmEventType.Citation,
              value: `Citations:\n${[...this.pendingCitations].sort().join('\n')}`,
            };
            this.pendingCitations.clear();
          }

          this.finishReason = finishReason;
          yield {
            type: LlmEventType.Finished,
            value: {
              reason: finishReason,
              usageMetadata: resp.usageMetadata,
              ...(finishMessage ? { finishMessage } : {}),
            },
          };
        }
      }
    } catch (e) {
      if (e instanceof LlmRequestPreparationError) throw e;
      if (runOptions?.throwErrors) throw e;
      if (signal.aborted) {
        yield { type: LlmEventType.UserCancelled };
        // Regular cancellation error, fail gracefully.
        return;
      }

      if (e instanceof StalledToolError) {
        yield {
          type: LlmEventType.LoopDetected,
          value: { loopType: LoopType.STALLED_TOOL_CALLS },
        };
        return;
      }
      const originalStatus = getErrorStatus(e);
      // Resolve against the raw caught error: toFriendlyError() below can
      // return a different Error that no longer carries the SDK's `.headers`,
      // and this is the last point where the request id is still reachable.
      const requestId = resolveApiErrorRequestId(e);
      const error = toFriendlyError(e);
      if (error instanceof UnauthorizedError) {
        throw error;
      }

      let contextForReport: Record<string, unknown>;
      try {
        contextForReport = buildApiErrorReportContext(this.chat, req);
      } catch (diagError) {
        contextForReport = {
          history: {
            error: 'failed to build diagnostic summary',
            cause:
              diagError instanceof Error
                ? { message: diagError.message, stack: diagError.stack }
                : String(diagError),
          },
          request: summarizeParts(normalizeRequestParts(req)),
        };
      }
      await reportError(
        error,
        'Error when talking to API',
        contextForReport,
        'Turn.run-sendMessageStream',
        { contextAlreadySummarized: true },
      );
      const subscriptionQuota = subscriptionQuotaFromError(e);
      const structuredError: StructuredError = {
        message: getErrorMessage(error),
        ...(subscriptionQuota ? { subscriptionQuota } : {}),
        status: getErrorStatus(error) ?? originalStatus,
        ...(requestId ? { requestId } : {}),
      };
      await this.chat.maybeIncludeSchemaDepthContext(structuredError);
      structuredErrorCauses.set(structuredError, e);
      yield { type: LlmEventType.Error, value: { error: structuredError } };
      return;
    }
  }

  private handlePendingFunctionCall(
    fnCall: FunctionCall,
  ): ServerLlmStreamEvent | null {
    const callId =
      fnCall.id ??
      `${fnCall.name}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const providerCallId = getProviderToolCallId(fnCall) ?? fnCall.id;
    const name = fnCall.name || 'undefined_tool_name';
    const args = (fnCall.args || {}) as Record<string, unknown>;

    const toolCallRequest: ToolCallRequestInfo = {
      callId,
      ...(providerCallId ? { providerCallId } : {}),
      name,
      args,
      isClientInitiated: false,
      prompt_id: this.prompt_id,
      response_id: this.currentResponseId,
      ...(toolCallArgumentsWereIncomplete(fnCall)
        ? { hadIncompleteArguments: true }
        : isFunctionCallStreamingReady(fnCall)
          ? { streamingReady: true }
          : {}),
      ...(this.goalContext ? { goalContext: { ...this.goalContext } } : {}),
    };

    this.pendingToolCalls.push(toolCallRequest);

    // Yield a request for the tool call, not the pending/confirming status
    return {
      type: LlmEventType.ToolCallRequest,
      value: toolCallRequest,
      functionCall: fnCall,
    };
  }
}

function getCitations(resp: GenerateContentResponse): string[] {
  return (resp.candidates?.[0]?.citationMetadata?.citations ?? [])
    .filter((citation) => citation.uri !== undefined)
    .map((citation) => {
      if (citation.title) {
        return `(${citation.title}) ${citation.uri}`;
      }
      return citation.uri!;
    });
}

/**
 * What a `MAX_TOKENS` cut spent of the output budget, from the response's
 * usage and the limit the send layer used. Undefined when either number was
 * not measured, so no caller can certify a budget from a missing value.
 *
 * Prefer total − prompt: Gemini-family providers report reasoning tokens
 * separately in thoughtsTokenCount, and the output-limit consumption
 * includes them. A bare candidatesTokenCount under-reports there and the
 * model would size its retry too large. Fall back to candidatesTokenCount
 * when total or prompt is missing, zero-coerced (OpenAI converters stamp
 * totalTokenCount unconditionally with `|| 0`), or non-finite. A MAX_TOKENS
 * cut always consumed output tokens, so both arms refuse to certify a budget
 * nothing was taken from — a zero or non-finite count is a coerced/missing
 * value, not a measurement (#16417 R1-1/R4-1).
 *
 * Shared by `Turn` and the subagent runtime, the two loops that mark a
 * truncated request (#17306), so both derive the same numbers.
 */
export function outputBudgetAtTruncation(
  usage: GenerateContentResponseUsageMetadata | undefined,
  limitTokens: number | undefined,
): { usedTokens: number; limitTokens: number } | undefined {
  const total = usage?.totalTokenCount;
  const prompt = usage?.promptTokenCount;
  const candidates = usage?.candidatesTokenCount;
  const usedTokens =
    total !== undefined &&
    prompt !== undefined &&
    Number.isFinite(total) &&
    Number.isFinite(prompt) &&
    total > prompt
      ? total - prompt
      : candidates !== undefined &&
          Number.isFinite(candidates) &&
          candidates > 0
        ? candidates
        : undefined;
  return usedTokens !== undefined && limitTokens !== undefined
    ? { usedTokens, limitTokens }
    : undefined;
}

/**
 * The sentence a truncation rejection adds when the cut's budget is known:
 * what the response spent of the output limit and, only when the usage
 * corroborates the cut (used ≥ half the limit), the advice to size each part
 * of a split write. A provider can cut far below the configured ceiling
 * (#16417's own DeepSeek case: cut near 3K against a 64K ceiling), and
 * telling the model to size parts "well under 64K" when 95% of that budget
 * was never spent licenses a retry an order of magnitude too large
 * (#16417 R1-2). Empty for an unknown budget.
 *
 * Appended by the scheduler to its rejection of a truncated request (#17306).
 */
export function truncationBudgetNote(
  budget: { usedTokens: number; limitTokens: number } | undefined,
): string {
  if (!budget) return '';
  const usageCorroboratesCut = budget.usedTokens >= budget.limitTokens / 2;
  return (
    ` This response used ${budget.usedTokens} of the ` +
    `${budget.limitTokens}-token output limit.` +
    (usageCorroboratesCut
      ? ` No single response can carry the whole file — size ` +
        `each part well under that limit.`
      : '')
  );
}
