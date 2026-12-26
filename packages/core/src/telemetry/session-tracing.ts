/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context as otelContext,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import type { HookEventName } from '../hooks/types.js';
import {
  MODEL_FAILURE_REASON_ATTRIBUTE,
  MODEL_FAILURE_REASON_CANCELLED,
  SERVICE_NAME,
  SPAN_HOOK,
  SPAN_INTERACTION,
  SPAN_LLM_REQUEST,
  SPAN_SUBAGENT,
  SPAN_TOOL,
  SPAN_TOOL_BLOCKED_ON_USER,
  SPAN_TOOL_EXECUTION,
  TOOL_FAILURE_KIND_ATTRIBUTE,
  TOOL_FAILURE_KIND_CANCELLED,
  sanitizeModelFailureReason,
  type ModelFailureReason,
  type ToolFailureKind,
} from './constants.js';
export type { ModelFailureReason, ToolFailureKind };
import { ApiRequestPhase, recordApiRequestBreakdown } from './metrics.js';
import { isTelemetrySdkInitialized } from './sdk.js';
import {
  mergeLocalLlmSpanIdentity,
  registerLocalLlmSpanIdentity,
} from './local-span-identity.js';
import {
  getCurrentSessionId,
  getSessionIdFromContext,
  setSessionContext,
  setSessionIdOnContext,
} from './session-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorType } from '../utils/errors.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { redactUrlCredentials } from '../extension/redaction.js';
import type { ToolExecutionStatus } from '../core/turn.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import {
  cloneContextUsage,
  CONTEXT_USAGE_ATTRIBUTE,
  normalizeContextUsage,
  serializeContextUsage,
  serializeContextUsageForSpanStart,
  type ContextUsageV1,
} from './context-usage.js';

const debugLogger = createDebugLogger('SESSION_TRACING');

type InteractionStatus = 'ok' | 'error' | 'cancelled';

export interface InteractionSpanConfig {
  getSessionId(): string;
  getApprovalMode(): string;
  getTelemetryUserId?: () => string | undefined;
  getJsonSchema?: () => unknown;
}

export interface StartInteractionOptions {
  promptId: string;
  model: string;
  messageType: string;
}

export interface EndInteractionOptions {
  promptId?: string;
  errorMessage?: string;
  errorType?: string;
}

export type InteractionSpanResultStatus = 'ok' | 'error' | 'cancelled';

export interface StartLLMRequestSpanOptions {
  operationName?: 'chat' | 'generate_content';
  providerName?: string;
  outputType?: 'text' | 'json' | 'image' | 'speech';
  sessionId?: string;
  userId?: string;
  contextUsage?: ContextUsageV1;
  executionId?: string;
  source?: string;
}

export interface LLMRequestMetadata {
  inputTokens?: number;
  outputTokens?: number;
  /** Raw provider candidates token count before reasoning normalization. */
  candidatesTokenCount?: number;
  /** True when auxiliary request timing excludes this span from speed metrics. */
  timingExcluded?: boolean;
  /**
   * Tokens served from the provider's prompt cache (Anthropic
   * cache_read_input_tokens, OpenAI prompt_tokens_details.cached_tokens, etc).
   * Normalized to GenerateContentResponseUsageMetadata.cachedContentTokenCount
   * by each provider generator before reaching LoggingContentGenerator.
   */
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cachedInputTokensReported?: boolean;
  success: boolean;
  cancelled?: boolean;
  interrupted?: boolean;
  durationMs?: number;
  error?: string;
  /**
   * Internal time from the provider's latest request dispatch (the streaming
   * wrapper's wall-clock start when the provider reports none) to the first
   * chunk containing user-visible content (text / functionCall /
   * inlineData / executableCode / thought). Undefined for non-streaming
   * requests, requests aborted before the first user-visible chunk, and any
   * path that does not pass through LoggingContentGenerator's stream wrapper.
   *
   * Both `ttftMs` and `gen_ai.response.time_to_first_chunk` trigger on the
   * first normalized output chunk, differing in clock and unit: `ttftMs` is
   * wall-clock milliseconds used by internal metrics, whereas
   * `gen_ai.response.time_to_first_chunk` uses a monotonic timer in seconds.
   * See docs/design/telemetry-llm-request-timing-design.md (D1).
   */
  ttftMs?: number;
  generationMs?: number;
  firstVisibleOffsetMs?: number;
  executionId?: string;
  source?: string;
  /**
   * Time from the streaming wrapper's wall-clock start to the request
   * dispatch that `ttftMs` starts from. `durationMs` covers it, so sampling
   * time subtracts it.
   */
  requestBuildMs?: number;
  /**
   * Time from `retryWithBackoff` entry to THIS attempt's start (ms). On a
   * successful-attempt span this doubles as the total retry overhead before
   * success. On a failed-attempt span this is the cumulative time elapsed in
   * the retry budget at the moment this attempt fired (= attempts 1..N-1's
   * durations + their backoff sleeps).
   *
   * Undefined when no retry context exists (direct calls bypassing
   * retryWithBackoff: warmup, side-queries, etc.). Populated by the retry
   * layer in Phase 4b via AsyncLocalStorage (`retryContext`).
   */
  requestSetupMs?: number;
  /**
   * 1-based monotonic attempt counter, populated by LoggingContentGenerator
   * from `retryContext.getStore()`. Defaults to 1 when no retry context is
   * present so dashboards filtering `WHERE attempt=1` include direct/warmup
   * calls. Populated by Phase 4b retry layer for attempt >= 2.
   */
  attempt?: number;
  /**
   * Sum of all backoff delays BEFORE this attempt started (ms). 0 for attempt 1.
   * Undefined when no retry context exists. Populated by Phase 4b retry layer.
   */
  retryTotalDelayMs?: number;
  /** Provider response ID (e.g. DashScope request_id / OpenAI completion id). */
  responseId?: string;
  /** Model identifier returned by the provider, without request-model fallback. */
  responseModel?: string;
  /** Model finish/stop reason (e.g. "STOP", "MAX_TOKENS"). */
  finishReason?: string;
  /** Finish reasons for all candidates, ordered by candidate index. */
  finishReasons?: string[];
  /**
   * Reasoning/thinking token count. For OpenAI-compatible providers,
   * this value is already INCLUDED in outputTokens (candidatesTokenCount).
   * Do not sum with outputTokens to avoid double-counting.
   */
  thoughtsTokenCount?: number;
  /** Subagent name that originated this request, or undefined for main. */
  subagentName?: string;
  /** Structured error type (e.g. "RateLimitError", "APIConnectionError:ECONNREFUSED"). */
  errorType?: string;
  /** HTTP status code from the provider error response. */
  errorStatusCode?: number;
  /** Documented, display-safe failure reason code for non-successful attempts. */
  failureReason?: ModelFailureReason;
  /** Config reference for Phase 4c metric recording (recordApiRequestBreakdown). */
  config?: Config;
}

export type ToolApprovalOutcome =
  | 'proceed_once'
  | 'proceed_always'
  | 'auto_approved'
  | 'modify'
  | 'cancel'
  | 'denied'
  | 'expired'
  | 'parked'
  | 'aborted'
  | 'error';

export type ToolApprovalSource =
  | 'cli'
  | 'ide'
  | 'user'
  | 'hook'
  | 'auto'
  | 'policy'
  | 'system';

export interface ToolSpanMetadata {
  success?: boolean;
  error?: string;
  cancelled?: boolean;
  failureKind?: ToolFailureKind;
  errorType?: string;
  approvalOutcome?: ToolApprovalOutcome;
  approvalSource?: ToolApprovalSource;
}

interface SpanContext {
  span: Span;
  startTime: number;
  lastActivityTime?: number;
  interactionOwner?: SpanContext;
  contextUsage?: ContextUsageV1;
  attributes: Record<string, string | number | boolean>;
  ended?: boolean;
  type:
    | 'interaction'
    | 'llm_request'
    | 'tool'
    | 'tool.execution'
    | 'tool.blocked_on_user'
    | 'hook'
    // Phase 3: single subagent invocation. Hosts the LLM/tool/hook subtree
    // emitted by the subagent so concurrent subagents don't interleave
    // (#3731 Phase 3; see docs/design/telemetry-subagent-spans-design.md).
    | 'subagent';
}

/**
 * Resolve the parent OTel Context for a new span.
 *
 * Priority:
 *  1. Explicit parent (from `interactionContext` / `toolContext` ALS) — keeps
 *     the LLM/tool/exec span attached to its logical owner.
 *  2. Currently-active OTel context — preserves the trace tree when a span
 *     is nested inside another (e.g. subagent inside a tool). Spans created
 *     outside any interaction become trace roots with fresh traceIds;
 *     cross-prompt correlation uses the `session.id` attribute instead.
 *
 * SYNC: keep parent-resolution logic in step with getParentContext() in
 * telemetry/tracer.ts.
 */
function resolveParentContext(parent: SpanContext | undefined): Context {
  if (parent) {
    return trace.setSpan(otelContext.active(), parent.span);
  }
  return otelContext.active();
}

