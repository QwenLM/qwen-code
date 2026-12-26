/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentConfig } from '@google/genai';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import {
  isMainRouteSelector,
  type GenerateTextResult,
} from '../core/baseLlmClient.js';
import { isQwenFamilyWireModel } from '../core/modalityDefaults.js';
import { resolveReasoningForModel } from '../core/reasoning-overrides.js';
import {
  isDeepSeekAnthropicRoute,
  resolveEffectiveBaseUrl,
} from '../core/anthropicContentGenerator/deepseek-route.js';
import { AuthType } from '../core/contentGenerator.js';
import type { LlmChat } from '../core/llm-chat.js';
import {
  type ChatCompressionInfo,
  type CompactionTriggerReason,
  CompressionStatus,
} from '../core/turn.js';
import { DEFAULT_TOKEN_LIMIT } from '../core/tokenLimits.js';
import { getCompressionPrompt } from '../core/prompts.js';
import { withoutAutoMemorySnapshots } from '../memory/request-context.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { movePromptContextAheadOfUserText } from '../core/prompt-context-order.js';
import { buildModelIdContext, resolveModelId } from '../utils/modelId.js';
import { supportsOpenAIPrefixCaching } from '../core/openaiContentGenerator/prefix-caching.js';
import {
  outputIncludesThoughts,
  outputTokenCount,
} from '../telemetry/gen-ai-usage.js';
import { logChatCompression } from '../telemetry/loggers.js';
import { withModelObservationSource } from '../telemetry/model-observation.js';
import { withAuxiliaryRequestTiming } from '../utils/auxiliary-request-context.js';
import { makeChatCompressionEvent } from '../telemetry/types.js';
import { PreCompactTrigger, PostCompactTrigger } from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';
import {
  isContextLengthExceededError,
  statedContextWindows,
} from '../utils/contextLengthError.js';
import { getRepetitiveToolCallsErrorInfo } from '../utils/errorParsing.js';
import {
  classifyRetryError,
  toRetryDiagnostics,
  type RetryErrorClassification,
  type RetryErrorClassificationContext,
} from '../utils/retryErrorClassification.js';
import {
  resolveCompactionTuning,
  resolveSlimmingConfig,
  slimCompactionInput,
} from './compactionInputSlimming.js';
import {
  CHARS_PER_TOKEN,
  estimateContentTokens,
  estimatePromptTokens,
} from './tokenEstimation.js';
import {
  buildChunkNotesSystemPrompt,
  buildChunkedSnapshotHistory,
} from './chunked-compaction.js';
import {
  ChunkedCompactionStageError,
  planChunkedCompaction,
  writeChunkNotes,
  type ChunkedCompactionPlan,
} from './staged-compaction.js';
import {
  buildStateReminderParts,
  composePostCompactHistory,
  countToolResponseImages,
  postProcessSummary,
  stripAnalysisBlock,
  type SubagentSnapshot,
} from './postCompactAttachments.js';
import {
  buildCompactionTranscriptHint,
  stripCompactionTranscriptHint,
  withoutCompactionTranscriptHint,
} from './compaction-transcript-hint.js';

import {
  markCompressedHistory,
  RETAINED_COMPACTION_TAIL_REMINDER,
} from '../core/environmentContext.js';
import { findRetainedCompactionTail } from './retained-compaction-tail.js';

const debugLogger = createDebugLogger('COMPRESSION');

/**
 * Hard cap on compression generation. The cold path asks providers to omit
 * returned thoughts. The cache-sharing path preserves Anthropic's
 * cache-sensitive thinking setting and makes the same returned-thought request
 * for Google GenAI. On Google this does not disable thinking or prevent its
 * tokens from sharing the output budget. Mirrors claude-code's
 * MAX_OUTPUT_TOKENS_FOR_SUMMARY (autoCompact.ts:30), which is based on p99.99
 * of real compaction outputs.
 */
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000;

/**
 * Safety margin subtracted from the remaining window when computing the
 * compression side-query's output budget. The side-query input size is a
 * char/4 estimate, so this pad absorbs rounding and small per-part drift.
 * It does NOT scale with the estimate: proportional tokenizer error
 * (real tokenizers vary ±30% and under-count CJK-dense content) can still
 * push `prompt + max_tokens` over the window, in which case the backend
 * rejects the request with a 400 that propagates to the caller.
 */
export const COMPACTION_BUDGET_SAFETY_MARGIN = 1_024;

/**
 * Output room a cold compression request is sized to leave on windows of 16K
 * and up. Below it a `<state_snapshot>` is almost always cut off, so a
 * request that cannot leave this much room is reduced first (#9455). One
 * that then fits the window is sent with the room left, and a summary cut
 * off for lack of room is dropped by the truncation checks; only one that
 * leaves no room at all is not sent (#15936 R3-7). Smaller windows need a
 * quarter of the window instead (minCompactionOutputTokens): a fixed 4,096
 * would take half of an 8K window and all of a 4K one.
 */
export const MIN_COMPACTION_OUTPUT_TOKENS = 4_096;

/**
 * Bounded attempt budget for user-initiated (`/compress`) compaction so
 * transient upstream throttling (429/5xx/socket blips) can recover instead of
 * failing on the first error, while automatic requests do not retry transient failures.
 */
export const MANUAL_COMPACTION_MAX_ATTEMPTS = 3;

function minCompactionOutputTokens(window: number): number {
  return Math.min(MIN_COMPACTION_OUTPUT_TOKENS, Math.floor(window / 4));
}

/**
 * Most output room a retry after a context-length rejection asks for: a
 * quarter of the window, up to the full output budget. The estimate that
 * sized the rejected request has just run low, so room it claims past this
 * is not taken.
 */
function compactionOutputReserve(window: number): number {
  return Math.min(COMPACT_MAX_OUTPUT_TOKENS, Math.floor(window / 4));
}

/** What a cold compression request is sized against. */
interface ColdRequestSizing {
  /** The receiving model's window, or the smaller one a rejection reported. */
  window: number;
  /** The output budget a retry was sized with. Unset, it follows the estimate. */
  outputTokens?: number;
}

type OverflowRetry =
  | { kind: 'retry'; history: Content[]; sizing: ColdRequestSizing }
  // The rejection was a context overflow, but no reduction fits the window.
  | { kind: 'too-large' }
  | { kind: 'none' };

/**
 * Output budget for the compression side-query: the fixed ceiling clamped to
 * the window's remaining room (window - estimated input - safety margin).
 * Providers validate `prompt_tokens + max_tokens <= window` before
 * generating, so on small-window deployments (e.g. vLLM with a reduced
 * max_model_len) an unclamped ceiling can push the request over the window
 * and the backend rejects it with a 400 before the model runs
 * (https://github.com/QwenLM/qwen-code/issues/7960). Floored at 1 so
 * `maxOutputTokens` stays provider-valid even when the estimate already
 * fills the window — the request itself may still be rejected when the
 * prompt alone leaves no room. The estimate runs on the already-slimmed
 * history, so stripped media is no longer counted.
 *
 * The main send path enforces the same `prompt + max_tokens <= window`
 * invariant via clampOutputTokensToWindow in core/tokenLimits.ts, with
 * deliberately different tunables: that helper's 4K floor can itself exceed
 * a tight window, which this path must never do.
 *
 * Pure function — no I/O, no shared state — safe to call repeatedly.
 */
export function computeCompactionOutputBudget(
  estimatedInputTokens: number,
  contextLimit: number,
): number {
  const remaining =
    contextLimit - estimatedInputTokens - COMPACTION_BUDGET_SAFETY_MARGIN;
  return Math.max(1, Math.min(COMPACT_MAX_OUTPUT_TOKENS, remaining));
}

const COMPRESSION_REQUEST_DIRECTIVE =
  'First, reason in your <analysis> block. Then, produce the <state_snapshot> XML.';

/**
 * Default proportional auto-compaction threshold — the preferred trigger and an
 * upper bound on how high it can sit. See computeThresholds for how it combines
 * with the absolute ceiling (it governs large windows; the ceiling governs
 * smaller ones).
 */
export const DEFAULT_PCT = 0.85;

/**
 * Token budget reserved from the window for compression output. Matches
 * COMPACT_MAX_OUTPUT_TOKENS, the hard provider output ceiling for both
 * compression request shapes.
 */
export const SUMMARY_RESERVE = COMPACT_MAX_OUTPUT_TOKENS; // 20_000

/**
 * Distance between auto threshold and effectiveWindow. Matches claude-code's
 * AUTOCOMPACT_BUFFER_TOKENS (autoCompact.ts:62) — empirically chosen to leave
 * headroom for the compaction sideQuery round-trip plus a few user-message
 * turns before the window saturates.
 */
export const AUTOCOMPACT_BUFFER = 13_000;

/**
 * Distance between warn threshold and auto threshold. Matches claude-code's
 * WARNING_THRESHOLD_BUFFER_TOKENS (autoCompact.ts:63) — sized so the warn
 * tier fires a couple of turns before auto-compaction in practice.
 */
export const WARN_BUFFER = 20_000;

/** Distance between hard threshold and effectiveWindow (matches claude-code's MANUAL_COMPACT_BUFFER). */
export const HARD_BUFFER = 3_000;

/**
 * Auto-compaction consecutive-failure circuit breaker. After this many
 * consecutive failures the cheap-gate NOOPs until a successful force
 * compress resets the counter. Co-located here with other compaction-
 * tuning constants; the counter state itself lives on LlmChat.
 */
export const MAX_CONSECUTIVE_FAILURES = 3;

const CJK_CHAR_TOKEN_MULTIPLIER = 1.5;
const CJK_CHAR_PATTERN =
  /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

function estimateSummaryOutputTokens(
  summary: string,
  imageTokenEstimate: number,
): number {
  const genericEstimate = estimateContentTokens(
    [{ role: 'model', parts: [{ text: summary }] }],
    imageTokenEstimate,
  );
  const cjkCharCount = summary.match(CJK_CHAR_PATTERN)?.length ?? 0;
  if (cjkCharCount === 0) {
    return genericEstimate;
  }

  const nonCjkCharCount = Math.max(0, summary.length - cjkCharCount);
  const cjkAwareEstimate =
    Math.ceil(nonCjkCharCount / CHARS_PER_TOKEN) +
    Math.ceil(cjkCharCount * CJK_CHAR_TOKEN_MULTIPLIER);
  return Math.max(genericEstimate, cjkAwareEstimate);
}

/**
 * Hard cap on the PreCompact hook's `additionalContext` once it is merged
 * into the side-query system prompt. The user-supplied `/compress` text is
 * already capped at `MAX_COMPRESS_INSTRUCTIONS_CHARS` (2000) in
 * compressCommand.ts for exactly this reason — the side-query has no
 * input-truncation retry, so an unbounded hook payload could inflate the
 * prompt and trigger a PTL the compaction path can't recover from. Hooks
 * may legitimately concatenate context across several scripts, so this cap
 * is set higher than the user-text cap.
 */
export const MAX_HOOK_INSTRUCTIONS_CHARS = 4000;

export interface CompactionThresholds {
  /** Token count at which UI warn tier triggers. */
  readonly warn: number;
  /** Token count at which auto-compaction triggers. */
  readonly auto: number;
  /** Token count at which auto-compaction is force-triggered (bypasses the consecutive-failure breaker). */
  readonly hard: number;
  /** Window minus SUMMARY_RESERVE; the budget available for input + summary. */
  readonly effectiveWindow: number;
}

/**
 * Compute the three-tier threshold ladder for a given context window.
 *
 * The absolute term (effectiveWindow - AUTOCOMPACT_BUFFER) is a *ceiling* —
 * "compact by here, or the summarization side-query has no room to run" — so
 * it is combined with the proportional preference via `min`, not `max`:
 *   windowAuto = absoluteCeiling > 0 ? min(pct * window, absoluteCeiling) : pct * window
 *   auto = min(windowAuto, tokenLimit)
 *   warn = max(0, auto - WARN_BUFFER)
 *   hard = min(window, max(effectiveWindow - HARD_BUFFER, windowAuto + HARD_BUFFER))
 *
 * So large windows compact at ~pct (never crowding the ceiling), smaller
 * windows compact at the ceiling (leaving room for the summary), and a window
 * too small for even the ceiling (≤ SUMMARY_RESERVE + AUTOCOMPACT_BUFFER) falls
 * back to the proportional value as a floor. This mirrors claude-code
 * (autoCompact.ts), which combines its percentage override with the absolute
 * ceiling via Math.min. `pct` defaults to DEFAULT_PCT.
 *
 * Pure function — no I/O, no shared state — safe to call repeatedly.
 */
