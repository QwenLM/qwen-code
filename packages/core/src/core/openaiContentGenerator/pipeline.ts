/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import { FinishReason, GenerateContentResponse } from '../genai-compat.js';
import type {
  ContentGeneratorConfig,
  PromptCacheSharingParameters,
} from '../contentGenerator.js';
import {
  corroborateTruncationFromCompletionTokens,
  OpenAIContentConverter,
} from './converter.js';
import { DashScopeOpenAICompatibleProvider } from './provider/dashscope.js';
import {
  applyOfficialOpenAIPromptCaching,
  isOfficialOpenAIEndpoint,
} from './prefix-caching.js';
import { isDeepSeekHostname } from './provider/deepseek.js';
import { getBuiltinDeepSeekReasoning } from '../deepseek-reasoning.js';
import { getBuiltinKimiK3Reasoning } from '../kimi-reasoning.js';
import { getRequestModel } from '../request-model.js';
import { isOpenRouterHostname } from './provider/openrouter.js';
import { openaiRequestCaptureContext } from './requestCaptureContext.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import { TaggedThinkingParser } from './taggedThinkingParser.js';
import type { PipelineConfig, RequestContext } from './types.js';
import { redactProxyError } from '../../utils/runtimeFetchOptions.js';
import { runtimeDiagnostics } from '../../utils/runtimeDiagnostics.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../../qwen/oauth-config.js';
import {
  getPromptClientType,
  parsePromptClientType,
} from '../../utils/invocation-context.js';
import { createChildAbortController } from '../../utils/abortController.js';
import {
  QWEN4_NON_THINKING_OUTPUT_CAP,
  reconcileMaxTokens,
} from '../tokenLimits.js';
import { markToolCallArgumentsIncomplete } from '../incomplete-tool-call-args.js';
import {
  getGptReasoningCapabilities,
  isPositiveReasoningBudget,
  isReasoningEffortPlaceholder,
  mandatoryReasoningLadder,
  normalizeMandatoryReasoning,
} from '../reasoning-effort.js';
import {
  confirmReasoningEffortOnWire,
  requestLocalReasoning,
} from '../reasoning-effort-request.js';
import {
  isQwenReasoningModel,
  isTieredEffortWireModel,
  qwenReasoningModelId,
} from '../modalityDefaults.js';
import {
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxLifetimeMs,
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
  withStreamGuards,
} from '../stream-guards.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { mergeDecodedText } from '../stream-text-merging.js';
import { getToolCallPreparations } from '../tool-call-preparation.js';
import { markFlushedToolCallPark } from '../stream-transport-retry.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { logProtocolTagSanitized } from '../../telemetry/loggers.js';
import { ProtocolTagSanitizedEvent } from '../../telemetry/types.js';
import { getErrorMessage, getErrorStatus } from '../../utils/errors.js';
import { getRateLimitErrorDetails } from '../../utils/rateLimit.js';
import {
  retryContext,
  shouldDisableProviderRetries,
} from '../../utils/retryContext.js';
import {
  reportOpenAiChunk,
  reportOpenAiRequest,
  reportOpenAiResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';
import { getCurrentAgentId } from '../../agents/runtime/agent-context.js';
import { isInForkExecution } from '../../tools/agent/fork-subagent.js';
import { trailingReattachPartCount } from '../../services/image-payload-references.js';
import type { ResolvedReasoning } from '../reasoning-overrides.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';
import {
  ensureReasoningContentOnAssistantMessage,
  filterIsolatedModelOverrides,
} from './provider/utils.js';
import {
  getEffectiveReasoning,
  hasOpenRouterReasoningEffortOverride,
  resolveProfilelessEffort,
  getGenericEffortOverride,
  resolveReasoningDeclaration,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import {
  formatMediaRejectionReason,
  selectRejectedMediaParts,
} from './media-rejection.js';

const debugLogger = createDebugLogger('OPENAI_PIPELINE');

/**
 * Attributes Qwen Code attaches to the LLM span for OpenRouter's routing
 * decision. The gateway rotates backends per request, so which backend served
 * one is what explains a speed/cost/quality difference; OpenRouter reports it
 * as `X-Generation-Id` on every response and as a top-level `provider` on
 * every payload. Both are dropped before the normalized response reaches
 * telemetry, so they are captured at the wire in `pipeline.ts`.
 *
 * Vendor-prefixed rather than reusing `gen_ai.provider.name`, which already
 * means the gateway/protocol provider (`gcp.gemini`).
 */
const OPENROUTER_PROVIDER_ATTRIBUTE = 'openrouter.provider';
const OPENROUTER_GENERATION_ID_ATTRIBUTE = 'openrouter.generation_id';

/**
 * Reads the OpenRouter backend name out of a raw wire payload. Callers gate
 * on `isOpenRouterHostname`, so this only has to be tolerant of the shape.
 */
function openRouterPayloadProvider(payload: unknown): string | undefined {
  const provider = (payload as { provider?: unknown } | undefined)?.provider;
  return typeof provider === 'string' && provider.length > 0
    ? provider
    : undefined;
}

function reportOpenRouterResponseAttributes(
  telemetryAttempt: GenAiAttemptHandle | undefined,
  isOpenRouter: boolean,
  fields: { generationId?: string | null; provider?: string },
): void {
  if (!isOpenRouter) return;
  const controller = telemetryAttempt?.controller;
  if (!controller) return;
  if (fields.generationId) {
    controller.recordResponseAttribute(
      telemetryAttempt,
      OPENROUTER_GENERATION_ID_ATTRIBUTE,
      fields.generationId,
    );
  }
  if (fields.provider) {
    controller.recordResponseAttribute(
      telemetryAttempt,
      OPENROUTER_PROVIDER_ATTRIBUTE,
      fields.provider,
    );
  }
}

const OPENAI_STRICT_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'description',
  'enum',
]);
const OPENAI_STRICT_UNSUPPORTED_SCHEMA_KEYS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function profileReasoning(
  profile: NonNullable<ResolvedReasoning['profile']>,
  reasoning: ContentGeneratorConfig['reasoning'],
  disableField?: ResolvedReasoning['disableField'],
): Record<string, unknown> {
  if (reasoning === undefined) return {};
  const enabled = reasoning !== false;
  const effort = reasoning && reasoning.effort;
  switch (profile) {
    case 'openai-reasoning':
      return { reasoning: enabled ? reasoning : { enabled: false } };
    case 'openai-effort':
    case 'dashscope-effort':
      return effort || !enabled
        ? { reasoning_effort: enabled ? effort : 'none' }
        : {};
    case 'deepseek-openai':
      return {
        ...(disableField === 'enable_thinking'
          ? { enable_thinking: enabled }
          : { thinking: { type: enabled ? 'enabled' : 'disabled' } }),
        ...(effort ? { reasoning_effort: effort } : {}),
      };
    case 'dashscope-thinking':
      return { enable_thinking: enabled };
    case 'qwen-chat-template':
      return { chat_template_kwargs: { enable_thinking: enabled } };
    default:
      return {};
  }
}

function restoreReasoningDefaults(
  request: Record<string, unknown>,
  reasoning: Exclude<ContentGeneratorConfig['reasoning'], false | undefined>,
  capabilities: ResolvedReasoning | undefined,
  isOpenRouter: boolean,
  mode: 'mandatory' | 'explicit',
): void {
  if (!capabilities) return;
  let defaults: Record<string, unknown>;
  if (capabilities.profile) {
    defaults = profileReasoning(
      capabilities.profile,
      reasoning,
      capabilities.disableField,
    );
  } else {
    const effort = resolveProfilelessEffort(
      capabilities,
      reasoning.effort,
      request['model'],
    );
    if (!effort) return;
    defaults = isOpenRouter
      ? { reasoning: { ...reasoning, effort } }
      : { reasoning_effort: effort };
  }
  const flatEffort = request['reasoning_effort'];
  const nested = asObject(request['reasoning']);
  const nestedEffort =
    nested &&
    !isReasoningEffortPlaceholder(nested['effort']) &&
    nested['effort'] !== 'none'
      ? nested['effort']
      : undefined;
  const hasNestedMaxTokens = isPositiveReasoningBudget(nested?.['max_tokens']);
  for (const [field, value] of Object.entries(defaults)) {
    if (field === 'reasoning' && !isReasoningEffortPlaceholder(flatEffort)) {
      continue;
    }
    if (
      field === 'reasoning_effort' &&
      (!isReasoningEffortPlaceholder(flatEffort) ||
        nestedEffort !== undefined ||
        hasNestedMaxTokens)
    ) {
      continue;
    }
    const current = asObject(request[field]);
    const fallback = asObject(value);
    if (current && fallback) {
      if (field === 'reasoning' && mode === 'mandatory') {
        const nextCurrent = normalizeMandatoryReasoning(
          current,
          mandatoryReasoningLadder(
            String(request['model'] ?? ''),
            capabilities,
          ),
        );
        if (hasNestedMaxTokens) {
          // OpenRouter rejects or ignores mixed `effort` + `max_tokens`;
          // the surviving budget wins over both tiers.
          const { effort: _effort, ...fallbackSiblings } = fallback;
          request[field] = { ...fallbackSiblings, ...nextCurrent };
        } else {
          request[field] = { ...fallback, ...nextCurrent };
        }
      } else {
        request[field] = { ...fallback, ...current };
      }
    } else if (isReasoningEffortPlaceholder(request[field])) {
      request[field] = value;
    }
  }
}

function applyConfiguredReasoningEffort(
  request: OpenAI.Chat.ChatCompletionCreateParams,
  capabilities: ResolvedReasoning | undefined,
): OpenAI.Chat.ChatCompletionCreateParams {
  if (capabilities?.profile) {
    const loose = request as unknown as Record<string, unknown>;
    const { reasoning, ...rest } = loose;
    const { effort: _effort, ...siblings } = asObject(reasoning) ?? {};
    return {
      ...(Object.keys(siblings).length ? { reasoning: siblings } : {}),
      ...profileReasoning(
        capabilities.profile,
        reasoning as ContentGeneratorConfig['reasoning'],
        capabilities.disableField,
      ),
      ...rest,
    } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
  }
  if (
    !capabilities ||
    capabilities.toggleOnly ||
    !Array.isArray(capabilities.efforts)
  ) {
    return request;
  }
  const loose = request as unknown as Record<string, unknown>;
  const reasoning = asObject(loose['reasoning']);
  if (!reasoning || !('effort' in reasoning)) return request;

  const effort = resolveProfilelessEffort(
    capabilities,
    reasoning['effort'],
    loose['model'],
  );
  // GPT flattens after raw overrides merge in the provider.
  if (effort && getGptReasoningCapabilities(loose['model'] as string))
    return request;
  const { effort: _drop, ...rest } = reasoning;
  const next = { ...loose };
  if (Object.keys(rest).length > 0) next['reasoning'] = rest;
  else delete next['reasoning'];
  if (effort && next['reasoning_effort'] === undefined) {
    next['reasoning_effort'] = effort;
  }
  return next as unknown as OpenAI.Chat.ChatCompletionCreateParams;
}

function normalizeSchemaType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  return [
    'object',
    'array',
    'string',
    'number',
    'integer',
    'boolean',
    'null',
  ].includes(normalized)
    ? normalized
    : undefined;
}

function normalizeOpenAIStrictSchema(
  schema: unknown,
): Record<string, unknown> | undefined {
  const source = asObject(schema);
  if (!source) return undefined;

  const type = normalizeSchemaType(source['type']);
  if (!type) return undefined;

  const normalized: Record<string, unknown> = { type };
  for (const [key, value] of Object.entries(source)) {
    if (
      key === 'type' ||
      OPENAI_STRICT_UNSUPPORTED_SCHEMA_KEYS.has(key) ||
      !OPENAI_STRICT_SCHEMA_KEYS.has(key)
    ) {
      continue;
    }
    normalized[key] = value;
  }

  if (type === 'object') {
    const properties = asObject(source['properties']);
    if (!properties) return undefined;

    const normalizedProperties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(properties)) {
      const property = normalizeOpenAIStrictSchema(value);
      if (!property) return undefined;
      normalizedProperties[key] = property;
    }

    const propertyKeys = Object.keys(normalizedProperties);
    const required = source['required'];
    if (
      !Array.isArray(required) ||
      !propertyKeys.every((key) => required.includes(key)) ||
      required.length !== propertyKeys.length
    ) {
      return undefined;
    }

    normalized['properties'] = normalizedProperties;
    normalized['required'] = required;
    normalized['additionalProperties'] = false;
  }

  if (type === 'array') {
    const items = normalizeOpenAIStrictSchema(source['items']);
    if (!items) return undefined;
    normalized['items'] = items;
  }

  return normalized;
}