const NOOP_SPAN = trace.wrapSpanContext({
  traceId: '0'.repeat(32),
  spanId: '0'.repeat(16),
  traceFlags: 0,
});

const interactionContext = new AsyncLocalStorage<SpanContext | undefined>();
const toolContext = new AsyncLocalStorage<SpanContext | undefined>();
/**
 * ALS for the active `qwen-code.subagent` span. Child LLM/tool/hook spans
 * created inside a subagent body read this BEFORE interactionContext so
 * they parent under the subagent (not the outer interaction). Without
 * this, foreground subagent spans are empty shells: `resolveParentContext`
 * picks `interactionContext.getStore()` whenever it is non-null — which is
 * always true during foreground execution — and re-parents every child
 * span back to the interaction, bypassing the subagent span entirely.
 * Review wenshao @ #4410.
 */
const subagentContext = new AsyncLocalStorage<SpanContext | undefined>();
const activeInteractionsByPromptId = new Map<string, SpanContext>();
// Retain only identity attributes after an interaction ends so a late
// standalone span can still be attributed without parenting to an ended span.
const interactionIdentityByPromptId = new Map<
  string,
  {
    lastActivityTime: number;
    attributes: Record<string, string | number | boolean>;
  }
>();

export function isInNativeSubagentSpan(): boolean {
  const ctx = subagentContext.getStore();
  return ctx !== undefined && !ctx.ended;
}

/**
 * Resolve the session.id for a child span (llm_request / tool / tool.execution)
 * from the logical parent, an explicit owner, or the active per-request
 * contexts. The process-global value is only the final compatibility fallback.
 *
 * A daemon hosts many sessions in one process, but getCurrentSessionId() is a
 * single module-global set at telemetry init — so reading it directly would
 * stamp a child span with whichever session last touched the global rather than
 * the session that owns the parenting interaction span. The interaction span
 * sets 'session.id' from the per-session config.getSessionId(), so deriving it
 * from the parent context keeps multi-session traces correctly attributed. The
 * global fallback preserves the single-session CLI path, where no interaction
 * span context exists around standalone spans.
 */
function resolveSessionId(
  parentCtx: SpanContext | undefined,
  explicitSessionId?: string,
  activeContext: Context = otelContext.active(),
): string | undefined {
  const fromParent = parentCtx?.attributes?.['session.id'];
  if (typeof fromParent === 'string' && fromParent) return fromParent;
  if (explicitSessionId) return explicitSessionId;
  return (
    getSessionIdFromContext(activeContext) ??
    (sessionIdContext.getStore() || getCurrentSessionId())
  );
}

function resolveGenAiUserId(
  parentCtx: Pick<SpanContext, 'attributes'> | undefined,
  promptId?: string,
  explicitUserId?: string,
): string | undefined {
  const logicalParent =
    parentCtx ??
    (promptId ? interactionIdentityByPromptId.get(promptId) : undefined);
  const value = logicalParent?.attributes['gen_ai.user.id'];
  return typeof value === 'string' && value ? value : explicitUserId;
}

function resolvePromptId(
  parentCtx: Pick<SpanContext, 'attributes'> | undefined,
  explicitPromptId?: string,
  interactionParentCtx?: Pick<SpanContext, 'attributes'>,
): string | undefined {
  if (explicitPromptId && explicitPromptId.trim()) return explicitPromptId;
  const fromParent = parentCtx?.attributes['qwen-code.prompt_id'];
  if (typeof fromParent === 'string' && fromParent) return fromParent;
  const fromSubagentInvoker =
    parentCtx?.attributes['qwen-code.subagent.invoking_request_id'];
  if (typeof fromSubagentInvoker === 'string' && fromSubagentInvoker) {
    return fromSubagentInvoker;
  }
  const fromInteraction =
    interactionParentCtx?.attributes['qwen-code.prompt_id'];
  if (typeof fromInteraction === 'string' && fromInteraction) {
    return fromInteraction;
  }
  return undefined;
}

const activeSpans = new Map<string, WeakRef<SpanContext>>();
const strongSpans = new Map<string, SpanContext>();

let interactionSequence = 0;
let cleanupIntervalStarted = false;
const SPAN_TTL_MS_DEFAULT = 30 * 60 * 1000; //   30 min — user walk-away
const SPAN_TTL_MS_LONG = 4 * 60 * 60 * 1000; //   4 h  — long fire-and-forget subagent

/**
 * Invocation kinds that legitimately run for hours and need the long TTL.
 * New kinds added to `SubagentInvocationKind` silently fall through to
 * the 30-min default (Set.has() returns false) — widen this Set only
 * after confirming the new kind legitimately needs 4h+ TTL.
 */
const LONG_TTL_SUBAGENT_KINDS = new Set<SubagentInvocationKind>([
  'fork',
  'background',
]);

/**
 * TTL per span type. Default is 30 min — picked for `tool.blocked_on_user`
 * (user think-time). Subagent fork/background invocations can legitimately
 * run hours (large analysis, slow builds, deep research), so they need a
 * wider safety-net window (#3731 Phase 3). Foreground subagents stay at
 * the default TTL — those are bound to the user-facing request and should
 * never legitimately exceed the default window.
 *
 * KNOWN LIMITATION (deferred): only the subagent span itself gets the long
 * TTL. Child LLM/tool/hook spans emitted inside a 2-hour background agent
 * still use the 30-min default, so the trace can show a gap (early child
 * spans swept at 30 min, later child spans present). Fixing this needs
 * either ALS propagation of the "long TTL bucket" into resolveParentContext
 * or a TTL-inheritance walk at sweep time — both warrant a follow-up PR.
 * See wenshao @ #4410 review.
 */
function ttlFor(ctx: SpanContext): number {
  if (ctx.type === 'subagent') {
    const kind = ctx.attributes['qwen-code.subagent.invocation_kind'];
    if (
      typeof kind === 'string' &&
      LONG_TTL_SUBAGENT_KINDS.has(kind as SubagentInvocationKind)
    ) {
      return SPAN_TTL_MS_LONG;
    }
  }
  return SPAN_TTL_MS_DEFAULT;
}