export function computeThresholds(
  window: number,
  pct?: number,
  tokenLimit = Infinity,
): CompactionThresholds {
  const effectivePct = Math.min(
    1,
    Math.max(0, pct !== undefined && Number.isFinite(pct) ? pct : DEFAULT_PCT),
  );
  // Clamp to 0 for tiny windows (window < SUMMARY_RESERVE) so the surfaced
  // value in `/context` stays meaningful.
  const effectiveWindow = Math.max(0, window - SUMMARY_RESERVE);

  // The absolute term is a ceiling: compact before the prompt leaves too little
  // room for the summarization side-query (which needs up to SUMMARY_RESERVE of
  // output). Combine it with the proportional preference via `min`. When the
  // window is so small the ceiling is non-positive, fall back to the
  // proportional value as a floor so the trigger stays usable.
  const proportional = effectivePct * window;
  const absoluteCeiling = effectiveWindow - AUTOCOMPACT_BUFFER;
  const windowAuto =
    absoluteCeiling > 0
      ? Math.min(proportional, absoluteCeiling)
      : proportional;
  const auto = Math.min(windowAuto, tokenLimit);

  // Warn fires WARN_BUFFER below auto (claude-code positions its warning tier
  // the same way, relative to the auto threshold).
  const warn = Math.max(0, auto - WARN_BUFFER);

  // hard is the last-ditch force-compaction point: the window edge (hardEdge),
  // but never below windowAuto + HARD_BUFFER so it stays a distinct tier above auto on
  // degenerate small windows (where auto is the proportional floor and can
  // exceed hardEdge). Clamp to the window so hard never exceeds the actual limit.
  const hardEdge = effectiveWindow - HARD_BUFFER;
  const hard = Math.min(window, Math.max(hardEdge, windowAuto + HARD_BUFFER));

  return { warn, auto, hard, effectiveWindow };
}

/**
 * Whether a prompt of `promptTokens` sits below the compaction warning tier
 * for this config's window. Memory extraction cadence (#13004) only *arms* a
 * skip below this tier: a skip armed on an earlier turn can still be pending
 * when compaction fires, and compaction does not flush it.
 *
 * Callers pass the next prompt's known base — the chat's last API-reported
 * prompt count plus its retained output tokens — because both compaction gates
 * measure at least that much, and comparing the bare prompt count would report
 * "below warn" for a turn whose own output budget already reaches the auto
 * tier. What remains between this tier and `auto` is {@link WARN_BUFFER}, the
 * reserve for the next user message and the estimate's error.
 */
export function isBelowCompactionWarn(
  config: Config,
  promptTokens: number,
): boolean {
  // A count of 0 means this chat has no API report yet — an un-keyed read
  // adopts the active route, so a zero is this chat's own last report rather
  // than a value borrowed from another route — not an empty prompt: fail
  // closed so no turn is skipped.
  if (promptTokens <= 0) return false;
  const window =
    config.getContentGeneratorConfig()?.contextWindowSize ??
    DEFAULT_TOKEN_LIMIT;
  return (
    promptTokens <
    computeThresholds(
      window,
      config.getAutoCompactThreshold(),
      config.autoCompactTokenLimit,
    ).warn
  );
}

export type CompactTrigger = 'manual' | 'auto';

/**
 * Per-text-payload character cap applied to the compaction side-query when
 * the compaction was triggered by an HTTP 413 request-body overflow
 * (#10380). The side-query travels through the same byte-limited gateway
 * as the rejected request, so large tool-result texts are truncated to a
 * summary-friendly size. Token-driven compactions keep text intact.
 */
export const PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP = 4000;

export interface ChatCompressionCandidate {
  readonly newHistory: Content[];
  readonly info: ChatCompressionInfo;
  readonly summary: string;
}

export async function firePostCompact(
  config: Config,
  candidate: ChatCompressionCandidate,
  signal?: AbortSignal,
  trigger: CompactTrigger = 'manual',
): Promise<void> {
  try {
    await config
      .getHookSystem()
      ?.firePostCompactEvent(
        trigger === 'manual'
          ? PostCompactTrigger.Manual
          : PostCompactTrigger.Auto,
        candidate.summary,
        signal,
      );
  } catch (error) {
    if (config.getHookSystem()?.isManaged()) throw error;
    config.getDebugLogger().warn(`PostCompact hook failed: ${error}`);
  }
}

export interface CompressOptions {
  promptId: string;
  force: boolean;
  config: Config;
  onPreparedCompaction?: (candidate: ChatCompressionCandidate) => Promise<void>;
  /** Include the caller's recovery turn in admission, before any completion effects. */
  prepareRetry?: (summary: Content[]) => {
    history: Content[];
    overhead: number;
  };
  restoreRecentFiles?: boolean;
  getExistingTranscriptPath?: () => Promise<string | undefined>;
  /**
   * Number of consecutive auto-compaction failures for this chat. When it reaches
   * MAX_CONSECUTIVE_FAILURES, the cheap-gate stops trying until a successful
   * force=true call resets it.
   */
  consecutiveFailures: number;
  /**
   * Most recent prompt token count for this chat. Compared against
   * `computeThresholds(contextWindowSize).auto` for the auto-compaction
   * gate, optionally augmented by the pending user message's estimated
   * token count via `estimatePromptTokens` (see Task 3 / Task 6). Callers
   * source this from the per-chat counter (main session, subagents alike) —
   * the service does not read or write any global telemetry.
   */
  originalTokenCount: number;
  /** Latest model output omitted by a provider prompt-only anchor. */
  unaccountedOutputTokens?: number;
  /**
   * Hook trigger to report for this compression. `force=true` bypasses the
   * threshold gate but does not always mean the user manually requested
   * compaction; reactive overflow recovery is forced but still automatic.
   */
  trigger?: CompactTrigger;
  signal?: AbortSignal;
  /**
   * Pending user message about to be sent. When present, the cheap-gate
   * adds its estimated token count to `originalTokenCount` (which reflects
   * only the prior turn's API usage) so the gate sees the real prompt size.
   * Optional for backward compatibility with callers that don't have a
   * user message in hand (e.g. manual /compress force=true paths).
   */
  pendingUserMessage?: Content;
  /**
   * Pre-computed all-inclusive effective-token count. This is normally from
   * `estimatePromptTokens()`, or from a provider-reported count after reactive
   * overflow. When provided, the cheap-gate skips its estimation pass and the
   * cache-sharing preflight does not add the previous model output again.
   */
  precomputedEffectiveTokens?: number;
  /** Per-request overrides used by the main turn, including transient tools. */
  requestGenerationConfig?: GenerateContentConfig;
  /**
   * User-supplied focus directives passed to the compression side-query.
   * Appended to the system prompt as an `Additional Instructions:` block.
   * Sourced from `/compress <text>`. PreCompact hooks may further append
   * `additionalContext` via `hookSpecificOutput`; user text always comes
   * first, hook text last (matches claude-code mergeHookInstructions).
   */
  customInstructions?: string;
  /**
   * Set when the compression is triggered by an HTTP 413 request-body
   * overflow rather than a token-count overflow (#10380). The side-query
   * input then truncates oversized text/tool-result payloads so the
   * compression request can itself fit under the gateway byte limit that
   * rejected the main request.
   */
  requestPayloadTooLarge?: boolean;
  /**
   * Set when the compression is triggered reactively because the provider
   * rejected the request for repetitive tool calls (#20673). Skips
   * cache-sharing and retained-tail preservation, locally folds completed
   * tool call/result pairs in the side-query working copy, and allows a valid
   * summary on short polling histories below the token threshold.
   */
  repetitiveToolCalls?: boolean;
  /**
   * Optional curated history snapshot to summarize instead of reading
   * `chat.getHistoryShallow(true)`. Used when a pending plain user turn is
   * already pushed onto `chat.history` so reactive recovery can summarize
   * prior turns without mutating live history before the summary succeeds.
   */
  sourceHistory?: Content[];
  /**
   * Context ceiling the server itself reported when it rejected the request
   * with a context-overflow error (#13432). `contextWindowSize` is inferred
   * from the model id, which is exactly the number such an error contradicts
   * (a llama.cpp `-c 262144` endpoint serving an id that resolves to the
   * 1_000_000 catalog row). When present, reactive sizing for the main model
   * runs against the lower of the two, but only when `requestRouteKey` names
   * the route the side-query itself resolves to: the number carries no scope
   * of its own, and clamping a side-query against a ceiling reported for
   * another route or model floors the output budget at 1, which the
   * truncation guard then drops on every send (#13876). The proactive
   * threshold gate keeps using the inferred window. Omitted by callers with no
   * server-reported ceiling, which leaves sizing unchanged.
   */
  observedServerCeiling?: number;
  /**
   * What `observedServerCeiling` bounds, from the wording that reported it. An
   * `'input'` bound names the prompt/input allowance (DashScope's input
   * range), not the context window, so `prompt + max_tokens <= ceiling` is not
   * the server's rule and the number must not size the output budget: the
   * slimmed estimate of a reactive run sits just under an input ceiling by
   * construction, and clamping against it floors the budget at 1, which the
   * truncation guard then drops on every send (#13876 keeps the input-side use
   * of that number). Unset or `'total'` applies the ceiling as before.
   */
  observedServerCeilingKind?: 'input' | 'total';
  /**
   * Route identity of the request that reported `observedServerCeiling`
   * (`Config.getModelRouteIdentity` of the send route). The ceiling is applied
   * only when the side-query resolves to the active main route
   * (`baseLlmClient.ts`'s own resolution) and this key equals that route's
   * identity; without a key the ceiling is assumed to belong to the active main
   * route — the route a between-sends caller would retry (#13876).
   */
  requestRouteKey?: string;
}

/**
 * Project active background subagent tasks into the minimal shape
 * `composePostCompactHistory` needs. `running` and `paused` are the only
 * statuses the post-compact agent might need to act on; terminal states
 * (completed / failed / cancelled) already emitted their notification XML
 * and need no reminder. Only `agent` kinds are interactive (shell and
 * monitor kinds are excluded — they don't have a send_message channel).
 *
 * Returns `[]` (not `undefined`) when the registry is absent so the
 * downstream attachment builder takes the empty-array branch and emits
 * no block, rather than treating `undefined` as a configuration error.
 */
function collectActiveSubagents(config: Config): SubagentSnapshot[] {
  const registry = config.getBackgroundTaskRegistry?.();
  if (!registry) return [];
  return registry
    .getAll()
    .filter(
      (t) =>
        t.kind === 'agent' &&
        // Only TRUE background subagents belong in a `<background-tasks>`
        // block. Foreground entries (`isBackgrounded: false`) are the
        // parent's synchronously-awaited tool call — their pending
        // functionCall is still in history and resolves through the normal
        // tool-result channel, so a reminder would mislabel them. Mirrors
        // the `getRunningBackgroundCount` filter in background-tasks.ts.
        t.isBackgrounded &&
        (t.status === 'running' || t.status === 'paused'),
    )
    .map((t) => ({
      id: t.id,
      description: t.description,
      status: t.status as 'running' | 'paused',
      startTime: t.startTime,
    }));
}

/**
 * Compose the compression side-query system prompt: the base template,
 * optionally followed by an `Additional Instructions:` block containing
 * the user's `/compress <text>` directives and any `additionalContext`
 * returned by PreCompact hooks. Order is user-first / hook-appended so an
 * explicit user intent outranks a global hook policy when both speak.
 */
function buildCompressionSystemPrompt(
  userInstructions: string | undefined,
  hookInstructions: string,
): string {
  const base = getCompressionPrompt();
  const parts: string[] = [];
  if (userInstructions && userInstructions.trim().length > 0) {
    parts.push(userInstructions.trim());
  }
  if (hookInstructions.length > 0) {
    parts.push(hookInstructions);
  }
  if (parts.length === 0) return base;
  return `${base}\n\nAdditional Instructions:\n${parts.join('\n\n')}`;
}

function supportsCompressionCacheSharing(config: Config): boolean {
  const provider = config.getContentGeneratorConfig();
  // Google GenAI prefix caching is implicit. `enableCacheControl` configures
  // explicit provider cache markers, so it must not disable Gemini/Vertex
  // cache sharing as an unrelated side effect.
  if (
    provider.authType === AuthType.USE_GEMINI ||
    provider.authType === AuthType.USE_VERTEX_AI
  ) {
    return true;
  }
  if (provider.enableCacheControl === false) return false;
  if (provider.authType === AuthType.USE_ANTHROPIC) return true;
  return supportsOpenAIPrefixCaching(provider);
}