function isRequiredThinkingError(error: unknown): boolean {
  if (getErrorStatus(error) !== 400) return false;
  const providerMessage = getRateLimitErrorDetails(error).providerMessage;
  const message = `${getErrorMessage(error)} ${providerMessage ?? ''}`;
  return (
    message.includes('enable_thinking') &&
    /(?:restricted to|must be) true\b/i.test(message)
  );
}

/**
 * True when the wire request carries inline media content parts. Gates the
 * media-degradation retry: only a request that actually put media on the
 * wire can be failing because the route rejects the media shape
 * (QwenLM/qwen-code#10693).
 */
function wireRequestHasMediaContent(
  wireRequest: Record<string, unknown> | undefined,
): boolean {
  const messages = wireRequest?.['messages'];
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const content = (message as { content?: unknown }).content;
    return (
      Array.isArray(content) &&
      content.some((part) => {
        const type = (part as { type?: unknown }).type;
        return (
          type === 'image_url' ||
          type === 'input_audio' ||
          type === 'video_url' ||
          type === 'file'
        );
      })
    );
  });
}

/**
 * Error thrown when the API returns an error embedded as stream content
 * instead of a proper HTTP error. Some providers (e.g., certain OpenAI-compatible
 * endpoints) return throttling errors as a normal SSE chunk with
 * finish_reason="error_finish" and the error message in delta.content.
 */
export class StreamContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamContentError';
  }
}

// Stream watchdog errors are shared with the Anthropic wire — see
// ../stream-guards.ts (issue #9005 finding 4). Re-exported so existing
// imports from this module keep working.
export {
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
} from '../stream-guards.js';

/**
 * Maximum bytes of response body to include in NonSSEResponseError diagnostics.
 */
const NON_SSE_BODY_PREFIX_LIMIT = 512;

/**
 * Content-type prefixes that are compatible with SSE streaming. Anything
 * outside this set (e.g. `text/html`) indicates the upstream did not return
 * an SSE stream — typically a gateway/proxy interception page.
 */
function isSSECompatibleContentType(contentType: string | null): boolean {
  if (!contentType) return true; // absence → assume SSE (SDK default)
  const mediaType = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return (
    mediaType === 'text/event-stream' ||
    mediaType === 'application/x-ndjson' ||
    mediaType === 'application/stream+json'
  );
}

/**
 * True when the response carries user-visible model output: any candidate
 * part without the `thought` flag (text, functionCall, inlineData, …).
 * Mirrors LlmChat's delivered-content notion (its
 * `hasNonThoughtCandidateParts`), which excludes thought parts — a
 * thought-only prefix must still count as nothing delivered.
 */
function hasNonThoughtCandidateParts(
  response: GenerateContentResponse,
): boolean {
  return Boolean(
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some((part) => !part.thought),
    ),
  );
}

/**
 * Releases whatever the trailing-tag filter is still withholding. The
 * normal-end flush and the error-path flush both come through here so one
 * guard cannot drift from the other. Every condition below names a state in
 * which releasing the tail is unsafe, not merely unnecessary:
 *
 * - a cancellation is not a stream failure to recover from, spelled exactly as
 *   the PROTOCOL_TAG_LEAK branch in the catch below spells it so one catch does
 *   not hold two notions of "aborted";
 * - a turn whose reasoning channel carried thinking tags is a cross-channel
 *   leak whose withheld tail must not be handed over as clean prose;
 * - a turn that already reported its finish reason is terminal, so released
 *   text would land after the chunk downstream completeness gates key on. The
 *   converter resolves the filter with `final` on every finish chunk, so
 *   whatever is still held afterwards arrived past that chunk;
 * - visible prose parked behind an unattributable tool call is discarded by
 *   the error handler, so releasing the tail alone would leave a bare closing
 *   tag as the turn's only content;
 * - a turn the converter quarantined as an unresolved thinking-tag candidate
 *   is the turn the loop below rejects with `PROTOCOL_TAG_LEAK`, so handing
 *   its withheld tail over as ordinary prose would make the verdict depend on
 *   how the stream terminated rather than on its bytes;
 * - ownership of the tags moved to the tagged-thinking parser mid-stream, so
 *   what the filter still holds is stranded rather than withheld for this
 *   turn's end, and the same pass may still reject the turn as a leak.
 *
 * The parked array is created even when nothing is parked (the converter
 * `??=`s it inside the hold branch), so its existence -- not its length -- is
 * the signal that a hold is in effect.
 *
 * The tail the filter can hold is whitespace plus a tag fragment and never
 * prose, so withholding it in these states loses no model output.
 *
 * A strip performed here is reported through the returned `sanitizedTagName`:
 * the in-loop path is the only other reader of the filter's own verdict, so
 * this route owes the same telemetry event.
 */
function flushTrailingThinkingTag(
  abortSignal: AbortSignal | undefined,
  context: RequestContext,
  finishSeen: boolean,
  /**
   * Whether the stream is `FinishReason.STOP`-equivalent where it ended: a
   * clean end with no finish frame reports an absent reason, which the
   * converter's own mapper treats as finished normally, so a complete orphan
   * closer still has to be stripped. A transport failure is a truncation and
   * releases the tail verbatim instead.
   */
  completed: boolean,
): {
  response?: GenerateContentResponse;
  sanitizedTagName?: 'think' | 'thinking';
} {
  if (
    abortSignal?.aborted === true ||
    context.hasThinkingTagInReasoning ||
    finishSeen ||
    context.pendingUntrustedResponseParts !== undefined ||
    context.taggedThinkingParser !== undefined
  ) {
    return {};
  }
  const filter = context.trailingThinkingTagFilter;
  const trailingText = filter?.parse('', true, completed);
  const sanitizedTagName = filter?.sanitizedTagName;
  if (filter) {
    filter.sanitizedTagName = undefined;
  }
  if (!trailingText) return { sanitizedTagName };
  const response = new GenerateContentResponse();
  response.candidates = [
    {
      content: { parts: [{ text: trailingText }], role: 'model' },
      index: 0,
    },
  ];
  return { response, sanitizedTagName };
}

/**
 * Thrown when the HTTP 200 response to a streaming request has a content-type
 * incompatible with SSE (e.g. `text/html` from a gateway block page). Carries
 * bounded diagnostic metadata so the user/maintainer can distinguish "model
 * returned empty stream" from "upstream returned a non-SSE page".
 */
export class NonSSEResponseError extends Error {
  readonly status: number;
  readonly request_id: string | null;

  constructor(
    readonly contentType: string | null,
    readonly httpStatus: number,
    readonly bodyPrefix: string,
    readonly requestId: string | null,
  ) {
    const preview = bodyPrefix.length > 0 ? ` Body prefix: ${bodyPrefix}` : '';
    super(
      `Streaming request received a non-SSE response ` +
        `(HTTP ${httpStatus}, Content-Type: ${contentType || 'unknown'}).` +
        `${preview}`,
    );
    this.name = 'NonSSEResponseError';
    this.status = httpStatus;
    this.request_id = requestId;
  }
}

/**
 * Provider-specific output-budget keys that stand in for `max_tokens` on the
 * wire (e.g. GPT-5 / o-series use `max_completion_tokens`). When a user's
 * samplingParams already carries one of these, the window clamp must not also
 * inject `max_tokens`: sending the pair double-specifies the output budget and
 * some endpoints reject it.
 */
const PROVIDER_OUTPUT_BUDGET_KEYS = ['max_completion_tokens', 'max_new_tokens'];

/** Output tokens a capped Qwen thinking_budget leaves for the answer. */
const QWEN_ANSWER_TOKENS = 8192;

function hasProviderOutputBudgetKey(samplingParams: {
  [key: string]: unknown;
}): boolean {
  return PROVIDER_OUTPUT_BUDGET_KEYS.some(
    (key) => samplingParams[key] !== undefined,
  );
}

/**
 * Effective output-token ceiling carried by a wire request, whichever key the
 * budget travels under (`max_tokens` or a provider-specific stand-in).
 * Undefined when the request caps output by neither (e.g. a samplingParams
 * opt-out), in which case the converter's truncation corroboration check is
 * inconclusive and keeps its legacy inference.
 */
function getWireOutputBudget(
  request: OpenAI.Chat.ChatCompletionCreateParams,
): number | undefined {
  if (typeof request.max_tokens === 'number' && request.max_tokens > 0) {
    return request.max_tokens;
  }
  const wire = request as unknown as Record<string, unknown>;
  for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
    const value = wire[key];
    if (typeof value === 'number' && value > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Clamp any provider-specific output-budget key (e.g. `max_completion_tokens`)
 * to the window's remaining room, mutating and returning the passed object.
 * An output budget is subject to `prompt + output ≤ window` regardless of the
 * key it travels under, so we shrink the key's value to `requestMaxTokens` when
 * it exceeds it — but we clamp the value in place rather than injecting a
 * separate `max_tokens`, which would double-specify the budget and be rejected
 * by endpoints like the o-series. When there is room (or no clamp value is
 * available), the user's value passes through unchanged.
 */
function clampProviderOutputBudgetKeys(
  samplingParams: { [key: string]: unknown },
  requestMaxTokens: number | undefined,
): { [key: string]: unknown } {
  if (typeof requestMaxTokens !== 'number') return samplingParams;
  for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
    const value = samplingParams[key];
    if (typeof value === 'number' && value > requestMaxTokens) {
      samplingParams[key] = requestMaxTokens;
    }
  }
  return samplingParams;
}

/**
 * Characters of new content in a Chat Completions chunk for the stream
 * progress window: every string under the choices' deltas, so text,
 * reasoning in any field, refusals and tool names and arguments all count.
 * The role and tool-call ids and types are labels, not content.
 */
export function chatChunkContentChars(
  chunk: OpenAI.Chat.ChatCompletionChunk,
): number {
  return (chunk.choices ?? []).reduce(
    (chars, choice) => chars + stringChars(choice.delta),
    0,
  );
}

const NON_CONTENT_KEYS: ReadonlySet<string> = new Set(['role', 'id', 'type']);

function stringChars(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value === null || typeof value !== 'object') return 0;
  let chars = 0;
  for (const [key, v] of Object.entries(value)) {
    if (!NON_CONTENT_KEYS.has(key)) chars += stringChars(v);
  }
  return chars;
}

// The stream-guard timeout resolvers and `withStreamGuards` are shared with
// the Anthropic wire — see ../stream-guards.ts (issue #9005 finding 4).

export type { PipelineConfig } from './types.js';

export class ContentGenerationPipeline {
  client: OpenAI;
  private contentGeneratorConfig: ContentGeneratorConfig;
  private readonly requiredThinkingModels = new Set<string>();
  private readonly reasoningRewriteWarnedModels = new Set<string>();
  // Resolved once (config field > env > default) so the env read + any
  // invalid-value warning happen per pipeline, not per streaming request.
  private readonly streamIdleTimeoutMs: number;
  private readonly streamMaxLifetimeMs: number;

  constructor(private config: PipelineConfig) {
    this.contentGeneratorConfig = config.contentGeneratorConfig;
    this.client = this.config.provider.buildClient();
    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(
      this.contentGeneratorConfig,
    );
    this.streamMaxLifetimeMs = resolveStreamMaxLifetimeMs(
      this.contentGeneratorConfig,
    );
  }

  private subscriptionHeaders(userPromptId: string) {
    const config = this.config.cliConfig;
    if (
      this.contentGeneratorConfig.authType !== 'qwen-subscription' ||
      this.contentGeneratorConfig.baseUrl !== QWEN_SUBSCRIPTION_BASE_URL ||
      !config.getUsageStatisticsEnabled()
    ) {
      return undefined;
    }

    const sessionId = config.getSessionId();
    const clientType =
      getPromptClientType() ??
      parsePromptClientType(config.getChannel()?.toLowerCase() ?? 'cli');
    const headers: Record<string, string> = {
      'x-qwen-sub-client-type': clientType,
    };
    // Caller-supplied IDs must not cause the SDK to reject the request.
    if (sessionId && /^[!-~]+$/.test(sessionId)) {
      headers['x-qwen-sub-session-id'] = sessionId;
    }
    if (userPromptId && /^[!-~]+$/.test(userPromptId)) {
      headers['x-qwen-sub-turn-id'] = userPromptId;
    }
    return headers;
  }