function sweepStaleSpans(now: number): void {
  for (const [promptId, ctx] of interactionIdentityByPromptId) {
    if (now - ctx.lastActivityTime >= SPAN_TTL_MS_DEFAULT) {
      interactionIdentityByPromptId.delete(promptId);
    }
  }

  for (const [spanId, weakRef] of activeSpans) {
    const ctx = weakRef.deref();
    if (ctx === undefined) {
      activeSpans.delete(spanId);
      strongSpans.delete(spanId);
      continue;
    }
    const ttlReferenceTime =
      ctx.type === 'interaction'
        ? (ctx.lastActivityTime ?? ctx.startTime)
        : ctx.startTime;
    if (now - ttlReferenceTime < ttlFor(ctx)) continue;

    if (!ctx.ended) {
      ctx.ended = true;
      if (ctx.type === 'interaction') {
        const promptId = ctx.attributes['qwen-code.prompt_id'];
        if (
          typeof promptId === 'string' &&
          activeInteractionsByPromptId.get(promptId) === ctx
        ) {
          activeInteractionsByPromptId.delete(promptId);
        }
      }
      // Mark the span so backends can distinguish "abandoned and
      // garbage-collected by the TTL safety net" from "deliberately
      // ended without setting status / attrs" (#4321 review).
      const ageMs = now - ctx.startTime;
      const toolName =
        ctx.attributes['gen_ai.tool.name'] ?? ctx.attributes['tool.name'];
      const callId = ctx.attributes['tool.call_id'];
      // setAttributes and span.end() are wrapped separately so a
      // setAttributes throw can't prevent the span from being ended
      // (#4321 review-3 wenshao Suggestion). Type-specific stamps:
      //  - blocked_on_user: canonical decision/source so dashboards
      //    counting `decision: 'aborted'` cover walk-aways.
      //  - subagent: status='aborted' + terminate_reason='ttl_swept'
      //    so subagent dashboards see ttl-victims as distinct from
      //    user-cancelled / failed (#3731 Phase 3).
      try {
        ctx.span.setAttributes({
          'qwen-code.span.ttl_expired': true,
          'qwen-code.span.duration_ms': ageMs,
          ...(ctx.type === 'tool.blocked_on_user'
            ? {
                decision: 'aborted',
                source: 'system',
              }
            : {}),
          ...(ctx.type === 'subagent'
            ? {
                'qwen-code.subagent.status': 'aborted',
                'qwen-code.subagent.terminate_reason': 'ttl_swept',
                // Mirror the subagent-specific duration_ms key that
                // endSubagentSpan stamps so dashboards querying that
                // namespace see TTL-swept spans too (they currently
                // only get the generic qwen-code.span.duration_ms
                // above). wenshao @ #4410.
                'qwen-code.subagent.duration_ms': ageMs,
              }
            : {}),
        });
      } catch (error) {
        // OTel errors must not prevent span.end() from running, but
        // they're worth surfacing — dropping the sentinel attrs makes
        // a TTL-aborted span look identical to a deliberately-UNSET
        // one in dashboards (#4321 review-7 silent-failure-hunter).
        debugLogger.warn(
          `Failed to stamp TTL attrs on stale span ${spanId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Include tool name + call_id so the log is actionable in
      // production without a trace-backend lookup (review-3).
      const ctxLabel =
        toolName && callId
          ? `${ctx.type} (tool.name=${toolName}, tool.call_id=${callId})`
          : ctx.type;
      debugLogger.warn(
        `Stale ${ctxLabel} span ended by TTL safety net (age=${ageMs}ms, spanId=${spanId})`,
      );
      try {
        ctx.span.end();
      } catch (error) {
        debugLogger.warn(
          `Failed to end stale span ${spanId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    activeSpans.delete(spanId);
    strongSpans.delete(spanId);
  }
}

function ensureCleanupInterval(): void {
  if (cleanupIntervalStarted) return;
  cleanupIntervalStarted = true;
  const interval = setInterval(() => sweepStaleSpans(Date.now()), 60_000);
  if (typeof interval.unref === 'function') {
    interval.unref();
  }
}

function getSpanId(span: Span): string {
  return span.spanContext().spanId || '';
}

const SPAN_TEXT_MAX_CHARS = 1024;
const TOOL_DESCRIPTION_MAX_CHARS = 4096;

/**
 * Bound the size of error strings written to span attributes / status
 * messages. Hook server responses, raw exception stacks, or malicious
 * inputs can be unbounded; some OTel backends drop the entire span when
 * any field exceeds their limit.
 *
 * Truncates by UTF-16 code units (`String.length`/`String.slice`), not
 * bytes — for ASCII-heavy text this approximates a 1KB byte limit, but
 * CJK/emoji-heavy errors can land in the ~2-3KB range after UTF-8
 * encoding. That's still well under all major OTel backends'
 * per-attribute limits (Jaeger ~64KB, Honeycomb ~64KB, OTLP default
 * ~32KB), so we keep the simpler char-count bound rather than paying
 * the encoder cost on every endXSpan.
 */
function truncateSpanText(s: string, maxChars = SPAN_TEXT_MAX_CHARS): string {
  if (s.length <= maxChars) return s;
  // Back up one code unit if the cut lands on a high surrogate so we
  // don't emit a lone surrogate followed by the sentinel — strict
  // OTLP/gRPC collectors reject span batches with invalid UTF-8
  // (a lone high surrogate encodes to an invalid byte sequence).
  let end = maxChars;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return s.slice(0, end) + '…[truncated]';
}

export function truncateSpanError(s: string): string {
  return truncateSpanText(redactUrlCredentials(stripAnsiAndControl(s)));
}

function getTracer() {
  return trace.getTracer(SERVICE_NAME, '1.0.0');
}

// --- Interaction Spans ---

function buildInteractionAttributes(
  config: InteractionSpanConfig,
  options: StartInteractionOptions,
): Attributes {
  const sessionId = config.getSessionId();
  const userId = config.getTelemetryUserId?.();
  const ownsStructuredOutputContract =
    options.messageType === 'userQuery' ||
    options.messageType === 'retry' ||
    options.messageType === 'acp_prompt';
  return {
    'session.id': sessionId,
    ...(userId ? { 'gen_ai.user.id': userId } : {}),
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': 'qwen-code',
    'gen_ai.conversation.id': sessionId,
    ...(ownsStructuredOutputContract && config.getJsonSchema?.()
      ? { 'gen_ai.output.type': 'json' }
      : {}),
    'qwen-code.prompt_id': options.promptId,
    'qwen-code.message_type': options.messageType,
    'qwen-code.model': options.model,
    'qwen-code.approval_mode': config.getApprovalMode(),
    'interaction.sequence': interactionSequence,
  };
}

function finalizeInteractionContext(
  spanCtx: SpanContext,
  status: InteractionStatus,
  metadata?: EndInteractionOptions,
): void {
  if (spanCtx.ended) return;
  spanCtx.ended = true;

  const promptId = spanCtx.attributes['qwen-code.prompt_id'];
  if (
    typeof promptId === 'string' &&
    activeInteractionsByPromptId.get(promptId) === spanCtx
  ) {
    activeInteractionsByPromptId.delete(promptId);
    const identity = interactionIdentityByPromptId.get(promptId);
    if (identity) identity.lastActivityTime = Date.now();
  }

  try {
    const duration = Date.now() - spanCtx.startTime;
    const attributes: Attributes = {
      'interaction.duration_ms': duration,
      'qwen-code.turn_status': status,
    };
    if (status === 'error') {
      attributes['error.type'] = metadata?.errorType || 'interaction_error';
    }
    spanCtx.span.setAttributes(attributes);

    if (status === 'error') {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: truncateSpanError(metadata?.errorMessage ?? 'unknown error'),
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update interaction span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end interaction span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const spanId = getSpanId(spanCtx.span);
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

function registerInteractionContext(
  promptId: string,
  spanContextObj: SpanContext,
): void {
  const existing = activeInteractionsByPromptId.get(promptId);
  if (existing && !existing.ended) {
    debugLogger.warn(
      `Replacing unfinished interaction for promptId=${promptId}; ending the previous span as cancelled`,
    );
    finalizeInteractionContext(existing, 'cancelled', { promptId });
  }

  const spanId = getSpanId(spanContextObj.span);
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);
  activeInteractionsByPromptId.set(promptId, spanContextObj);

  const userId = spanContextObj.attributes['gen_ai.user.id'];
  if (typeof userId === 'string' && userId) {
    interactionIdentityByPromptId.set(promptId, {
      lastActivityTime:
        spanContextObj.lastActivityTime ?? spanContextObj.startTime,
      attributes: { 'gen_ai.user.id': userId },
    });
  } else {
    interactionIdentityByPromptId.delete(promptId);
  }
}

function getInteractionContext(promptId?: string): SpanContext | undefined {
  if (promptId !== undefined) {
    const exact = activeInteractionsByPromptId.get(promptId);
    return exact && !exact.ended ? exact : undefined;
  }
  const current = interactionContext.getStore();
  return current && !current.ended ? current : undefined;
}

function touchInteractionContext(spanCtx: SpanContext | undefined): boolean {
  if (!spanCtx || spanCtx.type !== 'interaction' || spanCtx.ended) return false;
  const promptId = spanCtx.attributes['qwen-code.prompt_id'];
  if (
    typeof promptId !== 'string' ||
    activeInteractionsByPromptId.get(promptId) !== spanCtx
  ) {
    return false;
  }

  const now = Date.now();
  spanCtx.lastActivityTime = now;
  const identity = interactionIdentityByPromptId.get(promptId);
  if (identity) identity.lastActivityTime = now;
  return true;
}

function resolveGenAiParentContext(parent: SpanContext | undefined): Context {
  if (!parent && interactionContext.getStore()) return ROOT_CONTEXT;
  return resolveParentContext(parent);
}

export function startInteractionSpan(
  config: InteractionSpanConfig,
  options: StartInteractionOptions,
): void {
  if (!isTelemetrySdkInitialized()) return;

  ensureCleanupInterval();
  interactionSequence++;
  const attributes = buildInteractionAttributes(config, options);

  // Each interaction is a trace root with its own traceId so that traces
  // stay bounded and renderable in trace viewers (ARMS / Jaeger).
  // Cross-prompt correlation uses the session.id span attribute instead.
  const span = getTracer().startSpan(
    SPAN_INTERACTION,
    { kind: SpanKind.INTERNAL, attributes },
    ROOT_CONTEXT,
  );

  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    lastActivityTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'interaction',
  };
  registerInteractionContext(options.promptId, spanContextObj);
  interactionContext.enterWith(spanContextObj);
}

export function endInteractionSpan(
  status: InteractionStatus,
  metadata?: EndInteractionOptions,
): void {
  const spanCtx = getInteractionContext(metadata?.promptId);
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endInteractionSpan: span ${getSpanId(spanCtx.span)} already ended (possible TTL sweep race)`,
    );
    return;
  }

  const current = interactionContext.getStore();
  finalizeInteractionContext(spanCtx, status, metadata);
  if (current === spanCtx) interactionContext.enterWith(undefined);
}

export function endAllInteractionSpans(
  status: InteractionStatus = 'cancelled',
): void {
  for (const spanCtx of [...activeInteractionsByPromptId.values()]) {
    finalizeInteractionContext(spanCtx, status);
  }
  interactionContext.enterWith(undefined);
}

export async function withInteractionSpan<T>(
  config: InteractionSpanConfig,
  options: StartInteractionOptions & { parentContext?: Context },
  fn: () => Promise<T>,
  getResultStatus?: (result: T) => InteractionSpanResultStatus,
): Promise<T> {
  if (!isTelemetrySdkInitialized()) return await fn();

  ensureCleanupInterval();
  interactionSequence++;
  const sessionId = config.getSessionId();
  const attributes = buildInteractionAttributes(config, options);

  const parentContext = options.parentContext ?? ROOT_CONTEXT;
  const span = getTracer().startSpan(
    SPAN_INTERACTION,
    {
      kind: SpanKind.INTERNAL,
      attributes,
    },
    parentContext,
  );
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    lastActivityTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'interaction',
  };
  registerInteractionContext(options.promptId, spanContextObj);

  const activeContext = trace.setSpan(
    setSessionIdOnContext(parentContext, sessionId),
    span,
  );
  return await otelContext.with(activeContext, async () =>
    interactionContext.run(spanContextObj, async () => {
      let terminalStatus: InteractionStatus = 'ok';
      let errorMetadata: EndInteractionOptions | undefined;
      try {
        const result = await fn();
        terminalStatus = getResultStatus?.(result) ?? 'ok';
        return result;
      } catch (error) {
        terminalStatus = 'error';
        errorMetadata = {
          promptId: options.promptId,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorType: getErrorType(error),
        };
        throw error;
      } finally {
        finalizeInteractionContext(spanContextObj, terminalStatus, {
          promptId: options.promptId,
          ...(terminalStatus === 'error' && !errorMetadata
            ? {
                errorMessage: 'interaction error',
                errorType: 'interaction_error',
              }
            : errorMetadata),
        });
      }
    }),
  );
}

// --- LLM Request Spans ---

export function startLLMRequestSpan(
  model: string,
  promptId: string,
  options?: StartLLMRequestSpanOptions,
): Span {
  return startLLMRequestSpanWithContext(model, promptId, options).span;
}

export function startLLMRequestSpanWithContext(
  model: string,
  promptId: string,
  options?: StartLLMRequestSpanOptions,
): { span: Span; context: Context } {
  if (!isTelemetrySdkInitialized()) {
    return {
      span: NOOP_SPAN,
      context: trace.setSpan(otelContext.active(), NOOP_SPAN),
    };
  }

  // Prefer subagentContext over interactionContext so LLM spans inside a
  // foreground subagent nest under the subagent span instead of escaping
  // back to the outer interaction. wenshao @ #4410.
  const interactionParentCtx = getInteractionContext(promptId);
  touchInteractionContext(interactionParentCtx);
  const parentCtx =
    subagentContext.getStore() ??
    toolContext.getStore() ??
    interactionParentCtx;
  // Active-OTel fallback preserves nested side queries only when no
  // interaction ALS owner exists. A mismatched prompt must stay standalone.
  const ctx = resolveGenAiParentContext(parentCtx);

  const sessionId = resolveSessionId(parentCtx, options?.sessionId, ctx);
  const userId = resolveGenAiUserId(parentCtx, promptId, options?.userId);
  const contextUsage = cloneContextUsage(options?.contextUsage);
  const serializedContextUsage =
    serializeContextUsageForSpanStart(contextUsage);
  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    ...(sessionId ? { 'gen_ai.conversation.id': sessionId } : {}),
    ...(userId ? { 'gen_ai.user.id': userId } : {}),
    'qwen-code.prompt_id': promptId,
    'llm_request.context':
      parentCtx?.type === 'subagent'
        ? 'subagent'
        : interactionParentCtx
          ? 'interaction'
          : 'standalone',
    // Emit the version-pinned OTel GenAI semantic convention.
    'gen_ai.request.model': model,
    ...(options?.operationName
      ? { 'gen_ai.operation.name': options.operationName }
      : {}),
    ...(options?.providerName
      ? { 'gen_ai.provider.name': options.providerName }
      : {}),
    ...(options?.outputType
      ? { 'gen_ai.output.type': options.outputType }
      : {}),
    ...(options?.executionId ? { execution_id: options.executionId } : {}),
    ...(options?.source ? { 'llm_request.source': options.source } : {}),
    ...(serializedContextUsage
      ? { [CONTEXT_USAGE_ATTRIBUTE]: serializedContextUsage }
      : {}),
  };

  const sessionContext = setSessionIdOnContext(ctx, sessionId);
  const span = getTracer().startSpan(
    SPAN_LLM_REQUEST,
    { kind: SpanKind.INTERNAL, attributes },
    sessionContext,
  );
  registerLocalLlmSpanIdentity(span, {
    ...(sessionId ? { sessionId } : {}),
    ...(options?.executionId ? { executionId: options.executionId } : {}),
    ...(options?.source ? { source: options.source } : {}),
    promptId,
    model,
  });

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    ...(interactionParentCtx ? { interactionOwner: interactionParentCtx } : {}),
    ...(serializedContextUsage && contextUsage ? { contextUsage } : {}),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'llm_request',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return {
    span,
    context: trace.setSpan(sessionContext, span),
  };
}

export function endLLMRequestSpan(
  span: Span,
  metadata?: LLMRequestMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endLLMRequestSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }
  if (metadata) {
    const interrupted = metadata.interrupted === true && !metadata.cancelled;
    const failureReason = metadata.cancelled
      ? MODEL_FAILURE_REASON_CANCELLED
      : !metadata.success && !interrupted
        ? sanitizeModelFailureReason(metadata.failureReason)
        : undefined;
    const errorType =
      metadata.cancelled || interrupted
        ? undefined
        : metadata.errorType || (!metadata.success ? 'llm_error' : undefined);
    mergeLocalLlmSpanIdentity(spanCtx.span, {
      responseModel: metadata.responseModel,
      interrupted,
      ...(metadata.executionId ? { executionId: metadata.executionId } : {}),
      ...(metadata.subagentName ? { subagentName: metadata.subagentName } : {}),
      ...(metadata.source ? { source: metadata.source } : {}),
      cancelled: metadata.cancelled === true,
      ...(failureReason ? { failureReason } : {}),
      ...(errorType ? { errorType } : {}),
    });
  }

  spanCtx.ended = true;

  // Use spanCtx.span for mutations to stay consistent with endToolSpan/
  // endToolExecutionSpan. (It's the same object as the passed `span`
  // since we just looked it up by spanId — but matching the lookup
  // pattern across helpers prevents subtle drift if the lookup ever
  // gains caching/normalization.)
  try {
    const duration = metadata?.durationMs ?? Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      const inputTokens = metadata.inputTokens;
      const hasValidInputTokens =
        inputTokens !== undefined &&
        Number.isSafeInteger(inputTokens) &&
        inputTokens >= 0;
      if (hasValidInputTokens) {
        endAttributes['gen_ai.usage.input_tokens'] = inputTokens;
        if (spanCtx.contextUsage) {
          const normalized = serializeContextUsage(
            normalizeContextUsage(spanCtx.contextUsage, inputTokens),
          );
          if (normalized) {
            endAttributes[CONTEXT_USAGE_ATTRIBUTE] = normalized;
          }
        }
      }
      if (
        metadata.outputTokens !== undefined &&
        Number.isSafeInteger(metadata.outputTokens) &&
        metadata.outputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.output_tokens'] = metadata.outputTokens;
      }
      if (
        metadata.candidatesTokenCount !== undefined &&
        Number.isSafeInteger(metadata.candidatesTokenCount) &&
        metadata.candidatesTokenCount >= 0
      ) {
        endAttributes['candidates_token_count'] = metadata.candidatesTokenCount;
      }
      if (
        metadata.cachedInputTokensReported &&
        metadata.cachedInputTokens !== undefined &&
        Number.isSafeInteger(metadata.cachedInputTokens) &&
        metadata.cachedInputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.cache_read.input_tokens'] =
          metadata.cachedInputTokens;
      }
      if (
        metadata.cacheCreationInputTokens !== undefined &&
        Number.isSafeInteger(metadata.cacheCreationInputTokens) &&
        metadata.cacheCreationInputTokens >= 0
      ) {
        endAttributes['gen_ai.usage.cache_creation.input_tokens'] =
          metadata.cacheCreationInputTokens;
      }
      if (metadata.ttftMs !== undefined) {
        endAttributes['ttft_ms'] = metadata.ttftMs;
      }
      if (metadata.requestSetupMs !== undefined) {
        endAttributes['request_setup_ms'] = metadata.requestSetupMs;
      }
      if (metadata.attempt !== undefined) {
        endAttributes['attempt'] = metadata.attempt;
      }
      if (metadata.retryTotalDelayMs !== undefined) {
        endAttributes['retry_total_delay_ms'] = metadata.retryTotalDelayMs;
      }
      // Derived: sampling_ms = time from first user-visible chunk to end
      // (== output generation time for THIS attempt).
      //
      // NOTE on Phase 4a bug fix: previous formula `duration - ttft - setup`
      // double-counted the setup time. `duration_ms` is computed as
      // `Date.now() - spanCtx.startTime`, and startTime is captured when
      // `startLLMRequestSpan` runs — which is AFTER `requestSetupMs` worth of
      // overhead has already passed. So the span's `duration_ms` only covers
      // `requestBuild + ttft + sampling`, never the preceding setup.
      // Subtracting `setup` again is wrong. In Phase 4a, `requestSetupMs` was always undefined so the
      // bug was masked (0 subtraction). Phase 4b populates `requestSetupMs`
      // with cumulative retry overhead, which would have clamped sampling_ms
      // to 0 for every retried request — wiping out output-throughput data
      // exactly when operators need it most. Fixed here.
      if (metadata.ttftMs !== undefined) {
        const samplingMs = Math.max(
          0,
          duration - (metadata.requestBuildMs ?? 0) - metadata.ttftMs,
        );
        endAttributes['sampling_ms'] = samplingMs;
        // Derived: output tokens per second during sampling. Undefined when
        // sampling_ms is 0 (avoid divide-by-zero) or when outputTokens missing.
        if (samplingMs > 0 && metadata.outputTokens !== undefined) {
          endAttributes['output_tokens_per_second'] =
            Math.round((metadata.outputTokens / (samplingMs / 1000)) * 100) /
            100;
        }
      }
      if (metadata.executionId) {
        endAttributes['execution_id'] = metadata.executionId;
      }
      if (metadata.source) {
        endAttributes['llm_request.source'] = metadata.source;
      }
      if (
        metadata.generationMs !== undefined &&
        Number.isFinite(metadata.generationMs) &&
        metadata.generationMs >= 0
      ) {
        endAttributes['generation_ms'] = Math.round(metadata.generationMs);
      }
      if (
        metadata.firstVisibleOffsetMs !== undefined &&
        Number.isFinite(metadata.firstVisibleOffsetMs) &&
        metadata.firstVisibleOffsetMs >= 0
      ) {
        endAttributes['first_visible_offset_ms'] = Math.round(
          metadata.firstVisibleOffsetMs,
        );
      }
      endAttributes['success'] = metadata.success;
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.responseId !== undefined) {
        endAttributes['gen_ai.response.id'] = metadata.responseId;
      }
      if (metadata.responseModel !== undefined) {
        endAttributes['gen_ai.response.model'] = metadata.responseModel;
      }
      const finishReasons = metadata.finishReasons?.length
        ? metadata.finishReasons
        : metadata.finishReason !== undefined
          ? [metadata.finishReason]
          : undefined;
      if (finishReasons) {
        endAttributes['finish_reason'] = finishReasons[0];
        endAttributes['gen_ai.response.finish_reasons'] = finishReasons;
      }
      if (metadata.thoughtsTokenCount !== undefined) {
        endAttributes['thoughts_token_count'] = metadata.thoughtsTokenCount;
      }
      if (metadata.timingExcluded === true) {
        endAttributes['timing_excluded'] = true;
      }
      if (metadata.interrupted) endAttributes['stream.interrupted'] = true;
      if (metadata.subagentName !== undefined) {
        endAttributes['subagent_name'] = metadata.subagentName;
      }
      const interrupted = metadata.interrupted === true && !metadata.cancelled;
      if (metadata.errorType && !metadata.cancelled && !interrupted) {
        endAttributes['error_type'] = metadata.errorType;
        endAttributes['error.type'] = metadata.errorType;
      }
      if (
        !metadata.success &&
        !metadata.cancelled &&
        !interrupted &&
        endAttributes['error.type'] === undefined
      ) {
        endAttributes['error.type'] = 'llm_error';
      }
      if (metadata.errorStatusCode !== undefined && !interrupted) {
        endAttributes['error_status_code'] = metadata.errorStatusCode;
      }
      if (metadata.cancelled) {
        endAttributes[MODEL_FAILURE_REASON_ATTRIBUTE] =
          MODEL_FAILURE_REASON_CANCELLED;
      } else if (!metadata.success && !interrupted) {
        endAttributes[MODEL_FAILURE_REASON_ATTRIBUTE] =
          sanitizeModelFailureReason(metadata.failureReason);
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    // Phase 4c: record per-phase breakdown histogram.
    // Isolated in its own try/catch so metric failures cannot affect span status.
    try {
      if (metadata?.config && metadata.success) {
        const model = String(spanCtx.attributes['gen_ai.request.model'] ?? '');
        if (metadata.requestSetupMs !== undefined) {
          recordApiRequestBreakdown(metadata.config, metadata.requestSetupMs, {
            model,
            phase: ApiRequestPhase.REQUEST_PREPARATION,
          });
        }
        if (metadata.ttftMs !== undefined) {
          recordApiRequestBreakdown(metadata.config, metadata.ttftMs, {
            model,
            phase: ApiRequestPhase.NETWORK_LATENCY,
          });
        }
        const breakdownSamplingMs =
          metadata.ttftMs !== undefined
            ? Math.max(
                0,
                duration - (metadata.requestBuildMs ?? 0) - metadata.ttftMs,
              )
            : undefined;
        if (breakdownSamplingMs !== undefined && breakdownSamplingMs > 0) {
          recordApiRequestBreakdown(metadata.config, breakdownSamplingMs, {
            model,
            phase: ApiRequestPhase.RESPONSE_PROCESSING,
          });
        }
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to record API request breakdown histogram: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (
      metadata !== undefined &&
      !metadata.success &&
      !metadata.cancelled &&
      !metadata.interrupted
    ) {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: metadata.error
          ? truncateSpanError(metadata.error)
          : 'unknown error',
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update LLM request span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw,
  // otherwise the span leaks (never exported, never cleared from activeSpans).
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end LLM request span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Tool Spans ---

export function startToolSpan(
  toolName: string,
  attrs?: Record<string, string | number | boolean>,
  description?: string,
  promptId?: string,
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }

  let span: Span | undefined;
  try {
    // Prefer subagentContext over interactionContext (see startLLMRequestSpan
    // for rationale; wenshao @ #4410).
    const interactionParentCtx = getInteractionContext(promptId);
    touchInteractionContext(interactionParentCtx);
    const parentCtx =
      subagentContext.getStore() ??
      toolContext.getStore() ??
      interactionParentCtx;
    // Same guarded active-OTel fallback as startLLMRequestSpan.
    const ctx = resolveGenAiParentContext(parentCtx);

    const sessionId = resolveSessionId(parentCtx, undefined, ctx);
    const userId = resolveGenAiUserId(parentCtx, promptId);
    const resolvedPromptId = resolvePromptId(
      parentCtx,
      promptId,
      interactionParentCtx,
    );
    const agentName = (subagentContext.getStore() ?? interactionParentCtx)
      ?.attributes['gen_ai.agent.name'];
    const attributes: Attributes = {
      ...(sessionId ? { 'session.id': sessionId } : {}),
      ...attrs,
      ...(resolvedPromptId ? { 'qwen-code.prompt_id': resolvedPromptId } : {}),
      ...(userId ? { 'gen_ai.user.id': userId } : {}),
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': toolName,
      'gen_ai.tool.type': 'function',
      ...(typeof agentName === 'string'
        ? { 'gen_ai.agent.name': agentName }
        : {}),
      ...(description
        ? {
            'gen_ai.tool.description': truncateSpanText(
              description,
              TOOL_DESCRIPTION_MAX_CHARS,
            ),
          }
        : {}),
    };
    if (typeof agentName !== 'string') {
      delete attributes['gen_ai.agent.name'];
    }

    span = getTracer().startSpan(
      SPAN_TOOL,
      { kind: SpanKind.INTERNAL, attributes },
      ctx,
    );

    const spanId = getSpanId(span);
    const spanContextObj: SpanContext = {
      span,
      startTime: Date.now(),
      ...(interactionParentCtx
        ? { interactionOwner: interactionParentCtx }
        : {}),
      attributes: attributes as Record<string, string | number | boolean>,
      type: 'tool',
    };
    activeSpans.set(spanId, new WeakRef(spanContextObj));
    strongSpans.set(spanId, spanContextObj);

    return span;
  } catch (error) {
    try {
      span?.end();
    } catch {
      // Telemetry is best-effort.
    }
    debugLogger.warn(
      `Failed to start tool span: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SPAN;
  }
}

/**
 * Runs a callback within the tool span's AsyncLocalStorage context AND
 * OpenTelemetry context. Use this instead of enterWith() to scope the
 * context to a single async call tree — safe for concurrent tool calls.
 *
 * Setting the OTel context ensures any nested OTel spans/logs emitted
 * during the callback (HTTP instrumentation, hooks, log-bridge spans)
 * inherit the tool span as parent.
 */
export function runInToolSpanContext<T>(span: Span, fn: () => T): T {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return fn();
  const sessionId = resolveSessionId(spanCtx);
  const otelCtxWithSpan = trace.setSpan(
    setSessionIdOnContext(otelContext.active(), sessionId),
    span,
  );
  return toolContext.run(spanCtx, () => otelContext.with(otelCtxWithSpan, fn));
}

export function setToolSpanApproval(
  span: Span,
  outcome: ToolApprovalOutcome,
  source?: ToolApprovalSource,
): void {
  try {
    const attrs: Attributes = {
      'tool.approval.outcome': outcome,
      ...(source !== undefined ? { 'tool.approval.source': source } : {}),
    };
    span.setAttributes(attrs);
    const spanCtx = activeSpans.get(getSpanId(span))?.deref();
    if (spanCtx) {
      spanCtx.attributes['tool.approval.outcome'] = outcome;
      if (source !== undefined) {
        spanCtx.attributes['tool.approval.source'] = source;
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to record tool span approval metadata: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * When metadata is omitted, span status is NOT set — callers on failure paths
 * must pre-set status via setToolSpanFailure/setToolSpanCancelled before calling
 * this. Tool spans have multiple failure modes that set status before
 * endToolSpan runs.
 */
export function endToolSpan(span: Span, metadata?: ToolSpanMetadata): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      if (metadata.approvalOutcome !== undefined) {
        endAttributes['tool.approval.outcome'] = metadata.approvalOutcome;
      }
      if (metadata.approvalSource !== undefined) {
        endAttributes['tool.approval.source'] = metadata.approvalSource;
      }
      if (metadata.success !== undefined || metadata.cancelled) {
        endAttributes['success'] = metadata.cancelled
          ? false
          : (metadata.success ?? false);
      }
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.cancelled) {
        endAttributes[TOOL_FAILURE_KIND_ATTRIBUTE] =
          TOOL_FAILURE_KIND_CANCELLED;
      } else if (metadata.success === false) {
        if (metadata.failureKind) {
          endAttributes[TOOL_FAILURE_KIND_ATTRIBUTE] = metadata.failureKind;
        }
        endAttributes['error.type'] =
          metadata.errorType ?? metadata.failureKind ?? 'tool_error';
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata) {
      if (!metadata.cancelled && metadata.success === false) {
        spanCtx.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: metadata.error
            ? truncateSpanError(metadata.error)
            : 'tool error',
        });
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update tool span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw.
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end tool span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Tool Execution Sub-Spans ---

export interface StartToolExecutionSpanOptions {
  toolName?: string;
  callId?: string;
  promptId?: string;
}

export interface EndToolExecutionSpanMetadata {
  success?: boolean;
  error?: string;
  /**
   * Mark the execution as user-cancelled: success/error attributes are
   * still recorded but status stays UNSET, mirroring setToolSpanCancelled
   * on the parent tool span.
   */
  cancelled?: boolean;
  executionStatus?: ToolExecutionStatus;
  errorType?: string;
  /** Extra span attributes recorded verbatim alongside the standard set. */
  attributes?: Attributes;
}

export function startToolExecutionSpan(
  options?: StartToolExecutionSpanOptions,
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }

  let span: Span | undefined;
  try {
    const parentCtx = toolContext.getStore();
    if (!parentCtx) {
      debugLogger.warn(
        'startToolExecutionSpan called outside runInToolSpanContext — span will not be parented to tool span',
      );
    }
    // Without an explicit toolContext parent we still try the active OTel span
    // (some tool execution paths run inside a withSpan() block from another
    // subsystem) before becoming a trace root.
    const ctx = resolveParentContext(parentCtx);

    const sessionId = resolveSessionId(
      parentCtx ?? interactionContext.getStore(),
    );
    const resolvedPromptId = resolvePromptId(
      parentCtx ?? subagentContext.getStore(),
      options?.promptId,
      interactionContext.getStore(),
    );
    const attributes: Attributes = {
      ...(sessionId ? { 'session.id': sessionId } : {}),
      ...(resolvedPromptId ? { 'qwen-code.prompt_id': resolvedPromptId } : {}),
      ...(options?.toolName ? { 'gen_ai.tool.name': options.toolName } : {}),
      ...(options?.callId ? { 'tool.call_id': options.callId } : {}),
    };
    span = getTracer().startSpan(
      SPAN_TOOL_EXECUTION,
      {
        kind: SpanKind.INTERNAL,
        attributes,
      },
      ctx,
    );

    const spanId = getSpanId(span);
    const spanContextObj: SpanContext = {
      span,
      startTime: Date.now(),
      attributes: attributes as Record<string, string | number | boolean>,
      type: 'tool.execution',
    };
    activeSpans.set(spanId, new WeakRef(spanContextObj));
    strongSpans.set(spanId, spanContextObj);

    return span;
  } catch (error) {
    try {
      span?.end();
    } catch {
      // Telemetry is best-effort.
    }
    debugLogger.warn(
      `Failed to start tool execution span: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SPAN;
  }
}

export function endToolExecutionSpan(
  span: Span,
  metadata?: EndToolExecutionSpanMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolExecutionSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const executionStatus = metadata?.executionStatus;
    const cancelled =
      metadata?.cancelled === true || executionStatus === 'cancelled';
    // Apply caller-supplied attributes FIRST so the canonical keys written
    // below (duration_ms, success, error) always win a key collision — a
    // passthrough attribute must never mask the span's own outcome fields.
    const endAttributes: Attributes = {};
    if (metadata?.attributes) {
      Object.assign(endAttributes, metadata.attributes);
    }
    endAttributes['duration_ms'] = duration;

    if (metadata) {
      if (metadata.success !== undefined)
        endAttributes['success'] = metadata.success;
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.executionStatus !== undefined) {
        endAttributes['execution_status'] = metadata.executionStatus;
      }
      if (metadata.errorType) {
        endAttributes['error_type'] = metadata.errorType;
        if (!cancelled) {
          endAttributes['error.type'] = metadata.errorType;
        }
      }
      const failed =
        !cancelled &&
        executionStatus !== 'not_started' &&
        (executionStatus === undefined
          ? metadata.success === false
          : executionStatus !== 'success');
      if (failed && endAttributes['error.type'] === undefined) {
        endAttributes['error.type'] = 'tool_execution_error';
      }
    }

    spanCtx.span.setAttributes(endAttributes);

    // No-metadata-no-status: matches endToolSpan. Callers that pre-set
    // status (e.g. via setToolSpanCancelled) and then call this without
    // metadata get their pre-set status preserved. Cancellation also
    // preserves UNSET so the child agrees with the cancelled parent.
    // The not_started guard is unreachable by construction (the span only
    // exists once execution is attempted); kept as defence-in-depth.
    if (metadata && !cancelled && executionStatus !== 'not_started') {
      const succeeded =
        executionStatus === undefined
          ? metadata.success !== false
          : executionStatus === 'success';
      if (!succeeded) {
        spanCtx.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: metadata.error
            ? truncateSpanError(metadata.error)
            : 'tool execution error',
        });
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update tool execution span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // span.end() must run even if attribute/status updates threw.
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end tool execution span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Tool Blocked-on-User Spans ---

export type ToolBlockedDecision =
  | 'proceed_once'
  | 'proceed_always'
  | 'cancel'
  | 'aborted'
  // The wait ran out before anyone answered.
  | 'expired'
  | 'auto_approved'
  // The wait left this process undecided; a later resume answers it.
  | 'parked'
  // System-error close — distinct from user 'cancel' so dashboards counting
  // user cancels don't double-count thrown exceptions in the approval path.
  | 'error';

export type ToolBlockedSource =
  | 'cli'
  | 'ide'
  | 'user'
  | 'hook'
  | 'auto'
  | 'system';

/**
 * Brackets the time a tool spends in `awaiting_approval` waiting on the user.
 *
 * The parent is passed explicitly because this span starts BEFORE the tool
 * body's `runInToolSpanContext` block — so `toolContext.getStore()` is empty.
 * Passing the span object also avoids the `findLast`-by-type concurrency bug
 * (claude-code's sessionTracing has it; we deliberately don't).
 */
export function startToolBlockedOnUserSpan(
  toolSpan: Span,
  attrs?: { tool_name?: string; call_id?: string; prompt_id?: string },
): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }
  // Idempotent — kick off the 30-min TTL cleanup in case this span is
  // started in a code path where no interaction span has been created
  // yet (sub-agent tool calls, side queries, future patterns).
  ensureCleanupInterval();

  const parentSpanId = getSpanId(toolSpan);
  const parentSpanCtx = activeSpans.get(parentSpanId)?.deref();
  // If the tool span was already ended (defensive — shouldn't happen on the
  // happy path), fall back to the standard parent-resolution chain so we
  // still produce a span correlated with the session.
  if (!parentSpanCtx) {
    debugLogger.debug(
      'startToolBlockedOnUserSpan: tool span not in activeSpans (already ended?) — using resolveParentContext fallback',
    );
  }
  const ctx = parentSpanCtx
    ? trace.setSpan(otelContext.active(), parentSpanCtx.span)
    : resolveParentContext(undefined);
  const sessionParentCtx =
    parentSpanCtx ??
    subagentContext.getStore() ??
    interactionContext.getStore() ??
    undefined;
  const sessionId = resolveSessionId(sessionParentCtx);
  const resolvedPromptId = resolvePromptId(
    sessionParentCtx,
    attrs?.prompt_id,
    interactionContext.getStore(),
  );

  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    ...(resolvedPromptId ? { 'qwen-code.prompt_id': resolvedPromptId } : {}),
  };
  if (attrs?.tool_name !== undefined) attributes['tool.name'] = attrs.tool_name;
  if (attrs?.call_id !== undefined) attributes['tool.call_id'] = attrs.call_id;

  const span = getTracer().startSpan(
    SPAN_TOOL_BLOCKED_ON_USER,
    { kind: SpanKind.INTERNAL, attributes },
    ctx,
  );

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'tool.blocked_on_user',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return span;
}

/**
 * Status stays UNSET — waiting on the user is neither OK nor ERROR.
 * The decision/source attributes are the canonical signal.
 */
export function endToolBlockedOnUserSpan(
  span: Span,
  metadata?: {
    decision?: ToolBlockedDecision;
    source?: ToolBlockedSource;
  },
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endToolBlockedOnUserSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };
    if (metadata?.decision !== undefined)
      endAttributes['decision'] = metadata.decision;
    if (metadata?.source !== undefined)
      endAttributes['source'] = metadata.source;
    spanCtx.span.setAttributes(endAttributes);
  } catch (error) {
    debugLogger.warn(
      `Failed to update blocked_on_user span attributes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end blocked_on_user span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Hook Spans ---

export type HookEvent = `${HookEventName}`;

export interface StartHookSpanOptions {
  hookEvent: HookEvent;
  toolName?: string;
  toolUseId?: string;
  /** PostToolUseFailure only: true when the failure is a user interrupt. */
  isInterrupt?: boolean;
}

export interface HookSpanMetadata {
  /** Whether the hook fire site completed without throwing. */
  success?: boolean;
  /** The turn stopped waiting before the hook outcome was available. */
  waitInterrupted?: boolean;
  /** PreToolUse: false means the hook blocked tool execution. */
  shouldProceed?: boolean;
  /** PostToolUse: true means the hook stopped further processing. */
  shouldStop?: boolean;
  /** Discriminator for blocking decision when applicable. */
  blockType?: 'denied' | 'ask' | 'stop';
  hasAdditionalContext?: boolean;
  /** PostToolBatch only: true when the batch hook stopped before the next turn. */
  postBatchStop?: boolean;
  /** PostToolBatch only: reason attached to a stop decision. */
  postBatchStopReason?: string;
  /** Hook threw — span ends as ERROR with this message. */
  error?: string;
}

export function startHookSpan(opts: StartHookSpanOptions): Span {
  if (!isTelemetrySdkInitialized()) {
    return NOOP_SPAN;
  }
  // Same defensive cleanup-interval kick as startToolBlockedOnUserSpan
  // hook spans may run before any interaction span has been created.
  ensureCleanupInterval();

  // Hooks fire from inside `runInToolSpanContext` so toolContext is the
  // natural parent. resolveParentContext also covers the rare case where a
  // hook span is started outside any tool (defensive — keeps the trace tree
  // correlated with the session). subagentContext sits between tool and
  // interaction so hooks fired inside a subagent but outside any tool
  // still nest under the subagent. wenshao @ #4410.
  const parentCtx =
    toolContext.getStore() ??
    subagentContext.getStore() ??
    interactionContext.getStore() ??
    undefined;
  touchInteractionContext(interactionContext.getStore());
  const ctx = resolveParentContext(parentCtx);
  const sessionId = resolveSessionId(parentCtx);

  const attributes: Attributes = {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    hook_event: opts.hookEvent,
    ...(opts.toolName !== undefined ? { 'tool.name': opts.toolName } : {}),
  };
  if (opts.toolUseId !== undefined) attributes['tool.use_id'] = opts.toolUseId;
  if (opts.isInterrupt !== undefined)
    attributes['is_interrupt'] = opts.isInterrupt;

  const span = getTracer().startSpan(
    SPAN_HOOK,
    { kind: SpanKind.INTERNAL, attributes },
    ctx,
  );

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    ...(interactionContext.getStore()
      ? { interactionOwner: interactionContext.getStore() }
      : {}),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'hook',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);

  return span;
}

/**
 * Status: UNSET on normal flow (including blocking decisions like
 * shouldProceed: false or shouldStop: true — those are intentional, not
 * errors). Only an actual hook-side throw (caught by the safelyFire wrapper
 * or rethrown) maps to ERROR via the `error` metadata field.
 */
export function endHookSpan(span: Span, metadata?: HookSpanMetadata): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return;
  if (spanCtx.ended) {
    debugLogger.debug(
      `endHookSpan: span ${spanId} already ended (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = { duration_ms: duration };

    if (metadata) {
      if (metadata.success !== undefined)
        endAttributes['success'] = metadata.success;
      if (metadata.waitInterrupted !== undefined)
        endAttributes['wait_interrupted'] = metadata.waitInterrupted;
      if (metadata.shouldProceed !== undefined)
        endAttributes['should_proceed'] = metadata.shouldProceed;
      if (metadata.shouldStop !== undefined)
        endAttributes['should_stop'] = metadata.shouldStop;
      if (metadata.blockType !== undefined)
        endAttributes['block_type'] = metadata.blockType;
      if (metadata.hasAdditionalContext !== undefined)
        endAttributes['has_additional_context'] = metadata.hasAdditionalContext;
      if (metadata.postBatchStop !== undefined)
        endAttributes['post_batch_stop'] = metadata.postBatchStop;
      if (metadata.postBatchStopReason !== undefined)
        endAttributes['post_batch_stop_reason'] = truncateSpanError(
          metadata.postBatchStopReason,
        );
      if (metadata.error !== undefined)
        endAttributes['error'] = truncateSpanError(metadata.error);
      if (metadata.error !== undefined)
        endAttributes['error.type'] = 'hook_error';
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata?.error !== undefined) {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: truncateSpanError(metadata.error),
      });
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to update hook span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end hook span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
  touchInteractionContext(spanCtx.interactionOwner);
}

// --- Subagent Spans (#3731 Phase 3) ---

export type SubagentInvocationKind = 'foreground' | 'fork' | 'background';

export type SubagentStatus = 'completed' | 'failed' | 'cancelled' | 'aborted';

export interface StartSubagentSpanOptions {
  /** Unique identifier for this subagent invocation (e.g. `Explore-abc123`). */
  agentId: string;
  /** Human-readable subagent type (e.g. `Explore`, `code-reviewer`, `fork`). */
  subagentName: string;
  /** Human-readable description from the resolved subagent definition. */
  agentDescription?: string;
  invocationKind: SubagentInvocationKind;
  isBuiltIn: boolean;
  /** Parent agent's id, when this subagent is nested inside another. */
  parentAgentId?: string;
  /** 0 for top-level subagent, +1 per nesting. */
  depth: number;
  /** Parent's request id (for cross-trace correlation with parent prompt). */
  invokingRequestId?: string;
  /** Session identity used by native and GenAI attributes. */
  sessionId: string;
  /** Model override, if this subagent runs on a different model than parent. */
  modelOverride?: string;
  /**
   * For `fork` / `background` invocations: span context of the invoking
   * span (the parent AGENT tool span). Used as the `Link` source so the
   * new-traceId root can be navigated back to the invoker. Ignored for
   * `foreground` (inherits via context.active()).
   */
  invokerSpanContext?: import('@opentelemetry/api').SpanContext;
}

export interface SubagentSpanMetadata {
  status: SubagentStatus;
  /** Free-form reason (e.g. `task_complete`, `max_iterations`, `user_abort`, `ttl_swept`). */
  terminateReason?: string;
  /** Whether the subagent produced any result text. Bounded boolean (no payload). */
  resultSummaryPresent?: boolean;
  /** Truncated via {@link truncateSpanError} before write. */
  error?: string;
  /** Error class name (e.g. `Error`, `AbortError`). */
  errorType?: string;
}

/**
 * Open a subagent span.
 *
 * - `foreground` invocations become children of the currently-active span
 *   (typically the AGENT tool span), inheriting its traceId.
 * - `fork` / `background` invocations become linked-root spans — new traceId,
 *   with an OTel {@link Link} pointing at `invokerSpanContext`. The OTel
 *   spec explicitly recommends Link for "long running asynchronous data
 *   processing operation that was initiated by [a] fast incoming request"
 *   (`https://opentelemetry.io/docs/specs/otel/overview/#links-between-spans`).
 *   Fire-and-forget subagents run for minutes-to-hours and would otherwise
 *   inflate the parent trace's duration / span count beyond several
 *   backends' caps (e.g. LangSmith's 25k-run cap per trace).
 *
 * Emits OTel GenAI agent name, description, and conversation attributes
 * alongside vendor `qwen-code.subagent.*` keys.
 * The GenAI spec is in Development status; vendor lifecycle and invocation
 * identity attributes remain available for existing Qwen Code queries.
 */
export function startSubagentSpan(opts: StartSubagentSpanOptions): Span {
  if (!isTelemetrySdkInitialized()) return NOOP_SPAN;

  ensureCleanupInterval();

  const parentCtx =
    subagentContext.getStore() ??
    toolContext.getStore() ??
    interactionContext.getStore();
  const sessionId =
    resolveSessionId(parentCtx, opts.sessionId) ?? opts.sessionId;
  const userId = resolveGenAiUserId(parentCtx);
  const attributes: Attributes = {
    // Spec-aligned (OTel GenAI Agent Spans, Development status).
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': opts.subagentName,
    'gen_ai.conversation.id': sessionId,
    'session.id': sessionId,
    ...(userId ? { 'gen_ai.user.id': userId } : {}),

    // Vendor identity and lifecycle. The per-invocation ID stays private;
    // gen_ai.agent.id is reserved for a stable agent definition identity.
    'qwen-code.subagent.id': opts.agentId,
    'qwen-code.subagent.name': opts.subagentName,
    'qwen-code.subagent.invocation_kind': opts.invocationKind,
    'qwen-code.subagent.is_built_in': opts.isBuiltIn,
    'qwen-code.subagent.depth': opts.depth,
  };

  if (opts.agentDescription !== undefined) {
    attributes['gen_ai.agent.description'] = truncateSpanText(
      opts.agentDescription,
    );
  }

  if (opts.modelOverride !== undefined) {
    attributes['gen_ai.request.model'] = opts.modelOverride;
  }
  if (opts.parentAgentId !== undefined) {
    attributes['qwen-code.subagent.parent_agent_id'] = opts.parentAgentId;
  }
  if (opts.invokingRequestId !== undefined) {
    attributes['qwen-code.subagent.invoking_request_id'] =
      opts.invokingRequestId;
  }

  const tracer = getTracer();

  let span: Span;
  if (opts.invocationKind === 'foreground') {
    // Child of current active span — caller's tool span via context.active().
    span = tracer.startSpan(SPAN_SUBAGENT, {
      kind: SpanKind.INTERNAL,
      attributes,
    });
  } else {
    // fork / background: linked root span. `root: true` forces a new traceId
    // ignoring any active context; Link points back to the invoker so
    // operators can navigate cross-trace.
    span = tracer.startSpan(SPAN_SUBAGENT, {
      kind: SpanKind.INTERNAL,
      attributes,
      root: true,
      links: opts.invokerSpanContext
        ? [
            {
              context: opts.invokerSpanContext,
              attributes: { 'qwen-code.link.kind': 'invoker' },
            },
          ]
        : undefined,
    });
  }

  const spanId = getSpanId(span);
  const spanContextObj: SpanContext = {
    span,
    startTime: Date.now(),
    attributes: attributes as Record<string, string | number | boolean>,
    type: 'subagent',
  };
  activeSpans.set(spanId, new WeakRef(spanContextObj));
  strongSpans.set(spanId, spanContextObj);
  return span;
}

/**
 * Run `fn` with `span` set as the active OTel span. Child LLM / tool /
 * hook spans created inside `fn` will see `span` as parent via
 * `context.active()` and inherit its traceId. Required for fork /
 * background paths so child spans don't escape into the ambient context
 * after the caller's AgentTool.execute has already returned.
 *
 * **Side effects (intentional, callers should be aware):**
 *
 *  - Enters `subagentContext` ALS for the body's duration so
 *    `startLLMRequestSpan` / `startToolSpan` / `startHookSpan` prefer
 *    this subagent over the outer interaction as the parent.
 *  - **Clears `toolContext`** for the body's duration. Any code that
 *    reads `toolContext` inside the subagent body BEFORE the first
 *    inner tool call will see `undefined`. The subagent's own inner
 *    tools re-set `toolContext` via `runInToolSpanContext`, so
 *    inner-tool parenting remains correct. This is required so hooks
 *    fired inside a subagent body (e.g. SubagentStart) don't
 *    incorrectly parent under the outer AGENT tool span (#4410).
 *
 * Mirrors opencode's `withRunSpan` pattern.
 */
export function runInSubagentSpanContext<T>(
  span: Span,
  fn: () => Promise<T>,
): Promise<T> {
  // Skip the context wrapping when telemetry is off / span is untracked
  // (startSubagentSpan returns NOOP_SPAN, which is never added to
  // activeSpans). Mirrors runInToolSpanContext's pattern — avoids paying
  // an AsyncLocalStorage.run() per invocation just to wrap a noop span.
  // Review wenshao @ #4410.
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  if (!spanCtx) return fn();
  // Enter subagentContext so child startLLMRequestSpan/startToolSpan/
  // startHookSpan calls inside the body parent under this subagent
  // instead of escaping back to the outer interactionContext.
  // wenshao @ #4410.
  //
  // Also clear `toolContext` for the body's duration. `startHookSpan`'s
  // parent priority is `tool > subagent > interaction`, and the AGENT
  // tool's own toolContext is still in scope here — without clearing it,
  // hooks fired inside the subagent body (e.g. SubagentStart, before any
  // inner tool call) would parent to the outer AGENT tool span instead
  // of the subagent. The subagent's own inner tools will re-set
  // toolContext via runInToolSpanContext, so inner-tool parenting stays
  // correct. wenshao @ #4410.
  const sessionId = resolveSessionId(spanCtx);
  const otelCtxWithSpan = trace.setSpan(
    setSessionIdOnContext(otelContext.active(), sessionId),
    span,
  );
  return subagentContext.run(spanCtx, () =>
    toolContext.run(undefined, () => otelContext.with(otelCtxWithSpan, fn)),
  );
}

/**
 * Finalize a subagent span. Status mapping:
 *  - `completed` → SpanStatus UNSET
 *  - `failed`    → SpanStatus ERROR, sets `exception.message` + `error.type`
 *  - `cancelled` / `aborted` → SpanStatus UNSET (matches Phase 2 cancellation)
 *
 * Idempotent: second call on the same span is a no-op.
 */
export function endSubagentSpan(
  span: Span,
  metadata: SubagentSpanMetadata,
): void {
  const spanId = getSpanId(span);
  const spanCtx = activeSpans.get(spanId)?.deref();
  // Surface the silent-skip case so a TTL-sweep race that loses the real
  // terminal state is observable in production. Without this, a fork that
  // legitimately finishes a few seconds past 4h has its `'completed'`
  // outcome silently overwritten by the sweep's `'aborted'/'ttl_swept'`
  // stamp with no log trail. Review wenshao @ #4410.
  //
  // Gate on `isTelemetrySdkInitialized()` so the warn doesn't fire on
  // every subagent invocation when telemetry is OFF: in that case
  // `startSubagentSpan` returns NOOP_SPAN which was never registered in
  // `activeSpans`, so `!spanCtx` is the normal teardown — not a race.
  // Review wenshao @ #4410 + own silent-failure
  // hunter follow-up.
  if (!spanCtx) {
    if (isTelemetrySdkInitialized()) {
      debugLogger.warn(
        `endSubagentSpan: span ${spanId} not found in activeSpans (already swept?) — intended status=${metadata.status}, reason=${metadata.terminateReason ?? 'none'}`,
      );
    }
    return;
  }
  if (spanCtx.ended) {
    debugLogger.warn(
      `endSubagentSpan: span ${spanId} already ended — intended status=${metadata.status}, reason=${metadata.terminateReason ?? 'none'} (possible TTL sweep race)`,
    );
    return;
  }

  spanCtx.ended = true;

  try {
    const duration = Date.now() - spanCtx.startTime;
    const endAttributes: Attributes = {
      duration_ms: duration,
      'qwen-code.subagent.duration_ms': duration,
      'qwen-code.subagent.status': metadata.status,
    };
    if (metadata.terminateReason !== undefined) {
      endAttributes['qwen-code.subagent.terminate_reason'] =
        metadata.terminateReason;
    }
    if (metadata.resultSummaryPresent !== undefined) {
      endAttributes['qwen-code.subagent.result_summary_present'] =
        metadata.resultSummaryPresent;
    }
    if (metadata.status === 'failed' && metadata.error !== undefined) {
      const truncated = truncateSpanError(metadata.error);
      endAttributes['exception.message'] = truncated;
    }
    if (metadata.status === 'failed') {
      endAttributes['error.type'] = metadata.errorType || 'subagent_error';
    }

    spanCtx.span.setAttributes(endAttributes);

    if (metadata.status === 'failed') {
      spanCtx.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: metadata.error
          ? truncateSpanError(metadata.error)
          : 'subagent failed',
      });
    }
    // cancelled / aborted → leave SpanStatus UNSET (Phase 2 convention).
  } catch (error) {
    debugLogger.warn(
      `Failed to update subagent span attributes/status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    spanCtx.span.end();
  } catch (error) {
    debugLogger.warn(
      `Failed to end subagent span: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  activeSpans.delete(spanId);
  strongSpans.delete(spanId);
}

// --- Interaction Span Attribute Access ---

export function getActiveInteractionSpan(promptId?: string): Span | undefined {
  return getInteractionContext(promptId)?.span;
}

export function recordInteractionActivity(
  promptId: string,
  expectedOwner: Span,
): boolean {
  const spanCtx = getInteractionContext(promptId);
  if (!spanCtx || spanCtx.span !== expectedOwner) return false;
  return touchInteractionContext(spanCtx);
}

// --- Testing Utilities ---

export function clearSessionTracingForTesting(): void {
  activeSpans.clear();
  strongSpans.clear();
  activeInteractionsByPromptId.clear();
  interactionIdentityByPromptId.clear();
  interactionContext.enterWith(undefined);
  toolContext.enterWith(undefined);
  // subagentContext is checked BEFORE interactionContext in startXSpan, so
  // a leaked subagent ALS frame would silently re-parent every subsequent
  // test's spans. wenshao @ #4410.
  subagentContext.enterWith(undefined);
  interactionSequence = 0;
  // Reach into session-context module to prevent cross-test leakage.
  setSessionContext(undefined);
}

/**
 * Test-only: invoke the TTL sweep with a synthetic `now`. Lets tests
 * exercise the stale-span path without waiting 30 minutes or stubbing
 * setInterval globally.
 */
export function runTTLSweepForTesting(now: number): void {
  sweepStaleSpans(now);
}