function hasStateSnapshot(summary: string): boolean {
  const stripped = stripAnalysisBlock(summary);
  const startTag = '<state_snapshot>';
  const start = stripped.indexOf(startTag);
  const end = stripped.indexOf('</state_snapshot>', start + startTag.length);
  return (
    start >= 0 &&
    end > start + startTag.length &&
    stripped.slice(start + startTag.length, end).trim().length > 0
  );
}

/**
 * Whether the summary was cut off inside the `<state_snapshot>` it opened.
 * Only closed `<analysis>` blocks are set aside: a snapshot often quotes the
 * compression directive, `<analysis>` tag included, and stripping from an
 * unclosed `<analysis>` to the end would take the snapshot's closing tag too.
 * The first opening tag that starts a line is the one that counts: a tag
 * named mid-sentence, before the snapshot or after it, opens nothing. The
 * cost is the opposite shape: a summary that first quotes a complete example
 * snapshot and is then cut inside its real one passes this check. The guard
 * this one extends missed that shape too.
 */
function hasUnclosedStateSnapshot(summary: string): boolean {
  const body = summary.replace(/<analysis>[\s\S]*?<\/analysis>/g, '');
  const opening = /(?:^|\n)[ \t]*<state_snapshot>/.exec(body);
  return opening !== null && !body.includes('</state_snapshot>', opening.index);
}

const STATE_SNAPSHOT_OPENING = '<state_snapshot>';

/**
 * Whether the summary ends inside the snapshot's opening tag (`<state_snap`,
 * down to a bare `<`) or right after it. A model does not stop there, so only
 * a cut can leave it, whatever the usage says. Only the text from the last
 * line's last `<` is read, so prose before the tag on its line does not hide
 * it (#15936 R5-9); a mention followed by anything (`<state_snapshot>.`)
 * is not a cut.
 */
function endsInsideSnapshotOpening(summary: string): boolean {
  const trimmed = summary.trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
  const tail = lastLine.slice(lastLine.lastIndexOf('<'));
  return tail.startsWith('<') && STATE_SNAPSHOT_OPENING.startsWith(tail);
}

/**
 * Whether the summary ends inside a tag's name: `<cur`, `</overall_go`, or a
 * closing tag's bare `</`. A model does not stop there, so only a cut can
 * leave it, whichever tag it is and wherever it sits. The name must start
 * with a letter, so `<5ms` at the end of a sentence is not one; a finished
 * tag (`Promise<void>`, `mid-<state_snapshot>.`) is not one either. A cut
 * anywhere else, in a tag's text or right after a tag, cannot be told from
 * a summary that just ends, and is left to the stop reason this path does
 * not yet carry (#15936 R8-2).
 */
function endsInsideTag(summary: string): boolean {
  return /<\/?[A-Za-z_][\w.-]*$|<\/$/.test(summary.trimEnd());
}

/**
 * Classifies a compaction side-query failure while unwrapping plain wrapper
 * `Error`s (such as `BaseLlmClient.generateText`'s wrapper) so SDK status,
 * provider, and transport metadata on `.cause` is preserved.
 */
function classifyCompactionError(
  error: unknown,
  context: RetryErrorClassificationContext,
): RetryErrorClassification {
  let current: unknown = error;
  let fallback: RetryErrorClassification | undefined;
  const seen = new Set<unknown>();
  for (
    let depth = 0;
    depth < 4 && current !== undefined && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    const classification = classifyRetryError(current, context);
    if (
      current instanceof Error &&
      current.constructor === Error &&
      current.cause !== undefined &&
      !('status' in current) &&
      !('statusCode' in current) &&
      !('code' in current) &&
      !('response' in current)
    ) {
      fallback ??= classification;
      current = current.cause;
      continue;
    }
    if (
      classification.reason === 'unclassified' &&
      fallback &&
      fallback.reason !== 'unclassified'
    ) {
      return fallback;
    }
    return classification;
  }
  return fallback ?? classifyRetryError(error, context);
}

/**
 * Formats an allowlisted, user-safe failure summary for
 * `COMPRESSION_FAILED_API_ERROR` using `toRetryDiagnostics` so raw provider
 * bodies never surface in UIs or persisted metadata.
 */
function formatCompressionApiErrorDetail(
  error: unknown,
  context: RetryErrorClassificationContext,
): string | undefined {
  const diagnostics = toRetryDiagnostics(
    classifyCompactionError(error, context),
  );
  if (diagnostics.statusCode !== undefined) {
    if (diagnostics.transportCode) {
      return `HTTP ${diagnostics.statusCode} (${diagnostics.transportCode})`;
    }
    if (
      diagnostics.reason !== 'http-status' &&
      diagnostics.reason !== 'unclassified'
    ) {
      return `HTTP ${diagnostics.statusCode} (${diagnostics.reason})`;
    }
    return `HTTP ${diagnostics.statusCode}`;
  }
  if (diagnostics.transportCode) {
    return diagnostics.transportCode;
  }
  if (diagnostics.reason !== 'unclassified') {
    return diagnostics.reason;
  }
  return undefined;
}

export class ChatCompressionService {
  async compress(
    chat: LlmChat,
    opts: CompressOptions,
  ): Promise<{ newHistory: Content[] | null; info: ChatCompressionInfo }> {
    return withAuxiliaryRequestTiming(() =>
      withModelObservationSource('compression', () =>
        this.compressOwned(chat, opts),
      ),
    );
  }

  private async compressOwned(
    chat: LlmChat,
    opts: CompressOptions,
  ): Promise<{ newHistory: Content[] | null; info: ChatCompressionInfo }> {
    const {
      promptId,
      force,
      config,
      consecutiveFailures,
      originalTokenCount,
      trigger,
      signal,
    } = opts;
    const compactTrigger = trigger ?? (force ? 'manual' : 'auto');
    // Why this compaction fired, surfaced on the COMPRESSED result so the UI
    // notice is accurate. Defaults by trigger; the gate below upgrades it to
    // 'image_overflow' when the screenshot trigger is what let it through.
    // 413-driven compactions report 'payload_overflow' so the notice (and the
    // recorded payload) doesn't claim a token overflow the request never
    // reached (#10380). The reactive 413 path is force=true, so the
    // non-forced gate below cannot overwrite this.
    let triggerReason: CompactionTriggerReason = opts.repetitiveToolCalls
      ? 'repetitive_tool_calls'
      : opts.requestPayloadTooLarge
        ? 'payload_overflow'
        : compactTrigger === 'manual'
          ? 'manual'
          : 'token_limit';
    const chatCompressionSettings = config.getChatCompression();
    const slimmingConfig = resolveSlimmingConfig(chatCompressionSettings);
    const tuning = resolveCompactionTuning(chatCompressionSettings);
    const contentGeneratorConfig = config.getContentGeneratorConfig();
    const contextLimit =
      contentGeneratorConfig.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;

    // Cheap gates first — these don't need the curated history. Forward
    // originalTokenCount on NOOP (matching the threshold-gate branch below)
    // so telemetry consumers can distinguish "breaker tripped at N tokens"
    // from "session has zero tokens".
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && !force) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    if (!force) {
      // Thresholds run against the FULL window: the send-path output clamp
      // guarantees `prompt + max_tokens ≤ window`, so no output budget needs
      // to be reserved out of the window here (this replaced the
      // #5957/#6266 reservedOutputTokens machinery).
      const { auto } = computeThresholds(
        contextLimit,
        config.getAutoCompactThreshold(),
        config.autoCompactTokenLimit,
      );
      // Order of preference for the effective-token estimate:
      //   1. Caller already computed it (sendMessageStream hard-tier rescue)
      //   2. Compute it here from history + pending user message
      //   3. Fall back to the raw API-reported count
      // Path 1 avoids a second `getHistoryShallow(true)` clone per send when
      // sendMessageStream already paid for one. (R1.3 / R1.4)
      const pendingUserMessage = opts.pendingUserMessage;
      const effectiveTokens =
        opts.precomputedEffectiveTokens !== undefined
          ? opts.precomputedEffectiveTokens
          : pendingUserMessage
            ? estimatePromptTokens(
                chat.getHistoryShallow(true),
                pendingUserMessage,
                originalTokenCount,
                // lastOutputTokenCount is unavailable here. The common
                // sendMessageStream path passes precomputedEffectiveTokens,
                // which already includes the chat's previous output tokens.
                0,
                slimmingConfig.imageTokenEstimate,
              )
            : originalTokenCount;
      if (effectiveTokens < auto) {
        // Screenshot-overflow trigger: even below the token threshold,
        // compact once tool-returned images accumulate past the configured
        // count, so tool-driven visual sessions don't drown the model in stale
        // screenshots. Only counted in the would-be-NOOP path and only when
        // enabled, so the common case pays nothing. Counts NESTED tool media
        // only (countToolResponseImages), not user-pasted top-level images.
        const screenshotOverflow =
          tuning.enableScreenshotTrigger &&
          countToolResponseImages(chat.peekHistory()) >=
            tuning.screenshotTriggerThreshold;
        if (!screenshotOverflow) {
          debugLogger.debug(
            `[compaction] cheap-gate NOOP: effectiveTokens=${effectiveTokens}, ` +
              `auto=${auto}, contextLimit=${contextLimit}`,
          );
          return {
            newHistory: null,
            info: {
              originalTokenCount,
              newTokenCount: originalTokenCount,
              compressionStatus: CompressionStatus.NOOP,
            },
          };
        }
        // Below the token threshold but the screenshot trigger fired.
        triggerReason = 'image_overflow';
      }
    }