  async execute(
    request: PromptCacheSharingParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return this.executeWithErrorHandling(
      request,
      userPromptId,
      false,
      async (openaiRequest, context, telemetryAttempt) => {
        // Wrap in a per-request child so the OpenAI SDK's leaked abort
        // listener (client.mjs fetchWithTimeout — no {once:true}, no
        // removeEventListener) stays on a short-lived signal instead of
        // accumulating on the caller's long-lived round signal.
        const parentSignal = request.config?.abortSignal;
        const perRequestAc = parentSignal
          ? createChildAbortController(parentSignal)
          : undefined;
        try {
          const createPromise = this.client.chat.completions.create(
            openaiRequest,
            {
              headers: this.subscriptionHeaders(userPromptId),
              signal: perRequestAc?.signal,
              ...(shouldDisableProviderRetries() && { maxRetries: 0 }),
            },
          );
          // withResponse() keeps the raw Response reachable so response-header
          // attributes (OpenRouter's X-Generation-Id) can be recorded. Mocks
          // and proxy-compatible clients without it fall back to a plain await.
          const { data: openaiResponse, response: httpResponse } =
            typeof (createPromise as { withResponse?: unknown })
              .withResponse === 'function'
              ? await (
                  createPromise as unknown as {
                    withResponse(): Promise<{
                      data: OpenAI.Chat.ChatCompletion;
                      response: Response;
                    }>;
                  }
                ).withResponse()
              : {
                  data: (await createPromise) as OpenAI.Chat.ChatCompletion,
                  response: undefined,
                };
          reportOpenAiResponse(telemetryAttempt, openaiResponse);
          reportOpenRouterResponseAttributes(
            telemetryAttempt,
            isOpenRouterHostname(this.contentGeneratorConfig),
            {
              generationId: httpResponse?.headers.get('x-generation-id'),
              provider: openRouterPayloadProvider(openaiResponse),
            },
          );

          const llmResponse = OpenAIContentConverter.convertOpenAIResponseToLlm(
            openaiResponse,
            context,
          );

          return llmResponse;
        } finally {
          perRequestAc?.abort();
        }
      },
    );
  }

  async executeStream(
    request: PromptCacheSharingParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    return this.executeWithErrorHandling(
      request,
      userPromptId,
      true,
      async (openaiRequest, context, telemetryAttempt) => {
        // Always use a per-request controller so the inactivity watchdog can
        // abort the SDK request even when the caller did not provide a signal.
        const parentSignal = request.config?.abortSignal;
        const perRequestAc = createChildAbortController(parentSignal);
        let stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
        try {
          // Stage 1: Create OpenAI stream. Wrapped in try so a network /
          // DNS / proxy error during the SDK call still cleans up the
          // per-request child (same pattern as the non-streaming path).
          //
          // Use withResponse() to access HTTP response headers — this allows
          // early detection of non-SSE responses (e.g. gateway block pages
          // returning text/html with HTTP 200).
          markRequestDispatched();
          const createPromise = this.client.chat.completions.create(
            openaiRequest,
            {
              headers: this.subscriptionHeaders(userPromptId),
              signal: perRequestAc.signal,
              ...(shouldDisableProviderRetries() && { maxRetries: 0 }),
            },
          );

          // withResponse() is available on APIPromise (the OpenAI SDK's
          // extended Promise). If unavailable (e.g. a mock), fall back.
          if (
            typeof (createPromise as { withResponse?: unknown })
              .withResponse === 'function'
          ) {
            const {
              data,
              response: httpResponse,
              request_id,
            } = await (
              createPromise as unknown as {
                withResponse(): Promise<{
                  data: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
                  response: Response;
                  request_id: string | null;
                }>;
              }
            ).withResponse();
            stream = data;
            reportOpenRouterResponseAttributes(
              telemetryAttempt,
              isOpenRouterHostname(this.contentGeneratorConfig),
              { generationId: httpResponse.headers.get('x-generation-id') },
            );

            // Validate content-type: a non-SSE content-type on a streaming
            // request means the upstream (gateway/proxy) returned something
            // other than an event stream — surface it immediately.
            const contentType =
              httpResponse.headers.get('content-type') ?? null;
            if (!isSSECompatibleContentType(contentType)) {
              // Read a bounded prefix of the body for diagnostics. The body
              // may already be consumed by the SDK's stream parser; in that
              // case we fall through with an empty prefix.
              let bodyPrefix = '';
              try {
                if (httpResponse.body) {
                  const reader = httpResponse.body.getReader();
                  const { value } = await reader.read();
                  reader.releaseLock();
                  if (value) {
                    bodyPrefix = new TextDecoder()
                      .decode(value)
                      .slice(0, NON_SSE_BODY_PREFIX_LIMIT);
                  }
                }
              } catch {
                // Body already consumed by the SDK — expected; proceed
                // without the prefix.
              }
              throw new NonSSEResponseError(
                contentType,
                httpResponse.status,
                bodyPrefix,
                request_id,
              );
            }
          } else {
            stream =
              (await createPromise) as AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
          }
        } catch (e) {
          perRequestAc.abort();
          throw e;
        }

        // Two guards wrap the stream (the SDK `timeout` only bounds connect +
        // first response). The inactivity watchdog aborts + surfaces a
        // retryable ETIMEDOUT after `idleMs` of no chunks; the lifetime cap
        // covers what the watchdog cannot — a drip-fed stream resets the idle
        // timer forever while never completing (issue #8597), so it aborts
        // once the stream brings too little content per progress window, or
        // once `maxLifetimeMs` of accumulated upstream-wait has passed.
        // `<= 0` disables each guard.
        const idleMs = this.streamIdleTimeoutMs;
        const maxLifetimeMs = this.streamMaxLifetimeMs;
        const guarded =
          idleMs > 0 || maxLifetimeMs > 0
            ? withStreamGuards(
                stream,
                idleMs,
                maxLifetimeMs,
                () => perRequestAc.abort(),
                parentSignal,
                chatChunkContentChars,
              )
            : stream;

        // Stage 2: Process stream with conversion and logging.
        // Wrap in an async generator that aborts the per-request controller
        // once the stream is fully consumed or abandoned, releasing the SDK
        // request and any parent listener.
        const innerStream = this.processStreamWithLogging(
          guarded,
          context,
          request,
          openaiRequest,
          userPromptId,
          telemetryAttempt,
        );
        async function* drainThenCleanup(): AsyncGenerator<GenerateContentResponse> {
          try {
            yield* innerStream;
          } finally {
            perRequestAc.abort();
          }
        }
        const output = drainThenCleanup();
        return this.config.cliConfig.batchesStreamReads?.()
          ? mergeDecodedText(output, () => perRequestAc.abort())
          : output;
      },
    );
  }

