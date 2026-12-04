/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  attachToolOutputProvenance,
  getToolOutputProvenance,
  measureToolOutput,
  type ToolOutputProvenance,
} from '../tools/tool-output-size.js';
import { logToolResultSize } from '../telemetry/loggers.js';
import { ToolResultSizeEvent } from '../telemetry/types.js';
import { createHash } from 'node:crypto';
import { AuthType } from '../utils/auth-type.js';
import { isResponsesReasoningSignature } from '../utils/thoughtUtils.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '../qwen/subscription-errors.js';

// DISCLAIMER: This is a copied version of https://github.com/googleapis/js-genai/blob/main/src/chats.ts with the intention of working around a key bug
// where function responses are not treated as "valid" responses: https://b.corp.google.com/issues/420354090

import type {
  GenerateContentResponse,
  Content,
  GenerateContentConfig,
  FunctionCall,
  SendMessageParameters,
  Part,
  Tool,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { isDeepStrictEqual } from 'node:util';
import { createUserContent, FinishReason } from './genai-compat.js';
import {
  finalizeToolResponses,
  enforceFunctionResponseBudget,
  minimumFunctionResponseContent,
  isBudgetShrinkablePart,
} from '../tools/tool-response-finalizer.js';
import {
  retryWithBackoff,
  isUnattendedMode,
  type HeartbeatInfo,
} from '../utils/retry.js';
import { beginRetryWait } from '../utils/retry-wait.js';
import { movePromptContextAheadOfUserText } from './prompt-context-order.js';
import {
  appendPermissionContext,
  findLatestPermissionContext,
  getPermissionContextSnapshot,
  PERMISSION_CONTEXT_METADATA,
} from './permission-context.js';
import {
  isQuotaExhaustedError,
  formatQuotaExhaustedMessage,
} from '../utils/quotaErrorDetection.js';
import { getErrorStatus, isAbortError } from '../utils/errors.js';
import { unescapePath } from '../utils/paths.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  containsXmlToolCalls,
  tryRecoverXmlToolCalls,
} from './xml-tool-call-fallback.js';
import { parseAndFormatApiError } from '../utils/errorParsing.js';
import {
  getRateLimitErrorDetails,
  getRateLimitRetryDelayMs,
  isRateLimitError,
  type RetryInfo,
} from '../utils/rateLimit.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import {
  getResponsesMessage,
  sameResponsesMessage,
} from '../utils/responses-message.js';
import {
  classifyRetryError,
  isFallbackEligible,
  isRetryableUpstreamError,
  toRetryDiagnostics,
  type RetryDiagnostics,
  type RetryErrorClassificationContext,
} from '../utils/retryErrorClassification.js';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  InputModalities,
  PromptCacheSharingParameters,
} from './contentGenerator.js';
import type { ResolvedGeneratorForModel } from './baseLlmClient.js';
import { getSystemPromptModel } from './request-model.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';
import {
  clampOutputTokensToWindow,
  defaultOutputCeiling,
  DEFAULT_TOKEN_LIMIT,
  OUTPUT_TOKEN_CEILING,
  parsePositiveIntegerEnvValue,
} from './tokenLimits.js';
import { hasCycleInSchema } from '../tools/tools.js';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { clearLoadedSkillTracking } from '../tools/skill-utils.js';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES } from '../tools/exitPlanMode.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  appendAutoMemoryContext,
  appendAutoMemorySnapshot,
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
  withoutAutoMemorySnapshots,
} from '../memory/request-context.js';
import {
  completedToolCallBoundary,
  recoveryHistoryBoundary,
  effectiveHistoryEnd,
} from './turn-interruption.js';
import { STRUCTURED_OUTPUT_REDACTED_ARGS } from '../tools/syntheticOutput.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
} from '../tools/tool-output-recovery.js';
import type { StructuredError } from './turn.js';
import {
  logContentRetry,
  logContentRetryFailure,
  logApiRetry,
  logChatCompression,
} from '../telemetry/loggers.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import {
  type ChatRecordingService,
  type ChatCompressionRecordPayload,
} from '../services/chatRecordingService.js';
import { withoutCompactionTranscriptHint } from '../services/compaction-transcript-hint.js';
import {
  ChatCompressionService,
  computeThresholds,
  MAX_CONSECUTIVE_FAILURES,
  type CompactTrigger,
} from '../services/chatCompressionService.js';
import { acquireSleepInhibitor } from '../services/sleepInhibitor.js';
import {
  getFunctionResponseParts,
  resolveCompactionTuning,
  resolveSlimmingConfig,
  slimCompactionInput,
  TOKEN_TO_CHAR_RATIO,
} from '../services/compactionInputSlimming.js';
import {
  InMemoryImagePayloadStore,
  buildReattachParts,
  countAllInlineImages,
  hasImagePayloadReferences,
  replaceImagePayloadsInPlace,
} from '../services/image-payload-references.js';
import {
  CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  estimateContentTokens,
  estimatePromptTokens,
  getUsageOutputTokenCountForPromptEstimate,
} from '../services/tokenEstimation.js';
import { hasResumeTokenCountsUsage } from '../services/session-resume-token-counts.js';
import {
  deferTextAttachments,
  TEXT_ATTACHMENT_METADATA,
} from '../services/text-attachment-context.js';
import {
  microcompactHistory,
  getFunctionCallIdentity,
  FILE_PATH_TOOLS,
  type MicrocompactMeta,
} from '../services/microcompaction/microcompact.js';
import {
  ContentRetryEvent,
  ContentRetryFailureEvent,
  ApiRetryEvent,
  makeChatCompressionEvent,
} from '../telemetry/types.js';
import type { UiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  createUserPromptSubmitContextPart,
  hasUserPromptSubmitContext,
} from '../hooks/user-prompt-submit-context.js';
import {
  type ChatCompressionInfo,
  CompressionStatus,
  isCompressionFailureStatus,
  TOOL_LOOP_SKIPPED_MESSAGE,
  TOOL_LOOP_SKIPPED_METADATA,
} from './turn.js';
import { getContextLengthExceededInfo } from '../utils/contextLengthError.js';
import {
  getRequestPayloadTooLargeInfo,
  REQUEST_PAYLOAD_TOO_LARGE_NOOP_MESSAGE,
  REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE,
} from '../utils/request-payload-error.js';
import {
  getStartupContextLength,
  markCompressedHistory,
  isSystemReminderContent,
  projectBundledGeneratedUiSkill,
} from './environmentContext.js';
import type { SessionStartSource } from '../hooks/types.js';
import {
  getCustomSystemPrompt,
  getManualPlanExitSystemReminder,
  QWEN4_MAX_PLAIN_LANGUAGE_GUIDANCE,
} from './prompts.js';
import {
  isFlushedToolCallPark,
  isRetryableStatuslessUpstreamError,
  isRetryableStreamTransportError,
} from './stream-transport-retry.js';
import { StreamInactivityTimeoutError } from './stream-guards.js';
import {
  collectToolCallIdsFromHistory,
  getFunctionCallFingerprint,
  normalizeModelToolCallIds,
  PROVIDER_TOOL_CALL_ID_METADATA,
  reserveModelToolCallId,
} from './toolCallIdUtils.js';
import {
  getToolCallPreparations,
  setToolCallPreparations,
} from './tool-call-preparation.js';
import { InvalidStreamError } from './invalid-stream-error.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import {
  markApiHistoryPrompt,
  getApiHistoryPromptId,
  cloneApiHistory,
} from '../services/session-api-history.js';
import { isAgentEnvelopeContent } from '../agents/session-agents/envelope.js';
import {
  clearApiHistoryDirectoryContext,
  isApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';

export { InvalidStreamError };

const debugLogger = createDebugLogger('QWEN_CODE_CHAT');
// Gemini can emit this filler after tool results; filtering and validation
// must stay in sync.
const GEMINI_EMPTY_CONTENT_PLACEHOLDER = '(empty content)';

/**
 * Finish reasons that positively mean the model's answer is closed: a
 * completed or definitively blocked response leaves nothing a continuation
 * could resume. Deliberately a deny-list, never an allow-list — values that
 * carry no completeness information (converter fall-throughs such as
 * FINISH_REASON_UNSPECIFIED, or enum members a future @google/genai version
 * adds) must fail open to continuable.
 */
const CLOSED_FINISH_REASONS: ReadonlySet<string> = new Set([
  FinishReason.STOP,
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
]);

function hasCandidateOutput(response: GenerateContentResponse): boolean {
  return Boolean(
    response.candidates?.some(
      (candidate) =>
        Boolean(candidate.finishReason) ||
        (candidate.content?.parts?.length ?? 0) > 0,
    ),
  );
}

/**
 * True when the chunk carries model output beyond ephemeral reasoning:
 * any candidate part without the `thought` flag (text, functionCall,
 * inlineData, …). What makes a replay after thinking-only output safe
 * is NOT that thought parts stay out of history — the successful
 * attempt's thoughts are recorded there. It is that a failed attempt
 * that produced only thought parts persists nothing: error-path
 * persistence requires a delivered functionCall, which the replay
 * gate excludes. `popPendingPartialAssistantTurn()` before the retry
 * is defense in depth — it has nothing to pop on this path today, but
 * keeps the replay safe if that persistence policy ever widens. The
 * transport stream retry gate relies on this distinction (#7832).
 */
function hasNonThoughtCandidateParts(
  response: GenerateContentResponse,
): boolean {
  return Boolean(
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some(
        (part) => !part.thought && Object.keys(part).length > 0,
      ),
    ),
  );
}

function hasVisibleNonToolCandidateParts(
  response: GenerateContentResponse,
): boolean {
  return Boolean(
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some((part) => {
        if (part.thought || part.functionCall) return false;
        return Boolean(
          (typeof part.text === 'string' && part.text.length > 0) ||
            part.inlineData ||
            part.fileData ||
            part.executableCode ||
            part.codeExecutionResult,
        );
      }),
    ),
  );
}

function syncFunctionCallsField(
  response: GenerateContentResponse,
  parts: readonly Part[],
): void {
  const functionCalls = parts
    .map((part) => part.functionCall)
    .filter((call): call is FunctionCall => Boolean(call));
  const value = functionCalls.length > 0 ? functionCalls : undefined;

  let owner: object | null = response;
  let descriptor: PropertyDescriptor | undefined;
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, 'functionCalls');
    owner = Object.getPrototypeOf(owner);
  }

  if (descriptor?.set) {
    (
      response as GenerateContentResponse & { functionCalls?: FunctionCall[] }
    ).functionCalls = value;
    return;
  }

  if (!descriptor || descriptor.writable || descriptor.get) {
    Object.defineProperty(response, 'functionCalls', {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
}

/**
 * Resolves legacy tool-name aliases via the shared `canonicalToolName` so
 * the load-side plan redaction keeps matching sessions recorded under a
 * pre-migration name, in lockstep with the write-side scheduler.
 */
function canonicalPlanToolName(toolName: string | undefined): string {
  if (!toolName) return '';
  return canonicalToolName(toolName);
}

/**
 * Single source of the pointer text that replaces an approved plan's
 * `functionCall.args.plan` (#6237). Shared by the tool scheduler's
 * post-approval rewrite and the load-side pass below so the two surfaces
 * cannot drift.
 */
export function approvedPlanRedactionText(planPath: string): string {
  return (
    `[Plan approved and saved to ${planPath}. The plan text was ` +
    `removed from the conversation after approval; read that ` +
    `file if you need to consult it again.]`
  );
}

/**
 * Pure history-wide variant of the approved-plan redaction: rewrites the
 * `plan` argument of every `exit_plan_mode` `functionCall` whose paired
 * `functionResponse` carries an approval `llmContent` AND whose plan text
 * equals `savedPlanContent` (the current on-disk plan file). Returns a new
 * array when anything changed, or null when the history is untouched.
 *
 * Exported for tests; production callers go through
 * `LlmChat.setHistory` / the constructor.
 */
export function redactApprovedPlansInHistory(
  history: Content[],
  savedPlanContent: string,
  planPath: string,
): Content[] | null {
  const approved = new Set<string>();
  for (const entry of history) {
    if (!entry?.parts) continue;
    for (const part of entry.parts) {
      const fr = part.functionResponse;
      if (
        !fr?.id ||
        canonicalPlanToolName(fr.name) !== ToolNames.EXIT_PLAN_MODE
      )
        continue;
      const output = (fr.response as { output?: unknown } | undefined)?.[
        'output'
      ];
      if (
        typeof output === 'string' &&
        PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES.some((prefix) =>
          output.startsWith(prefix),
        )
      ) {
        approved.add(fr.id);
      }
    }
  }
  if (approved.size === 0) return null;

  let changed = false;
  const out = history.map((entry) => {
    if (entry?.role !== 'model' || !entry.parts) return entry;
    let entryChanged = false;
    const parts = entry.parts.map((part) => {
      const fc = part.functionCall;
      if (
        !fc?.id ||
        canonicalPlanToolName(fc.name) !== ToolNames.EXIT_PLAN_MODE
      )
        return part;
      if (!approved.has(fc.id)) return part;
      if ((fc.args ?? {})['plan'] !== savedPlanContent) return part;
      entryChanged = true;
      return {
        ...part,
        functionCall: {
          ...fc,
          args: { ...fc.args, plan: approvedPlanRedactionText(planPath) },
        },
      };
    });
    if (!entryChanged) return entry;
    changed = true;
    return { ...entry, parts };
  });
  return changed ? out : null;
}

/**
 * Replaces the args on a `structured_output` `functionCall` with the
 * same `__redacted` placeholder used by `ToolCallEvent` telemetry
 * (`packages/core/src/telemetry/types.ts`).
 *
 * The chat-recording JSONL (`<projectDir>/chats/<sessionId>.jsonl`)
 * persists assistant turns to disk and re-feeds them on
 * `--continue` / `--resume`. For `--json-schema` runs the tool args
 * ARE the user's structured payload — already emitted on stdout via
 * `result` / `structured_result`. Recording them verbatim here would
 * mean the same payload (and every validation-failure retry along the
 * way) sits on disk indefinitely, contradicting the privacy contract
 * documented next to the telemetry redaction. Mirror the placeholder
 * here so the chat-recording surface matches.
 *
 * Non-`structured_output` `functionCall`s pass through untouched.
 *
 * Exported for tests; callers should prefer the inline use inside
 * `recordAssistantTurn` invocation below.
 */
export function redactStructuredOutputArgsForRecording(part: Part): {
  functionCall: NonNullable<Part['functionCall']>;
  thoughtSignature?: string;
  partMetadata?: Part['partMetadata'];
} | null {
  if (!part.functionCall) return null;
  const functionCall =
    part.functionCall.name === ToolNames.STRUCTURED_OUTPUT
      ? { ...part.functionCall, args: { ...STRUCTURED_OUTPUT_REDACTED_ARGS } }
      : part.functionCall;
  const providerId = part.partMetadata?.[PROVIDER_TOOL_CALL_ID_METADATA];
  return {
    functionCall,
    ...(part.thoughtSignature !== undefined
      ? { thoughtSignature: part.thoughtSignature }
      : {}),
    ...(typeof providerId === 'string'
      ? { partMetadata: { [PROVIDER_TOOL_CALL_ID_METADATA]: providerId } }
      : {}),
  };
}

/**
 * Copy a surviving history turn into its durable record while applying the
 * same structured-output redaction as the ordinary recording path.
 */
function buildRecordMessageFromHistoryParts(parts: Part[]): Part[] {
  return parts.map((part) =>
    part.functionCall
      ? redactStructuredOutputArgsForRecording(part)!
      : { ...part },
  );
}

/**
 * Last-wins `candidates[0]` finish-reason derivation, shared by the outer
 * send loop, both recovery continuation streams, and
 * `processStreamResponse`'s record-deferral decision. All four callers must
 * agree on whether a stream ended in MAX_TOKENS — a divergent copy would let
 * the record-deferral decision disagree with the recovery-entry decision and
 * strand or duplicate a JSONL record.
 */
function firstCandidateFinishReason(
  chunk: GenerateContentResponse | undefined,
): FinishReason | undefined {
  return chunk?.candidates?.[0]?.finishReason;
}

function consolidateModelResponseParts(allModelParts: Part[]): Part[] {
  // A turn can legitimately contain multiple distinct reasoning episodes
  // separated by tool calls (Anthropic interleaved thinking, OpenAI
  // Responses reasoning items on parallel function calls). Each episode
  // must keep its own signature and its own position relative to the
  // tool calls it preceded -- merging every thought-flagged part into one
  // blob and keeping only the first signature silently discards every
  // other episode's replayable payload and destroys the interleaving.
  //
  // Both wires terminate an episode with a text-less, signature-only
  // chunk (anthropicContentGenerator.ts's signature_delta handling;
  // responses-converter.ts's output_item.done for a reasoning item), so a
  // thought part carrying fresh non-empty text while the open episode
  // already has both accumulated text and a signature can only be the
  // start of a new episode -- no legitimate continuation of the same
  // episode reintroduces text after its signature is set. The
  // `openEpisodeText.length > 0` guard additionally protects against a
  // non-compliant proxy emitting a signature before any thinking text for
  // its episode. Signature fragments are concatenated (not "first seen")
  // because a long signature can legitimately arrive split across
  // multiple signature_delta events.
  //
  // Known limitation: two back-to-back thought parts with NO signature at
  // all and no intervening non-thought part still merge into one episode
  // -- neither boundary condition above can fire without a signature to
  // test. This is consistent with both wires' documented invariant that
  // every episode ends in a signature-only chunk; it is not reachable via
  // Anthropic interleaved thinking or OpenAI Responses reasoning items as
  // implemented, but would misattribute text across episodes if a
  // non-compliant proxy ever dropped a signature entirely.
  //
  // Responses emits one complete JSON {id, encrypted_content} payload at
  // output_item.done. Close that episode immediately, even without summary
  // text; unlike Anthropic signature_delta fragments, it must never be
  // concatenated with the next reasoning item's payload.
  const consolidatedHistoryParts: Part[] = [];
  let openEpisodeText = '';
  let openEpisodeSignature = '';
  let hasOpenEpisode = false;

  const flushThoughtEpisode = () => {
    if (!hasOpenEpisode) return;
    const text = openEpisodeText;
    // A signature-only episode (no text) is kept, not dropped: it is
    // still potentially replayable per Anthropic's spec, and this is
    // the ACTIVE (latest) turn's thinking, which must replay byte-exact
    // -- unlike converter.ts's dropEmptyTextThinkingBlocks, which drops
    // this same empty-text shape but only from non-latest turns, where
    // the rationale is that prior-turn thinking is disposable, not that
    // an empty-text signed block is inherently invalid.
    if (text.trim() !== '' || openEpisodeSignature !== '') {
      const episodePart: Part = { text, thought: true };
      if (openEpisodeSignature) {
        episodePart.thoughtSignature = openEpisodeSignature;
      }
      consolidatedHistoryParts.push(episodePart);
    }
    openEpisodeText = '';
    openEpisodeSignature = '';
    hasOpenEpisode = false;
  };

  for (const part of allModelParts) {
    if (part.thought) {
      const partText = typeof part.text === 'string' ? part.text : '';
      if (
        hasOpenEpisode &&
        partText !== '' &&
        openEpisodeText.length > 0 &&
        openEpisodeSignature !== ''
      ) {
        flushThoughtEpisode();
      }
      hasOpenEpisode = true;
      openEpisodeText += partText;
      if (part.thoughtSignature) {
        openEpisodeSignature += part.thoughtSignature;
        if (isResponsesReasoningSignature(part.thoughtSignature)) {
          flushThoughtEpisode();
        }
      }
      continue;
    }
    flushThoughtEpisode();
    const lastPart =
      consolidatedHistoryParts[consolidatedHistoryParts.length - 1];
    if (
      lastPart?.text &&
      isValidNonThoughtTextPart(lastPart) &&
      sameResponsesMessage(lastPart, part) &&
      isValidNonThoughtTextPart(part)
    ) {
      lastPart.text += part.text;
    } else if (isValidContentPart(part)) {
      consolidatedHistoryParts.push(part);
    }
  }
  flushThoughtEpisode();

  return consolidatedHistoryParts;
}

function shouldStopAfterHardRescue(
  shouldForceFromHard: boolean,
  hardLimit: number,
  localPromptTokensAfterCompression: number,
): boolean {
  return shouldForceFromHard && localPromptTokensAfterCompression >= hardLimit;
}

function getHardRescueFailureMessage(
  effectiveTokens: number,
  hardLimit: number,
  compressionInfo: ChatCompressionInfo,
  localPromptTokensAfterCompression: number,
): string {
  const compressionStatus =
    CompressionStatus[compressionInfo.compressionStatus] ??
    String(compressionInfo.compressionStatus);
  const tokenCount =
    compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
      ? Math.max(
          compressionInfo.newTokenCount,
          localPromptTokensAfterCompression,
        )
      : Math.max(effectiveTokens, localPromptTokensAfterCompression);
  return (
    `Context is too large to send safely after automatic compression. ` +
    `Estimated prompt tokens: ${tokenCount}; hard limit: ${hardLimit}; ` +
    `compression status: ${compressionStatus}. ` +
    `Start a new session or reduce the resumed history before continuing.`
  );
}

/**
 * Defensive coercion for API-reported token counts.
 *
 * Hostile providers (broken upstream, OpenAI-compat proxy returning
 * `null`/`NaN`, misconfigured override) can yield non-finite or negative
 * token counts on `usageMetadata`. This function coerces the four fields that
 * feed the compaction gate, its cache-hit telemetry, or OTel spans —
 * `promptTokenCount`, `totalTokenCount`, `candidatesTokenCount`, and
 * `cachedContentTokenCount`. Letting hostile values
 * flow into the compaction gate arithmetic is catastrophic:
 *
 * - `lastPromptTokenCount + NaN >= hard` is always false → hard-rescue is
 *   silently disabled, eventually OOMing the V8 heap.
 * - `Infinity >= hard` is always true → hard-rescue fires on every send.
 *
 * Coercing unknown / negative / non-finite to `0` keeps the gate well-defined
 * and is a no-op for any provider returning sane values.
 *
 * `Number.isFinite(-1)` is `true`, so the explicit `>= 0` check is required
 * in addition to `isFinite`.
 */
function coerceUsageCount(value: unknown, field?: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (value != null && field) {
    debugLogger.warn(
      `coerceUsageCount: hostile ${field}=${String(value)}, coercing to 0`,
    );
  }
  return 0;
}

function coerceUsageMetadata(
  usage: GenerateContentResponseUsageMetadata,
): GenerateContentResponseUsageMetadata {
  return {
    ...usage,
    ...(usage.promptTokenCount !== undefined
      ? {
          promptTokenCount: coerceUsageCount(
            usage.promptTokenCount,
            'promptTokenCount',
          ),
        }
      : {}),
    ...(usage.totalTokenCount !== undefined
      ? {
          totalTokenCount: coerceUsageCount(
            usage.totalTokenCount,
            'totalTokenCount',
          ),
        }
      : {}),
    ...(usage.candidatesTokenCount !== undefined
      ? {
          candidatesTokenCount: coerceUsageCount(
            usage.candidatesTokenCount,
            'candidatesTokenCount',
          ),
        }
      : {}),
    ...(usage.cachedContentTokenCount !== undefined
      ? {
          cachedContentTokenCount: coerceUsageCount(
            usage.cachedContentTokenCount,
            'cachedContentTokenCount',
          ),
        }
      : {}),
    ...(usage.thoughtsTokenCount !== undefined
      ? {
          thoughtsTokenCount: coerceUsageCount(
            usage.thoughtsTokenCount,
            'thoughtsTokenCount',
          ),
        }
      : {}),
  };
}

export enum StreamEventType {
  /** A regular content chunk from the API. */
  CHUNK = 'chunk',
  /** A signal that a retry is about to happen. The UI should discard any partial
   * content from the attempt that just failed. */
  RETRY = 'retry',
  /** Emitted once at the start of the stream when an automatic compression
   * pass succeeded. Carries the compression result so callers (the main
   * agent UI, subagent loop) can surface it without each call site running
   * its own compaction step. */
  COMPRESSED = 'compressed',
  /** Emitted when the primary model (or a prior fallback) exhausted its retry
   * budget on a capacity/availability error and the system is switching to the
   * next fallback model. The UI should discard partial content and display a
   * notification about the model switch. */
  MODEL_FALLBACK = 'model_fallback',
}

/** Information about a model fallback transition. */
export interface ModelFallbackInfo {
  /** The model that exhausted its retry budget. */
  fromModel: string;
  /** The model the system is switching to. */
  toModel: string;
  /** HTTP status code that triggered the fallback (e.g. 429, 503, 529). */
  statusCode?: number;
  /** 1-based index of the fallback in the configured fallback chain. */
  fallbackIndex: number;
}

export type StreamEvent =
  | { type: StreamEventType.CHUNK; value: GenerateContentResponse }
  | {
      type: StreamEventType.RETRY;
      retryInfo?: RetryInfo;
      /** Allowlisted scalar classification for headless/operator diagnostics.
       * Present only on retry decisions that otherwise surface no reason. */
      retryDiagnostics?: RetryDiagnostics;
      /** When true, the retry is a continuation (recovery) rather than a
       *  fresh restart (escalation). The UI should keep the accumulated text
       *  buffer so the continuation appends to it. */
      isContinuation?: boolean;
      /** Set when the retry raised the automatic max output token limit. */
      maxOutputTokensEscalated?: number;
    }
  | { type: StreamEventType.COMPRESSED; info: ChatCompressionInfo }
  | { type: StreamEventType.MODEL_FALLBACK; info: ModelFallbackInfo };

export interface LlmPreparedRequest {
  request: {
    model: string;
    contents: Content[];
    config: Omit<GenerateContentConfig, 'abortSignal' | 'httpOptions'>;
  };
  history: Content[];
  contextPrefixLength?: number;
  completedToolCallIds: string[];
  routeSelector: string;
  providerPin: string;
  promptTokensForClamp: number;
  allowPersistentRetry?: boolean;
}
export type LlmPreparedRequestCallback = ((
  prepared: LlmPreparedRequest,
  captureUnsupported?: boolean,
) => Promise<void>) & {
  /** Over-budget requests are borrowed views and must not be retained. */
  maxSnapshotBytes?: number;
};
export class LlmRequestPreparationError extends Error {
  constructor(cause: unknown) {
    super('Model request durability preparation failed.', { cause });
  }
}
export function llmPreparedProviderPin(
  config: ContentGeneratorConfig | undefined,
): string {
  const fields = [
    'model',
    'baseUrl',
    'customHeaders',
    'proxy',
    'vertexai',
    'authType',
    'samplingParams',
    'reasoning',
    'reasoningSnapshot',
    'reasoningRouteBaseUrl',
    'thinkingMandatory',
    'extra_body',
    'modalities',
    'imageDetail',
    'schemaCompliance',
    'contextWindowSize',
    'splitToolMedia',
    'toolResultContentFormat',
    'enableCacheControl',
    'enableRequestMetadata',
    'forceGlobalCacheScope',
    'cacheRetention',
    'cacheRetentionByBlock',
  ] satisfies Array<keyof ContentGeneratorConfig>;
  const pin = Object.fromEntries(fields.map((key) => [key, config?.[key]]));
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, stable(child)]),
          )
        : value;
  return createHash('sha256')
    .update(
      JSON.stringify(stable({ adapter: 'qwen-code-generator/1', ...pin })),
    )
    .digest('hex');
}

export interface LlmChatSendOptions {
  onPreparedRequest?: LlmPreparedRequestCallback;
  onModelRequestDispatched?: () => void;
  preparedRequest?: LlmPreparedRequest;
  /** Skip only the configured model fallback chain for this request. */
  disableModelFallbacks?: boolean;
  /**
   * This send is an explicit user Retry. The model-availability ledger treats
   * it as a turn boundary so a retry re-probes fallbacks the failed attempt
   * consumed, instead of inheriting their skipped state.
   */
  isExplicitRetry?: boolean;
  /**
   * This send belongs to the session's interactive turn flow (a user question,
   * an explicit Retry, or a continuation driven by `LlmClient`/`Turn`). Only
   * such sends participate in the model-availability ledger. Background
   * operations (subagents, forked queries, speculation, side queries,
   * suggestions) share the session `Config` but leave this unset, so they
   * neither rotate the live turn's key nor read or write its marks.
   */
  isSessionTurn?: boolean;
  /**
   * Stable turn key for the model-availability ledger, for surfaces whose
   * per-send `prompt_id` is a continuation rewrite of the turn's identity
   * (ACP mid-turn automatic-continuation suffixes). Defaults to the send's
   * `prompt_id`. Only the ledger key is normalized; `prompt_id` keeps its
   * load-bearing prompt identity.
   */
  ledgerTurnKey?: string;
  /** Internal identity for the user prompt added to model history. */
  promptId?: string;
  /**
   * The consumer retracts already-delivered output when a retry restarts, so
   * a cut that already delivered content replays the original request instead
   * of asking the model to continue from it. The Hosted Harness sets this:
   * its deltas are published durably, and a continuation answered with a
   * fresh full answer would glue the retracted attempt's prefix onto the
   * public transcript (#13319).
   */
  retractDeliveredOutputOnRetry?: boolean;
  /**
   * The consumer buffers streamed `functionCall` parts until end-of-stream and
   * discards them on `StreamEventType.RETRY`, so a cut that yielded only
   * thinking and unexecuted tool calls (no visible output) can replay cleanly.
   */
  retractToolCallsOnRetry?: boolean;
  /**
   * A `UserPromptSubmit` block suppressed as already delivered. Compression
   * can drop the history entry holding its only copy inside this same send,
   * so it is re-appended when the send compacts.
   */
  suppressedHookContext?: string;
}

export interface DispatchedLlmRequest {
  readonly model: string;
  readonly generationConfig: GenerateContentConfig;
  readonly runtimeView?: RuntimeContentGeneratorView;
}

export type ChatCompressionObserver = (
  payload: ChatCompressionRecordPayload,
) => Promise<void>;
export interface ChatCompressionObserverOptions {
  restoreRecentFiles?: boolean;
}

/** @deprecated Use `LlmChatSendOptions`; retained until a future major release. */
export type GeminiChatSendOptions = LlmChatSendOptions;

function hasDisplayableStreamOutput(
  response: GenerateContentResponse,
): boolean {
  const candidate = response.candidates?.[0];
  return (
    candidate?.content?.parts?.some(
      (part) =>
        !part.thought &&
        (Boolean(part.text?.trim()) ||
          Object.keys(part).some(
            (key) =>
              key !== 'text' &&
              key !== 'thought' &&
              key !== 'thoughtSignature' &&
              key !== 'partMetadata',
          )),
    ) === true ||
    candidate?.citationMetadata?.citations?.some(
      (citation) => citation.uri !== undefined,
    ) === true
  );
}

/**
 * Symbol key under which `sendMessageStream` publishes this send's
 * acceptance snapshot on the caller's request-parts array immediately
 * before pushing it into history (array requests only; string requests
 * cannot carry it — and cannot carry a steer/teammate settlement carrier
 * either). A caller settling an attached carrier compares the global
 * user-content push counter against THIS snapshot so the comparison
 * window around the push is empty: a snapshot taken on the caller side
 * would still cover the send-lock and `tryCompress` awaits ahead of the
 * push, where a concurrently admitted send can push and supply the
 * observed counter growth for a send that then exits before its own
 * push. Absence of a published snapshot means this send never reached
 * its push site.
 */
export const userContentPushSnapshotKey = Symbol(
  'LlmChat.userContentPushSnapshot',
);

interface TryCompressOptions {
  /**
   * Explicit original token count for this attempt, with its provenance.
   * Only a provider-reported count (e.g. `actualTokens` parsed from a
   * context-overflow error) may claim `isEstimated: false`; limit/config/
   * default fallbacks must carry `isEstimated: true` so UIs mark them
   * instead of presenting them as API-reported counts.
   */
  originalTokenCountOverride?: {
    count: number;
    isEstimated: boolean;
  };
  trigger?: CompactTrigger;
  /**
   * Pending user message about to be sent. Threaded through to the
   * compression service's cheap-gate so it can see the real prompt size
   * even when `lastPromptTokenCount === 0` (first send after inherited
   * history). See `estimatePromptTokens` for the fallback math.
   */
  pendingUserMessage?: Content;
  /**
   * Pre-computed all-inclusive effective prompt count from the caller. When
   * set, the cheap-gate uses this instead of recomputing — avoids a second
   * `getHistory(true)` clone per send and prevents provider-reported overflow
   * counts from double-counting the previous model output.
   */
  precomputedEffectiveTokens?: number;
  /**
   * Context ceiling the server itself reported when it rejected the request
   * with a context-overflow error (#13432). Forwarded to the compression
   * service so reactive sizing runs against that ceiling instead of the
   * window inferred from the model id, which the error just contradicted.
   * Deliberately not read back through `getObservedServerInputLimit`: that
   * map is informational and is only recorded on the omni-media degrade path,
   * so a plain text session never populates it.
   */
  observedServerCeiling?: number;
  /**
   * Whether `observedServerCeiling` bounds the window (`'total'`) or only the
   * prompt/input allowance (`'input'`), from the wording that reported it.
   * Forwarded so the service can refuse to size an output budget against a
   * bound the server never stated on the window (#13876).
   */
  observedServerCeilingKind?: 'input' | 'total';
  /** Per-request overrides needed to preserve the main request cache prefix. */
  requestGenerationConfig?: GenerateContentConfig;
  /**
   * Route the enclosing send targets. The entry adoption compares against
   * this instead of the active route, so an in-send compression never
   * re-adopts counts the active route retained while the request targets
   * another one (#9506). Omitted by between-sends callers (manual
   * `/compress`), which compress the active route's state. Forwarded to the
   * compression service with `observedServerCeiling` so the ceiling only
   * bounds a side-query that resolves to the route that reported it (#13876).
   */
  requestRouteKey?: string;
  /**
   * Delay writing the compression checkpoint until the caller has run any
   * post-compression guards that may roll the in-memory chat state back.
   */
  deferChatCompressionRecord?: boolean;
  /**
   * Forwarded to the compression side-query system prompt. Sourced from
   * `/compress <text>` invocation arg; appended after the base prompt as
   * an `Additional Instructions:` block so the summary model can focus
   * on the user's stated concern.
   */
  customInstructions?: string;
  /**
   * Set when this compression is triggered by an HTTP 413 request-body
   * overflow instead of a token-count overflow (#10380). The compaction
   * side-query then slims oversized tool-result text so it can itself fit
   * under the same gateway body limit.
   */
  requestPayloadTooLarge?: boolean;
}

// Model-output validation errors (protocol tag leaks, malformed tool calls)
// and transient stream anomalies (empty streams, no usable text, missing
// finish reason) use an independent retry budget so they do not consume each
// other's or HTTP retries' budgets.
const INVALID_STREAM_RETRY_CONFIG = {
  transientMaxRetries: 4,
  protocolTagLeakMaxRetries: 2,
  initialDelayMs: 2000,
};

const STREAM_RETRY_CONFIG = {
  maxRetries: 2,
  initialDelayMs: 1000,
  /**
   * Budget for *continuation* recovery after a mid-stream cut that already
   * delivered output (issue #7832) — a socket-level failure, or a status-less
   * upstream failure the provider traced with its own request id. This is a
   * different mechanism from the `maxRetries` replay above and therefore has
   * its own budget: a replay re-sends the request from scratch and is only
   * legal before any chunk reached callers, while a continuation keeps the
   * delivered output and asks the model to resume from it. A single long
   * generation can be cut more than once by the same gateway idle timeout, so
   * this is sized like {@link MAX_OUTPUT_RECOVERY_ATTEMPTS} rather than like
   * the replay budget.
   */
  maxContinuationRetries: 3,
  /**
   * Shared budget for replays and continuations after an inactivity timeout
   * that hit while a tool call's arguments were still open. Providers that
   * withhold arguments until they are complete go silent for exactly that
   * stretch, so the same request tends to stall the same way again; one retry
   * covers a transient cut without spending every budget on a repeat.
   */
  maxToolArgumentStallRetries: 1,
};

function getToolArgumentStallRetryError(error: unknown) {
  // Classify the local timeout code so the diagnostic tool name cannot be
  // mistaken for a provider error.
  return error instanceof StreamInactivityTimeoutError &&
    error.openToolCallName !== undefined
    ? { code: error.code }
    : undefined;
}

/**
 * Pad added when sizing the output clamp from an estimate-derived prompt
 * count. This includes a fresh session (`lastPromptTokenCount === 0`) and
 * counts propagated through compression or resume before provider usage is
 * available. A history-derived count can miss the system prompt, tool
 * definitions, and skill content — estimatePromptTokens documents this as
 * "typically ~15-20K of under-estimate" — so pad conservatively until
 * provider usage arrives. Counts derived from an API baseline may already
 * preserve some non-visible overhead; double-counting it is accepted because
 * the error direction is safe and provider usage self-corrects it. An
 * under-counted prompt is the one way `prompt + max_tokens` can overflow the
 * window (issue #5950). Sized to the documented worst case; costs nothing on
 * large windows (the output ceiling binds long before the pad matters).
 */
const ESTIMATE_CLAMP_OVERHEAD_PAD = 20_000;

/**
 * Cap on how many routes' token counts are retained while their route is
 * not the one owning the chat's count slots (#9506). Route identities are
 * bounded by the session's model routes, so this only guards pathological
 * selector churn; eviction is FIFO.
 */
const MAX_RETAINED_ROUTE_COUNTS = 8;

/**
 * Max recovery attempts when the escalated response is also truncated.
 * Each attempt keeps the partial response in history and injects a recovery
 * message so the model can continue from where it left off.
 */
const MAX_OUTPUT_RECOVERY_ATTEMPTS = 3;
const TERMINAL_CHUNK_DRAIN_TIMEOUT_MS = 1_000;

/**
 * The resume instruction shared by every recovery user-turn, whatever cut the
 * response short. Only the lead-in sentence naming the cause differs between
 * the paths below, so the instruction itself lives here: tuning it (say, to
 * curb recap behaviour) has to apply to both, and duplicating it invites one
 * path to be updated while the other silently keeps the old wording.
 */
const RECOVERY_RESUME_INSTRUCTION =
  'Resume directly — no apology, no recap of what you were doing. Pick up ' +
  'mid-thought if that is where the cut happened. Break remaining work into ' +
  'smaller pieces.';

/**
 * Recovery message injected as a user turn when the model's output is
 * truncated even after token escalation. Instructs the model to resume
 * without repeating itself and to break remaining work into smaller steps.
 */
const OUTPUT_RECOVERY_MESSAGE = `Output token limit hit. ${RECOVERY_RESUME_INSTRUCTION}`;

/**
 * Lead-in for the same recovery user-turn when the cause was a socket-level
 * cut mid-stream rather than the output token limit (issue #7832). Gateways
 * that cap SSE connection lifetime close long generations after a few
 * minutes; the response so far is already on the caller's screen, so the only
 * safe recovery is to resume from it. Deliberately shares
 * {@link RECOVERY_RESUME_INSTRUCTION} with {@link OUTPUT_RECOVERY_MESSAGE} —
 * the model does not need to know which limit it hit, only that it was cut
 * off and must not restart.
 */
const TRANSPORT_CONTINUATION_MESSAGE = `The connection dropped mid-response. ${RECOVERY_RESUME_INSTRUCTION}`;

/**
 * Maximum length of the previous-response tail embedded inside the
 * `<previous_response_suffix>` block of the recovery user-turn. Chosen as a
 * pragmatic balance: large enough to give the model enough trailing context to
 * resume coherently (covers ~200–400 tokens of prose, or a multi-row Markdown
 * table), and small enough to keep the recovery prompt well under any
 * provider's input budget even when combined with the rest of history.
 */
const OUTPUT_RECOVERY_TAIL_CHARS = 1200;

/**
 * Hard cap on the inner overlap/contained-prefix scan loops. Bounds both the
 * suffix-anchored overlap search in {@link getRecoveryContinuationSuffix} and
 * the contained-prefix scan in {@link findContainedRecoveryPrefixReplayLength}
 * so recovery dedup stays O(min(previous, continuation, 4000)) in iteration
 * count instead of unbounded against pathologically large continuations.
 */
const RECOVERY_OVERLAP_MAX_SCAN_CHARS = 4000;

/**
 * Minimum byte-length before a plain-text overlap (between previous tail and
 * continuation prefix) is considered "significant" enough to dedup. Short
 * coincidental matches like `". "`, `"the "`, or `", and "` happen routinely
 * across unrelated turns; requiring ≥6 bytes makes accidental matches on
 * common short suffixes vanishingly unlikely while still catching meaningful
 * replayed phrases.
 */
const RECOVERY_OVERLAP_MIN_BYTES = 6;

/**
 * Companion floor in *code points* for prose overlaps. The byte floor alone is
 * too permissive for CJK: a single Chinese character is 3 UTF-8 bytes, so
 * `RECOVERY_OVERLAP_MIN_BYTES = 6` would accept a coincidental 2-character
 * overlap like `"我们"` / `"但是"` that is extremely common across unrelated
 * Chinese turns. Requiring at least 4 code points in addition to the byte
 * floor makes CJK collisions need a 4-character coincidence (~10⁻⁵ when
 * each character is independent), without raising the bar for ASCII (4 ASCII
 * chars is only 4 bytes — still gated by the 6-byte floor, so ASCII effectively
 * needs ≥6 chars). Structural anchors (`#|`\n) are exempted because the
 * structural floor already governs them and structural collisions are far
 * rarer than prose.
 */
const RECOVERY_OVERLAP_MIN_CHARS = 4;

/**
 * Lower floor for overlaps that contain Markdown structural characters
 * (`#`, `|`, backtick, newline). Structural anchors are far less likely to
 * collide coincidentally than prose — a 4-byte overlap like `"| a "` or
 * `"## "` is almost certainly a replayed block-level marker, so we accept a
 * smaller match to catch table/heading replays that the 6-byte prose floor
 * would otherwise miss.
 */
const RECOVERY_STRUCTURAL_OVERLAP_MIN_BYTES = 4;
// Plain-prose substring matches outside the suffix-anchored path are very
// prone to false positives on common opener phrases ("In summary, …", "Here is
// the …"). The contained-prefix replay path is reserved for replayed Markdown
// blocks (tables, headings, fenced code), so we require both a structural
// anchor at the start of the prefix and a substantially larger byte floor than
// the suffix path uses. This intentionally errs on the side of leaving rare
// duplicates in history rather than silently dropping legitimate continuation.
const RECOVERY_CONTAINED_PREFIX_MIN_BYTES = 12;
// Limit the substring search to the immediate truncation tail so a coincidental
// match thousands of characters earlier in the previous turn cannot win.
const RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS = 400;

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isSignificantRecoveryOverlap(overlap: string): boolean {
  const overlapBytes = byteLength(overlap);
  // This is intentionally a loose "contains any of these chars" check rather
  // than a strict Markdown-block-anchor parse: an overlap that picks up `#`,
  // `` ` ``, `|`, or `\n` is *probably* a replayed structural marker, and
  // the 4-byte structural floor only differs from the 6-byte prose floor by
  // a 2-byte window. The worst realistic over-classification (4–5 byte prose
  // fragments like `"C#dev"` or `"a|b|c"` slipping through the structural
  // path instead of the prose path) still requires that fragment to be
  // identical at the truncation boundary on both sides, which is far rarer
  // than the structural-replay scenarios this lower floor exists to catch.
  const hasMarkdownStructure = /[#|`\n]/.test(overlap);
  if (
    hasMarkdownStructure &&
    overlapBytes >= RECOVERY_STRUCTURAL_OVERLAP_MIN_BYTES
  ) {
    return true;
  }
  // Prose overlaps must clear *both* the byte floor (covers ASCII) and the
  // code-point floor (covers CJK). Counting code points via the spread
  // iterator handles surrogate pairs correctly so emoji do not double-count.
  const overlapChars = [...overlap].length;
  return (
    overlapBytes >= RECOVERY_OVERLAP_MIN_BYTES &&
    overlapChars >= RECOVERY_OVERLAP_MIN_CHARS
  );
}

/**
 * Returns true if `text` opens with a Markdown block-level structural marker
 * (table row, fenced code, ATX heading, blockquote, list item). Leading
 * whitespace/newline chars are skipped because providers often prepend them
 * when restarting a block — some completion APIs re-emit the suffix with
 * leading spaces or tabs, not just newlines. The marker must appear at the
 * start of a line and be followed by the syntactic gap the spec requires
 * (e.g. `# ` not `#abc`), so incidental `#` or `|` characters in prose do
 * not count.
 *
 * The table-row alternation requires either ≥3 pipes (GFM tables need at
 * least 2 cells, i.e. 3 separator pipes) *or* a separator row (`|---|`,
 * `|:---:|`, etc.). A bare `|expression|` in technical prose has only 2
 * pipes and no separator syntax, so it is intentionally rejected — that
 * pattern is not a valid GFM table row anyway.
 */
function startsWithMarkdownStructuralAnchor(text: string): boolean {
  const trimmed = text.replace(/^\s+/, '');
  return /^(\|[^\n]*\|[^\n]*\||\|[\s\-:]+\||#{1,6} |```|>\s|[-*+] |\d+\. )/.test(
    trimmed,
  );
}

function findContainedRecoveryPrefixReplayLength(
  previousText: string,
  continuationText: string,
): number {
  // Only consider replaying the *immediate* tail of the previous response.
  // Earlier matches would let a coincidental substring far above the
  // truncation point silently delete legitimate continuation text.
  const previousTail =
    previousText.length > RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS
      ? previousText.slice(-RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS)
      : previousText;

  // The contained-prefix path is intended *only* for replayed Markdown blocks
  // (tables, headings, fenced code) that providers re-emit when resuming after
  // MAX_TOKENS. Prose replays — even ones that briefly coincide with the
  // previous tail — are out of scope: dropping them would silently lose user-
  // visible content. Require a structural anchor at the very start of the
  // continuation before considering any contained-prefix match at all.
  if (!startsWithMarkdownStructuralAnchor(continuationText)) {
    return 0;
  }

  // The anchor check above tolerates leading whitespace because some providers
  // re-emit the replayed block with extra leading spaces/tabs. The actual
  // substring match must use the *trimmed* continuation, otherwise a
  // continuation like `"  ### Heading"` would never match a previous tail
  // containing `"### Heading"` (no leading whitespace). Track the offset so
  // the returned length consumes the leading whitespace too — keeping the
  // caller's `continuationText.slice(replayedLength)` invariant intact.
  const leadingMatch = continuationText.match(/^\s+/);
  const leadingWhitespaceLength = leadingMatch?.[0].length ?? 0;
  const trimmedContinuation = continuationText.slice(leadingWhitespaceLength);

  const maxPrefix = Math.min(
    previousTail.length,
    trimmedContinuation.length,
    RECOVERY_OVERLAP_MAX_SCAN_CHARS,
  );

  for (let length = maxPrefix; length > 0; length -= 1) {
    const prefix = trimmedContinuation.slice(0, length);
    if (
      byteLength(prefix) >= RECOVERY_CONTAINED_PREFIX_MIN_BYTES &&
      previousTailContainsAtLineBoundary(previousTail, prefix)
    ) {
      return leadingWhitespaceLength + length;
    }
  }

  return 0;
}

/**
 * Symmetric line-boundary check for the contained-prefix scan: returns true
 * iff `prefix` occurs in `previousTail` starting at index 0 or immediately
 * after a newline. The structural-anchor check on the continuation side only
 * enforces that the *continuation* starts at a Markdown block boundary;
 * without this guard, a plain substring match could land mid-paragraph in
 * `previousTail` (e.g. inside a code block that contains the literal string
 * `"### Heading\nfoo"`) and silently strip legitimate continuation text. All
 * occurrences are checked so a benign mid-paragraph hit doesn't shadow a real
 * line-anchored replay later in the tail.
 */
function previousTailContainsAtLineBoundary(
  previousTail: string,
  prefix: string,
): boolean {
  let searchFrom = 0;
  while (searchFrom <= previousTail.length) {
    const matchIndex = previousTail.indexOf(prefix, searchFrom);
    if (matchIndex === -1) {
      return false;
    }
    if (matchIndex === 0 || previousTail.charAt(matchIndex - 1) === '\n') {
      return true;
    }
    searchFrom = matchIndex + 1;
  }
  return false;
}

/**
 * Compute the portion of `continuationText` that should be appended to
 * `previousText` after a MAX_TOKENS recovery, stripping any overlap that the
 * provider replayed at the boundary.
 *
 * The empty-input guard (`previousText.length === 0 ||
 * continuationText.length === 0`) is *defensive only*. The sole production
 * caller is {@link appendRecoveryContinuationParts}, which already short-
 * circuits when either side has no plain-text part — neither branch of the
 * guard can fire from production code. It exists so that anyone reusing this
 * helper directly (e.g. a future unit test, a refactor that bypasses the
 * caller's filter) cannot crash or read out of bounds. We deliberately leave
 * the guard in place rather than rely on the caller's invariant alone.
 */
function getRecoveryContinuationSuffix(
  previousText: string,
  continuationText: string,
): string {
  if (previousText.length === 0 || continuationText.length === 0) {
    return continuationText;
  }

  if (
    previousText.endsWith(continuationText) &&
    isSignificantRecoveryOverlap(continuationText)
  ) {
    return '';
  }

  const maxOverlap = Math.min(
    previousText.length,
    continuationText.length,
    RECOVERY_OVERLAP_MAX_SCAN_CHARS,
  );

  // Worst-case complexity here is O(n²): up to RECOVERY_OVERLAP_MAX_SCAN_CHARS
  // iterations, each calling `previousText.endsWith(overlap)` plus
  // `byteLength(overlap)` (both O(m)). At the current 4000-char scan cap that
  // is ~16M char-ops per recovery event, which is fine because recovery is
  // rare and the cap is small. If the cap ever grows materially, this can be
  // rewritten with a precomputed Z-array / failure function on
  // `continuationText` to scan once instead of repeatedly slicing/comparing.
  for (let length = maxOverlap; length > 0; length -= 1) {
    const overlap = continuationText.slice(0, length);
    if (
      isSignificantRecoveryOverlap(overlap) &&
      previousText.endsWith(overlap)
    ) {
      return continuationText.slice(length);
    }
  }

  // Providers/models frequently resume a MAX_TOKENS recovery from an anchor
  // that appears near the tail of the previous response, rather than from the
  // exact last byte. Drop that replayed leading prefix before coalescing the
  // recovery model turn into durable history; otherwise later turns inherit
  // duplicated Markdown tables/prose even if the live UI suppresses them.
  const containedPrefixLength = findContainedRecoveryPrefixReplayLength(
    previousText,
    continuationText,
  );
  if (containedPrefixLength > 0) {
    const replayedPrefix = continuationText.slice(0, containedPrefixLength);
    let suffix = continuationText.slice(containedPrefixLength);
    if (
      suffix.length > 0 &&
      replayedPrefix.endsWith('\n') &&
      !previousText.endsWith('\n') &&
      !suffix.startsWith('\n')
    ) {
      suffix = `\n${suffix}`;
    }
    return suffix;
  }

  return continuationText;
}

/**
 * The continuation parts a replay can come from: those before the first
 * plain-text part of a different Responses message than `anchor` (the base's
 * last plain-text part). Distinct messages are never treated as replay.
 */
function getRecoveryReplayWindow(
  anchor: Part | undefined,
  parts: readonly Part[],
): readonly Part[] {
  if (!anchor) return parts;
  const end = parts.findIndex(
    (part) => isPlainTextPart(part) && !sameResponsesMessage(anchor, part),
  );
  return end < 0 ? parts : parts.slice(0, end);
}

function getRecoveryReplayLength(
  previousText: string,
  continuationParts: readonly Part[],
  anchor?: Part,
): number {
  const continuationText = getRecoveryReplayWindow(anchor, continuationParts)
    .filter(isPlainTextPart)
    .map((part) => part.text)
    .join('');
  return (
    continuationText.length -
    getRecoveryContinuationSuffix(previousText, continuationText).length
  );
}

function stripRecoveryOverlapFromParts(
  parts: readonly Part[],
  replay: { remaining: number },
  onFullyReplayedPart?: (part: Part) => void,
  anchor?: Part,
): Part[] {
  return parts.flatMap((part) => {
    if (!isPlainTextPart(part) || replay.remaining === 0) return [part];
    if (anchor && !sameResponsesMessage(anchor, part)) {
      replay.remaining = 0;
      return [part];
    }
    const consumed = Math.min(replay.remaining, part.text.length);
    replay.remaining -= consumed;
    const text = part.text.slice(consumed);
    if (text.length > 0) return [{ ...part, text }];
    onFullyReplayedPart?.(part);
    return [];
  });
}

function stripRecoveryOverlapFromChunks(
  previousParts: Part[] | undefined,
  chunks: readonly GenerateContentResponse[],
  onFullyReplayedPart?: (part: Part) => void,
): GenerateContentResponse[] {
  const allParts = chunks.flatMap(
    (chunk) => chunk.candidates?.[0]?.content?.parts ?? [],
  );
  // Mirror appendRecoveryContinuationParts: distinct Responses messages keep
  // their overlapping text in history, so delivery must not strip it either.
  const previousTextPart = previousParts?.findLast(isPlainTextPart);
  const continuationTextPart = allParts.find(isPlainTextPart);
  if (
    previousTextPart &&
    continuationTextPart &&
    !sameResponsesMessage(previousTextPart, continuationTextPart)
  ) {
    return [...chunks];
  }
  const previousText = getPlainTextFromParts(previousParts);
  const replay = {
    remaining: getRecoveryReplayLength(
      previousText,
      allParts,
      previousTextPart,
    ),
  };
  if (replay.remaining === 0) return [...chunks];

  return chunks.map((chunk) => {
    const candidates = chunk.candidates;
    const content = candidates?.[0]?.content;
    if (!candidates || !content?.parts || replay.remaining === 0) return chunk;
    const parts = stripRecoveryOverlapFromParts(
      content.parts,
      replay,
      onFullyReplayedPart,
      previousTextPart,
    );
    return Object.assign(chunk, {
      candidates: [
        { ...candidates[0]!, content: { ...content, parts } },
        ...candidates.slice(1),
      ],
    });
  });
}

function getPotentialRecoveryOverlapLengths(previousText: string): number[] {
  const maxOverlap = Math.min(
    previousText.length,
    RECOVERY_OVERLAP_MAX_SCAN_CHARS,
  );
  const lengths: number[] = [];
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (isSignificantRecoveryOverlap(previousText.slice(-length))) {
      lengths.push(length);
    }
  }
  return lengths;
}

/**
 * Join already-delivered text to the continuation that resumes it, dropping
 * any tail the model replayed.
 *
 * The single definition of "merged turn text" for the transport-continuation
 * path. Both the durable JSONL record and in-memory history are built from one
 * call to this (see `processStreamResponse`), so the two storage layers cannot
 * drift apart if the dedup rule ever changes — the same reason the
 * `willPersistToHistory` gate is a shared binding rather than two copies of
 * one expression.
 */
function mergeDeliveredPrefix(
  deliveredText: string,
  continuationText: string,
): string {
  return (
    deliveredText +
    getRecoveryContinuationSuffix(deliveredText, continuationText)
  );
}

function mergeDeliveredParts(prefix: Part[], remainder: Part[]): Part[] {
  if (prefix.length === 0) return remainder;
  if ([...prefix, ...remainder].some((part) => getResponsesMessage(part))) {
    return appendRecoveryContinuationParts(prefix, remainder);
  }
  const parts = [...remainder];
  const textIndex = parts.findIndex(isPlainTextPart);
  const text = getPlainTextFromParts(prefix);
  if (textIndex < 0) {
    // Keep the prefix after completed thoughts and before tool calls, without
    // burying a dangling unsigned thought that the trailing-only check needs.
    dropDanglingUnsignedTrailingThought(parts, true);
    const insertAt = parts.findIndex((part) => !part.thought);
    parts.splice(insertAt < 0 ? parts.length : insertAt, 0, { text });
  } else {
    parts[textIndex] = {
      ...parts[textIndex],
      text: mergeDeliveredPrefix(text, parts[textIndex]!.text!),
    };
  }
  return parts;
}

function isPlainTextPart(part: Part | undefined): part is Part & {
  text: string;
} {
  // Delegate to the shared predicate used by normal history consolidation
  // (see `isValidNonThoughtTextPart` below) so the recovery-merge path and
  // the consolidated-history path agree on what counts as "plain text".
  // Keeping the type predicate here gives callers `part.text: string`
  // narrowing; the underlying checks (thought, thoughtSignature, function*,
  // inlineData, fileData) live in one place.
  return part !== undefined && isValidNonThoughtTextPart(part);
}

function getPlainTextFromParts(parts: Part[] | undefined): string {
  return (parts ?? [])
    .filter(isPlainTextPart)
    .map((part) => part.text)
    .join('');
}

/**
 * Sanitize the previous-response tail before embedding it inside the
 * `<previous_response_suffix>...</previous_response_suffix>` block.
 *
 * If the model's own truncated output happened to contain the literal
 * closing delimiter (e.g. while generating XML/HTML examples), the
 * recovery prompt's structure would break — the model would see a
 * prematurely closed tag and misinterpret the suffix boundary. We
 * neutralize any literal opening/closing delimiter occurrences by
 * inserting a zero-width space between the angle bracket and the rest
 * of the tag. The text remains visually identical to the model and
 * preserves the recovery instruction's intent, but no longer collides
 * with our delimiter scan.
 */
function sanitizeRecoverySuffixTail(tail: string): string {
  if (
    !tail.includes('</previous_response_suffix>') &&
    !tail.includes('<previous_response_suffix>')
  ) {
    return tail;
  }
  return tail
    .replace(/<\/previous_response_suffix>/g, '<​/previous_response_suffix>')
    .replace(/<previous_response_suffix>/g, '<​previous_response_suffix>');
}

/**
 * Build a recovery user-turn from the text the model already produced.
 *
 * Shared by both continuation paths: output-token truncation (which reads the
 * partial turn back out of history) and mid-stream transport cuts (which
 * cannot, because a text-only partial is deliberately never persisted — see
 * `processStreamResponse`). `lead` states the cause; everything after it is
 * identical so the two paths cannot drift in how they fence the suffix.
 */
function buildRecoveryMessageFromText(lead: string, previousText: string) {
  if (previousText.trim().length === 0) {
    return lead;
  }

  const rawTail =
    previousText.length > OUTPUT_RECOVERY_TAIL_CHARS
      ? previousText.slice(-OUTPUT_RECOVERY_TAIL_CHARS)
      : previousText;
  const tail = sanitizeRecoverySuffixTail(rawTail);

  return (
    `${lead}\n\n` +
    'The previous assistant response ended with this exact suffix. ' +
    'Do not repeat any line, table row, code line, or prose that already ' +
    'appears in it; output only text that comes after this suffix:\n\n' +
    '<previous_response_suffix>\n' +
    tail +
    '\n</previous_response_suffix>'
  );
}

function buildOutputRecoveryMessage(previousModelTurn: Content | undefined) {
  return buildRecoveryMessageFromText(
    OUTPUT_RECOVERY_MESSAGE,
    previousModelTurn?.role === 'model'
      ? getPlainTextFromParts(previousModelTurn.parts)
      : '',
  );
}

/**
 * Coalesce a recovery continuation turn into the preceding (truncated) model
 * turn, dropping any replayed overlap.
 *
 * Coupling with `processStreamResponse`. This function assumes the parts
 * arrays it receives were produced by {@link LlmChat.processStreamResponse}.
 * Replay detection uses all plain text from both turns and removes the replay
 * across successive continuation text parts, preserving interleaved media,
 * code, and tool parts in provider order.
 *
 * Non-text parts preserve their provider order across attempt boundaries.
 * Leading thought parts may move ahead of the previous text anchor to preserve
 * thought-signature provenance; media, code, and tool parts never move across
 * text.
 */
function appendRecoveryContinuationParts(
  previousParts: Part[] | undefined,
  continuationParts: Part[] | undefined,
  alreadyReplayStripped = false,
): Part[] {
  const mergedParts = [...(previousParts ?? [])];
  let nextParts = [...(continuationParts ?? [])];

  // `processStreamResponse` can place one or more thought episodes (and/or
  // tool calls) ahead of a turn's plain-text continuation, so for thinking
  // models the first element of `nextParts` is not reliably the recovery
  // turn's plain-text continuation. Similarly the previous truncated turn
  // may end with a non-text part. Scan both sides for the dedup-relevant
  // plain-text anchor instead of locking onto the boundary indices,
  // otherwise thinking models leak duplicated text into durable history
  // because the dedup block gets skipped wholesale.
  const previousTextIndex = findLastPlainTextPartIndex(mergedParts);
  const continuationTextIndex = nextParts.findIndex(isPlainTextPart);
  const replayAnchor =
    previousTextIndex >= 0 ? mergedParts[previousTextIndex] : undefined;
  // Distinct Responses messages carry their own meaning, even when their
  // text overlaps (for example commentary repeated as the final answer).
  if (
    previousTextIndex >= 0 &&
    continuationTextIndex >= 0 &&
    !sameResponsesMessage(
      mergedParts[previousTextIndex]!,
      nextParts[continuationTextIndex]!,
    )
  ) {
    return [...mergedParts, ...nextParts];
  }
  const leadingThoughtParts: Part[] = [];
  while (nextParts[0]?.thought) {
    leadingThoughtParts.push(nextParts.shift()!);
  }
  if (leadingThoughtParts.length > 0) {
    const firstVisiblePartIndex = mergedParts.findIndex(
      (part) => !part.thought,
    );
    mergedParts.splice(
      firstVisiblePartIndex < 0 ? mergedParts.length : firstVisiblePartIndex,
      0,
      ...leadingThoughtParts,
    );
  }

  if (previousTextIndex >= 0 && !alreadyReplayStripped) {
    const replay = {
      remaining: getRecoveryReplayLength(
        getPlainTextFromParts(mergedParts),
        nextParts,
        replayAnchor,
      ),
    };
    let replayedPartMetadata: Record<string, unknown> | undefined;
    nextParts = stripRecoveryOverlapFromParts(
      nextParts,
      replay,
      (part) => {
        if (part.partMetadata) {
          replayedPartMetadata = {
            ...replayedPartMetadata,
            ...part.partMetadata,
          };
        }
      },
      replayAnchor,
    );
    if (replayedPartMetadata) {
      const replayBoundaryIndex = findLastPlainTextPartIndex(mergedParts);
      if (replayBoundaryIndex >= 0) {
        const replayBoundaryPart = mergedParts[replayBoundaryIndex]!;
        mergedParts[replayBoundaryIndex] = {
          ...replayBoundaryPart,
          partMetadata: {
            ...replayBoundaryPart.partMetadata,
            ...replayedPartMetadata,
          },
        };
      }
    }
  }

  const previousBoundaryPart = mergedParts.at(-1);
  const continuationBoundaryPart = nextParts[0];
  if (
    isPlainTextPart(previousBoundaryPart) &&
    isPlainTextPart(continuationBoundaryPart) &&
    sameResponsesMessage(previousBoundaryPart, continuationBoundaryPart)
  ) {
    mergedParts[mergedParts.length - 1] = {
      ...previousBoundaryPart,
      text: previousBoundaryPart.text + continuationBoundaryPart.text,
      ...(continuationBoundaryPart.partMetadata
        ? {
            partMetadata: {
              ...previousBoundaryPart.partMetadata,
              ...continuationBoundaryPart.partMetadata,
            },
          }
        : {}),
    };
    nextParts.shift();
  }

  return [...mergedParts, ...nextParts];
}

/**
 * Drop the TRAILING thought part from `parts` if it's unsigned (has real
 * text but no `thoughtSignature`) and `hasToolCall` is true. An unsigned
 * trailing episode is a dangling reasoning episode that never received
 * its terminating signature-only chunk (stream cut off mid-episode) --
 * pairing it with a `tool_use` in the same turn permanently wedges the
 * session once the tool result comes back:
 * `dropUnsignedThinkingFromAssistantMessages` throws on every subsequent
 * request on proxy-hosted adaptive Claude, or native Anthropic rejects
 * the request outright.
 *
 * Deliberately TRAILING-ONLY, not a whole-array scan: an unsigned thought
 * part earlier in the array (e.g. immediately preceding a `functionCall`
 * in an otherwise complete, untruncated turn) is not a corruption
 * signal -- it's DeepSeek's and other non-Anthropic providers' normal,
 * complete wire shape (DeepSeek doesn't validate thinking signatures the
 * way Anthropic does; `injectThinkingOnToolUseTurns` even synthesizes an
 * empty-signature placeholder when none exists). A stream's own
 * truncation can only ever leave the DANGLING episode as the trailing
 * element -- any part that follows it in the same stream would have
 * already flushed it via `flushThoughtEpisode()` -- so "trailing" is the
 * only signal available at this layer, where no provider-specific context
 * exists.
 *
 * Two accepted false-result directions, neither safely fixable here:
 *
 *  - FALSE NEGATIVE: a wire-protocol violation that drops a NON-trailing
 *    episode's signature without truncating the connection is not caught.
 *    See the "Known limitation" note above the episode consolidation loop.
 *  - FALSE POSITIVE: a non-signing provider (DeepSeek) whose stream is
 *    truncated mid-reasoning after a tool call also ends in an unsigned
 *    trailing thought, and its legitimate reasoning text is dropped from
 *    both history and the JSONL record. Trailing-only scope does NOT
 *    distinguish that from a truncated signing-provider episode; the shape
 *    is genuinely identical. Gating the pop on "this turn contains at least
 *    one signature" was evaluated and rejected: it is wrong at the
 *    recovery-coalescing call site below, where a truncated turn legitimately
 *    has no signature anywhere yet. Losing a trailing reasoning fragment for
 *    a provider that never validates signatures is the cheaper failure than
 *    permanently wedging a session that does.
 *
 * Applied at FOUR call sites: at the end of a single stream's
 * consolidation; inside the XML tool-call recovery branch, immediately
 * before the recovered `functionCall` parts are appended (the per-stream
 * call has already early-returned there, because recovery's own gate
 * requires `hasToolCall === false`, and once the calls are appended the
 * episode is no longer trailing) -- gated there on whether the episode was
 * ALREADY trailing before that branch's own text-removal loop runs, since
 * splicing out non-thought text parts would otherwise manufacture a
 * trailing position for an episode that was never trailing in the actual
 * stream; on the truncated turn's OWN parts (with `hasToolCall`
 * reinterpreted as "the recovery continuation is about to introduce a
 * functionCall") immediately before `coalesceRecoveryPairs` merges it with
 * a recovery continuation; and immediately before a transport-continuation
 * prefix is inserted into a parts array holding only thought parts --
 * inserting first would bury the episode mid-array (past the "trailing"
 * position) before the coalescing-site check ever runs. The
 * `coalesceRecoveryPairs` call site exists because the per-stream trailing
 * check can't see a functionCall that hasn't arrived yet: the MAX_TOKENS
 * recovery loop only proceeds when the truncated turn has NO functionCall
 * of its own, so the first call site's `hasToolCall` is false and it never
 * fires -- exactly the precondition under which the merge is about to
 * attach one from a different attempt.
 *
 * Scope limit: the coalescing call site mutates in-memory history only.
 * `recordAssistantTurn` has already written the truncated turn to the
 * session JSONL by then, so `--resume` rehydrates the dangling episode and
 * can re-create the wedge this function prevents in-session. That is
 * inherited drift in the recovery-coalescing mechanism as a whole (the
 * dropped recovery pair is likewise already on disk), not something this
 * check introduces, and closing it belongs at the persistence layer.
 */
function dropDanglingUnsignedTrailingThought(
  parts: Part[],
  hasToolCall: boolean,
): void {
  if (!hasToolCall) return;
  const lastPart = parts[parts.length - 1];
  if (lastPart?.thought && lastPart.text && !lastPart.thoughtSignature) {
    parts.pop();
  }
}

function findLastPlainTextPartIndex(parts: Part[]): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (isPlainTextPart(parts[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Options for retrying on rate-limit throttling errors returned as stream content.
 * Starts at 60s to match DashScope's per-minute quota window, then backs off
 * across repeated stream-side throttling errors.
 * 10 retries aligns with Claude Code's retry behavior.
 */
const RATE_LIMIT_RETRY_OPTIONS = {
  maxRetries: 10,
  initialDelayMs: 60000,
  maxDelayMs: 5 * 60 * 1000,
};

/**
 * Creates a promise that resolves after the specified delay, but can be
 * resolved early by calling the returned `skip` function.
 *
 * If an `AbortSignal` is provided and it fires before the delay completes,
 * the promise rejects so the caller's `await` throws and normal error
 * propagation takes over (e.g. the retry loop breaks and the generator exits).
 */
function delay(
  delayMs: number,
  signal?: AbortSignal,
): {
  promise: Promise<void>;
  skip: () => void;
} {
  let resolveRef: () => void;
  let timeoutId: ReturnType<typeof setTimeout>;
  // Every settle path ends the announced retry wait synchronously — a skip or
  // abort must not keep shielding the request until the generator resumes.
  let endWait = () => {};

  const promise = new Promise<void>((resolve, reject) => {
    resolveRef = () => {
      endWait();
      resolve();
    };

    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    timeoutId = setTimeout(resolveRef, delayMs);

    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timeoutId);
        endWait();
        reject(signal.reason);
      },
      { once: true },
    );
    endWait = beginRetryWait(delayMs);
  });

  return {
    promise,
    skip: () => {
      clearTimeout(timeoutId);
      resolveRef();
    },
  };
}

/**
 * A skippable timer for the bounded terminal-chunk drain. Unlike `delay`, it
 * is not a retry sleep, so it does not announce a retry wait.
 */
function terminalDrainDelay(delayMs: number): {
  promise: Promise<void>;
  skip: () => void;
} {
  let resolveRef!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveRef = resolve;
  });
  const timeoutId = setTimeout(resolveRef, delayMs);
  return {
    promise,
    skip: () => {
      clearTimeout(timeoutId);
      resolveRef();
    },
  };
}

async function awaitBoundedStreamReturn(
  returnPromise: Promise<unknown> | undefined,
): Promise<void> {
  if (!returnPromise) return;
  const timeout = terminalDrainDelay(TERMINAL_CHUNK_DRAIN_TIMEOUT_MS);
  try {
    await Promise.race([returnPromise.catch(() => undefined), timeout.promise]);
  } finally {
    timeout.skip();
  }
}

async function waitForAbortable<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/**
 * Returns true if the response is valid, false otherwise.
 *
 * The DashScope provider may return the last 2 chunks as:
 * 1. A choice(candidate) with finishReason and empty content
 * 2. Empty choices with usage metadata
 * We'll check separately for both of these cases.
 */
function isValidResponse(response: GenerateContentResponse): boolean {
  if (response.usageMetadata) {
    return true;
  }

  if (response.candidates === undefined || response.candidates.length === 0) {
    return false;
  }

  if (response.candidates.some((candidate) => candidate.finishReason)) {
    return true;
  }

  const content = response.candidates[0]?.content;
  return content !== undefined && isValidContent(content);
}

export function isValidNonThoughtTextPart(part: Part): boolean {
  return (
    typeof part.text === 'string' &&
    !part.thought &&
    !part.thoughtSignature &&
    // Technically, the model should never generate parts that have text and
    //  any of these but we don't trust them so check anyways.
    !part.functionCall &&
    !part.functionResponse &&
    !part.inlineData &&
    !part.fileData
  );
}

function isValidContent(content: Content): boolean {
  if (content.parts === undefined || content.parts.length === 0) {
    return false;
  }
  for (const part of content.parts) {
    if (part === undefined || Object.keys(part).length === 0) {
      return false;
    }
    if (!isValidContentPart(part)) {
      return false;
    }
  }
  return true;
}

function isValidContentPart(part: Part): boolean {
  const isInvalid =
    !part.thought &&
    !part.thoughtSignature &&
    part.text !== undefined &&
    part.text === '' &&
    part.functionCall === undefined;

  return !isInvalid;
}

const UPSTREAM_DEGRADED_PLACEHOLDER = '(request timeout)';

function degradedPlaceholderError(): InvalidStreamError {
  return new InvalidStreamError(
    'Model response is an upstream fail-fast placeholder.',
    'UPSTREAM_DEGRADED_RESPONSE',
  );
}

function isDegradedPlaceholderTurn(content: Content): boolean {
  const parts = content.parts ?? [];
  return (
    parts.length > 0 &&
    parts.every(
      (part) =>
        part.functionCall === undefined &&
        (part.thought || part.text !== undefined),
    ) &&
    parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('')
      .trim() === UPSTREAM_DEGRADED_PLACEHOLDER
  );
}

async function abortableProviderStream(
  pending: Promise<AsyncGenerator<GenerateContentResponse>>,
  signal?: AbortSignal,
): Promise<AsyncGenerator<GenerateContentResponse>> {
  if (!signal) return pending;

  const wait = async <T>(operation: Promise<T>): Promise<T> => {
    let onAbort!: () => void;
    let abortImmediate: ReturnType<typeof setImmediate> | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // Let a cooperative provider report its original error this turn.
        abortImmediate = setImmediate(() => reject(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      const result = await Promise.race([operation, aborted]);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearImmediate(abortImmediate);
    }
  };

  let stream: AsyncGenerator<GenerateContentResponse>;
  try {
    stream = await wait(pending);
  } catch (error) {
    if (signal.aborted) {
      void pending.then((late) => late.return(undefined)).catch(() => {});
    }
    throw error;
  }

  return (async function* () {
    let finished = false;
    try {
      for (;;) {
        let next: IteratorResult<GenerateContentResponse>;
        try {
          next = await wait(stream.next());
        } catch (error) {
          // Iterator failures already own their cleanup; preserve their error.
          finished = !signal.aborted;
          throw error;
        }
        if (next.done) {
          finished = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (!finished) {
        // A provider's return can queue behind the next() that ignored abort.
        // Let the chat unwind and release its send lock without waiting for it.
        const closing = Promise.resolve().then(() => stream.return(undefined));
        if (signal.aborted) void closing.catch(() => {});
        else await wait(closing);
      }
    }
  })();
}

async function* rejectDegradedPlaceholderResponse(
  stream: AsyncGenerator<GenerateContentResponse>,
): AsyncGenerator<GenerateContentResponse> {
  const pending: GenerateContentResponse[] = [];
  let text = '';
  let passthrough = false;

  for await (const chunk of stream) {
    if (passthrough) {
      yield chunk;
      continue;
    }

    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    if (
      parts.some(
        (part) =>
          part.functionCall !== undefined ||
          (!part.thought && part.text === undefined),
      )
    ) {
      yield* pending;
      pending.length = 0;
      yield chunk;
      passthrough = true;
      continue;
    }

    const chunkText = parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    if (pending.length === 0 && chunkText === '') {
      yield chunk;
      continue;
    }

    pending.push(chunk);
    text += chunkText;
    const trimmed = text.trim();
    if (trimmed && !UPSTREAM_DEGRADED_PLACEHOLDER.startsWith(trimmed)) {
      yield* pending;
      pending.length = 0;
      passthrough = true;
    }
  }

  if (passthrough) return;
  if (text.trim() === UPSTREAM_DEGRADED_PLACEHOLDER) {
    throw degradedPlaceholderError();
  }
  yield* pending;
}

/**
 * Validates the history contains the correct roles.
 *
 * @throws Error if the history does not start with a user turn.
 * @throws Error if the history contains an invalid role.
 */
function validateHistory(history: Content[]) {
  for (const content of history) {
    if (content.role !== 'user' && content.role !== 'model') {
      throw new Error(`Role must be user or model, but got ${content.role}.`);
    }
  }
}

/**
 * Extracts the curated (valid) history from a comprehensive history.
 *
 * @remarks
 * The model may sometimes generate invalid or empty contents(e.g., due to safety
 * filters or recitation). Extracting valid turns from the history
 * ensures that subsequent requests could be accepted by the model.
 */
function extractCuratedHistory(comprehensiveHistory: Content[]): Content[] {
  if (comprehensiveHistory === undefined || comprehensiveHistory.length === 0) {
    return [];
  }
  const curatedHistory: Content[] = [];
  const length = comprehensiveHistory.length;
  let i = 0;
  while (i < length) {
    if (comprehensiveHistory[i].role === 'user') {
      appendCuratedContent(curatedHistory, comprehensiveHistory[i]);
      i++;
    } else {
      const modelOutput: Content[] = [];
      let isValid = true;
      while (i < length && comprehensiveHistory[i].role === 'model') {
        modelOutput.push(comprehensiveHistory[i]);
        if (isValid && !isValidContent(comprehensiveHistory[i])) {
          isValid = false;
        }
        i++;
      }
      if (isValid) {
        curatedHistory.push(
          ...modelOutput.filter((turn) => !isDegradedPlaceholderTurn(turn)),
        );
      }
    }
  }
  return curatedHistory;
}

function appendCuratedContent(
  curatedHistory: Content[],
  content: Content,
): void {
  const lastIndex = curatedHistory.length - 1;
  const lastContent = lastIndex >= 0 ? curatedHistory[lastIndex] : undefined;

  if (content.role === 'user' && lastContent?.role === 'user') {
    curatedHistory[lastIndex] = {
      ...lastContent,
      parts: [...(lastContent.parts ?? []), ...(content.parts ?? [])],
    };
    if (
      isApiHistoryDirectoryContext(lastContent) &&
      !isApiHistoryDirectoryContext(content)
    ) {
      // Object spread copies the Symbol; real input must not inherit it.
      clearApiHistoryDirectoryContext(curatedHistory[lastIndex]!);
    }
    return;
  }

  curatedHistory.push(content);
}

function copyContentContainer(content: Content): Content {
  return {
    ...content,
    ...(content.parts ? { parts: content.parts.map(copyPartContainer) } : {}),
  };
}

function copyPartContainer(part: Part): Part {
  const nested = getFunctionResponseParts(part);
  const copy = nested
    ? {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          parts: nested.map((inner) => ({ ...inner })),
        },
      }
    : { ...part };
  const recovery = getToolOutputRecovery(part);
  if (recovery) {
    setToolOutputRecovery(copy, recovery);
  }
  return copy;
}

function stripThoughtPartsFromContent(content: Content): Content | null {
  if (!content.parts) {
    return content;
  }

  const parts = content.parts.filter((part) => !(part as Part).thought);
  if (parts.length === 0) {
    return null;
  }
  if (parts.length === content.parts.length) {
    return content;
  }

  return {
    ...content,
    parts,
  };
}

const PROTOCOL_TAG_PREFIXES = [
  '<analysis',
  '</analysis',
  '<summary',
  '</summary',
] as const;
const LEAKED_TOOL_CALL_TAGS = /[}\]]\s*<\/parameter>\s*<\/function>/iy;

function hasLeakedToolCallTags(text: string): boolean {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '}' || char === ']') {
      LEAKED_TOOL_CALL_TAGS.lastIndex = i;
      if (LEAKED_TOOL_CALL_TAGS.test(text)) return true;
    }
  }
  return false;
}

class LeadingProtocolTagLeakDetector {
  private state: 'detecting' | 'json' | 'clean' | 'leaked' = 'detecting';
  private buffer = '';

  accept(text: string): string {
    if (this.state === 'clean') return text;
    if (this.state === 'leaked') return '';

    this.buffer += text;
    if (this.state === 'json') return '';
    const candidate = this.buffer.trimStart().toLowerCase();
    if (!candidate) return '';
    if (PROTOCOL_TAG_PREFIXES.some((prefix) => prefix.startsWith(candidate))) {
      return '';
    }

    for (const prefix of PROTOCOL_TAG_PREFIXES) {
      if (
        candidate.startsWith(prefix) &&
        /[\s/>]/.test(candidate[prefix.length] ?? '')
      ) {
        this.state = 'leaked';
        this.buffer = '';
        return '';
      }
    }
    if (candidate.startsWith('{')) {
      this.state = 'json';
      return '';
    }
    if (candidate.startsWith('[')) {
      const normalized = candidate.replace(/\s/g, '');
      if (normalized === '[') return '';
      if (normalized.startsWith('[{')) {
        this.state = 'json';
        return '';
      }
    }

    return this.release();
  }

  finish(): string {
    if (this.state === 'json') {
      if (hasLeakedToolCallTags(this.buffer)) {
        this.state = 'leaked';
        this.buffer = '';
        return '';
      }
      return this.release();
    }
    if (this.state !== 'detecting') return '';
    const candidate = this.buffer.trimStart().toLowerCase();
    if (
      candidate &&
      PROTOCOL_TAG_PREFIXES.some((prefix) => prefix.startsWith(candidate))
    ) {
      this.state = 'leaked';
      this.buffer = '';
      return '';
    }
    return this.release();
  }

  private release(): string {
    const output = this.buffer;
    this.state = 'clean';
    this.buffer = '';
    return output;
  }

  get leaked(): boolean {
    return this.state === 'leaked';
  }

  get blockingOutput(): boolean {
    return this.state !== 'clean';
  }
}

/**
 * Default error text used when a synthesized `functionResponse` has to stand
 * in for a real tool result that never made it back into history (e.g. the
 * process crashed between the partial-tool_use push and tool completion, or
 * the user hit Ctrl+Y before the in-flight tool finished and the scheduler's
 * `onAllToolCallsComplete` was a single-shot that already fired into an
 * `isResponding` early-return).
 */
export const ORPHAN_TOOL_USE_REPAIR_REASON =
  'Tool execution result was not recorded — likely interrupted by network ' +
  'failure, abort, or process exit. Treat as failure and retry if needed.';

/*
 * ============================================================================
 * Partial-tool_use repair subsystem — canonical design note.
 * ============================================================================
 *
 * Every comment block elsewhere in this file that mentions one of the
 * concepts below points back here. Per-site comments should be one or two
 * lines stating WHAT the local code does; the WHY lives here.
 *
 * --- The wedge ----------------------------------------------------------
 *
 * Anthropic-compatible backends (Anthropic, DeepSeek, …) reject a request
 * whose `user[tool_result]` blocks are not at the HEAD of the user message
 * immediately following the `model[tool_use]` they answer:
 *
 *     "tool_use_id ... must have a corresponding tool_use block in the
 *      previous message"
 *
 * Without a matching pair the session is unrecoverable — `stripOrphanedUser
 * EntriesFromHistory` only strips trailing user entries, so a lost tool_use
 * cannot be resurrected and the next send 400s repeatedly.
 *
 * --- The race classes that produce dangling tool_uses --------------------
 *
 *   Race A (Ctrl+Y mid-flight): user retries before the in-flight tool
 *     finishes. The scheduler's `onAllToolCallsComplete` is single-shot
 *     per batch and would otherwise leave the tool stuck in
 *     `completed-but-not-submitted` forever.
 *   Race B (process crash / OOM mid-flight): the JSONL transcript captures
 *     the dangling `model[fc]` and `--resume` rehydrates it.
 *   Race C (network drop between `content_block_stop` of a tool_use and
 *     the terminal `message_stop`): `processStreamResponse` re-throws
 *     after we have already yielded a `functionCall` chunk, so the React
 *     scheduler is on its way to submit a real `functionResponse` while
 *     in-memory history has no matching `model[fc]`.
 *
 * --- The two-layer fix ---------------------------------------------------
 *
 *   (1) Persist the partial assistant turn at the failure point in
 *       `processStreamResponse` (`this.history.push({role: 'model', parts:
 *       [...]})` plus the `pendingPartialAssistantTurnIndex` /
 *       `pendingPartialAssistantRecord` markers) so the matching
 *       `model[fc]` is on disk and in memory when the late `user[fr]`
 *       arrives.
 *   (2) Repair any remaining dangling `model[fc]` whose
 *       `user[fr]` never landed (`repairOrphanedToolUseTurns`):
 *         - SYNTHESIZE an `error` fr for ids with no matching response;
 *         - HOIST the real fr into the immediately-adjacent user turn
 *           when it landed in a non-adjacent later turn;
 *         - DROP duplicate fr copies for the same id.
 *       Then `useLlmStream.handleCompletedTools` dedupes the
 *       scheduler's late real result against `chat.history`: when the
 *       existing response is one of these synthesized placeholders the
 *       real result REPLACES it in place (`replaceSynthesizedToolResponse`,
 *       detected via `isSynthesizedRepairPart`) so a tool that actually
 *       finished is not reported to the model as "not recorded" (issue
 *       #15297); only a genuine duplicate — a real response already
 *       present for the same id — is still dropped on the wire.
 *
 * --- Partial-push marker lifecycle ---------------------------------------
 *
 * Set together on (streamError + hasToolCall + hasContent) inside
 * `processStreamResponse`. Cleared together by `popPendingPartialAssistantTurn` on a
 * retryable error rollback, or flushed together to JSONL by the outer
 * `finally` after the retry loop exits. Defense-in-depth: every
 * history-mutation method (clearHistory / addHistory / setHistory /
 * truncateHistory / stripThoughtsFromHistory /
 * stripOrphanedUserEntriesFromHistory) resets both markers in lockstep so
 * a stale index can't shift onto an unrelated model turn and cause
 * `popPendingPartialAssistantTurn` to splice the wrong entry. Any single-field reset
 * is a bug.
 * ============================================================================
 */

/**
 * Detect the synthesized `functionResponse` the repair subsystem plants
 * for a dangling `functionCall` (`applyRepair` here and
 * `buildSyntheticToolResponseParts` in turn-interruption.ts share this
 * exact shape). The discriminator is the sentinel text AND the
 * single-key `response` object, so a genuine tool failure whose error
 * merely quotes the sentinel inside a richer response is never
 * misidentified as a placeholder.
 */
export function isSynthesizedRepairPart(part: Part): boolean {
  const fr = part.functionResponse;
  if (!fr?.id) return false;
  const response: unknown = fr.response;
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    return false;
  }
  const keys = Object.keys(response);
  return (
    keys.length === 1 &&
    (response as { error?: unknown }).error === ORPHAN_TOOL_USE_REPAIR_REASON
  );
}

function isLegacyLoopSkippedResponse(part: Part | undefined): boolean {
  const response = part?.functionResponse?.response;
  return (
    response?.['error'] === TOOL_LOOP_SKIPPED_MESSAGE &&
    Object.keys(response).length === 1
  );
}

/**
 * Walk `history` left-to-right and close every dangling
 * tool_use ↔ tool_result pair. For each `model[functionCall]`:
 *  - SYNTHESIZE an `error` `functionResponse` for ids with no match;
 *  - HOIST a real fr from a non-adjacent later user turn into the
 *    adjacent one;
 *  - drop duplicate fr copies for the same id.
 *
 * Mutates `history` in place. Returns the synthesized (callId, name)
 * pairs so the React scheduler's dedup can drop late real results for
 * those ids; hoisted ids are NOT returned (the real fr is still in
 * history, scheduler dedup handles them naturally). See the canonical
 * note above `ORPHAN_TOOL_USE_REPAIR_REASON`. qwen-code analogue of
 * upstream Claude Code's `yieldMissingToolResultBlocks`.
 */
/** Location of a `functionResponse` part within `history`. */
interface FrLocation {
  turnIdx: number;
  partIdx: number;
  part: Part;
}

/**
 * Output of the scan phase for a single `model[functionCall]` turn at
 * `modelIdx`. `expected` maps each `functionCall.id` to its tool name,
 * `matched` maps that same id to ALL locations of matching
 * `functionResponse` parts across the consecutive user turns that
 * follow, and `scanEnd` is one past the last user turn visited.
 */
interface ScanResult {
  modelIdx: number;
  expected: Map<string, string>;
  matched: Map<string, FrLocation[]>;
  scanEnd: number;
  adjacentIdx: number;
}

/** Decision-phase output: exact mutations the next phase will apply. */
interface RepairPlan {
  modelIdx: number;
  scanEnd: number;
  adjacentIdx: number;
  synthesizeIds: Array<[string, string]>;
  hoistedParts: Part[];
  removalTargets: Array<{ turnIdx: number; partIdx: number }>;
  droppedDuplicates: Array<{ callId: string; name: string }>;
}

/**
 * SCAN — collect every `functionCall.id → name` from the model turn at
 * `modelIdx` and EVERY `functionResponse.id → location` from the
 * consecutive user turns that follow. Pure read. Storing all locations
 * (not just the first) is what lets the decision phase drop duplicates.
 */
function scanModelTurn(history: Content[], modelIdx: number): ScanResult {
  const expected = new Map<string, string>();
  for (const part of history[modelIdx]?.parts ?? []) {
    const fc = part.functionCall;
    if (fc?.id) expected.set(fc.id, fc.name ?? 'unknown');
  }

  const matched = new Map<string, FrLocation[]>();
  let scanIdx = modelIdx + 1;
  while (
    scanIdx < history.length &&
    history[scanIdx]?.role === 'model' &&
    isDegradedPlaceholderTurn(history[scanIdx])
  ) {
    scanIdx++;
  }
  const adjacentIdx = scanIdx;
  while (scanIdx < history.length && history[scanIdx]?.role === 'user') {
    const parts = history[scanIdx].parts ?? [];
    for (let pIdx = 0; pIdx < parts.length; pIdx++) {
      const part = parts[pIdx];
      const id = part.functionResponse?.id;
      if (id) {
        const list = matched.get(id);
        if (list) list.push({ turnIdx: scanIdx, partIdx: pIdx, part });
        else matched.set(id, [{ turnIdx: scanIdx, partIdx: pIdx, part }]);
      }
    }
    scanIdx++;
  }

  return { modelIdx, expected, matched, scanEnd: scanIdx, adjacentIdx };
}

/**
 * DECISION — classify each expected id: no match → SYNTHESIZE; first
 * match adjacent → SKIP relocation; first match non-adjacent → HOIST.
 * Every duplicate beyond the first is always dropped. Pure compute.
 */
function planRepair(scan: ScanResult): RepairPlan {
  const synthesizeIds: Array<[string, string]> = [];
  const hoistedParts: Part[] = [];
  const removalTargets: Array<{ turnIdx: number; partIdx: number }> = [];
  const droppedDuplicates: Array<{ callId: string; name: string }> = [];

  const adjacentIdx = scan.adjacentIdx;
  for (const [id, name] of scan.expected) {
    const locations = scan.matched.get(id);
    if (!locations || locations.length === 0) {
      synthesizeIds.push([id, name]);
      continue;
    }
    // First copy is the canonical survivor — payloads should be
    // identical for the same callId; if they differ, the wire is
    // already corrupt and the backend rejects regardless.
    const survivor = locations[0]!;
    if (survivor.turnIdx !== adjacentIdx) {
      hoistedParts.push(survivor.part);
      removalTargets.push({
        turnIdx: survivor.turnIdx,
        partIdx: survivor.partIdx,
      });
    }
    for (let k = 1; k < locations.length; k++) {
      removalTargets.push({
        turnIdx: locations[k]!.turnIdx,
        partIdx: locations[k]!.partIdx,
      });
      droppedDuplicates.push({ callId: id, name });
    }
  }

  return {
    modelIdx: scan.modelIdx,
    scanEnd: scan.scanEnd,
    adjacentIdx: scan.adjacentIdx,
    synthesizeIds,
    hoistedParts,
    removalTargets,
    droppedDuplicates,
  };
}

/**
 * MUTATION — apply the plan to `history` in place. Returns the count
 * of new user turns inserted (0 or 1) so the outer loop can advance its
 * cursor.
 *
 * Order: (1) splice removal targets desc-by-desc, (2) drop empty user
 * turns after the resolved adjacent turn, (3) HEAD-insert at that user
 * turn OR splice a new user turn there. The HEAD insert is
 * load-bearing (mirrors upstream `hoistToolResults`) — see the
 * canonical note for why tail-append re-triggers the wedge.
 */
function applyRepair(
  history: Content[],
  plan: RepairPlan,
  reason: string,
): { insertedBefore: number } {
  if (plan.synthesizeIds.length === 0 && plan.removalTargets.length === 0) {
    return { insertedBefore: 0 };
  }

  const syntheticParts: Part[] = plan.synthesizeIds.map(([callId, name]) => ({
    functionResponse: { id: callId, name, response: { error: reason } },
  }));
  const partsToInject: Part[] = [...syntheticParts, ...plan.hoistedParts];

  // (1) Splice removal targets, descending so indices stay valid.
  const removals = [...plan.removalTargets].sort((a, b) => {
    if (a.turnIdx !== b.turnIdx) return b.turnIdx - a.turnIdx;
    return b.partIdx - a.partIdx;
  });
  for (const loc of removals) {
    const turnParts = history[loc.turnIdx].parts;
    if (turnParts) turnParts.splice(loc.partIdx, 1);
  }

  // (2) Drop now-empty user turns after the resolved adjacent turn.
  // Preserve the adjacent turn even if empty — we'll rewrite it
  // below.
  const adjacentIdx = plan.adjacentIdx;
  for (let j = plan.scanEnd - 1; j > adjacentIdx; j--) {
    if (history[j]?.role === 'user' && (history[j].parts?.length ?? 0) === 0) {
      history.splice(j, 1);
    }
  }

  if (partsToInject.length === 0) return { insertedBefore: 0 };

  // (3) Place new parts at the head of the adjacent user turn, OR
  // insert a fresh user turn at the resolved adjacency.
  const next = history[adjacentIdx];
  if (next?.role === 'user') {
    const existing = next.parts ?? [];
    const firstNonFr = existing.findIndex((part) => !part.functionResponse);
    const insertAt = firstNonFr === -1 ? existing.length : firstNonFr;
    next.parts = [
      ...existing.slice(0, insertAt),
      ...partsToInject,
      ...existing.slice(insertAt),
    ];
    return { insertedBefore: 0 };
  }
  history.splice(adjacentIdx, 0, { role: 'user', parts: partsToInject });
  return { insertedBefore: 1 };
}

export interface RepairOrphanedToolUseOptions {
  preserveCallIds?: ReadonlySet<string>;
}

/**
 * Forward-walk `history`, planning and applying the repair for each
 * `model[functionCall]` turn in turn. Iteration is index-based and the
 * cursor advances by the count of user turns inserted ahead of it so
 * a freshly-injected turn isn't re-visited.
 *
 * Splitting scan / decision / mutation into separate functions keeps
 * each phase auditable in isolation — index drift can only happen in
 * `applyRepair`, the only function that mutates `history`.
 */
export function repairOrphanedToolUseTurns(
  history: Content[],
  reason: string = ORPHAN_TOOL_USE_REPAIR_REASON,
  options?: RepairOrphanedToolUseOptions,
): {
  injected: Array<{ callId: string; name: string }>;
  droppedDuplicates: Array<{ callId: string; name: string }>;
} {
  const injected: Array<{ callId: string; name: string }> = [];
  const droppedDuplicates: Array<{ callId: string; name: string }> = [];
  const preserveCallIds = options?.preserveCallIds;

  for (let i = 0; i < history.length; i++) {
    if (history[i].role !== 'model') continue;

    const scan = scanModelTurn(history, i);
    if (scan.expected.size === 0) continue;

    const plan = planRepair(scan);
    if (preserveCallIds && preserveCallIds.size > 0) {
      plan.synthesizeIds = plan.synthesizeIds.filter(
        ([id]) => !preserveCallIds.has(id),
      );
    }
    if (plan.synthesizeIds.length === 0 && plan.removalTargets.length === 0) {
      continue;
    }

    const { insertedBefore } = applyRepair(history, plan, reason);
    // Only synthesized ids feed `injected` — hoisted ids reference real
    // frs that were ALREADY in history before this pass (just
    // relocated), so the scheduler's dedup naturally handles them.
    for (const [callId, name] of plan.synthesizeIds) {
      injected.push({ callId, name });
    }
    droppedDuplicates.push(...plan.droppedDuplicates);
    // Advance past any freshly-inserted user turn so the outer loop
    // doesn't revisit it. Keeps the walk linear-time.
    i += insertedBefore;
  }

  return { injected, droppedDuplicates };
}

/**
 * Chat session that enables sending messages to the model with previous
 * conversation context.
 *
 * @remarks
 * The session maintains all the turns between user and model.
 */
const SESSION_START_CONTEXT_SENTINEL_START =
  '<qwen:session-start-context hidden="true">';
const SESSION_START_CONTEXT_SENTINEL_END = '</qwen:session-start-context>';
const SESSION_START_CONTEXT_HEADER = 'SessionStart additional context';

function buildSessionStartContextBlock(extraInstruction: string): string {
  return `\n\n${SESSION_START_CONTEXT_SENTINEL_START}\n${SESSION_START_CONTEXT_HEADER}:\n${extraInstruction}\n${SESSION_START_CONTEXT_SENTINEL_END}`;
}

function stripTrailingSessionStartContextBlock(
  systemInstruction: string,
): string {
  const startIndex = systemInstruction.lastIndexOf(
    `\n\n${SESSION_START_CONTEXT_SENTINEL_START}\n${SESSION_START_CONTEXT_HEADER}:\n`,
  );
  if (startIndex === -1) {
    return systemInstruction;
  }

  const endIndex = systemInstruction.indexOf(
    `\n${SESSION_START_CONTEXT_SENTINEL_END}`,
    startIndex,
  );
  if (endIndex === -1) {
    return systemInstruction;
  }

  return systemInstruction.slice(0, startIndex);
}

export class LlmChat {
  private historyReplacementRevision = 0;

  getHistoryReplacementRevision(): number {
    return this.historyReplacementRevision;
  }

  /**
   * The per-response output-token limit the send layer last used — clamp,
   * escalation, or user override. `Turn` reads it when a `MAX_TOKENS` cut
   * truncates a tool call so the scheduler's rejection can name the budget
   * (#16417). One send stale is fine: the value is refreshed at every clamp
   * and every escalation before the retry goes out.
   */
  private lastRequestMaxOutputTokens: number | undefined;

  getLastRequestMaxOutputTokens(): number | undefined {
    return this.lastRequestMaxOutputTokens;
  }

  // A promise to represent the current state of the message being sent to the
  // model.
  private sendPromise: Promise<void> = Promise.resolve();

  /**
   * Per-chat last-prompt-token-count, populated from `usageMetadata` on each
   * model response. Used by the compaction threshold check so that subagents
   * (which intentionally don't write to the global telemetry singleton) can
   * still make compaction decisions based on their *own* context size.
   */
  private memorySnapshotsVisible: boolean | undefined;
  private unaccountedContextSnapshots = new WeakSet<Part>();
  private permissionContextEnabled = false;
  private lastPromptTokenCount = 0;
  private lastPromptTokenCountIsEstimated = false;
  /**
   * This chat's last successful usage report, kept only to size the next
   * send's tool results (#2566): the route it came from, its prompt+output
   * tokens and the exact history it covered, and consumed by every dispatch.
   * The route key and the history length/identity-prefix predicate reject an
   * anchor whose history moved out from under it; the clears at
   * `setLastPromptTokenCount` and at dispatch are load-bearing instead, because
   * neither touches the history that predicate compares. An identity-preserving
   * rewrite of covered history is not rejected by it either.
   */
  private toolBudgetUsageAnchor?: {
    routeKey: string;
    tokens: number;
    history: Content[];
  };
  private toolBudgetFixedInputVersion = 0;
  private systemInstructionResolver?: (model: string) => string;
  private sessionStartContext?: string;
  private requestSystemInstruction?: GenerateContentConfig['systemInstruction'];
  private dispatchedRequest?: DispatchedLlmRequest;
  /** Provenances already reported at dispatch, so a retry is not recounted. */
  private readonly injectedToolResults = new WeakSet<ToolOutputProvenance>();

  /**
   * Per-chat output-token count from the previous model response. The
   * previous response is appended to local history after `promptTokenCount`
   * was reported, so steady-state prompt estimates add this value to avoid
   * under-counting the next request near the hard compaction threshold.
   */
  private lastOutputTokenCount = 0;

  /**
   * Per-chat last cached-content token count from usageMetadata. Mirrors
   * UiTelemetryService for the main session so /context in a `serve`
   * daemon does not subtract another session's cache from this chat's
   * total (#12047).
   */
  private lastCachedContentTokenCount = 0;

  /**
   * Route identity (model + auth type + endpoint; see
   * Config.getModelRouteIdentity) of the content generator that produced
   * the counts above. API-reported sizes are wire-specific: one route's
   * count cannot size another route's serialization (#9454). Undefined
   * until the first count is recorded.
   */
  private tokenCountsRouteKey: string | undefined = undefined;

  /**
   * Token counts retained for routes other than the one currently owning
   * the slots above, keyed by route identity (#9506). Crossing routes
   * retains the current slots here and adopts the target's entry back
   * instead of destroying the value: API-reported sizes are per-route
   * state that a later turn on the same route still needs — most
   * critically the session-token-limit gate, whose keyed read would
   * otherwise see 0 after any foreign-route touch between turns.
   * Invariant: never holds an entry for {@link tokenCountsRouteKey}.
   */
  private readonly tokenCountsByRouteKey = new Map<
    string,
    {
      promptTokenCount: number;
      promptTokenCountIsEstimated: boolean;
      outputTokenCount: number;
      cachedContentTokenCount: number;
    }
  >();

  /**
   * Number of consecutive auto-compaction failures for this chat. The
   * cheap-gate NOOPs once this reaches MAX_CONSECUTIVE_FAILURES (default 3)
   * until a successful compress (forced or not) resets it to 0. Replaces the
   * single-shot hasFailedCompressionAttempt lock that previously disabled
   * auto-compaction for the rest of the session on any failure.
   *
   * SEMANTICS (R5.3): this counter tracks "non-force, non-hard-rescue
   * consecutive failures", NOT every failure literally.
   *   - Auto-compaction failures (cheap-gate path): increment by 1.
   *   - Manual `/compress` failures: skipped (`force=true` → `!force`
   *     guard in the failure branch).
   *   - Hard-tier rescue failures: skipped here because force=true bypasses
   *     this breaker; bounded separately by hardRescueFailureCount.
   *   - Reactive overflow failures: explicitly incremented in the overflow
   *     handler so N repeated reactive failures still trip this breaker.
   *
   * If you're debugging "why is hard-rescue firing but the counter is 0",
   * that's by design.
   */
  private consecutiveFailures = 0;

  /**
   * Number of failed hard-tier rescue attempts for this chat. Hard rescue is
   * forced and therefore bypasses the cheap-gate breaker, so it needs its own
   * bound to avoid spending one compression side-query on every send when
   * history repeatedly cannot shrink. NOOP counts toward this bound because
   * it leaves the prompt oversized and would otherwise spend one compression
   * side-query on every send. COMPRESSED resets this unless the
   * post-compression hard-limit guard still rejects the send.
   */
  private hardRescueFailureCount = 0;

  /**
   * Partial-push markers — index of the in-memory `model[partial fc]`
   * and the matching deferred JSONL record. See the canonical note
   * above `ORPHAN_TOOL_USE_REPAIR_REASON` for the lifecycle and the
   * wedge they prevent.
   */
  private pendingPartialAssistantTurnIndex: number | null = null;
  private pendingPartialAssistantRecord:
    | Parameters<ChatRecordingService['recordAssistantTurn']>[0]
    | null = null;

  /**
   * MAX_TOKENS output-recovery turns whose durable JSONL record is deferred.
   * The recovery loop merges the split model turns back into one turn in
   * `this.history` (via `coalesceRecoveryPairs`), but the transcript record is
   * append-only and cannot be merged after the fact. So each MAX_TOKENS turn
   * and its continuations stash their record args here instead of writing
   * immediately, and the recovery block flushes exactly one merged record
   * (derived from the coalesced history turn) once recovery settles — keeping
   * the durable message projection aligned with live history, including
   * non-text payloads. A list, so every degraded exit
   * (escalation discard, functionCall skip, abandonment) stays lossless.
   */
  private deferredMaxTokensRecords: Array<{
    record: Parameters<ChatRecordingService['recordAssistantTurn']>[0];
    modelContent: Content;
  }> = [];
  private deferredMaxTokensRecordTarget: Content | undefined;
  private activeRecoveryUserContent: Content | undefined;
  private activeRecoveryModelContent: Content | undefined;
  private recoveryDisplayContent: Content | undefined;

  private historyMutationVersion = 0;

  /**
   * The first closed finish reason the in-flight `processStreamResponse`
   * observed, if any. On a tool-result continuation the finish reason is
   * deferred off the yielded chunks and re-emitted only on success, so on
   * a failed attempt the send loop's `lastFinishReason` never sees the
   * close; this side channel is what the continuation veto consults
   * instead. Reset per attempt alongside `lastFinishReason`.
   */
  private lastObservedClosedFinishReason: string | undefined;

  private readonly imagePayloadStore = new InMemoryImagePayloadStore();

  /**
   * Monotonically counts user-content pushes that survived into history.
   * Incremented when `sendMessageStream` pushes the user content and decremented
   * only if that same push is rolled back on a setup-time failure. Auto-
   * compression mutates history length but never touches this counter, so a
   * caller (the Retry strip/restore in client.ts) can snapshot it and tell
   * whether the re-submitted content actually landed — a history-length delta
   * can't, since compression shrinks history independently of the push.
   */
  private userContentPushCount = 0;
  private manualPlanExitNoticesEnabled = false;
  private completedToolCallIds: string[] = [];
  private compressionObserver?: ChatCompressionObserver;
  private compressionObserverOptions?: ChatCompressionObserverOptions;

  setCompressionObserver(
    observer?: ChatCompressionObserver,
    options?: ChatCompressionObserverOptions,
  ): void {
    this.compressionObserver = observer;
    this.compressionObserverOptions = options;
  }

  private async recordCompression(
    payload: ChatCompressionRecordPayload,
  ): Promise<void> {
    if (this.compressionObserver) {
      const compressedHistory = [
        ...withoutCompactionTranscriptHint(payload.compressedHistory),
      ];
      const promptIds = compressedHistory.map(
        (content) => getApiHistoryPromptId(content) ?? null,
      );
      await this.compressionObserver({
        ...payload,
        compressedHistory,
        contextPrefixLength: getStartupContextLength(compressedHistory, {
          includeCompressed: true,
        }),
        ...(promptIds.some(Boolean) ? { promptIds } : {}),
      });
    }
    this.chatRecordingService?.recordChatCompression(payload);
  }

  setCompletedToolCallIds(toolCallIds: readonly string[] | undefined): void {
    this.completedToolCallIds = [...new Set(toolCallIds)].filter(
      (id) => completedToolCallBoundary(this.history, [id]) > 0,
    );
  }

  getCompletedToolCallIds(): readonly string[] {
    return [...this.completedToolCallIds];
  }

  getHistoryForRecovery(count?: number): Content[] {
    const boundary = recoveryHistoryBoundary(
      this.history,
      this.completedToolCallIds,
    );
    const countAnchor =
      count === undefined
        ? this.history.length
        : effectiveHistoryEnd(this.history);
    const start =
      count === undefined
        ? boundary
        : Math.max(boundary, countAnchor - Math.max(0, count));
    // count limits meaningful history, not the notification/agent suffix.
    // Keep the full suffix: retry may pop it, so truncation would lose replay.
    return this.history.slice(start).map(copyContentContainer);
  }

  /**
   * True for forked/speculative chats built by `createForkedChat` on the
   * parent's Config. They share the parent's ToolRegistry (and the single
   * SkillTool tracking instance) while rewriting only a copy of a parent
   * history slice, so their rewrites must not touch loaded-skill tracking —
   * only the chat owning the authoritative session may.
   */
  isForkedChat = false;

  /**
   * Reset both partial-push markers in lockstep. Every history-mutation
   * site uses this — single-field resets are a bug because the fields
   * are always paired by lifecycle.
   */
  private clearPendingPartialState(): void {
    this.pendingPartialAssistantTurnIndex = null;
    this.pendingPartialAssistantRecord = null;
  }

  private clearDeferredMaxTokensRecords(): void {
    this.deferredMaxTokensRecords.length = 0;
    this.deferredMaxTokensRecordTarget = undefined;
  }

  private settleDeferredMaxTokensRecords(): void {
    // A suspended recovery may still have delivered only a prefix of its
    // buffered output; its abandonment path owns the final record boundary.
    if (this.activeRecoveryUserContent) return;
    const target = this.deferredMaxTokensRecordTarget;
    if (target && this.history.includes(target)) {
      this.flushDeferredMaxTokensRecords();
    } else {
      this.clearDeferredMaxTokensRecords();
    }
  }

  private flushDeferredMaxTokensRecords(): void {
    const records = this.deferredMaxTokensRecords;
    const mergedTurn = this.deferredMaxTokensRecordTarget;
    this.deferredMaxTokensRecords = [];
    this.deferredMaxTokensRecordTarget = undefined;
    if (records.length === 0) return;

    if (mergedTurn?.role !== 'model' || !this.history.includes(mergedTurn)) {
      debugLogger.warn(
        `[MAX_TOKENS_DEFER] Dropping ${records.length} deferred record(s): ` +
          'their model turn no longer survives in live history.',
      );
      return;
    }
    const ownedRecords = records.filter(
      ({ modelContent }) => modelContent === mergedTurn,
    );
    if (ownedRecords.length === 0) {
      debugLogger.warn(
        `[MAX_TOKENS_DEFER] Dropping ${records.length} deferred record(s): ` +
          'none belong to the surviving model turn.',
      );
      return;
    }
    const finalRecord = ownedRecords[ownedRecords.length - 1]!.record;
    const hasResumeBoundary = (
      record: Parameters<ChatRecordingService['recordAssistantTurn']>[0],
    ) => hasResumeTokenCountsUsage(record.tokens);
    const latestRecordWithResumeBoundary = ownedRecords.findLast(({ record }) =>
      hasResumeBoundary(record),
    )?.record;
    const latestRecordWithTokens = ownedRecords.findLast(
      ({ record }) => record.tokens !== undefined,
    )?.record;
    try {
      const usageRecord = hasResumeBoundary(finalRecord)
        ? finalRecord
        : (latestRecordWithResumeBoundary ??
          (finalRecord.tokens ? finalRecord : latestRecordWithTokens));
      const reusedEarlierResumeBoundary =
        usageRecord !== undefined && usageRecord !== finalRecord;
      const resumeBoundaryIsEstimated =
        reusedEarlierResumeBoundary ||
        usageRecord?.usageMetadataIsEstimated === true;
      if (resumeBoundaryIsEstimated) {
        this.lastPromptTokenCountIsEstimated = true;
      }
      this.chatRecordingService?.recordAssistantTurn({
        ...finalRecord,
        tokens: usageRecord?.tokens,
        usageMetadataIsEstimated: resumeBoundaryIsEstimated,
        goalTokensAlreadyAccumulated: usageRecord?.goalTokensAlreadyAccumulated,
        message: buildRecordMessageFromHistoryParts(mergedTurn.parts ?? []),
      });
    } catch (error) {
      debugLogger.error(
        '[RECOVERY_FLUSH] Failed to persist deferred JSONL record: ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private popPendingPartialAssistantTurn(): void {
    const idx = this.pendingPartialAssistantTurnIndex;
    if (idx === null) return;
    if (this.history.length > idx && this.history[idx]?.role === 'model') {
      this.history.splice(idx, 1);
    } else {
      debugLogger.warn(
        `[PARTIAL_POP] Splice skipped: idx=${idx}, ` +
          `historyLength=${this.history.length}, ` +
          `roleAtIdx=${this.history[idx]?.role ?? 'undefined'}`,
      );
    }
    this.clearPendingPartialState();
  }

  /**
   * Creates a new LlmChat instance.
   *
   * @param config - The configuration object.
   * @param generationConfig - Optional generation configuration.
   * @param history - Optional initial conversation history.
   * @param chatRecordingService - Optional recording service. If provided, chat
   *   messages will be recorded.
   * @param telemetryService - Optional UI telemetry service. When provided,
   *   prompt token counts are reported on each API response. Pass `undefined`
   *   for sub-agent chats to avoid overwriting the main agent's context usage.
   */
  constructor(
    private readonly config: Config,
    private generationConfig: GenerateContentConfig = {},
    private history: Content[] = [],
    private readonly chatRecordingService?: ChatRecordingService,
    private readonly telemetryService?: UiTelemetryService,
  ) {
    if (!chatRecordingService) {
      this.history = withoutCompactionTranscriptHint(history);
    }
    validateHistory(this.history);
    markCompressedHistory(this.history);
    this.redactApprovedPlansFromLoadedHistory();
    this.markToolResultsInjected(this.history);
    this.permissionContextEnabled = !!findLatestPermissionContext(this.history);
  }

  /**
   * Marks every provenance in `contents` as already reported, so the next
   * dispatch does not re-emit its `tool_result_injected` event. Callers hand
   * this only parts another chat already reported — loaded/restored history
   * and the speculation-accept replay. Results parked through `addHistory`
   * for a later turn have NOT been submitted yet and must stay unmarked, or
   * their one owed injection event is suppressed permanently.
   */
  markToolResultsInjected(contents: readonly Content[]): void {
    for (const content of contents)
      for (const part of content.parts ?? []) {
        const provenance = getToolOutputProvenance(part);
        if (provenance) this.injectedToolResults.add(provenance);
      }
  }

  enableManualPlanExitNotices(): void {
    this.manualPlanExitNoticesEnabled = true;
  }

  enablePermissionContext(): void {
    this.permissionContextEnabled = true;
  }

  /**
   * Identity of the currently active model route. Optional chaining keeps
   * partial Config test mocks (`{} as Config`) from throwing on count
   * reads/writes; a missing identity degrades to one stable key, i.e. no
   * route-change invalidation.
   */
  private currentRouteKey(): string {
    return this.config.getModelRouteIdentity?.() ?? '';
  }

  private memorySnapshotsBecameVisible(visible: boolean): boolean {
    return (
      this.memorySnapshotsVisible !== true &&
      visible &&
      findLatestAutoMemorySnapshot(this.history) !== undefined
    );
  }

  /**
   * Make the single-slot token counters describe the route identified by
   * `targetRouteKey` (default: the active route). Counts recorded for a
   * different route must not anchor admission, output clamping, or
   * compression decisions for this one (`/model` switches rebuild the
   * content generator but keep this chat instance; #9454).
   *
   * The crossing is NON-DESTRUCTIVE (#9506): the current slots are
   * retained in {@link tokenCountsByRouteKey} under their own route key,
   * and the target's retained entry — if any — is adopted back into the
   * slots. Zeroing a foreign count outright let any foreign-route touch
   * between two turns destroy the value before the session-token-limit
   * gate (the only yield site of `SessionTokenLimitExceeded`) could read
   * it back keyed by its request route. With retention, a route with no
   * counts of its own still falls back to the history-walk estimate
   * (slots 0), with reactive overflow recovery as the safety net, while a
   * turn returning to a route that has counts reads the exact
   * API-reported values.
   *
   * Defaults to comparing against the ACTIVE route (lazy reads on the
   * getters). Send paths pass the route the upcoming request actually
   * targets so a foreign count cannot anchor that request's decisions even
   * when the active route owns it — e.g. an exact `\0` route selector, or
   * a non-exact send whose `model` param overrides the active model.
   *
   * The telemetry mirror is display-only state: it is resynchronized here
   * (adopted or zeroed alongside the slots), so between a `/model` switch
   * and the next chat touch the UI counters may briefly show the previous
   * route's counts. Decision paths never read the mirror, only the
   * route-aware chat getters above.
   */
  private adoptTokenCountsForRoute(targetRouteKey?: string): void {
    const memorySnapshotsVisible = Boolean(
      this.config.getAutoMemoryContext?.(),
    );
    if (this.memorySnapshotsBecameVisible(memorySnapshotsVisible)) {
      // A suppressed request cannot account for catalogs that are visible
      // again. Invalidate every route before adoption. The opposite flip
      // (visible -> suppressed) deliberately keeps the authoritative count:
      // it over-states by the retained snapshots the next request strips, but
      // that is the conservative direction for the output clamp and is
      // replaced by the next usage report, whereas discarding the anchor falls
      // back to a walk that under-counts by the full system/tool overhead.
      this.lastPromptTokenCount = 0;
      this.lastPromptTokenCountIsEstimated = false;
      this.lastOutputTokenCount = 0;
      this.lastCachedContentTokenCount = 0;
      this.tokenCountsByRouteKey.clear();
      this.telemetryService?.setLastPromptTokenCount(0);
      this.telemetryService?.setLastCachedContentTokenCount(0);
    }
    this.memorySnapshotsVisible = memorySnapshotsVisible;
    if (
      this.lastPromptTokenCount === 0 &&
      this.lastOutputTokenCount === 0 &&
      this.tokenCountsByRouteKey.size === 0
    ) {
      return;
    }
    // Resolve the active-route default only AFTER the zero-count fast path:
    // computing a route identity (SHA-256 digest + config lookups) on every
    // count read while both counts are 0 (and nothing is retained) would
    // defeat the guard above.
    targetRouteKey ??= this.currentRouteKey();
    if (this.tokenCountsRouteKey === targetRouteKey) {
      return;
    }
    const retained = this.tokenCountsByRouteKey.get(targetRouteKey);
    if (retained) {
      this.tokenCountsByRouteKey.delete(targetRouteKey);
      this.retainCurrentTokenCounts();
      debugLogger.debug(
        `[token-counts] restoring retained counts for route ${targetRouteKey}`,
      );
      this.lastPromptTokenCount = retained.promptTokenCount;
      this.lastPromptTokenCountIsEstimated =
        retained.promptTokenCountIsEstimated;
      this.lastOutputTokenCount = retained.outputTokenCount;
      this.lastCachedContentTokenCount = retained.cachedContentTokenCount;
      this.tokenCountsRouteKey = targetRouteKey;
      this.telemetryService?.setLastPromptTokenCount(retained.promptTokenCount);
      this.telemetryService?.setLastCachedContentTokenCount(
        retained.cachedContentTokenCount,
      );
      return;
    }
    debugLogger.debug(
      `[token-counts] route changed; retaining counts recorded for ` +
        `${this.tokenCountsRouteKey ?? 'unknown'} (now ${targetRouteKey})`,
    );
    this.retainCurrentTokenCounts();
    // Raw assignment on purpose: setLastPromptTokenCount would re-attribute
    // the zero slot to the ACTIVE route. The slot is attributed to the
    // TARGET route instead so it can never collide with the just-retained
    // entry (retained under the evicted slot's key, which differs from the
    // target) — a colliding key would make the next keyed read for the
    // retained route early-return the zero slot without consulting the map.
    this.lastPromptTokenCount = 0;
    this.lastPromptTokenCountIsEstimated = false;
    this.lastOutputTokenCount = 0;
    this.lastCachedContentTokenCount = 0;
    this.tokenCountsRouteKey = targetRouteKey;
    // Keep the telemetry mirror in sync, or the UI context counters
    // and compression banners keep reading the foreign count. The cached
    // content count belongs to the same foreign route's last response.
    this.telemetryService?.setLastPromptTokenCount(0);
    this.telemetryService?.setLastCachedContentTokenCount(0);
  }

  /**
   * Save the current slots into {@link tokenCountsByRouteKey} under their
   * owning route key so a later read keyed back to that route restores the
   * exact API-reported values. Zero slots carry nothing worth retaining;
   * the cached-content count is carried in the per-chat slot and retained
   * with it so a route switch cannot substitute another session's value.
   */
  private retainCurrentTokenCounts(): void {
    if (
      this.tokenCountsRouteKey === undefined ||
      (this.lastPromptTokenCount === 0 && this.lastOutputTokenCount === 0)
    ) {
      return;
    }
    if (this.tokenCountsByRouteKey.size >= MAX_RETAINED_ROUTE_COUNTS) {
      const oldestKey = this.tokenCountsByRouteKey.keys().next().value;
      if (oldestKey !== undefined) {
        this.tokenCountsByRouteKey.delete(oldestKey);
      }
    }
    this.tokenCountsByRouteKey.set(this.tokenCountsRouteKey, {
      promptTokenCount: this.lastPromptTokenCount,
      promptTokenCountIsEstimated: this.lastPromptTokenCountIsEstimated,
      outputTokenCount: this.lastOutputTokenCount,
      cachedContentTokenCount: this.lastCachedContentTokenCount,
    });
  }

  /**
   * Most recent prompt-token count reported by the model for *this* chat,
   * mirroring the value in {@link UiTelemetryService} for the main session.
   * Subagent chats have no telemetry service wired but still need a per-chat
   * count for compaction decisions, so this is always populated regardless
   * of whether the global telemetry is updated.
   */
  getLastPromptTokenCount(targetRouteKey?: string): number {
    this.adoptTokenCountsForRoute(targetRouteKey);
    return this.lastPromptTokenCount;
  }

  /** Reads the active route's prompt count without mutating chat or telemetry state. */
  peekLastPromptTokenCount(): number {
    if (
      (this.lastPromptTokenCount === 0 &&
        this.tokenCountsByRouteKey.size === 0) ||
      this.memorySnapshotsBecameVisible(
        Boolean(this.config.getAutoMemoryContext?.()),
      )
    ) {
      return 0;
    }
    const routeKey = this.currentRouteKey();
    return routeKey === this.tokenCountsRouteKey
      ? this.lastPromptTokenCount
      : (this.tokenCountsByRouteKey.get(routeKey)?.promptTokenCount ?? 0);
  }

  /** Previous model-response tokens used by the next prompt estimate. */
  getLastOutputTokenCount(): number {
    this.adoptTokenCountsForRoute();
    return this.lastOutputTokenCount;
  }

  /**
   * Most recent cached-content token count reported by the model for *this*
   * chat. Prefer this over {@link UiTelemetryService} in multi-session
   * daemons (#12047).
   */
  getLastCachedContentTokenCount(targetRouteKey?: string): number {
    this.adoptTokenCountsForRoute(targetRouteKey);
    return this.lastCachedContentTokenCount;
  }

  /**
   * Builds request contents for the content generator without deep-cloning the
   * whole chat history. This is an internal hot path: long sessions can make a
   * full `structuredClone` larger than the remaining V8 heap headroom.
   *
   * Public history readers still use {@link getHistory}, which returns a
   * defensive deep copy for caller mutation safety.
   */
  private getRequestHistory(
    currentUserContent?: Content,
    history = this.history,
  ): Content[] {
    // Keep the stored history intact so rewinding uses the current setting.
    history = projectBundledGeneratedUiSkill(history, this.config);
    const curatedHistory = extractCuratedHistory(
      this.config.getAutoMemoryContext?.()
        ? history
        : withoutAutoMemorySnapshots(history),
    );
    const { maxRecentImages, imagePayloadThreshold } = resolveCompactionTuning(
      this.config.getChatCompression(),
    );
    let replaced: ReturnType<typeof replaceImagePayloadsInPlace> = [];
    if (countAllInlineImages(curatedHistory) >= imagePayloadThreshold) {
      const skipEntry = currentUserContent
        ? curatedHistory.find(
            (c) =>
              c === currentUserContent ||
              (c.role === 'user' &&
                currentUserContent.parts?.some((p) => c.parts?.includes(p))),
          )
        : undefined;
      replaced = replaceImagePayloadsInPlace(
        curatedHistory,
        this.imagePayloadStore,
        skipEntry,
      );
    }
    const requestHistory = curatedHistory.map(copyContentContainer);
    const reattachParts = buildReattachParts(
      replaced,
      maxRecentImages,
      requestHistory,
      this.imagePayloadStore,
    );
    if (reattachParts.length > 0) {
      const last = requestHistory.at(-1);
      if (last?.role === 'user') {
        last.parts = [...(last.parts ?? []), ...reattachParts];
      } else {
        requestHistory.push({ role: 'user', parts: reattachParts });
      }
    }
    return requestHistory;
  }

  private getRequestHistoryForRoute(
    currentUserContent: Content | undefined,
    supportedModalities: InputModalities,
    retainMemorySnapshot = true,
  ): Content[] {
    const catalog = this.config.getAutoMemoryContext?.() ?? '';
    const snapshot = getAutoMemorySnapshot(this.history, catalog);
    const permissionSnapshot = this.permissionContextEnabled
      ? getPermissionContextSnapshot(
          this.history,
          this.config.getApprovalMode(),
        )
      : undefined;
    // A request-only recovery catalog replaces, rather than follows, stale snapshots.
    let history = !snapshot
      ? this.history
      : retainMemorySnapshot
        ? [...this.history]
        : withoutAutoMemorySnapshots(this.history);
    if (permissionSnapshot) {
      if (history === this.history) history = [...history];
      appendPermissionContext(history, permissionSnapshot);
    }
    if (snapshot && retainMemorySnapshot) {
      appendAutoMemorySnapshot(history, snapshot);
    }
    const request = slimCompactionInput(
      this.getRequestHistory(currentUserContent, history),
      supportedModalities,
    ).slimmedHistory;
    if (permissionSnapshot && retainMemorySnapshot) {
      this.history = history;
      this.chatRecordingService?.recordPermissionContextSnapshot(
        permissionSnapshot,
      );
      this.unaccountedContextSnapshots.add(permissionSnapshot);
    }
    if (snapshot && retainMemorySnapshot) {
      this.history = history;
      this.chatRecordingService?.recordMemoryCatalogSnapshot(snapshot);
      this.unaccountedContextSnapshots.add(snapshot);
    }
    // Recovery controls are removed after continuation and cannot own a durable snapshot.
    const withCatalog =
      snapshot && !retainMemorySnapshot
        ? appendAutoMemoryContext(request, catalog)
        : request;
    // Every user entry in this request copy is reordered the same way, so an
    // entry's wire shape does not depend on its position; stored history keeps
    // the shape the transcript and resume read.
    return currentUserContent
      ? movePromptContextAheadOfUserText(withCatalog)
      : withCatalog;
  }

  /**
   * Seed the last-prompt-token-count for chats created with inherited
   * history (forks, subagents, speculation). Without this, the auto-compress
   * threshold check sees `0` and refuses to compress — so the first API call
   * can 400 from oversized history. Callers pass the parent chat's
   * `getLastPromptTokenCount()` here. This also clears any remembered
   * previous-response output and cached-content token counts because the
   * seeded prompt count comes from a different chat instance and should not
   * inherit this chat's last response metadata.
   */
  setLastPromptTokenCount(count: number, isEstimated = false): void {
    this.toolBudgetUsageAnchor = undefined;
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    this.memorySnapshotsVisible = Boolean(this.config.getAutoMemoryContext?.());
    this.lastPromptTokenCount = count;
    this.lastPromptTokenCountIsEstimated = isEstimated;
    this.lastOutputTokenCount = 0;
    this.lastCachedContentTokenCount = 0;
    this.telemetryService?.setLastCachedContentTokenCount(0);
    this.tokenCountsRouteKey = this.currentRouteKey();
    // A fresh count supersedes anything this route retained while another
    // route owned the slots. Without the delete this writer alone among the
    // count writers would leave an entry for tokenCountsRouteKey behind,
    // breaking the map's documented invariant (#9506).
    this.tokenCountsByRouteKey.delete(this.tokenCountsRouteKey);
  }

  isLastPromptTokenCountEstimated(): boolean {
    this.adoptTokenCountsForRoute();
    return this.lastPromptTokenCountIsEstimated;
  }

  private promptCountIsEstimateDerived(): boolean {
    return (
      this.lastPromptTokenCount === 0 || this.lastPromptTokenCountIsEstimated
    );
  }

  /**
   * Seed the restored prompt and previous-response output token counts in one
   * step. Resume restores chat history plus both counters and their provenance
   * from the same checkpoint, so callers must avoid the normal
   * setLastPromptTokenCount() clearing behavior.
   */
  seedResumeTokenCounts(
    promptTokenCount: number,
    outputTokenCount: number,
    isEstimated = false,
  ): void {
    this.toolBudgetUsageAnchor = undefined;
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    // Usage saved with legacy memory on already counts visible snapshots. The
    // rare suppressed-at-save resume relies on the pad and reactive recovery.
    this.memorySnapshotsVisible = Boolean(this.config.getAutoMemoryContext?.());
    this.lastPromptTokenCount = Number.isFinite(promptTokenCount)
      ? Math.max(0, promptTokenCount)
      : 0;
    this.lastPromptTokenCountIsEstimated = isEstimated;
    this.lastOutputTokenCount = Number.isFinite(outputTokenCount)
      ? Math.max(0, outputTokenCount)
      : 0;
    // Attribute the seeded counts to the active route so a model switch
    // after resume invalidates them like any API-reported count. (Detecting
    // a route that already differed at save time requires persisting route
    // identity in the session transcript; tracked as a follow-up to #9454.)
    this.tokenCountsRouteKey = this.currentRouteKey();
    // A fresh seed supersedes any count this route retained while another
    // route owned the slots (#9506).
    this.tokenCountsByRouteKey.delete(this.tokenCountsRouteKey);
  }

  private recoveryCompressionNoopInfo(): ChatCompressionInfo {
    const originalTokenCount =
      this.lastPromptTokenCount || estimateContentTokens(this.history);
    const isEstimated =
      this.lastPromptTokenCount === 0 || this.promptCountIsEstimateDerived();
    return {
      originalTokenCount,
      newTokenCount: originalTokenCount,
      originalTokenCountIsEstimated: isEstimated,
      newTokenCountIsEstimated: isEstimated,
      compressionStatus: CompressionStatus.NOOP,
    };
  }

  /**
   * Attempt to compress this chat's history.
   *
   * Returns the compression info regardless of outcome. On a successful
   * compaction (`COMPRESSED`), this method has already mutated the chat's
   * history, recorded the event to `chatRecordingService` (if wired and
   * unless `options.deferChatCompressionRecord` is set), and updated both
   * the per-chat token count and (when wired) the global telemetry singleton.
   * Deferred callers are responsible for recording after their own
   * post-compression guards pass.
   */
  async tryCompress(
    promptId: string,
    force = false,
    signal?: AbortSignal,
    options?: TryCompressOptions,
  ): Promise<ChatCompressionInfo> {
    if (
      this.activeRecoveryUserContent ||
      this.deferredMaxTokensRecords.length > 0
    ) {
      return this.recoveryCompressionNoopInfo();
    }
    // Counts from a pre-switch route must not anchor compression admission
    // or sizing for this route (#9454). In-send callers pass the request
    // route so the adoption never re-adopts the active route's retained
    // counts mid-send (#9506).
    this.adoptTokenCountsForRoute(options?.requestRouteKey);

    const originalTokenCountOverride = options?.originalTokenCountOverride;
    // Provenance follows the count source selected for THIS attempt, not
    // which inputs merely happen to be present:
    // - an override is authoritative only when it carries a provider-reported
    //   count (reactive overflow `actualTokens`); limit/config/default
    //   fallbacks stay estimated;
    // - a caller-precomputed effective count (auto-compaction / hard-tier
    //   rescue) always folds in locally estimated parts (pending user
    //   message, previous output), so it stays estimated even when the
    //   stored baseline came from the API;
    // - otherwise the count is the stored lastPromptTokenCount and inherits
    //   the provenance tracked for it.
    const originalTokenCountIsEstimated =
      originalTokenCountOverride !== undefined
        ? originalTokenCountOverride.isEstimated
        : options?.precomputedEffectiveTokens !== undefined ||
          this.promptCountIsEstimateDerived();
    const originalTokenCount =
      originalTokenCountOverride !== undefined
        ? originalTokenCountOverride.count
        : originalTokenCountIsEstimated
          ? (options?.precomputedEffectiveTokens ??
            estimateContentTokens(
              options?.pendingUserMessage
                ? [...this.getHistoryShallow(true), options.pendingUserMessage]
                : this.getHistoryShallow(true),
              resolveSlimmingConfig(this.config.getChatCompression())
                .imageTokenEstimate,
            ))
          : this.lastPromptTokenCount;
    debugLogger.debug(
      `[compaction] token-count provenance: prompt_id=${promptId}, ` +
        `originalTokenCount=${originalTokenCount}, ` +
        `estimated=${originalTokenCountIsEstimated}`,
    );
    const service = new ChatCompressionService();
    const { newHistory, info } = await service.compress(this, {
      promptId,
      force,
      config: this.config,
      consecutiveFailures: this.consecutiveFailures,
      originalTokenCount,
      unaccountedOutputTokens:
        !originalTokenCountIsEstimated &&
        originalTokenCountOverride === undefined
          ? this.lastOutputTokenCount
          : 0,
      pendingUserMessage: options?.pendingUserMessage,
      precomputedEffectiveTokens: options?.precomputedEffectiveTokens,
      observedServerCeiling: options?.observedServerCeiling,
      observedServerCeilingKind: options?.observedServerCeilingKind,
      requestRouteKey: options?.requestRouteKey,
      requestGenerationConfig: options?.requestGenerationConfig,
      trigger: options?.trigger,
      customInstructions: options?.customInstructions,
      requestPayloadTooLarge: options?.requestPayloadTooLarge,
      signal,
      restoreRecentFiles: this.compressionObserverOptions?.restoreRecentFiles,
      getExistingTranscriptPath:
        this.chatRecordingService && !this.isForkedChat
          ? async () => this.chatRecordingService?.getExistingTranscriptPath?.()
          : undefined,
    });
    // The service owns the compression outcome; LlmChat owns the input
    // provenance. Expose it so UIs can mark estimated banner numbers
    // instead of presenting cross-path scale changes as lost context
    // (#9309).
    info.originalTokenCountIsEstimated = originalTokenCountIsEstimated;

    // ChatCompressionService reads the keyless count getters, which adopt
    // the ACTIVE route — flipping the slots away from the request route
    // adopted above whenever the two differ (non-exact override sends).
    // Re-adopt the request route so neither the COMPRESSED stamp below nor
    // the caller's post-compression sizing anchors on the flipped
    // attribution (#9506).
    this.adoptTokenCountsForRoute(options?.requestRouteKey);

    if (info.compressionStatus === CompressionStatus.COMPRESSED && newHistory) {
      // ChatCompressionService owns provenance. Keep a conservative fallback
      // for older/custom implementations that omit the field, but preserve an
      // explicit authoritative `false`.
      info.newTokenCountIsEstimated ??= true;
      if (!options?.deferChatCompressionRecord) {
        // Resume replaces history with this snapshot, so include the pending
        // question and do not share the live array mutated later in the turn.
        await this.recordCompression({
          info,
          compressedHistory: options?.pendingUserMessage
            ? [...newHistory, options.pendingUserMessage]
            : newHistory,
          summaryPrefixLength: info.summaryPrefixLength ?? newHistory.length,
          completedToolCallIds: this.completedToolCallIds,
        });
      }
      this.setHistory(newHistory, this.completedToolCallIds);
      debugLogger.debug('[FILE_READ_CACHE] clear after auto tryCompress');
      this.config.getFileReadCache().clear();
      try {
        await this.config.getExecutionEnvironment?.()?.invalidateReadCache();
      } catch (error) {
        debugLogger.warn(
          'Execution cache invalidation after compression failed',
          error,
        );
      }
      // Compression rewrote the shared history every retained entry sizes,
      // so ALL retained counts are stale — not just the current route's.
      // Drop them, or a later keyed read adopts a pre-compression count and
      // the session-token-limit gate blocks a prompt that fits the
      // compressed history (#9506).
      this.tokenCountsByRouteKey.clear();
      // Loaded-skill tracking was conservatively cleared by the setHistory
      // above — no second sync here.
      this.setLastPromptTokenCount(
        info.newTokenCount,
        info.newTokenCountIsEstimated,
      );
      // setLastPromptTokenCount re-keyed the fresh count to the ACTIVE
      // route, but in-send callers compress for the REQUEST route: the
      // session-token-limit gate reads by that key (client.ts's sole
      // SessionTokenLimitExceeded yield site), and a request that ends
      // without a usage report (abort, 400 — the reactive-overflow path
      // exists for exactly those) never stamps a count of its own. Re-key
      // the fresh count to the request route, retaining it under the
      // active key first: the compressed history is shared, so the count
      // must anchor BOTH routes' next gate reads (#9506).
      if (
        options?.requestRouteKey &&
        this.tokenCountsRouteKey !== options.requestRouteKey
      ) {
        this.retainCurrentTokenCounts();
        this.tokenCountsRouteKey = options.requestRouteKey;
        // Same invariant as the other count writers: the fresh count
        // supersedes anything the request route retained.
        this.tokenCountsByRouteKey.delete(options.requestRouteKey);
      }
      this.telemetryService?.setLastPromptTokenCount(info.newTokenCount);
      // Reset the consecutive-failure counter on success so a forced /compress
      // (or any successful compaction) recovers a chat whose breaker had
      // tripped.
      this.consecutiveFailures = 0;
      this.hardRescueFailureCount = 0;
    } else if (isCompressionFailureStatus(info.compressionStatus)) {
      // Track failed attempts (only count if not forced) so we stop spending
      // compression-API calls on a chat that can't shrink after
      // MAX_CONSECUTIVE_FAILURES strikes in a row.
      if (!force) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          debugLogger.warn(
            `[compaction] circuit breaker tripped after ${this.consecutiveFailures} consecutive failures (cheap-gate path); auto-compaction will NOOP until a successful force compaction resets the counter.`,
          );
        }
      }
    }

    return info;
  }

  /**
   * Fast, rule-based compression without any LLM side-query.
   *
   * Force-runs microcompaction (clear old tool results + media, keep recent N)
   * then strips thinking parts from all model turns.
   */
  compressFast(): {
    info: ChatCompressionInfo;
    microcompactMeta?: MicrocompactMeta;
  } {
    if (
      this.activeRecoveryUserContent ||
      this.deferredMaxTokensRecords.length > 0
    ) {
      return { info: this.recoveryCompressionNoopInfo() };
    }
    // A pre-switch route's count must not anchor fast-compression sizing
    // for the active route (#9454).
    this.adoptTokenCountsForRoute();
    // Use the same estimator on both sides so the NOOP gate compares
    // apples to apples. The API-authoritative lastPromptTokenCount is
    // then adjusted by the estimated delta — never replaced wholesale.
    const beforeEstimate = estimateContentTokens(this.history);
    const projectRoot = this.config.getProjectRoot();
    const targetDir = this.config.getTargetDir?.() ?? projectRoot;
    const owner = this.config.getProjectMemoryOwner?.();

    // Step 1: force microcompaction (clear old tool results + media)
    const mcResult = microcompactHistory(
      this.history,
      null,
      this.config.getClearContextOnIdle(),
      {
        force: true,
        preserveReadFileResult: (filePath) =>
          isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
      },
    );
    const mcMeta = mcResult.meta;

    // Step 2: strip thinking parts from model turns
    const newHistory = mcResult.history
      .map((c) => (c.role === 'model' ? stripThoughtPartsFromContent(c) : c))
      .filter((c): c is Content => c !== null);

    const afterEstimate = estimateContentTokens(newHistory);

    if (afterEstimate >= beforeEstimate) {
      const apiBaseline = this.lastPromptTokenCount || beforeEstimate;
      return {
        info: {
          originalTokenCount: apiBaseline,
          newTokenCount: apiBaseline,
          originalTokenCountIsEstimated: this.promptCountIsEstimateDerived(),
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    const reduction = beforeEstimate - afterEstimate;
    const apiBaseline = this.lastPromptTokenCount || beforeEstimate;
    const baselineIsEstimated = this.promptCountIsEstimateDerived();
    const adjustedTokenCount = Math.max(0, apiBaseline - reduction);

    debugLogger.debug(
      `[compaction] fast token-count provenance: ` +
        `originalTokenCount=${apiBaseline}, estimated=${baselineIsEstimated}`,
    );

    const info: ChatCompressionInfo = {
      originalTokenCount: apiBaseline,
      newTokenCount: adjustedTokenCount,
      originalTokenCountIsEstimated: baselineIsEstimated,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
      triggerReason: 'manual',
    };

    this.chatRecordingService?.recordChatCompression({
      info,
      compressedHistory: newHistory,
      summaryPrefixLength:
        getStartupContextLength(newHistory, { includeCompressed: true }) ||
        undefined,
      completedToolCallIds: this.completedToolCallIds,
    });
    logChatCompression(
      this.config,
      makeChatCompressionEvent({
        tokens_before: info.originalTokenCount,
        tokens_after: info.newTokenCount,
      }),
    );
    this.setHistory(newHistory, this.completedToolCallIds);
    this.lastPromptTokenCount = adjustedTokenCount;
    this.lastPromptTokenCountIsEstimated = true;
    this.lastCachedContentTokenCount = 0;
    this.tokenCountsRouteKey = this.currentRouteKey();
    // Fast compression rewrote the shared history every retained entry
    // sizes, so ALL retained counts are stale — the other routes' entries
    // describe the same pre-compression history (#9506).
    this.tokenCountsByRouteKey.clear();
    this.telemetryService?.setLastPromptTokenCount(adjustedTokenCount);
    this.telemetryService?.setLastCachedContentTokenCount(0);
    this.consecutiveFailures = 0;

    return { info, microcompactMeta: mcMeta };
  }

  setSystemInstruction(sysInstr: string) {
    if (this.generationConfig.systemInstruction !== sysInstr) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
    }
    this.generationConfig.systemInstruction = sysInstr;
  }

  setSystemInstructionResolver(resolver: (model: string) => string): void {
    this.systemInstructionResolver = resolver;
  }

  scopeInheritedSystemInstructionToModel(): void {
    const prompt = this.generationConfig.systemInstruction;
    if (
      typeof prompt !== 'string' ||
      !prompt.includes(QWEN4_MAX_PLAIN_LANGUAGE_GUIDANCE)
    ) {
      return;
    }

    const unstyledPrompt = prompt.replace(
      QWEN4_MAX_PLAIN_LANGUAGE_GUIDANCE,
      '',
    );
    this.setSystemInstructionResolver((model) =>
      model.toLowerCase() === 'qwen4-max' ? prompt : unstyledPrompt,
    );
  }

  private resolveSystemInstruction(model: string): string {
    const instruction = this.systemInstructionResolver!(model);
    return this.sessionStartContext
      ? stripTrailingSessionStartContextBlock(instruction) +
          buildSessionStartContextBlock(this.sessionStartContext)
      : instruction;
  }

  private prepareRequestParams(
    model: string,
    params: SendMessageParameters,
    generation: ContentGeneratorConfig | undefined,
    hasExplicitInstruction = Object.hasOwn(
      params.config ?? {},
      'systemInstruction',
    ),
  ): SendMessageParameters {
    if (!this.systemInstructionResolver || hasExplicitInstruction) {
      return params;
    }
    try {
      return {
        ...params,
        config: {
          ...params.config,
          systemInstruction: this.resolveSystemInstruction(
            getSystemPromptModel(generation ?? {}, model),
          ),
        },
      };
    } catch (cause) {
      throw new LlmRequestPreparationError(cause);
    }
  }

  private trackRequestSystemInstruction(
    instruction: GenerateContentConfig['systemInstruction'],
  ): void {
    if (!isDeepStrictEqual(this.requestSystemInstruction, instruction)) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
      this.requestSystemInstruction = structuredClone(instruction);
    }
  }

  setSessionStartContext(extraInstruction: string) {
    const trimmed = extraInstruction.trim();
    if (!trimmed) {
      return;
    }
    this.sessionStartContext = trimmed;

    const current = this.generationConfig.systemInstruction;
    let baseInstruction = '';
    if (typeof current === 'string') {
      baseInstruction = stripTrailingSessionStartContextBlock(current);
    } else if (current) {
      baseInstruction = getCustomSystemPrompt(current);
      baseInstruction = stripTrailingSessionStartContextBlock(baseInstruction);
    }
    const contextBlock = buildSessionStartContextBlock(trimmed);
    this.setSystemInstruction(`${baseInstruction}${contextBlock}`);
  }

  applySessionStartContext(
    extraInstruction: string,
    _source: SessionStartSource,
  ): void {
    const trimmed = extraInstruction.trim();
    if (!trimmed) {
      return;
    }

    this.setSessionStartContext(trimmed);
  }

  /**
   * Sends a message to the model and returns the response in chunks.
   *
   * @remarks
   * This method will wait for the previous message to be processed before
   * sending the next message.
   *
   * @see {@link Chat#sendMessage} for non-streaming method.
   * @param params - parameters for sending the message.
   * @return The model's response.
   *
   * @example
   * ```ts
   * const chat = ai.chats.create({model: 'gemini-2.0-flash'});
   * const response = await chat.sendMessageStream({
   * message: 'Why is the sky blue?'
   * });
   * for await (const chunk of response) {
   * console.log(chunk.text);
   * }
   * ```
   */
  async sendPreparedMessageStream(
    prepared: LlmPreparedRequest,
    promptId: string,
    signal: AbortSignal,
    onPreparedRequest?: LlmPreparedRequestCallback,
  ): Promise<AsyncGenerator<StreamEvent>> {
    signal.throwIfAborted();
    if (hasImagePayloadReferences(prepared.history))
      throw new LlmRequestPreparationError(
        'Saved image payloads are unavailable.',
      );
    return this.sendMessageStream(
      `${prepared.routeSelector}\0`,
      {
        message: [],
        config: { ...prepared.request.config, abortSignal: signal },
      },
      promptId,
      undefined,
      {
        preparedRequest: prepared,
        onPreparedRequest,
        retractDeliveredOutputOnRetry: true,
        disableModelFallbacks: true,
        // A prepared resume continues the live session turn, so it belongs to
        // the ledger's turn boundary like the interactive path.
        isSessionTurn: true,
      },
    );
  }

  async sendMessageStream(
    model: string,
    params: SendMessageParameters,
    prompt_id: string,
    goalContext?: GoalTurnPermit,
    options?: LlmChatSendOptions,
  ): Promise<AsyncGenerator<StreamEvent>> {
    // After a Managed Runtime call ended without a known outcome, the model
    // must not continue: it could repeat a call that already took effect.
    const managedSessionBlock = this.config.getManagedSessionBlock?.();
    if (managedSessionBlock) throw managedSessionBlock;
    // Model health ledger (experimental, opt-in). The turn boundary runs once
    // per request here — not inside the fallback branch — so an explicit Retry
    // whose first request the primary serves still re-probes the fallbacks the
    // failed attempt consumed. Only session-turn sends (`isSessionTurn`, set by
    // `LlmClient`/`Turn`) participate: background operations (subagents, forked
    // queries, speculation, side queries, suggestions) share this Config but
    // leave the flag unset, so they neither rotate the live turn's key nor read
    // or write its marks, and keep the gate-off fallback behaviour.
    // Optional-chain the gate: partial Config mocks omit the new accessor, and
    // an absent gate must read as "off".
    const availability =
      options?.isSessionTurn &&
      this.config.isModelAvailabilityTrackingEnabled?.()
        ? this.config.getModelAvailabilityService()
        : undefined;
    if (availability) {
      availability.beginTurn(options?.ledgerTurnKey ?? prompt_id);
      if (options?.isExplicitRetry) {
        availability.resetTurn();
      }
    }
    const turnGoalContext = goalContext ? { ...goalContext } : undefined;
    const previousSendPromise = this.sendPromise;
    let streamDoneResolver: () => void;
    const streamDonePromise = new Promise<void>((resolve) => {
      streamDoneResolver = resolve;
    });
    this.sendPromise = streamDonePromise;
    try {
      await waitForAbortable(previousSendPromise, params.config?.abortSignal);
    } catch (error) {
      void previousSendPromise.then(streamDoneResolver!);
      // A send cancelled before dispatch still returns a stream: the abort
      // surfaces when the caller drains it, as it does for an unqueued send.
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield* [] as StreamEvent[];
        throw error;
      })();
    }

    let exactRoute: ResolvedGeneratorForModel | undefined;
    let requestRouteKey: string;
    let requestModalities: InputModalities;
    try {
      const fullTurnRoute = model.endsWith('\0');
      exactRoute = fullTurnRoute
        ? await waitForAbortable(
            this.config
              .getBaseLlmClient()
              .resolveForModel(model.slice(0, -1), { failClosed: true }),
            params.config?.abortSignal,
          )
        : undefined;
      if (exactRoute) {
        model = exactRoute.model;
      }
      if (
        !exactRoute &&
        this.config.getCurrentAuthType?.() === AuthType.QWEN_SUBSCRIPTION &&
        !this.config.getContentGeneratorConfig() &&
        !new QwenSubscriptionSession().isSignedIn()
      ) {
        throw new Error(SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE);
      }
      // Both arms are one call: for a non-exact send `exactRoute` is
      // undefined, and `resolvedModelIdentity`'s second parameter defaults to
      // `getContentGeneratorConfig()` — including when passed an explicit
      // undefined. Keeping a single call site means a future change to how
      // the request route is identified cannot drift between the arms.
      requestRouteKey = this.config.getModelRouteIdentity(
        model,
        exactRoute?.contentGeneratorConfig,
      );
      // Counts recorded for a route other than this request's target must not
      // anchor its admission/clamp/compression decisions (#9454). Comparing
      // against the REQUEST route — resolved above — keeps an exact `\0`
      // route's decisions off the active route's counts, and a differing
      // `model` param gets its own identity instead of borrowing the active
      // route's. The crossing retains the current counts under their own
      // route key so a later turn back on that route restores them (#9506).
      this.adoptTokenCountsForRoute(requestRouteKey);
      requestModalities =
        exactRoute?.contentGeneratorConfig.modalities ??
        this.config.getEffectiveInputModalities();
    } catch (error) {
      streamDoneResolver!();
      throw error;
    }

    // Clear any partial-push marker left over from a prior unretryable
    // break path — the marker is per-send; carrying it across sends
    // would let the next send's retry catch wrongly pop a now-valid
    // model entry sitting at the stale index. The previous send's finally
    // flushes its deferred-record stash before releasing this send's queue
    // slot, so only the partial-push marker needs an explicit reset here.
    this.clearPendingPartialState();
    this.recoveryDisplayContent = undefined;

    let compressionInfo: ChatCompressionInfo;
    let requestContents: Content[];
    let userContentAdded = false;
    let manualPlanExitNoticeVersion: number | undefined;
    let manualPlanExitNoticeText: string | undefined;

    // Determine the ceiling for this turn's output request. The clamp below
    // (see clampOutputTokensToWindow) sizes the actual max_tokens to the room
    // left in the window, so output can never overflow the context limit and
    // compaction thresholds run against the FULL window — no output
    // reservation is subtracted (this replaces the #5957/#6266 reservation
    // machinery; see the max-tokens-window-clamp design doc).
    //
    // The ceiling is the explicit user/subagent value when one is set
    // (params.config.maxOutputTokens from subagents, samplingParams.max_tokens
    // or QWEN_CODE_MAX_OUTPUT_TOKENS from user config), else
    // defaultOutputCeiling(model) (the model's output limit clipped to
    // OUTPUT_TOKEN_CEILING).
    const cgConfigForThresholds =
      exactRoute?.contentGeneratorConfig ??
      this.config.getContentGeneratorConfig();
    const parsedEnvMaxTokensForClamp = parsePositiveIntegerEnvValue(
      process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
    );
    const explicitOutputCeiling: number | undefined =
      params.config?.maxOutputTokens ??
      cgConfigForThresholds?.samplingParams?.max_tokens ??
      parsedEnvMaxTokensForClamp;
    const outputCeiling: number =
      explicitOutputCeiling ?? defaultOutputCeiling(model);
    // Declared at function level so the MAX_TOKENS escalation path inside
    // the generator closure can re-clamp against the same window and prompt
    // estimate.
    const contextWindowForClamp =
      cgConfigForThresholds?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;
    let promptTokensForClamp = 0;

    const previousGenerationConfig = options?.preparedRequest
      ? this.generationConfig
      : undefined;
    let currentUserContent: Content | undefined;
    const callerParams = params;
    try {
      if (options?.preparedRequest) {
        const saved = options.preparedRequest;
        if (
          saved.request.model !== model ||
          saved.providerPin !==
            llmPreparedProviderPin(
              exactRoute?.contentGeneratorConfig ??
                this.config.getContentGeneratorConfig(),
            )
        )
          throw new LlmRequestPreparationError('Saved model route changed.');
        const history = cloneApiHistory(saved.history);
        markCompressedHistory(history, saved.contextPrefixLength);
        this.setHistory(history, saved.completedToolCallIds);
        this.generationConfig = structuredClone(saved.request.config);
        requestContents = structuredClone(saved.request.contents);
        currentUserContent = this.history.at(-1);
        promptTokensForClamp = saved.promptTokensForClamp;
        compressionInfo = {
          originalTokenCount: promptTokensForClamp,
          newTokenCount: promptTokensForClamp,
          compressionStatus: CompressionStatus.NOOP,
        };
      } else {
        params = this.prepareRequestParams(
          model,
          callerParams,
          cgConfigForThresholds,
        );
        this.trackRequestSystemInstruction(
          { ...this.generationConfig, ...params.config }.systemInstruction,
        );
        // The send-lock above is held but the generator's `finally` (which
        // resolves it) has not run yet. Any setup error before returning the
        // generator must release the lock or subsequent sends will block forever
        // at `await this.sendPromise`.
        // Build the user content BEFORE compression so the cheap-gate can size
        // the upcoming prompt — closes the "first send after inherited history"
        // gap where `lastPromptTokenCount === 0` and the gate would otherwise
        // see only the stale prior-turn count (0).
        let userContent = createUserContent(params.message);
        // Restored responses have no original-size provenance. Never infer it from a preview.
        userContent = {
          ...userContent,
          parts: userContent.parts?.map((part) =>
            part.functionResponse && !getToolOutputProvenance(part)
              ? attachToolOutputProvenance([part], {
                  callId: part.functionResponse.id ?? '',
                  toolName: part.functionResponse.name ?? '',
                  promptId: prompt_id,
                  toolType: part.functionResponse.name?.startsWith('mcp__')
                    ? 'mcp'
                    : 'native',
                })[0]
              : part,
          ),
        };
        const { auto, hard } = computeThresholds(
          contextWindowForClamp,
          this.config.getAutoCompactThreshold(),
        );
        const imageTokenEstimate = resolveSlimmingConfig(
          this.config.getChatCompression(),
        ).imageTokenEstimate;
        // When lastPromptTokenCount > 0, estimatePromptTokens uses the
        // API-authoritative previous prompt count + the previous response's
        // output token count + an estimate of the new user message and any
        // pending memory snapshot. It does NOT touch the history at all in that
        // branch, so the costly `getHistory(true)` clone is skipped on the
        // steady-state path. The lastPromptTokenCount=0 branch (first send
        // after --continue restore / subagent inheritance) walks history with a
        // char/4 heuristic that can under-count by ~15-20K tokens; the reactive
        // overflow recovery below is the documented safety net when this
        // under-count causes hard-rescue to miss.
        const estimatePendingPrompt = (
          pending: Content,
          conservative = false,
        ): number => {
          const catalog = this.config.getAutoMemoryContext?.() ?? '';
          const snapshot = getAutoMemorySnapshot(
            [...this.history, pending],
            catalog,
          );
          let pendingContent = snapshot
            ? {
                ...pending,
                parts: [...(pending.parts ?? []), snapshot],
              }
            : pending;
          const permissionSnapshot = this.permissionContextEnabled
            ? getPermissionContextSnapshot(
                [...this.history, pending],
                this.config.getApprovalMode(),
              )
            : undefined;
          if (permissionSnapshot) {
            const preview = [pendingContent];
            appendPermissionContext(preview, permissionSnapshot);
            pendingContent = preview[0];
          }
          const visiblePendingContent = catalog
            ? pendingContent
            : (withoutAutoMemorySnapshots([pendingContent])[0] ?? {
                ...pendingContent,
                parts: [],
              });
          const unaccountedSnapshots =
            this.lastPromptTokenCount > 0
              ? this.history.flatMap((entry) =>
                  (entry.parts ?? []).filter(
                    (part) =>
                      this.unaccountedContextSnapshots.has(part) &&
                      (catalog ||
                        part.partMetadata?.[PERMISSION_CONTEXT_METADATA]),
                  ),
                )
              : [];
          return estimatePromptTokens(
            this.lastPromptTokenCount > 0 ? [] : this.getHistoryShallow(true),
            visiblePendingContent,
            this.lastPromptTokenCount +
              estimateContentTokens([
                { role: 'user', parts: unaccountedSnapshots },
              ]),
            this.lastOutputTokenCount,
            imageTokenEstimate,
            conservative,
          );
        };
        // A non-finite aggregate budget disables the whole send guard. Both
        // candidates below start from the original parts, so a result is never
        // cut twice.
        const batchBudget = this.config.getToolOutputBatchBudget?.();
        const pressureBudget = this.pressureToolOutputBudget(
          userContent,
          requestRouteKey,
          contextWindowForClamp,
        );
        let toolOutputBudget =
          batchBudget !== undefined && !Number.isFinite(batchBudget)
            ? batchBudget
            : Math.min(
                batchBudget ?? Number.POSITIVE_INFINITY,
                pressureBudget ?? Number.POSITIVE_INFINITY,
              );
        if (
          Number.isFinite(toolOutputBudget) &&
          (batchBudget === undefined || batchBudget > 0) &&
          userContent.parts
        ) {
          const entries = userContent.parts.map((part) => ({
            callId: `send-boundary-${randomUUID()}`,
            toolName: 'tool-response-batch',
            responseParts: [part],
          }));
          let preview = enforceFunctionResponseBudget(
            entries,
            toolOutputBudget,
            true,
            false,
          );
          if (
            pressureBudget !== undefined &&
            pressureBudget < (batchBudget ?? Number.POSITIVE_INFINITY)
          ) {
            if (
              preview !== entries &&
              estimatePendingPrompt({
                ...userContent,
                parts: preview.flatMap((entry) => entry.responseParts),
              }) >= auto
            ) {
              const aggregateBudget = batchBudget ?? Number.POSITIVE_INFINITY;
              const aggregatePreview = enforceFunctionResponseBudget(
                entries,
                aggregateBudget,
                false,
                false,
              );
              // Keep full results if compaction will run anyway and the
              // aggregate-only request stays below hard. Persist only the
              // selected budget, never an unused preview.
              if (
                estimatePendingPrompt({
                  ...userContent,
                  parts: aggregatePreview.flatMap(
                    (entry) => entry.responseParts,
                  ),
                }) < hard
              ) {
                toolOutputBudget = aggregateBudget;
                preview = aggregatePreview;
              }
            }
          }
          const cutResults = preview.flatMap((entry, index) => {
            const before = entries[index].responseParts[0].functionResponse;
            const after = entry.responseParts[0].functionResponse;
            return typeof before?.response?.['output'] === 'string' &&
              before.response['output'] !== after?.response?.['output']
              ? [before]
              : [];
          });
          const paths: string[] = [];
          let unresolvedRead = false;
          for (const result of cutResults) {
            const calls = result.id
              ? this.history.flatMap((content) =>
                  (content.parts ?? []).flatMap((part) =>
                    part.functionCall && part.functionCall.id === result.id
                      ? [part.functionCall]
                      : [],
                  ),
                )
              : [];
            const responseName = canonicalToolName(result.name ?? '');
            if (
              !calls.length &&
              (responseName === ToolNames.READ_FILE ||
                responseName === ToolNames.TOOL_CALL)
            )
              unresolvedRead = true;
            for (const call of calls) {
              const identity = getFunctionCallIdentity(call);
              if (!identity) {
                unresolvedRead = true;
                continue;
              }
              // Same set the microcompaction blanking site disarms: all three
              // arm `readResidentInHistory` and take the target as `file_path`.
              if (!FILE_PATH_TOOLS.has(identity.name)) continue;
              const filePath = identity.args['file_path'];
              if (typeof filePath !== 'string' || !filePath)
                unresolvedRead = true;
              else
                // History keeps the model-authored argument, but the recorders
                // key the cache by the tools' own normalised absolute path
                // (`unescapePath(file_path.trim())` in read-file/edit/
                // write-file). Deriving the raw string here would stat and
                // invalidate a key no entry can have, so an @-completion-escaped
                // path would silently stay resident.
                paths.push(
                  resolvePath(
                    this.config.getTargetDir(),
                    unescapePath(filePath.trim()),
                  ),
                );
            }
          }
          // A PreToolUse or PermissionRequest `updatedInput` replaces the executed
          // args while history keeps the model-authored ones, so a hook can
          // retarget a read off every path derivable here.
          const hookRetargetPossible = cutResults.some((result) => {
            const name = canonicalToolName(result.name ?? '');
            return (
              (name === ToolNames.TOOL_CALL || FILE_PATH_TOOLS.has(name)) &&
              !this.config.getDisableAllHooks?.() &&
              ['PreToolUse', 'PermissionRequest'].some((event) =>
                this.config
                  .getHookSystem?.()
                  ?.hasHooksMatchingTool(
                    event,
                    name,
                    this.config.getSessionId(),
                  ),
              )
            );
          });
          // Keep unresolvable reads resident by preserving their actual text;
          // normal compaction owns this batch before any recovery artifact is
          // written. A forked chat gets the same preserve: an entry it cannot
          // identify cannot be disarmed without a cache-global operation on
          // the shared cache, so it must not cut that entry either.
          const guarded =
            unresolvedRead || hookRetargetPossible
              ? entries
              : await finalizeToolResponses(
                  this.config,
                  entries,
                  undefined,
                  false,
                  false,
                  toolOutputBudget,
                  false,
                  'send_guard',
                  false,
                );
          if (guarded !== entries) {
            debugLogger.warn(
              `Tool response send guard reduced an unfinalized batch to ${toolOutputBudget} characters.`,
            );
            userContent = {
              ...userContent,
              parts: guarded.flatMap((entry) => entry.responseParts),
            };
            // The cut is what goes into history, so anything asserting those
            // results are still resident has to be told — the same invalidation
            // `tryCompress` does for the same reason. A forked chat shares the
            // parent's cache and skill tracking while holding only a copy of a
            // history slice: it disarms exactly the entries its own cut
            // invalidated (per-path, with `invalidateByPath` as the fallback),
            // and leaves the cache-global invalidations and the registry-level
            // skill clear to the chat that owns the whole history — either
            // would evict reads still resident in the parent.
            if (paths.length || unresolvedRead) {
              const fileReadCache = this.config.getFileReadCache();
              const stats = await Promise.all(
                paths.map((p) => fs.promises.stat(p).catch(() => undefined)),
              );
              if (this.isForkedChat) {
                for (let i = 0; i < paths.length; i++) {
                  const stat = stats[i];
                  if (!stat || !fileReadCache.markReadEvictedFromHistory(stat))
                    fileReadCache.invalidateByPath(paths[i]);
                }
              } else {
                for (const stat of stats) {
                  if (!stat || !fileReadCache.markReadEvictedFromHistory(stat))
                    unresolvedRead = true;
                }
                if (unresolvedRead)
                  fileReadCache.markAllReadsEvictedFromHistory();
              }
              if (paths.length > 0) {
                try {
                  await this.config
                    .getExecutionEnvironment?.()
                    ?.invalidateReadCache(paths);
                } catch (error) {
                  // Only `clear()` moves the generation the worker re-syncs on,
                  // and it is cache-global: a fork shares the parent's cache,
                  // so it arms nothing and warns instead of clearing.
                  if (!this.isForkedChat) fileReadCache.clear();
                  debugLogger.warn(
                    'Execution cache invalidation after tool-output shrink failed',
                    error,
                  );
                }
              }
            }
            if (!this.isForkedChat) {
              clearLoadedSkillTracking(
                this.config.getToolRegistry(),
                'send-boundary tool-output shrink',
              );
            }
          }
        }

        const requestTools = { ...this.generationConfig, ...params.config }
          .tools;
        const canReadAttachments = requestTools?.some(
          (tool) =>
            'functionDeclarations' in tool &&
            tool.functionDeclarations?.some((declaration) =>
              [ToolNames.READ_FILE, ToolNames.SHELL, ToolNames.EXEC].some(
                (name) => canonicalToolName(declaration.name ?? '') === name,
              ),
            ),
        );
        const canDeferAttachments =
          canReadAttachments &&
          !this.config.getExecutionEnvironment?.() &&
          userContent.parts?.some(
            (part) => part.partMetadata?.[TEXT_ATTACHMENT_METADATA],
          );
        if (canDeferAttachments) {
          userContent = deferTextAttachments(
            userContent,
            hard,
            (pending) =>
              estimateContentTokens([pending], imageTokenEstimate) +
              ESTIMATE_CLAMP_OVERHEAD_PAD,
          );
        }

        // Hard-tier rescue: when the estimated prompt size is at or above the
        // hard threshold (effectiveWindow - HARD_BUFFER), force compaction in
        // this send instead of waiting for the API to reject the request as too
        // large.
        //
        // We pass the selected candidate's `effectiveTokens` through to
        // tryCompress → service.compress so the cheap-gate doesn't redo the
        // estimation (which involves another `getHistory(true)` clone). This
        // reuse also fixes a per-config-knob inconsistency: previously the
        // hard-tier rescue used the default imageTokenEstimate while the
        // cheap-gate inside tryCompress used the user's resolved value.
        // (review #4168 R1.3 + R1.4)
        //
        // The cheap-gate consecutive-failure counter is NOT pre-reset here.
        // force=true already bypasses that breaker, while hard-rescue itself is
        // bounded by hardRescueFailureCount so persistent pre-send rescue
        // failures fall through to reactive overflow after a few strikes.
        // Thresholds gate on the full window: the output clamp guarantees the
        // response fits, so nothing needs to be pre-reserved for it.
        const effectiveTokens = estimatePendingPrompt(userContent);
        const isHardTier = effectiveTokens >= hard;
        const shouldForceFromHard =
          !exactRoute &&
          isHardTier &&
          this.hardRescueFailureCount < MAX_CONSECUTIVE_FAILURES;
        const historyBeforeHardRescue = shouldForceFromHard
          ? this.getHistoryShallow()
          : undefined;
        const completedToolCallIdsBeforeHardRescue = this.completedToolCallIds;
        // The rollback history copies Part objects; preserve ownership on those copies.
        const unaccountedContextSnapshotsBeforeHardRescue = new WeakSet<Part>(
          historyBeforeHardRescue?.flatMap((entry, index) =>
            (entry.parts ?? []).filter((_, partIndex) =>
              this.unaccountedContextSnapshots.has(
                this.history[index].parts![partIndex],
              ),
            ),
          ) ?? [],
        );
        const lastPromptTokenCountBeforeHardRescue = this.lastPromptTokenCount;
        const lastPromptTokenCountWasEstimatedBeforeHardRescue =
          this.lastPromptTokenCountIsEstimated;
        // The rescue's COMPRESSED stamp clears response metadata (via
        // setLastPromptTokenCount), so rollback must restore both counts.
        const lastOutputTokenCountBeforeHardRescue = this.lastOutputTokenCount;
        const lastCachedContentTokenCountBeforeHardRescue =
          this.lastCachedContentTokenCount;
        // tryCompress re-stamps tokenCountsRouteKey to the ACTIVE route (via
        // setLastPromptTokenCount on the success path) even though this send
        // targets the REQUEST route — and hard-rescue only fires for
        // non-exact sends, whose request key can differ from the active one.
        // Capture the key so the rollback below restores the resurrected
        // count's original route attribution along with the count itself.
        const tokenCountsRouteKeyBeforeHardRescue = this.tokenCountsRouteKey;
        // Snapshot the retention map too: the rescue's compression consumes
        // retained entries mid-flight (ChatCompressionService's keyless getter
        // reads adopt the active route, deleting-and-consuming its entry) and
        // a successful compression clears the map outright. Without the
        // snapshot the rollback would restore the slots but not the map,
        // leaving the resurrected route's count nowhere (#9506).
        const retainedTokenCountsBeforeHardRescue = new Map(
          this.tokenCountsByRouteKey,
        );
        const hardRescueFailureCountBeforeHardRescue =
          this.hardRescueFailureCount;
        if (shouldForceFromHard) {
          debugLogger.warn(
            `[compaction] hard-tier rescue triggered: prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, hard=${hard}, hardRescueAttempt=${this.hardRescueFailureCount + 1}, consecutiveFailures=${this.consecutiveFailures}.`,
          );
        } else if (isHardTier && !exactRoute) {
          debugLogger.warn(
            `[compaction] hard-tier rescue skipped after ${this.hardRescueFailureCount} failed attempts; relying on reactive overflow recovery. prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, hard=${hard}.`,
          );
        }

        // Compression derives prompt ids before the user content is pushed.
        markApiHistoryPrompt(userContent, options?.promptId);
        if (exactRoute || (isHardTier && !shouldForceFromHard)) {
          compressionInfo = {
            originalTokenCount: effectiveTokens,
            newTokenCount: effectiveTokens,
            compressionStatus: CompressionStatus.NOOP,
          };
        } else {
          compressionInfo = await this.tryCompress(
            prompt_id,
            shouldForceFromHard,
            params.config?.abortSignal,
            {
              pendingUserMessage: userContent,
              precomputedEffectiveTokens: effectiveTokens,
              requestGenerationConfig: params.config,
              requestRouteKey,
              deferChatCompressionRecord:
                shouldForceFromHard || canDeferAttachments,
              // Hard-rescue is force=true to bypass the cheap-gate breaker
              // but it remains a semantically AUTOMATIC trigger. Tag the
              // compactTrigger explicitly as 'auto' so PostCompact hooks are
              // classified correctly while the pending user message preserves
              // any active tool-call / response pairing.
              trigger: shouldForceFromHard ? 'auto' : undefined,
            },
          );
        }
        if (
          options?.suppressedHookContext &&
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED &&
          // One owner per send: the caller may already have appended the
          // block after a compaction of its own.
          !hasUserPromptSubmitContext(
            userContent,
            options.suppressedHookContext,
          )
        ) {
          // Compaction replaced the history holding the block's only copy, so
          // the model would otherwise not see it on this turn at all.
          userContent.parts = [
            ...(userContent.parts ?? []),
            createUserPromptSubmitContextPart(options.suppressedHookContext),
          ];
        }
        const contentBeforeAttachmentBudget = userContent;
        if (canDeferAttachments) {
          userContent = deferTextAttachments(
            userContent,
            hard,
            (pending) =>
              estimatePendingPrompt(pending, true) +
              (this.promptCountIsEstimateDerived()
                ? ESTIMATE_CLAMP_OVERHEAD_PAD
                : 0),
          );
        }
        const localPromptTokensAfterCompression = shouldForceFromHard
          ? estimatePendingPrompt(userContent)
          : 0;
        if (
          shouldStopAfterHardRescue(
            shouldForceFromHard,
            hard,
            localPromptTokensAfterCompression,
          )
        ) {
          const message = getHardRescueFailureMessage(
            effectiveTokens,
            hard,
            compressionInfo,
            localPromptTokensAfterCompression,
          );
          if (shouldForceFromHard) {
            this.hardRescueFailureCount =
              hardRescueFailureCountBeforeHardRescue + 1;
          }
          if (
            compressionInfo.compressionStatus ===
              CompressionStatus.COMPRESSED &&
            historyBeforeHardRescue
          ) {
            // Hard-rescue compression mutates in-memory history before this
            // guard can compare the compressed prompt size. If the compressed
            // prompt is still too large to send, restore the pre-compression
            // state. The JSONL compression checkpoint is intentionally not
            // written because the send is about to be rejected.
            this.setHistory(
              historyBeforeHardRescue,
              completedToolCallIdsBeforeHardRescue,
            );
            // setHistory conservatively cleared loaded-skill tracking; the
            // restored bodies re-arm it on their next invoke.
            this.unaccountedContextSnapshots =
              unaccountedContextSnapshotsBeforeHardRescue;
            this.lastPromptTokenCount = lastPromptTokenCountBeforeHardRescue;
            this.lastPromptTokenCountIsEstimated =
              lastPromptTokenCountWasEstimatedBeforeHardRescue;
            this.lastOutputTokenCount = lastOutputTokenCountBeforeHardRescue;
            this.lastCachedContentTokenCount =
              lastCachedContentTokenCountBeforeHardRescue;
            this.tokenCountsRouteKey = tokenCountsRouteKeyBeforeHardRescue;
            // Restore the retention map alongside the slots: the rescue's
            // compression consumed/cleared entries mid-flight, and without
            // the restore the resurrected route's count would survive
            // nowhere — its next gate read would pass with 0 (#9506). The
            // snapshot predates the rescue, so it already satisfies the
            // invariant (no entry for the resurrected slot key).
            this.tokenCountsByRouteKey.clear();
            for (const [
              retainedRouteKey,
              retainedCounts,
            ] of retainedTokenCountsBeforeHardRescue) {
              this.tokenCountsByRouteKey.set(retainedRouteKey, retainedCounts);
            }
            this.telemetryService?.setLastPromptTokenCount(
              lastPromptTokenCountBeforeHardRescue,
            );
            this.telemetryService?.setLastCachedContentTokenCount(
              lastCachedContentTokenCountBeforeHardRescue,
            );
          }
          const compressionStatus =
            CompressionStatus[compressionInfo.compressionStatus] ??
            String(compressionInfo.compressionStatus);
          debugLogger.warn(
            `[compaction] hard-tier rescue stopped oversized prompt: ` +
              `prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, ` +
              `hard=${hard}, localPromptTokensAfterCompression=` +
              `${localPromptTokensAfterCompression}, compressionStatus=` +
              `${compressionStatus}, newTokenCount=` +
              `${compressionInfo.newTokenCount}, hardRescueFailureCount=` +
              `${this.hardRescueFailureCount}, consecutiveFailures=` +
              `${this.consecutiveFailures}. ${message}`,
          );
          throw new Error(message);
        }
        if (
          (shouldForceFromHard || canDeferAttachments) &&
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
        ) {
          // Keep the pending question with the compressed answer on resume.
          await this.recordCompression({
            info: compressionInfo,
            compressedHistory: [...this.getHistoryShallow(), userContent],
            summaryPrefixLength:
              compressionInfo.summaryPrefixLength ??
              this.getHistoryShallow().length,
            completedToolCallIds: this.completedToolCallIds,
          });
        }

        if (this.manualPlanExitNoticesEnabled) {
          const notice = this.config.takePendingManualPlanExitNotice();
          if (notice) {
            manualPlanExitNoticeVersion = notice.version;
            manualPlanExitNoticeText = getManualPlanExitSystemReminder(
              notice.currentMode,
            );
            userContent = {
              ...userContent,
              parts: [
                ...(userContent.parts ?? []),
                {
                  text: manualPlanExitNoticeText,
                },
              ],
            };
          }
        }

        // Zero-count fallback ignores the conservative flag, so when nothing
        // changed since the gate estimate (no manual-plan-exit notice), reuse
        // it instead of paying a second full shallow-history walk.
        promptTokensForClamp =
          this.lastPromptTokenCount === 0 &&
          manualPlanExitNoticeVersion === undefined &&
          userContent === contentBeforeAttachmentBudget
            ? effectiveTokens
            : estimatePendingPrompt(userContent, true);

        // Publish the acceptance snapshot for a caller-side settlement
        // carrier (see `userContentPushSnapshotKey`) immediately before the
        // push — no await between the snapshot and this push, so no
        // concurrent send can supply the counter growth it observes.
        // `params.message` is the caller's own request array (Turn passes
        // it through unchanged), so the publication reaches the caller even
        // though this method never returns on the pre-push error paths.
        if (Array.isArray(params.message)) {
          (params.message as unknown as Record<PropertyKey, unknown>)[
            userContentPushSnapshotKey
          ] = this.userContentPushCount;
        }
        // Add user content to history ONCE before any attempts. Later object
        // spreads preserve the identity marked before compression.
        this.history.push(userContent);
        // Interrupted-prompt replay can carry detached snapshot parts itself.
        for (const part of userContent.parts ?? []) {
          if (
            part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true ||
            typeof part.partMetadata?.[PERMISSION_CONTEXT_METADATA] === 'string'
          ) {
            this.unaccountedContextSnapshots.add(part);
          }
        }
        this.syncReviewedSchemasForContent(userContent);
        currentUserContent = userContent;
        userContentAdded = true;
        // Record that the user content landed (see `userContentPushCount`). The
        // setup-error path below decrements this if it rolls the push back.
        this.userContentPushCount++;
        // Per-send orphan repair (belt-and-suspenders alongside the
        // startChat load-time pass). Runs AFTER user content lands so a
        // user-supplied tool_result closes the pair before we synthesize
        // anything. An ordinary prompt that races a restore re-hang must
        // still close the pair — `model[functionCall] → user[text]` is
        // rejected by Anthropic-compatible providers. Restore itself sends
        // the real functionResponse, so this pass is a no-op on that path.
        const inlineRepair = repairOrphanedToolUseTurns(
          this.history,
          ORPHAN_TOOL_USE_REPAIR_REASON,
        );
        if (inlineRepair.injected.length > 0) {
          debugLogger.warn(
            `[REPAIR] sendMessageStream inline pass synthesized ` +
              `${inlineRepair.injected.length} functionResponse(s): ` +
              inlineRepair.injected
                .map((entry) => `${entry.name}(${entry.callId})`)
                .join(', '),
          );
        }
        if (inlineRepair.droppedDuplicates.length > 0) {
          debugLogger.warn(
            `[REPAIR] sendMessageStream inline pass dropped ` +
              `${inlineRepair.droppedDuplicates.length} duplicate ` +
              `functionResponse(s): ` +
              inlineRepair.droppedDuplicates
                .map((entry) => `${entry.name}(${entry.callId})`)
                .join(', '),
          );
        }
        // Window-clamp the output request AFTER compression has settled the
        // history: max_tokens = min(ceiling, window − prompt − margin), floored
        // at MIN_CLAMPED_OUTPUT_TOKENS. Computed here in the send path — not in
        // the shared provider code — so the API-authoritative
        // lastPromptTokenCount is in scope and side queries (which set their
        // own maxOutputTokens via getBaseLlmClient()) stay exempt by
        // construction. This makes `prompt + max_tokens ≤ window` an invariant
        // on every main-turn request (issue #5950).
        //
        // The estimate above uses the surviving history and pending snapshot
        // before pushing userContent, avoiding double-counting on a history walk.
        // Estimate-derived counts can omit the
        // system prompt, tool definitions, and skill content (see
        // estimatePromptTokens — "typically ~15-20K of under-estimate"). Some
        // counts based on prior API usage already preserve part of that
        // overhead, but conservatively double-counting it is safe and
        // self-corrects when provider usage arrives. An under-count is the ONE
        // way `prompt + max_tokens` can still overflow the window, so keep the
        // pad until provider usage replaces the estimate.
        if (this.promptCountIsEstimateDerived()) {
          promptTokensForClamp += ESTIMATE_CLAMP_OVERHEAD_PAD;
          debugLogger.debug(
            `[clamp] estimate-derived prompt count; padded by ` +
              `${ESTIMATE_CLAMP_OVERHEAD_PAD}: ` +
              `promptTokensForClamp=${promptTokensForClamp}, ` +
              `count=${this.lastPromptTokenCount}`,
          );
        }
        const clampedMaxOutputTokens = clampOutputTokensToWindow(
          outputCeiling,
          contextWindowForClamp,
          promptTokensForClamp,
        );
        this.lastRequestMaxOutputTokens = clampedMaxOutputTokens;
        params = {
          ...params,
          config: {
            ...params.config,
            maxOutputTokens: clampedMaxOutputTokens,
          },
        };
        requestContents = this.getRequestHistoryForRoute(
          currentUserContent,
          requestModalities,
        );
      }
    } catch (error) {
      if (userContentAdded) {
        this.history.pop();
        if (currentUserContent) {
          this.syncReviewedSchemasForContent(currentUserContent);
        }
        // The push above was rolled back, so undo its count too.
        this.userContentPushCount--;
      }
      if (manualPlanExitNoticeVersion !== undefined) {
        this.config.restorePendingManualPlanExitNotice(
          manualPlanExitNoticeVersion,
        );
      }
      if (previousGenerationConfig)
        this.generationConfig = previousGenerationConfig;
      streamDoneResolver!();
      throw error;
    }

    const currentUserContentIndexAtAdmission = currentUserContent
      ? this.history.indexOf(currentUserContent)
      : -1;
    const currentUserContentBefore =
      this.history[currentUserContentIndexAtAdmission - 1];
    const currentUserContentAfter =
      this.history[currentUserContentIndexAtAdmission + 1];

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    let streamStarted = false;
    const responseStream = (async function* (): AsyncGenerator<StreamEvent> {
      streamStarted = true;
      let pendingTransportPrefix: Part[] = [];
      const sleepInhibitorHandle = acquireSleepInhibitor(
        self.config,
        'Qwen Code is streaming a model response',
      );
      let rollbackActiveRecoveryAttempt: (() => void) | undefined;
      let abandonActiveRecoveryAttempt: (() => void) | undefined;
      let abandonEscalatedAttempt: (() => void) | undefined;
      try {
        // Surface a successful auto-compression to the caller as the first
        // event in the stream. Failed/skipped compaction attempts are silent.
        // Must be inside the try so that a consumer abandoning the stream
        // immediately after this event still triggers the finally below;
        // otherwise `streamDoneResolver` never fires and the next send hangs.
        if (
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
        ) {
          yield {
            type: StreamEventType.COMPRESSED,
            info: compressionInfo,
          };
        }

        let lastError: unknown = new Error('Request failed after all retries.');
        let rateLimitRetryCount = 0;
        let transientInvalidStreamRetryCount = 0;
        let protocolTagLeakRetryCount = 0;
        const totalInvalidStreamRetryCount = () =>
          transientInvalidStreamRetryCount + protocolTagLeakRetryCount;
        // The armed attempt can be rescheduled by a competing retry path
        // (rate limit, transport replay/continuation, reactive compression)
        // before its outcome is known; the rescheduled attempt is still the
        // last one the exhausted invalid-stream budget allows, so keep the
        // one-shot quiet-completion acceptance armed for it (#9026).
        const rearmQuietAcceptanceIfBudgetSpent = () => {
          // Keyed to the transient bucket only: quiet completions surface
          // as NO_TOOL_RESULT_PROGRESS (a transient type), so only a spent
          // transient budget entitles the next attempt to acceptance. A
          // tag-leak-only exhaustion must not arm — a quiet ending still
          // has its full retry-first budget ahead of it (#7039).
          if (
            transientInvalidStreamRetryCount >=
            INVALID_STREAM_RETRY_CONFIG.transientMaxRetries
          ) {
            acceptQuietToolResultCompletionOnNextAttempt = true;
          }
        };
        let streamReplayRetryCount = 0;
        let toolArgumentStallRetryCount = 0;
        // Continuation recovery for mid-stream socket closes (issue #7832).
        // `transportContinuationText` accumulates every plain-text chunk this
        // send has already handed to callers across all continuation attempts,
        // so each attempt can show the model its own visible output and ask it
        // to resume instead of replaying (which would duplicate that output).
        // Attempts are folded in one at a time, each with any overlap it
        // replayed stripped, so the buffer holds no fragment twice.
        let transportContinuationCount = 0;
        let transportContinuationText = '';
        let transportContinuationParts: Part[] = [];
        // Text delivered by the attempt currently running, before it is folded
        // into `transportContinuationText`. Kept separate so the overlap a
        // continuation attempt replays is stripped once, at the attempt
        // boundary where it occurs, rather than per chunk — the overlap scan is
        // suffix-anchored and would eat legitimately repeated text mid-stream.
        let transportAttemptParts: Part[] = [];
        // Text delivered *before* the attempt currently running. Empty unless
        // a continuation is in flight. `processStreamResponse` only pushes the
        // final attempt's own output to history, so this is what has to be
        // prepended once the send succeeds, or the next turn would see the
        // model's answer starting mid-sentence.
        let transportContinuationPrefix: Part[] = [];
        let reactiveCompressionAttempted = false;
        let omniMediaDegradeAttempts = 0;
        let suppressNextRetryEvent = false;
        let streamYieldedAnyChunk = false;

        // Read per-config overrides; fall back to built-in defaults.
        const cgConfig =
          exactRoute?.contentGeneratorConfig ??
          self.config.getContentGeneratorConfig();
        const requestOverrides = exactRoute
          ? {
              contentGenerator: exactRoute.contentGenerator,
              contentGeneratorConfig: exactRoute.contentGeneratorConfig,
              retryAuthType: exactRoute.retryAuthType,
              retryErrorCodes: exactRoute.retryErrorCodes,
              allowPersistentRetry:
                options?.preparedRequest?.allowPersistentRetry === true,
            }
          : undefined;
        const maxRateLimitRetries =
          cgConfig?.maxRetries ?? RATE_LIMIT_RETRY_OPTIONS.maxRetries;
        const retryInitialDelayMs =
          cgConfig?.retryInitialDelayMs ??
          RATE_LIMIT_RETRY_OPTIONS.initialDelayMs;
        const retryMaxDelayMs =
          cgConfig?.retryMaxDelayMs ?? RATE_LIMIT_RETRY_OPTIONS.maxDelayMs;
        const extraRetryErrorCodes = cgConfig?.retryErrorCodes;

        // Max output tokens escalation: when no user/env override is set and
        // the model hits MAX_TOKENS, retry once with the escalated limit.
        let maxTokensEscalated = false;
        const parsedEnvMaxTokens = parsePositiveIntegerEnvValue(
          process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
        );
        const hasUserMaxTokensOverride =
          (cgConfig?.samplingParams?.max_tokens !== undefined &&
            cgConfig?.samplingParams?.max_tokens !== null) ||
          parsedEnvMaxTokens !== undefined;
        // params.config.maxOutputTokens is set by the first-send clamp; the
        // outputCeiling fallback is defensive and should not fire in practice.
        const effectiveInitialMaxOutputTokens =
          params.config?.maxOutputTokens ?? outputCeiling;
        const escalatedLimit = clampOutputTokensToWindow(
          OUTPUT_TOKEN_CEILING,
          contextWindowForClamp,
          promptTokensForClamp,
        );
        const shouldEscalateMaxOutputTokens =
          effectiveInitialMaxOutputTokens < escalatedLimit;

        let lastFinishReason: string | undefined;
        let maxTokensCommittedModelContent: Content | undefined;
        let maxTokensCommittedHistoryMutationVersion: number | undefined;

        /**
         * Contents for the next attempt. Identical to `requestContents` on
         * every normal send; while a transport continuation is pending it
         * appends the two synthetic turns that carry the delivered output and
         * the instruction to resume from it. Built per attempt and never
         * written to `self.history`, so the synthetic turns cannot leak into
         * durable history, the JSONL transcript, or a later compression —
         * unlike the MAX_TOKENS recovery loop, which has to route through
         * history and clean up afterwards with `coalesceRecoveryPairs`.
         */
        const buildAttemptContents = (): Content[] =>
          transportContinuationPrefix.length > 0
            ? [
                ...requestContents,
                {
                  role: 'model',
                  parts: transportContinuationPrefix,
                },
                createUserContent([
                  {
                    text: buildRecoveryMessageFromText(
                      TRANSPORT_CONTINUATION_MESSAGE,
                      getPlainTextFromParts(transportContinuationPrefix),
                    ),
                  },
                ]),
              ]
            : requestContents;

        /**
         * Forget any in-flight continuation.
         *
         * Called from every branch that re-sends the *original* request, since
         * those emit a `RETRY` without `isContinuation` and the UI drops the
         * delivered text on that event. The request has to drop it too, or the
         * resend would keep asking the model to resume output the caller no
         * longer has — and a later success would merge that discarded text back
         * into history, leaving the UI and history permanently out of step.
         */
        const resetTransportContinuation = () => {
          transportContinuationCount = 0;
          transportContinuationText = '';
          transportContinuationParts = [];
          transportAttemptParts = [];
          transportContinuationPrefix = [];
          pendingTransportPrefix = [];
        };

        // Fold the running attempt's text into the accumulated buffer,
        // stripping any overlap it replayed from the previous attempt's tail,
        // so the accumulated buffer never contains text twice.
        //
        // Called on the cut exit only. The success exit merges the prefix into
        // history and breaks, and nothing reads the buffer after the loop, so
        // folding there would have no reader. A post-loop read added later
        // (telemetry, a MAX_TOKENS-recovery guard) would be missing the final
        // attempt's text and must fold on the success path too.
        const foldTransportAttemptText = () => {
          transportContinuationParts = mergeDeliveredParts(
            transportContinuationParts,
            consolidateModelResponseParts(transportAttemptParts),
          );
          transportContinuationText = getPlainTextFromParts(
            transportContinuationParts,
          );
          transportAttemptParts = [];
        };

        let acceptQuietToolResultCompletionOnNextAttempt = false;
        for (;;) {
          transportAttemptParts = [];
          let terminalMutationAborted = false;
          let streamEstablished = false;
          let streamYieldedChunk = false;
          let streamYieldedContentChunk = false;
          let streamYieldedVisibleContent = false;
          // A cut that already delivered a `functionCall` cannot be continued
          // from — see the continuation gate below.
          let streamYieldedFunctionCall = false;
          try {
            if (suppressNextRetryEvent) {
              // The branch that scheduled this attempt already emitted its own
              // RETRY, and — if that RETRY was a fresh restart rather than a
              // continuation — already called `resetTransportContinuation`.
              // Resetting again here would clear the state of a continuation
              // that is legitimately in flight.
              suppressNextRetryEvent = false;
            } else if (
              rateLimitRetryCount > 0 ||
              totalInvalidStreamRetryCount() > 0 ||
              streamReplayRetryCount > 0 ||
              transportContinuationCount > 0
            ) {
              // A fresh-restart retry reaching this point means a branch that
              // does not set `suppressNextRetryEvent` (rate limit, invalid
              // stream) chose to re-send the original request.
              resetTransportContinuation();
              yield { type: StreamEventType.RETRY };
            }

            const acceptQuietToolResultCompletion =
              acceptQuietToolResultCompletionOnNextAttempt;
            acceptQuietToolResultCompletionOnNextAttempt = false;
            const stream = await self.makeApiCallAndProcessStream(
              model,
              buildAttemptContents(),
              params,
              prompt_id,
              requestOverrides,
              requestRouteKey,
              turnGoalContext,
              // Captured by value, so the attempt records exactly the prefix
              // `buildAttemptContents()` just asked the model to resume from,
              // even if a later branch resets the continuation.
              transportContinuationPrefix.length > 0
                ? transportContinuationPrefix
                : undefined,
              // Defer the record if this turn truncates at MAX_TOKENS and the
              // recovery block (below) will own it — unless the user pinned
              // maxOutputTokens, in which case recovery is disabled and the
              // turn records normally.
              hasUserMaxTokensOverride ? undefined : 'on-max-tokens',
              acceptQuietToolResultCompletion,
              undefined,
              shouldEscalateMaxOutputTokens,
              () => {
                terminalMutationAborted = true;
              },
              options?.onPreparedRequest,
              promptTokensForClamp,
              false,
              options?.onModelRequestDispatched,
            );
            streamEstablished = true;

            // The processor now owns cancellation persistence for this prefix.
            pendingTransportPrefix = [];
            lastFinishReason = undefined;
            self.lastObservedClosedFinishReason = undefined;
            for await (const chunk of stream) {
              if (terminalMutationAborted) {
                terminalMutationAborted = false;
                yield { type: StreamEventType.RETRY };
              }
              // A parked tool-call finish the pipeline released on its error
              // path, reaching an attempt this loop counts nothing delivered
              // for and with no continuation in flight. The release was decided
              // from the pipeline's own view of what it yielded, which includes
              // chunks the protocol-tag suppression in processStreamResponse
              // withheld — a leading-JSON first chunk, for one. Counting it
              // here would flip the delivered flags and shut the replay gate
              // that is in fact still open, killing on one attempt a turn the
              // replay arm could recover; forwarding it would dispatch a tool
              // call over output the caller never saw. Drop it and let replay
              // re-send. The two content terms mirror the replay gate's, so
              // this fires only where replay is still the live option on
              // content grounds; the error-path partial turn this attempt
              // persisted is popped by that arm. Where replay does not end up
              // firing — its budget spent, or a failure class it does not own
              // — the turn fails as it would have anyway, and all the drop
              // costs is that a tool call belonging to an attempt the caller
              // never saw is not dispatched for it.
              if (
                isFlushedToolCallPark(chunk) &&
                !streamYieldedContentChunk &&
                transportContinuationText.trim().length === 0
              ) {
                continue;
              }
              if (hasCandidateOutput(chunk)) {
                streamYieldedChunk = true;
                streamYieldedAnyChunk = true;
              }
              if (hasNonThoughtCandidateParts(chunk)) {
                streamYieldedContentChunk = true;
              }
              if (hasVisibleNonToolCandidateParts(chunk)) {
                streamYieldedVisibleContent = true;
              }
              // Mirror the visible text into the continuation buffer as it is
              // yielded. Reading it back off history is not an option on the
              // transport path: processStreamResponse deliberately does NOT
              // persist a text-only partial turn when the stream throws, so at
              // the catch below history holds nothing about what the user
              // already saw.
              const chunkParts = chunk.candidates?.[0]?.content?.parts;
              // The processor consolidates its own parts in place before
              // throwing. Keep text independent, but share late phase updates.
              transportAttemptParts.push(
                ...(chunkParts ?? [])
                  .filter(isPlainTextPart)
                  .map((part) => ({ ...part })),
              );
              if (chunkParts?.some((part) => part.functionCall)) {
                streamYieldedFunctionCall = true;
              }
              const fr = firstCandidateFinishReason(chunk);
              if (fr) {
                lastFinishReason = fr;
                if (fr === FinishReason.MAX_TOKENS) {
                  const committedModel = self.history.at(-1);
                  if (committedModel?.role === 'model') {
                    maxTokensCommittedModelContent = committedModel;
                    self.recoveryDisplayContent = committedModel;
                    maxTokensCommittedHistoryMutationVersion =
                      self.historyMutationVersion;
                  }
                }
              }
              yield { type: StreamEventType.CHUNK, value: chunk };
            }

            lastError = null;
            // The merge itself now happens inside `processStreamResponse`,
            // which folds the prefix into the parts before it writes either
            // the JSONL record or the history turn (issue #8094). Merging
            // again here would risk double-applying it: the dedup helper only
            // strips a replayed prefix that clears its significance floor, so
            // a short prefix would survive the second pass and be doubled.
            transportContinuationPrefix = [];
            break;
          } catch (error) {
            if (error instanceof LlmRequestPreparationError) throw error;
            lastError = error;
            if (params.config?.abortSignal?.aborted) throw error;
            // This attempt is over; fold what it delivered into the running
            // buffer before any branch below reads it. Doing this here rather
            // than per chunk keeps the overlap scan anchored at the attempt
            // boundary, which is the only place a replay can occur.
            foldTransportAttemptText();

            const toolArgumentStall = getToolArgumentStallRetryError(error);
            const retryError = toolArgumentStall ?? error;

            // Handle rate-limit / throttling errors returned as stream content.
            // These arrive as StreamContentError with finish_reason="error_finish"
            // from the pipeline, containing the throttling message in the content.
            // Covers TPM throttling, GLM rate limits, and other provider throttling.
            // Classify once per failed attempt; reused by the rate-limit
            // diagnostics below and the transport-retry decision further down.
            const classification = classifyRetryError(retryError, {
              authType: cgConfig?.authType,
              extraRetryErrorCodes,
            });

            // Permanent quota exhaustion (e.g. Bailian token-plan "1-week
            // quota has been exhausted, will reset at ...") can arrive
            // mid-stream as a StreamContentError, bypassing retryWithBackoff
            // (which only wraps stream establishment). Fast-fail before the
            // rate-limit branch: its 429 code would otherwise schedule a 1-5
            // minute delay on an error that cannot succeed until the reset
            // time. Throws a plain Error (no .status) and skips model
            // fallback, matching the retryWithBackoff fast-fail.
            if (isQuotaExhaustedError(retryError)) {
              debugLogger.warn('Quota exhausted mid-stream, fast-failing', {
                retryPath: 'stream',
                retryDecision: 'fail-fast',
                errorKind: classification.kind,
                classificationReason: classification.reason,
              });
              throw new Error(formatQuotaExhaustedMessage(error), {
                cause: error,
              });
            }

            if (
              error instanceof ResponsesHttpError &&
              error.headers.get('x-should-retry') === 'false'
            ) {
              throw error;
            }
            const isRateLimit = isRateLimitError(
              retryError,
              extraRetryErrorCodes,
            );
            if (isRateLimit) {
              const details = getRateLimitErrorDetails(error);
              // The classifier is observation-only here; stream retry control
              // remains governed by isRateLimitError and the retry budget.
              const diagnosticFields = {
                classificationDiagnosis: classification.diagnosis,
                errorKind: classification.kind,
                classificationReason: classification.reason,
                ...details,
              };

              if (rateLimitRetryCount < maxRateLimitRetries) {
                // Discard any partial assistant turn from the failed attempt
                // before scheduling the retry, so a stale partial does not leak
                // into history or the JSONL transcript.
                self.popPendingPartialAssistantTurn();
                rateLimitRetryCount++;
                const delayMs = getRateLimitRetryDelayMs(rateLimitRetryCount, {
                  ...RATE_LIMIT_RETRY_OPTIONS,
                  initialDelayMs: retryInitialDelayMs,
                  maxDelayMs: retryMaxDelayMs,
                  error,
                });
                const message = parseAndFormatApiError(
                  error instanceof Error ? error.message : String(error),
                );
                debugLogger.warn('Rate limit retry scheduled', {
                  retryPath: 'stream',
                  retryDecision: 'retry',
                  attempt: rateLimitRetryCount,
                  maxRetries: maxRateLimitRetries,
                  retryDelayMs: delayMs,
                  ...diagnosticFields,
                });
                const { promise: delayPromise, skip } = delay(
                  delayMs,
                  params.config?.abortSignal,
                );
                resetTransportContinuation();
                yield {
                  type: StreamEventType.RETRY,
                  retryInfo: {
                    message,
                    attempt: rateLimitRetryCount,
                    maxRetries: maxRateLimitRetries,
                    delayMs,
                    skipDelay: skip,
                  },
                };
                await delayPromise;
                rearmQuietAcceptanceIfBudgetSpent();
                continue;
              }

              debugLogger.warn('Rate limit retry exhausted', {
                retryPath: 'stream',
                retryDecision: 'exhausted',
                attempts: rateLimitRetryCount,
                maxRetries: maxRateLimitRetries,
                ...diagnosticFields,
              });
            }

            // Computed above the recovery gates because a status-less upstream
            // failure that is really an oversized-payload rejection has to
            // reach the one-shot compaction below instead of being re-sent:
            // re-sending cannot shrink a request, and the continuation arm
            // would re-send it strictly larger. A reverse proxy in front of the
            // endpoint can reject the serialized request with a bare HTTP 413
            // (no token wording) even below the token-based compaction
            // threshold; it recovers through the same one-shot path (#10380).
            const contextOverflow = getContextLengthExceededInfo(retryError);
            const requestPayloadOverflow =
              getRequestPayloadTooLargeInfo(retryError);

            // HTTP establishment failures already exhausted retryWithBackoff;
            // only server errors raised while reading the stream join replay.
            const isServerStreamError =
              streamEstablished &&
              !isRateLimit &&
              (classification.kind === 'http' ||
                classification.kind === 'sse-provider') &&
              classification.diagnosis === 'retryable' &&
              classification.statusCode !== undefined &&
              classification.statusCode >= 500 &&
              classification.statusCode < 600;
            // The classes a cut may be resumed from: a curated socket-level
            // failure, and a status-less upstream failure the provider traced
            // with its own request id. The latter is what a gateway error
            // frame pushed into an already-200 stream produces, and it can
            // only be decided here: retryWithBackoff resolved when the stream
            // was established, before a single frame was parsed. The overflow
            // exclusion narrows only that class, so a socket cut keeps the
            // verdict it had before this branch existed.
            const isContinuableStreamCut =
              isRetryableStreamTransportError(classification) ||
              (isRetryableStatuslessUpstreamError(classification) &&
                !contextOverflow.isExceeded &&
                !requestPayloadOverflow.isTooLarge);
            // Replay admits one class more than continuation does: a server
            // error raised while reading an established stream (#11634) is
            // worth re-sending from scratch, but is not a cut this branch may
            // ask the model to resume from.
            const isReplayableStreamError =
              isContinuableStreamCut || isServerStreamError;
            const toolArgumentStallBudgetLeft =
              !toolArgumentStall ||
              toolArgumentStallRetryCount <
                STREAM_RETRY_CONFIG.maxToolArgumentStallRetries;

            // Replay transient server errors and curated socket-level failures
            // before any content (non-thought output) has reached callers.
            // Thinking-only output does not block the replay: such an
            // attempt persists nothing (error-path persistence
            // requires a delivered functionCall, which this gate
            // excludes), and the partial turn is popped wholesale
            // below as defense in depth — so nothing the caller saw
            // from that attempt can appear twice. Thinking models can
            // spend minutes in that phase, exactly when gateways
            // close long-lived SSE connections (#7832).
            //
            // A consumer that retracts delivered output on a fresh retry
            // (the Hosted Harness) replays even after content delivery: the
            // resend replaces the retracted output, where a continuation
            // answered with a fresh full answer would glue it back on
            // (#13319). Such sends never take the continuation arm below.
            const replayAdmitsDeliveredContent =
              options?.retractDeliveredOutputOnRetry === true;
            const replayAdmitsCutFunctionCalls =
              options?.retractToolCallsOnRetry === true &&
              !streamYieldedVisibleContent;
            const canReplayAttempt =
              replayAdmitsDeliveredContent ||
              ((!streamYieldedContentChunk || replayAdmitsCutFunctionCalls) &&
                // `streamYieldedContentChunk` is per-attempt, so on its own it
                // cannot tell "nothing has been delivered" from "this attempt
                // was cut while thinking, after earlier attempts already put
                // text on screen". Only the first is replayable; replaying the
                // second discards output the caller is watching. The
                // accumulated buffer is what distinguishes them, and it must be
                // consulted here because this branch is checked before the
                // continuation one below.
                transportContinuationText.trim().length === 0);
            if (
              isReplayableStreamError &&
              canReplayAttempt &&
              streamReplayRetryCount < STREAM_RETRY_CONFIG.maxRetries &&
              toolArgumentStallBudgetLeft
            ) {
              self.popPendingPartialAssistantTurn();
              streamReplayRetryCount++;
              if (toolArgumentStall) toolArgumentStallRetryCount++;
              const delayMs =
                STREAM_RETRY_CONFIG.initialDelayMs * streamReplayRetryCount;
              debugLogger.warn(
                isServerStreamError
                  ? 'Server stream retry scheduled'
                  : 'Transport stream retry scheduled',
                {
                  retryPath: 'stream',
                  retryDecision: 'retry',
                  attempt: streamReplayRetryCount,
                  maxRetries: STREAM_RETRY_CONFIG.maxRetries,
                  retryDelayMs: delayMs,
                  yieldedNonContentChunks: streamYieldedChunk,
                  errorKind: classification.kind,
                  transportCode: classification.transportCode,
                  classificationReason: classification.reason,
                  providerCode: classification.providerCode,
                  requestId: classification.requestId,
                  ...(isServerStreamError && {
                    statusCode: classification.statusCode,
                  }),
                },
              );
              yield {
                type: StreamEventType.RETRY,
                retryDiagnostics: toRetryDiagnostics(classification),
              };
              // A replay is a fresh restart, so anything a previous
              // continuation had staged must go. Without
              // `retractDeliveredOutputOnRetry` the gate above admits only an
              // empty accumulated buffer, which leaves nothing for this to
              // clear; with it the buffer holds the delivered text the caller
              // is about to retract, and clearing it keeps the resend from
              // asking the model to resume output the caller no longer has.
              resetTransportContinuation();
              suppressNextRetryEvent = true;
              await delay(delayMs, params.config?.abortSignal).promise;
              rearmQuietAcceptanceIfBudgetSpent();
              continue;
            }
            // Continuation recovery (issue #7832). Once answer text has been
            // delivered, replaying is off the table — it would duplicate what
            // the caller already has — but propagating is not the only
            // alternative left. Gateways that cap SSE connection lifetime
            // (DashScope closes at ~3-5 min) cut long generations partway
            // through the answer, which is precisely when the replay gate is
            // shut, so large outputs failed outright however many retries were
            // configured. Instead of replaying, keep the delivered text and
            // ask the model to continue from it — the same shape the MAX_TOKENS
            // truncation path already uses: show the model its own partial
            // output, inject a resume instruction, and signal the UI with
            // `isContinuation` so it keeps its text buffer rather than
            // discarding it.
            //
            // A cut that delivered a `functionCall` is excluded: injecting a
            // user turn between a `functionCall` and its `functionResponse`
            // produces a sequence providers reject (the same constraint the
            // MAX_TOKENS recovery loop enforces via its `hasFunctionCall`
            // check), and the scheduler's repair path already covers it.
            // A closed finish reason on an attempt that produced output of its
            // own means that answer already completed (or was definitively
            // blocked) — the failure landed while the SDK was absorbing
            // trailing metadata, so there is nothing to resume and a
            // continuation would only fabricate a tail into durable history.
            // MAX_TOKENS stays continuable: it marks a *truncated* answer, the
            // exact shape this arm exists for.
            // The yielded finish reason governs when one reached the
            // caller; when the tool-result deferral stripped it from the
            // yielded chunks, the close survives only in what
            // processStreamResponse observed.
            const attemptFinishReason =
              lastFinishReason ?? self.lastObservedClosedFinishReason;
            // Scoped to an attempt that closed *with output of its own*. The
            // fabricated tail this veto exists to prevent needs something to
            // fabricate onto: an attempt that contributed no visible part —
            // a bare finish chunk, which is what a model returns when asked to
            // resume an answer it considers complete — leaves the turn with
            // nothing persisted and every other arm shut, so refusing the
            // continuation there strands prose an earlier attempt delivered.
            const attemptClosedWithOwnOutput =
              attemptFinishReason !== undefined &&
              CLOSED_FINISH_REASONS.has(attemptFinishReason) &&
              streamYieldedContentChunk;
            // A consumer retracting delivered output replays instead: a
            // continuation tail is only correct when the provider honors the
            // resume instruction, and a restart is indistinguishable from a
            // perfect continuation — so append is not safe for it (#13319).
            const canContinueAfterTransportCut =
              isContinuableStreamCut &&
              !replayAdmitsDeliveredContent &&
              !attemptClosedWithOwnOutput &&
              !streamYieldedFunctionCall &&
              transportContinuationText.trim().length > 0 &&
              transportContinuationCount <
                STREAM_RETRY_CONFIG.maxContinuationRetries &&
              toolArgumentStallBudgetLeft;
            if (canContinueAfterTransportCut) {
              self.popPendingPartialAssistantTurn();
              transportContinuationCount++;
              if (toolArgumentStall) toolArgumentStallRetryCount++;
              // Everything delivered so far — across earlier continuation
              // attempts too, since `transportContinuationText` accumulates
              // and is never reset while continuing. Each attempt's own text
              // was folded in at the catch above with its replayed overlap
              // stripped, so this carries no fragment twice.
              transportContinuationPrefix = transportContinuationParts;
              pendingTransportPrefix = transportContinuationPrefix;
              const delayMs =
                STREAM_RETRY_CONFIG.initialDelayMs * transportContinuationCount;
              debugLogger.warn('Transport stream continuation scheduled', {
                retryPath: 'stream',
                retryDecision: 'continue',
                attempt: transportContinuationCount,
                maxRetries: STREAM_RETRY_CONFIG.maxContinuationRetries,
                retryDelayMs: delayMs,
                errorKind: classification.kind,
                transportCode: classification.transportCode,
                classificationReason: classification.reason,
                providerCode: classification.providerCode,
                requestId: classification.requestId,
                deliveredChars: transportContinuationText.length,
              });
              // `isContinuation` keeps the UI's text buffer, so the next
              // attempt's chunks append to what is already on screen instead
              // of replacing it. The delivered text and the resume
              // instruction ride along in `buildAttemptContents()`.
              yield {
                type: StreamEventType.RETRY,
                retryDiagnostics: toRetryDiagnostics(classification),
                isContinuation: true,
              };
              suppressNextRetryEvent = true;
              await delay(delayMs, params.config?.abortSignal).promise;
              rearmQuietAcceptanceIfBudgetSpent();
              continue;
            }
            if (isReplayableStreamError) {
              // Reached only when neither branch above fired: content was
              // already delivered so replaying would duplicate it, the
              // replay budget is exhausted, or continuation is unavailable
              // (function-call cut, no text to anchor on, its own budget
              // exhausted, or a closed finish reason — the attempt's answer
              // already completed, so there was nothing to resume).
              debugLogger.warn(
                isServerStreamError
                  ? 'Server stream retry not taken'
                  : 'Transport stream retry not taken',
                {
                  retryPath: 'stream',
                  retryDecision: !toolArgumentStallBudgetLeft
                    ? 'tool_argument_stall_exhausted'
                    : canReplayAttempt
                      ? 'exhausted'
                      : attemptClosedWithOwnOutput
                        ? 'skipped_terminal_finish_reason'
                        : 'skipped_after_content',
                  attempts: streamReplayRetryCount,
                  maxRetries: STREAM_RETRY_CONFIG.maxRetries,
                  continuationAttempts: transportContinuationCount,
                  maxContinuationRetries:
                    STREAM_RETRY_CONFIG.maxContinuationRetries,
                  errorKind: classification.kind,
                  transportCode: classification.transportCode,
                  classificationReason: classification.reason,
                  providerCode: classification.providerCode,
                  requestId: classification.requestId,
                  ...(isServerStreamError && {
                    statusCode: classification.statusCode,
                  }),
                },
              );
            }

            // Both detectors were computed above the recovery gates, so that a
            // status-less upstream failure could be kept out of them.
            if (
              contextOverflow.isExceeded ||
              requestPayloadOverflow.isTooLarge
            ) {
              // Server-limit fallback for omni media (server-feedback-driven
              // transport guard): a request carrying oss:// media that the
              // server rejected as over its input limit is retried with the
              // media degraded one guard-ladder rung further. Runs BEFORE
              // reactive compression — history compression cannot shrink
              // media tokens, which dominate these rejections. Bounded by
              // the guard's maxTransportPasses and only armed when a
              // normalized omni processing config exists (omni sessions).
              const omniDegradeMaxAttempts =
                self.config.getOmniProcessingConfig?.()?.limits
                  .maxTransportPasses ?? 0;
              if (
                contextOverflow.isExceeded &&
                !exactRoute &&
                omniMediaDegradeAttempts < omniDegradeMaxAttempts
              ) {
                const degradeAttempt = omniMediaDegradeAttempts++;
                let degradeOutcome:
                  | { replacedParts: number; degradedResources: number }
                  | undefined;
                try {
                  // Dynamic import keeps the omni pipeline out of the send
                  // path for non-omni sessions (mirrors fileUtils).
                  const { degradeOmniMediaAfterServerReject } = await import(
                    '../omni/reactive-degrade.js'
                  );
                  degradeOutcome = await degradeOmniMediaAfterServerReject(
                    self.config,
                    self.history,
                    degradeAttempt,
                    {
                      signal: params.config?.abortSignal,
                      observedLimitTokens: contextOverflow.limitTokens,
                    },
                  );
                } catch (degradeError) {
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(degradeError)
                  ) {
                    throw degradeError;
                  }
                  debugLogger.warn(
                    'Omni media degradation fallback failed.',
                    degradeError,
                  );
                }
                if (degradeOutcome && degradeOutcome.replacedParts > 0) {
                  self.popPendingPartialAssistantTurn();
                  requestContents = self.getRequestHistoryForRoute(
                    currentUserContent,
                    requestModalities,
                  );
                  debugLogger.warn(
                    `Server input limit exceeded; degraded ` +
                      `${degradeOutcome.degradedResources} omni media ` +
                      `resource(s) in place (attempt ${degradeAttempt + 1}/` +
                      `${omniDegradeMaxAttempts}); retrying.`,
                  );
                  resetTransportContinuation();
                  yield { type: StreamEventType.RETRY };
                  suppressNextRetryEvent = true;
                  rearmQuietAcceptanceIfBudgetSpent();
                  continue;
                }
              }
              // Whether this pass (or a previous one) spent the one-shot
              // payload-overflow recovery; when it did and the error is
              // still a payload overflow, the wrap below turns it into an
              // actionable error (#10380).
              let attemptedPayloadRecovery = false;
              let reactiveInfo: ChatCompressionInfo | undefined;
              let payloadRecoveryThrew = false;
              if (!exactRoute && !reactiveCompressionAttempted) {
                reactiveCompressionAttempted = true;
                attemptedPayloadRecovery = requestPayloadOverflow.isTooLarge;
                // Only the provider-reported actual count is authoritative.
                // Limit/config/default fallbacks are projections and must
                // keep the estimated marker in compression banners.
                const reactiveOriginalTokenCountIsEstimated =
                  contextOverflow.actualTokens === undefined;
                // A bare HTTP 413 carries no provider token counts — the
                // gateway rejected the serialized BYTE size below any token
                // threshold. Falling back to the full context window here
                // would anchor compress()'s newTokenCount math on the window
                // and stamp the post-compaction count ≈ window − visible
                // history (orders of magnitude above the real size), which
                // then force-re-compacts the just-compacted history or
                // false-trips the session-token limit on the next turn
                // (#10380). Anchor on a local estimate of the actual
                // history instead — the same estimator the compaction
                // service's missing-usage accounting path uses.
                const reactiveOriginalTokenCount =
                  contextOverflow.actualTokens ??
                  contextOverflow.limitTokens ??
                  (requestPayloadOverflow.isTooLarge
                    ? estimateContentTokens(
                        self.getHistoryShallow(true),
                        resolveSlimmingConfig(self.config.getChatCompression())
                          .imageTokenEstimate,
                      )
                    : (cgConfig?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT));
                debugLogger.warn(
                  requestPayloadOverflow.isTooLarge
                    ? 'Request body rejected with HTTP 413; attempting reactive compression.'
                    : 'Context length exceeded; attempting reactive compression.',
                );
                // The failed text stream no longer owns cancellation recording.
                if (!streamYieldedFunctionCall) {
                  pendingTransportPrefix = transportContinuationParts;
                }
                try {
                  reactiveInfo = await self.tryCompress(
                    prompt_id,
                    true,
                    params.config?.abortSignal,
                    {
                      originalTokenCountOverride: {
                        count: reactiveOriginalTokenCount,
                        isEstimated: reactiveOriginalTokenCountIsEstimated,
                      },
                      precomputedEffectiveTokens: reactiveOriginalTokenCount,
                      // The ceiling this very error reported. Sizing the
                      // retry against the inferred window instead re-posts the
                      // oversize history to the server that just rejected it
                      // (#13432). `limitKind` says whether that number bounds
                      // the window or only the prompt: an input bound cannot
                      // size the output budget (#13876).
                      observedServerCeiling: contextOverflow.limitTokens,
                      observedServerCeilingKind: contextOverflow.limitKind,
                      requestGenerationConfig: params.config,
                      requestRouteKey,
                      trigger: 'auto',
                      requestPayloadTooLarge: requestPayloadOverflow.isTooLarge,
                    },
                  );

                  if (
                    reactiveInfo.compressionStatus ===
                    CompressionStatus.COMPRESSED
                  ) {
                    // No-op today: tryCompress's setHistory has already
                    // cleared the marker. Kept for uniformity with the
                    // other retry branches in case a future in-place
                    // tryCompress stops resetting it.
                    self.popPendingPartialAssistantTurn();

                    // Reactive compression replaces the committed user turn.
                    // Keep its one-shot notice in the rebuilt retry request.
                    const noticeText = manualPlanExitNoticeText;
                    if (
                      noticeText &&
                      !self.history.some((content) =>
                        content.parts?.some((part) =>
                          part.text?.includes(noticeText),
                        ),
                      )
                    ) {
                      const lastContent = self.history.at(-1);
                      if (lastContent?.role === 'user') {
                        lastContent.parts = [
                          ...(lastContent.parts ?? []),
                          { text: noticeText },
                        ];
                      } else {
                        self.history.push(
                          createUserContent([{ text: noticeText }]),
                        );
                      }
                    }

                    // Same one-copy problem for a suppressed hook block: the
                    // compaction replaced the history entry that held it.
                    if (options?.suppressedHookContext) {
                      const lastContent = self.history.at(-1);
                      const hookContextPart = createUserPromptSubmitContextPart(
                        options.suppressedHookContext,
                      );
                      if (lastContent?.role === 'user') {
                        lastContent.parts = [
                          ...(lastContent.parts ?? []),
                          hookContextPart,
                        ];
                      } else {
                        self.history.push(createUserContent([hookContextPart]));
                      }
                    }
                    requestContents = self.getRequestHistoryForRoute(
                      currentUserContent,
                      requestModalities,
                    );
                    debugLogger.info(
                      `Reactive compression succeeded: ` +
                        `${reactiveInfo.originalTokenCount} -> ` +
                        `${reactiveInfo.newTokenCount} tokens.`,
                    );
                    yield {
                      type: StreamEventType.COMPRESSED,
                      info: reactiveInfo,
                    };
                    // Drop the stale continuation before telling the UI to
                    // clear it: the consumer may cancel at the RETRY yield.
                    resetTransportContinuation();
                    yield { type: StreamEventType.RETRY };
                    suppressNextRetryEvent = true;
                    rearmQuietAcceptanceIfBudgetSpent();
                    continue;
                  }

                  debugLogger.warn(
                    requestPayloadOverflow.isTooLarge
                      ? `Reactive compression did not recover request ` +
                          `payload overflow: ` +
                          `status=${reactiveInfo.compressionStatus}.`
                      : `Reactive compression did not recover context ` +
                          `overflow: status=${reactiveInfo.compressionStatus}.`,
                  );
                  if (
                    isCompressionFailureStatus(reactiveInfo.compressionStatus)
                  ) {
                    if (
                      requestPayloadOverflow.isTooLarge &&
                      reactiveInfo.compressionStatus ===
                        CompressionStatus.COMPRESSION_FAILED_API_ERROR
                    ) {
                      payloadRecoveryThrew = true;
                    }
                    // Reactive compression is force=true so tryCompress's
                    // failure branch did not increment the counter. Count it
                    // explicitly as one strike — a single transient error
                    // (network blip, model 5xx) should not permanently latch
                    // the breaker; only repeated reactive failures should.
                    // The only recovery path for a latched counter is a
                    // successful compaction (post-call reset at the COMPRESSED
                    // branch in tryCompress); hard-rescue forwards the counter
                    // as-is since force=true bypasses the breaker.
                    self.consecutiveFailures += 1;
                    if (self.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                      debugLogger.warn(
                        `[compaction] circuit breaker tripped after ${self.consecutiveFailures} consecutive failures (reactive overflow path); auto-compaction will NOOP on the cheap-gate until a successful force compaction resets the counter.`,
                      );
                    }
                  }
                } catch (compressionError) {
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(compressionError)
                  ) {
                    throw compressionError;
                  }
                  payloadRecoveryThrew = requestPayloadOverflow.isTooLarge;
                  debugLogger.warn(
                    'Reactive compression failed.',
                    compressionError,
                  );
                }
              } else {
                attemptedPayloadRecovery =
                  requestPayloadOverflow.isTooLarge &&
                  reactiveCompressionAttempted &&
                  !exactRoute;
                debugLogger.warn(
                  requestPayloadOverflow.isTooLarge
                    ? 'Reactive compression already attempted; ' +
                        'propagating the request payload overflow error to ' +
                        'caller.'
                    : 'Reactive compression already attempted; ' +
                        'propagating the context overflow error to caller.',
                );
              }
              if (attemptedPayloadRecovery) {
                if (payloadRecoveryThrew) {
                  // The compaction attempt itself failed transiently
                  // (side-query 5xx/reset): this send's one-shot is spent,
                  // but reactiveCompressionAttempted is per-send, so the
                  // next prompt starts fresh and may recover. Propagate the
                  // original 413 — the new-session advice is unearned
                  // (#10380).
                  debugLogger.warn(
                    'Request payload overflow recovery failed transiently; ' +
                      'propagating the original 413 so the next send can ' +
                      'retry recovery.',
                  );
                } else {
                  // The one-shot recovery is spent: compaction either was
                  // already attempted or could not shrink the request below
                  // the gateway's byte limit. Re-sending the same history
                  // would keep failing every prompt, so surface an
                  // actionable next step instead of the bare 413 (#10380).
                  // A NOOP without a hook veto means there was no earlier
                  // history to compress, so a new session would not help.
                  debugLogger.warn(
                    'Request payload overflow recovery exhausted; ' +
                      'surfacing actionable 413 error.',
                  );
                  const actionableError = new Error(
                    reactiveInfo?.hookBlockReason !== undefined
                      ? `Model request exceeds the endpoint request-body limit (HTTP 413). Automatic compaction was blocked by a PreCompact hook: ${reactiveInfo.hookBlockReason}`
                      : reactiveInfo?.compressionStatus ===
                          CompressionStatus.NOOP
                        ? REQUEST_PAYLOAD_TOO_LARGE_NOOP_MESSAGE
                        : REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE,
                    { cause: error },
                  );
                  // Reuse the cause-aware lookup that detected the 413: the
                  // shallow top-level getErrorStatus misses cause-wrapped
                  // statuses, and the actionable error would lose its .status
                  // for downstream bucketing (#10380).
                  const payloadStatus = requestPayloadOverflow.status;
                  if (payloadStatus !== undefined) {
                    Object.assign(actionableError, { status: payloadStatus });
                  }
                  lastError = actionableError;
                }
              }
              break;
            }

            if (
              error instanceof InvalidStreamError &&
              (error.type === 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS' ||
                (error.type === 'NO_RESPONSE_TEXT' &&
                  lastFinishReason === FinishReason.MAX_TOKENS)) &&
              !maxTokensEscalated &&
              !hasUserMaxTokensOverride &&
              shouldEscalateMaxOutputTokens
            ) {
              lastError = null;
              lastFinishReason = FinishReason.MAX_TOKENS;
              break;
            }

            // Invalid stream responses use INVALID_STREAM_RETRY_CONFIG, which
            // is independent from HTTP retries handled by retryWithBackoff.
            const isInvalidStreamError = error instanceof InvalidStreamError;
            const maxInvalidStreamRetries =
              isInvalidStreamError && error.type === 'PROTOCOL_TAG_LEAK'
                ? INVALID_STREAM_RETRY_CONFIG.protocolTagLeakMaxRetries
                : INVALID_STREAM_RETRY_CONFIG.transientMaxRetries;
            const invalidStreamRetryCount =
              isInvalidStreamError && error.type === 'PROTOCOL_TAG_LEAK'
                ? protocolTagLeakRetryCount
                : transientInvalidStreamRetryCount;
            if (
              isInvalidStreamError &&
              invalidStreamRetryCount < maxInvalidStreamRetries
            ) {
              self.popPendingPartialAssistantTurn();
              const nextInvalidStreamRetryCount = invalidStreamRetryCount + 1;
              if (error.type === 'PROTOCOL_TAG_LEAK') {
                protocolTagLeakRetryCount = nextInvalidStreamRetryCount;
              } else {
                transientInvalidStreamRetryCount = nextInvalidStreamRetryCount;
              }
              // The armed attempt itself can fail with an invalid-stream
              // error and be rescheduled here; rearm so the acceptance is
              // not lost across error types (a tag-leak retry scheduled
              // after the transient budget is spent must still land armed).
              // Transient-keyed, so a tag-leak-only exhaustion never arms
              // prematurely (#9026, #7039 retry-first).
              rearmQuietAcceptanceIfBudgetSpent();
              const delayMs =
                INVALID_STREAM_RETRY_CONFIG.initialDelayMs *
                nextInvalidStreamRetryCount;
              debugLogger.warn(
                `Invalid stream [${(error as InvalidStreamError).type}] ` +
                  `(retry ${nextInvalidStreamRetryCount}/${maxInvalidStreamRetries}). ` +
                  `Waiting ${delayMs / 1000}s before retrying...`,
              );
              logContentRetry(
                self.config,
                new ContentRetryEvent(
                  nextInvalidStreamRetryCount - 1,
                  (error as InvalidStreamError).type,
                  delayMs,
                  model,
                ),
              );
              yield { type: StreamEventType.RETRY };
              await delay(delayMs, params.config?.abortSignal).promise;
              continue;
            }
            break;
          }
        }

        // Max output tokens handling: if the retry loop succeeded but hit
        // MAX_TOKENS, retry once at an escalated output limit only when that
        // would raise the effective initial limit. The escalation target is
        // OUTPUT_TOKEN_CEILING, routed through the same window clamp as the
        // initial request so the retry itself cannot overflow the window.
        // When the initial limit is already at the ceiling (for example the
        // clamp was binding), skip the no-op escalation call but still run
        // continuation recovery on the partial response. These follow-up
        // streams still need the same InvalidStreamError retry guard as the
        // main send loop; otherwise a leaked protocol-tag turn would bypass
        // the primary rollback/retry path entirely.
        let recoveryAttemptInFlight = false;
        let activeRecoveryDeferredRecordCount: number | undefined;
        let activeRecoveryHistoryMutationVersion: number | undefined;
        let activeRecoveryVisibleParts: Part[] = [];
        let activeRecoveryVisibleTokens:
          | GenerateContentResponseUsageMetadata
          | undefined;
        let activeRecoveryReplayedPartMetadata:
          | Record<string, unknown>
          | undefined;
        const activeRecoveryAttemptOwnsTail = () =>
          self.history.at(-1) === self.activeRecoveryUserContent ||
          (self.history.at(-2) === self.activeRecoveryUserContent &&
            self.history.at(-1) === self.activeRecoveryModelContent);
        const activeRecoveryAttemptIsCurrent = () =>
          self.historyMutationVersion ===
            activeRecoveryHistoryMutationVersion &&
          activeRecoveryAttemptOwnsTail();
        const rollbackRecoveryAttempt = () => {
          // Remove only entries owned by this attempt. A public mutation can
          // append or replace history while the generator is suspended.
          if (self.activeRecoveryModelContent) {
            const recoveryModelIndex = self.history.indexOf(
              self.activeRecoveryModelContent,
            );
            if (recoveryModelIndex >= 0) {
              self.history.splice(recoveryModelIndex, 1);
            }
          }
          if (self.activeRecoveryUserContent) {
            const recoveryUserIndex = self.history.indexOf(
              self.activeRecoveryUserContent,
            );
            if (recoveryUserIndex >= 0) {
              self.history.splice(recoveryUserIndex, 1);
            }
          }
          if (
            activeRecoveryDeferredRecordCount !== undefined &&
            self.deferredMaxTokensRecords.length >
              activeRecoveryDeferredRecordCount
          ) {
            self.deferredMaxTokensRecords.length =
              activeRecoveryDeferredRecordCount;
            if (activeRecoveryDeferredRecordCount === 0) {
              self.deferredMaxTokensRecordTarget = undefined;
            }
          }
          self.clearPendingPartialState();
        };
        rollbackActiveRecoveryAttempt = () => {
          if (!recoveryAttemptInFlight) return;
          rollbackRecoveryAttempt();
          recoveryAttemptInFlight = false;
          self.activeRecoveryUserContent = undefined;
          self.activeRecoveryModelContent = undefined;
          activeRecoveryDeferredRecordCount = undefined;
          activeRecoveryHistoryMutationVersion = undefined;
          activeRecoveryVisibleParts = [];
          activeRecoveryVisibleTokens = undefined;
          activeRecoveryReplayedPartMetadata = undefined;
        };
        abandonActiveRecoveryAttempt = () => {
          if (!recoveryAttemptInFlight || !activeRecoveryAttemptIsCurrent()) {
            rollbackActiveRecoveryAttempt?.();
            return;
          }
          const visibleNonFunctionCallParts = activeRecoveryVisibleParts.filter(
            (part) => part.functionCall === undefined,
          );
          if (
            visibleNonFunctionCallParts.length === 0 &&
            !activeRecoveryReplayedPartMetadata
          ) {
            rollbackActiveRecoveryAttempt?.();
            return;
          }
          const recoveryUserIndex = self.history.indexOf(
            self.activeRecoveryUserContent!,
          );
          const recoveryBase = self.history[recoveryUserIndex - 1];
          if (recoveryBase?.role !== 'model') {
            rollbackActiveRecoveryAttempt?.();
            return;
          }
          const normalizedVisibleParts = consolidateModelResponseParts(
            visibleNonFunctionCallParts.map((part) => ({ ...part })),
          );
          if (activeRecoveryReplayedPartMetadata && recoveryBase.parts) {
            const replayBoundaryIndex = findLastPlainTextPartIndex(
              recoveryBase.parts,
            );
            if (replayBoundaryIndex >= 0) {
              const replayBoundaryPart =
                recoveryBase.parts[replayBoundaryIndex]!;
              recoveryBase.parts[replayBoundaryIndex] = {
                ...replayBoundaryPart,
                partMetadata: {
                  ...replayBoundaryPart.partMetadata,
                  ...activeRecoveryReplayedPartMetadata,
                },
              };
            }
          }
          recoveryBase.parts = appendRecoveryContinuationParts(
            recoveryBase.parts,
            normalizedVisibleParts,
            true,
          );
          const previousDeferredRecord = self.deferredMaxTokensRecords.findLast(
            ({ modelContent }) => modelContent === recoveryBase,
          );
          if (previousDeferredRecord) {
            const committedAttemptRecord = self.activeRecoveryModelContent
              ? self.deferredMaxTokensRecords.findLast(
                  ({ modelContent }) =>
                    modelContent === self.activeRecoveryModelContent,
                )
              : undefined;
            const goalTokensAlreadyAccumulated =
              committedAttemptRecord?.record.goalTokensAlreadyAccumulated ===
              true;
            const abandonedRecord: Parameters<
              ChatRecordingService['recordAssistantTurn']
            >[0] = {
              ...previousDeferredRecord.record,
              tokens: activeRecoveryVisibleTokens,
              usageMetadataIsEstimated: true,
              goalTokensAlreadyAccumulated:
                goalTokensAlreadyAccumulated || undefined,
            };
            self.lastPromptTokenCountIsEstimated = true;
            if (
              !goalTokensAlreadyAccumulated &&
              activeRecoveryVisibleTokens &&
              turnGoalContext &&
              self.chatRecordingService
            ) {
              self.chatRecordingService.recordGoalTurnUsage(
                turnGoalContext,
                activeRecoveryVisibleTokens,
              );
              abandonedRecord.goalTokensAlreadyAccumulated = true;
            }
            self.deferredMaxTokensRecords.push({
              record: abandonedRecord,
              modelContent: recoveryBase,
            });
          }
          if (self.activeRecoveryModelContent) {
            const recoveryModelIndex = self.history.indexOf(
              self.activeRecoveryModelContent,
            );
            if (recoveryModelIndex >= 0) {
              self.history.splice(recoveryModelIndex, 1);
            }
          }
          self.history.splice(recoveryUserIndex, 1);
          self.clearPendingPartialState();
          recoveryAttemptInFlight = false;
          self.activeRecoveryUserContent = undefined;
          self.activeRecoveryModelContent = undefined;
          activeRecoveryDeferredRecordCount = undefined;
          activeRecoveryHistoryMutationVersion = undefined;
          activeRecoveryVisibleParts = [];
          activeRecoveryVisibleTokens = undefined;
          activeRecoveryReplayedPartMetadata = undefined;
        };
        const completeActiveRecoveryAttempt = () => {
          if (!recoveryAttemptInFlight) return;
          if (!activeRecoveryAttemptIsCurrent()) {
            rollbackActiveRecoveryAttempt?.();
            return;
          }
          if (self.coalesceRecoveryPairs(1) !== 1) {
            throw new Error(
              'Failed to coalesce a completed output-recovery continuation.',
            );
          }
          self.recoveryDisplayContent = self.history.at(-1);
          recoveryAttemptInFlight = false;
          self.activeRecoveryUserContent = undefined;
          self.activeRecoveryModelContent = undefined;
          activeRecoveryDeferredRecordCount = undefined;
          activeRecoveryHistoryMutationVersion = undefined;
          activeRecoveryReplayedPartMetadata = undefined;
        };
        type InvalidStreamRetryEvent =
          | Extract<StreamEvent, { type: StreamEventType.CHUNK }>
          | Extract<StreamEvent, { type: StreamEventType.RETRY }>;
        const makeRecoveryStopEvent = (): InvalidStreamRetryEvent => ({
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: { role: 'model', parts: [] },
                finishReason: FinishReason.STOP,
              },
            ],
          } as unknown as GenerateContentResponse,
        });
        const getSurvivingRecoveryDisplayContent = () => {
          const content = self.recoveryDisplayContent;
          return content?.role === 'model' && self.history.includes(content)
            ? content
            : undefined;
        };
        const makeRecoveryRetryEvent = (): InvalidStreamRetryEvent => ({
          type: StreamEventType.RETRY,
          ...(getSurvivingRecoveryDisplayContent()
            ? { isContinuation: true }
            : {}),
        });
        const makeRecoveryRedisplayEvents = (): InvalidStreamRetryEvent[] => {
          const content = getSurvivingRecoveryDisplayContent();
          // RETRY clears pending tool calls. Replaying one here would arm it
          // again even though this path terminates the interrupted recovery.
          const parts = content?.parts?.filter(
            (part) => part.functionCall === undefined,
          );
          if (!parts || parts.length === 0) return [];
          return [
            {
              type: StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { role: 'model', parts } }],
              } as GenerateContentResponse,
            },
          ];
        };
        if (
          lastError === null &&
          lastFinishReason === FinishReason.MAX_TOKENS &&
          maxTokensCommittedModelContent !== undefined &&
          (self.historyMutationVersion !==
            maxTokensCommittedHistoryMutationVersion ||
            self.history.at(-1) !== maxTokensCommittedModelContent)
        ) {
          lastFinishReason = FinishReason.STOP;
          self.settleDeferredMaxTokensRecords();
          yield makeRecoveryRetryEvent();
          yield makeRecoveryStopEvent();
        }
        const streamWithInvalidStreamRetries = async function* (
          buildAttempt: () => {
            requestContents: Content[];
            params: SendMessageParameters;
            rollback: () => void;
            isCurrent?: () => boolean;
            onMutationAbort?: () => InvalidStreamRetryEvent[];
            recordDeferral?: 'on-max-tokens' | 'always';
            onModelTurnCommitted?: (content: Content) => void;
            preserveVisibleOutputOnFailure?: boolean;
          },
          retryEvent: Extract<StreamEvent, { type: StreamEventType.RETRY }> = {
            type: StreamEventType.RETRY,
          },
        ): AsyncGenerator<InvalidStreamRetryEvent> {
          let transientRetryCount = 0;
          let protocolTagLeakRetryCount = 0;
          let acceptQuietToolResultCompletionOnNextAttempt = false;
          for (;;) {
            const attemptState = buildAttempt();
            const mutationAbortEvents = (): InvalidStreamRetryEvent[] => {
              attemptState.rollback();
              return [
                { type: StreamEventType.RETRY },
                ...(attemptState.onMutationAbort?.() ?? []),
                makeRecoveryStopEvent(),
              ];
            };
            let yieldedVisibleOutput = false;
            const bufferedContinuationChunks: GenerateContentResponse[] = [];
            try {
              if (attemptState.isCurrent && !attemptState.isCurrent()) {
                for (const event of mutationAbortEvents()) yield event;
                return;
              }
              const acceptQuietToolResultCompletion =
                acceptQuietToolResultCompletionOnNextAttempt;
              acceptQuietToolResultCompletionOnNextAttempt = false;
              const stream = await self.makeApiCallAndProcessStream(
                model,
                attemptState.requestContents,
                attemptState.params,
                prompt_id,
                requestOverrides,
                requestRouteKey,
                turnGoalContext,
                undefined,
                attemptState.recordDeferral,
                acceptQuietToolResultCompletion,
                attemptState.onModelTurnCommitted,
                false,
                undefined,
                options?.onPreparedRequest,
                promptTokensForClamp,
                retryEvent.isContinuation === true,
                options?.onModelRequestDispatched,
              );
              let terminalChunks: GenerateContentResponse[] | undefined;
              const streamIterator = stream[Symbol.asyncIterator]();
              try {
                for (;;) {
                  if (attemptState.isCurrent && !attemptState.isCurrent()) {
                    for (const event of mutationAbortEvents()) yield event;
                    return;
                  }
                  const next = await streamIterator.next();
                  if (attemptState.isCurrent && !attemptState.isCurrent()) {
                    for (const event of mutationAbortEvents()) yield event;
                    return;
                  }
                  if (next.done) break;
                  const chunk = next.value;
                  if (
                    attemptState.recordDeferral !== undefined &&
                    (terminalChunks !== undefined ||
                      firstCandidateFinishReason(chunk) !== undefined)
                  ) {
                    (terminalChunks ??= []).push(chunk);
                  } else if (
                    retryEvent.isContinuation &&
                    !yieldedVisibleOutput &&
                    !hasDisplayableStreamOutput(chunk)
                  ) {
                    bufferedContinuationChunks.push(chunk);
                  } else {
                    for (const bufferedChunk of bufferedContinuationChunks) {
                      yield {
                        type: StreamEventType.CHUNK,
                        value: bufferedChunk,
                      };
                    }
                    bufferedContinuationChunks.length = 0;
                    yieldedVisibleOutput ||= hasDisplayableStreamOutput(chunk);
                    yield { type: StreamEventType.CHUNK, value: chunk };
                  }
                }
              } finally {
                await awaitBoundedStreamReturn(
                  streamIterator.return?.(undefined),
                );
              }
              for (const chunk of bufferedContinuationChunks) {
                if (attemptState.isCurrent && !attemptState.isCurrent()) {
                  for (const event of mutationAbortEvents()) yield event;
                  return;
                }
                yield { type: StreamEventType.CHUNK, value: chunk };
              }
              if (attemptState.isCurrent && !attemptState.isCurrent()) {
                for (const event of mutationAbortEvents()) yield event;
                return;
              }
              for (const chunk of terminalChunks ?? []) {
                yield { type: StreamEventType.CHUNK, value: chunk };
              }
              return;
            } catch (error) {
              if (attemptState.params.config?.abortSignal?.aborted) throw error;
              if (
                attemptState.preserveVisibleOutputOnFailure &&
                yieldedVisibleOutput
              ) {
                throw error;
              }
              attemptState.rollback();
              if (!(error instanceof InvalidStreamError)) throw error;

              const maxContinuationRetries =
                error.type === 'PROTOCOL_TAG_LEAK'
                  ? INVALID_STREAM_RETRY_CONFIG.protocolTagLeakMaxRetries
                  : INVALID_STREAM_RETRY_CONFIG.transientMaxRetries;
              const continuationRetryCount =
                error.type === 'PROTOCOL_TAG_LEAK'
                  ? protocolTagLeakRetryCount
                  : transientRetryCount;
              if (continuationRetryCount >= maxContinuationRetries) {
                throw error;
              }

              const nextContinuationRetryCount = continuationRetryCount + 1;
              if (error.type === 'PROTOCOL_TAG_LEAK') {
                protocolTagLeakRetryCount = nextContinuationRetryCount;
              } else {
                transientRetryCount = nextContinuationRetryCount;
              }
              // Same arming rule as the main send loop (#9026): keyed to
              // the transient bucket only (quiet completions surface as a
              // transient-type error), so a tag-leak-only exhaustion does
              // not arm prematurely (#7039 retry-first).
              if (
                transientRetryCount >=
                INVALID_STREAM_RETRY_CONFIG.transientMaxRetries
              ) {
                acceptQuietToolResultCompletionOnNextAttempt = true;
              }
              const delayMs =
                INVALID_STREAM_RETRY_CONFIG.initialDelayMs *
                nextContinuationRetryCount;
              debugLogger.warn(
                `Invalid stream [${error.type}] during output continuation ` +
                  `(retry ${nextContinuationRetryCount}/${maxContinuationRetries}). ` +
                  `Waiting ${delayMs / 1000}s before retrying...`,
              );
              logContentRetry(
                self.config,
                new ContentRetryEvent(
                  nextContinuationRetryCount - 1,
                  error.type,
                  delayMs,
                  model,
                ),
              );
              yield retryEvent;
              await delay(delayMs, attemptState.params.config?.abortSignal)
                .promise;
            }
          }
        };
        if (
          lastError === null &&
          lastFinishReason === FinishReason.MAX_TOKENS &&
          !maxTokensEscalated &&
          !hasUserMaxTokensOverride
        ) {
          maxTokensEscalated = true;
          let recoveryFinishReason: string | undefined = lastFinishReason;
          let recoveryParams: SendMessageParameters = params;

          if (shouldEscalateMaxOutputTokens) {
            self.lastRequestMaxOutputTokens = escalatedLimit;
            let escalatedCommittedModelContent: Content | undefined;
            let escalatedCommittedHistoryMutationVersion: number | undefined;
            let escalatedMaxTokensObserved = false;
            let escalationAborted = false;
            debugLogger.info(
              `Output truncated at ${effectiveInitialMaxOutputTokens} tokens. ` +
                `Escalating to ${escalatedLimit} tokens.`,
            );
            const escalatedHistoryMutationVersion = self.historyMutationVersion;
            const truncatedModelContent = self.history.at(-1);
            const truncatedModelIndex = self.history.length - 1;
            const truncatedHistoryPrefix = self.history.slice(
              0,
              truncatedModelIndex,
            );
            const truncatedDeferredRecords = [...self.deferredMaxTokensRecords];
            let yieldedVisibleEscalatedOutput = false;
            const restoreTruncatedTurnOnAbort = (
              redisplayCommittedVisible = false,
            ) => {
              if (
                truncatedModelContent?.role !== 'model' ||
                self.history.includes(truncatedModelContent)
              ) {
                self.settleDeferredMaxTokensRecords();
                return makeRecoveryRedisplayEvents();
              }
              if (
                escalatedCommittedModelContent !== undefined &&
                self.history.includes(escalatedCommittedModelContent)
              ) {
                // Settling writes this turn's single record, so hand it the
                // attempt's pending partial (usage, Goal billing) instead of
                // letting the generator's finally record the turn again.
                const pendingRecord = self.pendingPartialAssistantRecord;
                const pendingIndex = self.pendingPartialAssistantTurnIndex;
                if (
                  pendingRecord !== null &&
                  pendingIndex !== null &&
                  self.history[pendingIndex] ===
                    escalatedCommittedModelContent &&
                  !self.activeRecoveryUserContent &&
                  self.deferredMaxTokensRecordTarget ===
                    escalatedCommittedModelContent
                ) {
                  self.deferredMaxTokensRecords.push({
                    record: pendingRecord,
                    modelContent: escalatedCommittedModelContent,
                  });
                  self.clearPendingPartialState();
                }
                self.settleDeferredMaxTokensRecords();
                return redisplayCommittedVisible ||
                  !yieldedVisibleEscalatedOutput
                  ? makeRecoveryRedisplayEvents()
                  : [];
              }
              const prefixSurvives = truncatedHistoryPrefix.every(
                (entry, index) => self.history[index] === entry,
              );
              if (
                prefixSurvives &&
                self.history[truncatedModelIndex]?.role !== 'model'
              ) {
                self.history.splice(
                  truncatedModelIndex,
                  0,
                  truncatedModelContent,
                );
                for (const deferred of truncatedDeferredRecords) {
                  deferred.modelContent = truncatedModelContent;
                }
                self.deferredMaxTokensRecords = truncatedDeferredRecords;
                self.deferredMaxTokensRecordTarget = truncatedModelContent;
                self.recoveryDisplayContent = truncatedModelContent;
              }
              self.settleDeferredMaxTokensRecords();
              const redisplayEvents = makeRecoveryRedisplayEvents();
              return yieldedVisibleEscalatedOutput
                ? ([
                    { type: StreamEventType.RETRY },
                    ...redisplayEvents,
                  ] satisfies InvalidStreamRetryEvent[])
                : redisplayEvents;
            };
            let escalatedVisibleParts: Part[] = [];
            let escalatedVisibleTokens:
              | GenerateContentResponseUsageMetadata
              | undefined;
            let escalatedAttemptCommitted = false;
            abandonEscalatedAttempt = () => {
              if (
                escalatedAttemptCommitted ||
                (escalatedCommittedModelContent !== undefined &&
                  self.history.includes(escalatedCommittedModelContent))
              ) {
                return;
              }
              const visibleNonFunctionCallParts = escalatedVisibleParts.filter(
                (part) => part.functionCall === undefined,
              );
              if (
                visibleNonFunctionCallParts.length === 0 ||
                self.historyMutationVersion !== escalatedHistoryMutationVersion
              ) {
                self.popPendingPartialAssistantTurn();
                return;
              }
              const normalizedVisibleParts = consolidateModelResponseParts(
                visibleNonFunctionCallParts.map((part) => ({ ...part })),
              );
              const modelContent: Content = {
                role: 'model',
                parts: appendRecoveryContinuationParts(
                  undefined,
                  normalizedVisibleParts,
                ),
              };
              self.history.push(modelContent);
              try {
                self.chatRecordingService?.recordAssistantTurn({
                  model,
                  message: buildRecordMessageFromHistoryParts(
                    modelContent.parts ?? [],
                  ),
                  tokens: escalatedVisibleTokens,
                  usageMetadataIsEstimated: true,
                  contextWindowSize: cgConfigForThresholds?.contextWindowSize,
                  ...(turnGoalContext
                    ? { goalContext: { ...turnGoalContext } }
                    : {}),
                });
              } catch (recordErr) {
                debugLogger.error(
                  '[MAX_TOKENS_DEFER] Failed to persist visible escalated output: ' +
                    (recordErr instanceof Error
                      ? recordErr.message
                      : String(recordErr)),
                );
              }
              self.lastPromptTokenCountIsEstimated = true;
              escalatedAttemptCommitted = true;
              escalatedVisibleParts = [];
              escalatedVisibleTokens = undefined;
            };
            // Signal UI to discard partial output
            yield {
              type: StreamEventType.RETRY,
              maxOutputTokensEscalated: escalatedLimit,
            };
            if (
              self.historyMutationVersion !== escalatedHistoryMutationVersion
            ) {
              const redisplayEvents = restoreTruncatedTurnOnAbort();
              recoveryFinishReason = FinishReason.STOP;
              escalationAborted = true;
              for (const event of redisplayEvents) yield event;
              yield makeRecoveryStopEvent();
            } else if (
              truncatedModelContent?.role === 'model' &&
              self.history.at(-1) === truncatedModelContent
            ) {
              self.history.pop();
              self.clearDeferredMaxTokensRecords();
            }
            // Retry with escalated max_tokens
            const escalatedParams: SendMessageParameters = {
              ...params,
              config: {
                ...params.config,
                maxOutputTokens: escalatedLimit,
              },
            };
            recoveryParams = escalatedParams;
            if (!escalationAborted) {
              recoveryFinishReason = undefined;
            }
            try {
              if (!escalationAborted) {
                for await (const event of streamWithInvalidStreamRetries(() => {
                  escalatedVisibleParts = [];
                  escalatedVisibleTokens = undefined;
                  escalatedAttemptCommitted = false;
                  yieldedVisibleEscalatedOutput = false;
                  return {
                    requestContents,
                    params: escalatedParams,
                    rollback: () => {
                      self.popPendingPartialAssistantTurn();
                      escalatedVisibleParts = [];
                      escalatedVisibleTokens = undefined;
                    },
                    onMutationAbort: () => restoreTruncatedTurnOnAbort(true),
                    isCurrent: () =>
                      self.historyMutationVersion ===
                      escalatedHistoryMutationVersion,
                    // The escalated turn replaces the initial truncated turn, so
                    // its record remains owned until either STOP or MAX_TOKENS is
                    // committed.
                    recordDeferral: 'always',
                    onModelTurnCommitted: (content) => {
                      escalatedCommittedModelContent = content;
                      self.recoveryDisplayContent = content;
                      escalatedCommittedHistoryMutationVersion =
                        self.historyMutationVersion;
                      for (const deferred of truncatedDeferredRecords) {
                        deferred.modelContent = content;
                      }
                      const missingTruncatedRecords =
                        truncatedDeferredRecords.filter(
                          (deferred) =>
                            !self.deferredMaxTokensRecords.includes(deferred),
                        );
                      self.deferredMaxTokensRecords.unshift(
                        ...missingTruncatedRecords,
                      );
                      self.deferredMaxTokensRecordTarget = content;
                    },
                    preserveVisibleOutputOnFailure: true,
                  };
                })) {
                  if (event.type === StreamEventType.RETRY) {
                    yield event;
                    continue;
                  }
                  const fr = firstCandidateFinishReason(event.value);
                  escalatedVisibleTokens = event.value.usageMetadata
                    ? coerceUsageMetadata({
                        ...escalatedVisibleTokens,
                        ...event.value.usageMetadata,
                      })
                    : escalatedVisibleTokens;
                  if (!fr) {
                    escalatedVisibleParts.push(
                      ...(
                        event.value.candidates?.[0]?.content?.parts ?? []
                      ).map((part) => ({ ...part })),
                    );
                  }
                  if (fr) {
                    escalatedMaxTokensObserved ||=
                      fr === FinishReason.MAX_TOKENS;
                    escalatedAttemptCommitted = true;
                    escalatedVisibleParts = [];
                    recoveryFinishReason = fr;
                  }
                  yield event;
                  yieldedVisibleEscalatedOutput ||= hasDisplayableStreamOutput(
                    event.value,
                  );
                }
              }
            } catch (escalationError) {
              const exposedFunctionCall = escalatedVisibleParts.some(
                (part) => part.functionCall !== undefined,
              );
              // The stream-error path persists a partial turn holding a tool
              // call even when the call was a buffered terminal chunk that was
              // never delivered; drop it too so abandonment rebuilds the turn
              // from the delivered parts only, with no orphan tool request.
              const committedUndeliveredFunctionCall =
                !exposedFunctionCall &&
                escalatedCommittedModelContent !== undefined &&
                self.history.includes(escalatedCommittedModelContent) &&
                (escalatedCommittedModelContent.parts ?? []).some(
                  (part) => part.functionCall !== undefined,
                );
              if (committedUndeliveredFunctionCall) {
                // Keep the attempt's usage, which arrived with the withheld
                // terminal chunk, for the rebuilt record.
                escalatedVisibleTokens =
                  self.pendingPartialAssistantRecord?.tokens ??
                  escalatedVisibleTokens;
              }
              if (exposedFunctionCall || committedUndeliveredFunctionCall) {
                self.popPendingPartialAssistantTurn();
              }
              abandonEscalatedAttempt?.();
              // A user cancel ends the turn with only what the escalated
              // attempt made visible: the discarded truncated turn is not
              // restored. Other escalation failures still restore it.
              const redisplayEvents =
                !escalatedAttemptCommitted &&
                !params.config?.abortSignal?.aborted
                  ? restoreTruncatedTurnOnAbort()
                  : [];
              if (exposedFunctionCall) {
                yield {
                  type: StreamEventType.RETRY,
                  isContinuation: true,
                };
              }
              for (const event of redisplayEvents) yield event;
              throw escalationError;
            }
            escalatedAttemptCommitted = true;
            escalatedVisibleParts = [];
            const escalatedCommittedTurnWasRevoked =
              escalatedCommittedModelContent !== undefined &&
              (self.historyMutationVersion !==
                escalatedCommittedHistoryMutationVersion ||
                self.history.at(-1) !== escalatedCommittedModelContent);
            if (
              (escalatedMaxTokensObserved &&
                escalatedCommittedModelContent === undefined) ||
              escalatedCommittedTurnWasRevoked
            ) {
              recoveryFinishReason = FinishReason.STOP;
              self.settleDeferredMaxTokensRecords();
              yield makeRecoveryRetryEvent();
              yield makeRecoveryStopEvent();
            }
          } else {
            debugLogger.info(
              `Output truncated at ${effectiveInitialMaxOutputTokens} tokens; ` +
                `skipping no-op escalation to ${escalatedLimit} tokens and running recovery.`,
            );
          }

          // Recovery: if the escalated response (or, when escalation is a
          // no-op, the initial response) is still truncated, keep the partial
          // response in history and inject a recovery message so the model can
          // continue from where it left off.
          let recoveryCount = 0;
          const recoverySessionHistoryMutationVersion =
            self.historyMutationVersion;
          self.recoveryDisplayContent = self.history.at(-1);
          while (
            recoveryFinishReason === FinishReason.MAX_TOKENS &&
            recoveryCount < MAX_OUTPUT_RECOVERY_ATTEMPTS
          ) {
            if (
              self.historyMutationVersion !==
              recoverySessionHistoryMutationVersion
            ) {
              recoveryFinishReason = FinishReason.STOP;
              yield makeRecoveryRetryEvent();
              yield makeRecoveryStopEvent();
              break;
            }
            // Skip recovery when the truncated turn already contains a
            // functionCall. Injecting a plain user message between a
            // functionCall and its functionResponse produces an invalid API
            // sequence that providers commonly reject. The existing layer-3
            // tool scheduler fallback handles these cases correctly.
            const lastEntry = self.history[self.history.length - 1];
            const hasFunctionCall =
              lastEntry?.role === 'model' &&
              lastEntry.parts?.some((p) => p.functionCall) === true;
            if (hasFunctionCall) {
              debugLogger.info(
                'Skipping recovery: truncated turn contains functionCall; ' +
                  'deferring to tool scheduler fallback.',
              );
              break;
            }

            recoveryCount++;
            debugLogger.info(
              `Output still truncated after max_tokens handling. ` +
                `Recovery attempt ${recoveryCount}/${MAX_OUTPUT_RECOVERY_ATTEMPTS}.`,
            );
            // The partial model response is already in history
            // (pushed by processStreamResponse). Push a recovery user
            // message so the model sees its partial output and continues.
            const recoveryUserContent = createUserContent([
              { text: buildOutputRecoveryMessage(lastEntry) },
            ]);
            const recoveryBaseModelContent = lastEntry;
            const recoveryDeliveryBaseText = getPlainTextFromParts(
              recoveryBaseModelContent.parts,
            );
            let recoveryDeliveryResolved =
              recoveryDeliveryBaseText.length === 0;
            let recoveryDeliveryText = '';
            let possibleRecoveryOverlapLengths =
              getPotentialRecoveryOverlapLengths(recoveryDeliveryBaseText);
            let recoveryDeliveryChunks: GenerateContentResponse[] = [];
            const discardRecoveryDeliveryChunks = () => {
              recoveryDeliveryChunks = [];
              recoveryDeliveryResolved = true;
            };
            const takeRecoveryDeliveryChunks = (
              chunk?: GenerateContentResponse,
              force = false,
            ): GenerateContentResponse[] => {
              if (chunk) {
                if (recoveryDeliveryResolved) return [chunk];
                const chunkParts = chunk.candidates?.[0]?.content?.parts;
                const chunkText = getPlainTextFromParts(chunkParts);
                if (
                  chunkText.length === 0 &&
                  (chunkParts?.length ?? 0) > 0 &&
                  recoveryDeliveryChunks.length === 0 &&
                  firstCandidateFinishReason(chunk) === undefined
                ) {
                  // Non-text output cannot participate in text-overlap
                  // detection, so it is safe to preserve provider order now.
                  return [chunk];
                }
                recoveryDeliveryChunks.push(chunk);
                const previousLength = recoveryDeliveryText.length;
                recoveryDeliveryText += chunkText;
                if (chunkText.length > 0) {
                  possibleRecoveryOverlapLengths =
                    possibleRecoveryOverlapLengths.filter((length) => {
                      if (length <= recoveryDeliveryText.length) return false;
                      const candidateStart =
                        recoveryDeliveryBaseText.length - length;
                      return (
                        recoveryDeliveryBaseText.slice(
                          candidateStart + previousLength,
                          candidateStart + recoveryDeliveryText.length,
                        ) === chunkText
                      );
                    });
                }
              }
              const trimmedDeliveryText = recoveryDeliveryText.replace(
                /^\s+/,
                '',
              );
              const couldStartStructuralReplay =
                trimmedDeliveryText.length === 0 ||
                /^[#|`>\-*+\d]/.test(trimmedDeliveryText);
              const couldExtendOverlap =
                possibleRecoveryOverlapLengths.length > 0 ||
                (couldStartStructuralReplay &&
                  recoveryDeliveryText.length <=
                    RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS);
              if (recoveryDeliveryResolved || (!force && couldExtendOverlap)) {
                return [];
              }
              recoveryDeliveryResolved = true;
              const chunks = stripRecoveryOverlapFromChunks(
                recoveryBaseModelContent.parts,
                recoveryDeliveryChunks,
                (part) => {
                  if (part.partMetadata) {
                    activeRecoveryReplayedPartMetadata = {
                      ...activeRecoveryReplayedPartMetadata,
                      ...part.partMetadata,
                    };
                  }
                },
              );
              recoveryDeliveryChunks = [];
              return chunks;
            };
            const trackRecoveryDeliveryChunk = (
              chunk: GenerateContentResponse,
            ) => {
              if (firstCandidateFinishReason(chunk) === undefined) {
                activeRecoveryVisibleParts.push(
                  ...(chunk.candidates?.[0]?.content?.parts ?? []).map(
                    (part) => ({ ...part }),
                  ),
                );
              }
              activeRecoveryVisibleTokens = chunk.usageMetadata
                ? coerceUsageMetadata({
                    ...activeRecoveryVisibleTokens,
                    ...chunk.usageMetadata,
                  })
                : activeRecoveryVisibleTokens;
            };
            const recoveryHistoryMutationVersion =
              recoverySessionHistoryMutationVersion;
            self.activeRecoveryUserContent = recoveryUserContent;
            self.activeRecoveryModelContent = undefined;
            activeRecoveryHistoryMutationVersion =
              recoveryHistoryMutationVersion;
            // Signal UI/turn to clear pending (incomplete) tool calls.
            // isContinuation tells the UI to keep the text buffer so the
            // model's continuation appends to the previous partial output.
            yield { type: StreamEventType.RETRY, isContinuation: true };
            recoveryFinishReason = undefined;
            if (
              self.historyMutationVersion !== recoveryHistoryMutationVersion ||
              self.history.at(-1) !== recoveryBaseModelContent
            ) {
              self.activeRecoveryUserContent = undefined;
              activeRecoveryHistoryMutationVersion = undefined;
              recoveryFinishReason = FinishReason.STOP;
              yield makeRecoveryRetryEvent();
              yield makeRecoveryStopEvent();
              break;
            }

            // Re-clamp maxOutputTokens for THIS iteration: the prompt has
            // grown by the previous partial response, so the value clamped
            // before the first send would overflow the window if reused
            // (prompt + stale max_tokens > window). Two independent
            // estimates, take the max:
            // - Count-based: lastPromptTokenCount/lastOutputTokenCount are
            //   refreshed from each response's usage metadata — authoritative
            //   when fresh, but a session-level value: a response that OMITS
            //   usage mid-recovery leaves it frozen while history keeps
            //   growing (inconsistent usage reporting from self-hosted
            //   backends is an anticipated failure class here).
            // - Fresh walk of the actual outgoing contents, padded like the
            //   first send: structurally reflects in-turn growth no matter
            //   what usage was reported, while the pad covers the
            //   system/tool overhead a history walk cannot see.
            // The max is conservative in the safe direction only: near the
            // margin the two roughly agree (walk + pad ≈ authoritative
            // count), and whichever went stale or blind is overruled.
            const recoveryImageTokenEstimate = resolveSlimmingConfig(
              self.config.getChatCompression(),
            ).imageTokenEstimate;
            const countBasedRecoveryEstimate =
              self.lastPromptTokenCount > 0
                ? estimatePromptTokens(
                    [],
                    recoveryUserContent,
                    self.lastPromptTokenCount,
                    self.lastOutputTokenCount,
                    recoveryImageTokenEstimate,
                    /* conservative= */ true,
                  )
                : 0;
            self.history.push(recoveryUserContent);
            const recoveryContents = self.getRequestHistoryForRoute(
              currentUserContent,
              requestModalities,
              false,
            );
            self.history.pop();
            const walkRecoveryEstimate =
              estimateContentTokens(
                recoveryContents,
                recoveryImageTokenEstimate,
              ) + ESTIMATE_CLAMP_OVERHEAD_PAD;
            const recoveryPromptEstimate = Math.max(
              countBasedRecoveryEstimate,
              walkRecoveryEstimate,
            );
            // recoveryParams is always `params` or `escalatedParams`, both of
            // which have maxOutputTokens set; the `?? outputCeiling` is a
            // defensive fallback that never fires in practice.
            const recoveryCeiling =
              recoveryParams.config?.maxOutputTokens ?? outputCeiling;
            const iterationClampedMaxOutputTokens = clampOutputTokensToWindow(
              recoveryCeiling,
              contextWindowForClamp,
              recoveryPromptEstimate,
            );
            // Refresh the per-response limit the Turn reads (#16417): a
            // recovery iteration can end at MAX_TOKENS, and the rejection
            // must name the limit *this* iteration used, not the one from
            // before the recovery loop started.
            self.lastRequestMaxOutputTokens = iterationClampedMaxOutputTokens;
            const iterationParams: SendMessageParameters = {
              ...recoveryParams,
              config: {
                ...recoveryParams.config,
                maxOutputTokens: iterationClampedMaxOutputTokens,
              },
            };

            try {
              for await (const event of streamWithInvalidStreamRetries(
                () => {
                  self.activeRecoveryUserContent = recoveryUserContent;
                  self.activeRecoveryModelContent = undefined;
                  activeRecoveryDeferredRecordCount =
                    self.deferredMaxTokensRecords.length;
                  activeRecoveryHistoryMutationVersion =
                    recoveryHistoryMutationVersion;
                  activeRecoveryVisibleParts = [];
                  activeRecoveryVisibleTokens = undefined;
                  activeRecoveryReplayedPartMetadata = undefined;
                  self.history.push(recoveryUserContent);
                  recoveryAttemptInFlight = true;
                  return {
                    requestContents: self.getRequestHistoryForRoute(
                      currentUserContent,
                      requestModalities,
                      false,
                    ),
                    params: iterationParams,
                    rollback: rollbackActiveRecoveryAttempt!,
                    isCurrent: activeRecoveryAttemptIsCurrent,
                    onMutationAbort: () => {
                      discardRecoveryDeliveryChunks();
                      self.settleDeferredMaxTokensRecords();
                      return makeRecoveryRedisplayEvents();
                    },
                    // Always defer: even the final STOP continuation must be
                    // coalesced into the single merged record, not written
                    // separately.
                    recordDeferral: 'always',
                    // Once output is visible, preserve it as the terminal
                    // partial answer instead of retrying an attempt whose UI
                    // output can no longer be retracted safely.
                    preserveVisibleOutputOnFailure: true,
                    onModelTurnCommitted: (content) => {
                      self.activeRecoveryModelContent = content;
                      const recoveryRecordStart =
                        activeRecoveryDeferredRecordCount ??
                        self.deferredMaxTokensRecords.length;
                      for (
                        let index = recoveryRecordStart;
                        index < self.deferredMaxTokensRecords.length;
                        index++
                      ) {
                        self.deferredMaxTokensRecords[
                          index
                        ]!.record.usageMetadataIsEstimated = true;
                      }
                      self.lastPromptTokenCountIsEstimated = true;
                    },
                  };
                },
                { type: StreamEventType.RETRY, isContinuation: true },
              )) {
                if (event.type === StreamEventType.RETRY) {
                  yield event;
                  continue;
                }
                const fr = firstCandidateFinishReason(event.value);
                if (fr) {
                  recoveryFinishReason = fr;
                }
                const deliveryChunks = takeRecoveryDeliveryChunks(
                  event.value,
                  fr !== undefined,
                );
                for (const [index, chunk] of deliveryChunks.entries()) {
                  trackRecoveryDeliveryChunk(chunk);
                  if (
                    fr &&
                    index === deliveryChunks.length - 1 &&
                    recoveryAttemptInFlight
                  ) {
                    completeActiveRecoveryAttempt();
                  }
                  yield { type: StreamEventType.CHUNK, value: chunk };
                }
                if (
                  fr &&
                  deliveryChunks.length === 0 &&
                  recoveryAttemptInFlight
                ) {
                  completeActiveRecoveryAttempt();
                }
              }
              for (const chunk of takeRecoveryDeliveryChunks(undefined, true)) {
                trackRecoveryDeliveryChunk(chunk);
                yield { type: StreamEventType.CHUNK, value: chunk };
              }
              if (recoveryAttemptInFlight) {
                completeActiveRecoveryAttempt();
              }
            } catch (recoveryError) {
              let exposedFunctionCall = false;
              if (!activeRecoveryAttemptIsCurrent()) {
                exposedFunctionCall = activeRecoveryVisibleParts.some(
                  (part) => part.functionCall !== undefined,
                );
                discardRecoveryDeliveryChunks();
                rollbackActiveRecoveryAttempt();
              } else {
                for (const chunk of takeRecoveryDeliveryChunks(
                  undefined,
                  true,
                )) {
                  trackRecoveryDeliveryChunk(chunk);
                  yield { type: StreamEventType.CHUNK, value: chunk };
                }
                if (
                  !activeRecoveryAttemptIsCurrent() &&
                  activeRecoveryAttemptOwnsTail()
                ) {
                  activeRecoveryHistoryMutationVersion =
                    self.historyMutationVersion;
                }
                exposedFunctionCall = activeRecoveryVisibleParts.some(
                  (part) => part.functionCall !== undefined,
                );
                if (!activeRecoveryAttemptIsCurrent()) {
                  rollbackActiveRecoveryAttempt();
                } else if (
                  activeRecoveryVisibleParts.length > 0 ||
                  activeRecoveryReplayedPartMetadata
                ) {
                  abandonActiveRecoveryAttempt?.();
                } else {
                  rollbackActiveRecoveryAttempt();
                }
              }
              if (recoveryError instanceof LlmRequestPreparationError)
                throw recoveryError;
              if (params.config?.abortSignal?.aborted) throw recoveryError;
              debugLogger.warn(
                `Recovery attempt ${recoveryCount} failed: ${recoveryError}`,
              );
              if (exposedFunctionCall) {
                // Turn clears pending tool calls on RETRY. This is a
                // continuation signal so already-visible text remains while
                // the incomplete tool request is revoked before STOP.
                yield {
                  type: StreamEventType.RETRY,
                  isContinuation: true,
                };
              }
              if (isAbortError(recoveryError)) {
                throw recoveryError;
              }
              // Emit a synthetic finish-reason chunk so the UI gets a
              // terminal signal (Finished event) instead of a partial
              // response with no end marker. Uses STOP because partial
              // chunks from prior successful iterations are already in
              // the transcript and represent the user-visible response.
              yield makeRecoveryStopEvent();
              break;
            }
          }

          self.flushDeferredMaxTokensRecords();
        }

        if (lastError) {
          if (lastError instanceof InvalidStreamError) {
            const totalAttempts = totalInvalidStreamRetryCount() + 1;
            logContentRetryFailure(
              self.config,
              new ContentRetryFailureEvent(
                totalAttempts,
                lastError.type,
                model,
              ),
            );
          }

          // === Model fallback chain ===
          // When the primary model's retries exhaust on a capacity/availability
          // error, try configured fallback models in sequence. Each fallback
          // model gets its own fresh retry budget.
          //
          // Constraints:
          // - Do NOT trigger fallback when persistent mode is active
          //   (QWEN_CODE_UNATTENDED_RETRY) — persistent mode retries the primary
          //   model indefinitely by design.
          // - Maximum 3 fallback transitions (capped by config normalization).
          // - Fallback is only for capacity/availability errors (429/503/529),
          //   not for auth/billing/client errors.
          const fallbackModels =
            exactRoute || options?.disableModelFallbacks
              ? []
              : self.config.getModelFallbacks();

          if (
            fallbackModels.length > 0 &&
            !isUnattendedMode() &&
            !streamYieldedAnyChunk
          ) {
            let currentErrorClassification = classifyRetryError(
              getToolArgumentStallRetryError(lastError) ?? lastError,
              { authType: cgConfig?.authType, extraRetryErrorCodes },
            );

            if (isFallbackEligible(currentErrorClassification)) {
              let fallbackSucceeded = false;
              let fallbackIndex = 0;
              let currentModel = model;
              let currentResolvedModel = cgConfig?.model ?? model;
              let fallbackStreamYieldedAnyChunk = false;

              // The health ledger (`availability`) is bound at the request entry
              // above; here only fallback selection consults it. The primary is
              // still attempted each request (it may have recovered).
              for (const fallbackModelId of fallbackModels) {
                // Skip fallback models that match the current/primary model
                if (
                  fallbackModelId === model ||
                  fallbackModelId === currentModel
                ) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `same as current model.`,
                  );
                  continue;
                }

                // Resolve the fallback model's content generator
                let fallbackGenerator: ContentGenerator;
                let fallbackConfig: ContentGeneratorConfig | undefined;
                let fallbackRetryAuthType: string | undefined;
                let fallbackRetryErrorCodes: readonly number[] | undefined;
                let resolvedFallbackModel: string;
                let fallbackModalities: InputModalities | undefined;
                try {
                  const resolved = await self.config
                    .getBaseLlmClient()
                    .resolveForModel(fallbackModelId, { failClosed: true });
                  fallbackGenerator = resolved.contentGenerator;
                  fallbackConfig = resolved.contentGeneratorConfig;
                  fallbackRetryAuthType = resolved.retryAuthType;
                  fallbackRetryErrorCodes = resolved.retryErrorCodes;
                  resolvedFallbackModel = resolved.model;
                  fallbackModalities =
                    resolved.contentGeneratorConfig?.modalities;
                } catch (resolveError) {
                  if (isAbortError(resolveError)) throw resolveError;
                  const resolveErrorMessage =
                    resolveError instanceof Error
                      ? resolveError.message
                      : String(resolveError);
                  debugLogger.warn(
                    `[FALLBACK] Failed to resolve fallback model ` +
                      `"${fallbackModelId}": ` +
                      `${resolveErrorMessage}. ` +
                      `Trying next fallback.`,
                  );
                  continue;
                }

                if (resolvedFallbackModel === currentResolvedModel) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `resolved model "${resolvedFallbackModel}" matches ` +
                      `the current model.`,
                  );
                  continue;
                }

                // Key the ledger by the resolved provider route, not the bare
                // model id: two fallbacks can resolve to the same model id on
                // different routes (e.g. openai:shared vs anthropic:shared),
                // and exhausting one route must not skip the other. Aliases of
                // one route still share health (P2 resolved-route).
                const fallbackRouteKey =
                  self.config.getModelRouteIdentity?.(
                    resolvedFallbackModel,
                    fallbackConfig,
                  ) ?? resolvedFallbackModel;

                // Skip a fallback the health ledger already exhausted this turn.
                if (
                  availability &&
                  !availability.snapshot(fallbackRouteKey).available
                ) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `marked unavailable for this turn.`,
                  );
                  continue;
                }
                fallbackIndex++;

                debugLogger.warn(
                  `[FALLBACK] Model "${currentModel}" exhausted retries ` +
                    `(reason: ${currentErrorClassification.reason}, ` +
                    `status: ${currentErrorClassification.statusCode ?? 'unknown'}). ` +
                    `Switching to fallback model "${fallbackModelId}" ` +
                    `(${fallbackIndex}/${fallbackModels.length}).`,
                );

                // Emit fallback event so the UI can notify the user
                yield {
                  type: StreamEventType.MODEL_FALLBACK,
                  info: {
                    fromModel: currentModel,
                    toModel: resolvedFallbackModel,
                    statusCode: currentErrorClassification.statusCode,
                    fallbackIndex,
                  },
                };

                // Remove the partial assistant turn from history before the
                // fallback model starts producing its own response.
                self.popPendingPartialAssistantTurn();

                // Run the fallback model through the existing API-call wiring.
                let currentFallbackYieldedAnyChunk = false;
                try {
                  const fallbackRequestContents =
                    self.getRequestHistoryForRoute(
                      currentUserContent,
                      fallbackModalities ?? {},
                    );
                  // Stamp the fallback-served counts under the REQUEST route
                  // key: a fallback serves on behalf of the same session
                  // request (the session model never changes), and the
                  // session-token-limit gate in Client reads the count keyed
                  // by the request route. Attributing the count to the
                  // fallback's own route would make every later gate read
                  // invalidate it, silently disabling the limit for any
                  // session ever served through fallback (#9454).
                  for await (const event of self.makeFallbackStream(
                    resolvedFallbackModel,
                    fallbackRequestContents,
                    self.prepareRequestParams(
                      resolvedFallbackModel,
                      params,
                      fallbackConfig,
                      Object.hasOwn(
                        callerParams.config ?? {},
                        'systemInstruction',
                      ),
                    ),
                    prompt_id,
                    fallbackGenerator,
                    fallbackRetryAuthType,
                    fallbackRetryErrorCodes,
                    requestRouteKey,
                    turnGoalContext,
                    options?.onPreparedRequest,
                    promptTokensForClamp,
                    fallbackConfig,
                    options?.onModelRequestDispatched,
                  )) {
                    const emittedUserVisibleOutput =
                      event.type !== StreamEventType.CHUNK ||
                      hasCandidateOutput(event.value);
                    if (emittedUserVisibleOutput) {
                      currentFallbackYieldedAnyChunk = true;
                      fallbackStreamYieldedAnyChunk = true;
                    }
                    yield event;
                  }

                  // Fallback succeeded
                  lastError = null;
                  fallbackSucceeded = true;
                  availability?.markHealthy(fallbackRouteKey);
                  debugLogger.info(
                    `[FALLBACK] Successfully completed request with ` +
                      `fallback model "${resolvedFallbackModel}".`,
                  );
                  return;
                } catch (fallbackError) {
                  if (fallbackError instanceof LlmRequestPreparationError)
                    throw fallbackError;
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(fallbackError)
                  ) {
                    throw fallbackError;
                  }
                  lastError = fallbackError;

                  // Classify the fallback error to decide whether to continue
                  // to the next fallback or give up
                  const fallbackClassification = classifyRetryError(
                    getToolArgumentStallRetryError(fallbackError) ??
                      fallbackError,
                    {
                      authType: fallbackRetryAuthType,
                      extraRetryErrorCodes: fallbackRetryErrorCodes,
                    },
                  );

                  const canTryNextFallback = isFallbackEligible(
                    fallbackClassification,
                  );
                  // Record the unhealthy fallback even when it emitted output
                  // before failing: the chain stops below to avoid duplicating
                  // output, but the model must still be skipped for the rest of
                  // the turn. Gated on fallback-eligibility so a post-output
                  // auth/client error is not recorded as turn-unavailable.
                  if (availability && canTryNextFallback) {
                    availability.markRetryOncePerTurn(fallbackRouteKey);
                    availability.consumeStickyAttempt(fallbackRouteKey);
                  }

                  if (currentFallbackYieldedAnyChunk) {
                    self.popPendingPartialAssistantTurn();
                    debugLogger.warn(
                      `[FALLBACK] Fallback model "${resolvedFallbackModel}" ` +
                        `failed after emitting output. Popped the partial ` +
                        `assistant turn and stopped the fallback chain to ` +
                        `avoid duplicating user-visible output.`,
                    );
                    break;
                  }

                  debugLogger.warn(
                    `[FALLBACK] Fallback model "${resolvedFallbackModel}" also ` +
                      `failed (reason: ${fallbackClassification.reason}, ` +
                      `status: ${fallbackClassification.statusCode ?? 'unknown'}). ` +
                      `${canTryNextFallback ? 'Checking remaining fallbacks.' : 'Stopping fallback chain.'}`,
                  );

                  currentModel = resolvedFallbackModel;
                  currentResolvedModel = resolvedFallbackModel;
                  currentErrorClassification = fallbackClassification;

                  // Only continue to next fallback if this error is also
                  // fallback-eligible. Auth/client errors should fail immediately.
                  if (!canTryNextFallback) {
                    debugLogger.warn(
                      `[FALLBACK] Error from "${resolvedFallbackModel}" is not ` +
                        `fallback-eligible (${fallbackClassification.reason}). ` +
                        `Stopping fallback chain.`,
                    );
                    break;
                  }
                }
              }

              if (!fallbackSucceeded) {
                if (!fallbackStreamYieldedAnyChunk) {
                  self.popPendingPartialAssistantTurn();
                }
                debugLogger.warn(
                  '[FALLBACK] Fallback chain exhausted without success. ' +
                    'Throwing last error.',
                );
              }
            } else {
              debugLogger.warn(
                '[FALLBACK] Fallback chain skipped: primary error is not ' +
                  'fallback-eligible ' +
                  `(reason: ${currentErrorClassification.reason}, ` +
                  `diagnosis: ${currentErrorClassification.diagnosis}, ` +
                  `status: ${currentErrorClassification.statusCode ?? 'unknown'}, ` +
                  `error: ${lastError instanceof Error ? lastError.message : String(lastError)}).`,
              );
            }
          } else if (
            fallbackModels.length > 0 &&
            !isUnattendedMode() &&
            streamYieldedAnyChunk
          ) {
            debugLogger.warn(
              '[FALLBACK] Fallback chain skipped because the primary model ' +
                'already emitted user-visible output.',
            );
          }

          if (lastError) {
            throw lastError;
          }
        }
      } finally {
        // Between attempts there is no response processor to save visible text.
        if (
          params.config?.abortSignal?.aborted &&
          pendingTransportPrefix.length > 0
        ) {
          const parts = pendingTransportPrefix;
          self.history.push({ role: 'model', parts });
          self.pendingPartialAssistantTurnIndex = self.history.length - 1;
          self.pendingPartialAssistantRecord = {
            model,
            message: parts,
            contextWindowSize:
              self.config.getContentGeneratorConfig()?.contextWindowSize,
            ...(turnGoalContext ? { goalContext: { ...turnGoalContext } } : {}),
          };
        }
        if (previousGenerationConfig) {
          // Restoring the live config swaps the fixed input the anchor above
          // was measured against.
          self.toolBudgetUsageAnchor = undefined;
          self.toolBudgetFixedInputVersion++;
          self.generationConfig = previousGenerationConfig;
        }
        sleepInhibitorHandle.release();
        abandonActiveRecoveryAttempt?.();
        abandonEscalatedAttempt?.();
        self.activeRecoveryUserContent = undefined;
        self.activeRecoveryModelContent = undefined;
        self.recoveryDisplayContent = undefined;
        // Flush any deferred partial-tool_use record. Covers both the
        // post-retry-loop unretryable break AND the max-tokens
        // escalation throw (the escalated processStreamResponse can
        // set a new record that escapes the retry-loop catch).
        // Recording-service errors are logged at error level (sustained
        // failure = monitoring signal) and swallowed — propagating
        // would mask the real send outcome.
        if (self.pendingPartialAssistantRecord) {
          try {
            self.chatRecordingService?.recordAssistantTurn(
              self.pendingPartialAssistantRecord,
            );
          } catch (recordErr) {
            debugLogger.error(
              '[PARTIAL_FLUSH] Failed to persist deferred JSONL record: ' +
                (recordErr instanceof Error
                  ? recordErr.message
                  : String(recordErr)),
            );
          }
          self.clearPendingPartialState();
        }
        // Flush any MAX_TOKENS records still deferred when the block did not
        // reach its normal emit point. The helper always derives one record
        // from the surviving trailing model turn, so abandonment cannot
        // recreate adjacent assistant turns in the resume transcript.
        self.flushDeferredMaxTokensRecords();
        streamDoneResolver!();
      }
    })();
    let unstartedStreamCleanedUp = false;
    const cleanupUnstartedResponseStream = () => {
      if (streamStarted || unstartedStreamCleanedUp) return;
      unstartedStreamCleanedUp = true;
      if (userContentAdded) {
        let currentUserContentIndex = currentUserContent
          ? self.history.indexOf(currentUserContent)
          : -1;
        const matchesAdmissionContext = (candidateIndex: number) =>
          isDeepStrictEqual(
            self.history[candidateIndex - 1],
            currentUserContentBefore,
          ) &&
          isDeepStrictEqual(
            self.history[candidateIndex + 1],
            currentUserContentAfter,
          );
        if (
          currentUserContentIndex < 0 &&
          currentUserContent &&
          currentUserContentIndexAtAdmission >= 0
        ) {
          const positional = self.history[currentUserContentIndexAtAdmission];
          if (
            positional &&
            isDeepStrictEqual(positional, currentUserContent) &&
            matchesAdmissionContext(currentUserContentIndexAtAdmission)
          ) {
            currentUserContentIndex = currentUserContentIndexAtAdmission;
          } else {
            let equivalentIndex = -1;
            for (const [index, entry] of self.history.entries()) {
              if (
                !isDeepStrictEqual(entry, currentUserContent) ||
                !matchesAdmissionContext(index)
              ) {
                continue;
              }
              if (equivalentIndex >= 0) {
                equivalentIndex = -1;
                break;
              }
              equivalentIndex = index;
            }
            currentUserContentIndex = equivalentIndex;
          }
        }
        if (currentUserContentIndex >= 0) {
          self.history.splice(currentUserContentIndex, 1);
          self.userContentPushCount--;
          userContentAdded = false;
        }
      }
      if (manualPlanExitNoticeVersion !== undefined) {
        self.config.restorePendingManualPlanExitNotice(
          manualPlanExitNoticeVersion,
        );
      }
      if (previousGenerationConfig)
        self.generationConfig = previousGenerationConfig;
      self.flushDeferredMaxTokensRecords();
      streamDoneResolver!();
    };
    const returnResponseStream = responseStream.return.bind(responseStream);
    responseStream.return = async (value) => {
      cleanupUnstartedResponseStream();
      return returnResponseStream(value);
    };
    const throwResponseStream = responseStream.throw.bind(responseStream);
    responseStream.throw = async (error) => {
      cleanupUnstartedResponseStream();
      return throwResponseStream(error);
    };
    return responseStream;
  }

  /**
   * Makes an API call with retry logic and returns the processed stream.
   *
   * When called without `overrides`, uses the session's primary content
   * generator and provider config (the common path for the main model).
   * Pass `overrides` to run against a different content generator — used
   * by the fallback chain to call alternative models without duplicating
   * the retry wiring.
   */
  private async makeApiCallAndProcessStream(
    model: string,
    requestContents: Content[],
    params: SendMessageParameters,
    prompt_id: string,
    overrides?: {
      contentGenerator: ContentGenerator;
      contentGeneratorConfig?: ContentGeneratorConfig;
      retryAuthType?: string;
      retryErrorCodes?: readonly number[];
      allowPersistentRetry?: boolean;
    },
    routeKey = this.currentRouteKey(),
    goalContext?: GoalTurnPermit,
    transportContinuationPrefix?: Part[],
    recordDeferral?: 'on-max-tokens' | 'always',
    acceptQuietToolResultCompletion = false,
    onModelTurnCommitted?: (content: Content) => void,
    allowEmptyMaxTokensRecovery = false,
    onTerminalMutationAbort?: () => void,
    onPreparedRequest?: LlmPreparedRequestCallback,
    promptTokensForClamp = 0,
    continuationInFlight = false,
    onModelRequestDispatched?: () => void,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const generator =
      overrides?.contentGenerator ?? this.config.getContentGenerator();
    const streamAbortController = new AbortController();
    const requestAbortSignal = params.config?.abortSignal;
    const streamAbortSignal = requestAbortSignal
      ? AbortSignal.any([requestAbortSignal, streamAbortController.signal])
      : streamAbortController.signal;
    // A continuation attempt's replay gate is already shut by the
    // accumulated prefix, so the pipeline must release a parked tool-call
    // finish rather than withhold it for a replay that cannot happen.
    // Bound to the `request.config` snapshot below: `request` is built once and
    // every retry re-sends it, so re-reading this per dispatch would let a
    // setter that fires during backoff relabel stale usage as current.
    const request: PromptCacheSharingParameters = {
      model,
      contents: requestContents,
      config: {
        ...this.generationConfig,
        ...params.config,
        abortSignal: streamAbortSignal,
      },
      ...(transportContinuationPrefix !== undefined && {
        continuationInFlight: true,
      }),
    };
    this.trackRequestSystemInstruction(request.config?.systemInstruction);
    const fixedInputVersion = this.toolBudgetFixedInputVersion;
    const actualConfig =
      overrides?.contentGeneratorConfig ??
      this.config.getContentGeneratorConfig();
    if (onPreparedRequest) {
      const {
        abortSignal: _signal,
        httpOptions: _http,
        ...config
      } = request.config ?? {};
      try {
        const prepared: LlmPreparedRequest = {
          request: { model, contents: requestContents, config },
          history: this.history,
          contextPrefixLength: getStartupContextLength(this.history, {
            includeCompressed: true,
          }),
          completedToolCallIds: [...this.completedToolCallIds],
          routeSelector: `${actualConfig?.authType ?? ''}:${model}`,
          providerPin: llmPreparedProviderPin(actualConfig),
          promptTokensForClamp,
          allowPersistentRetry: overrides?.allowPersistentRetry ?? !overrides,
        };
        const overBudget =
          onPreparedRequest.maxSnapshotBytes !== undefined &&
          (onPreparedRequest.maxSnapshotBytes <= 0 ||
            Buffer.byteLength(JSON.stringify(prepared)) >
              onPreparedRequest.maxSnapshotBytes);
        await onPreparedRequest(
          overBudget ? prepared : structuredClone(prepared),
          continuationInFlight ||
            transportContinuationPrefix !== undefined ||
            hasImagePayloadReferences(this.history),
        );
      } catch (cause) {
        throw new LlmRequestPreparationError(cause);
      }
    }
    params.config?.abortSignal?.throwIfAborted();
    const apiCall = () => {
      // A dispatched request supersedes the report that sized it; only its own
      // successful response may anchor the next send.
      this.toolBudgetUsageAnchor = undefined;
      params.config?.abortSignal?.throwIfAborted();
      const groups = new Map<ToolOutputProvenance, Part[]>();
      for (const content of requestContents)
        for (const part of content.parts ?? []) {
          const provenance = getToolOutputProvenance(part);
          if (!provenance || this.injectedToolResults.has(provenance)) continue;
          const parts = groups.get(provenance) ?? [];
          parts.push(part);
          groups.set(provenance, parts);
        }
      for (const [provenance, parts] of groups) {
        // Observation only: mark first so a measurement or logging throw
        // neither fails the model request nor re-emits on the retry.
        this.injectedToolResults.add(provenance);
        try {
          const injected = measureToolOutput(parts, this.config);
          logToolResultSize(
            this.config,
            new ToolResultSizeEvent(
              provenance.toolName,
              provenance.toolType,
              'injection',
              provenance.rawSize?.chars,
              injected.chars,
              provenance.rawSize?.estimatedTokens,
              injected.estimatedTokens,
              provenance.truncated,
              Number.isFinite(provenance.budget)
                ? provenance.budget
                : undefined,
              provenance.budgetSource,
              provenance.callId,
              provenance.promptId || prompt_id,
            ),
          );
        } catch {
          /* Telemetry is observational. */
        }
      }
      const {
        abortSignal: _signal,
        httpOptions: _http,
        ...dispatchedConfig
      } = request.config ?? {};
      const dispatchedModel = getSystemPromptModel(actualConfig ?? {}, model);
      this.dispatchedRequest = {
        model: dispatchedModel,
        generationConfig: structuredClone(dispatchedConfig),
        ...(actualConfig && {
          runtimeView: {
            contentGenerator: generator,
            contentGeneratorConfig: { ...actualConfig, model: dispatchedModel },
          },
        }),
      };
      onModelRequestDispatched?.();
      return generator.generateContentStream(request, prompt_id);
    };
    const cgConfig = this.config.getContentGeneratorConfig();
    const authType = overrides?.retryAuthType ?? cgConfig?.authType;
    const extraRetryErrorCodes =
      overrides?.retryErrorCodes ?? cgConfig?.retryErrorCodes;
    // Fallback models never enter persistent retry mode — persistent mode
    // is the caller's explicit opt-in for the primary model only.
    const persistentMode =
      (overrides?.allowPersistentRetry ?? !overrides) && isUnattendedMode();
    const pendingStream = retryWithBackoff(apiCall, {
      shouldRetryOnError: (error: unknown) => {
        if (error instanceof ResponsesHttpError) {
          return error.shouldRetry(extraRetryErrorCodes);
        }

        if (error instanceof Error) {
          if (isSchemaDepthError(error.message)) return false;
          if (isInvalidArgumentError(error.message)) return false;
        }

        const status = getErrorStatus(error);
        if (status === 400) {
          // A provider-body-less 400 wrapping a low-level network failure
          // ("network error for request ...") classifies as transport and is
          // transient; genuine client 400s stay kind 'http' and fail fast.
          return (
            classifyRetryError(error, { authType, extraRetryErrorCodes })
              .kind === 'transport'
          );
        }
        if (status === 429) return true;
        if (status && status >= 500 && status < 600) return true;

        // Everything an HTTP status cannot decide — provider rate-limit codes
        // (e.g. DashScope), transport failures (ECONNRESET, ETIMEDOUT, …), and
        // upstream error bodies the provider traced with its own request id.
        // Shared with defaultShouldRetry, which a custom predicate like this
        // one bypasses, so the two paths cannot drift apart.
        return isRetryableUpstreamError(error, extraRetryErrorCodes);
      },
      authType,
      extraRetryErrorCodes,
      persistentMode,
      signal: params.config?.abortSignal,
      ...(persistentMode
        ? {
            heartbeatFn: (info: HeartbeatInfo) => {
              process.stderr.write(
                `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
              );
            },
          }
        : {}),
      onRetry: (info) => {
        logApiRetry(
          this.config,
          new ApiRetryEvent({
            model,
            promptId: prompt_id,
            attemptNumber: info.attempt,
            error: info.error,
            statusCode: info.errorStatus,
            retryDelayMs: info.delayMs,
            subagentName: subagentNameContext.getStore(),
          }),
        );
      },
    });

    const streamResponse = await abortableProviderStream(
      pendingStream,
      params.config?.abortSignal,
    );
    return this.processStreamResponse(
      model,
      rejectDegradedPlaceholderResponse(streamResponse),
      routeKey,
      fixedInputVersion,
      goalContext,
      transportContinuationPrefix,
      recordDeferral,
      acceptQuietToolResultCompletion,
      onModelTurnCommitted,
      () => streamAbortController.abort(),
      allowEmptyMaxTokensRecovery,
      onTerminalMutationAbort,
      params.config?.abortSignal,
      { authType, extraRetryErrorCodes },
    );
  }

  private async *makeFallbackStream(
    model: string,
    requestContents: Content[],
    params: SendMessageParameters,
    prompt_id: string,
    contentGenerator: ContentGenerator,
    retryAuthType?: string,
    retryErrorCodes?: readonly number[],
    routeKey?: string,
    goalContext?: GoalTurnPermit,
    onPreparedRequest?: LlmPreparedRequestCallback,
    promptTokensForClamp = 0,
    contentGeneratorConfig?: ContentGeneratorConfig,
    onModelRequestDispatched?: () => void,
  ): AsyncGenerator<StreamEvent> {
    const stream = await this.makeApiCallAndProcessStream(
      model,
      requestContents,
      params,
      prompt_id,
      {
        contentGenerator,
        contentGeneratorConfig,
        retryAuthType,
        retryErrorCodes,
      },
      routeKey,
      goalContext,
      undefined,
      undefined,
      false,
      undefined,
      false,
      undefined,
      onPreparedRequest,
      promptTokensForClamp,
      false,
      onModelRequestDispatched,
    );

    for await (const chunk of stream) {
      yield { type: StreamEventType.CHUNK, value: chunk };
    }
  }

  /**
   * Base history for a `curated` projection.
   *
   * Marked catalog snapshots are request-only data. While legacy memory is
   * enabled they stay visible, because the next request sends them; while it is
   * suppressed they are dropped, so a curated read matches what the next
   * request will actually send. Raw reads (`curated = false`) keep their
   * serialization, writeback and index contract and must not use this base.
   *
   * Every curated projection goes through here so a reader cannot silently
   * keep a suppressed catalog; that omission is the defect this helper exists
   * to prevent.
   */
  private curatedBaseHistory(): Content[] {
    return this.config.getAutoMemoryContext?.()
      ? this.history
      : withoutAutoMemorySnapshots(this.history);
  }

  /**
   * Returns the chat history.
   *
   * @remarks
   * The history is a list of contents alternating between user and model.
   *
   * There are two types of history:
   * - The `curated history` contains only the valid turns between user and
   * model, which will be included in the subsequent requests sent to the model.
   * - The `comprehensive history` contains all turns, including invalid or
   * empty model outputs, providing a complete record of the history.
   *
   * The history is updated after receiving the response from the model,
   * for streaming response, it means receiving the last chunk of the response.
   *
   * The `comprehensive history` is returned by default. To get the `curated
   * history`, set the `curated` parameter to `true`.
   *
   * @param curated - whether to return the curated history or the comprehensive
   * history.
   * @return History contents alternating between user and model for the entire
   * chat session.
   */
  getHistory(curated: boolean = false): Content[] {
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    // Deep copy the history to avoid mutating the history outside of the
    // chat session.
    return cloneApiHistory(history);
  }

  /**
   * Returns a deep-copied tail of the chat history. This avoids cloning the
   * entire session when callers only need recent context.
   */
  getHistoryTail(count: number, curated: boolean = false): Content[] {
    if (count <= 0) return [];
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return cloneApiHistory(history.slice(-count));
  }

  /**
   * Copies history containers, Part objects, and nested functionResponse parts
   * without cloning large leaf payloads. Consumers must not mutate leaf
   * payload objects.
   */
  getHistoryShallow(curated: boolean = false): Content[] {
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return history.map((content) => {
      const copied = copyContentContainer(content);
      // Startup restoration and microcompaction reinstall these defensive copies.
      content.parts?.forEach((part, index) => {
        if (this.unaccountedContextSnapshots.has(part)) {
          this.unaccountedContextSnapshots.add(copied.parts![index]);
        }
      });
      return copied;
    });
  }

  getHistoryForForkWindow(): Content[] {
    const startup = getStartupContextLength(this.history);
    const prefix = getStartupContextLength(this.history, {
      includeCompressed: true,
    });
    return [
      ...this.history.slice(startup, prefix),
      ...extractCuratedHistory(this.history.slice(prefix)),
    ].map(copyContentContainer);
  }

  /**
   * Shallow tail variant for hot paths that only need recent history.
   */
  getHistoryTailShallow(count: number, curated: boolean = false): Content[] {
    if (count <= 0) return [];
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return history.slice(-count).map(copyContentContainer);
  }

  /**
   * Returns a defensive copy of the last raw history entry without cloning the
   * full conversation. This avoids O(history) cloning, though cloning the last
   * entry is still proportional to that entry's own size.
   */
  getLastHistoryEntry(): Content | undefined {
    return this.getHistoryTail(1)[0];
  }

  /**
   * Returns the last raw history entry for read-only checks. Callers must not
   * mutate the returned object.
   */
  peekLastHistoryEntry(): Content | undefined {
    return this.history.at(-1);
  }

  /**
   * Iterates raw history newest-first and returns the first entry satisfying
   * `predicate`, without the O(history) clone `getHistoryShallow` pays. For
   * read-only checks on hot per-send paths — callers must not mutate the
   * returned objects.
   */
  findLastHistoryEntry(
    predicate: (entry: Content) => boolean,
  ): Content | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      if (predicate(entry)) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Returns concatenated text from the last model entry without cloning the
   * full history. Used by stop hooks, where only the latest assistant text is
   * needed.
   */
  getLastModelMessageText(): string | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const message = this.history[i];
      if (message?.role !== 'model') continue;
      const text =
        message.parts
          ?.filter(
            (part): part is { text: string } =>
              typeof part.text === 'string' && !part.thought,
          )
          .map((part) => part.text)
          .join('') ?? '';
      return text || undefined;
    }
    return undefined;
  }

  /**
   * Returns the number of entries in the raw chat history. O(1) and
   * does not clone — use this when you only need the count and would
   * otherwise pay the {@link getHistory} `structuredClone` cost.
   */
  getHistoryLength(): number {
    return this.history.length;
  }

  /**
   * Monotonic count of user-content pushes that survived into history (see the
   * field doc). Snapshot it before a send and compare after to tell whether the
   * send actually pushed the user content — robust to auto-compression, which
   * changes history length without touching this counter.
   */
  getUserContentPushCount(): number {
    return this.userContentPushCount;
  }

  /**
   * Set of `functionResponse.id` strings in user turns. Walk-only,
   * no clone — `useLlmStream.handleCompletedTools` calls this per
   * tool-completion batch, so {@link getHistory}'s `structuredClone`
   * would stall the UI on long sessions.
   */
  getHistoryFunctionResponseIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id) ids.add(id);
      }
    }
    return ids;
  }

  /**
   * Ids with a synthesized orphan-repair placeholder among their
   * answering `functionResponse` parts. Walk-only, no clone — same
   * rationale as {@link getHistoryFunctionResponseIds}; the scheduler's
   * tool-completion handler calls both per batch.
   */
  getSynthesizedRepairCallIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id && isSynthesizedRepairPart(part)) ids.add(id);
      }
    }
    return ids;
  }

  /**
   * Replace the synthesized orphan-repair placeholder answering `callId`
   * with the tool's real response parts, in place: the placeholder's
   * slot is the adjacency-correct position the repair pass chose, so the
   * splice keeps the wire's tool_use → tool_result pairing intact.
   * Returns false — leaving history untouched — when `callId` is not
   * answered by a placeholder (either unanswered, or already answered by
   * a genuine response the caller must keep treating as a duplicate).
   */
  replaceSynthesizedToolResponse(callId: string, realParts: Part[]): boolean {
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      const parts = entry.parts;
      if (!parts) continue;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || part.functionResponse?.id !== callId) continue;
        if (!isSynthesizedRepairPart(part)) return false;
        parts.splice(i, 1, ...realParts);
        return true;
      }
    }
    return false;
  }

  /**
   * Map of handled tool-call id → (name, args) fingerprint for duplicate
   * provider-id replay detection: model-turn `functionCall`s whose id has a
   * matching user-turn `functionResponse`. Loop-skipped results pair with
   * calls on the wire without making them count as handled.
   * Filtering by result ids includes their provider-id aliases.
   */
  getHistoryToolCallFingerprints(
    onlyCallIds?: ReadonlySet<string>,
  ): Map<string, string> {
    const responses = new Map<string, Part>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id && !responses.has(id)) responses.set(id, part);
      }
    }
    // Older transcripts only marked the last result of the stopped batch.
    // Scope the legacy error text to that batch so tool failures cannot
    // opt out of replay detection by returning the same text.
    const legacyLoopEnds = new Set(
      this.completedToolCallIds.filter((id) =>
        isLegacyLoopSkippedResponse(responses.get(id)),
      ),
    );
    const handled = new Map<string, string>();
    const aliasSources = new Map<string, string>();
    for (const entry of this.history) {
      if (entry.role === 'user') continue;
      const parts = entry.parts ?? [];
      const legacyStoppedBatch =
        legacyLoopEnds.size > 0 &&
        parts.some(
          ({ functionCall }) =>
            functionCall?.id && legacyLoopEnds.has(functionCall.id),
        );
      for (const { functionCall, partMetadata } of parts) {
        if (!functionCall?.id || handled.has(functionCall.id)) continue;
        const response = responses.get(functionCall.id);
        if (!response) continue;
        if (
          response.partMetadata?.[TOOL_LOOP_SKIPPED_METADATA] === true ||
          (legacyStoppedBatch && isLegacyLoopSkippedResponse(response))
        ) {
          continue;
        }
        handled.set(functionCall.id, getFunctionCallFingerprint(functionCall));
        const providerId = partMetadata?.[PROVIDER_TOOL_CALL_ID_METADATA];
        if (
          typeof providerId === 'string' &&
          !aliasSources.has(providerId) &&
          !isSynthesizedRepairPart(response)
        ) {
          aliasSources.set(providerId, functionCall.id);
        }
      }
    }
    const selected = onlyCallIds
      ? new Map([...handled].filter(([id]) => onlyCallIds.has(id)))
      : handled;
    // Compaction can keep a renamed call and its result after dropping the
    // original id. Use the earliest retained result unless that id has its
    // own result, including when selecting only a retried continuation.
    for (const [providerId, callId] of aliasSources) {
      if (
        !handled.has(providerId) &&
        (!onlyCallIds || onlyCallIds.has(callId))
      ) {
        selected.set(providerId, handled.get(callId)!);
      }
    }
    return selected;
  }

  /**
   * The character budget left for this send's tool results before the request
   * would cross auto-compaction (#2566), or undefined to keep the static
   * budgets. Only this chat's last successful report, for this route and the
   * unchanged history prefix, can anchor it; an explicit threshold always wins.
   *
   * Anchored to `auto`, not `hard`: on a 1M window the band between the two is
   * ~127k tokens, so a `hard` anchor only ever shrank results after compaction
   * had already been triggered. At or above `auto` there is no headroom to
   * share, and compaction owns that case, so nothing is shrunk here.
   */
  private pressureToolOutputBudget(
    userContent: Content,
    routeKey: string,
    contextWindow: number | undefined,
  ): number | undefined {
    const anchor = this.toolBudgetUsageAnchor;
    const baseChars = this.config.getTruncateToolOutputThreshold?.();
    if (
      !anchor ||
      anchor.routeKey !== routeKey ||
      !userContent.parts?.some((part) => part.functionResponse) ||
      baseChars === undefined ||
      this.config.isTruncateToolOutputThresholdExplicit?.() ||
      typeof contextWindow !== 'number' ||
      !Number.isFinite(contextWindow) ||
      contextWindow <= 0 ||
      anchor.history.length > this.history.length ||
      !anchor.history.every((content, index) => content === this.history[index])
    )
      return undefined;
    // Only the text this budget can actually shorten is held out of the
    // estimate; everything else is input the budget leaves alone and has to be
    // charged to the headroom. A result carrying media keeps its text (which
    // the budget does shorten), but its media payload is charged here, since
    // the budget never touches it.
    const shrinkableParts = userContent.parts.filter(isBudgetShrinkablePart);
    if (shrinkableParts.length === 0) return undefined;
    const minimumContent = minimumFunctionResponseContent(userContent.parts);
    const newUnshrinkableContent: Content[] = [
      ...this.history.slice(anchor.history.length),
      {
        ...userContent,
        parts: minimumContent.parts,
      },
    ];
    const { auto } = computeThresholds(
      contextWindow,
      this.config.getAutoCompactThreshold(),
    );
    const projectedTokens = estimatePromptTokens(
      [],
      newUnshrinkableContent,
      anchor.tokens,
      0,
      resolveSlimmingConfig(this.config.getChatCompression())
        .imageTokenEstimate,
      true,
    );
    const remainingTokens =
      (auto - projectedTokens) / CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR;
    if (remainingTokens <= 0) return undefined;
    const chars =
      Math.floor(remainingTokens * TOKEN_TO_CHAR_RATIO) +
      minimumContent.budgetedChars;
    return chars < baseChars * shrinkableParts.length ? chars : undefined;
  }

  /**
   * Clears the chat history.
   */
  clearHistory(): void {
    this.historyMutationVersion++;
    this.toolBudgetUsageAnchor = undefined;
    this.toolBudgetFixedInputVersion++;
    this.historyReplacementRevision++;
    this.history = [];
    this.completedToolCallIds = [];
    if (!this.isForkedChat) {
      this.config.getToolRegistry()?.clearReviewedDeclarations?.();
    }
    // Any pending partial-push state points into the now-empty history;
    // resetting prevents `popPendingPartialAssistantTurn` from splicing whatever
    // shows up at that index in a future send (defense-in-depth — the
    // helper also bounds-checks, but a stale marker that happens to
    // line up with a real model turn could otherwise pop the wrong
    // entry). The deferred record is dropped because its target no longer
    // survives in the now-empty live history.
    this.clearPendingPartialState();
    this.activeRecoveryUserContent = undefined;
    this.activeRecoveryModelContent = undefined;
    this.recoveryDisplayContent = undefined;
    this.settleDeferredMaxTokensRecords();
  }

  /**
   * Adds a new entry to the chat history.
   */
  addHistory(content: Content): void {
    this.historyMutationVersion++;
    this.history.push(content);
    this.syncReviewedSchemasForContent(content);
    // addHistory may run while output recovery is suspended, but the
    // unrelated partial-push marker should already be clear. If it is not,
    // surface the violating stack. See the design note above
    // `ORPHAN_TOOL_USE_REPAIR_REASON` for that marker's lifecycle.
    if (
      this.pendingPartialAssistantTurnIndex !== null ||
      this.pendingPartialAssistantRecord !== null
    ) {
      debugLogger.error(
        '[INVARIANT_VIOLATION] addHistory called while a partial-push ' +
          'marker is active — settling it.',
      );
    }
    this.clearPendingPartialState();
    this.settleDeferredMaxTokensRecords();
  }

  private syncReviewedSchemasForContent(content: Content): void {
    if (
      !this.isForkedChat &&
      content.parts?.some(
        (part) => part.functionResponse?.name === ToolNames.TOOL_SEARCH,
      )
    ) {
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
  }

  /**
   * Replaces the `plan` argument of an `exit_plan_mode` `functionCall` in
   * history with a short reference, keeping every other part and argument
   * intact.
   *
   * The full plan text a model submits to `exit_plan_mode` stays in history
   * as its own tool-call arguments; on long conversations models
   * occasionally regurgitate chunks of that blob in later responses
   * (#6237). Once the plan is approved it is persisted to disk by
   * `Config.savePlan`, so the in-context copy can be swapped for a pointer
   * without losing information. Rejected plans are left untouched — the
   * model needs the text to revise them.
   *
   * When `expectedPlan` is provided the rewrite additionally requires the
   * in-history plan to equal it byte-for-byte. Callers pass the on-disk
   * plan-file content here so the pointer can never claim a save that
   * failed (`savePlanBestEffort` swallows filesystem errors) or reference
   * a file that holds a different plan.
   *
   * The entry is replaced immutably at the same index; the partial-push
   * markers compare by index and role, so this cannot desync them.
   *
   * @returns true when a matching functionCall was found and rewritten.
   */
  redactApprovedPlanFromHistory(
    callId: string,
    replacement: string,
    expectedPlan?: string,
  ): boolean {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      if (entry?.role !== 'model' || !entry.parts) continue;
      const partIdx = entry.parts.findIndex(
        (part) =>
          part.functionCall?.id === callId &&
          canonicalPlanToolName(part.functionCall.name) ===
            ToolNames.EXIT_PLAN_MODE,
      );
      if (partIdx === -1) continue;
      const part = entry.parts[partIdx]!;
      const functionCall = part.functionCall!;
      const plan = (functionCall.args ?? {})['plan'];
      if (typeof plan !== 'string') {
        return false;
      }
      if (expectedPlan !== undefined && plan !== expectedPlan) {
        return false;
      }
      const newParts = [...entry.parts];
      newParts[partIdx] = {
        ...part,
        functionCall: {
          ...functionCall,
          args: { ...functionCall.args, plan: replacement },
        },
      };
      const replacementEntry = { ...entry, parts: newParts };
      this.history[i] = replacementEntry;
      if (entry === this.deferredMaxTokensRecordTarget) {
        this.deferredMaxTokensRecordTarget = replacementEntry;
      }
      for (const deferred of this.deferredMaxTokensRecords) {
        if (deferred.modelContent === entry) {
          deferred.modelContent = replacementEntry;
        }
      }
      if (entry === this.activeRecoveryModelContent) {
        this.activeRecoveryModelContent = replacementEntry;
      }
      if (entry === this.recoveryDisplayContent) {
        this.recoveryDisplayContent = replacementEntry;
      }
      this.historyMutationVersion++;
      this.settleDeferredMaxTokensRecords();
      return true;
    }
    return false;
  }

  /**
   * Read-side counterpart of {@link redactApprovedPlanFromHistory}: the
   * chat-recording JSONL captured the assistant turn (with the full plan
   * argument) before the tool ran, so a `--resume` / `--continue` reload
   * re-feeds the plan text the in-session redaction already removed
   * (#6237). Every wholesale history load re-applies the redaction to
   * approved `exit_plan_mode` calls.
   *
   * Only calls whose in-history plan matches the current on-disk plan file
   * are rewritten — same never-lie rule as the write side. With several
   * approved plans in one session the file holds only the last one, so
   * earlier calls rehydrate unredacted; safe, just not minimal.
   */
  private redactApprovedPlansFromLoadedHistory(): void {
    const hasPlanCall = this.history.some((entry) =>
      entry?.parts?.some(
        (part) =>
          canonicalPlanToolName(part.functionCall?.name) ===
          ToolNames.EXIT_PLAN_MODE,
      ),
    );
    if (!hasPlanCall) return;
    let planPath: string;
    let savedPlan: string;
    try {
      planPath = this.config.getPlanFilePath();
      savedPlan = fs.readFileSync(planPath, 'utf-8');
    } catch (err) {
      // No plan file (never saved, or save failed): leave history alone —
      // never swap plan text for a pointer to a file that is not there.
      // Logged (unlike a bare swallow) so a --resume that silently skips
      // the redaction is traceable under DEBUG.
      debugLogger.debug(
        `Skipping load-side plan redaction, plan file unavailable: ${err}`,
      );
      return;
    }
    const redacted = redactApprovedPlansInHistory(
      this.history,
      savedPlan,
      planPath,
    );
    if (redacted) {
      const previousHistory = this.history;
      const deferredTarget = this.deferredMaxTokensRecordTarget;
      const deferredTargetIndex = deferredTarget
        ? previousHistory.indexOf(deferredTarget)
        : -1;
      const recoveryUserIndex = this.activeRecoveryUserContent
        ? previousHistory.indexOf(this.activeRecoveryUserContent)
        : -1;
      const recoveryModelIndex = this.activeRecoveryModelContent
        ? previousHistory.indexOf(this.activeRecoveryModelContent)
        : -1;
      const recoveryDisplayIndex = this.recoveryDisplayContent
        ? previousHistory.indexOf(this.recoveryDisplayContent)
        : -1;
      this.history = redacted;
      if (deferredTargetIndex >= 0) {
        const replacement = redacted[deferredTargetIndex];
        if (replacement?.role === 'model') {
          this.deferredMaxTokensRecordTarget = replacement;
          for (const deferred of this.deferredMaxTokensRecords) {
            if (deferred.modelContent === deferredTarget) {
              deferred.modelContent = replacement;
            }
          }
        }
      }
      if (recoveryUserIndex >= 0) {
        const replacement = redacted[recoveryUserIndex];
        if (replacement?.role === 'user') {
          this.activeRecoveryUserContent = replacement;
        }
      }
      if (recoveryModelIndex >= 0) {
        const replacement = redacted[recoveryModelIndex];
        if (replacement?.role === 'model') {
          this.activeRecoveryModelContent = replacement;
        }
      }
      if (recoveryDisplayIndex >= 0) {
        const replacement = redacted[recoveryDisplayIndex];
        this.recoveryDisplayContent =
          replacement?.role === 'model' ? replacement : undefined;
      }
    } else {
      // hasPlanCall was true, so a null here means every exit_plan_mode
      // call was skipped (unapproved, id-less, or plan text differing
      // from the saved file) — trace it for "plan still in history"
      // triage, mirroring the write side.
      debugLogger.debug(
        `Load-side plan redaction left history unchanged: no approved ` +
          `exit_plan_mode call matches the plan file at ${planPath}.`,
      );
    }
  }

  setHistory(
    history: Content[],
    completedToolCallIds?: readonly string[],
  ): void {
    if (!this.chatRecordingService || this.isForkedChat) {
      history = withoutCompactionTranscriptHint(history);
    }
    this.toolBudgetUsageAnchor = undefined;
    this.toolBudgetFixedInputVersion++;
    this.historyReplacementRevision++;
    markCompressedHistory(history);
    this.historyMutationVersion++;
    const previousHistory = this.history;
    const deferredTarget = this.deferredMaxTokensRecordTarget;
    const activeRecoveryUser = this.activeRecoveryUserContent;
    const activeRecoveryModel = this.activeRecoveryModelContent;
    const recoveryDisplay = this.recoveryDisplayContent;
    const deferredTargetIndex = deferredTarget
      ? previousHistory.indexOf(deferredTarget)
      : -1;
    const activeRecoveryUserIndex = activeRecoveryUser
      ? previousHistory.indexOf(activeRecoveryUser)
      : -1;
    const activeRecoveryModelIndex = activeRecoveryModel
      ? previousHistory.indexOf(activeRecoveryModel)
      : -1;
    const recoveryDisplayIndex = recoveryDisplay
      ? previousHistory.indexOf(recoveryDisplay)
      : -1;
    this.history = history;
    this.permissionContextEnabled ||= !!findLatestPermissionContext(history);
    this.markToolResultsInjected(this.history);
    const findReplacement = (
      target: Content | undefined,
      label: string,
      previousIndex: number,
    ): Content | undefined => {
      if (!target) return undefined;
      const identical = history.find((entry) => entry === target);
      if (identical) return identical;
      if (previousIndex < 0) return undefined;
      const matchesPreviousContext = (candidateIndex: number) => {
        const previousBefore = previousHistory[previousIndex - 1];
        const previousAfter = previousHistory[previousIndex + 1];
        return (
          (!previousBefore ||
            isDeepStrictEqual(history[candidateIndex - 1], previousBefore)) &&
          (!previousAfter ||
            isDeepStrictEqual(history[candidateIndex + 1], previousAfter))
        );
      };
      const positional = history[previousIndex];
      if (
        positional &&
        isDeepStrictEqual(positional, target) &&
        matchesPreviousContext(previousIndex)
      ) {
        return positional;
      }
      let equivalent: Content | undefined;
      for (const [index, entry] of history.entries()) {
        if (!isDeepStrictEqual(entry, target)) continue;
        if (!matchesPreviousContext(index)) continue;
        if (equivalent) {
          debugLogger.warn(
            `[MAX_TOKENS_DEFER] Cannot rebind ${label}: replacement ` +
              'history contains multiple context-equivalent entries.',
          );
          return undefined;
        }
        equivalent = entry;
      }
      return equivalent;
    };
    const replacementTarget = findReplacement(
      deferredTarget,
      'deferred model turn',
      deferredTargetIndex,
    );
    if (deferredTarget && replacementTarget?.role === 'model') {
      this.deferredMaxTokensRecordTarget = replacementTarget;
      for (const deferred of this.deferredMaxTokensRecords) {
        if (deferred.modelContent === deferredTarget) {
          deferred.modelContent = replacementTarget;
        }
      }
    }
    const replacementRecoveryUser = findReplacement(
      activeRecoveryUser,
      'active recovery user turn',
      activeRecoveryUserIndex,
    );
    this.activeRecoveryUserContent =
      replacementRecoveryUser?.role === 'user'
        ? replacementRecoveryUser
        : undefined;
    const replacementRecoveryModel = findReplacement(
      activeRecoveryModel,
      'active recovery model turn',
      activeRecoveryModelIndex,
    );
    this.activeRecoveryModelContent =
      replacementRecoveryModel?.role === 'model'
        ? replacementRecoveryModel
        : undefined;
    const replacementRecoveryDisplay = findReplacement(
      recoveryDisplay,
      'recovery display turn',
      recoveryDisplayIndex,
    );
    this.recoveryDisplayContent =
      replacementRecoveryDisplay?.role === 'model'
        ? replacementRecoveryDisplay
        : undefined;
    this.setCompletedToolCallIds(completedToolCallIds);
    // History replacement (compression, /clear, --resume reload) wipes
    // the index basis the partial-push marker was captured against. The
    // marker MUST be cleared — otherwise `popPendingPartialAssistantTurn` could find
    // a model turn at the stale index in the replacement history and
    // splice an entry that has nothing to do with the original partial
    // push, corrupting the conversation. Settle the paired deferred record
    // against an exact surviving object, its equivalent at the same position,
    // or a unique equivalent clone.
    this.clearPendingPartialState();
    this.redactApprovedPlansFromLoadedHistory();
    this.settleDeferredMaxTokensRecords();
    // Wholesale replacement can drop resident skill bodies (compression,
    // /restore, session-manager load_history, ACP restoreSessionHistory
    // all land here). Conservatively clear the tracking so an evicted
    // skill never stays stuck behind the dedup guard; a still-resident
    // body costs at most one duplicate injection on the next invoke.
    if (!this.isForkedChat) {
      clearLoadedSkillTracking(this.config.getToolRegistry(), 'setHistory');
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
  }

  truncateHistory(keepCount: number): void {
    this.historyReplacementRevision++;
    const prevLen = this.history.length;
    const nextHistory = this.history.slice(0, keepCount);
    if (nextHistory.length === prevLen) {
      return;
    }
    this.historyMutationVersion++;
    this.history = nextHistory;
    markCompressedHistory(this.history);
    this.setCompletedToolCallIds(this.completedToolCallIds);
    // Truncation can drop the entry the partial-push marker points at,
    // or leave it valid but shift the meaning of nearby indices. Reset
    // both fields rather than try to fix them up — they're per-send and
    // ephemeral, so losing them across a truncate is safe (the
    // sendMessageStream that pushed them has already finished or will
    // start fresh on the next call).
    if (this.history.length < prevLen && !this.isForkedChat) {
      // Truncation may have dropped a skill body; conservative clear
      // re-arms reload (see setHistory for the trade-off).
      clearLoadedSkillTracking(
        this.config.getToolRegistry(),
        'truncateHistory',
      );
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
    this.clearPendingPartialState();
    if (
      this.activeRecoveryUserContent &&
      !this.history.includes(this.activeRecoveryUserContent)
    ) {
      this.activeRecoveryUserContent = undefined;
    }
    if (
      this.activeRecoveryModelContent &&
      !this.history.includes(this.activeRecoveryModelContent)
    ) {
      this.activeRecoveryModelContent = undefined;
    }
    if (
      this.recoveryDisplayContent &&
      !this.history.includes(this.recoveryDisplayContent)
    ) {
      this.recoveryDisplayContent = undefined;
    }
    this.settleDeferredMaxTokensRecords();
  }

  stripThoughtsFromHistory(): void {
    this.historyReplacementRevision++;
    const deferredTarget = this.deferredMaxTokensRecordTarget;
    let nextDeferredTarget = deferredTarget;
    const activeRecoveryUser = this.activeRecoveryUserContent;
    const activeRecoveryModel = this.activeRecoveryModelContent;
    let nextActiveRecoveryUser = activeRecoveryUser;
    let nextActiveRecoveryModel = activeRecoveryModel;
    const recoveryDisplay = this.recoveryDisplayContent;
    let nextRecoveryDisplay = recoveryDisplay;
    let changed = false;
    const nextHistory = this.history
      .map((content) => {
        const stripped = stripThoughtPartsFromContent(content);
        changed ||= stripped !== content;
        if (content === activeRecoveryUser) {
          nextActiveRecoveryUser = stripped ?? undefined;
        }
        if (content === activeRecoveryModel) {
          nextActiveRecoveryModel = stripped ?? undefined;
        }
        if (content === recoveryDisplay) {
          nextRecoveryDisplay = stripped ?? undefined;
        }
        if (stripped && stripped !== content) {
          for (const deferred of this.deferredMaxTokensRecords) {
            if (deferred.modelContent === content) {
              deferred.modelContent = stripped;
            }
          }
        }
        if (content === deferredTarget) {
          nextDeferredTarget = stripped ?? undefined;
        }
        return stripped;
      })
      .filter((content): content is Content => content !== null);
    if (!changed) {
      this.clearPendingPartialState();
      return;
    }
    this.historyMutationVersion++;
    this.history = nextHistory;
    this.deferredMaxTokensRecordTarget = nextDeferredTarget;
    this.activeRecoveryUserContent = nextActiveRecoveryUser;
    this.activeRecoveryModelContent = nextActiveRecoveryModel;
    this.recoveryDisplayContent = nextRecoveryDisplay;
    this.setCompletedToolCallIds(this.completedToolCallIds);
    // Filter+map replaces `this.history` with a new array, so any pending
    // partial-push marker is now indexed against an array that no longer
    // exists. Clear it for the same reason setHistory does, then settle the
    // deferred record against the stripped target object.
    this.clearPendingPartialState();
    this.settleDeferredMaxTokensRecords();
  }

  /**
   * Pop orphaned trailing user entries from chat history.
   * In a valid conversation the last entry is always a model response;
   * any trailing user entries are leftovers from a request that failed.
   */
  stripOrphanedUserEntriesFromHistory(): Content[] {
    const strippedEntries: Content[] = [];
    const boundary = recoveryHistoryBoundary(
      this.history,
      this.completedToolCallIds,
    );
    while (
      this.history.length > boundary &&
      this.history[this.history.length - 1]!.role === 'user'
    ) {
      // Never pop a *pure* system-reminder user entry. These are structural,
      // not orphaned turns: the startup-context prelude (history[0]) and
      // mid-history MCP added-tool reminders injected by
      // drainPendingAddedMcpToolsReminder. Popping the latter would lose the
      // announcement permanently — pendingAddedMcpTools is already cleared and
      // the tool name is already in announcedDeferredToolNames, so
      // queueAddedMcpToolsReminder won't re-queue it.
      //
      // Must check EVERY part, not just parts[0]: a failed user turn in plan
      // mode (or with subagent/memory reminders) is recorded as one Content
      // whose parts are [<system-reminder>…, actual prompt]. Matching parts[0]
      // alone would treat that as structural and preserve the user's prompt
      // text, which then leaks into the next turn via appendCuratedContent.
      const lastEntry = this.history[this.history.length - 1];
      if (lastEntry && isSystemReminderContent(lastEntry)) {
        break;
      }
      // Same rule for a user entry that is only session multi-agent context
      // (an `agent_message` / `agent_mention` envelope, rebuilt on resume from
      // its own record): it is durable conversation, not an orphaned prompt.
      // Every part must match, so a failed prompt that carried a spliced
      // envelope ahead of the user's text still pops as a whole.
      // TODO(multi-agent): that whole-entry pop drops the spliced envelope
      // from live history for the rest of the process (resume restores it).
      if (lastEntry && isAgentEnvelopeContent(lastEntry)) {
        break;
      }
      // Keeping directory context here would duplicate it on Retry.
      const stripped = this.history.pop()!;
      strippedEntries.unshift(stripped);
      if (stripped === this.activeRecoveryUserContent) {
        this.activeRecoveryUserContent = undefined;
      }
      if (stripped === this.activeRecoveryModelContent) {
        this.activeRecoveryModelContent = undefined;
      }
    }
    if (strippedEntries.length > 0) {
      this.historyMutationVersion++;
    }
    // Today this is safe even without the reset — only trailing user
    // entries are popped, which can't shift the index of an earlier
    // `model` partial. But every other history-mutation method now
    // clears the partial-push state in lockstep
    // (clearHistory/addHistory/setHistory/truncateHistory/
    // stripThoughtsFromHistory), so omitting it here would be a silent
    // exception to the uniform invariant: a future caller invoking
    // this method between the deferred JSONL flush and the next
    // `sendMessageStream` would otherwise leave a stale marker that
    // happens to line up with whatever model entry is at that index
    // in the meanwhile.
    if (strippedEntries.length > 0 && !this.isForkedChat) {
      // The stripped entries may have carried a skill body; conservative
      // clear re-arms reload (see setHistory for the trade-off). A forked
      // chat shares the parent's tracker while holding only a tail slice,
      // so only the authoritative session's chat may clear.
      clearLoadedSkillTracking(
        this.config.getToolRegistry(),
        'stripOrphanedUserEntries',
      );
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
    this.clearPendingPartialState();
    if (strippedEntries.length > 0) {
      this.historyReplacementRevision++;
      this.settleDeferredMaxTokensRecords();
    }
    return strippedEntries;
  }

  /**
   * Instance wrapper around the free-function {@link repairOrphanedToolUseTurns}.
   * See the canonical note above `ORPHAN_TOOL_USE_REPAIR_REASON`.
   */
  repairOrphanedToolUseTurns(
    reason?: string,
    options?: RepairOrphanedToolUseOptions,
  ): {
    injected: Array<{ callId: string; name: string }>;
    droppedDuplicates: Array<{ callId: string; name: string }>;
  } {
    const before = this.history.map((entry) => ({
      entry,
      parts: entry.parts ? [...entry.parts] : undefined,
    }));
    const result = repairOrphanedToolUseTurns(this.history, reason, options);
    const changed =
      this.history.length !== before.length ||
      this.history.some((entry, index) => {
        const previous = before[index];
        if (entry !== previous?.entry) return true;
        if (entry.parts === undefined || previous.parts === undefined) {
          return entry.parts !== previous.parts;
        }
        return (
          entry.parts.length !== previous.parts.length ||
          entry.parts.some(
            (part, partIndex) => part !== previous.parts![partIndex],
          )
        );
      });
    if (changed) {
      this.historyMutationVersion++;
      if (
        this.recoveryDisplayContent &&
        !this.history.includes(this.recoveryDisplayContent)
      ) {
        this.recoveryDisplayContent = undefined;
      }
      this.settleDeferredMaxTokensRecords();
    }
    return result;
  }

  setTools(tools: Tool[]): void {
    if (!isDeepStrictEqual(this.generationConfig.tools, tools)) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
    }
    this.generationConfig.tools = tools;
  }

  /** Returns a shallow copy of the current generation config (for cache param snapshots). */
  getGenerationConfig(): GenerateContentConfig {
    return {
      ...this.generationConfig,
      ...(this.systemInstructionResolver && {
        systemInstruction: this.resolveSystemInstruction(
          getSystemPromptModel(
            this.config.getContentGeneratorConfig() ?? {},
            this.config.getModel(),
          ),
        ),
      }),
    };
  }

  getDispatchedGenerationConfig(): GenerateContentConfig {
    return structuredClone(
      this.dispatchedRequest?.generationConfig ?? this.getGenerationConfig(),
    );
  }

  getDispatchedRequest(): DispatchedLlmRequest | undefined {
    return this.dispatchedRequest
      ? {
          ...this.dispatchedRequest,
          generationConfig: this.getDispatchedGenerationConfig(),
        }
      : undefined;
  }

  async maybeIncludeSchemaDepthContext(error: StructuredError): Promise<void> {
    // Check for potentially problematic cyclic tools with cyclic schemas
    // and include a recommendation to remove potentially problematic tools.
    if (
      isSchemaDepthError(error.message) ||
      isInvalidArgumentError(error.message)
    ) {
      const toolRegistry = this.config.getToolRegistry();
      await toolRegistry.warmAll();
      const tools = toolRegistry.getAllTools();
      const cyclicSchemaTools: string[] = [];
      for (const tool of tools) {
        if (
          (tool.schema.parametersJsonSchema &&
            hasCycleInSchema(tool.schema.parametersJsonSchema)) ||
          (tool.schema.parameters && hasCycleInSchema(tool.schema.parameters))
        ) {
          cyclicSchemaTools.push(tool.displayName);
        }
      }
      if (cyclicSchemaTools.length > 0) {
        const extraDetails =
          `\n\nThis error was probably caused by cyclic schema references in one of the following tools, try disabling them with excludeTools:\n\n - ` +
          cyclicSchemaTools.join(`\n - `) +
          `\n`;
        error.message += extraDetails;
      }
    }
  }

  /**
   * @param transportContinuationPrefix - Text parts a previous attempt already
   *   delivered before a socket cut, which this attempt was asked to resume
   *   from (issue #7832). On success it is folded into the response parts
   *   before either durable write, so the JSONL transcript and in-memory
   *   history carry the same merged turn (issue #8094). Undefined on every
   *   non-continuation send.
   * @param retryClassificationContext - Auth type and configured extra retry
   *   codes to classify a trailing stream failure with. Must match what the
   *   send loop classifies with: the acceptance gate below decides by
   *   classification, and a throttle only the caller's configured codes
   *   recognise would otherwise be misread as a status-less upstream failure
   *   and swallowed instead of reaching the rate-limit retry.
   */
  private async *processStreamResponse(
    model: string,
    streamResponse: AsyncGenerator<GenerateContentResponse>,
    routeKey: string,
    fixedInputVersion: number,
    goalContext?: GoalTurnPermit,
    transportContinuationPrefix?: Part[],
    // When the MAX_TOKENS output-recovery flow owns this turn, defer its record
    // instead of writing immediately so the recovery block can emit one merged
    // record. `'on-max-tokens'` defers only if the turn finishes MAX_TOKENS
    // (a normal STOP still records now); `'always'` defers unconditionally,
    // used for recovery continuations whose final attempt ends STOP but must
    // still be coalesced. See `deferredMaxTokensRecords`.
    recordDeferral?: 'on-max-tokens' | 'always',
    acceptQuietToolResultCompletion = false,
    onModelTurnCommitted?: (content: Content) => void,
    abortStream?: () => void,
    allowEmptyMaxTokensRecovery = false,
    onTerminalMutationAbort?: () => void,
    abortSignal?: AbortSignal,
    retryClassificationContext?: RetryErrorClassificationContext,
  ): AsyncGenerator<GenerateContentResponse> {
    // Collect ALL parts from the model response (including thoughts for recording)
    const streamHistoryMutationVersion = this.historyMutationVersion;
    const allModelParts: Part[] = [];
    const usedToolCallIds = collectToolCallIdsFromHistory(this.history);
    const rawToolCallIdsInCurrentTurn = new Set<string>();
    const reservedToolCallIds = new Map<string, string>();
    let usageMetadata: GenerateContentResponseUsageMetadata | undefined;
    let coercedUsage: Partial<GenerateContentResponseUsageMetadata> | undefined;
    let deferredRecord:
      | Parameters<ChatRecordingService['recordAssistantTurn']>[0]
      | undefined;

    let hasToolCall = false;
    let hasFinishReason = false;
    // Last finish reason carried by a chunk this generator actually yielded,
    // captured at the yield boundary below — after the
    // `isToolResultContinuation` strip, so on tool-result continuations it
    // stays undefined and the record-deferral decision falls back to the
    // first-wins `deferredFinishReason` the synthetic trailing chunk
    // re-emits. Both are therefore the value the outer loop's recovery-entry
    // decision consumes; do not capture earlier or the two decisions can
    // disagree on suppressed or stripped finish chunks.
    let yieldedFinishReason: FinishReason | undefined;
    let firstObservedTerminalFinishReason: string | undefined;
    const terminalChunks: GenerateContentResponse[] = [];
    // The first closed finish reason seen, if any — tracked so a stream
    // that fails *after* the model closed its answer can be accepted as
    // complete below rather than retried.
    let closedFinishReason: string | undefined;
    const protocolTagDetector = new LeadingProtocolTagLeakDetector();
    let pendingProtocolParts: Part[] = [];
    const takePendingProtocolParts = (): Part[] => {
      const parts = pendingProtocolParts;
      pendingProtocolParts = [];
      const released: Part[] = [];
      for (const part of parts) {
        const previous = released.at(-1);
        if (
          previous &&
          isValidNonThoughtTextPart(previous) &&
          sameResponsesMessage(previous, part) &&
          isValidNonThoughtTextPart(part)
        ) {
          previous.text! += part.text!;
        } else {
          released.push(isValidNonThoughtTextPart(part) ? { ...part } : part);
        }
      }
      return released;
    };
    let protocolTextWasSuppressed = false;
    const currentUserTurn = this.history[this.history.length - 1];
    const isToolResultContinuation =
      currentUserTurn?.role === 'user' &&
      currentUserTurn.parts?.some((part) => part.functionResponse) === true;
    let deferredFinishReason: FinishReason | undefined;
    let deferredFinishMessage: string | undefined;
    // Captured if the upstream stream throws mid-iteration (typical on weak
    // networks: SSE drops between `content_block_stop` of a tool_use and the
    // terminal `message_stop`). We still build / record / push a partial
    // assistant turn below before re-throwing — see the dedicated branch in
    // the post-loop block for why this is needed to keep tool_use/tool_result
    // pairing intact across the failure.
    let streamError: unknown = null;
    const streamIterator = streamResponse[Symbol.asyncIterator]();
    let streamFinished = false;
    let withheldTerminalObserved = false;
    let terminalDrainTimedOut = false;
    let terminalDrainTimeout: ReturnType<typeof terminalDrainDelay> | undefined;
    let providerIterationFailed = false;

    try {
      for (;;) {
        let next: IteratorResult<GenerateContentResponse>;
        if (withheldTerminalObserved) {
          terminalDrainTimeout ??= terminalDrainDelay(
            TERMINAL_CHUNK_DRAIN_TIMEOUT_MS,
          );
          const nextPromise = streamIterator.next();
          const outcome = await Promise.race([
            nextPromise.then((result) => ({
              timedOut: false as const,
              result,
            })),
            terminalDrainTimeout.promise.then(() => ({
              timedOut: true as const,
            })),
          ]);
          if (outcome.timedOut) {
            terminalDrainTimedOut = true;
            abortStream?.();
            void nextPromise.catch(() => undefined);
            debugLogger.warn(
              `Provider stream did not close within ${TERMINAL_CHUNK_DRAIN_TIMEOUT_MS}ms after a recovery terminal chunk; continuing without later metadata.`,
            );
            break;
          }
          next = outcome.result;
        } else {
          next = await streamIterator.next();
        }
        if (next.done) {
          streamFinished = true;
          break;
        }
        const chunk = next.value;
        const incomingFinishReason = firstCandidateFinishReason(chunk);
        if (
          firstObservedTerminalFinishReason !== undefined &&
          (chunk.candidates?.length ?? 0) > 0
        ) {
          debugLogger.warn(
            'Discarding provider candidate output received after a terminal chunk.',
          );
          chunk.candidates = [];
        } else if (incomingFinishReason !== undefined) {
          firstObservedTerminalFinishReason = incomingFinishReason;
        }
        const preparations = getToolCallPreparations(chunk);
        if (preparations.length > 0) {
          setToolCallPreparations(
            chunk,
            preparations.map((preparation) => ({
              ...preparation,
              callId: reserveModelToolCallId(
                preparation.callId,
                usedToolCallIds,
                reservedToolCallIds,
              ),
            })),
          );
        }

        // Use ||= to avoid later usage-only chunks (no candidates) overwriting
        // a finishReason that was already seen in an earlier chunk.
        hasFinishReason ||=
          chunk?.candidates?.some((candidate) => candidate.finishReason) ??
          false;
        closedFinishReason ??= chunk?.candidates?.find(
          (candidate) =>
            candidate.finishReason !== undefined &&
            CLOSED_FINISH_REASONS.has(candidate.finishReason),
        )?.finishReason;
        // Mirror onto the instance: the tool-result deferral below strips
        // the reason from the yielded chunk, and a failed attempt never
        // re-emits it — without this the send loop's continuation veto is
        // blind to a close on exactly that path.
        this.lastObservedClosedFinishReason ??= closedFinishReason;

        if (isValidResponse(chunk)) {
          const candidate = chunk.candidates?.[0];
          let content = candidate?.content;
          if (candidate?.finishReason && !content?.parts) {
            protocolTagDetector.finish();
            if (protocolTagDetector.leaked) {
              pendingProtocolParts = [];
            } else {
              const parts = takePendingProtocolParts();
              if (parts.length > 0) {
                content = {
                  ...content,
                  role: content?.role ?? 'model',
                  parts,
                };
                candidate.content = content;
              }
            }
          }
          if (content?.parts) {
            const outputParts: Part[] = [];
            for (const part of content.parts) {
              if (
                isToolResultContinuation &&
                !part.thought &&
                part.text?.trim() === GEMINI_EMPTY_CONTENT_PLACEHOLDER
              ) {
                continue;
              }
              if (typeof part.text !== 'string' || part.thought) {
                if (
                  pendingProtocolParts.length > 0 ||
                  protocolTagDetector.leaked
                ) {
                  pendingProtocolParts.push(part);
                } else {
                  outputParts.push(part);
                }
                continue;
              }
              const text = protocolTagDetector.accept(part.text);
              if (text) {
                if (pendingProtocolParts.length > 0) {
                  outputParts.push(...takePendingProtocolParts(), part);
                } else {
                  outputParts.push({ ...part, text });
                }
                continue;
              }
              pendingProtocolParts.push(...outputParts.splice(0), part);
              protocolTextWasSuppressed ||= part.text.length > 0;
            }
            content.parts = outputParts;
            if (candidate?.finishReason) {
              protocolTagDetector.finish();
              if (protocolTagDetector.leaked) {
                pendingProtocolParts = [];
              } else {
                content.parts.push(...takePendingProtocolParts());
              }
            }
            content.parts = normalizeModelToolCallIds(
              content.parts,
              usedToolCallIds,
              rawToolCallIdsInCurrentTurn,
              reservedToolCallIds,
            );
            syncFunctionCallsField(chunk, content.parts);

            if (content.parts.some((part) => part.functionCall)) {
              hasToolCall = true;
            }

            // Collect all parts for recording
            allModelParts.push(...content.parts);
          }
        }

        // Collect token usage for consolidated recording
        if (chunk.usageMetadata) {
          usageMetadata = { ...usageMetadata, ...chunk.usageMetadata };
          // Context usage tracks prompt size; output isn't in history yet.
          // Coerce hostile-provider values (NaN / Infinity / negative) to 0
          // so the compaction gate arithmetic stays well-defined; see
          // `coerceUsageCount` for the failure modes this guards against.
          const hasUsablePromptTokenCount =
            typeof usageMetadata.promptTokenCount === 'number' &&
            Number.isFinite(usageMetadata.promptTokenCount) &&
            usageMetadata.promptTokenCount >= 0;
          const hasUsableTotalTokenCount =
            typeof usageMetadata.totalTokenCount === 'number' &&
            Number.isFinite(usageMetadata.totalTokenCount) &&
            usageMetadata.totalTokenCount >= 0;
          coercedUsage = coerceUsageMetadata(usageMetadata);
          const promptTokenCount = coercedUsage.promptTokenCount ?? 0;
          const totalTokenCount = coercedUsage.totalTokenCount ?? 0;
          const candidatesTokenCount = coercedUsage.candidatesTokenCount ?? 0;
          const cachedContentTokenCount =
            coercedUsage.cachedContentTokenCount ?? 0;
          const thoughtsTokenCount = coercedUsage.thoughtsTokenCount ?? 0;
          const lastPromptTokenCount = hasUsablePromptTokenCount
            ? promptTokenCount
            : totalTokenCount;
          if (lastPromptTokenCount) {
            // Always update the per-chat counter so this chat (including
            // subagents) can make its own compaction decisions.
            // Retain whatever route's counts currently occupy the slots
            // before overwriting them: a foreign-keyed slot holds another
            // route's state that its next keyed read still needs — mid-send
            // compression can leave the slots keyed to the active route
            // even though this report comes from the request route (#9506).
            if (
              this.tokenCountsRouteKey !== undefined &&
              this.tokenCountsRouteKey !== routeKey
            ) {
              this.retainCurrentTokenCounts();
            }
            this.unaccountedContextSnapshots = new WeakSet<Part>();
            this.lastPromptTokenCount = lastPromptTokenCount;
            this.lastPromptTokenCountIsEstimated = false;
            this.lastOutputTokenCount = hasUsablePromptTokenCount
              ? getUsageOutputTokenCountForPromptEstimate({
                  promptTokenCount,
                  ...(hasUsableTotalTokenCount ? { totalTokenCount } : {}),
                  candidatesTokenCount,
                  thoughtsTokenCount,
                })
              : 0;
            // Attribute these counts to the route that reported them so a
            // later model switch invalidates them (#9454).
            this.tokenCountsRouteKey = routeKey;
            // A fresh API report supersedes anything retained for this
            // route while another route owned the slots (#9506).
            this.tokenCountsByRouteKey.delete(routeKey);
            // Mirror to the global telemetry only when wired — subagents
            // pass `telemetryService=undefined` to keep their context usage
            // out of the main session's UI counters.
            this.telemetryService?.setLastPromptTokenCount(
              lastPromptTokenCount,
            );
            // Always mirror onto the chat — including zero — so a later
            // /context in this session cannot keep another session's cache
            // hit, and route retain/restore has a per-chat source (#12047).
            this.lastCachedContentTokenCount = cachedContentTokenCount;
            this.telemetryService?.setLastCachedContentTokenCount(
              cachedContentTokenCount,
            );
          }
        }

        const observedTerminalFinishReason = firstCandidateFinishReason(chunk);
        const observedOwnedTerminal =
          observedTerminalFinishReason !== undefined &&
          (recordDeferral === 'always' ||
            (recordDeferral === 'on-max-tokens' &&
              observedTerminalFinishReason === FinishReason.MAX_TOKENS));
        withheldTerminalObserved ||=
          observedOwnedTerminal ||
          (isToolResultContinuation &&
            observedTerminalFinishReason !== undefined);
        if (isToolResultContinuation) {
          // Do not let consumers commit Finished before post-stream validation
          // can reject a semantically empty continuation.
          for (const candidate of chunk.candidates ?? []) {
            if (candidate.finishReason) {
              deferredFinishReason ??= candidate.finishReason;
              deferredFinishMessage ??= candidate.finishMessage;
              delete candidate.finishReason;
              // The message is replayed with the deferred reason at the end of
              // the stream; keeping it here would ship a notice with no reason.
              delete candidate.finishMessage;
            }
          }
        }

        if (
          !chunk.candidates?.length ||
          preparations.length > 0 ||
          !protocolTextWasSuppressed ||
          !protocolTagDetector.blockingOutput
        ) {
          // Capture the finish reason from exactly the chunks the outer send
          // loop will consume (after the tool-result-continuation strip
          // above), so the
          // record-deferral decision below cannot disagree with the
          // recovery-entry decision: a finish reason on a suppressed or
          // stripped chunk never reaches the outer loop, and one this
          // capture misses never enters recovery.
          const yieldedChunkFinishReason = firstCandidateFinishReason(chunk);
          if (yieldedChunkFinishReason) {
            yieldedFinishReason = yieldedChunkFinishReason as FinishReason;
          }
          const shouldStartTerminalBuffer =
            (isToolResultContinuation && observedOwnedTerminal) ||
            (yieldedChunkFinishReason !== undefined &&
              (recordDeferral === 'always' ||
                (recordDeferral === 'on-max-tokens' &&
                  yieldedChunkFinishReason === FinishReason.MAX_TOKENS)));
          if (terminalChunks.length > 0 || shouldStartTerminalBuffer) {
            terminalChunks.push(chunk);
          } else {
            yield chunk;
          }
        }
      }
    } catch (e) {
      providerIterationFailed = true;
      // A failure after a terminal chunk goes through the trailing-failure
      // acceptance gate below like any other: it accepts only the transport
      // and status-less classes and lets every other class, including an
      // abort, reach its own retry arm or propagate.
      streamError = e;
    } finally {
      terminalDrainTimeout?.skip();
      // Cancellation can close the generator at a yield, skipping everything
      // after this finally. Keep the delivered partial in both history and JSONL.
      // Escalation and recovery streams (`recordDeferral === 'always'`) are
      // owned by the output-recovery abandonment path, which persists their
      // visible output into the coalesced turn instead.
      if (abortSignal?.aborted && recordDeferral !== 'always') {
        let parts = consolidateModelResponseParts(allModelParts);
        dropDanglingUnsignedTrailingThought(parts, hasToolCall);
        if (transportContinuationPrefix) {
          if (
            [...transportContinuationPrefix, ...parts].some(getResponsesMessage)
          ) {
            parts = mergeDeliveredParts(transportContinuationPrefix, parts);
          } else {
            // Cancellation keeps even unfinished reasoning. The success-only
            // merge may drop it to avoid burying a dangling thought before tools.
            const text = getPlainTextFromParts(transportContinuationPrefix);
            const textPart = parts.find(isPlainTextPart);
            if (textPart) {
              textPart.text = mergeDeliveredPrefix(text, textPart.text);
            } else {
              parts.push({ text });
            }
          }
        }
        if (parts.length > 0) {
          this.history.push({ role: 'model', parts });
          this.pendingPartialAssistantTurnIndex = this.history.length - 1;
          this.pendingPartialAssistantRecord = {
            model,
            message: parts.map(
              (part) => redactStructuredOutputArgsForRecording(part) ?? part,
            ),
            tokens: coercedUsage
              ? { ...usageMetadata, ...coercedUsage }
              : usageMetadata,
            contextWindowSize:
              this.config.getContentGeneratorConfig()?.contextWindowSize,
            ...(goalContext ? { goalContext: { ...goalContext } } : {}),
          };
        }
      }
      if (
        !abortSignal?.aborted &&
        !streamFinished &&
        !providerIterationFailed &&
        firstObservedTerminalFinishReason !== undefined &&
        (!withheldTerminalObserved || recordDeferral !== 'always') &&
        !terminalDrainTimedOut &&
        this.historyMutationVersion === streamHistoryMutationVersion
      ) {
        let abandonedParts = consolidateModelResponseParts(allModelParts);
        dropDanglingUnsignedTrailingThought(abandonedParts, hasToolCall);
        if (streamError === null && transportContinuationPrefix) {
          abandonedParts = mergeDeliveredParts(
            transportContinuationPrefix,
            abandonedParts,
          );
        }
        const abandonedText = abandonedParts
          .filter((part) => part.text && !part.thought)
          .map((part) => part.text)
          .join('')
          .trim();
        const hasAbandonedNonTextPart = abandonedParts.some(
          (part) => !isPlainTextPart(part) && Object.keys(part).length > 0,
        );
        if (abandonedText || hasAbandonedNonTextPart) {
          const modelContent: Content = {
            role: 'model',
            parts: abandonedParts,
          };
          const tokens = coercedUsage
            ? { ...usageMetadata, ...coercedUsage }
            : usageMetadata;
          const recordArgs: Parameters<
            ChatRecordingService['recordAssistantTurn']
          >[0] = {
            model,
            message: buildRecordMessageFromHistoryParts(abandonedParts),
            tokens,
            contextWindowSize:
              this.config.getContentGeneratorConfig()?.contextWindowSize,
            ...(goalContext ? { goalContext: { ...goalContext } } : {}),
          };
          if (tokens && goalContext && this.chatRecordingService) {
            this.chatRecordingService.recordGoalTurnUsage(goalContext, tokens);
            recordArgs.goalTokensAlreadyAccumulated = true;
          }
          this.history.push(modelContent);
          onModelTurnCommitted?.(modelContent);
          try {
            this.chatRecordingService?.recordAssistantTurn(recordArgs);
          } catch (error) {
            debugLogger.error(
              `Failed to persist an abandoned terminal turn: ${String(error)}`,
            );
          }
        }
      }
      if (!streamFinished) {
        const returnPromise = streamIterator.return?.(undefined);
        if (terminalDrainTimedOut || withheldTerminalObserved) {
          void returnPromise?.catch(() => undefined);
        } else {
          await awaitBoundedStreamReturn(returnPromise);
        }
      }
    }
    if (abortSignal?.aborted && streamError !== null) {
      throw streamError;
    }
    abortSignal?.throwIfAborted();

    const recordedUsage = coercedUsage
      ? { ...usageMetadata, ...coercedUsage }
      : usageMetadata;

    if (
      withheldTerminalObserved &&
      this.historyMutationVersion !== streamHistoryMutationVersion
    ) {
      debugLogger.warn(
        'Discarding a terminal response because history changed while the provider stream was closing.',
      );
      if (recordedUsage && goalContext && this.chatRecordingService) {
        this.chatRecordingService.recordGoalTurnUsage(
          goalContext,
          recordedUsage,
        );
      }
      onTerminalMutationAbort?.();
      yield {
        candidates: [
          {
            content: { role: 'model', parts: [] },
            finishReason: FinishReason.STOP,
          },
        ],
      } as unknown as GenerateContentResponse;
      return;
    }

    let pendingProtocolChunk: GenerateContentResponse | undefined;
    if (
      streamError === null &&
      pendingProtocolParts.length > 0 &&
      (hasToolCall ||
        pendingProtocolParts.some((part) => part.functionCall !== undefined))
    ) {
      protocolTagDetector.finish();
      if (protocolTagDetector.leaked) {
        pendingProtocolParts = [];
      } else {
        const parts = normalizeModelToolCallIds(
          takePendingProtocolParts(),
          usedToolCallIds,
          rawToolCallIdsInCurrentTurn,
          reservedToolCallIds,
        );
        const chunk = {
          candidates: [{ content: { role: 'model', parts } }],
        } as GenerateContentResponse;
        syncFunctionCallsField(chunk, parts);
        hasToolCall ||= parts.some((part) => part.functionCall);
        allModelParts.push(...parts);
        pendingProtocolChunk = chunk;
      }
    }

    const consolidatedHistoryParts =
      consolidateModelResponseParts(allModelParts);

    // A thought episode can be flushed while still incomplete if the
    // stream is cut off before its terminating signature-only chunk
    // arrives (SSE drop, MAX_TOKENS) -- see the "Known limitation" note
    // above for the mechanics, and dropDanglingUnsignedTrailingThought's
    // doc for why this must stay trailing-only and is applied again
    // (with different semantics) after recovery-coalescing below.
    dropDanglingUnsignedTrailingThought(consolidatedHistoryParts, hasToolCall);

    // Single predicate for "visible text part", shared by contentText's
    // computation here, its post-recovery recompute below, and the
    // XML-recovery removal loop -- so a part that contributes to contentText
    // is always exactly the set of parts recovery removes and replaces with
    // remainingText. A prior divergence (contentText used `part.text &&
    // !part.thought` while the removal loop used the stricter
    // isValidNonThoughtTextPart, which also excludes any part carrying a
    // thoughtSignature) let a real wire shape slip through: a part with
    // `thoughtSignature` set but no `thought: true` (see
    // loggingContentGenerator.ts's independent thought/thoughtSignature
    // spreads) was scanned for XML here but survived the removal loop
    // untouched, leaking raw tool-call XML into durable history alongside
    // the recovered functionCall. Intentionally looser than
    // isValidNonThoughtTextPart: hasAnyContent below must keep treating such
    // a part as visible text, not silently empty.
    const isVisibleTextPart = (part: Part): boolean =>
      Boolean(part.text) && !part.thought;

    const thoughtText = consolidatedHistoryParts
      .filter((part) => part.thought)
      .map((part) => part.text)
      .join('')
      .trim();

    let contentText = consolidatedHistoryParts
      .filter(isVisibleTextPart)
      .map((part) => part.text)
      .join('')
      .trim();

    // Completeness is a property of the turn, not of the attempt. On a
    // continuation the visible text already delivered lives in
    // `transportContinuationPrefix`, and the merge that folds it back in runs
    // below — and only once `streamError` is null. Measuring this gate with the
    // attempt's own `contentText` therefore refused exactly the attempt that
    // closes a continuation without adding prose (a thought part and STOP), and
    // no other arm owns that failure: replay needs an empty delivered prefix,
    // continuation is vetoed by this very close, and the rate-limit, overflow
    // and invalid-stream arms do not match a status-less frame. The prose the
    // caller watched stream then reached neither history nor the JSONL record.
    //
    // The attempt must still have contributed something of its own. One that
    // delivered nothing at all is left to the continuation arm, which resumes
    // from the prefix; accepting it here would route it to the empty-response
    // validation instead, and the fresh restart that follows re-sends the
    // original prompt and loses the prose the caller already watched stream.
    // With no prefix the conjuncts reduce to `contentText`, so every
    // non-continuation shape is decided exactly as before.
    //
    // Guarded on `streamError` because only the gate below reads this, and the
    // merge it mirrors is a dedup pass over the delivered prefix: without the
    // guard every successful continuation turn would pay it twice, once here
    // and once in the merge block. The prefix travels as parts, so it is
    // reduced to text the same way the cancellation merge above reduces it.
    const completedText =
      streamError !== null && transportContinuationPrefix
        ? mergeDeliveredPrefix(
            getPlainTextFromParts(transportContinuationPrefix),
            contentText,
          )
        : contentText;
    // `hasAnyContent` is shared with the stream-validation block below, hoisted
    // rather than duplicated so the two reads cannot drift.
    // `lacksVisibleToolResultProgress` is attempt-local: it measures what this
    // attempt delivered, not what the turn accumulated. The acceptance gate
    // reads it directly — a continuation attempt that closed with only a
    // thought part after a tool result has no visible progress of its own, so
    // the gate declines and the continuation arm owns the shape. The validation
    // block below reads the same binding for the same reason.
    const hasNonTextContent = consolidatedHistoryParts.some(
      (part) =>
        !part.thought && !isPlainTextPart(part) && Object.keys(part).length > 0,
    );
    const hasAnyContent =
      Boolean(contentText) || Boolean(thoughtText) || hasNonTextContent;
    const lacksVisibleToolResultProgress =
      isToolResultContinuation &&
      (!contentText || contentText === GEMINI_EMPTY_CONTENT_PLACEHOLDER);

    // A failure that lands after the model already closed its answer —
    // typically a gateway error frame pushed into an already-200 stream
    // while the SDK was absorbing trailing usage metadata — must not fail
    // the turn: the answer is complete, and the trailing error concerns
    // only a tail the turn no longer needs. Accept the delivered content so
    // it persists through the success path below; propagating instead
    // strands a complete answer out of history and the JSONL record, and
    // the retry arms have nothing to resume (continuing would fabricate a
    // tail past the finish). Tool-call turns keep the error-path partial
    // persistence below, which the scheduler's repair flow depends on.
    if (
      streamError !== null &&
      !hasToolCall &&
      closedFinishReason !== undefined &&
      completedText &&
      hasAnyContent &&
      !lacksVisibleToolResultProgress
    ) {
      // Two failure classes can be swallowed here: a curated socket-level cut,
      // and a status-less upstream frame the provider traced with its own
      // request id. Both are transport or gateway artefacts that say nothing
      // about the answer, which is why a closed answer can survive them. The
      // server-error class the replay gate also admits (#11634) is deliberately
      // not one of them: that status is the server's own verdict on the
      // response, and the arm owning it answers with a retry rather than by
      // accepting the turn. Anything else reached this point precisely because
      // no recovery arm owns it, so nulling it would certify an outcome the
      // turn did not have: a user cancel would be converted into a completion,
      // a throttling StreamContentError would never reach the rate-limit
      // retry, and the pipeline's own InvalidStreamError would bypass the
      // invalid-stream retry budget.
      //
      // Classified with the send loop's own context. A throttle that only the
      // configured `retryErrorCodes` recognise carries a request id and no
      // status, so without that context it reads as a status-less upstream
      // frame — the one class this gate accepts.
      const trailingErrorClassification = classifyRetryError(
        getToolArgumentStallRetryError(streamError) ?? streamError,
        retryClassificationContext,
      );
      if (
        isRetryableStreamTransportError(trailingErrorClassification) ||
        isRetryableStatuslessUpstreamError(trailingErrorClassification)
      ) {
        debugLogger.warn(
          'Accepting completed answer despite trailing stream failure.',
          {
            finishReason: closedFinishReason,
            error:
              streamError instanceof Error
                ? streamError.message
                : String(streamError),
          },
        );
        streamError = null;
      }
    }

    // Deferred until after the throw sites below so a protocol-tag leak
    // or stream-validation failure cannot dispatch a recovered call that
    // the retry path would then execute a second time.
    let recoveredChunk: GenerateContentResponse | null = null;

    // XML tool call fallback: some models (e.g. qwen3.8-max-preview in very
    // long contexts) occasionally emit tool calls as raw XML in the content
    // field instead of using the structured tool_calls array. Detect and
    // recover these so the agent loop is not broken. See #8003.
    if (
      streamError === null &&
      !hasToolCall &&
      hasFinishReason &&
      contentText &&
      containsXmlToolCalls(contentText)
    ) {
      const recovery = tryRecoverXmlToolCalls(contentText);
      if (recovery.recovered) {
        hasToolCall = true;
        // recovery.remainingText is derived from the join of ALL
        // non-thought text parts (contentText excludes thought parts), so
        // only those are consumed here. Remove them, reinsert remainingText
        // at the first text position so non-text parts (inlineData/fileData)
        // keep their original relative order, and append functionCallParts
        // at the end. Must use isVisibleTextPart (the same predicate as
        // contentText above) rather than a bare `.text !== undefined` check
        // or the stricter isValidNonThoughtTextPart -- see isVisibleTextPart's
        // doc for why both alternatives are wrong here: a bare text check
        // would delete a reasoning episode's text and thoughtSignature
        // whenever XML recovery fires on the same turn (flushThoughtEpisode
        // always sets `episodePart.text`, even '' for a signature-only
        // episode), while isValidNonThoughtTextPart would leave a
        // thoughtSignature-bearing non-thought part's raw XML behind.
        // Capture trailing-ness BEFORE the removal loop below: that loop
        // splices out every visible (non-thought) text part, which would
        // otherwise manufacture a trailing dangling episode out of one that
        // was never trailing in the actual stream. A COMPLETE, untruncated
        // turn from a non-signing provider that emitted XML tool-calls (e.g.
        // `[thought(unsigned), text-with-XML]`, finish reason present, no
        // truncation) has no wedge risk -- non-signing providers never
        // validate signatures -- so dropping its reasoning here has no
        // protective benefit and is a pure, avoidable loss from history, the
        // JSONL record, and `--resume` replay.
        const lastPartBeforeRemoval =
          consolidatedHistoryParts[consolidatedHistoryParts.length - 1];
        const hadTrailingDanglingThought = Boolean(
          lastPartBeforeRemoval?.thought &&
            lastPartBeforeRemoval.text &&
            !lastPartBeforeRemoval.thoughtSignature,
        );
        const textIndices: number[] = [];
        for (let i = 0; i < consolidatedHistoryParts.length; i++) {
          if (isVisibleTextPart(consolidatedHistoryParts[i]!))
            textIndices.push(i);
        }
        for (let j = textIndices.length - 1; j >= 0; j--) {
          consolidatedHistoryParts.splice(textIndices[j]!, 1);
        }
        const insertAt = Math.min(
          textIndices[0] ?? 0,
          consolidatedHistoryParts.length,
        );
        // Third call site for the dangling-episode drop, and the only one
        // that can catch this path. The per-stream call above already ran
        // with `hasToolCall === false` (XML recovery's own gate requires
        // it), so it early-returned; appending functionCallParts below is
        // what turns this into an active tool-use turn.
        //
        // Placement is load-bearing on BOTH sides. It must run after the
        // consumed text parts are spliced out and BEFORE `remainingText` is
        // re-inserted or the calls are appended -- this is the only window
        // in which a dangling episode is guaranteed to be the last element.
        // Re-inserting first would put the recovered text behind an episode
        // that preceded the consumed XML, so the trailing-only check would
        // see a text part last and no-op, persisting
        // `[thought(unsigned), text, functionCall]` and wedging the turn.
        //
        // Gated on `hadTrailingDanglingThought` (captured above, before the
        // removal loop) rather than unconditionally: the removal loop always
        // leaves a thought part last once every non-thought text part is
        // gone, but that "trailing" position may be an artifact of the
        // removal, not a genuine stream truncation. Only a thought episode
        // that was ALREADY last -- i.e. a real dangling truncation -- is
        // eligible for the drop.
        if (hadTrailingDanglingThought) {
          dropDanglingUnsignedTrailingThought(consolidatedHistoryParts, true);
        }
        if (recovery.remainingText) {
          consolidatedHistoryParts.splice(
            Math.min(insertAt, consolidatedHistoryParts.length),
            0,
            { text: recovery.remainingText },
          );
        }
        consolidatedHistoryParts.push(...recovery.functionCallParts);
        // Recompute contentText so the post-recovery validation below
        // (and the recovery debug log) reflects the rewritten parts; the
        // JSONL recording reads consolidatedHistoryParts directly.
        contentText = consolidatedHistoryParts
          .filter(isVisibleTextPart)
          .map((part) => part.text)
          .join('')
          .trim();
        // Build a synthetic chunk so the agent loop (turn.ts) actually
        // executes the recovered tool calls; yielded after the throw sites.
        const syntheticChunk = {
          candidates: [
            {
              content: { role: 'model', parts: recovery.functionCallParts },
            },
          ],
        } as GenerateContentResponse;
        syncFunctionCallsField(syntheticChunk, recovery.functionCallParts);
        recoveredChunk = syntheticChunk;
        debugLogger.warn(
          `XML tool call fallback: recovered ${recovery.functionCallParts.length} tool call(s) [${recovery.functionCallParts.map((p) => p.functionCall?.name).join(', ')}] from plain text content (contentLength=${contentText.length})`,
        );
      } else {
        debugLogger.warn(
          `XML tool call fallback: detected XML tool calls but recovery was rejected (prose ratio too high or no parameterized blocks), contentLength=${contentText.length}`,
        );
      }
    }

    if (streamError === null && protocolTagDetector.leaked && !hasToolCall) {
      throw new InvalidStreamError(
        'Model response started with leaked protocol tags.',
        'PROTOCOL_TAG_LEAK',
      );
    }

    // Stream validation logic: A stream is considered successful if:
    // 1. There's a tool call (tool calls can end without explicit finish reasons), OR
    // 2. There's a finish reason AND we have non-empty response text or thought text
    //
    // Thought-only responses remain valid for ordinary user turns. After a
    // tool result, they do not advance the agent without text or another
    // tool call, so they retry (#7039) — and once that retry budget is
    // exhausted the quiet completion is accepted rather than failing the
    // run (#9026): some model families legitimately end turns silently
    // after a tool result. Both bindings this reads are computed above the
    // trailing-failure acceptance gate, which shares them (see the comment
    // there for why sharing them is the point).
    const emptyMaxTokensOwnedByRecovery =
      allowEmptyMaxTokensRecovery &&
      !isToolResultContinuation &&
      recordDeferral === 'on-max-tokens' &&
      yieldedFinishReason === FinishReason.MAX_TOKENS;
    let acceptedQuietToolResultCompletion = false;
    if (
      streamError === null &&
      !hasToolCall &&
      !emptyMaxTokensOwnedByRecovery &&
      (!hasFinishReason || !hasAnyContent || lacksVisibleToolResultProgress)
    ) {
      if (!hasFinishReason) {
        throw new InvalidStreamError(
          'Model stream ended without a finish reason.',
          'NO_FINISH_REASON',
        );
      }
      if (lacksVisibleToolResultProgress) {
        const truncatedAtMaxTokens =
          deferredFinishReason === FinishReason.MAX_TOKENS;
        // Only STOP is a complete, non-truncated, non-blocked quiet turn end.
        // Unknown converter fall-through values such as
        // FINISH_REASON_UNSPECIFIED must fail closed instead of being accepted
        // as an empty model turn.
        const unsupportedQuietFinishReason =
          deferredFinishReason !== FinishReason.STOP;
        if (
          truncatedAtMaxTokens ||
          unsupportedQuietFinishReason ||
          !acceptQuietToolResultCompletion
        ) {
          throw new InvalidStreamError(
            'Model stream ended after a tool result without visible progress.',
            truncatedAtMaxTokens
              ? 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS'
              : 'NO_TOOL_RESULT_PROGRESS',
          );
        }
        // Retry budget exhausted and the model still ends the turn quietly
        // with a valid finish reason (#9026). Accept it as completion.
        // When the attempt produced nothing at all, the canonical
        // placeholder is appended to `acceptedTurnParts` below — the
        // single source for both the JSONL record and the history push,
        // keeping user/model alternation well-formed for the next request
        // while transcript and history agree.
        acceptedQuietToolResultCompletion = true;
        debugLogger.warn(
          'Accepting quiet post-tool-result completion after retry budget ' +
            'exhaustion (#9026)',
        );
      } else {
        throw new InvalidStreamError(
          'Model stream ended with empty response text.',
          'NO_RESPONSE_TEXT',
        );
      }
    }

    // Record assistant turn with raw Content and metadata. Gate matches
    // the in-memory `this.history.push` decision below so chat-recording
    // JSONL never carries a partial turn we deliberately dropped from
    // history: on `--resume` the transcript-load path would otherwise
    // re-inject a model turn the in-session run intentionally discarded
    // (text-only mid-stream errors, where the Retry re-issues the user
    // prompt — a stale partial-text record would bias the resumed
    // conversation or surface as duplicate output).
    const willPersistToHistory =
      streamError === null ||
      (hasToolCall && consolidatedHistoryParts.length > 0);
    // Transport-continuation merge (issue #8094). `allModelParts` is
    // per-attempt, so a continuation's parts carry the resumed remainder only.
    // Fold the already-delivered prefix back in HERE — into the parts
    // themselves, before either durable write — so the JSONL record below and
    // the `this.history.push` further down are derived from the same data and
    // cannot disagree. Otherwise `--resume` rehydrates a turn that starts
    // mid-sentence while the live session shows a coherent answer.
    //
    // Merging in one place is load-bearing, not tidiness:
    //   - Computing the record's text and history's text from separate
    //     expressions lets them drift. They already would: `contentText` is
    //     trimmed (see its definition above) while the pushed parts are raw,
    //     so deduping the record against the trimmed text fuses words when the
    //     remainder opens with whitespace ("The result is" + " 42." →
    //     "The result is42.").
    //   - Writing them at different times opens a window. The record is
    //     appended below, the history push happens after it, and a
    //     `deferredFinishReason` chunk is yielded after that — a suspension
    //     point. A consumer abandoning iteration there (an abort inside
    //     `Turn.run`) would strand a merged record against a remainder-only
    //     history, and the JSONL is append-only so nothing reconciles it.
    //
    // Placed after the stream-validation throws above so an empty continuation
    // still fails validation on its own merits rather than being masked by the
    // prefix.
    //
    // Success only. On `streamError !== null` the parts must keep matching the
    // remainder-only partial that survives in history (the
    // `pendingPartialAssistantRecord` path below) — the prefix belongs to an
    // attempt that did not survive, and a fresh-restart retry discards it via
    // `resetTransportContinuation`.
    if (streamError === null && transportContinuationPrefix) {
      const mergedParts = mergeDeliveredParts(
        transportContinuationPrefix,
        consolidatedHistoryParts,
      );
      consolidatedHistoryParts.splice(
        0,
        consolidatedHistoryParts.length,
        ...mergedParts,
      );
      contentText = consolidatedHistoryParts
        .filter(isVisibleTextPart)
        .map((part) => part.text)
        .join('')
        .trim();
    }
    // The exact parts the accepted turn will carry into `this.history.push`
    // below — computed once, before the JSONL record, so an accepted quiet
    // completion records exactly what history keeps (including non-text
    // parts like inlineData, which have no slot in the text/toolCall
    // assembly and would otherwise desync transcript from history on
    // `--resume`).
    const acceptedTurnParts: Part[] = [...consolidatedHistoryParts];
    if (acceptedQuietToolResultCompletion && acceptedTurnParts.length === 0) {
      acceptedTurnParts.push({ text: GEMINI_EMPTY_CONTENT_PLACEHOLDER });
    }
    if (
      willPersistToHistory &&
      (emptyMaxTokensOwnedByRecovery ||
        acceptedTurnParts.length > 0 ||
        usageMetadata)
    ) {
      const contextWindowSize =
        this.config.getContentGeneratorConfig()?.contextWindowSize;
      const recordArgs: Parameters<
        ChatRecordingService['recordAssistantTurn']
      >[0] = {
        model,
        message: buildRecordMessageFromHistoryParts(acceptedTurnParts),
        tokens: recordedUsage,
        contextWindowSize,
        ...(goalContext ? { goalContext: { ...goalContext } } : {}),
      };
      if (
        streamError === null &&
        recordArgs.tokens &&
        recordArgs.goalContext &&
        this.chatRecordingService
      ) {
        this.chatRecordingService.recordGoalTurnUsage(
          recordArgs.goalContext,
          recordArgs.tokens,
        );
        recordArgs.goalTokensAlreadyAccumulated = true;
      }
      if (streamError !== null) {
        // Stream-error + tool-use partial: defer the JSONL append until
        // the outer retry loop decides whether to roll back this attempt.
        // If the same send retries successfully, popPendingPartialAssistantTurn clears
        // this stash and the failed attempt never lands on disk; if the
        // retry path doesn't apply (unretryable break), the stash is
        // flushed at the rethrow site so JSONL stays aligned with the
        // partial that survives in-memory. Without this, retry-success
        // leaves a failed `model[functionCall]` durable in JSONL and
        // `--resume` rehydrates a turn the live session correctly
        // discarded.
        this.pendingPartialAssistantRecord = recordArgs;
      } else if (
        recordDeferral === 'always' ||
        (recordDeferral === 'on-max-tokens' &&
          // Both terms are the finish reason the outer send loop actually
          // consumes: `yieldedFinishReason` is captured at the yield
          // boundary (so stripped and suppressed chunks are excluded by
          // construction), and on tool-result continuations, where every
          // real finish chunk is stripped, `deferredFinishReason` is the
          // value the synthetic trailing chunk re-emits. The deferral
          // decision therefore cannot disagree with the recovery-entry
          // decision on any stream shape.
          (yieldedFinishReason ?? deferredFinishReason) ===
            FinishReason.MAX_TOKENS)
      ) {
        // MAX_TOKENS output-recovery owns this turn: stash the record so the
        // recovery block can emit one merged record projection of the
        // coalesced history turn. The append-only transcript cannot be
        // coalesced after the fact, so it must not be written here.
        deferredRecord = recordArgs;
        debugLogger.debug(
          `[MAX_TOKENS_DEFER] Deferring assistant record ` +
            `(mode=${recordDeferral}, yielded=${yieldedFinishReason}, ` +
            `deferred=${deferredFinishReason}, stashed=` +
            `${this.deferredMaxTokensRecords.length + 1})`,
        );
      } else {
        this.chatRecordingService?.recordAssistantTurn(recordArgs);
      }
    }

    // Mid-stream failure recovery (Race C in the canonical note above
    // `ORPHAN_TOOL_USE_REPAIR_REASON`): if the upstream stream threw
    // AFTER a `functionCall` chunk was already yielded — typical on
    // weak networks: SSE cut between a tool_use `content_block_stop`
    // and the terminal `message_stop` — we persist the partial
    // assistant turn so the React scheduler's incoming
    // `user[functionResponse]` has a matching `model[tool_use]` to
    // pair with.
    //
    // Plain-text partial turns (no functionCall yielded) are
    // deliberately NOT persisted — the Retry path pops the trailing
    // user prompt and re-issues it; a stale partial-text model turn
    // between them would either bias the retry or surface as a
    // duplicate.
    if (streamError !== null) {
      // Reuse the `willPersistToHistory` gate from the recordAssistantTurn
      // block above instead of re-deriving it. When `streamError !== null`,
      // `willPersistToHistory` reduces to exactly the original expression
      // `hasToolCall && consolidatedHistoryParts.length > 0`; sharing the
      // single binding eliminates drift risk if one gate is tightened
      // without the other and the JSONL recording silently desyncs from
      // in-memory history.
      if (willPersistToHistory) {
        const modelContent: Content = {
          role: 'model',
          parts: consolidatedHistoryParts,
        };
        this.history.push(modelContent);
        onModelTurnCommitted?.(modelContent);
        // Track the pushed turn so the outer sendMessageStream retry loop
        // can roll it back if it decides to retry the same send. Without
        // this, a successful retry would leave the failed attempt's
        // partial `model[functionCall]` as a stale leading model turn in
        // front of the retry's real response.
        this.pendingPartialAssistantTurnIndex = this.history.length - 1;
        // Trace the push event so the lifecycle is observable end-to-end:
        // dedup in `useLlmStream.handleCompletedTools` already logs
        // `[REPAIR] Dropping ...`, and `repairOrphanedToolUseTurnsInHistory`
        // logs `[REPAIR] Synthesized ...`. Without a corresponding
        // `[PARTIAL_PUSH]` line here, an investigator looking at a
        // stale-partial wedge sees the downstream symptom but has no
        // anchor for when/why the partial originated.
        debugLogger.warn(
          '[PARTIAL_PUSH] Persisting partial assistant turn for ' +
            'mid-stream error recovery (will be rolled back if retry ' +
            'succeeds, kept if break is unretryable). ' +
            `pendingIndex=${this.pendingPartialAssistantTurnIndex} ` +
            `callIds=${consolidatedHistoryParts
              .map((p) => p.functionCall?.id)
              .filter((id): id is string => Boolean(id))
              .join(',')} ` +
            `error=${
              streamError instanceof Error
                ? streamError.message
                : String(streamError)
            }`,
        );
      }
      // Chunks withheld for the deferred-record commit never reached the
      // caller, and a failed attempt has no commit to wait for. Release them
      // before the error, as an unbuffered stream would have delivered them,
      // so the send loop's delivered-content gates (continuation vs replay)
      // see what the provider actually sent. Recovery continuations keep
      // their own rollback of withheld output.
      if (recordDeferral !== 'always') {
        for (const terminalChunk of terminalChunks) yield terminalChunk;
      }
      throw streamError;
    }

    // 只对仍可见且尚未被提供方 usage 覆盖的上下文快照计费。
    if (this.lastPromptTokenCount > 0) {
      const catalogVisible = !!this.config.getAutoMemoryContext?.();
      const snapshots = this.history.flatMap((entry) =>
        (entry.parts ?? []).filter(
          (part) =>
            this.unaccountedContextSnapshots.has(part) &&
            (catalogVisible ||
              part.partMetadata?.[PERMISSION_CONTEXT_METADATA]),
        ),
      );
      if (snapshots.length > 0) {
        this.lastPromptTokenCount += estimateContentTokens([
          { role: 'user', parts: snapshots },
        ]);
        this.telemetryService?.setLastPromptTokenCount(
          this.lastPromptTokenCount,
        );
      }
    }
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    const modelContent: Content = {
      role: 'model',
      parts: acceptedTurnParts,
    };
    this.history.push(modelContent);
    if (deferredRecord) {
      this.deferredMaxTokensRecords.push({
        record: deferredRecord,
        modelContent,
      });
      this.deferredMaxTokensRecordTarget ??= modelContent;
    }
    this.toolBudgetUsageAnchor =
      fixedInputVersion === this.toolBudgetFixedInputVersion &&
      usageMetadata &&
      typeof usageMetadata.promptTokenCount === 'number' &&
      Number.isFinite(usageMetadata.promptTokenCount) &&
      usageMetadata.promptTokenCount > 0
        ? {
            routeKey,
            tokens:
              usageMetadata.promptTokenCount +
              getUsageOutputTokenCountForPromptEstimate(usageMetadata),
            history: this.history.slice(),
          }
        : undefined;
    onModelTurnCommitted?.(modelContent);
    // Persist before these synthetic yields: the consumer may cancel and
    // close the generator immediately after receiving a tool call.
    if (pendingProtocolChunk) yield pendingProtocolChunk;
    if (recoveredChunk) yield recoveredChunk;
    abortSignal?.throwIfAborted();
    const bufferedTerminalHasFinishReason = terminalChunks.some((chunk) =>
      Boolean(firstCandidateFinishReason(chunk)),
    );
    for (const terminalChunk of terminalChunks) {
      if (firstCandidateFinishReason(terminalChunk) && recordedUsage) {
        terminalChunk.usageMetadata = recordedUsage;
      }
      if (
        !firstCandidateFinishReason(terminalChunk) &&
        (terminalChunk.candidates?.length ?? 0) === 0 &&
        terminalChunk.usageMetadata
      ) {
        continue;
      }
      yield terminalChunk;
    }
    if (deferredFinishReason && !bufferedTerminalHasFinishReason) {
      yield {
        candidates: [
          {
            finishReason: deferredFinishReason,
            ...(deferredFinishMessage
              ? { finishMessage: deferredFinishMessage }
              : {}),
          },
        ],
        usageMetadata,
      } as GenerateContentResponse;
    }
  }

  /**
   * Merge `pairCount` trailing (user_recovery, model_continuation) pairs back
   * into the model turn that precedes them. Used after the output-token
   * recovery loop so the internal OUTPUT_RECOVERY_MESSAGE control prompt
   * does not persist in durable history as if the user sent it.
   *
   * Expected tail shape per iteration (walking from the back):
   *   [..., precedingModel, userRecovery, modelContinuation]
   *
   * Every pair is validated before history is changed. If any pair doesn't
   * match that shape the method returns zero without mutating history.
   *
   * Returns the number of pairs actually merged. Recovery completes one pair
   * at a time before exposing its terminal event; rejection rolls that pair
   * back so the durable transcript can never contain adjacent assistant turns.
   */
  private coalesceRecoveryPairs(pairCount: number): number {
    const initialLength = this.history.length;
    for (let i = 0; i < pairCount; i++) {
      const modelContinuation = this.history[initialLength - 1 - i * 2];
      const userRecovery = this.history[initialLength - 2 - i * 2];
      const precedingModel = this.history[initialLength - 3 - i * 2];
      if (
        modelContinuation?.role !== 'model' ||
        userRecovery?.role !== 'user' ||
        precedingModel?.role !== 'model'
      ) {
        return 0;
      }
    }

    for (let i = 0; i < pairCount; i++) {
      const len = this.history.length;
      const modelContinuation = this.history[len - 1]!;
      const precedingModel = this.history[len - 3]!;

      // The MAX_TOKENS recovery loop only reaches this merge when
      // `precedingModel` had NO functionCall of its own (its own break
      // condition), so the per-stream trailing guard's `hasToolCall` was
      // false and never fired for a dangling unsigned episode there --
      // exactly the precondition under which this merge is about to
      // attach a functionCall from a DIFFERENT attempt. Re-run the same
      // trailing-only check on `precedingModel.parts` BEFORE merging
      // (not after): `appendRecoveryContinuationParts`'s dedup anchor is
      // blind to `thought` parts, so post-merge the dangling episode is
      // no longer trailing and this check would miss it entirely. See
      // dropDanglingUnsignedTrailingThought's doc for why this must stay
      // trailing-only rather than scanning the whole merged array.
      if (precedingModel.parts) {
        dropDanglingUnsignedTrailingThought(
          precedingModel.parts,
          (modelContinuation.parts ?? []).some((p) => p.functionCall),
        );
      }
      precedingModel.parts = appendRecoveryContinuationParts(
        precedingModel.parts,
        modelContinuation.parts,
      );
      for (const deferred of this.deferredMaxTokensRecords) {
        if (deferred.modelContent === modelContinuation) {
          deferred.modelContent = precedingModel;
        }
      }
      if (this.deferredMaxTokensRecordTarget === modelContinuation) {
        this.deferredMaxTokensRecordTarget = precedingModel;
      }
      if (this.recoveryDisplayContent === modelContinuation) {
        this.recoveryDisplayContent = precedingModel;
      }
      // Drop the (userRecovery, modelContinuation) pair.
      this.history.splice(len - 2, 2);
      if (this.pendingPartialAssistantTurnIndex === len - 1) {
        this.pendingPartialAssistantTurnIndex = len - 3;
      }
    }
    return pairCount;
  }
}

/** Visible for Testing */
export function isSchemaDepthError(errorMessage: string): boolean {
  return errorMessage.includes('maximum schema depth exceeded');
}

export function isInvalidArgumentError(errorMessage: string): boolean {
  return errorMessage.includes('Request contains an invalid argument');
}

/** @deprecated Use `LlmChat`; retained until a future major release. */
export { LlmChat as GeminiChat };
