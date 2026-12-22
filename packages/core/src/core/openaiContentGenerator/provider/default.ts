import OpenAI from 'openai';
import type { GenerateContentConfig } from '@google/genai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DEFAULT_MAX_RETRIES, resolveRequestTimeout } from '../constants.js';
import type { OpenAICompatibleProvider } from './types.js';
import type { OpenAIResponseParsingOptions } from '../responseParsingOptions.js';
import { buildRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import {
  tokenLimit,
  hasExplicitOutputLimit,
  defaultOutputCeiling,
  parsePositiveIntegerEnvValue,
} from '../../tokenLimits.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import {
  REASONING_EFFORT_TIERS,
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
} from '../../reasoning-effort.js';
import { isOpenRouterHostname } from './openrouter.js';
import {
  getEffectiveReasoning,
  resolveReasoningDeclaration,
  resolveReasoningForModel,
} from '../../reasoning-overrides.js';
import {
  applyDeepSeekReasoningEffort,
  getBuiltinDeepSeekReasoning,
  isDeepSeekEstablishedHost,
} from '../../deepseek-reasoning.js';
import {
  isQwen4NativeEffortModel,
  isTieredEffortWireModel,
} from '../../modalityDefaults.js';
import { createDebugLogger } from '../../../utils/debugLogger.js';
import { wrapFetchForRequestDispatch } from '../../loggingContentGenerator/request-dispatch.js';
import { buildSessionAwareFetch } from '../../outbound-session-id.js';
import { filterIsolatedModelOverrides } from './utils.js';
import { sanitizeErrorText } from '../../../utils/responses-http-error.js';

const debugLogger = createDebugLogger('DefaultOpenAICompatibleProvider');
const MAX_FLAT_ERROR_BODY_CHARS = 64_000;

/**
 * Default tiers for an OpenAI-compatible endpoint without known model
 * capabilities. Model-specific capabilities and provider subclasses can
 * override this fallback, including support for `max`.
 */
const OPENAI_COMPATIBLE_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
];

const QWEN4_NATIVE_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'high',
  'xhigh',
];

type AssistantMessageWithReasoningFields =
  OpenAI.Chat.ChatCompletionAssistantMessageParam & {
    reasoning_content?: string | null;
    reasoning?: string | null;
  };

function isQwen3Model(model: string): boolean {
  return model.toLowerCase().includes('qwen3');
}

function mirrorReasoningContentToReasoning(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (message.role !== 'assistant') {
    return message;
  }

  const assistant = message as AssistantMessageWithReasoningFields;
  if (
    typeof assistant.reasoning_content !== 'string' ||
    assistant.reasoning_content.length === 0 ||
    typeof assistant.reasoning === 'string'
  ) {
    return message;
  }

  return {
    ...assistant,
    reasoning: assistant.reasoning_content,
  } as OpenAI.Chat.ChatCompletionMessageParam;
}

function sanitizeFlatErrorValue(
  value: unknown,
  secrets: ReadonlyArray<string | undefined>,
): unknown {
  if (typeof value === 'string') return sanitizeErrorText(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFlatErrorValue(item, secrets));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sanitizeFlatErrorValue(item, secrets),
      ]),
    );
  }
  return value;
}

function preserveFlatErrorResponses(
  baseFetch: typeof globalThis.fetch,
  secrets: ReadonlyArray<string | undefined>,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (
      response.ok ||
      !response.headers.get('content-type')?.includes('application/json')
    ) {
      return response;
    }

    const body = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (body === undefined || body.length > MAX_FLAT_ERROR_BODY_CHARS) {
      return response;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return response;
    }
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload)
    ) {
      return response;
    }
    const error = payload as Record<string, unknown>;
    if (error['error']) return response;
    if (error['object'] !== 'error' || typeof error['message'] !== 'string') {
      return response;
    }

    // The SDK drops a top-level error object, including the provider message.
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(
      JSON.stringify({ error: sanitizeFlatErrorValue(error, secrets) }),
      {
        status: response.status,
        statusText: response.statusText,
        headers,
      },
    );
  };
}

/**
 * Default provider for standard OpenAI-compatible APIs
 */