  /**
   * Stage 2: Process OpenAI stream with conversion and logging
   * This method handles the complete stream processing pipeline:
   * 1. Convert OpenAI chunks to Gemini format while preserving original chunks
   * 2. Filter empty responses
   * 3. Handle chunk merging for providers that send finishReason and usageMetadata separately
   * 4. Handle success/error logging
   */
  private async *processStreamWithLogging(
    stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
    context: RequestContext,
    request: PromptCacheSharingParameters,
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    // State for handling chunk merging.
    // pendingFinishResponse holds a finish chunk waiting to be merged with
    // a subsequent usage-metadata chunk before yielding.
    // finishYielded is set to true once the merged finish response has been
    // yielded, so that any further trailing chunks are treated as normal
    // chunks instead of triggering another merge (which would duplicate the
    // function-call parts from the finish chunk).
    let pendingFinishResponse: GenerateContentResponse | null = null;
    let finishYielded = false;
    // Whether a chunk carrying a finish reason was seen, as opposed to whether
    // the stream ended normally: the flush guard below has to stay shut for a
    // tail that arrives after a finish the loop absorbed without yielding.
    let finishSeen = false;
    // Whether any user-visible content (a non-thought part) has been yielded
    // on this stream. The error-path flush below consults it before
    // withholding a parked tool-call finish: it must mirror LlmChat's
    // delivered-content notion, which excludes thought parts. Seeded from the
    // caller's continuation marker because the replay gate the withhold
    // protects is turn-scoped (LlmChat's transportContinuationText), which a
    // fresh attempt's own yields cannot see: with a continuation in flight
    // that gate is already shut by the accumulated prefix, and withholding
    // would only strand the model's decided tool call into another prose
    // continuation.
    let contentYielded = request.continuationInFlight === true;
    let pendingFinishProtocolTagSanitized:
      | NonNullable<RequestContext['protocolTagSanitized']>
      | undefined;
    const logPendingProtocolTagSanitized = (
      response: GenerateContentResponse | undefined,
      sanitization:
        | NonNullable<RequestContext['protocolTagSanitized']>
        | undefined,
    ) => {
      if (!sanitization) return;
      const event = new ProtocolTagSanitizedEvent({
        model: context.model,
        promptId: userPromptId,
        responseId: response?.responseId,
        tagName: sanitization.tagName,
        toolCallCount: sanitization.toolCallCount,
      });
      debugLogger.warn('Sanitized a model protocol tag', {
        model: event.model,
        promptId: event.prompt_id,
        responseId: event.response_id,
        tagName: event.tag_name,
        toolCallCount: event.tool_call_count,
      });
      logProtocolTagSanitized(this.config.cliConfig, event);
    };

    /**
     * Reports an end-of-stream flush and returns the response it released, if
     * any. The flush strips through the filter directly, so its verdict has to
     * be logged here. This route has no converter response to take an id from
     * -- the flush synthesises its own -- so the event's optional
     * `response_id` is deliberately left absent rather than borrowed from
     * another chunk.
     */
    const logFlushedTrailingTag = (
      flushed: ReturnType<typeof flushTrailingThinkingTag>,
    ): GenerateContentResponse | undefined => {
      if (flushed.sanitizedTagName) {
        logPendingProtocolTagSanitized(flushed.response, {
          tagName: flushed.sanitizedTagName,
          toolCallCount: 0,
        });
      }
      return flushed.response;
    };

    try {
      // Stage 2a: Convert and yield each chunk while preserving original
      // OpenRouter reports its routing decision on every SSE chunk; the
      // converter drops the field, so it is read from the raw chunk here.
      let routingProviderReported = false;
      // Resolved once per pipeline, not per chunk: the endpoint does not
      // change mid-stream.
      const openRouterEndpoint = isOpenRouterHostname(
        this.contentGeneratorConfig,
      );
      for await (const chunk of stream) {
        reportOpenAiChunk(telemetryAttempt, chunk);
        if (!routingProviderReported) {
          const provider = openRouterPayloadProvider(chunk);
          if (provider) {
            routingProviderReported = true;
            reportOpenRouterResponseAttributes(
              telemetryAttempt,
              openRouterEndpoint,
              { provider },
            );
          }
        }
        // Detect API errors returned as stream content.
        // Some providers return errors (e.g., TPM throttling) as a normal SSE chunk
        // with finish_reason="error_finish" and the error in delta.content,
        // instead of returning a proper HTTP error status.
        if ((chunk.choices?.[0]?.finish_reason as string) === 'error_finish') {
          const errorContent =
            chunk.choices?.[0]?.delta?.content?.trim() ||
            'Unknown stream error';
          throw new StreamContentError(errorContent);
        }

        const response = OpenAIContentConverter.convertOpenAIChunkToLlm(
          chunk,
          context,
        );

        const sanitization = context.protocolTagSanitized;
        if (sanitization) {
          context.protocolTagSanitized = undefined;
        }

        // Stage 2b: Filter empty responses to avoid downstream issues
        if (
          (response.candidates?.[0]?.content?.parts?.length ?? 0) === 0 &&
          !response.candidates?.[0]?.finishReason &&
          !response.usageMetadata &&
          // Preparation-only responses must reach ACP before arguments complete.
          getToolCallPreparations(response).length === 0
        ) {
          continue;
        }

        if (response.candidates?.[0]?.finishReason) {
          finishSeen = true;
        }

        if (
          pendingFinishProtocolTagSanitized &&
          pendingFinishResponse &&
          !response.candidates?.[0]?.finishReason &&
          response.candidates?.some(
            (candidate) => (candidate.content?.parts?.length ?? 0) > 0,
          )
        ) {
          throw new InvalidStreamError(
            'Model response continued after a finish reason.',
            'PROTOCOL_TAG_LEAK',
          );
        }

        // Stage 2c: Handle chunk merging for providers that send
        // finishReason and usageMetadata in separate chunks.
        // Once the merged finish response has been yielded, skip
        // further merging so trailing chunks don't duplicate the
        // function-call parts carried by the finish chunk.
        if (finishYielded) {
          // Finish already yielded — absorb any remaining usage
          // metadata but do NOT yield another response.
          // Note: pendingFinishResponse is guaranteed non-null here because
          // finishYielded is only set to true inside the `if (pendingFinishResponse)`
          // block below. TypeScript cannot infer this through the callback
          // assignment in handleChunkMerging, so an explicit cast is needed.
          if (response.usageMetadata) {
            const pending =
              pendingFinishResponse as GenerateContentResponse | null;
            if (pending) {
              pending.usageMetadata = response.usageMetadata;
            }
          }
          continue;
        }

        if (
          !pendingFinishResponse &&
          response.candidates?.[0]?.finishReason &&
          sanitization
        ) {
          pendingFinishProtocolTagSanitized = sanitization;
        }

        const shouldYield = this.handleChunkMerging(
          response,
          pendingFinishResponse,
          (mergedResponse) => {
            pendingFinishResponse = mergedResponse;
          },
        );

        if (shouldYield) {
          // If we have a pending finish response, yield it instead
          if (pendingFinishResponse) {
            logPendingProtocolTagSanitized(
              pendingFinishResponse,
              pendingFinishProtocolTagSanitized,
            );
            // Set before suspending rather than after: a consumer that throws
            // into this generator at the yield below never runs the statement
            // that follows it, and the error-path flush re-tests this flag
            // before deciding whether the response still needs delivering.
            this.settleParkedTruncationOverride(pendingFinishResponse, context);
            finishYielded = true;
            yield pendingFinishResponse;
            // Keep pendingFinishResponse alive so late-arriving usage
            // metadata can still be merged (see finishYielded block above).
          } else {
            contentYielded ||= hasNonThoughtCandidateParts(response);
            logPendingProtocolTagSanitized(response, sanitization);
            yield response;
          }
        }
      }

      if (
        context.pendingThinkingTagCandidate &&
        !context.pendingThinkingTagCandidate.closingTagName &&
        !/\S/.test(context.pendingThinkingTagCandidate.text)
      ) {
        const pendingParts = context.pendingUntrustedResponseParts;
        context.pendingThinkingTagCandidate = undefined;
        context.pendingUntrustedResponseParts = undefined;
        if (pendingParts?.length) {
          const response = new GenerateContentResponse();
          response.candidates = [
            {
              content: { parts: pendingParts, role: 'model' },
              index: 0,
            },
          ];
          // Held parts are whatever the converter had accumulated — plain
          // content, thought-marked reasoning, or both — so this goes through
          // the same predicate as every other yield site. LlmChat counts a
          // chunk as delivered on that same rule; if the two flags disagree
          // here, the error-path flush below withholds a parked tool call
          // whose replay gate is already shut.
          contentYielded ||= hasNonThoughtCandidateParts(response);
          yield response;
        }
      } else if (
        context.pendingThinkingTagCandidate ||
        (context.responseParsingOptions?.taggedThinkingTagsAfterReasoning &&
          context.taggedThinkingParser?.hasUnclosedThought())
      ) {
        throw new InvalidStreamError(
          'Model response leaked thinking tags.',
          'PROTOCOL_TAG_LEAK',
        );
      }

      // Below the leak verdict, so a turn about to be rejected as
      // PROTOCOL_TAG_LEAK never has its withheld tail handed over as ordinary
      // prose first; above the Stage 2d parked-finish yield, so released text
      // cannot land after the `finishReason` chunk.
      const flushedTail = logFlushedTrailingTag(
        flushTrailingThinkingTag(
          request.config?.abortSignal,
          context,
          finishSeen,
          // A clean end with no finish chunk is the absent-reason case the
          // converter's own mapper reports as STOP, so this tail belongs to a
          // finished turn and a complete orphan closer still has to be
          // stripped.
          true,
        ),
      );
      if (flushedTail) {
        contentYielded ||= hasNonThoughtCandidateParts(flushedTail);
        yield flushedTail;
      }

      // Stage 2d: If there's still a pending finish response at the end
      // (e.g. no usage chunk arrived after the finish chunk), yield it.
      if (pendingFinishResponse && !finishYielded) {
        logPendingProtocolTagSanitized(
          pendingFinishResponse,
          pendingFinishProtocolTagSanitized,
        );
        // Before the yield, for the reason given at the in-loop one above.
        this.settleParkedTruncationOverride(pendingFinishResponse, context);
        finishYielded = true;
        yield pendingFinishResponse;
      }
    } catch (error) {
      // Omni delivery-cache hygiene for mid-stream failures: DashScope
      // reports dead oss:// media after the 200 OK — either as an
      // error_finish SSE chunk (surfaced as StreamContentError above) or as
      // a stream error — so the non-streaming catch in
      // executeWithErrorHandling never sees it. Run the same conservative
      // invalidation here before any rethrow. Never throws; awaiting keeps
      // a fast retry from racing the cache file write.
      await this.invalidateOmniOssCacheOnError(openaiRequest, error);

      if (error instanceof InvalidStreamError) {
        throw error;
      }

      const flushedTail = logFlushedTrailingTag(
        flushTrailingThinkingTag(
          request.config?.abortSignal,
          context,
          finishSeen,
          // An error mid-stream is a truncation, not an absent reason: the
          // tail is released verbatim so a genuinely cut answer is not edited.
          false,
        ),
      );
      if (flushedTail) {
        contentYielded ||= hasNonThoughtCandidateParts(flushedTail);
        yield flushedTail;
      }

      // A finish chunk parked for the usage merge must not be lost when the
      // iterator throws before the trailing usage chunk arrives (e.g. a
      // gateway error frame landing where that tail would have been):
      // downstream completeness gates key on the finish reason to tell a
      // completed answer from a cut one. The flush sits below the
      // InvalidStreamError rethrow — a protocol-tag-leak stream must not
      // deliver one — and above the guard and StreamContentError rethrows so
      // every recoverable error class still sees it. The Stage 2d flush above
      // sets `finishYielded` before it suspends, so a consumer that throws
      // into this generator while it is parked on that yield cannot make this
      // flush deliver the same response a second time.
      //
      // A parked finish carrying a functionCall stays parked only while
      // nothing user-visible was delivered: the converter emits functionCall
      // parts only on the finish chunk, and releasing one here would flip
      // LlmChat's delivered flags (streamYieldedContentChunk,
      // streamYieldedFunctionCall) and shut the transport replay gate that
      // recovers exactly this cut. Once content has been yielded that gate
      // is already shut, so withholding buys no recovery — it would strand
      // the model's decided tool call: LlmChat would see prose, no
      // functionCall, and no finish reason, so the continuation arm would
      // resume over the delivered prose while the call never reaches
      // error-path persistence or the scheduler's repair flow. Releasing it
      // here puts the cut on the same footing as the Anthropic
      // deferred-batch release gate.
      // TypeScript narrows pendingFinishResponse to null here (its only
      // assignments sit inside the handleChunkMerging callback), so the
      // property access needs the same explicit cast as the finishYielded
      // merge above.
      const parked = pendingFinishResponse as GenerateContentResponse | null;
      const parkedHasToolCall = parked?.candidates?.some((candidate) =>
        candidate.content?.parts?.some((part) => part.functionCall),
      );
      if (
        pendingFinishResponse &&
        !finishYielded &&
        // A cancellation is not a stream failure to recover from: synthesising
        // a delivery here hands the consumer a finish it was never shown, and
        // cancellation persistence keeps whatever the consumer received.
        // Spelled exactly as the PROTOCOL_TAG_LEAK branch below spells it, so
        // one catch does not hold two notions of "aborted".
        request.config?.abortSignal?.aborted !== true &&
        (!parkedHasToolCall || contentYielded)
      ) {
        logPendingProtocolTagSanitized(
          pendingFinishResponse,
          pendingFinishProtocolTagSanitized,
        );
        // `contentYielded` is this pipeline's view of what was delivered, and
        // the consumer can still withhold a chunk it was handed — LlmChat's
        // protocol-tag suppression drops a leading-JSON chunk whole. Tag a
        // released tool call so the send loop, which knows what actually
        // reached the caller, can refuse to let it shut a replay gate that is
        // in fact still open.
        if (parkedHasToolCall) {
          markFlushedToolCallPark(pendingFinishResponse);
        }
        // Same invariant as the two normal delivery paths above: no parked
        // finish is handed to the consumer with an unsettled rewrite on it.
        this.settleParkedTruncationOverride(pendingFinishResponse, context);
        yield pendingFinishResponse;
        finishYielded = true;
      }

      // Re-throw StreamContentError directly so it can be handled by
      // the caller's retry logic (e.g., TPM throttling retry in sendMessageStream)
      if (error instanceof StreamContentError) {
        throw redactProxyError(error);
      }

      // Bypass handleError so callers retain the dedicated timeout type and
      // its idle/chunk/lifetime metadata for retry telemetry and diagnostics.
      // Both stream guards share the ETIMEDOUT code and the same retry path
      // (issue #8597).
      // Hoisted above the thinking-tag check: a drip-fed gateway cutting the
      // model mid-`<think>` would otherwise surface the guard's ETIMEDOUT as a
      // PROTOCOL_TAG_LEAK and burn the tag-leak retry budget instead of the
      // transport replay/continuation one the guard error is meant to ride.
      if (
        error instanceof StreamInactivityTimeoutError ||
        error instanceof StreamLifetimeExceededError
      ) {
        const isLifetime = error instanceof StreamLifetimeExceededError;
        const toolCallName =
          !finishSeen && error instanceof StreamInactivityTimeoutError
            ? context.toolCallParser?.getIncompleteToolCallName()
            : undefined;
        const timeoutError =
          toolCallName !== undefined &&
          error instanceof StreamInactivityTimeoutError
            ? new StreamInactivityTimeoutError(
                error.idleMs,
                error.chunksReceived,
                error.streamLifetimeMs,
                toolCallName,
              )
            : error;
        debugLogger.warn(
          isLifetime
            ? 'OpenAI stream lifetime cap exceeded'
            : 'OpenAI stream inactivity timeout',
          {
            chunksReceived: error.chunksReceived,
            // Wall clock, labelled apart from the cap so the two numbers in
            // the log reconcile the same way the error message does.
            wallClockMs: error.streamLifetimeMs,
            ...(isLifetime
              ? {
                  maxLifetimeMs: (error as StreamLifetimeExceededError)
                    .maxLifetimeMs,
                  progressChars: (error as StreamLifetimeExceededError)
                    .progressChars,
                }
              : { idleMs: (error as StreamInactivityTimeoutError).idleMs }),
            ...(timeoutError instanceof StreamInactivityTimeoutError &&
              timeoutError.openToolCallName !== undefined && {
                openToolCallName: timeoutError.openToolCallName,
              }),
          },
        );
        throw redactProxyError(timeoutError);
      }

      if (
        context.pendingThinkingTagCandidate?.closingTagName &&
        request.config?.abortSignal?.aborted !== true
      ) {
        context.pendingThinkingTagCandidate = undefined;
        context.pendingUntrustedResponseParts = undefined;
        throw new InvalidStreamError(
          'Model response leaked thinking tags.',
          'PROTOCOL_TAG_LEAK',
        );
      }

      // Use shared error handling logic
      await this.handleError(error, context, request);
    }
  }

  /**
   * Handle chunk merging for providers that send finishReason and usageMetadata separately.
   *
   * Strategy: When we encounter a finishReason chunk, we hold it and merge all subsequent
   * chunks into it until the stream ends. This ensures the final chunk contains both
   * finishReason and the most up-to-date usage information from any provider pattern.
   *
   * @param response Current Gemini response
   * @param pendingFinishResponse Finish response currently held for merging
   * @param setPendingFinish Callback to set pending finish response
   * @returns true if the response should be yielded, false if it should be held for merging
   */
  private handleChunkMerging(
    response: GenerateContentResponse,
    pendingFinishResponse: GenerateContentResponse | null,
    setPendingFinish: (response: GenerateContentResponse) => void,
  ): boolean {
    const isFinishChunk = response.candidates?.[0]?.finishReason;

    if (isFinishChunk) {
      if (pendingFinishResponse) {
        // Duplicate finish chunk (e.g. from OpenRouter providers that send two
        // finish_reason chunks for tool calls). The first finish response owns
        // the candidates, including functionCall parts. Merge only usageMetadata
        // from later finish chunks.
        if (response.usageMetadata) {
          pendingFinishResponse.usageMetadata = response.usageMetadata;
        }
        if (response.modelVersion) {
          pendingFinishResponse.modelVersion = response.modelVersion;
        }
        setPendingFinish(pendingFinishResponse);
      } else {
        // This is a finish reason chunk
        setPendingFinish(response);
      }
      return false; // Don't yield yet, wait for potential subsequent chunks to merge
    } else if (pendingFinishResponse) {
      // We have a pending finish chunk, merge this chunk's data into it
      const mergedResponse = new GenerateContentResponse();

      // Keep the finish reason from the previous chunk
      mergedResponse.candidates = pendingFinishResponse.candidates;

      // Merge usage metadata if this chunk has it
      if (response.usageMetadata) {
        mergedResponse.usageMetadata = response.usageMetadata;
      } else {
        mergedResponse.usageMetadata = pendingFinishResponse.usageMetadata;
      }

      // Copy other essential properties from the current response
      mergedResponse.responseId =
        response.responseId || pendingFinishResponse.responseId;
      mergedResponse.createTime =
        response.createTime || pendingFinishResponse.createTime;
      mergedResponse.modelVersion =
        response.modelVersion || pendingFinishResponse.modelVersion;
      mergedResponse.promptFeedback =
        response.promptFeedback || pendingFinishResponse.promptFeedback;

      setPendingFinish(mergedResponse);
      return true; // Yield the merged response
    }

    // Normal chunk
    return true;
  }