    // Compression reads existing history plus any pending tool result while
    // preparing the side-query payload. Avoid `getHistory(true)` here: long
    // tool-heavy sessions can make a defensive deep clone larger than the
    // remaining V8 heap headroom at exactly the moment compaction is trying to
    // reduce memory pressure.
    const curatedHistory = opts.sourceHistory ?? chat.getHistoryShallow(true);
    if (curatedHistory.length === 0) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    // Guard: need at least a user+model pair for a meaningful summary.
    // This runs BEFORE the PreCompact hook fires — a hook with side effects
    // (transcript dump, external notification) shouldn't be triggered for
    // a session we're about to NOOP on anyway.
    if (curatedHistory.length < 2) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    // Fire PreCompact hook before compression begins. Pass any user-supplied
    // `/compress` instructions so hook scripts can read / log / amend them
    // via `hookSpecificOutput.additionalContext`. The aggregator concatenates
    // additionalContext across all hooks with '\n' separators.
    let hookExtraInstructions = '';
    let hookBlockReason: string | undefined;
    const hookSystem = config.getHookSystem();
    if (hookSystem) {
      const preCompactTrigger =
        compactTrigger === 'manual'
          ? PreCompactTrigger.Manual
          : PreCompactTrigger.Auto;
      try {
        const result = await hookSystem.firePreCompactEvent(
          preCompactTrigger,
          opts.customInstructions ?? '',
          signal,
        );
        if (result?.isBlockingDecision()) {
          hookBlockReason = result.getEffectiveReason();
        }
        // `getAdditionalContext()` sanitises (`<`/`>` → `&lt;`/`&gt;`) so a
        // hook can't inject XML structure into the summary prompt. Mirrors
        // every other call-site in this repo (toolHookTriggers, agent.ts,
        // client.ts) — keep it consistent.
        const merged = result?.getAdditionalContext();
        if (merged && merged.trim().length > 0) {
          // Cap like the user-text path: an unbounded hook payload would
          // otherwise bypass MAX_COMPRESS_INSTRUCTIONS_CHARS and inflate the
          // side-query prompt past a recoverable size.
          hookExtraInstructions = merged
            .trim()
            .slice(0, MAX_HOOK_INSTRUCTIONS_CHARS);
        }
      } catch (err) {
        if (hookSystem.isManaged()) throw err;
        config.getDebugLogger().warn(`PreCompact hook failed: ${err}`);
      }
    }
    if (hookBlockReason !== undefined) {
      // A manual compaction reports the hook's reason to whoever asked for
      // it; an automatic one is skipped without counting as a failure.
      if (compactTrigger === 'manual') {
        throw new Error(
          `Compaction was blocked by a PreCompact hook: ${hookBlockReason}`,
        );
      }
      config
        .getDebugLogger()
        .warn(`PreCompact hook blocked compaction: ${hookBlockReason}`);
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
          hookBlockReason,
        },
      };
    }

    // A tool result is still pending when automatic compaction runs before
    // sendMessageStream commits the current user turn to chat history. Include
    // it in the side-query so Anthropic-compatible providers see it immediately
    // after the preceding tool_use block.
    const pendingToolResult = opts.pendingUserMessage?.parts?.some(
      (part) => !!part.functionResponse,
    );
    // With no pending functionResponse to pair with it, a trailing
    // model[functionCall] (e.g. a restored ask_user_question preserved by
    // startChat) would put `model[functionCall] → user[directive]` on the
    // wire — the shape the API rejects. Strip it like the manual-trigger
    // strip below; the preserved call stays in chat history untouched.
    const lastCurated = curatedHistory[curatedHistory.length - 1];
    const sideQueryBase =
      !pendingToolResult &&
      lastCurated?.role === 'model' &&
      lastCurated.parts?.some((part) => !!part.functionCall)
        ? curatedHistory.slice(0, -1)
        : curatedHistory;
    const pendingHistory = pendingToolResult ? [opts.pendingUserMessage!] : [];
    // Keep raw pending input intact for replay and compression checkpoints.
    const visiblePendingHistory = config.getAutoMemoryContext?.()
      ? pendingHistory
      : withoutAutoMemorySnapshots(pendingHistory);
    const candidateTailStart =
      opts.requestPayloadTooLarge ||
      opts.repetitiveToolCalls ||
      triggerReason === 'image_overflow'
        ? undefined
        : findRetainedCompactionTail(curatedHistory, visiblePendingHistory[0]);
    const candidateTail =
      candidateTailStart === undefined
        ? []
        : curatedHistory.slice(candidateTailStart);
    const history = candidateTail.length > 0 ? chat.getHistoryShallow() : [];
    const responseIndex = history.findLastIndex(
      (entry) => entry.role === 'model',
    );
    // Coalesced user entries can lose a following prompt's identity.
    const tailMatches =
      responseIndex >= 0 &&
      isDeepStrictEqual(history.slice(responseIndex), candidateTail);
    let retainedPromptId = candidateTail[0]
      ? getApiHistoryPromptId(candidateTail[0])
      : undefined;
    if (candidateTail.length > 0 && !retainedPromptId) {
      // Curation coalesces adjacent user entries and can lose the newer
      // prompt identity. Resolve ownership from the raw history instead.
      const responseMatches =
        tailMatches && history[responseIndex - 1]?.role !== 'model';
      for (
        let index = responseMatches ? responseIndex - 1 : -1;
        index >= 0;
        index--
      ) {
        const entry = history[index];
        retainedPromptId = getApiHistoryPromptId(entry);
        if (
          retainedPromptId ||
          (entry.role === 'user' &&
            !entry.parts?.some((part) => part.functionResponse))
        ) {
          break;
        }
      }
    }
    // Bound the *whole* operation, including results not yet committed to
    // history. Never slice a tool call away from its result to fit a budget.
    const preserveTail =
      candidateTail.length > 0 &&
      tailMatches &&
      retainedPromptId !== undefined &&
      estimateContentTokens(
        [...candidateTail, ...visiblePendingHistory],
        slimmingConfig.imageTokenEstimate,
      ) <= Math.min(COMPACT_MAX_OUTPUT_TOKENS, contextLimit / 5);
    const retainedTail = preserveTail ? candidateTail : [];
    if (preserveTail) markApiHistoryPrompt(retainedTail[0], retainedPromptId);
    const originalHistoryTokenCount =
      originalTokenCount +
      (preserveTail ? (opts.unaccountedOutputTokens ?? 0) : 0);
    const historyToSummarize = preserveTail
      ? curatedHistory.slice(0, candidateTailStart)
      : [...sideQueryBase, ...visiblePendingHistory];
    const sideQueryHistory = withoutCompactionTranscriptHint(
      historyToSummarize,
      { forSummarization: true },
    );
    const summaryHistoryChanged = historyToSummarize !== sideQueryHistory;
    const pendingToolResultTokenCount = estimateContentTokens(
      visiblePendingHistory,
      slimmingConfig.imageTokenEstimate,
    );

    // Lazy: the cold fallback input is slimmed on demand. The original
    // history keeps its media: the shared request needs it for cache-prefix
    // identity, and the post-compact image restoration block reads it
    // afterwards.
    let coldToolCallsFolded = Boolean(opts.repetitiveToolCalls);
    let stripThoughtSignatures = false;
    const slimColdInput = (capText: boolean) =>
      slimCompactionInput(sideQueryHistory, undefined, {
        ...(capText
          ? { maxTextChars: PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP }
          : {}),
        stripUnsignedThoughts: true,
        stripThoughtSignatures,
        foldCompletedToolCalls: coldToolCallsFolded,
      });
    let coldInput: ReturnType<typeof slimCompactionInput> | undefined;
    const getColdInput = () =>
      (coldInput ??= slimColdInput(Boolean(opts.requestPayloadTooLarge)));

    // Hoist the system prompt so the guard can include it in the estimate.
    const systemInstruction = buildCompressionSystemPrompt(
      opts.customInstructions,
      hookExtraInstructions,
    );

    // Guard: if the compaction model's context window is too small for the
    // slimmed payload, fall back to the main model for this compression only.
    // Coalesce to the main model so an undefined getCompactionModel() (e.g.
    // validation failure) never leaks to the fast model via resolveDefaultModel.
    let effectiveCompactionModel =
      config.getCompactionModel?.() ?? config.getModel();
    let compactionWarning: string | undefined;
    // Shared estimate of the slimmed side-query payload (history + system
    // instruction), memoized and lazy: the cache-sharing path must not pay
    // for slimming. The compaction-model guard adds the output reserve as
    // its third term; the budget clamp adds the directive — keeping the
    // leading terms in one place so the two checks cannot drift.
    let cachedColdInputEstimate: number | undefined;
    const getColdInputEstimate = () =>
      (cachedColdInputEstimate ??=
        estimateContentTokens(
          getColdInput().slimmedHistory,
          slimmingConfig.imageTokenEstimate,
        ) + Math.ceil(systemInstruction.length / CHARS_PER_TOKEN));
    // Window of a distinct compaction model this guard keeps for the
    // side-query (issue #7960). Left unset when the side-query runs on the
    // main model, whose window `budgetWindow` then comes from below.
    let compactionModelWindow: number | undefined;
    // Staged (chunked) compaction plan: the slimmed side-query history split
    // into a small verbatim tail of recent turns and chunks of whole turns
    // before it, each condensed to notes on the receiving model. Planned only
    // where a one-pass request would not fit `window` (#21805); sessions that
    // fit keep the one-pass path.
    let compactionChunkPlan: ChunkedCompactionPlan | undefined;
    let compactionChunkWindow = 0;
    const notesSystemInstruction = buildChunkNotesSystemPrompt(
      opts.customInstructions,
      hookExtraInstructions,
    );
    const planChunksFor = (window: number) =>
      planChunkedCompaction(getColdInput().slimmedHistory, {
        window,
        chunkTokensSetting: tuning.chunkTokens,
        notesSystemTokens: Math.ceil(
          notesSystemInstruction.length / CHARS_PER_TOKEN,
        ),
        safetyMargin: COMPACTION_BUDGET_SAFETY_MARGIN,
        imageTokenEstimate: slimmingConfig.imageTokenEstimate,
      });
    // Which route a selector is actually sent on — the same predicate
    // `resolveForModel`'s early return applies on the send layer.
    const onMainRoute = (selector: string) =>
      isMainRouteSelector(selector, config);
    // Only check the window when the side-query is not on the main route —
    // warning about the main model being "too small" is confusing when no
    // compaction model was explicitly configured, and an equivalent
    // picker-saved selector (provider-qualified or endpoint-pinned) IS the
    // main route: the shared path posts the history unslimmed, so the guard
    // must not pay for the slimming estimate either.
    if (!onMainRoute(effectiveCompactionModel)) {
      // getCompactionModel() may carry the picker's endpoint pin as
      // `authType:id\0<declaredBaseUrl>` (#12760); measure the window of the
      // entry the request is actually routed to, not the first same-id row.
      // The suffix is the *declared* baseUrl, so compare `registryBaseUrl`,
      // not the effective `baseUrl` the registry fills with a default.
      const [compactionSelector, compactionEndpoint] =
        effectiveCompactionModel.split('\0');
      const resolved = resolveModelId(compactionSelector);
      if (resolved) {
        const models = resolved.authType
          ? config.getAllConfiguredModels([resolved.authType])
          : config.getAllConfiguredModels();
        const sameId = models.filter((m) => m.id === resolved.modelId);
        const entry =
          (compactionEndpoint
            ? sameId.find((m) => m.registryBaseUrl === compactionEndpoint)
            : undefined) ?? sameId[0];
        const window = entry?.contextWindowSize;
        // Include the system prompt and the output reserve: providers check
        // prompt + max_tokens <= window, so all three terms count.
        const slimmedTokenEstimate =
          getColdInputEstimate() + COMPACT_MAX_OUTPUT_TOKENS;
        const tooSmall =
          window !== undefined && window > 0 && slimmedTokenEstimate > window;
        compactionChunkPlan = tooSmall ? planChunksFor(window) : undefined;
        if (tooSmall && compactionChunkPlan) {
          // Staged compaction keeps the compaction model even though the
          // whole history does not fit its window: that is what it is for.
          compactionModelWindow = window;
          compactionChunkWindow = window;
          config
            .getDebugLogger()
            .debug(
              `[chat-compression] staged compaction on "${resolved.modelId}": ` +
                `${compactionChunkPlan.chunks.length} chunk(s) of <= ` +
                `${compactionChunkPlan.chunkTokens} tokens + ` +
                `${compactionChunkPlan.tail.length} verbatim tail turn(s) ` +
                `(history ~${getColdInputEstimate()} tokens, window ${window})`,
            );
        } else if (tooSmall) {
          compactionWarning =
            `Compaction model "${resolved.modelId}" context window ` +
            `(${window.toLocaleString()} tokens) is too small for the current ` +
            `payload (~${slimmedTokenEstimate.toLocaleString()} tokens); ` +
            `using the main model for this compression.`;
          config
            .getDebugLogger()
            .warn(`[chat-compression] ${compactionWarning}`);
          effectiveCompactionModel = config.getModel();
        } else if (window && window > 0) {
          compactionModelWindow = window;
        }
      }
    }

    // Re-read after the guard so a window-forced downgrade to the main model
    // counts as the main route.
    const sideQueryOnMainRoute = onMainRoute(effectiveCompactionModel);
    // The provider the side-query is sent on, whose convention says whether
    // its output count already holds the reasoning. A selector that names no
    // provider resolves within the main one.
    const [compactionModelSelector, compactionModelEndpoint] =
      effectiveCompactionModel.split('\0');
    const compactionModelIdentity = sideQueryOnMainRoute
      ? undefined
      : resolveModelId(compactionModelSelector, buildModelIdContext(config));
    const compactionAuthType = sideQueryOnMainRoute
      ? contentGeneratorConfig.authType
      : (compactionModelIdentity?.authType ?? contentGeneratorConfig.authType);
    let compactionRetryErrorCodes = contentGeneratorConfig.retryErrorCodes;
    if (!sideQueryOnMainRoute && compactionAuthType) {
      compactionRetryErrorCodes =
        config.getResolvedModelConfig?.(
          compactionAuthType,
          compactionModelIdentity?.modelId ?? compactionModelSelector,
          compactionModelEndpoint,
        )?.generationConfig?.retryErrorCodes ?? compactionRetryErrorCodes;
    }
    // The server-reported ceiling is scoped to the route that reported it
    // (#13876): it is evidence about the endpoint and model the rejected
    // request targeted, and nothing more. A per-turn model override, or a
    // distinct compaction model, sends the side-query somewhere that number
    // never described, and clamping there floors the output budget at 1 —
    // which the truncation guard below then drops on every send, with `force`
    // bypassing the failure breaker, so the session can never compact.
    // `contextLimit` is inferred from the model id, precisely the number such
    // an error contradicts, so when the routes do match the lower of the two
    // governs reactive sizing (#13432). Scoped to the reactive sites only
    // (`budgetWindow`, `sharedRequestFits`); the proactive threshold gate above
    // kept running against the full inferred window. Only a bound the server
    // stated on the window may size one: its input-bound wording holds the
    // prompt to a limit `prompt + max_tokens` is allowed to exceed, and
    // applying it here floors the output budget at 1 for every slimmed
    // estimate that sits just under it, dropping the summary on every send
    // (#13876).
    const reactiveContextCeiling =
      opts.observedServerCeiling &&
      opts.observedServerCeilingKind !== 'input' &&
      sideQueryOnMainRoute &&
      (opts.requestRouteKey === undefined ||
        opts.requestRouteKey === config.getModelRouteIdentity())
        ? Math.min(contextLimit, opts.observedServerCeiling)
        : contextLimit;
    // Window the output budget clamps against: on the main route it is the
    // main model's window, capped at any server-reported ceiling (#13432) — a
    // registry entry resolved for that same model on that same route is the
    // same window. When the side-query is routed elsewhere, the receiving
    // model's own window governs (#7960).
    const budgetWindow = sideQueryOnMainRoute
      ? reactiveContextCeiling
      : (compactionModelWindow ?? contextLimit);

    const abortSignal = signal ?? new AbortController().signal;
    abortSignal.throwIfAborted();
    // The output budget runColdCompression requests: the fixed ceiling
    // clamped to the receiving model's remaining window (issue #7960).
    // Hoisted because the truncation guard below compares the reported
    // output count against it.
    let coldOutputBudget = COMPACT_MAX_OUTPUT_TOKENS;
    // The window that request was sized against, which the snapshot check
    // below compares its reported usage with.
    let coldWindow = budgetWindow;
    // Set once the cold request is reduced to fit: its usage then no longer
    // describes the history it replaces.
    let coldInputReduced = false;
    const fixedColdTokens =
      Math.ceil(systemInstruction.length / CHARS_PER_TOKEN) +
      Math.ceil(COMPRESSION_REQUEST_DIRECTIVE.length / CHARS_PER_TOKEN);
    const estimateColdRequest = (history: Content[]) =>
      estimateContentTokens(history, slimmingConfig.imageTokenEstimate) +
      fixedColdTokens;
    // Clamp the output budget to the receiving model's remaining window so
    // `prompt + max_tokens <= window` holds even on small-window
    // deployments (issue #7960). A retry carries the budget it was sized with.
    const initialSizing: ColdRequestSizing = { window: budgetWindow };
    const coldBudgetFor = (
      history: Content[],
      sizing: ColdRequestSizing = initialSizing,
    ) =>
      sizing.outputTokens ??
      computeCompactionOutputBudget(
        estimateColdRequest(history),
        sizing.window,
      );
    // The request reduced to fit (#9455): every text part, tool output,
    // tool-call argument and message alike, is cut to the payload-overflow
    // cap (#10380), and no turn is dropped.
    const reduceColdInput = (): Content[] =>
      opts.requestPayloadTooLarge && !coldToolCallsFolded
        ? getColdInput().slimmedHistory
        : slimColdInput(true).slimmedHistory;
    // A context-length rejection means the estimate ran low for this request.
    // The one retry is sized from the local estimate alone. The rejection's
    // prose is read only for a window it states, which can only make the
    // retry smaller: a self-hosted server's window can be below the one
    // configured. A provider's count of the rejected prompt is not read: its
    // wordings differ by provider, one error can carry several attempts, and
    // a misread count sized the retry wrongly (#15936 round 5). The retry is
    // the reduced request, or the rejected one when the reduction cuts
    // nothing, with an output budget held to the reserve, since the estimate
    // that sized the rejected request has just run low. It is sent when it
    // asks for less than the rejected request and its estimate leaves room
    // in the window, the test the first send passes.
    const shrinkAfterOverflow = (
      error: unknown,
      rejected: Content[],
    ): OverflowRetry => {
      if (!isContextLengthExceededError(error)) return { kind: 'none' };
      const window = Math.min(budgetWindow, ...statedContextWindows(error));
      const reduced = reduceColdInput();
      const inputShrinks =
        estimateColdRequest(reduced) < estimateColdRequest(rejected);
      const history = inputShrinks ? reduced : rejected;
      const room =
        window - estimateColdRequest(history) - COMPACTION_BUDGET_SAFETY_MARGIN;
      const outputTokens = Math.min(compactionOutputReserve(window), room);
      if (room < 1 || (!inputShrinks && outputTokens >= coldOutputBudget)) {
        return { kind: 'too-large' };
      }
      return { kind: 'retry', history, sizing: { window, outputTokens } };
    };
    const compactionErrorContext: RetryErrorClassificationContext = {
      authType: compactionAuthType,
      ...(compactionRetryErrorCodes
        ? { extraRetryErrorCodes: compactionRetryErrorCodes }
        : {}),
    };
    const compactionMaxAttempts =
      compactTrigger === 'manual' ? MANUAL_COMPACTION_MAX_ATTEMPTS : 1;
    const sharedMaxAttempts = Math.max(1, compactionMaxAttempts - 1);
    let cacheSharingAttempted = false;
    const runColdCompression = (
      history: Content[],
      sizing: ColdRequestSizing,
    ) => {
      coldOutputBudget = coldBudgetFor(history, sizing);
      coldWindow = sizing.window;
      if (coldOutputBudget < COMPACT_MAX_OUTPUT_TOKENS) {
        config
          .getDebugLogger()
          .debug(
            `[chat-compression] output budget clamped to ${coldOutputBudget} ` +
              `(estimated input ${estimateColdRequest(history)}, ` +
              `effectiveWindow ${sizing.window}, ` +
              `ceiling ${opts.observedServerCeiling ?? 'none'})`,
          );
      }
      return runSideQuery(config, {
        purpose: 'chat-compression',
        skipOutputLanguagePreference: true,
        model: effectiveCompactionModel,
        // Compression uses the compaction model (config.getCompactionModel?.()) to reduce cost.
        // Falls back to the main model if not set or if the payload exceeds the
        // compaction model's context window.
        // See https://github.com/QwenLM/qwen-code/issues/5956
        // Stream so a slow compression inference keeps the HTTP connection alive.
        // Non-streaming returns no bytes until the whole summary is generated, so
        // behind a BFF gateway with a short `proxy_read_timeout` a long inference
        // is killed with a 504 (surfaced as a 422) mid-compression, breaking the
        // session. See https://github.com/QwenLM/qwen-code/issues/5861.
        stream: true,
        // The next request starts from the summary, so a cache marker on this
        // conversation would only pay to write the whole prompt.
        promptCacheSystemOnly: true,
        // Each automatic request has one attempt, including the cold fallback.
        // Manual /compress splits its bounded budget across cache-sharing and
        // the cold fallback so the total never exceeds the manual limit.
        maxAttempts: cacheSharingAttempted ? 1 : compactionMaxAttempts,
        boundedRetries: true,
        systemInstruction,
        contents: [
          ...history,
          {
            role: 'user',
            parts: [
              {
                text: COMPRESSION_REQUEST_DIRECTIVE,
              },
            ],
          },
        ],
        // Compression output is bounded by the window-clamped budget to
        // guarantee a predictable reserve across providers and keep
        // `prompt + max_tokens <= window` valid on small-window deployments
        // (see docs/design/auto-compaction-threshold-redesign.md, issue
        // #7960). Thinking is disabled because per-provider thinking-budget
        // semantics are inconsistent (Anthropic/OpenAI count it separately,
        // Gemini varies by model).
        config: {
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: coldOutputBudget,
        },
        abortSignal,
        promptId,
      });
    };

    // Staged compaction: notes for every chunk, then the usual state snapshot
    // from those notes plus the small verbatim tail of recent turns, sized
    // against `window`. Returns undefined, without sending the snapshot, when
    // the notes turn out too large for it to leave the minimum summary room;
    // the caller then continues on the one-pass path. Nothing is applied
    // until the snapshot passes the same checks as a one-pass summary, so a
    // failed or cancelled stage leaves the history untouched.
    let stagedAttempted = false;
    let usedChunkedCompaction = false;
    const runChunkedCompression = async (
      plan: ChunkedCompactionPlan,
      window: number,
    ): Promise<GenerateTextResult | undefined> => {
      const { notes, inputTokens } = await writeChunkNotes(config, {
        chunks: plan.chunks,
        model: effectiveCompactionModel,
        systemInstruction: notesSystemInstruction,
        abortSignal,
        promptId,
        estimateOutputTokens: (text) =>
          estimateSummaryOutputTokens(text, slimmingConfig.imageTokenEstimate),
      });
      abortSignal.throwIfAborted();
      const snapshotHistory = buildChunkedSnapshotHistory(notes, plan.tail);
      const sizing: ColdRequestSizing = { window };
      if (
        coldBudgetFor(snapshotHistory, sizing) <
        minCompactionOutputTokens(window)
      ) {
        config
          .getDebugLogger()
          .warn(
            `[chat-compression] staged compaction notes are too large for the ` +
              `snapshot request (estimated input ` +
              `${estimateColdRequest(snapshotHistory)}, window ${window}); ` +
              `continuing on the one-pass path.`,
          );
        return undefined;
      }
      coldOutputBudget = coldBudgetFor(snapshotHistory, sizing);
      coldWindow = window;
      const snapshot = await runSideQuery(config, {
        purpose: 'chat-compression',
        skipOutputLanguagePreference: true,
        model: effectiveCompactionModel,
        stream: true,
        promptCacheSystemOnly: true,
        maxAttempts: compactionMaxAttempts,
        boundedRetries: true,
        systemInstruction,
        contents: [
          ...snapshotHistory,
          { role: 'user', parts: [{ text: COMPRESSION_REQUEST_DIRECTIVE }] },
        ],
        config: {
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: coldOutputBudget,
        },
        abortSignal,
        promptId,
      });
      usedChunkedCompaction = true;
      config
        .getDebugLogger()
        .debug(
          `[chat-compression] staged compaction: ${plan.chunks.length} notes ` +
            `pass(es) (${inputTokens} input tokens) + snapshot ` +
            `(${snapshot.usage?.promptTokenCount ?? '?'} input tokens)`,
        );
      return snapshot;
    };
    // Runs a staged plan and maps a failed stage to the result to return; a
    // cancellation propagates. `summary` is undefined when the one-pass path
    // should continue: the notes are too large for the snapshot request, or a
    // stage was rejected for a reason that path recovers from by cutting text
    // or folding tool calls.
    const runStagedOrFail = async (
      plan: ChunkedCompactionPlan,
      window: number,
    ): Promise<{
      summary?: GenerateTextResult;
      failed?: { newHistory: null; info: ChatCompressionInfo };
    }> => {
      abortSignal.throwIfAborted();
      stagedAttempted = true;
      try {
        return { summary: await runChunkedCompression(plan, window) };
      } catch (error) {
        if (abortSignal.aborted) throw error;
        if (
          isContextLengthExceededError(error) ||
          getRepetitiveToolCallsErrorInfo(error).isRepetitiveToolCalls
        ) {
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] staged compaction request rejected; ` +
                `continuing on the one-pass path: ${String(error)}`,
            );
          return {};
        }
        const stageError = error instanceof ChunkedCompactionStageError;
        const apiErrorDetail = stageError
          ? undefined
          : formatCompressionApiErrorDetail(error, compactionErrorContext);
        config
          .getDebugLogger()
          .warn(
            stageError
              ? `[chat-compression] ${(error as Error).message}`
              : `[chat-compression] chunked compaction side-query failed: ${String(error)}`,
          );
        return {
          failed: {
            newHistory: null,
            info: {
              originalTokenCount: originalHistoryTokenCount,
              newTokenCount: originalHistoryTokenCount,
              compressionStatus: stageError
                ? CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY
                : CompressionStatus.COMPRESSION_FAILED_API_ERROR,
              ...(apiErrorDetail !== undefined ? { apiErrorDetail } : {}),
            },
          },
        };
      }
    };

    let summaryResult: GenerateTextResult | undefined;
    let usedCacheSharing = false;
    const sharedRequestText =
      `${systemInstruction}\n\n` +
      'Do not call tools; tool execution is disabled for this request. ' +
      COMPRESSION_REQUEST_DIRECTIVE;
    const sharedPromptTokenCount =
      opts.precomputedEffectiveTokens ??
      originalTokenCount + (chat.getLastOutputTokenCount?.() ?? 0);
    const sharedDirectiveTokenCount = Math.ceil(
      sharedRequestText.length / CHARS_PER_TOKEN,
    );
    const providerSupportsCacheSharing =
      supportsCompressionCacheSharing(config);
    // The anchor must be provider-reported, not merely non-zero: an
    // estimate-derived count misses the ~15-20K system/tools overhead the
    // shared request actually carries, so `sharedRequestFits` could approve
    // a request that overflows the window. Estimate-only sessions stay on
    // the cold path until provider usage arrives.
    const hasProviderTokenCount =
      (chat.getLastPromptTokenCount?.() ?? 0) > 0 &&
      chat.isLastPromptTokenCountEstimated?.() !== true;
    // Sized against the server-reported ceiling when there is one: the shared
    // request re-posts the UNSLIMMED history to the endpoint that just
    // rejected it, so the inferred window is not the limit that matters
    // (#13432).
    const sharedRequestFits =
      sharedPromptTokenCount +
        sharedDirectiveTokenCount +
        COMPACT_MAX_OUTPUT_TOKENS <=
      reactiveContextCeiling;
    const canShareCache =
      sideQueryOnMainRoute &&
      providerSupportsCacheSharing &&
      hasProviderTokenCount &&
      sharedRequestFits &&
      // Removing runtime instructions changes this request's warmed prefix.
      !summaryHistoryChanged &&
      // The shared request is built from the UNSLIMMED history. A
      // payload-overflow compaction exists because that exact payload was
      // just rejected at the gateway's byte limit — re-uploading it would
      // 413 again (logging a misleading cache-sharing failure) before the
      // slimmed cold path recovers anyway. Keep 413 recoveries on the
      // slimmed cold path exclusively (#10380).
      !opts.requestPayloadTooLarge &&
      !opts.repetitiveToolCalls;
    if (!canShareCache) {
      const reason = !sideQueryOnMainRoute
        ? 'distinct compaction model'
        : !providerSupportsCacheSharing
          ? 'provider does not support cache sharing'
          : !hasProviderTokenCount
            ? 'no provider-reported token-count anchor'
            : !sharedRequestFits
              ? `shared request exceeds the effective context limit: ` +
                `prompt=${sharedPromptTokenCount}, ` +
                `directive=${sharedDirectiveTokenCount}, reserve=${COMPACT_MAX_OUTPUT_TOKENS}, ` +
                `effectiveLimit=${reactiveContextCeiling}, window=${contextLimit}, ` +
                `ceiling=${opts.observedServerCeiling ?? 'none'}`
              : summaryHistoryChanged
                ? 'removed runtime instructions from the warmed prefix'
                : opts.repetitiveToolCalls
                  ? 'repetitive-tool-calls recovery ships the folded cold path only'
                  : 'payload-overflow recovery ships the slimmed cold path only';
      debugLogger.debug(`[compaction] skipping cache sharing: ${reason}`);
    }
    if (canShareCache) {
      cacheSharingAttempted = true;
      try {
        const generationConfig = {
          ...chat.getGenerationConfig(),
          ...opts.requestGenerationConfig,
        };
        const mainSystemInstruction = generationConfig.systemInstruction;
        delete generationConfig.systemInstruction;
        delete generationConfig.abortSignal;
        const authType = config.getContentGeneratorConfig().authType;
        const sharedResult = await config.getBaseLlmClient().generateText({
          contents: [
            // A copy, reordered the same way the main request reorders its
            // entries: the shared payload exists to reuse the prefix the main
            // request just warmed. The cold path and the post-compact image
            // restore keep reading the stored order of `sideQueryHistory`.
            ...movePromptContextAheadOfUserText(sideQueryHistory),
            {
              role: 'user',
              parts: [
                {
                  text: sharedRequestText,
                },
              ],
            },
          ],
          model: effectiveCompactionModel,
          systemInstruction: mainSystemInstruction,
          config: {
            ...generationConfig,
            ...(authType === AuthType.USE_ANTHROPIC
              ? {
                  thinkingConfig: {
                    ...generationConfig.thinkingConfig,
                    // Manual Anthropic thinking requires budget_tokens to be
                    // strictly below max_tokens. Preserve thinking for cache
                    // compatibility while keeping this bounded request valid.
                    thinkingBudget: COMPACT_MAX_OUTPUT_TOKENS - 1,
                  },
                }
              : authType === AuthType.USE_GEMINI ||
                  authType === AuthType.USE_VERTEX_AI ||
                  isQwenFamilyWireModel(contentGeneratorConfig.model)
                ? {
                    thinkingConfig: {
                      ...generationConfig.thinkingConfig,
                      includeThoughts: false,
                    },
                  }
                : {}),
            maxOutputTokens: COMPACT_MAX_OUTPUT_TOKENS,
          },
          abortSignal,
          promptId,
          stream: true,
          maxAttempts: sharedMaxAttempts,
          boundedRetries: true,
          promptCacheSharing: true,
        });
        if (!sharedResult.hadToolCall && hasStateSnapshot(sharedResult.text)) {
          summaryResult = sharedResult;
          usedCacheSharing = true;
          config
            .getDebugLogger()
            .debug(
              `[chat-compression] cache-sharing request succeeded; ` +
                `cachedContentTokenCount=` +
                `${sharedResult.usage?.cachedContentTokenCount ?? 0}`,
            );
        } else {
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] cache-sharing response was unusable ` +
                `(${sharedResult.hadToolCall ? 'tool call' : 'invalid state snapshot'}); ` +
                `falling back to the dedicated summarizer.`,
            );
        }
      } catch (error) {
        if (abortSignal.aborted) throw error;
        if (getRepetitiveToolCallsErrorInfo(error).isRepetitiveToolCalls) {
          coldToolCallsFolded = true;
          coldInput = undefined;
        }
        if (
          compactionMaxAttempts <= 1 &&
          !isContextLengthExceededError(error) &&
          // A cold summary changes the rejected payload. Do not retry throttling.
          classifyCompactionError(error, compactionErrorContext).statusCode !==
            400
        ) {
          const apiErrorDetail = formatCompressionApiErrorDetail(
            error,
            compactionErrorContext,
          );
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] cache-sharing request failed; single-attempt ` +
                `compression will not fall back to a second request: ${String(error)}`,
            );
          return {
            newHistory: null,
            info: {
              originalTokenCount: originalHistoryTokenCount,
              newTokenCount: originalHistoryTokenCount,
              compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
              ...(apiErrorDetail !== undefined ? { apiErrorDetail } : {}),
            },
          };
        }
        config
          .getDebugLogger()
          .warn(
            `[chat-compression] cache-sharing request failed; falling back ` +
              `to the dedicated summarizer: ${String(error)}`,
          );
      }
    }

    const computeReportedOutputSpent = (
      usage:
        | {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
            totalTokenCount?: number;
          }
        | undefined,
    ): number | undefined => {
      const prompt = usage?.promptTokenCount;
      const reportedCandidates = usage?.candidatesTokenCount;
      const thoughts = Math.max(0, usage?.thoughtsTokenCount ?? 0);
      if (
        typeof reportedCandidates === 'number' &&
        typeof prompt === 'number'
      ) {
        return Math.max(
          outputTokenCount(
            {
              input: prompt,
              output: reportedCandidates,
              thoughts,
              total: usage?.totalTokenCount ?? 0,
            },
            compactionAuthType,
          ),
          thoughts,
        );
      }
      if (
        typeof usage?.totalTokenCount === 'number' &&
        typeof prompt === 'number'
      ) {
        return Math.max(0, usage.totalTokenCount - prompt);
      }
      if (typeof reportedCandidates === 'number') {
        return outputIncludesThoughts(compactionAuthType)
          ? Math.max(reportedCandidates, thoughts)
          : reportedCandidates + thoughts;
      }
      if (typeof usage?.thoughtsTokenCount === 'number') {
        return thoughts;
      }
      return undefined;
    };

    if (!summaryResult) {
      // DeepSeek Messages drops thinking with includeThoughts:false. A prior
      // window check may have cached input for a different summary route.
      const reasoningConfig = {
        ...contentGeneratorConfig,
        authType: contentGeneratorConfig.authType ?? AuthType.USE_ANTHROPIC,
        baseUrl: resolveEffectiveBaseUrl(contentGeneratorConfig),
      };
      if (
        sideQueryOnMainRoute &&
        compactionAuthType === AuthType.USE_ANTHROPIC &&
        isDeepSeekAnthropicRoute(
          reasoningConfig,
          resolveReasoningForModel(config, reasoningConfig)?.profile,
        )
      ) {
        stripThoughtSignatures = true;
        coldInput = undefined;
      }
    }

    // A one-pass request that would leave the summary less than the minimum
    // room is condensed in stages before anything is cut (#21805): the
    // reduction below truncates every text part, so it only runs when no
    // staged plan fits this window. The compaction-model guard above may
    // already have planned on the compaction model's window.
    if (
      !summaryResult &&
      !compactionChunkPlan &&
      coldBudgetFor(getColdInput().slimmedHistory) <
        minCompactionOutputTokens(budgetWindow)
    ) {
      compactionChunkPlan = planChunksFor(budgetWindow);
      compactionChunkWindow = budgetWindow;
      if (compactionChunkPlan) {
        config
          .getDebugLogger()
          .debug(
            `[chat-compression] staged compaction: ` +
              `${compactionChunkPlan.chunks.length} chunk(s) of <= ` +
              `${compactionChunkPlan.chunkTokens} tokens + ` +
              `${compactionChunkPlan.tail.length} verbatim tail turn(s) ` +
              `(history ~${getColdInputEstimate()} tokens, window ${budgetWindow})`,
          );
      }
    }
    if (!summaryResult && compactionChunkPlan) {
      const staged = await runStagedOrFail(
        compactionChunkPlan,
        compactionChunkWindow,
      );
      if (staged.failed) return staged.failed;
      summaryResult = staged.summary;
    }
    if (!summaryResult) {
      abortSignal.throwIfAborted();
      const slim = getColdInput();
      if (
        slim.stats.imagesStripped > 0 ||
        slim.stats.documentsStripped > 0 ||
        slim.stats.textPartsTruncated > 0 ||
        slim.stats.thoughtsStripped > 0 ||
        slim.stats.thoughtSignaturesStripped > 0 ||
        slim.stats.foldedToolCalls > 0
      ) {
        config
          .getDebugLogger()
          .debug(
            `[chat-compression] slimmed ${slim.stats.imagesStripped} image(s), ` +
              `${slim.stats.documentsStripped} document(s), stripped ` +
              `${slim.stats.thoughtsStripped} thought part(s) and ` +
              `${slim.stats.thoughtSignaturesStripped} thought signature(s), ` +
              `folded ${slim.stats.foldedToolCalls} completed tool call(s), and ` +
              `truncated ${slim.stats.textPartsTruncated} text part(s) in ` +
              `side-query payload`,
          );
      }
      if (
        slim.stats.thoughtsStripped > 0 ||
        slim.stats.thoughtSignaturesStripped > 0 ||
        slim.stats.foldedToolCalls > 0
      ) {
        coldInputReduced = true;
      }
      let coldTextReduced = Boolean(opts.requestPayloadTooLarge);
      let coldHistory = slim.slimmedHistory;
      let coldSizing = initialSizing;
      // A request that leaves its summary less than the minimum is reduced
      // first. Only one whose input then leaves no output room at all is not
      // sent: one that fits is sent with the room left, as before the
      // minimum, and a summary cut off for lack of room is dropped by the
      // truncation checks below (#15936 R3-7). When no part is long enough
      // to cut, the reduction changes nothing and the usage still describes
      // the history it replaces.
      if (
        coldBudgetFor(coldHistory) < minCompactionOutputTokens(budgetWindow)
      ) {
        const reduced = reduceColdInput();
        coldTextReduced = true;
        if (estimateColdRequest(reduced) < estimateColdRequest(coldHistory)) {
          coldInputReduced = true;
          coldHistory = reduced;
        }
        if (
          budgetWindow -
            estimateColdRequest(coldHistory) -
            COMPACTION_BUDGET_SAFETY_MARGIN <
          1
        ) {
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] compression request does not fit the ` +
                `context window even after reduction (estimated input ` +
                `${estimateColdRequest(coldHistory)}, effectiveWindow ` +
                `${budgetWindow}); not sending it.`,
            );
          return {
            newHistory: null,
            info: {
              originalTokenCount: originalHistoryTokenCount,
              newTokenCount: originalHistoryTokenCount,
              compressionStatus:
                CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
            },
          };
        }
      }
      for (let attempt = 0; summaryResult === undefined; attempt++) {
        try {
          summaryResult = await runColdCompression(coldHistory, coldSizing);
        } catch (error) {
          if (abortSignal.aborted) throw error;
          if (
            !coldToolCallsFolded &&
            getRepetitiveToolCallsErrorInfo(error).isRepetitiveToolCalls
          ) {
            coldToolCallsFolded = true;
            const folded = slimColdInput(coldTextReduced);
            if (folded.stats.foldedToolCalls > 0) {
              config
                .getDebugLogger()
                .warn(
                  `[chat-compression] compression side-query rejected for ` +
                    `repetitive tool calls; retrying once with ` +
                    `${folded.stats.foldedToolCalls} folded completed tool ` +
                    `call(s): ${String(error)}`,
                );
              coldInputReduced = true;
              coldHistory = folded.slimmedHistory;
              coldSizing = initialSizing;
              continue;
            }
          }
          // The estimate ran low for this history (dense logs, numbers or
          // non-Latin text count more tokens per character than it assumes).
          // Stage it before cutting every text part, when no staged attempt
          // ran yet: chunks of at most half the window leave the notes
          // requests room for an estimate that low.
          if (
            attempt === 0 &&
            !stagedAttempted &&
            isContextLengthExceededError(error)
          ) {
            const window = Math.min(
              budgetWindow,
              ...statedContextWindows(error),
            );
            const plan = planChunksFor(window);
            if (plan && plan.chunks.length > 1) {
              config
                .getDebugLogger()
                .warn(
                  `[chat-compression] compression side-query exceeded the ` +
                    `context window; retrying once in stages ` +
                    `(${plan.chunks.length} chunk(s) of <= ` +
                    `${plan.chunkTokens} tokens, window ${window}): ` +
                    String(error),
                );
              const staged = await runStagedOrFail(plan, window);
              if (staged.failed) return staged.failed;
              if (staged.summary) {
                summaryResult = staged.summary;
                continue;
              }
            }
          }
          const retry: OverflowRetry =
            attempt === 0
              ? shrinkAfterOverflow(error, coldHistory)
              : isContextLengthExceededError(error)
                ? { kind: 'too-large' }
                : { kind: 'none' };
          if (retry.kind !== 'retry') {
            const tooLarge = retry.kind === 'too-large';
            const apiErrorDetail = tooLarge
              ? undefined
              : formatCompressionApiErrorDetail(error, compactionErrorContext);
            config
              .getDebugLogger()
              .warn(
                tooLarge
                  ? `[chat-compression] compression side-query exceeded the ` +
                      `context window and no smaller request fits it; not ` +
                      `retrying: ${String(error)}`
                  : `[chat-compression] compression side-query failed: ${String(error)}`,
              );
            return {
              newHistory: null,
              info: {
                originalTokenCount: originalHistoryTokenCount,
                newTokenCount: originalHistoryTokenCount,
                compressionStatus: tooLarge
                  ? CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE
                  : CompressionStatus.COMPRESSION_FAILED_API_ERROR,
                ...(apiErrorDetail !== undefined ? { apiErrorDetail } : {}),
              },
            };
          }
          const sameInput = retry.history === coldHistory;
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] compression side-query exceeded the ` +
                `context window; retrying once with a smaller ` +
                `${sameInput ? 'output budget' : 'request'}: ${String(error)}`,
            );
          if (!sameInput) coldInputReduced = true;
          coldHistory = retry.history;
          coldSizing = retry.sizing;
          continue;
        }
        // When a clamped output budget was exhausted, the truncation guard
        // below drops the summary regardless of its visible shape (it keys off
        // the same reported spend >= budget). Retrying once with the reduced
        // input frees headroom up to the full output reserve instead of
        // deadlocking at the same clamped cap on every /compress attempt —
        // whether the cut landed in thinking, an unclosed <analysis>, a
        // started <state_snapshot>, or plain prose. `coldTextReduced` is set
        // when this fires, so it runs at most once; the budget-growth guard
        // below also blocks it after a same-input overflow retry, whose
        // smaller window leaves no extra room to free.
        if (
          !coldTextReduced &&
          coldOutputBudget < compactionOutputReserve(coldWindow)
        ) {
          const spent = computeReportedOutputSpent(summaryResult.usage);
          if (typeof spent === 'number' && spent >= coldOutputBudget) {
            const reduced = reduceColdInput();
            coldTextReduced = true;
            const reducedBudget = computeCompactionOutputBudget(
              estimateColdRequest(reduced),
              coldWindow,
            );
            if (
              estimateColdRequest(reduced) < estimateColdRequest(coldHistory) &&
              reducedBudget > coldOutputBudget
            ) {
              config
                .getDebugLogger()
                .warn(
                  `[chat-compression] clamped output budget (${coldOutputBudget}) ` +
                    `was exhausted before producing a summary; retrying once ` +
                    `with reduced input (budget ${reducedBudget}).`,
                );
              coldInputReduced = true;
              coldHistory = reduced;
              coldSizing = { window: coldWindow };
              summaryResult = undefined;
            }
          }
        }
      }
    }
    const summary = stripCompactionTranscriptHint(summaryResult.text ?? '');
    // Check the PROCESSED summary: postProcessSummary strips <analysis>
    // blocks, so a response that is ONLY <analysis>...</analysis> (no
    // <state_snapshot>) has a non-empty RAW body but strips to nothing. If
    // we gated on the raw body, compaction would "succeed" and the agent
    // would resume with `[Summary unavailable]` as its only context — total
    // amnesia with green metrics. Treat strip-to-empty as an empty summary
    // so it takes the COMPRESSION_FAILED_EMPTY_SUMMARY path (NOOP) instead.
    const isSummaryEmpty =
      !summary || stripAnalysisBlock(summary).trim().length === 0;
    const compressionUsageMetadata = summaryResult.usage;
    const compressionInputTokenCount =
      compressionUsageMetadata?.promptTokenCount;
    let compressionOutputTokenCount =
      compressionUsageMetadata?.candidatesTokenCount;
    // Local fallback estimates are NOT bounded by the requested budget (only
    // provider-reported counts are), so the guard below keys its threshold
    // to the count's provenance.
    let outputCountIsEstimated = false;
    if (
      compressionOutputTokenCount === undefined &&
      typeof compressionUsageMetadata?.totalTokenCount === 'number' &&
      typeof compressionInputTokenCount === 'number'
    ) {
      compressionOutputTokenCount = Math.max(
        0,
        compressionUsageMetadata.totalTokenCount - compressionInputTokenCount,
      );
    }
    if (compressionOutputTokenCount === undefined && !isSummaryEmpty) {
      outputCountIsEstimated = true;
      compressionOutputTokenCount = estimateSummaryOutputTokens(
        summary,
        slimmingConfig.imageTokenEstimate,
      );
      config
        .getDebugLogger()
        .warn(
          `[chat-compression] compression side-query omitted usage metadata; ` +
            `using local estimate for summary output token count ` +
            `(${compressionOutputTokenCount}).`,
        );
    }

    // Defensive guard: if the dedicated side-query hit the output budget it
    // actually requested, the summary is likely truncated mid-content and
    // unsafe to persist. Drop it and surface as a failure so the
    // consecutive-failure breaker counts it —
    // if the model consistently produces max-length summaries we want to stop
    // trying after MAX_CONSECUTIVE_FAILURES strikes rather than burn an API
    // call on every send. Reactive overflow still catches the catastrophic
    // case. See docs/design/auto-compaction-threshold-redesign.md risk #2.
    //
    // Provider-reported counts compare against coldOutputBudget, not the
    // fixed ceiling: since issue #7960's clamp the requested budget can sit
    // below COMPACT_MAX_OUTPUT_TOKENS, and output can never exceed what was
    // requested — comparing against the fixed ceiling would make this guard
    // unreachable on every clamped request.
    //
    // Local estimates instead keep the pre-clamp fixed-ceiling threshold:
    // unlike provider counts they can overshoot the budget purely from
    // estimator error (the ±30% variance the margin documents), so comparing
    // them against a clamped budget would convert that error into false
    // truncation verdicts for complete summaries. The fixed ceiling
    // preserves the pre-#7960 semantics for the usage-missing path. A
    // request can be sent with a budget below minCompactionOutputTokens when
    // the reduced input leaves only that much room (#15936 R3-7). A summary
    // cut short by it is still dropped: a provider count reaches the clamped
    // budget here, and a local estimate leaves the snapshot unclosed or
    // missing, which the well-formedness check below drops.
    //
    // TODO(finish_reason): the current `>= budget` check is a heuristic that
    // false-positives on legitimate summaries that happen to land exactly at
    // the budget. The proper signal is `finish_reason === 'length'` (OpenAI) /
    // `MAX_TOKENS` (Gemini), but `runSideQuery` doesn't surface it today.
    // Plumb it through and tighten this guard when that's available.
    //
    // Reasoning is spent from the same output budget. A provider that
    // reports it apart from the output count (Gemini) would otherwise show a
    // budget with room left after spending it on thinking, so it is counted,
    // once: where the output count already holds it, it is not added again.
    // This check and the room check below read the same count (#15936 R8-2,
    // R11-2).
    const reportedOutputSpent = computeReportedOutputSpent(
      compressionUsageMetadata,
    );
    const reportedOutputExhausted =
      typeof reportedOutputSpent === 'number' &&
      reportedOutputSpent >= coldOutputBudget;
    const outputSpentTokenCount = outputCountIsEstimated
      ? compressionOutputTokenCount
      : reportedOutputSpent;
    const truncationThreshold = outputCountIsEstimated
      ? COMPACT_MAX_OUTPUT_TOKENS
      : coldOutputBudget;
    if (
      !usedCacheSharing &&
      (reportedOutputExhausted ||
        (!isSummaryEmpty &&
          typeof outputSpentTokenCount === 'number' &&
          outputSpentTokenCount >= truncationThreshold))
    ) {
      const hitThreshold = reportedOutputExhausted
        ? coldOutputBudget
        : truncationThreshold;
      config
        .getDebugLogger()
        .warn(
          `[chat-compression] summary output reached the truncation ` +
            `threshold (${hitThreshold}); ` +
            `dropping potentially-truncated result. This counts as a ` +
            `compression failure for the per-chat circuit breaker.`,
        );
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          // Distinct from EMPTY_SUMMARY so telemetry / logs can tell a
          // prompt-quality failure (empty summary → tune prompt / splitter)
          // apart from a capacity failure (output cap hit → raise cap or
          // shrink splitter input). isCompressionFailureStatus() treats both
          // as failures so the persistence behaviour is unchanged. (R5.2)
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        },
      };
    }
    // The threshold comparison above cannot detect every cap-hit, so gate on
    // snapshot well-formedness too: a complete summary closes the
    // <state_snapshot> the directive asks for (the cache-sharing path gates
    // on the same check).
    // - A summary that opens <state_snapshot> and never closes it is kept
    //   only when the server's own prompt and output counts show the window
    //   had room left: then nothing cut it, a model can end without closing
    //   the tag, and dropping it would only trip the failure breaker.
    //   Otherwise it is dropped. A server can stop the output where its
    //   window ends instead of rejecting `prompt + max_tokens > window`
    //   (llama.cpp's server does); the count it reports then stays below the
    //   budget requested, out of the threshold's reach. When a count is
    //   missing (a reported prompt alone leaves the output a local
    //   estimate), nothing shows the window was not filled (#15936 R4-8).
    //   A summary without the tags is left alone here.
    // - When the budget was clamped and the count is a local estimate, output
    //   never exceeds the requested budget and the estimator tops out at
    //   ~1.5x actual tokens, so below ~2/3 of the ceiling the estimate can
    //   never reach the fixed threshold. That path also drops a summary
    //   without a closed snapshot.
    //   The room check reads the output count the threshold above read,
    //   reasoning included (#15936 R8-2).
    // - A summary that ends inside a tag was cut, whatever the usage says.
    const usageShowsRoom =
      !outputCountIsEstimated &&
      typeof compressionInputTokenCount === 'number' &&
      typeof outputSpentTokenCount === 'number' &&
      compressionInputTokenCount + outputSpentTokenCount <
        coldWindow - COMPACTION_BUDGET_SAFETY_MARGIN;
    const cutMidSnapshot =
      (!usageShowsRoom && hasUnclosedStateSnapshot(summary)) ||
      endsInsideSnapshotOpening(summary) ||
      endsInsideTag(summary);
    if (
      !usedCacheSharing &&
      !isSummaryEmpty &&
      (cutMidSnapshot ||
        (outputCountIsEstimated &&
          coldOutputBudget < COMPACT_MAX_OUTPUT_TOKENS &&
          !hasStateSnapshot(summary)))
    ) {
      config
        .getDebugLogger()
        .warn(
          cutMidSnapshot
            ? `[chat-compression] summary ends inside a tag, or opens ` +
                `<state_snapshot> without closing it while the reported ` +
                `usage does not show room left in the window; dropping ` +
                `truncated result. This counts as a ` +
                `compression failure for the per-chat circuit breaker.`
            : `[chat-compression] summary lacks a closed <state_snapshot> ` +
                `while the output budget was clamped (${coldOutputBudget}) ` +
                `and the output count is a local estimate; dropping ` +
                `potentially-truncated result. This counts as a compression ` +
                `failure for the per-chat circuit breaker.`,
        );
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        },
      };
    }

    let newTokenCount = originalHistoryTokenCount;
    let extraHistory: Content[] = [];
    let canCalculateNewTokenCount = false;
    let restorationTokenCount = 0;
    let retryOverhead = 0;

    if (!isSummaryEmpty) {
      const transcriptPath = await opts.getExistingTranscriptPath?.();
      const transcriptHint = transcriptPath
        ? buildCompactionTranscriptHint(transcriptPath)
        : undefined;
      // Manual /compress has no pending functionResponse, so a trailing
      // model+functionCall is an ORPHAN (e.g. an interrupted/cancelled tool
      // call). Preserving it emits model[functionCall] immediately followed
      // by the next user TEXT turn, which the API rejects (a functionCall
      // must be followed by its functionResponse). Strip it for manual;
      // auto-compaction keeps it because the pending functionResponse pairs
      // with it (trailingFunctionCallContent).
      const lastCurated = curatedHistory[curatedHistory.length - 1];
      const historyForCompose =
        retainedTail.length > 0
          ? sideQueryHistory
          : (compactTrigger === 'manual' || opts.repetitiveToolCalls) &&
              lastCurated?.role === 'model' &&
              lastCurated.parts?.some((p) => !!p.functionCall)
            ? curatedHistory.slice(0, -1)
            : curatedHistory;

      // Restore older context; the retained operation is appended below.
      try {
        extraHistory = await composePostCompactHistory(
          historyForCompose,
          summary,
          {
            workspaceRoot: config.getTargetDir(),
            transcriptHint,
            signal,
            // A payload-overflow compaction (#10380) exists because the
            // serialized request exceeded the gateway's BYTE limit while
            // staying under the token threshold. Restoration re-embeds
            // full-size image payloads and ~20KB file blocks that the
            // slimmed side-query never carried — re-inflating the rebuilt
            // retry request straight back over the same limit and defeating
            // the recovery. Suppress restoration attachments on this path;
            // the summary that just fit dominates the retried request.
            maxFiles:
              opts.requestPayloadTooLarge || opts.restoreRecentFiles === false
                ? 0
                : tuning.maxRecentFiles,
            maxImages: opts.requestPayloadTooLarge
              ? 0
              : Math.max(
                  0,
                  tuning.maxRecentImages -
                    countToolResponseImages(retainedTail),
                ),
            // Restore plan-mode reminder + running-subagent snapshot so the
            // post-compact agent does not lose either piece of mid-session
            // state. Both reduce to no-ops when the corresponding source is
            // empty.
            planModeActive: config.getApprovalMode?.() === ApprovalMode.PLAN,
            runningSubagents: collectActiveSubagents(config),
          },
        );
      } catch (err) {
        // The summary side-query already succeeded; only restoration
        // assembly (disk I/O, history walking) failed. Degrade to
        // summary + ack rather than letting the throw escape to
        // sendMessageStream — an uncaught error there crashes the active
        // turn AND bypasses the COMPRESSION_FAILED breaker. The summary
        // still reduces context, so this is a degraded success, not a
        // compression failure.
        config
          .getDebugLogger()
          .warn(`[chat-compression] composePostCompactHistory failed: ${err}`);
        // Fold a trailing model+functionCall into the ack so a pending
        // functionResponse (auto-compaction mid-tool-loop) keeps its matching
        // call — otherwise the next request has an orphaned functionResponse
        // → 400. (Manual orphans were already stripped above.) Folding into
        // the ack avoids a model→model adjacency.
        const trailingFc = historyForCompose[historyForCompose.length - 1];
        const fcParts =
          trailingFc?.role === 'model'
            ? (trailingFc.parts ?? []).filter((p) => !!p.functionCall)
            : [];
        // Re-apply the SAME plan-mode + subagent reminders the normal path
        // injects. These builders are pure (no disk I/O / history walking),
        // so the failure that took out composePostCompactHistory can't take
        // them out too — and dropping them here would silently lose plan-mode
        // enforcement and the subagent roster on the degraded path.
        const reminderParts = buildStateReminderParts({
          planModeActive: config.getApprovalMode?.() === ApprovalMode.PLAN,
          runningSubagents: collectActiveSubagents(config),
        });
        extraHistory = [
          {
            role: 'user',
            parts: [
              { text: postProcessSummary(summary, transcriptHint) },
              ...reminderParts,
            ],
          },
          {
            role: 'model',
            parts: [
              { text: 'Got it. Thanks for the additional context!' },
              ...fcParts,
            ],
          },
        ];
      }

      restorationTokenCount = estimateContentTokens(
        extraHistory.slice(2),
        slimmingConfig.imageTokenEstimate,
      );
      if (transcriptHint) {
        restorationTokenCount += Math.ceil(
          (transcriptHint.length + 2) / CHARS_PER_TOKEN,
        );
      }
      if (retainedTail.length > 0) {
        const temporalReminder = RETAINED_COMPACTION_TAIL_REMINDER;
        restorationTokenCount += Math.ceil(
          temporalReminder.length / CHARS_PER_TOKEN,
        );
        // Keep the canonical summary/ack prefix for rewind and restoration.
        // A user bridge separates the ack from the original model response.
        extraHistory = [
          extraHistory[0],
          extraHistory[1],
          {
            role: 'user',
            parts: [
              ...extraHistory
                .slice(2)
                .flatMap((entry) =>
                  entry.role === 'user' ? (entry.parts ?? []) : [],
                ),
              { text: temporalReminder },
            ],
          },
          ...retainedTail,
        ];
        markCompressedHistory(extraHistory, 3);
      }

      // Best-effort token math using model-reported token counts when
      // available. Some OpenAI-compatible providers omit usage for the
      // compression side-query; in that case, fall back to the same local
      // content estimator used by the auto-compaction gate so a valid summary
      // can still shrink the history instead of failing with a token-count
      // error.
      //
      // The cache-sharing request also includes the main system and tools, so
      // its input count cannot isolate visible history with a fixed subtraction;
      // that path uses the local visible-history delta below. On the cold path,
      // compressionInputTokenCount includes the entire compression
      // system prompt (the <state_snapshot> instructions, ~900 tokens) PLUS
      // the short kick-off user turn ("First, reason in your <analysis>
      // block. Then, produce the <state_snapshot> XML.", ~20 tokens) — the
      // "approx. 1000 tokens" subtracted below is for that combined fixed
      // overhead, not for any single instruction.
      // compressionOutputTokenCount reflects the raw model response (i.e.
      // <analysis> + <state_snapshot>); the <analysis> block is stripped
      // by postProcessSummary before the summary enters history, so the
      // real cost in newHistory is slightly lower than this count
      // suggests. We accept that inaccuracy in favor of avoiding local
      // token estimation.
      // A chunked snapshot's input is notes + a small verbatim tail, not the whole
      // history, so its usage cannot measure what was removed: estimate.
      if (
        !usedCacheSharing &&
        !usedChunkedCompaction &&
        !opts.requestPayloadTooLarge &&
        !opts.repetitiveToolCalls &&
        !opts.prepareRetry &&
        !coldInputReduced &&
        typeof compressionInputTokenCount === 'number' &&
        compressionInputTokenCount > 0 &&
        typeof compressionOutputTokenCount === 'number' &&
        compressionOutputTokenCount > 0
      ) {
        canCalculateNewTokenCount = true;
        const compressedHistoryTokenCount = Math.max(
          0,
          compressionInputTokenCount -
            1000 -
            (retainedTail.length > 0 ? 0 : pendingToolResultTokenCount),
        );
        newTokenCount = Math.max(
          0,
          originalHistoryTokenCount -
            compressedHistoryTokenCount +
            compressionOutputTokenCount,
        );
        if (summaryHistoryChanged) {
          // Provider usage excludes runtime instructions stripped from the side
          // query. They still lived in the original prompt token count.
          newTokenCount = Math.max(
            0,
            newTokenCount -
              (estimateContentTokens(
                historyToSummarize.slice(0, 2),
                slimmingConfig.imageTokenEstimate,
              ) -
                estimateContentTokens(
                  sideQueryHistory.slice(0, 2),
                  slimmingConfig.imageTokenEstimate,
                )),
          );
        }
        // The composer injects file-restoration blocks (up to
        // maxRecentFiles × 5K tokens) and an image-restoration block (up to
        // maxRecentImages images) that are NOT in
        // compressionOutputTokenCount. Estimate their cost locally so the
        // inflation guard below fires when attachments dominate the
        // post-compact size.
        // Only the summarized prefix was subtracted above. A prompt-only
        // anchor needs its latest model output added explicitly. Count new
        // restoration/temporal context, not the retained tail, a second time.
        newTokenCount += restorationTokenCount;
      } else {
        const estimatedOriginalVisibleTokenCount = estimateContentTokens(
          curatedHistory,
          slimmingConfig.imageTokenEstimate,
        );
        // The recovery turn and the provider's system/tool remainder both
        // occupy the retry window, even when one is much larger than the other.
        const retry = opts.prepareRetry?.(extraHistory);
        retryOverhead = retry?.overhead ?? 0;
        const estimatedNewVisibleTokenCount = estimateContentTokens(
          retry?.history ?? extraHistory,
          slimmingConfig.imageTokenEstimate,
        );
        if (
          estimatedOriginalVisibleTokenCount > 0 &&
          estimatedNewVisibleTokenCount > 0
        ) {
          const estimatedNonVisibleTokenCount = Math.max(
            0,
            originalHistoryTokenCount - estimatedOriginalVisibleTokenCount,
          );
          // Keep the API-reported system/tool/prompt remainder intact. The
          // local estimator is only used for the visible conversation delta, so
          // missing usage metadata cannot replace the authoritative total with
          // a much smaller visible-history-only estimate.
          newTokenCount =
            estimatedNonVisibleTokenCount + estimatedNewVisibleTokenCount;
          canCalculateNewTokenCount = true;
          config
            .getDebugLogger()
            .debug(
              `[chat-compression] ${
                usedCacheSharing
                  ? 'cache-sharing token accounting'
                  : usedChunkedCompaction
                    ? 'chunked compaction token accounting'
                    : coldInputReduced
                      ? 'reduced compression request'
                      : 'usage metadata missing'
              }; estimated ` +
                `post-compression token count by preserving the ` +
                `API-reported non-visible remainder ` +
                `(${estimatedNonVisibleTokenCount}) and replacing the ` +
                `visible-history estimate (${estimatedOriginalVisibleTokenCount} -> ` +
                `${estimatedNewVisibleTokenCount}).`,
            );
        }
      }
    }

    logChatCompression(
      config,
      makeChatCompressionEvent({
        tokens_before: originalHistoryTokenCount,
        tokens_after: newTokenCount,
        compression_input_token_count: compressionInputTokenCount,
        compression_output_token_count: compressionOutputTokenCount,
        cache_sharing_attempted: canShareCache,
        cache_sharing_used: usedCacheSharing,
        staged_attempted: stagedAttempted,
        staged_used: usedChunkedCompaction,
      }),
    );

    if (isSummaryEmpty) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        },
      };
    } else if (!canCalculateNewTokenCount) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
        },
      };
    } else if (
      // The summary lands in the main model's history, so its window bounds it
      // too even when a larger compaction model produced it.
      opts.repetitiveToolCalls || coldToolCallsFolded
        ? newTokenCount >= budgetWindow ||
          newTokenCount + retryOverhead >= reactiveContextCeiling
        : newTokenCount > originalHistoryTokenCount
    ) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        },
      };
    } else {
      const candidate: ChatCompressionCandidate = {
        newHistory: extraHistory,
        // Hook consumers see the same summary that lands in history, without
        // the side-query's analysis scratchpad or the resume trailer.
        summary: stripAnalysisBlock(summary),
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount,
          newTokenCountIsEstimated: true,
          compressionStatus: CompressionStatus.COMPRESSED,
          summaryPrefixLength:
            retainedTail.length > 0 ? 3 : extraHistory.length,
          triggerReason,
          ...(compactionWarning && { warning: compactionWarning }),
        },
      };
      // A hosted caller saves this before any PostCompact side effect, so a
      // takeover resumes that exact summary instead of generating another one.
      await opts.onPreparedCompaction?.(candidate);
      await firePostCompact(config, candidate, signal, compactTrigger);

      // #13004: this shrink lands below whatever a parked cadence snapshot
      // holds, and a turn that ends without reaching scheduleExtract (e.g.
      // cancelled) lets no shrink guard observe it — the flush would replay
      // the stale snapshot into a cursor no live history matches. Drop it
      // here, at the point the shrink is decided.
      // Only the session's own chat may: `compress()` runs per chat, while a
      // forked chat shares this Config instance and a subagent's derived
      // Config shares the session id and manager — neither history is the one
      // the parked snapshot was cut from.
      if (!chat.isForkedChat) {
        config
          .getMemoryManager?.()
          ?.invalidatePendingExtract(config.getSessionId(), config);
      }

      return { newHistory: candidate.newHistory, info: candidate.info };
    }
  }
}