export class DefaultOpenAICompatibleProvider
  implements OpenAICompatibleProvider
{
  protected contentGeneratorConfig: ContentGeneratorConfig;
  protected cliConfig: Config;
  /**
   * Latch so an effort-clamp warning fires once per provider lifetime. Shared
   * with subclasses that clamp on their own wire shape (see DashScope) so one
   * provider instance never repeats the notice.
   */
  protected effortClampWarned = false;

  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    this.cliConfig = cliConfig;
    this.contentGeneratorConfig = contentGeneratorConfig;
  }

  buildHeaders(): Record<string, string | undefined> {
    const version = this.cliConfig.getCliVersion() || 'unknown';
    const userAgent = `QwenCode/${version} (${process.platform}; ${process.arch})`;
    const { customHeaders } = this.contentGeneratorConfig;
    const defaultHeaders = {
      'User-Agent': userAgent,
    };

    return customHeaders
      ? { ...defaultHeaders, ...customHeaders }
      : defaultHeaders;
  }

  buildClient(): OpenAI {
    const {
      apiKey,
      baseUrl,
      maxRetries = DEFAULT_MAX_RETRIES,
    } = this.contentGeneratorConfig;
    const timeout = resolveRequestTimeout(this.contentGeneratorConfig.timeout);
    const defaultHeaders = this.buildHeaders();
    const authorization = Object.entries(defaultHeaders).find(
      ([name]) => name.toLowerCase() === 'authorization',
    )?.[1];
    const configuredApiKey = Object.entries(defaultHeaders).find(
      ([name]) => name.toLowerCase() === 'api-key',
    )?.[1];
    // Configure fetch options for proxy support and timeout handling.
    // With proxy, dispatcher timeouts are disabled so SDK timeout controls the
    // request; without proxy, no custom dispatcher is installed.
    const runtimeOptions = buildRuntimeFetchOptions(
      'openai',
      this.cliConfig.getProxy(),
    );
    return new OpenAI({
      apiKey,
      baseURL: baseUrl,
      ...(this.contentGeneratorConfig.isolatedRoute && {
        organization: null,
        project: null,
      }),
      timeout,
      maxRetries,
      defaultHeaders,
      ...(runtimeOptions || {}),
      fetch: wrapFetchForRequestDispatch(
        preserveFlatErrorResponses(
          buildSessionAwareFetch(
            runtimeOptions?.fetch,
            this.cliConfig,
            this.contentGeneratorConfig.customHeaders,
          ),
          [
            apiKey,
            authorization,
            authorization?.replace(/^Bearer\s+/i, ''),
            configuredApiKey,
          ],
        ),
      ),
    });
  }

  /**
   * Effort tiers this endpoint accepts for `model`. Takes the wire model
   * rather than reading the configured one, because a request may override it
   * (`pipeline.ts` resolves `request.model || contentGeneratorConfig.model`),
   * and a capability answered for the wrong model is how an unaccepted tier
   * reaches the wire. Override in a subclass whose endpoint takes `max`; the
   * clamp calls it through `this`, so a subclass answer applies even on the
   * `super.buildRequest` path.
   */
  protected supportedReasoningEffortsFor(
    model: string | undefined,
  ): readonly ReasoningEffort[] {
    const configured = this.getReasoningCapabilities(model);
    if (!configured?.profile && !getGptReasoningCapabilities(model)) {
      if (!configured && isQwen4NativeEffortModel(model)) {
        return QWEN4_NATIVE_EFFORTS;
      }
      return OPENAI_COMPATIBLE_EFFORTS;
    }
    if (configured && !configured.toggleOnly) return configured.efforts;
    return (
      getGptReasoningCapabilities(model)?.efforts ?? OPENAI_COMPATIBLE_EFFORTS
    );
  }

  protected getReasoningCapabilities(model?: string) {
    return resolveReasoningForModel(
      this.cliConfig,
      this.contentGeneratorConfig,
      model,
    );
  }

  /**
   * Cap the pipeline-injected `reasoning.effort` at what this endpoint accepts.
   * The tier is configured once (`/effort`) and persisted, so an unaccepted
   * value is not a one-off rejection: it 400s every later request in the
   * session too.
   *
   * Only the pipeline-injected tier is capped. A `reasoning` object the user
   * put in `samplingParams` ships verbatim. Unrelated GPT sampling options
   * still receive the configured effort and need clamping. `extra_body`
   * merges after this, so both explicit overrides survive unchanged.
   */
  protected clampConfiguredReasoningEffort<T extends object>(request: T): T {
    if (
      this.contentGeneratorConfig.samplingParams?.['reasoning'] !== undefined ||
      this.getReasoningCapabilities((request as { model?: string }).model)
        ?.profile
    ) {
      return request;
    }
    const loose = request as unknown as Record<string, unknown>;
    const reasoning = loose['reasoning'] as { effort?: unknown } | undefined;
    const effort = reasoning?.effort;
    if (
      typeof effort !== 'string' ||
      !REASONING_EFFORT_TIERS.includes(effort as ReasoningEffort)
    ) {
      return request;
    }
    const clamped = clampReasoningEffort(
      effort as ReasoningEffort,
      this.supportedReasoningEffortsFor(
        (loose['model'] as string | undefined) ??
          this.contentGeneratorConfig.model,
      ),
    );
    if (clamped === effort) {
      return request;
    }
    if (!this.effortClampWarned) {
      debugLogger.warn(
        `reasoning.effort='${effort}' is not accepted by this ` +
          `OpenAI-compatible endpoint; using '${clamped}'.`,
      );
      this.effortClampWarned = true;
    }
    return {
      ...loose,
      reasoning: { ...reasoning, effort: clamped },
    } as unknown as T;
  }

  buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    _userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const extraBody = filterIsolatedModelOverrides(
      this.contentGeneratorConfig.extra_body,
    );

    // Apply output token limits to ensure max_tokens is set appropriately
    // This prevents occupying too much context window with output reservation
    const requestWithTokenLimits = this.clampConfiguredReasoningEffort(
      this.applyOutputTokenLimit(request),
    );
    const profile = this.getReasoningCapabilities(request.model)?.profile;
    const messages =
      (!profile && isQwen3Model(request.model)) ||
      profile === 'qwen-chat-template'
        ? requestWithTokenLimits.messages.map(mirrorReasoningContentToReasoning)
        : requestWithTokenLimits.messages;

    const result = {
      ...requestWithTokenLimits,
      messages,
      ...(extraBody ? extraBody : {}),
    };
    this.flattenGptReasoningEffort(result);
    return this.flattenDeepSeekReasoningEffort(result);
  }

  protected flattenDeepSeekReasoningEffort<T extends object>(body: T): T {
    const model = (body as { model?: string }).model;
    const resolved = this.getReasoningCapabilities(model);
    if (
      !getBuiltinDeepSeekReasoning({ ...this.contentGeneratorConfig, model }) ||
      !resolved ||
      resolved.toggleOnly ||
      (resolved.profile !== undefined && resolved.profile !== 'deepseek-openai')
    )
      return body;
    // On newly recognized routes (third-party hosts, or new aliases on
    // established hosts) a profile-less declaration governs the wire shape:
    // the built-in normalizer must not flatten or re-tier its declared or
    // static effort. Established model/host pairs keep their shipped
    // interaction.
    if (
      !isDeepSeekEstablishedHost(this.contentGeneratorConfig.baseUrl, model) &&
      resolveReasoningDeclaration(
        this.cliConfig,
        this.contentGeneratorConfig,
        model,
      ) !== undefined
    )
      return body;
    const reasoning = getEffectiveReasoning(
      { ...this.contentGeneratorConfig, model },
      resolved,
    );
    const result = applyDeepSeekReasoningEffort(
      body,
      this.contentGeneratorConfig.baseUrl,
      (reasoning || undefined)?.effort,
    );
    const loose = result as Record<string, unknown>;
    if (
      resolved.canDisable !== false &&
      (loose['reasoning_effort'] === 'none' ||
        (resolved.disableField === 'thinking'
          ? (loose['thinking'] as { type?: string } | undefined)?.type ===
            'disabled'
          : loose['enable_thinking'] === false))
    ) {
      if (resolved.disableField === 'thinking') {
        loose['thinking'] = { type: 'disabled' };
        delete loose['reasoning_effort'];
      } else if (resolved.disableField === 'enable_thinking') {
        loose['enable_thinking'] = false;
        delete loose['reasoning_effort'];
      }
    }
    return result;
  }

  protected flattenGptReasoningEffort(body: Record<string, unknown>): void {
    const model = body['model'] as string | undefined;
    const capabilities = this.getReasoningCapabilities(model);
    const shouldFlatten =
      Boolean(getGptReasoningCapabilities(model)) ||
      (!capabilities && isTieredEffortWireModel(model));
    if (
      capabilities?.profile ||
      !shouldFlatten ||
      isOpenRouterHostname(this.contentGeneratorConfig) ||
      this.contentGeneratorConfig.samplingParams?.['reasoning'] !== undefined ||
      this.contentGeneratorConfig.extra_body?.['reasoning'] !== undefined
    )
      return;
    const reasoning = body['reasoning'] as { effort?: unknown } | undefined;
    if (typeof reasoning?.effort !== 'string' || !reasoning.effort) return;
    if (isReasoningEffortPlaceholder(body['reasoning_effort'])) {
      body['reasoning_effort'] = reasoning.effort;
    }
    const { effort: _drop, ...rest } = reasoning;
    if (Object.keys(rest).length > 0) body['reasoning'] = rest;
    else delete body['reasoning'];
  }

  getDefaultGenerationConfig(): GenerateContentConfig {
    return {};
  }

  getResponseParsingOptions(model?: string): OpenAIResponseParsingOptions {
    // Hybrid-thinking models occasionally bypass the reasoning channel and
    // emit their thinking as literal <think>/<thinking> tags inside content
    // (observed in production on qwen3-class models, issue #6666).
    return {
      contentOnlyThinkingTagLeaks: true,
      ...(model && isQwen3Model(model)
        ? { taggedThinkingTagsAfterReasoning: true }
        : {}),
    };
  }

  /**
   * Apply output token limit to a request's max_tokens parameter.
   *
   * Purpose:
   * Some APIs (e.g., OpenAI-compatible) default to a very small max_tokens value,
   * which can cause responses to be truncated mid-output. This function ensures
   * a reasonable default is set while respecting user configuration.
   *
   * Logic:
   * 1. If user explicitly configured max_tokens:
   *    - For known models (in OUTPUT_PATTERNS): use the user's value, but cap at
   *      model's max output limit to avoid API errors
   *      (input + max_output > contextWindowSize would cause 400 errors on some APIs)
   *    - For unknown models (deployment aliases, self-hosted): respect user's
   *      configured value entirely (backend may support larger limits)
   * 2. If user didn't configure max_tokens:
   *    - Check QWEN_CODE_MAX_OUTPUT_TOKENS env var first
   *    - Otherwise use the model's output limit, clipped to
   *      OUTPUT_TOKEN_CEILING (64K)
   * 3. If model has no specific limit (tokenLimit returns default):
   *    - Use DEFAULT_OUTPUT_TOKEN_LIMIT
   *
   * Examples:
   * - User sets 4K, known model limit 64K → uses 4K (respects user preference)
   * - User sets 100K, known model limit 64K → uses 64K (capped to avoid API error)
   * - User sets 100K, unknown model → uses 100K (respects user, backend may support it)
   * - User not set, model limit 64K → uses 64K
   * - User not set, model limit 4K → uses 4K (model limit is lower)
   * - User not set, env QWEN_CODE_MAX_OUTPUT_TOKENS=16000 -> uses 16K
   *
   * @param request - The chat completion request parameters
   * @returns The request with max_tokens adjusted according to the logic
   */
  protected applyOutputTokenLimit<
    T extends { max_tokens?: number | null; model: string },
  >(request: T): T {
    // When samplingParams is set, it is the source of truth for the wire shape.
    // Don't inject a max_tokens default — honor the user's explicit choice.
    if (this.contentGeneratorConfig.samplingParams !== undefined) {
      return request;
    }

    const userMaxTokens = request.max_tokens;

    // Get model-specific output limit and check if model is known
    const modelLimit = tokenLimit(request.model, 'output');
    const isKnownModel = hasExplicitOutputLimit(request.model);

    // Determine the effective max_tokens
    let effectiveMaxTokens: number;

    if (userMaxTokens !== undefined && userMaxTokens !== null) {
      // User explicitly configured max_tokens
      if (isKnownModel) {
        // Known model: respect user config but cap at model limit to avoid API errors
        effectiveMaxTokens = Math.min(userMaxTokens, modelLimit);
      } else {
        // Unknown model (deployment aliases, self-hosted): respect user's value
        // The backend may support larger limits than our default
        effectiveMaxTokens = userMaxTokens;
      }
    } else {
      // No explicit user config — check env var, then use the model limit
      // clipped to the flat output ceiling (models advertising huge output
      // limits must not request the whole window; users who need more set
      // max_tokens explicitly).
      const envMaxTokens = parsePositiveIntegerEnvValue(
        process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
      );
      if (envMaxTokens !== undefined) {
        effectiveMaxTokens = isKnownModel
          ? Math.min(envMaxTokens, modelLimit)
          : envMaxTokens;
      } else {
        effectiveMaxTokens = defaultOutputCeiling(request.model);
      }
    }

    return {
      ...request,
      max_tokens: effectiveMaxTokens,
    };
  }
}