  /**
   * Settle a finish_reason rewrite the converter parked for want of usage
   * evidence, immediately before the parked finish response is delivered.
   *
   * The pipeline requests `stream_options.include_usage`, and under that
   * convention the chunk carrying `finish_reason` reports no usage — the
   * totals arrive on a later `choices: []` chunk, which handleChunkMerging
   * folds into the parked finish response and only then releases. That merge
   * is therefore the first point at which the rewrite can be corroborated, and
   * it happens before the yield, so the consumer only ever observes the
   * settled reason (QwenLM/qwen-code#12970).
   *
   * Downgrade-only and one-shot: the parked verdict is consumed here, and the
   * candidate is touched only while it still reads MAX_TOKENS, so a
   * provider-reported `length` is never rewritten.
   */
  private settleParkedTruncationOverride(
    response: GenerateContentResponse,
    context: RequestContext,
  ): void {
    const parked = context.pendingTruncationOverride;
    if (!parked) {
      return;
    }
    context.pendingTruncationOverride = undefined;
    const candidate = response.candidates?.[0];
    if (!candidate || candidate.finishReason !== FinishReason.MAX_TOKENS) {
      return;
    }
    const verdict = corroborateTruncationFromCompletionTokens(
      response.usageMetadata?.candidatesTokenCount,
      context.maxOutputTokens,
    );
    if (verdict === 'disproved') {
      candidate.finishReason = parked.finishReason;
      // Same withdrawal as the converter's immediate `disproved` branch, only
      // decided here because the usage totals arrived after the finish chunk.
      // The arguments were unterminated — that is why an override was parked
      // at all — so the guard has to stay armed through the downgrade.
      markToolCallArgumentsIncomplete(candidate.content?.parts);
    }
    debugLogger.debug('Settled a parked truncation override', {
      candidatesTokenCount:
        response.usageMetadata?.candidatesTokenCount ?? null,
      maxOutputTokens: context.maxOutputTokens ?? null,
      verdict,
      downgraded: verdict === 'disproved',
      from: FinishReason.MAX_TOKENS,
      to: candidate.finishReason,
    });
  }

  private async buildRequest(
    request: PromptCacheSharingParameters,
    userPromptId: string,
    context: RequestContext,
    isStreaming: boolean,
  ): Promise<OpenAI.Chat.ChatCompletionCreateParams> {
    const reasoningCapabilities = resolveReasoningForModel(
      this.config.cliConfig,
      this.contentGeneratorConfig,
      context.model,
    );
    const localReasoning = request.reasoningEffort
      ? requestLocalReasoning(
          this.config.cliConfig,
          this.contentGeneratorConfig,
          request.reasoningEffort,
          context.model,
        )
      : undefined;
    const convertedMessages = OpenAIContentConverter.convertLlmRequestToOpenAI(
      request,
      context,
    );
    const messages =
      reasoningCapabilities?.profile === 'deepseek-openai'
        ? convertedMessages.map(ensureReasoningContentOnAssistantMessage)
        : convertedMessages;

    // Apply provider-specific enhancements
    let baseRequest: OpenAI.Chat.ChatCompletionCreateParams = {
      messages,
      ...this.buildGenerateContentConfig({ ...request, model: context.model }),
      ...this.buildResponseFormat(request),
      model: context.model,
    };

    if (localReasoning) {
      if (request.config?.thinkingConfig?.includeThoughts === false) {
        throw new Error(
          'This request disables thinking and cannot use --reasoning-effort.',
        );
      }
      const { samplingParams, extra_body } = this.contentGeneratorConfig;
      const sampled = samplingParams?.['reasoning'];
      const raw = asObject(extra_body?.['reasoning'] ?? sampled);
      // Use the flat Chat Completions field for custom routes. The default
      // provider clamps nested max to xhigh. Preserve verbatim raw controls.
      const flat =
        !reasoningCapabilities &&
        !isOpenRouterHostname(this.contentGeneratorConfig);
      const { effort: _effort, ...siblings } = localReasoning;
      baseRequest = {
        ...baseRequest,
        ...(sampled === undefined && {
          reasoning: flat ? siblings : localReasoning,
        }),
        ...(flat &&
          isReasoningEffortPlaceholder(raw?.['effort']) &&
          profileReasoning('openai-effort', localReasoning)),
      };
    }

    if (isStreaming) {
      (
        baseRequest as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming
      ).stream = true;
      baseRequest.stream_options = { include_usage: true };
    } else {
      // Explicit false required: some gateways default to SSE when the field is absent.
      (
        baseRequest as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming
      ).stream = false;
    }

    const generation = {
      ...this.contentGeneratorConfig,
      model: context.model,
      thinkingMandatory: this.requiresThinking(context.model),
      ...(localReasoning && { reasoning: localReasoning }),
    };
    const effectiveReasoning = getEffectiveReasoning(
      generation,
      reasoningCapabilities,
    );
    // An inferred nested default must not compete with an explicit flat tier.
    // Undeclared DeepSeek still needs the default to emit its non-effort field;
    // its profile flattener removes the temporary nested object.
    if (
      reasoningCapabilities &&
      !('reasoning' in baseRequest) &&
      effectiveReasoning &&
      (!this.hasExplicitOpenRouterEffort(context.model) ||
        (resolveReasoningDeclaration(
          this.config.cliConfig,
          this.contentGeneratorConfig,
          context.model,
        ) === undefined &&
          getBuiltinDeepSeekReasoning({
            ...this.contentGeneratorConfig,
            model: context.model,
          }) !== undefined)) &&
      request.config?.thinkingConfig?.includeThoughts !== false
    ) {
      baseRequest = {
        ...baseRequest,
        reasoning: effectiveReasoning,
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
    }
    const isDashScope = DashScopeOpenAICompatibleProvider.isDashScopeProvider(
      this.contentGeneratorConfig,
    );
    const extraReasoning =
      this.contentGeneratorConfig.extra_body?.['reasoning'];
    // The provider merges extra_body after flattening, so a generated flat
    // default would survive alongside the user's nested effort.
    const nestedOverridesDefault =
      extraReasoning !== undefined &&
      !(generation.reasoning && generation.reasoning.effort) &&
      getGenericEffortOverride(generation, reasoningCapabilities) !== undefined;
    // A `reasoning` object the user put in `samplingParams` ships verbatim (the
    // contract `clampConfiguredReasoningEffort` keeps), so the capability
    // mapping must leave it for the provider hook to translate.
    if (
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      ((!reasoningCapabilities?.profile &&
        !nestedOverridesDefault &&
        !getBuiltinDeepSeekReasoning({
          ...this.contentGeneratorConfig,
          model: context.model,
        })) ||
        extraReasoning === undefined) &&
      (reasoningCapabilities?.profile ||
        !isOpenRouterHostname(this.contentGeneratorConfig))
    ) {
      baseRequest = applyConfiguredReasoningEffort(
        baseRequest,
        reasoningCapabilities,
      );
    }

    // Add tools if present and non-empty.
    // Some providers reject tools: [] (empty array), so skip when there are no tools.
    if (request.config?.tools && request.config.tools.length > 0) {
      baseRequest.tools = await OpenAIContentConverter.convertLlmToolsToOpenAI(
        request.config.tools,
        this.contentGeneratorConfig.schemaCompliance ?? 'auto',
        DashScopeOpenAICompatibleProvider.isDashScopeProvider({
          ...this.contentGeneratorConfig,
          baseUrl: this.client.baseURL,
        }),
      );

      // Map Gemini-style toolConfig.functionCallingConfig.mode to OpenAI's
      // tool_choice so structured side queries (e.g. the AUTO-mode
      // classifier's respond_in_schema) can force the model to emit a tool
      // call instead of free-texting. Without this, thinking-heavy models
      // may consume the tiny output budget on reasoning and skip the tool.
      const fcMode = request.config?.toolConfig?.functionCallingConfig?.mode;
      if (fcMode === 'ANY') {
        (baseRequest as unknown as Record<string, unknown>)['tool_choice'] =
          'required';
      } else if (fcMode === 'NONE') {
        (baseRequest as unknown as Record<string, unknown>)['tool_choice'] =
          'none';
      }
    }

    // Let provider enhance the request (e.g., add metadata, cache control)
    let providerRequest = this.config.provider.buildRequest(
      baseRequest,
      userPromptId,
      trailingReattachPartCount(request.contents),
      request.promptCacheSystemOnly === true,
    );
    if (
      reasoningCapabilities?.profile === 'openai-reasoning' &&
      getBuiltinKimiK3Reasoning({
        ...this.contentGeneratorConfig,
        model: context.model,
      }) &&
      'reasoning' in providerRequest &&
      isReasoningEffortPlaceholder(providerRequest.reasoning_effort)
    ) {
      delete providerRequest.reasoning_effort;
    }
    if (
      this.contentGeneratorConfig.enableCacheControl !== false &&
      isOfficialOpenAIEndpoint(this.contentGeneratorConfig)
    ) {
      providerRequest = applyOfficialOpenAIPromptCaching(
        providerRequest,
        this.config.cliConfig.getSessionId?.(),
        request.promptCacheSharing === true,
        isInForkExecution() ? undefined : (getCurrentAgentId() ?? undefined),
      );
    }

    // Reasoning is disabled when either:
    //   - the per-request opt-out is set (forked queries for suggestions),
    //   - the config-level opt-out is set (`reasoning: false`).
    // In both cases we want the wire shape to actually disable thinking,
    // not just remove the effort knob — otherwise providers whose default
    // is "thinking enabled" (DeepSeek V4+, qwen3) keep paying thinking
    // latency/cost.
    //
    // Exception: `thinkingMandatory` marks models that reject
    // `enable_thinking: false` with a 400 (e.g. qwen3.8-max-preview on
    // DashScope Token Plan gateways — set by the preset, or by users via
    // model generation config). For these, never emit the disable on the
    // wire: a "disabled" shape is a guaranteed request failure, so the flag
    // also overrides the config-level `reasoning: false` opt-out.
    const model = (context.model ?? '').toLowerCase();
    const qwenModel = qwenReasoningModelId(context.model ?? '').toLowerCase();
    const isQwen = isQwenReasoningModel(context.model ?? '');
    const explicitThinkingMandatory =
      reasoningCapabilities?.canDisable === false ||
      generation.thinkingMandatory;
    const profile = reasoningCapabilities?.profile;
    const thinkingMandatory =
      explicitThinkingMandatory ||
      (!profile &&
        getGptReasoningCapabilities(model)?.thinkingMandatory === true);
    const reasoningDisabled =
      request.config?.thinkingConfig?.includeThoughts === false ||
      generation.reasoning === false;
    if (
      (profile === 'openai-effort' || profile === 'dashscope-effort') &&
      isReasoningEffortPlaceholder(providerRequest.reasoning_effort) &&
      effectiveReasoning &&
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      this.contentGeneratorConfig.extra_body?.['reasoning'] === undefined
    )
      providerRequest.reasoning_effort =
        effectiveReasoning.effort as typeof providerRequest.reasoning_effort;
    if (reasoningDisabled && profile) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      if (
        !thinkingMandatory ||
        request.config?.thinkingConfig?.includeThoughts === false
      ) {
        delete typed['reasoning'];
        delete typed['reasoning_effort'];
      }
      if (!thinkingMandatory) {
        if (isDashScope && profile === 'dashscope-effort') {
          delete typed['thinking_budget'];
          delete typed['enable_thinking'];
        }
        const template = asObject(typed['chat_template_kwargs']);
        Object.assign(
          typed,
          profileReasoning(profile, false, reasoningCapabilities?.disableField),
        );
        if (profile === 'qwen-chat-template') {
          delete typed['enable_thinking'];
          typed['chat_template_kwargs'] = {
            ...template,
            enable_thinking: false,
          };
        } else if (reasoningCapabilities?.disableField === 'enable_thinking') {
          delete typed['reasoning_effort'];
          typed['enable_thinking'] = false;
        }
        if (
          isOpenRouterHostname(this.contentGeneratorConfig) &&
          resolveReasoningDeclaration(
            this.config.cliConfig,
            this.contentGeneratorConfig,
            context.model,
          ) === undefined
        ) {
          delete typed['enable_thinking'];
          delete typed['reasoning_effort'];
          typed['reasoning'] = { enabled: false };
        }
      }
    } else if (reasoningDisabled) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      // Provider buildRequest doesn't auto-inject `enable_thinking`, so a
      // guarded `in typed` check would never fire for default qwen3 configs.
      // Hostname + model-name gate avoids leaking this qwen-specific field
      // to non-qwen routings on the same DashScope hostname (GLM uses
      // `extra_body.thinking.enabled`, DeepSeek-on-DashScope uses
      // `thinking: { type: 'disabled' }`; sending `enable_thinking` to them
      // is at best a no-op, at worst forwarded upstream and rejected).
      //
      // Gate on the *wire* model (`context.model`, i.e.
      // `request.model || contentGeneratorConfig.model` — the same value
      // baseRequest.model is built from above), not on the config model. A
      // request-level model override would otherwise desync the gate from
      // what actually ships: a qwen config with a non-qwen request model
      // would leak the field, and a non-qwen config with a qwen request
      // model would miss the disable signal (the regression).
      if (!thinkingMandatory && isQwen) {
        if (isDashScope) {
          if (isTieredEffortWireModel(context.model, reasoningCapabilities)) {
            // The tier-native family reads reasoning_effort, not the
            // boolean: emit the canonical disable in the knob it reads
            // (the strip below preserves 'none'). Drop a user-supplied
            // thinking_budget too — DashScope rejects it alongside
            // reasoning_effort.
            delete typed['enable_thinking'];
            delete typed['thinking_budget'];
            typed['reasoning_effort'] = 'none';
          } else {
            typed['enable_thinking'] = false;
          }
        } else {
          // Non-DashScope OpenAI-compatible servers (vLLM, SGLang, ...) render
          // the model's chat template server-side and read the thinking switch
          // from `chat_template_kwargs`, not a top-level `enable_thinking`
          // (which they silently ignore). Send it there so hybrid qwen models
          // actually stop emitting <think> when reasoning is disabled — e.g.
          // the auto-mode permission classifier's short structured-output
          // calls, which otherwise spend their small token budget on thinking
          // and fail closed. Servers that don't recognise `chat_template_kwargs`
          // ignore the unknown field, so the switch is a harmless no-op there.
          //
          // Drop any top-level `enable_thinking` a provider preset injected via
          // extra_body (provider-config.ts emits it for models configured with
          // `enableThinking: true`): leaving it would contradict the
          // `chat_template_kwargs` opt-out on servers that honour both, and
          // keeps this path from leaking the qwen-specific field top-level.
          delete typed['enable_thinking'];
          const existing = (typed['chat_template_kwargs'] ?? {}) as Record<
            string,
            unknown
          >;
          typed['chat_template_kwargs'] = {
            ...existing,
            enable_thinking: false,
          };
        }
      }
      if (!thinkingMandatory) {
        if (reasoningCapabilities?.disableField === 'reasoning_effort') {
          delete typed['enable_thinking'];
          delete typed['thinking_budget'];
          typed['reasoning_effort'] = 'none';
        } else if (reasoningCapabilities?.disableField === 'enable_thinking') {
          typed['enable_thinking'] = false;
        }
      }
      // Strip reasoning config — extra_body could inject it, overriding
      // buildReasoningConfig's decision to return {} for disabled thinking.
      // The provider hook (e.g. DeepSeekOpenAICompatibleProvider.buildRequest
      // → translateReasoningEffort) runs earlier in this same pass and may
      // have flattened the nested `reasoning` into a top-level
      // `reasoning_effort`, so we strip both shapes here.
      if ('reasoning' in typed) {
        delete typed['reasoning'];
      }
      if ('reasoning_effort' in typed && typed['reasoning_effort'] !== 'none') {
        delete typed['reasoning_effort'];
      }
      const gptReasoning = getGptReasoningCapabilities(model);
      if (
        gptReasoning &&
        !reasoningCapabilities &&
        !gptReasoning.thinkingMandatory &&
        !thinkingMandatory &&
        !isOpenRouterHostname(this.contentGeneratorConfig)
      ) {
        typed['reasoning_effort'] = 'none';
      }
      // DeepSeek V4+ defaults `thinking.type` to `'enabled'`, so removing
      // the effort knob alone leaves thinking on. Emit the explicit
      // `thinking: { type: 'disabled' }` shape from DeepSeek's API spec.
      // Hostname-gated: self-hosted DeepSeek (sglang/vllm) or older
      // DeepSeek versions may not accept the V4 thinking parameter, so
      // we don't push it there. See https://api-docs.deepseek.com/.
      if (
        isDeepSeekHostname(this.contentGeneratorConfig) ||
        reasoningCapabilities?.disableField === 'thinking'
      ) {
        typed['thinking'] = { type: 'disabled' };
      }
      // OpenRouter's thinking switch is the provider-level `reasoning`
      // parameter (`reasoning: { enabled: false }`, see
      // https://openrouter.ai/docs/features/reasoning-tokens). The shapes
      // emitted above are ignored by the gateway, and the strip just above
      // removes any `reasoning` object a provider hook injected — so
      // thinking-capable models routed through OpenRouter keep thinking on.
      // That breaks the AUTO-mode classifier's stage-1 side query (#9757):
      // the 256-token budget is spent on reasoning, the forced
      // respond_in_schema tool call never ships, and the classifier
      // fail-closes. Must be emitted after the strip, which runs later
      // than the provider buildRequest hook.
      //
      // Provider-level, not model-family-gated: unlike `enable_thinking`
      // (a qwen-family wire field that leaks upstream on non-qwen
      // routings), `reasoning` is an OpenRouter API parameter the gateway
      // applies to whatever model supports it. `thinkingMandatory` models
      // stay exempt: a disable shape they reject would be a guaranteed
      // request failure.
      if (
        !thinkingMandatory &&
        isOpenRouterHostname(this.contentGeneratorConfig)
      ) {
        typed['reasoning'] = { enabled: false };
      }
    }

    if (reasoningDisabled && !thinkingMandatory) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      if (isQwen) delete typed['thinking_budget'];
      // User `extra_body` can explicitly enable thinking on custom/non-Qwen
      // gateways (e.g. `enable_thinking: true`). If an earlier branch already
      // emitted a gateway-native disable switch, drop the contradicting opt-in
      // instead of sending both; otherwise flip explicit opt-ins to false
      // without inventing the field on endpoints that never declared it.
      const hasNativeDisable =
        typed['reasoning_effort'] === 'none' ||
        asObject(typed['reasoning'])?.['enabled'] === false ||
        asObject(typed['thinking'])?.['type'] === 'disabled';
      if (typed['enable_thinking'] === true) {
        if (hasNativeDisable) {
          delete typed['enable_thinking'];
        } else {
          typed['enable_thinking'] = false;
        }
      }
      const chatTemplateKwargs = asObject(typed['chat_template_kwargs']);
      if (chatTemplateKwargs?.['enable_thinking'] === true) {
        if (hasNativeDisable) {
          const { enable_thinking: _dropped, ...rest } = chatTemplateKwargs;
          if (Object.keys(rest).length === 0) {
            delete typed['chat_template_kwargs'];
          } else {
            typed['chat_template_kwargs'] = rest;
          }
        } else {
          typed['chat_template_kwargs'] = {
            ...chatTemplateKwargs,
            enable_thinking: false,
          };
        }
      }
    }

    if (thinkingMandatory) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      const isOpenRouter = isOpenRouterHostname(this.contentGeneratorConfig);
      let shouldRestoreReasoning = false;
      let strippedDisable = false;
      if (typed['enable_thinking'] === false) {
        delete typed['enable_thinking'];
        strippedDisable = true;
      }
      // `reasoning_effort: 'none'` is the tiered family's canonical disable
      // shape (the provider canonicalizes the extra_body escape hatch into
      // it); a thinking-mandatory model rejects it like the boolean shapes.
      if (typed['reasoning_effort'] === 'none') {
        delete typed['reasoning_effort'];
        shouldRestoreReasoning = true;
        strippedDisable = true;
      }
      const thinking = asObject(typed['thinking']);
      if (thinking?.['type'] === 'disabled') {
        const remaining = { ...thinking };
        delete remaining['type'];
        if (Object.keys(remaining).length > 0) typed['thinking'] = remaining;
        else delete typed['thinking'];
        strippedDisable = true;
      }
      const chatTemplateKwargs = typed['chat_template_kwargs'] as
        | Record<string, unknown>
        | undefined;
      if (chatTemplateKwargs?.['enable_thinking'] === false) {
        const remaining = { ...chatTemplateKwargs };
        delete remaining['enable_thinking'];
        if (Object.keys(remaining).length > 0) {
          typed['chat_template_kwargs'] = remaining;
        } else {
          delete typed['chat_template_kwargs'];
        }
        strippedDisable = true;
      }
      if (request.config?.thinkingConfig?.includeThoughts !== false) {
        const reasoning = asObject(typed['reasoning']);
        const hasDisabledReasoning =
          typed['reasoning'] === false ||
          reasoning?.['enabled'] === false ||
          reasoning?.['effort'] === 'none';
        if (hasDisabledReasoning) {
          const remaining = normalizeMandatoryReasoning(
            reasoning ?? {},
            mandatoryReasoningLadder(
              String(typed['model'] ?? ''),
              reasoningCapabilities,
            ),
          );
          if (Object.keys(remaining).length > 0) {
            typed['reasoning'] = remaining;
          } else {
            delete typed['reasoning'];
          }
          shouldRestoreReasoning = true;
          strippedDisable = true;
        }
      }
      if (
        shouldRestoreReasoning &&
        effectiveReasoning &&
        request.config?.thinkingConfig?.includeThoughts !== false
      ) {
        restoreReasoningDefaults(
          typed,
          effectiveReasoning,
          reasoningCapabilities,
          isOpenRouter,
          'mandatory',
        );
      }
      if (strippedDisable) {
        this.warnMandatoryReasoningRewrite(typed);
      }
    }

    const typed = providerRequest as unknown as Record<string, unknown>;
    // Raw reasoning replaces the whole object. Restore missing defaults
    // after the provider merge without overriding explicit controls.
    if (
      localReasoning &&
      (!profile ||
        profile === 'openai-effort' ||
        profile === 'openai-reasoning')
    ) {
      const raw = asObject(
        extraReasoning ?? generation.samplingParams?.['reasoning'],
      );
      const nested = asObject(typed['reasoning']);
      if (raw && nested && !isPositiveReasoningBudget(nested['max_tokens'])) {
        if (
          raw['budget_tokens'] === undefined &&
          isPositiveReasoningBudget(localReasoning.budget_tokens)
        ) {
          typed['reasoning'] = {
            budget_tokens: localReasoning.budget_tokens,
            ...nested,
          };
        }
        if (isReasoningEffortPlaceholder(raw['effort'])) {
          restoreReasoningDefaults(
            typed,
            localReasoning,
            reasoningCapabilities,
            isOpenRouterHostname(generation),
            'explicit',
          );
        }
      }
    }
    const reasoningEffort = typed['reasoning_effort'];
    const thinkingBudget = typed['thinking_budget'];
    // DashScope rejects forced tool selection while thinking is enabled
    // ("The tool_choice parameter does not support being set to required or
    // object in thinking mode"). Both field clauses are family-gated like
    // the disable path above: `enable_thinking` and `reasoning_effort` are
    // qwen thinking switches, but on non-qwen models sharing the endpoint
    // they are opaque parameters that do not put the request in thinking
    // mode (GLM reads `thinking.enabled`, DeepSeek `thinking.type`), and
    // dropping `required` there only degrades their forced-tool side
    // queries. `explicitThinkingMandatory` stays ungated: it is explicit
    // "thinking is on" knowledge, model-agnostic by design.
    if (
      isDashScope &&
      typed['tool_choice'] === 'required' &&
      (explicitThinkingMandatory ||
        (isQwen &&
          (typed['enable_thinking'] === true ||
            (thinkingBudget != null && typed['enable_thinking'] !== false) ||
            (typeof reasoningEffort === 'string' &&
              reasoningEffort !== 'none'))))
    ) {
      debugLogger.debug(
        'DashScope: dropping tool_choice=required while thinking is enabled',
        { model, reasoningEffort, thinkingBudget, explicitThinkingMandatory },
      );
      delete typed['tool_choice'];
    }

    // The subscription gateway uses budget fields, including after the generic
    // Qwen disable path above has selected a chat-template switch.
    let injectedThinkingBudget = false;
    if (
      this.contentGeneratorConfig.authType === 'qwen-subscription' &&
      (reasoningDisabled || effectiveReasoning !== undefined)
    ) {
      delete typed['reasoning'];
      delete typed['reasoning_effort'];
      const template = asObject(typed['chat_template_kwargs']);
      if (template && 'enable_thinking' in template) {
        const { enable_thinking: _enableThinking, ...rest } = template;
        if (Object.keys(rest).length) typed['chat_template_kwargs'] = rest;
        else delete typed['chat_template_kwargs'];
      }
      const enabled =
        thinkingMandatory ||
        (!reasoningDisabled && typed['enable_thinking'] !== false);
      typed['enable_thinking'] = enabled;
      if (!enabled) {
        delete typed['thinking_budget'];
      } else if (
        effectiveReasoning &&
        effectiveReasoning.effort &&
        typed['thinking_budget'] === undefined
      ) {
        injectedThinkingBudget = true;
        // qwen4-max's thinking_budget ladder differs from qwen3.8: the server
        // maps 1-4096->low, 4097-131072->high, 131073-262144->xhigh. Scoped to
        // qwen4-max so other qwen4* and qwen3.8 subscription models keep their
        // shipped budget table.
        typed['thinking_budget'] = model.startsWith('qwen4-max')
          ? {
              low: 4096,
              medium: 131072,
              high: 131072,
              xhigh: 262144,
              max: 262144,
            }[effectiveReasoning.effort]
          : {
              low: 4096,
              medium: 16384,
              high: 32768,
              xhigh: 32768,
              max: 32768,
            }[effectiveReasoning.effort];
      }
    }

    // qwen4-max caps non-thinking output at 131,072 tokens (thinking mode
    // allows 262,144). The auto budget is sized for thinking mode and exempt
    // from the flat output ceiling, so once thinking is disabled a short-prompt
    // request would otherwise ship max_tokens=262,144 and exceed the
    // non-thinking range (400). Clamp it here, where the disable shape is final
    // (the provider's own cap runs before this reasoning shaping). Gate on the
    // final wire shape, not the endpoint: the subscription gateway is not
    // DashScope-detected yet ships enable_thinking:false through this same
    // path, and generic hosts disable via chat_template_kwargs instead, so
    // the clamp stays off there.
    if (
      qwenModel.startsWith('qwen4-max') &&
      (typed['reasoning_effort'] === 'none' ||
        typed['enable_thinking'] === false)
    ) {
      const maxTokens = providerRequest.max_tokens;
      if (
        typeof maxTokens === 'number' &&
        maxTokens > QWEN4_NON_THINKING_OUTPUT_CAP
      ) {
        providerRequest.max_tokens = QWEN4_NON_THINKING_OUTPUT_CAP;
      }
      // The budget may travel under a provider key instead of max_tokens
      // (e.g. a samplingParams.max_completion_tokens escape hatch); clamp
      // those to the same non-thinking cap so that path is not exempt.
      clampProviderOutputBudgetKeys(typed, QWEN4_NON_THINKING_OUTPUT_CAP);
    }

    const requestLimit = request.config?.maxOutputTokens;
    if (retryContext.getStore()?.singleAttempt && requestLimit !== undefined) {
      const limit = Math.min(
        requestLimit,
        getWireOutputBudget(baseRequest) ?? requestLimit,
        getWireOutputBudget(providerRequest) ?? requestLimit,
      );
      // Keep a provider's chosen output field, without sending a conflicting
      // max_tokens alongside it. The request's cap applies after extra_body.
      if (hasProviderOutputBudgetKey(typed)) {
        delete providerRequest.max_tokens;
        for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
          const value = typed[key];
          if (value === undefined) continue;
          typed[key] =
            typeof value === 'number' && value > 0
              ? Math.min(value, limit)
              : limit;
        }
      } else {
        providerRequest.max_tokens = limit;
      }
      delete typed['max_output_tokens'];
    }
    // From qwen4 on, max_tokens caps thinking plus answer and the gateway
    // rejects a thinking_budget at or above it (400). The window clamp can push
    // max_tokens below the ladder budget before compaction runs (#17258), so
    // reserve answer space for injected budgets. Preserve explicit budgets
    // unless they would make the request invalid.
    const outputBudget = getWireOutputBudget(providerRequest);
    const wireBudget = typed['thinking_budget'];
    if (
      qwenModel.startsWith('qwen4') &&
      typeof wireBudget === 'number' &&
      outputBudget !== undefined &&
      (injectedThinkingBudget || wireBudget >= outputBudget)
    ) {
      const answerRoom = Math.min(
        QWEN_ANSWER_TOKENS,
        Math.max(1, Math.floor(outputBudget / 2)),
      );
      typed['thinking_budget'] = Math.min(
        wireBudget,
        outputBudget - answerRoom,
      );
    }
    // An empty generated object can mark thinking as enabled internally. Any
    // provider-specific enable flag has been encoded by this point.
    const wireReasoning = asObject(typed['reasoning']);
    if (
      wireReasoning &&
      Object.keys(wireReasoning).length === 0 &&
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      this.contentGeneratorConfig.extra_body?.['reasoning'] === undefined
    ) {
      delete typed['reasoning'];
    }
    if (localReasoning) {
      confirmReasoningEffortOnWire(
        typed,
        context.model,
        this.contentGeneratorConfig,
        localReasoning,
        profile &&
          profileReasoning(
            profile,
            localReasoning,
            reasoningCapabilities?.disableField,
          ),
      );
    }
    return providerRequest;
  }

  private buildResponseFormat(
    request: PromptCacheSharingParameters,
  ): Pick<OpenAI.Chat.ChatCompletionCreateParams, 'response_format'> {
    // `response_format` (both `json_object` and the strict `json_schema`
    // variant) is official-OpenAI-specific wire shape. Third-party
    // OpenAI-compatible endpoints reject it (DeepSeek accepts only
    // text/json_object; older vLLM builds and validating gateways refuse
    // unknown fields), and this pipeline never sent the field before this
    // feature. Gate on the official endpoint, same precedent as the
    // prompt-caching feature above.
    if (!isOfficialOpenAIEndpoint(this.contentGeneratorConfig)) return {};
    if (request.config?.responseMimeType !== 'application/json') return {};
    const schema =
      request.config.responseJsonSchema ?? request.config.responseSchema;
    if (!schema) return { response_format: { type: 'json_object' } };
    const strictSchema = normalizeOpenAIStrictSchema(schema);
    if (!strictSchema) return { response_format: { type: 'json_object' } };
    return {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          schema: strictSchema,
          strict: true,
        },
      },
    };
  }

  private requiresThinking(model: string): boolean {
    const normalizedModel = model.toLowerCase();
    return (
      (retryContext.getStore()?.requiredThinking !== 'preserve-disable' &&
        this.requiredThinkingModels.has(normalizedModel)) ||
      (this.contentGeneratorConfig.thinkingMandatory === true &&
        normalizedModel ===
          (this.contentGeneratorConfig.model ?? '').toLowerCase())
    );
  }

  private buildGenerateContentConfig(
    request: GenerateContentParameters,
  ): Record<string, unknown> {
    const defaultSamplingParams =
      this.config.provider.getDefaultGenerationConfig();
    const configSamplingParams = filterIsolatedModelOverrides(
      this.contentGeneratorConfig.samplingParams,
    );

    // Helper function to get parameter value with priority: config > request > default
    const getParameterValue = <T>(
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof request.config>,
    ): T | undefined => {
      const configValue = configSamplingParams?.[configKey] as T | undefined;
      const requestValue = requestKey
        ? (request.config?.[requestKey] as T | undefined)
        : undefined;
      const defaultValue = requestKey
        ? (defaultSamplingParams[requestKey] as T)
        : undefined;

      if (configValue !== undefined) return configValue;
      if (requestValue !== undefined) return requestValue;
      return defaultValue;
    };

    // Helper function to conditionally add parameter if it has a value
    const addParameterIfDefined = <T>(
      key: string,
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof request.config>,
    ): Record<string, T | undefined> => {
      const value = getParameterValue<T>(configKey, requestKey);

      return value !== undefined ? { [key]: value } : {};
    };

    // When samplingParams is set, its keys pass through to the wire verbatim.
    // This lets users target provider-specific parameter names
    // (e.g. `max_completion_tokens` for GPT-5 / o-series) without a client release.
    // No output budget escapes the window clamp, whatever key it travels under:
    //   - max_tokens is a ceiling, not an exemption — when both a config
    //     max_tokens and the (clamped) request maxOutputTokens are present the
    //     smaller wins; when samplingParams omits max_tokens the clamped request
    //     value is injected.
    //   - A provider-specific output-budget key (max_completion_tokens,
    //     max_new_tokens) is clamped in place to the window instead — we do NOT
    //     also inject max_tokens, since sending the pair double-specifies the
    //     budget and some endpoints (o-series) reject it. Its value only shrinks
    //     when the window is tight; when there is room it passes through as-is.
    // So `prompt + max_tokens ≤ window` holds for samplingParams users too,
    // matching the Anthropic path.
    if (configSamplingParams !== undefined) {
      const rawEffort = {
        ...configSamplingParams,
        ...this.contentGeneratorConfig.extra_body,
      }['reasoning_effort'];
      // Both the OpenRouter sibling-preservation path and the GPT default path
      // spread the same computed defaults under the raw sampling params, so
      // resolve them at most once per request.
      const needsReasoningDefaults =
        configSamplingParams['reasoning'] === undefined &&
        (this.hasExplicitOpenRouterEffort(request.model) ||
          (getGptReasoningCapabilities(
            request.model || this.contentGeneratorConfig.model,
          ) &&
            (isReasoningEffortPlaceholder(
              configSamplingParams['reasoning_effort'],
            ) ||
              isReasoningEffortPlaceholder(rawEffort))));
      const samplingParams = {
        ...(needsReasoningDefaults
          ? this.buildReasoningConfig(request)
          : undefined),
        ...configSamplingParams,
      };
      const requestMaxTokens = request.config?.maxOutputTokens;
      const maxTokens =
        reconcileMaxTokens(configSamplingParams.max_tokens, requestMaxTokens) ??
        configSamplingParams.max_tokens ??
        (hasProviderOutputBudgetKey(configSamplingParams)
          ? undefined
          : requestMaxTokens);
      // Single exit: whatever the branch decided about max_tokens, any
      // provider-specific output-budget key in the result is clamped to the
      // window too — a config carrying both max_tokens and e.g.
      // max_completion_tokens must not leak the provider key unclamped.
      return clampProviderOutputBudgetKeys(
        maxTokens !== undefined
          ? { ...samplingParams, max_tokens: maxTokens }
          : { ...samplingParams },
        requestMaxTokens,
      );
    }

    const params: Record<string, unknown> = {
      // Parameters with request fallback but no defaults
      ...addParameterIfDefined('temperature', 'temperature', 'temperature'),
      ...addParameterIfDefined('top_p', 'top_p', 'topP'),

      // Max tokens (special case: different property names)
      ...addParameterIfDefined('max_tokens', 'max_tokens', 'maxOutputTokens'),

      // Config-only parameters (no request fallback)
      ...addParameterIfDefined('top_k', 'top_k', 'topK'),
      ...addParameterIfDefined('repetition_penalty', 'repetition_penalty'),
      ...addParameterIfDefined(
        'presence_penalty',
        'presence_penalty',
        'presencePenalty',
      ),
      ...addParameterIfDefined(
        'frequency_penalty',
        'frequency_penalty',
        'frequencyPenalty',
      ),
      ...this.buildReasoningConfig(request),
    };

    return params;
  }

  /** Reports a stripped disable shape once per wire model, naming what ships. */
  private warnMandatoryReasoningRewrite(
    request: Record<string, unknown>,
  ): void {
    const model = String(request['model'] ?? this.contentGeneratorConfig.model);
    if (this.reasoningRewriteWarnedModels.has(model)) return;
    this.reasoningRewriteWarnedModels.add(model);
    const nested = asObject(request['reasoning']);
    const effort = nested?.['effort'] ?? request['reasoning_effort'];
    const budget = nested?.['max_tokens'];
    const outcome =
      typeof effort === 'string' && effort
        ? `reasoning effort '${effort}'`
        : isPositiveReasoningBudget(budget)
          ? `a reasoning budget of ${String(budget)} tokens`
          : "the model's mandatory reasoning default";
    debugLogger.warn(
      `reasoning disable shape removed for ${model}: request uses ${outcome}`,
    );
  }

  private hasExplicitOpenRouterEffort(model?: string): boolean {
    return hasOpenRouterReasoningEffortOverride(
      this.config.cliConfig,
      this.contentGeneratorConfig,
      model || this.contentGeneratorConfig.model,
    );
  }

  private buildReasoningConfig(
    request: GenerateContentParameters,
  ): Record<string, unknown> {
    // Reasoning configuration for OpenAI-compatible endpoints is highly fragmented.
    // For example, across common providers and models:
    //
    //   - deepseek-reasoner — thinking is enabled by default and cannot be disabled
    //   - glm-4.7 — thinking is enabled by default; can be disabled via `extra_body.thinking.enabled`
    //   - kimi-k2-thinking — thinking is enabled by default and cannot be disabled
    //   - gpt-5.x / gpt-6-astra — defaults and disable support depend on the model
    //   - qwen3 series — model-dependent; emitted as `enable_thinking: false`
    //                           on DashScope endpoints when reasoning is disabled
    //
    // Given this inconsistency, we avoid mapping values and only pass through the
    // configured reasoning object when explicitly enabled. This keeps provider- and
    // model-specific semantics intact while honoring request-level opt-out.

    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return {};
    }

    const model = request.model || this.contentGeneratorConfig.model;
    const resolved = resolveReasoningForModel(
      this.config.cliConfig,
      this.contentGeneratorConfig,
      request.model,
    );
    const reasoning = getEffectiveReasoning(
      { ...this.contentGeneratorConfig, model },
      resolved,
    );

    if (reasoning === false || reasoning === undefined) {
      return {};
    }

    if (this.hasExplicitOpenRouterEffort(request.model)) {
      const flatEffort = {
        ...this.contentGeneratorConfig.samplingParams,
        ...this.contentGeneratorConfig.extra_body,
      }['reasoning_effort'];
      // Only a resolved capability knows which siblings this route accepts;
      // a flat disable must not ship reasoning data that contradicts it.
      if (
        (!resolved && !getGptReasoningCapabilities(model)) ||
        flatEffort === 'none' ||
        getBuiltinDeepSeekReasoning({ ...this.contentGeneratorConfig, model })
      )
        return {};
      const { effort: _effort, ...siblings } = reasoning;
      return Object.keys(siblings).length ? { reasoning: siblings } : {};
    }

    return { reasoning };
  }

  /**
   * Common error handling wrapper for execute methods
   */
  private async executeWithErrorHandling<T>(
    request: PromptCacheSharingParameters,
    userPromptId: string,
    isStreaming: boolean,
    executor: (
      openaiRequest: OpenAI.Chat.ChatCompletionCreateParams,
      context: RequestContext,
      telemetryAttempt: GenAiAttemptHandle | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    const context = this.createRequestContext(request, isStreaming);
    let openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined;
    const executeAttempt = async (attemptContext: RequestContext = context) => {
      openaiRequest = await this.buildRequest(
        request,
        userPromptId,
        attemptContext,
        isStreaming,
      );
      // The converter corroborates suspected tool-call truncation against the
      // output budget actually sent on the wire before it may override
      // finish_reason to "length" (QwenLM/qwen-code#12970).
      attemptContext.maxOutputTokens = getWireOutputBudget(openaiRequest);

      // Position is load-bearing: capture must run after buildRequest (post
      // provider enhancement, post disable-reasoning) and before the SDK call
      // so the logger sees the exact bytes sent on the wire.
      openaiRequestCaptureContext.getStore()?.(openaiRequest);
      runtimeDiagnostics.recordOpenAIWireRequest(openaiRequest);
      const telemetryAttempt = reportOpenAiRequest(openaiRequest);

      return executor(openaiRequest, attemptContext, telemetryAttempt);
    };

    try {
      return await executeAttempt();
    } catch (error) {
      // Omni delivery-cache hygiene: when a request carrying oss:// media
      // fails with a provider-side resolution error, drop the cached URL(s)
      // so the user's retry re-uploads instead of resending a dead
      // reference. Deliberately no automatic in-pipeline resend — the next
      // interaction is the retry (design: omni-s3 D2). Conservative
      // matching; never throws, so awaiting cannot mask the original error,
      // and it must complete before a fast retry can race the file write.
      await this.invalidateOmniOssCacheOnError(openaiRequest, error);
      const retry = retryContext.getStore();
      const model = context.model.toLowerCase();
      const wireRequest = openaiRequest as Record<string, unknown> | undefined;
      const chatTemplateKwargs = wireRequest?.['chat_template_kwargs'] as
        | Record<string, unknown>
        | undefined;
      if (
        this.contentGeneratorConfig.thinkingOffRequired !== true &&
        (!retry?.singleAttempt || retry.requiredThinking === 'retry') &&
        (wireRequest?.['enable_thinking'] === false ||
          chatTemplateKwargs?.['enable_thinking'] === false ||
          // The tier-native family's disable shape (reasoning_effort:
          // 'none') replaces enable_thinking: false on the wire; recognise
          // it so runtime learning still fires there.
          wireRequest?.['reasoning_effort'] === 'none') &&
        request.config?.abortSignal?.aborted !== true &&
        isRequiredThinkingError(error)
      ) {
        this.requiredThinkingModels.add(model);
        debugLogger.warn('Retrying with required thinking enabled', {
          model,
          originalError: getErrorMessage(error),
        });
        try {
          return await executeAttempt();
        } catch (retryError) {
          return await this.handleError(retryError, context, request);
        }
      }
      if (retry?.singleAttempt) {
        return await this.handleError(error, context, request);
      }
      // A 400 on a request that actually carries inline media can be either a
      // single offending file (oversized image, unsupported MIME) or the whole
      // route rejecting media as a class (QwenLM/qwen-code#10693, #20115).
      // When the 400 error implicates a strict subset of media parts, degrade
      // only those parts first so valid images stay intact; if that retry still
      // 400s with remaining media, fall back once to degrading all media. In
      // both cases carry the provider's actual 400 reason into the placeholder
      // instead of claiming the model does not support that modality.
      if (
        request.config?.abortSignal?.aborted !== true &&
        getErrorStatus(error) === 400 &&
        wireRequestHasMediaContent(wireRequest)
      ) {
        const configuredSecrets = [
          this.contentGeneratorConfig.apiKey,
          ...Object.values(this.contentGeneratorConfig.customHeaders ?? {}),
        ].filter((value): value is string => typeof value === 'string');
        const rejectionReason = formatMediaRejectionReason(
          error,
          configuredSecrets,
        );
        const targetedParts = selectRejectedMediaParts(
          request.contents,
          context.modalities,
          error,
        );
        if (targetedParts) {
          debugLogger.warn(
            'Media-bearing request rejected with 400; retrying once with only the rejected media degraded to placeholders',
            {
              model,
              originalError: rejectionReason,
              degradedCount: targetedParts.size,
            },
          );
          try {
            return await executeAttempt({
              ...context,
              mediaRejection: {
                reason: rejectionReason,
                degradedParts: targetedParts,
              },
            });
          } catch (targetedRetryError) {
            await this.invalidateOmniOssCacheOnError(
              openaiRequest,
              targetedRetryError,
            );
            if (
              !request.config?.abortSignal?.aborted &&
              getErrorStatus(targetedRetryError) === 400 &&
              wireRequestHasMediaContent(
                openaiRequest as Record<string, unknown> | undefined,
              )
            ) {
              const fallbackReason = formatMediaRejectionReason(
                targetedRetryError,
                configuredSecrets,
              );
              debugLogger.warn(
                'Targeted media-degradation retry still rejected with 400; retrying once with all media degraded to placeholders',
                { model, originalError: fallbackReason },
              );
              try {
                return await executeAttempt({
                  ...context,
                  mediaRejection: {
                    reason: rejectionReason,
                    degradedParts: targetedParts,
                    fallbackReason,
                  },
                });
              } catch (fallbackError) {
                return await this.handleError(fallbackError, context, request);
              }
            }
            return await this.handleError(targetedRetryError, context, request);
          }
        }
        debugLogger.warn(
          'Media-bearing request rejected with 400; retrying once with media degraded to placeholders',
          { model, originalError: rejectionReason },
        );
        try {
          return await executeAttempt({
            ...context,
            mediaRejection: { reason: rejectionReason },
          });
        } catch (retryError) {
          return await this.handleError(retryError, context, request);
        }
      }
      // Use shared error handling logic
      return await this.handleError(error, context, request);
    }
  }

  /**
   * Shared error handling logic for both executeWithErrorHandling and processStreamWithLogging
   * This centralizes the common error processing steps to avoid duplication
   */
  /**
   * Upload-cache invalidation for failed oss deliveries. Never throws
   * (internal try/catch), so callers can await it without masking the
   * original error.
   */
  private async invalidateOmniOssCacheOnError(
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined,
    error: unknown,
  ): Promise<void> {
    try {
      if (!this.config.cliConfig.isOmniEnabled?.()) return;
      // Throttling must never churn the cache: a 429 on a request that
      // happens to carry oss media says nothing about the media's health
      // (and some providers phrase quota errors as RESOURCE_EXHAUSTED).
      if (getErrorStatus(error) === 429) return;
      const message = getErrorMessage(error);
      // Dead-media provider errors either quote the oss URL — the cached
      // URLs always carry the scheme — or describe the media download step
      // (DashScope: "Download the media resource timed out"). Require the
      // full "oss://" scheme rather than the bare word so messages like
      // "connection loss" or "across" cannot nuke healthy cache entries.
      // This trades conservative false negatives: a phrasing like "Failed
      // to fetch the media resource" (no URL, no "download") is
      // deliberately missed.
      if (
        !/oss:\/\//i.test(message) &&
        !(/download/i.test(message) && /resource|media/i.test(message))
      ) {
        return;
      }
      const urls = new Set<string>();
      for (const m of openaiRequest?.messages ?? []) {
        const content = (m as { content?: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          const p = part as {
            image_url?: { url?: string };
            video_url?: { url?: string };
            input_audio?: { data?: string };
          };
          for (const u of [
            p.image_url?.url,
            p.video_url?.url,
            p.input_audio?.data,
          ]) {
            if (typeof u === 'string' && u.startsWith('oss://')) urls.add(u);
          }
        }
      }
      if (urls.size === 0) return;
      const { OmniUploadCache } = await import('../../omni/upload-cache.js');
      const { OmniObjectStore } = await import('../../omni/storage.js');
      const store = new OmniObjectStore(
        this.config.cliConfig.storage.getQwenDir(),
      );
      const cache = new OmniUploadCache(store.getOmniRootDir());
      for (const u of urls) await cache.invalidateByUrl(u);
    } catch {
      // Hygiene only — never mask the original error.
    }
  }

  private async handleError(
    error: unknown,
    context: RequestContext,
    request: GenerateContentParameters,
  ): Promise<never> {
    this.config.errorHandler.handle(redactProxyError(error), context, request);
  }

  /**
   * Create request context with common properties
   */
  private createRequestContext(
    request: GenerateContentParameters,
    isStreaming: boolean,
  ): RequestContext {
    const effectiveModel = getRequestModel(
      this.contentGeneratorConfig,
      request.model || this.contentGeneratorConfig.model,
    );
    const providerOverrides =
      this.config.provider.getRequestContextOverrides?.() ?? {};
    const toolCallParser = isStreaming
      ? new StreamingToolCallParser()
      : undefined;
    const responseParsingOptions =
      this.config.provider.getResponseParsingOptions?.(effectiveModel);
    const taggedThinkingParser =
      isStreaming && responseParsingOptions?.taggedThinkingTags
        ? new TaggedThinkingParser()
        : undefined;

    return {
      model: effectiveModel,
      modalities: this.contentGeneratorConfig.modalities ?? {},
      imageDetail: this.contentGeneratorConfig.imageDetail,
      startTime: Date.now(),
      splitToolMedia:
        providerOverrides.splitToolMedia ??
        this.contentGeneratorConfig.splitToolMedia ??
        // Default true: the OpenAI Chat Completions spec only permits text on
        // `role: "tool"` messages, so tool-returned media (e.g. an image read
        // by read_file) embedded there is silently dropped or rejected by
        // strict providers (doubao / new-api / LM Studio) and the model never
        // sees it (QwenLM/qwen-code#4876). Splitting it into a follow-up user
        // message is spec-compliant and safe for permissive providers too.
        // Opt out via generationConfig.splitToolMedia = false.
        true,
      toolResultContentFormat:
        providerOverrides.toolResultContentFormat ??
        this.contentGeneratorConfig.toolResultContentFormat ??
        'parts',
      useAudioDataUri:
        providerOverrides.useAudioDataUri ??
        DashScopeOpenAICompatibleProvider.isDashScopeProvider(
          this.contentGeneratorConfig,
        ),
      ...(toolCallParser ? { toolCallParser } : {}),
      ...(responseParsingOptions ? { responseParsingOptions } : {}),
      ...(taggedThinkingParser ? { taggedThinkingParser } : {}),
    };
  }
}
