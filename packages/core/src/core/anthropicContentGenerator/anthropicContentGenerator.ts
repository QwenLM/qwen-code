/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import {
  parseClaudeModelVersion,
  anthropicSupportedEffortTiers,
} from '../anthropic-reasoning.js';
import type { Config } from '../../config/config.js';
import {
  getEffectiveReasoning,
  resolveReasoningDeclaration,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import {
  AuthType,
  type ContentGenerator,
  type ContentGeneratorConfig,
  type PromptCacheSharingParameters,
} from '../contentGenerator.js';
import {
  clampReasoningEffort,
  type ReasoningEffort,
} from '../reasoning-effort.js';
type Message = Anthropic.Message;
type MessageCreateParamsNonStreaming =
  Anthropic.MessageCreateParamsNonStreaming;
type MessageCreateParamsStreaming = Anthropic.MessageCreateParamsStreaming;
type RawMessageStreamEvent = Anthropic.RawMessageStreamEvent;
type AnthropicFetch = NonNullable<ClientOptions['fetch']>;
import { AnthropicContentConverter } from './converter.js';
import { buildAnthropicUsageMetadata } from './usage.js';
import {
  buildRuntimeFetchOptions,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import { resolveRequestTimeout } from '../openaiContentGenerator/constants.js';
import { isDeepSeekOfficialBaseUrl } from '../deepseek-reasoning.js';
import { isOpenRouterHostname } from '../openaiContentGenerator/provider/openrouter.js';
import {
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxLifetimeMs,
  withStreamGuards,
} from '../stream-guards.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { runtimeDiagnostics } from '../../utils/runtimeDiagnostics.js';
import { createChildAbortController } from '../../utils/abortController.js';
import {
  tokenLimit,
  hasExplicitOutputLimit,
  defaultOutputCeiling,
  reconcileMaxTokens,
  parsePositiveIntegerEnvValue,
} from '../tokenLimits.js';
import { mergeDecodedText } from '../stream-text-merging.js';
import { setToolCallPreparations } from '../tool-call-preparation.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { parseToolCallArguments } from '../tool-call-arguments.js';
import { classifyRetryError } from '../../utils/retryErrorClassification.js';
import {
  retryContext,
  shouldDisableProviderRetries,
} from '../../utils/retryContext.js';
import { getErrorStatus } from '../../utils/errors.js';
import { buildSessionAwareFetch } from '../outbound-session-id.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';
import {
  isRetryableStatuslessUpstreamError,
  isRetryableStreamTransportError,
} from '../stream-transport-retry.js';
import {
  reportAnthropicEvent,
  reportAnthropicFollowingRequest,
  reportAnthropicRequest,
  reportAnthropicResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';

const debugLogger = createDebugLogger('ANTHROPIC');

function normalizeStreamError(error: unknown): unknown {
  const redacted = redactProxyError(error);
  if (!(redacted instanceof Error) || getErrorStatus(redacted) !== undefined) {
    return redacted;
  }
  let payload;
  try {
    payload = JSON.parse(redacted.message) as {
      error?: { type?: unknown; message?: unknown };
    } | null;
  } catch {
    return redacted;
  }
  if (
    payload?.error?.type === 'api_error' &&
    typeof payload.error.message === 'string' &&
    /^Streaming error: 404: Rate limit exceeded on Anthropic API\.?$/i.test(
      payload.error.message.trim(),
    )
  ) {
    // The gateway's 404 is message text inside a successful SSE response.
    return Object.assign(new Error(redacted.message, { cause: redacted }), {
      status: 429,
    });
  }
  return redacted;
}

/**
 * Hostname-only DeepSeek anthropic-compatible detector. Returns true ONLY
 * when the resolved baseURL hostname is `api.deepseek.com` or one of its
 * subdomains (e.g. `us.api.deepseek.com`). Use this for decisions where a
 * false positive would route DeepSeek-only behavior to a stricter backend
 * — e.g. clamping `reasoning.effort: 'max'`, where matching by model name
 * could send `'max'` to real `api.anthropic.com` and trigger HTTP 400.
 */
function isDeepSeekAnthropicHostname(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  return isDeepSeekOfficialBaseUrl(
    resolveEffectiveBaseUrl(contentGeneratorConfig),
  );
}

/**
 * DeepSeek's anthropic-compatible API rejects requests in thinking mode when
 * a prior assistant turn carrying `tool_use` omits a thinking block.
 * Plain-text assistant turns without thinking are accepted unchanged. Detect
 * the provider by base URL hostname or model name so the converter can inject
 * empty thinking blocks on the affected turns. The model-name fallback is
 * intentional — it covers self-hosted DeepSeek deployments behind generic
 * anthropic-compatible endpoints (sglang/vllm). For decisions where a model-
 * name false positive is dangerous (e.g. `reasoning.effort: 'max'` clamping),
 * use `isDeepSeekAnthropicHostname` instead.
 * https://github.com/QwenLM/qwen-code/issues/3786
 */
function isDeepSeekAnthropicProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  if (isDeepSeekAnthropicHostname(contentGeneratorConfig)) return true;
  const model = (contentGeneratorConfig.model ?? '').toLowerCase();
  return model.includes('deepseek');
}

/**
 * Resolve the baseURL the Anthropic SDK will actually use, mirroring the
 * SDK's own destructuring-default order: explicit config first, then
 * `ANTHROPIC_BASE_URL` env, then the SDK default. Returns the SDK default
 * literal when nothing is configured so callers can do hostname matching
 * without a special case for the empty path.
 *
 * Both inputs get the SDK's `readEnv`-style normalization
 * (whitespace-trim + empty-as-missing). Trimming the config side too
 * prevents a copy-pasted baseURL with stray whitespace from tripping
 * `new URL(...)` in `isAnthropicNativeBaseUrl`, which would otherwise
 * fall through the catch branch to proxy identity and ship Bearer auth
 * against the real Anthropic API.
 */
function resolveEffectiveBaseUrl(
  contentGeneratorConfig: ContentGeneratorConfig,
): string {
  const fromConfig = contentGeneratorConfig.baseUrl?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = process.env['ANTHROPIC_BASE_URL']?.trim();
  if (fromEnv) return fromEnv;
  return 'https://api.anthropic.com';
}

/**
 * Whether the resolved baseURL is Anthropic's native API (or the SDK default
 * when no baseURL is set). Used to gate IdeaLab-style proxy workarounds —
 * `Authorization: Bearer` auth and the `claude-cli` User-Agent — so that
 * users hitting `api.anthropic.com` directly keep the SDK-default
 * `x-api-key` auth and a truthful `QwenCode` User-Agent (avoids identity
 * misattribution in Anthropic-side logs/quotas).
 */
function isAnthropicNativeBaseUrl(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  try {
    const hostname = new URL(
      resolveEffectiveBaseUrl(contentGeneratorConfig),
    ).hostname
      .toLowerCase()
      .replace(/\.+$/, '');
    return hostname === 'anthropic.com' || hostname.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}

type StreamingBlockState = {
  type: string;
  id?: string;
  name?: string;
  inputJson: string;
  signature: string;
};

// Two thinking shapes — the budget-tokens shape for pre-4.6 Claude families
// and the adaptive shape for 4.6+. Centralized so the message-params type,
// the streaming-request override, and `buildThinkingConfig`'s return type
// stay in lockstep when a third shape (e.g. `extended`) eventually lands.
//
// `display` controls whether adaptive thinking is rendered as readable text
// ('summarized') or withheld ('omitted', the server default per Anthropic's
// own migration docs — Opus 4.7+/Fable 5/etc. all default to 'omitted', so
// a caller that surfaces reasoning to users must set 'summarized' or every
// thinking block comes back empty).
type AnthropicThinkingDisplay = 'summarized' | 'omitted';
type AnthropicThinkingParam =
  | {
      type: 'enabled';
      budget_tokens: number;
      display?: AnthropicThinkingDisplay;
    }
  | {
      type: 'adaptive';
      display?: AnthropicThinkingDisplay;
      block_binding?: { prefix_mismatch_behavior: 'drop_block' };
    }
  | {
      type: 'disabled';
    };

type MessageCreateParamsWithThinking = MessageCreateParamsNonStreaming & {
  thinking?: AnthropicThinkingParam;
  // Anthropic beta feature: output_config.effort (requires beta header
  // effort-2025-11-24), not yet represented in the official SDK types we depend
  // on. Accepts the full ladder; xhigh/max are gated per model via
  // anthropicSupportedEffortTiers + clampReasoningEffort.
  output_config?: { effort: ReasoningEffort };
};

export class AnthropicContentGenerator implements ContentGenerator {
  private client: Anthropic;
  private converter: AnthropicContentConverter;
  // Latch so the 'max' clamp warning fires once per generator lifetime
  // instead of on every request that needs the downgrade.
  private effortClampWarned = false;
  private budgetDropWarned = false;
  private temperatureDropWarned = false;
  private blockBindingUnsupported = false;
  // Stream watchdog tuning, resolved once (config field > env > default) so
  // the env read + any invalid-value warning happen per generator, not per
  // streaming request. Same guards the OpenAI pipeline applies — the two
  // wires must not differ on whether a stalled stream is recoverable
  // (issue #9005 finding 4).
  private readonly streamIdleTimeoutMs: number;
  private readonly streamMaxLifetimeMs: number;

  constructor(
    private contentGeneratorConfig: ContentGeneratorConfig,
    private readonly cliConfig: Config,
  ) {
    // One predicate drives the whole IdeaLab-style proxy compatibility
    // bundle: `Authorization: Bearer` auth, `claude-cli` User-Agent, and
    // `x-app: cli`. Two locally-named booleans for the same thing would
    // obscure that coupling and tempt a future contributor to split one
    // half of the bundle without the other.
    const useProxyIdentity = !isAnthropicNativeBaseUrl(contentGeneratorConfig);
    const defaultHeaders = this.buildHeaders(useProxyIdentity);
    const baseURL = contentGeneratorConfig.baseUrl;
    // Configure fetch options for proxy support and timeout handling.
    // With proxy, dispatcher timeouts are disabled so SDK timeout controls the
    // request; without proxy, no custom dispatcher is installed.
    const runtimeOptions = buildRuntimeFetchOptions(
      'anthropic',
      this.cliConfig.getProxy(),
    );
    const sessionFetch = buildSessionAwareFetch(
      runtimeOptions.fetch,
      this.cliConfig,
      this.contentGeneratorConfig.customHeaders,
    );
    // SDK 0.36 ignores fetchOptions, so bind the dispatcher at the fetch boundary.
    const fetchWithDispatcher: typeof globalThis.fetch = (input, init) => {
      markRequestDispatched();
      return sessionFetch(input, { ...init, ...runtimeOptions.fetchOptions });
    };
    // IdeaLab-style Anthropic proxies expect `Authorization: Bearer <token>`
    // instead of the SDK-default `x-api-key` header. Use the SDK's
    // `authToken` parameter (sends `Authorization: Bearer` natively) only
    // when targeting a non-Anthropic-native baseURL — direct
    // `api.anthropic.com` users keep the SDK-default `apiKey` (`x-api-key`)
    // path so they don't break against the Anthropic API itself.
    //
    // Pass `null` on the unused side rather than omitting it: the SDK
    // destructures with defaults (`apiKey = readEnv('ANTHROPIC_API_KEY') ?? null`,
    // same for `authToken`), and destructuring defaults fire ONLY for
    // `undefined`. Omitting the field would let `ANTHROPIC_API_KEY` /
    // `ANTHROPIC_AUTH_TOKEN` env back-fill it; the SDK's auth resolver
    // then prefers `apiKey` over `authToken`, so a user with
    // `ANTHROPIC_API_KEY=sk-ant-…` exported (common for anyone who also
    // runs Claude Code in the same shell) would ship their real Anthropic
    // key as `X-Api-Key` to the IdeaLab proxy — leaking the credential to
    // a third-party endpoint. Explicit `null` suppresses the back-fill
    // and forces the intended auth path.
    this.client = new Anthropic({
      ...(useProxyIdentity
        ? { authToken: contentGeneratorConfig.apiKey, apiKey: null }
        : { apiKey: contentGeneratorConfig.apiKey, authToken: null }),
      baseURL,
      timeout: resolveRequestTimeout(contentGeneratorConfig.timeout),
      maxRetries: contentGeneratorConfig.maxRetries,
      defaultHeaders,
      ...runtimeOptions,
      fetch: fetchWithDispatcher as unknown as AnthropicFetch,
    });

    this.converter = new AnthropicContentConverter(
      contentGeneratorConfig.model,
      contentGeneratorConfig.schemaCompliance,
      contentGeneratorConfig.enableCacheControl,
    );

    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(
      contentGeneratorConfig,
    );
    this.streamMaxLifetimeMs = resolveStreamMaxLifetimeMs(
      contentGeneratorConfig,
    );
  }

  async generateContent(
    request: GenerateContentParameters,
  ): Promise<GenerateContentResponse> {
    const singleAttempt = retryContext.getStore()?.singleAttempt;
    let response: Message;
    let anthropicRequest: MessageCreateParamsWithThinking | undefined;
    // Wrap the caller's signal in a per-request child for the same reason as
    // generateContentStream: the Anthropic SDK leaks an abort listener onto
    // whatever signal it is handed, so keep that on a short-lived signal rather
    // than the caller's long-lived round signal.
    const parentSignal = request.config?.abortSignal;
    const perRequestAc = parentSignal
      ? createChildAbortController(parentSignal)
      : undefined;
    try {
      anthropicRequest = await this.buildRequest(request);
      runtimeDiagnostics.recordAnthropicWireRequest(anthropicRequest);
      const telemetryAttempt = reportAnthropicRequest(anthropicRequest);
      const headers = this.buildPerRequestHeaders(anthropicRequest);
      response = (await this.client.messages.create(anthropicRequest, {
        signal: perRequestAc?.signal,
        ...(headers ? { headers } : {}),
        ...(shouldDisableProviderRetries() && { maxRetries: 0 }),
      })) as Message;
      reportAnthropicResponse(telemetryAttempt, response);
    } catch (error) {
      if (
        !singleAttempt &&
        anthropicRequest &&
        this.disableUnsupportedBlockBinding(error, anthropicRequest)
      ) {
        return this.generateContent(request);
      }
      throw redactProxyError(error);
    } finally {
      perRequestAc?.abort();
    }

    return this.converter.convertAnthropicResponseToLlm(response);
  }

  async generateContentStream(
    request: GenerateContentParameters,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const singleAttempt = retryContext.getStore()?.singleAttempt;
    const anthropicRequest = await this.buildRequest(request);
    const headers = this.buildPerRequestHeaders(anthropicRequest);
    const streamingRequest: MessageCreateParamsStreaming & {
      thinking?: AnthropicThinkingParam;
    } = {
      ...anthropicRequest,
      stream: true,
    };
    runtimeDiagnostics.recordAnthropicWireRequest(streamingRequest);
    const telemetryAttempt = reportAnthropicRequest(streamingRequest);

    // Wrap the caller's signal in a per-request child so the Anthropic SDK's
    // leaked abort listener (core.mjs fetchWithTimeout registers one with no
    // { once: true } and never removes it) lands on a short-lived signal
    // instead of piling up on the caller's long-lived round signal. The
    // OpenAI pipeline wraps its stream the same way for the identical leak.
    const perRequestAc = createChildAbortController(
      request.config?.abortSignal,
    );

    let stream: AsyncIterable<RawMessageStreamEvent>;
    try {
      markRequestDispatched();
      stream = (await this.client.messages.create(
        streamingRequest as MessageCreateParamsStreaming,
        {
          signal: perRequestAc.signal,
          ...(headers ? { headers } : {}),
          ...(shouldDisableProviderRetries() && { maxRetries: 0 }),
        },
      )) as AsyncIterable<RawMessageStreamEvent>;
    } catch (error) {
      perRequestAc.abort();
      if (
        !singleAttempt &&
        this.disableUnsupportedBlockBinding(error, anthropicRequest)
      ) {
        return this.generateContentStream(request);
      }
      throw redactProxyError(error);
    }

    // Two guards wrap the stream, identical to the OpenAI pipeline (the SDK
    // `timeout` only bounds connect + first response). The inactivity
    // watchdog aborts + surfaces a retryable ETIMEDOUT after `idleMs` of no
    // events; the lifetime cap covers what the watchdog cannot — a drip-fed
    // stream (e.g. long runs of low-content `thinking_delta` frames) resets
    // the idle timer forever while never completing (issue #8597), so it
    // aborts once `maxLifetimeMs` of accumulated upstream-wait has passed.
    // `<= 0` disables each guard. Issue #9005 finding 4.
    const idleMs = this.streamIdleTimeoutMs;
    const maxLifetimeMs = this.streamMaxLifetimeMs;
    const guardedStream =
      idleMs > 0 || maxLifetimeMs > 0
        ? withStreamGuards(
            stream,
            idleMs,
            maxLifetimeMs,
            () => perRequestAc.abort(),
            request.config?.abortSignal,
          )
        : stream;

    const redactedStream = this.redactStreamErrors(guardedStream);
    const inner = singleAttempt
      ? this.processStream(redactedStream, telemetryAttempt)
      : this.processStreamWithEmptyFallback(
          redactedStream,
          anthropicRequest,
          // The empty-stream fallback probe needs a signal that is still live
          // after the source stream drains. The shared stream guard aborts
          // `perRequestAc` in its `finally` the moment the source drains — which
          // happens before the probe runs — so pass the caller's signal instead;
          // the probe derives its own short-lived child from it.
          request.config?.abortSignal,
          headers,
          telemetryAttempt,
        );
    // Abort the child once the stream is fully drained or abandoned; this
    // releases the SDK request and detaches the child's listener from the
    // caller's signal.
    const disableUnsupportedBlockBinding = (error: unknown) =>
      this.disableUnsupportedBlockBinding(error, anthropicRequest);
    const retryWithoutBlockBinding = () => this.generateContentStream(request);
    async function* drainThenCleanup(): AsyncGenerator<GenerateContentResponse> {
      let yielded = false;
      try {
        for await (const chunk of inner) {
          yielded = true;
          yield chunk;
        }
      } catch (error) {
        if (
          !singleAttempt &&
          !yielded &&
          disableUnsupportedBlockBinding(error)
        ) {
          perRequestAc.abort();
          yield* await retryWithoutBlockBinding();
        } else {
          throw error;
        }
      } finally {
        perRequestAc.abort();
      }
    }
    const output = drainThenCleanup();
    return this.cliConfig.batchesStreamReads?.()
      ? mergeDecodedText(output, () => perRequestAc.abort())
      : output;
  }

  async embedContent(
    _request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    throw new Error('Anthropic does not support embeddings.');
  }
  private buildHeaders(useProxyIdentity: boolean): Record<string, string> {
    // Beta headers are computed per-request in buildPerRequestHeaders so they
    // stay in sync with what the request body actually carries — see #3788
    // review feedback. Constructor headers carry User-Agent, the
    // proxy-only `x-app: cli` (when useProxyIdentity is true), and any
    // user-supplied custom headers EXCEPT anthropic-beta (any casing):
    // the per-request path owns that header, and copying it into
    // defaultHeaders would cause two physical headers on the wire (one
    // mixed-case, one lowercase) when the per-request override fires.
    const version = this.cliConfig.getCliVersion() || 'unknown';
    // For non-Anthropic-native baseURLs (IdeaLab-style proxies), present as
    // `claude-cli` + `x-app: cli` to satisfy proxy Team rules that restrict
    // usage by client identity. For api.anthropic.com itself we keep the
    // truthful QwenCode User-Agent so usage isn't misattributed to Claude
    // CLI in Anthropic's logs/quotas, and we don't ship the proxy-specific
    // `x-app` header. Predicate is computed once at construction and shared
    // with the auth-mode decision so the bundle stays internally consistent.
    const userAgent = useProxyIdentity
      ? `claude-cli/${version} (external, cli)`
      : `QwenCode/${version} (${process.platform}; ${process.arch})`;
    const { customHeaders } = this.contentGeneratorConfig;

    const headers: Record<string, string> = {
      'User-Agent': userAgent,
    };
    if (useProxyIdentity) {
      headers['x-app'] = 'cli';
    }
    if (customHeaders) {
      for (const [key, value] of Object.entries(customHeaders)) {
        if (key.toLowerCase() === 'anthropic-beta') continue;
        headers[key] = value;
      }
    }
    return headers;
  }

  /**
   * Compute `anthropic-beta` from the actual fields present in the request
   * body. Keeps the header consistent with the body even when a per-request
   * `thinkingConfig.includeThoughts: false` opt-out drops `thinking` /
   * `output_config` after the constructor has already run.
   *
   * User-supplied `customHeaders['anthropic-beta']` flags are merged in (and
   * deduped) so the per-request override doesn't wipe out the existing
   * customHeaders escape hatch for unrelated beta features. The lookup is
   * case-insensitive — HTTP header names are case-insensitive by spec, so a
   * user-configured `Anthropic-Beta` or `ANTHROPIC-BETA` is honored too.
   */
  private buildPerRequestHeaders(
    anthropicRequest: MessageCreateParamsWithThinking,
  ): Record<string, string> | undefined {
    const betas: string[] = [];

    for (const flag of this.collectCustomBetaFlags()) {
      betas.push(flag);
    }

    if (
      anthropicRequest.thinking &&
      anthropicRequest.thinking.type !== 'disabled'
    ) {
      betas.push('interleaved-thinking-2025-05-14');
      if (
        anthropicRequest.thinking.type === 'adaptive' &&
        anthropicRequest.thinking.block_binding
      ) {
        betas.push('thinking-binding-controls-2026-08-01');
      }
    }
    if (anthropicRequest.output_config) {
      betas.push('effort-2025-11-24');
    }

    // The `prompt-caching-scope-2026-01-05` beta is meaningful only when
    // the body actually carries a `cache_control: { …, scope: 'global' }`
    // entry. The converter emits those entries on the system text block
    // (the static-prefix block when the system prompt is split)
    // and the last tool entry when `useGlobalCacheScope` is true (gated
    // on `enableCacheControl !== false` AND `forceGlobalCacheScope`).
    // Scan the assembled request body for that field rather than
    // re-deriving the gate here, so:
    //   1. The beta and the body-side field share a single source of
    //      truth — there's no window between sampling the predicate and
    //      emitting the body where the two could diverge.
    //   2. The degenerate empty-system + no-tools case (predicate true,
    //      body has nothing to attach scope to) doesn't ship the beta as
    //      dead weight.
    //   3. Anthropic-compatible proxies that disable cache stay clean —
    //      no body-side scope field means no beta either.
    if (this.hasGlobalCacheScopeOnWire(anthropicRequest)) {
      betas.push('prompt-caching-scope-2026-01-05');
    }

    // Sent defensively whenever the body carries `ttl: '1h'`. Live
    // verification against the Anthropic Messages API (via Vertex AI)
    // found this header has no observable effect there -- identical
    // `ephemeral_1h_input_tokens` with and without it across every
    // currently-active model -- but omitting it risks a hard 400 on any
    // Anthropic-compatible backend that still enforces the beta gate.
    if (this.hasExtendedCacheTtlOnWire(anthropicRequest)) {
      betas.push('extended-cache-ttl-2025-04-11');
    }

    if (betas.length === 0) return undefined;
    const unique = Array.from(new Set(betas));
    return { 'anthropic-beta': unique.join(',') };
  }

  private disableUnsupportedBlockBinding(
    error: unknown,
    request: MessageCreateParamsWithThinking,
  ): boolean {
    if (
      !request.thinking ||
      request.thinking.type !== 'adaptive' ||
      !request.thinking.block_binding ||
      isAnthropicNativeBaseUrl(this.contentGeneratorConfig)
    ) {
      return false;
    }
    const status = getErrorStatus(error);
    if (status !== undefined && status !== 400) return false;
    const message = error instanceof Error ? error.message : '';
    if (
      !/block_binding/i.test(message) ||
      !/(extra inputs are not permitted|unknown field|unrecognized field|unsupported field)/i.test(
        message,
      )
    ) {
      return false;
    }
    if (!this.blockBindingUnsupported) {
      this.blockBindingUnsupported = true;
      debugLogger.warn(
        'Anthropic-compatible endpoint rejected thinking.block_binding; retrying without it.',
      );
    }
    return true;
  }

  /**
   * Whether to ATTACH the body-side `scope: 'global'` field on
   * `cache_control` entries this request. Requires
   * `enableCacheControl !== false` AND an explicit
   * `forceGlobalCacheScope: true` opt-in.
   *
   * Global scope is opt-in for EVERY baseURL, Anthropic-native included
   * (issue #15039). The API rejects a global breakpoint unless every
   * preceding block is globally scoped too, and this converter can only
   * afford one breakpoint on the tool list — Anthropic caps a request at
   * four cache breakpoints, so marking each of the dozens of tools a real
   * session sends is not available. With two or more tools the mixed
   * shape therefore 400s on the first prompt of every session, which is
   * worse than no cross-session caching: session-scoped breakpoints keep
   * working and still cache the tool and system prefixes within a
   * session. `forceGlobalCacheScope` stays as the escape hatch for
   * backends whose validation differs (issue #6642).
   *
   * Computed per request: `Config.handleModelChange()` hot-updates
   * `enableCacheControl` in-place on the qwen-oauth path (without
   * recreating the ContentGenerator); non-qwen-oauth providers refresh
   * via generator recreation, which captures `baseUrl` fresh at
   * construct time (not mutated). Reading both fields each request is
   * the right defense — cheap and avoids stale-cache surprises if the
   * hot-update list ever expands.
   *
   * The matching `prompt-caching-scope-2026-01-05` beta header is NOT
   * gated on this predicate directly; instead `buildPerRequestHeaders`
   * scans the assembled body via `hasGlobalCacheScopeOnWire` so the beta
   * and the body field always agree even in degenerate cases (e.g.
   * empty-system + no-tools request — predicate true, body has nothing
   * to attach scope to, beta correctly suppressed).
   */
  private useGlobalCacheScope(): boolean {
    if (this.contentGeneratorConfig.enableCacheControl === false) {
      return false;
    }
    return this.contentGeneratorConfig.forceGlobalCacheScope === true;
  }

  /**
   * Whether the assembled request body carries any
   * `cache_control: { …, scope: 'global' }` entry. Scans the system
   * block (when present as TextBlockParam[]) and the tools array — these
   * are the only two places the converter attaches scoped cache control.
   * Used to gate the `prompt-caching-scope-2026-01-05` beta header so it
   * never ships without a matching body field, and conversely so the
   * field never ships without the beta declaring it.
   */
  private hasGlobalCacheScopeOnWire(
    req: MessageCreateParamsWithThinking,
  ): boolean {
    const isGlobalScope = (block: unknown): boolean => {
      if (!block || typeof block !== 'object') return false;
      const cc = (block as { cache_control?: unknown }).cache_control;
      if (!cc || typeof cc !== 'object') return false;
      return (cc as { scope?: string }).scope === 'global';
    };

    if (Array.isArray(req.system)) {
      for (const block of req.system) {
        if (isGlobalScope(block)) return true;
      }
    }
    if (Array.isArray(req.tools)) {
      for (const tool of req.tools) {
        if (isGlobalScope(tool)) return true;
      }
    }
    return false;
  }

  /**
   * Whether the assembled request body carries any
   * `cache_control: { ..., ttl: '1h' }` entry. Scans the system block,
   * tools array, and message content blocks — every place the converter
   * attaches `cache_control` (system text, last tool, trailing user
   * message). Used to gate the `extended-cache-ttl-2025-04-11` beta
   * header defensively: live verification found the header has no
   * observable effect on this proxy/Vertex backend (identical
   * `ephemeral_1h_input_tokens` with and without it), but a hard
   * requirement can't be ruled out for every Anthropic-compatible
   * backend, so it is sent whenever the body actually requests the 1h
   * tier -- same single-source-of-truth pattern as
   * {@link hasGlobalCacheScopeOnWire}.
   */
  private hasExtendedCacheTtlOnWire(
    req: MessageCreateParamsWithThinking,
  ): boolean {
    const hasTtl1h = (block: unknown): boolean => {
      if (!block || typeof block !== 'object') return false;
      const cc = (block as { cache_control?: unknown }).cache_control;
      if (!cc || typeof cc !== 'object') return false;
      return (cc as { ttl?: string }).ttl === '1h';
    };

    if (Array.isArray(req.system)) {
      for (const block of req.system) {
        if (hasTtl1h(block)) return true;
      }
    }
    if (Array.isArray(req.tools)) {
      for (const tool of req.tools) {
        if (hasTtl1h(tool)) return true;
      }
    }
    if (Array.isArray(req.messages)) {
      for (const message of req.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (hasTtl1h(block)) return true;
        }
      }
    }
    return false;
  }

  /**
   * Read every customHeaders entry whose key (case-insensitively) is
   * `anthropic-beta` and yield the comma-separated flags from each. Multiple
   * matching entries are concatenated; later ones may produce duplicates
   * which the caller dedupes.
   */
  private collectCustomBetaFlags(): string[] {
    const customHeaders = this.contentGeneratorConfig.customHeaders;
    if (!customHeaders) return [];

    const flags: string[] = [];
    for (const [key, value] of Object.entries(customHeaders)) {
      if (key.toLowerCase() !== 'anthropic-beta') continue;
      if (typeof value !== 'string' || !value) continue;
      for (const flag of value.split(',')) {
        const trimmed = flag.trim();
        if (trimmed) flags.push(trimmed);
      }
    }
    return flags;
  }

  private async buildRequest(
    request: PromptCacheSharingParameters,
  ): Promise<MessageCreateParamsWithThinking> {
    const sampling = this.buildSamplingParameters(request);
    // Normalize reasoning.effort once per request (clamps DeepSeek-only
    // 'max' to 'high' for stricter Anthropic backends and logs the
    // downgrade once). Both the thinking budget ladder and output_config
    // consume the result so the wire shape stays internally consistent.
    const effectiveEffort = this.resolveEffectiveEffort(request);
    let thinking = this.buildThinkingConfig(request, effectiveEffort);
    let outputConfig = this.buildOutputConfig(request, effectiveEffort);

    // Compute per-request: `Config.setModel()` mutates contentGeneratorConfig
    // in place, so a constructor-time cache could go stale on a runtime
    // model switch. The detector is cheap (URL parse + string compare).
    const reasoningConfig = this.getReasoningConfig();
    const reasoningCapabilities = resolveReasoningForModel(
      this.cliConfig,
      reasoningConfig,
    );
    const profile = reasoningCapabilities?.profile;
    if (profile === 'anthropic-manual' && thinking?.type === 'enabled') {
      const budget = Math.min(thinking.budget_tokens, sampling.max_tokens - 1);
      if (budget >= 1024) {
        thinking = { ...thinking, budget_tokens: budget };
        if (sampling.temperature !== undefined) sampling.temperature = 1;
      } else {
        thinking = undefined;
        outputConfig = undefined;
      }
    } else if (
      profile === 'deepseek-anthropic' &&
      !isDeepSeekAnthropicHostname(reasoningConfig) &&
      resolveReasoningDeclaration(this.cliConfig, reasoningConfig) ===
        undefined &&
      thinking?.type === 'enabled'
    ) {
      // Strict Anthropic-compatible proxies enforce
      // 1024 <= budget_tokens < max_tokens even when DeepSeek's effort tier
      // maps to a larger nominal budget.
      const budget = Math.min(thinking.budget_tokens, sampling.max_tokens - 1);
      if (budget >= 1024) {
        thinking = { ...thinking, budget_tokens: budget };
      } else {
        // Thinking must stay off so the wire matches the stripped history.
        // Drop output_config too, which otherwise re-enables thinking on
        // default-ON routes; known-disableable hosts get an explicit off.
        thinking =
          isOpenRouterHostname(reasoningConfig) &&
          reasoningCapabilities?.canDisable !== false
            ? { type: 'disabled' }
            : undefined;
        outputConfig = undefined;
      }
    }
    const isDeepSeek =
      isDeepSeekAnthropicHostname(reasoningConfig) ||
      (profile
        ? profile === 'deepseek-anthropic'
        : isDeepSeekAnthropicProvider(reasoningConfig));
    const thinkingEnabled = !!thinking && thinking.type !== 'disabled';

    // On DeepSeek the converter must keep history aligned with the top-level
    // `thinking` parameter to avoid HTTP 400:
    //   - thinking on  → inject empty thinking on tool_use turns missing one
    //                    (issue #3786 trigger)
    //   - thinking off → strip pre-existing thinking blocks from assistant
    //                    history so a request without `thinking` config
    //                    doesn't ship stray thinking blocks. Matters for
    //                    code paths that pass `includeThoughts: false`
    //                    against a session whose history already contains
    //                    `thought: true` parts (suggestionGenerator /
    //                    ArenaManager / forkedAgent).
    const deepseekThinkingOn = isDeepSeek && thinkingEnabled;
    const stripAssistantThinking = isDeepSeek && !thinkingEnabled;
    // Proxy-hosted Claude: a non-DeepSeek backend on a non-native base URL.
    // Its wire shape is Anthropic's, while its history may carry thinking
    // blocks recorded by another provider without a signature.
    const isNativeAnthropic = isAnthropicNativeBaseUrl(reasoningConfig);
    const isProxyHostedClaude = !isDeepSeek && !isNativeAnthropic;
    const demoteForeignThoughtToText =
      isProxyHostedClaude &&
      thinkingEnabled &&
      this.modelSupportsAdaptiveThinking(true);
    // Native signature requirements apply to replayed history even when the
    // current request disables thinking or uses a non-adaptive model.
    const dropUnsignedAssistantThinking =
      (!isDeepSeek && isNativeAnthropic) || demoteForeignThoughtToText;
    // Strict Anthropic-compatible proxies (verified against SGLang v0.5.19,
    // #11772; llama.cpp/vLLM expected to behave the same but untested)
    // reject a `thinking` block with no `signature` field at all (HTTP 400,
    // e.g. SGLang `thinking.signature`) while accepting an empty signature.
    // The repaired blocks come from HISTORY, not the outgoing request, so
    // this is deliberately not gated on `thinking`: the #11772 consumers
    // (auto-memory extraction, prompt suggestions, skill review) fork with
    // `includeThoughts: false` and still replay unsigned blocks. 4.6+
    // adaptive models are excluded — that quadrant is owned by
    // `dropUnsignedAssistantThinking` (an empty string cannot stand in for
    // the native API's opaque signature), and the two passes must stay
    // disjoint so the 4.6+ wire shape never changes. Unknown or unversioned
    // model ids parse as non-adaptive and keep the fill — that is exactly
    // what a custom SGLang model id needs. Native requests use the separate
    // unsigned-thinking cleanup.
    // https://github.com/QwenLM/qwen-code/issues/11772
    const fillUnsignedThinkingSignature =
      isProxyHostedClaude && !this.modelSupportsAdaptiveThinking(true);
    // Opus/Sonnet 4.6+ and every 5.x family reject a request whose final
    // message has role 'assistant' ("assistant message prefill") with a
    // hard 400 — per Anthropic's own migration guidance this is a
    // model-generation behavior change, identical on the native API,
    // Vertex AI, and Bedrock, so (unlike the signature workaround above)
    // this is NOT gated on baseURL.
    const stripTrailingAssistantPrefill =
      this.modelSupportsAdaptiveThinking(true);

    // Sample the live cache-control flags once per request and forward
    // them to the converter (body-side `cache_control`). The converter's
    // constructor-time value would otherwise diverge from the live value
    // on the qwen-oauth path, where `Config.handleModelChange()`
    // hot-updates `enableCacheControl` in place without recreating the
    // ContentGenerator. (Non-qwen-oauth providers refresh via generator
    // recreation, so `baseUrl` is captured fresh at construct time, not
    // mutated mid-session — defensive per-request reads on both fields
    // cover both paths.) `useGlobalCacheScope` requires
    // `enableCacheControl` (true only when caching is on AND
    // `forceGlobalCacheScope` is set) and governs whether the body's
    // `cache_control` entries carry `scope: 'global'`. The matching
    // `prompt-caching-scope-2026-01-05` beta isn't passed through this
    // sample — `buildPerRequestHeaders` instead scans the assembled body
    // via `hasGlobalCacheScopeOnWire` so beta and body field share a
    // single source of truth.
    const enableCacheControl =
      this.contentGeneratorConfig.enableCacheControl !== false;
    const useGlobalCacheScope = this.useGlobalCacheScope();
    const cacheRetention = this.contentGeneratorConfig.cacheRetention;
    const cacheRetentionByBlock =
      this.contentGeneratorConfig.cacheRetentionByBlock;

    const { system, messages } = this.converter.convertLlmRequestToAnthropic(
      request,
      {
        // DeepSeek normalization and injection run together. Proxy-hosted
        // Claude is split two ways: non-4.6 models fill `signature: ''`
        // (strict serde only requires the key to be present), while 4.6+
        // adaptive models drop unsigned blocks, since an empty string
        // cannot stand in for the native API's opaque signature. The two
        // quadrants are disjoint by construction.
        normalizeAssistantThinkingSignature: deepseekThinkingOn,
        injectThinkingOnToolUseTurns: deepseekThinkingOn,
        dropUnsignedAssistantThinking,
        demoteForeignThoughtToText,
        fillUnsignedThinkingSignature,
        stripAssistantThinking,
        stripTrailingAssistantPrefill,
        // Manual (non-adaptive) extended thinking requires an assistant
        // turn to begin with a thinking block whenever a tool_use remains
        // in it; adaptive thinking relaxes this. Applied to every such turn
        // in history, not just the latest -- see
        // ensureLeadingAssistantThinking's doc in the converter.
        ensureLeadingAssistantThinking: thinking?.type === 'enabled',
        enableCacheControl,
        promptCacheSystemOnly: request.promptCacheSystemOnly === true,
        useGlobalCacheScope,
        cacheRetention,
        cacheRetentionByBlock,
        // Read per request (not latched at construction): the client
        // re-records the prefix whenever it rebuilds the system prompt
        // (memory refresh, model change), and the converter fails open to
        // the single-block layout when the request's system text doesn't
        // start with it (subagent prompts, stale prefix).
        staticSystemPrefix: this.cliConfig.getStaticSystemPrefix(),
      },
    );

    const tools = request.config?.tools
      ? await this.converter.convertLlmToolsToAnthropic(request.config.tools, {
          enableCacheControl,
          useGlobalCacheScope,
          cacheRetention,
          cacheRetentionByBlock,
        })
      : undefined;

    // Map Gemini-style toolConfig.functionCallingConfig.mode to Anthropic's
    // tool_choice. Without this, the API defaults to tool_choice=auto and
    // the model may legitimately skip tool calls — a problem for structured
    // side queries (e.g. the AUTO-mode classifier's respond_in_schema) where
    // the model must emit a tool call. Adaptive-thinking models (Claude
    // 4.6+) compound this by consuming output budget on server-driven
    // thinking before any tool_use, making forced tool_choice essential.
    // Opus 5.5, Sonnet 5.5, Fable 5.1 and Mythos 5.1 reject type "any" and
    // "tool" with a 400, so those ids fall back to auto plus an explicit
    // instruction. Callers already read either the tool arguments or JSON
    // text (BaseLlmClient.generateJson).
    const toolChoice = this.resolveToolChoice(request, tools);
    if (
      toolChoice?.type === 'auto' &&
      request.config?.toolConfig?.functionCallingConfig?.mode === 'ANY' &&
      tools
    ) {
      this.appendSchemaToolInstruction(
        messages,
        this.schemaToolNames(request, tools),
      );
    }

    const modelVersion = parseClaudeModelVersion(
      this.contentGeneratorConfig.model,
    );
    if (
      !this.blockBindingUnsupported &&
      thinking?.type === 'adaptive' &&
      modelVersion?.major === 5 &&
      (((modelVersion.family === 'opus' ||
        modelVersion.family === 'sonnet' ||
        modelVersion.family === 'haiku') &&
        modelVersion.minor >= 5) ||
        (modelVersion.family === 'fable' && modelVersion.minor >= 1))
    ) {
      // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
      thinking = {
        ...thinking,
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      };
    }

    return {
      model: this.contentGeneratorConfig.model,
      system,
      messages,
      tools,
      ...sampling,
      ...(thinking ? { thinking } : {}),
      ...(outputConfig ? { output_config: outputConfig } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    };
  }

  private buildSamplingParameters(request: GenerateContentParameters): {
    max_tokens: number;
    temperature?: number;
    top_p?: number;
    top_k?: number;
  } {
    const configSamplingParams = this.contentGeneratorConfig.samplingParams;
    const requestConfig = request.config || {};

    const getParam = <T>(
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof requestConfig>,
    ): T | undefined => {
      const configValue = configSamplingParams?.[configKey] as T | undefined;
      const requestValue = requestKey
        ? (requestConfig[requestKey] as T | undefined)
        : undefined;
      return configValue !== undefined ? configValue : requestValue;
    };

    // Apply output token limit logic consistent with OpenAI providers.
    // A config-level max_tokens is a ceiling, not an exemption from the
    // window clamp: when the request also carries a (clamped)
    // maxOutputTokens, the smaller of the two goes on the wire so
    // `prompt + max_tokens ≤ window` holds for samplingParams users too.
    const configMaxTokens = configSamplingParams?.max_tokens as
      | number
      | undefined
      | null;
    const requestMaxTokens = requestConfig.maxOutputTokens;
    const userMaxTokens =
      reconcileMaxTokens(configMaxTokens, requestMaxTokens) ??
      configMaxTokens ??
      requestMaxTokens;
    const modelId = this.contentGeneratorConfig.model;
    const modelLimit = tokenLimit(modelId, 'output');
    const isKnownModel = hasExplicitOutputLimit(modelId);

    let maxTokens: number;
    if (userMaxTokens !== undefined && userMaxTokens !== null) {
      maxTokens = isKnownModel
        ? Math.min(userMaxTokens, modelLimit)
        : userMaxTokens;
    } else {
      // No explicit user config — check env var, then use the model limit
      // clipped to the flat output ceiling.
      const envMaxTokens = parsePositiveIntegerEnvValue(
        process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
      );
      if (envMaxTokens !== undefined) {
        maxTokens = isKnownModel
          ? Math.min(envMaxTokens, modelLimit)
          : envMaxTokens;
      } else {
        maxTokens = defaultOutputCeiling(modelId);
      }
    }

    // Claude 4.8+ deprecated temperature — the server rejects it with a 400.
    // Omit the parameter entirely for those models; older models keep the
    // default of 1 (Anthropic's documented neutral value).
    const temperatureDropped = this.modelRejectsTemperature();
    if (temperatureDropped && !this.temperatureDropWarned) {
      const userTemp = getParam<number>('temperature', 'temperature');
      if (userTemp !== undefined) {
        debugLogger.warn(
          `temperature=${userTemp} is not supported by '${
            this.contentGeneratorConfig.model ?? 'unknown'
          }' (deprecated on 4.8+); ignoring.`,
        );
      }
      this.temperatureDropWarned = true;
    }

    return {
      max_tokens: maxTokens,
      ...(temperatureDropped
        ? {}
        : { temperature: getParam<number>('temperature', 'temperature') ?? 1 }),
      top_p: getParam<number>('top_p', 'topP'),
      top_k: getParam<number>('top_k', 'topK'),
    };
  }

  /**
   * Compute the effort value that both the thinking budget ladder and
   * output_config should use for this request. Returns undefined whenever
   * reasoning is disabled or the user didn't set an effort. Clamps the
   * DeepSeek-only 'max' tier to 'high' when the resolved baseURL is NOT a
   * DeepSeek hostname (real Anthropic accepts low/medium/high only and
   * would 400 on 'max'). Uses the hostname-only detector deliberately —
   * the broader `isDeepSeekAnthropicProvider` model-name fallback exists
   * for the thinking-block injection workaround (sglang/vllm self-hosted
   * coverage), but trusting it here would let a model named e.g.
   * "deepseek-clone" running on real api.anthropic.com bypass the clamp.
   *
   * The downgrade warning fires once per generator lifetime via the
   * `effortClampWarned` latch — repeating on every request just spams
   * the log without giving users new information.
   */
  private resolveEffectiveEffort(
    request: GenerateContentParameters,
  ): ReasoningEffort | undefined {
    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return undefined;
    }
    const config = this.getReasoningConfig();
    const resolved = resolveReasoningForModel(this.cliConfig, config);
    const reasoning = getEffectiveReasoning(config, resolved);
    if (reasoning === false || reasoning === undefined) {
      return undefined;
    }
    const effort = reasoning.effort;
    if (effort === undefined) {
      return undefined;
    }
    if (resolved?.profile) return effort;
    if (isDeepSeekAnthropicHostname(config)) {
      // DeepSeek's anthropic-compatible output_config.effort runs low, high
      // and max, folding medium and xhigh into high. Map on the client too so
      // the debug log names the tier that actually runs; warn once when the
      // requested tier is remapped — mirroring the real-Anthropic clamp path
      // below.
      const mapped: ReasoningEffort =
        effort === 'low' || effort === 'max' ? effort : 'high';
      if (mapped !== effort && !this.effortClampWarned) {
        debugLogger.warn(
          `reasoning.effort='${effort}' runs as '${mapped}' on the DeepSeek ` +
            `anthropic-compatible endpoint.`,
        );
        this.effortClampWarned = true;
      }
      return mapped;
    }
    // Real Anthropic: clamp the requested tier to what this model actually
    // accepts. Opus 4.7/4.8 and the 5.x families take xhigh/max natively;
    // older models (Opus 4.6 / Sonnet 4.6 lack xhigh, Opus 4.5 lacks both)
    // clamp so we never 400 on an unsupported enum.
    const supported = anthropicSupportedEffortTiers(
      this.contentGeneratorConfig.model ?? '',
    );
    const clamped = clampReasoningEffort(effort, supported);
    if (clamped !== effort && !this.effortClampWarned) {
      debugLogger.warn(
        `reasoning.effort='${effort}' is not supported by '${
          this.contentGeneratorConfig.model ?? 'unknown'
        }'; using '${clamped}'.`,
      );
      this.effortClampWarned = true;
    }
    return clamped;
  }

  private getReasoningConfig(): ContentGeneratorConfig {
    const config = this.contentGeneratorConfig;
    if (config.authType && config.baseUrl) return config;
    // The SDK resolves ANTHROPIC_BASE_URL at construction, not per request.
    return {
      ...config,
      authType: config.authType ?? AuthType.USE_ANTHROPIC,
      baseUrl: config.baseUrl || this.client.baseURL,
    };
  }

  private getReasoningCapabilities() {
    return resolveReasoningForModel(this.cliConfig, this.getReasoningConfig());
  }

  /**
   * Check if the current model supports adaptive thinking (type: 'adaptive').
   * Claude 4.6+ models require adaptive thinking; older models use the
   * budget-based config. Shares `parseClaudeModelVersion` with
   * `anthropicSupportedEffortTiers` so the family list and the date-suffix guard
   * stay in lockstep — a model parsed for effort gating is parsed identically
   * here for the thinking shape.
   */
  private modelSupportsAdaptiveThinking(history = false): boolean {
    const profile = this.getReasoningCapabilities()?.profile;
    if (profile === 'anthropic-adaptive') return true;
    if (profile && !history) return false;
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 6);
  }

  /**
   * Whether the model rejects the manual `thinking: { type: 'enabled',
   * budget_tokens: N }` shape with a 400. Opus 4.7+ and every 5.x family
   * (Fable 5, Mythos 5, Sonnet 5, …) dropped manual extended thinking in favor
   * of adaptive thinking, so a budget-tokens-shaped request errors on those
   * models — they must use `{ type: 'adaptive' }` with `output_config.effort`
   * instead (https://platform.claude.com/docs/en/build-with-claude/effort).
   * Opus 4.5/4.6 and Sonnet 4.6 still accept `budget_tokens` (deprecated on
   * 4.6), and unknown/unversioned ids keep the manual escape hatch, so both
   * return false. Shares `parseClaudeModelVersion` with the effort/adaptive
   * gates so the version rules can't drift.
   */
  private modelRejectsManualThinking(): boolean {
    const profile = this.getReasoningCapabilities()?.profile;
    if (profile) return profile === 'anthropic-adaptive';
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 7);
  }

  /**
   * Whether the model rejects the `temperature` sampling parameter with a 400.
   * Claude Opus 4.8+ deprecated temperature — the server controls sampling
   * determinism internally and responds with
   * `"temperature is deprecated for this model."` when the parameter is sent.
   * Older models (4.7 and below) and unknown/unversioned ids still accept it,
   * so both return false.
   */
  private modelRejectsTemperature(): boolean {
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 8);
  }

  private buildThinkingConfig(
    request: GenerateContentParameters,
    effectiveEffort: ReasoningEffort | undefined,
  ): AnthropicThinkingParam | undefined {
    const config = this.getReasoningConfig();
    const resolved = resolveReasoningForModel(this.cliConfig, config);
    // Official DeepSeek Messages API and OpenRouter's Anthropic Messages route
    // default DeepSeek thinking to ON when both `thinking` and `output_config`
    // are omitted, so disabling requires an explicit `{ type: 'disabled' }`
    // unless thinking is mandatory.
    const disabledThinking: AnthropicThinkingParam | undefined =
      (isDeepSeekAnthropicHostname(config) || isOpenRouterHostname(config)) &&
      resolved?.profile === 'deepseek-anthropic' &&
      resolved.canDisable !== false
        ? { type: 'disabled' }
        : undefined;

    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return disabledThinking;
    }

    const reasoning = getEffectiveReasoning(config, resolved);
    const requestBudgetCap = request.config?.thinkingConfig?.thinkingBudget;
    const applyRequestBudgetCap = (budgetTokens: number): number =>
      typeof requestBudgetCap === 'number' && requestBudgetCap > 0
        ? Math.min(budgetTokens, requestBudgetCap)
        : budgetTokens;

    if (reasoning === false) {
      return disabledThinking;
    }

    // Explicit budget_tokens is an escape hatch from the effort ladder: honor
    // what the user asked for without re-clamping to the effort label. A caller
    // may still provide a smaller per-request thinkingBudget when it also sets
    // a lower maxOutputTokens; Anthropic requires budget_tokens < max_tokens,
    // so that request-local ceiling keeps bounded side queries valid. This only
    // applies to models that still accept the manual
    // `{ type: 'enabled', budget_tokens }` shape (Opus 4.5/4.6, Sonnet 4.6,
    // older 4.x, and unknown/unversioned ids). Opus 4.7+ and every 5.x family
    // reject manual thinking with a 400 and require adaptive thinking, so on
    // those models the budget is dropped and `output_config.effort` governs
    // thinking depth instead
    // (https://platform.claude.com/docs/en/build-with-claude/effort).
    //
    // Checked before the adaptive-thinking branch so an explicit budget isn't
    // silently dropped on models that DO still honor it — adaptive omits
    // `budget_tokens` entirely, which would discard the user override.
    if (
      reasoning?.budget_tokens !== undefined &&
      !this.modelRejectsManualThinking()
    ) {
      return {
        type: 'enabled',
        budget_tokens: applyRequestBudgetCap(reasoning.budget_tokens),
      };
    }

    // A model that rejects manual thinking (Opus 4.7+, every 5.x) discards an
    // explicit budget_tokens in favor of adaptive thinking + output_config.
    // effort. Every other clamp in this PR leaves a one-time trace; mirror that
    // here so the dropped user override isn't silently invisible.
    if (
      reasoning?.budget_tokens !== undefined &&
      this.modelRejectsManualThinking() &&
      !this.budgetDropWarned
    ) {
      debugLogger.warn(
        `reasoning.budget_tokens=${reasoning.budget_tokens} is ignored on '${
          this.contentGeneratorConfig.model ?? 'unknown'
        }' (Opus 4.7+/5.x use adaptive thinking); output_config.effort governs thinking depth instead.`,
      );
      this.budgetDropWarned = true;
    }

    // Models that support adaptive thinking use { type: 'adaptive' } without
    // a budget_tokens field. The server controls the thinking budget via
    // output_config.effort instead.
    //
    // `display: 'summarized'` is set explicitly rather than relying on the
    // server default: Sonnet 4.6 defaults adaptive thinking's `display` to
    // `'summarized'`, but Opus 4.7+ and every 5.x family (Sonnet 5, Fable 5,
    // Mythos 5, …) silently changed the default to `'omitted'` — with no
    // error, thinking blocks stream back with empty `thinking` text, which
    // looks like a long pause before output to anyone rendering reasoning.
    // Setting it explicitly is a no-op on 4.6 (matches its existing default)
    // and required on 4.7+ to keep behavior consistent across the whole
    // adaptive-thinking model population.
    if (this.modelSupportsAdaptiveThinking()) {
      return { type: 'adaptive', display: 'summarized' };
    }

    // Budget path for non-adaptive (pre-4.6) models. resolveEffectiveEffort has
    // already clamped the tier to what the model accepts, so map each tier to a
    // budget that matches the spirit of the effort label written into
    // output_config. xhigh/max only reach here on DeepSeek-anthropic backends
    // (real pre-4.6 Anthropic models clamp them away).
    const budgetTokens =
      effectiveEffort === 'low'
        ? 16_000
        : effectiveEffort === 'max'
          ? 128_000
          : effectiveEffort === 'xhigh'
            ? 96_000
            : effectiveEffort === 'high'
              ? 64_000
              : 32_000;

    return {
      type: 'enabled',
      budget_tokens: applyRequestBudgetCap(budgetTokens),
    };
  }

  private buildOutputConfig(
    request: GenerateContentParameters,
    effectiveEffort: ReasoningEffort | undefined,
  ): { effort: ReasoningEffort } | undefined {
    // resolveEffectiveEffort already returns undefined when:
    //   - per-request includeThoughts is false (side queries)
    //   - reasoning is disabled or unset
    //   - the user didn't set an effort
    // and clamps the tier to what the current model supports. Just consume the
    // value here.
    if (effectiveEffort === undefined) return undefined;
    return { effort: effectiveEffort };
  }

  /**
   * Translate the Gemini-style `toolConfig.functionCallingConfig.mode` on
   * the request into an Anthropic `tool_choice` value.
   *
   * Mapping:
   *   mode 'ANY' on a model that accepts forced tool use → `{ type: 'any' }`
   *   mode 'ANY' on Opus 5.5 / Sonnet 5.5 / Fable 5.1 / Mythos 5.1 →
   *     `{ type: 'auto' }` (those ids 400 on "any" and "tool")
   *   mode 'NONE' or 'AUTO' or absent → undefined (Anthropic has no
   *     `tool_choice: { type: 'none' }`; to prevent tool calls the caller
   *     should omit `tools` entirely)
   *
   * Only emitted when `tools` is non-empty — Anthropic rejects requests
   * that carry `tool_choice` without a `tools` array.
   */
  private resolveToolChoice(
    request: GenerateContentParameters,
    tools: Anthropic.Tool[] | undefined,
  ): NonNullable<MessageCreateParamsNonStreaming['tool_choice']> | undefined {
    if (!tools || tools.length === 0) return undefined;
    const mode = request.config?.toolConfig?.functionCallingConfig?.mode;
    if (mode === 'ANY') {
      if (this.modelRejectsForcedToolChoice()) {
        return { type: 'auto' };
      }
      return { type: 'any' };
    }
    return undefined;
  }

  /**
   * Exact ids that reject `tool_choice` type "any" and "tool". Haiku 5.5,
   * Opus 5, Sonnet 5, Fable 5 and Mythos 5 stay on the historical mapping.
   * Unknown ids do too. Reseller prefixes and dotted aliases parse through
   * `parseClaudeModelVersion`.
   */
  private modelRejectsForcedToolChoice(): boolean {
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed || parsed.major !== 5) return false;
    const { family, minor } = parsed;
    if ((family === 'opus' || family === 'sonnet') && minor === 5) return true;
    if ((family === 'fable' || family === 'mythos') && minor === 1) {
      return true;
    }
    return false;
  }

  /**
   * Names declared tools permitted by the caller. Without an allowlist, every
   * declared tool is in scope.
   */
  private schemaToolNames(
    request: GenerateContentParameters,
    tools: Anthropic.Tool[],
  ): string[] {
    const declared = tools
      .map((tool) => tool.name)
      .filter((name) => name.length > 0);
    const allowed =
      request.config?.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    if (!allowed || allowed.length === 0) return declared;
    const allowedSet = new Set(allowed);
    return declared.filter((name) => allowedSet.has(name));
  }

  private appendSchemaToolInstruction(
    messages: Anthropic.MessageParam[],
    names: string[],
  ): void {
    if (names.length === 0) return;
    const text =
      'Answer by calling one of these tools and placing the structured ' +
      `result in its arguments, matching that tool's input schema: ${names.join(
        ', ',
      )}.` +
      (names.length === 1 && names[0] === 'respond_in_schema'
        ? ' If you do not call a tool, reply with only a raw JSON object of that same shape, with no Markdown fences or prose.'
        : '');
    const last = messages.at(-1);
    if (!last || last.role !== 'user') {
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      return;
    }
    if (typeof last.content === 'string') {
      last.content = last.content ? `${last.content}\n\n${text}` : text;
      return;
    }
    last.content = [...last.content, { type: 'text', text }];
  }

  private async *redactStreamErrors(
    stream: AsyncIterable<RawMessageStreamEvent>,
  ): AsyncGenerator<RawMessageStreamEvent> {
    try {
      for await (const event of stream) {
        yield event;
      }
    } catch (error) {
      throw normalizeStreamError(error);
    }
  }

  private responseHasAssistantPayload(
    response: GenerateContentResponse,
  ): boolean {
    return Boolean(
      response.candidates?.some((candidate) =>
        candidate.content?.parts?.some(
          (part) =>
            part.text ||
            part.thought ||
            part.thoughtSignature ||
            part.functionCall,
        ),
      ),
    );
  }

  private async *processStream(
    stream: AsyncIterable<RawMessageStreamEvent>,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    let messageId: string | undefined;
    let model: string | undefined;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let cachedTokensReported = false;
    let cacheCreationTokensReported = false;
    let promptTokens = 0;
    let promptTokensReported = false;
    let completionTokens = 0;
    let completionTokensReported = false;
    let finishReason: string | undefined;
    let finishMessage: string | undefined;

    const blocks = new Map<number, StreamingBlockState>();
    const deferredToolCalls: GenerateContentResponse[] = [];
    let hasEmptyToolCall = false;
    let hasMalformedToolCall = false;
    let hasNonObjectToolCall = false;
    let upstreamStreamFailed = false;
    let upstreamStreamError: unknown;
    const collectedResponses: GenerateContentResponse[] = [];
    const throwMalformedToolCall = (detail: string): never => {
      throw new InvalidStreamError(
        `Anthropic stream contained malformed tool call arguments: ${detail}`,
        'MALFORMED_TOOL_CALL',
      );
    };
    let messageStartUsagePending = false;
    const takePendingMessageStartUsage = () => {
      if (!messageStartUsagePending) return undefined;
      messageStartUsagePending = false;
      return buildAnthropicUsageMetadata({
        inputTokens: promptTokens,
        cacheReadTokens: cachedTokens,
        cacheCreationTokens,
        outputTokens: completionTokensReported ? completionTokens : undefined,
        cacheReadTokensReported: cachedTokensReported,
        cacheCreationTokensReported,
      });
    };

    const capturedStream = (async function* () {
      try {
        yield* stream;
      } catch (error) {
        upstreamStreamFailed = true;
        upstreamStreamError = error;
      }
    })();

    for await (const event of capturedStream) {
      reportAnthropicEvent(telemetryAttempt, event);
      switch (event.type) {
        case 'message_start': {
          messageId = event.message.id ?? messageId;
          model = event.message.model ?? model;
          promptTokensReported ||=
            typeof event.message.usage?.input_tokens === 'number';
          completionTokensReported ||=
            typeof event.message.usage?.output_tokens === 'number';
          cachedTokensReported ||=
            typeof event.message.usage?.cache_read_input_tokens === 'number';
          cacheCreationTokensReported ||=
            typeof event.message.usage?.cache_creation_input_tokens ===
            'number';
          cachedTokens =
            event.message.usage?.cache_read_input_tokens ?? cachedTokens;
          cacheCreationTokens =
            event.message.usage?.cache_creation_input_tokens ??
            cacheCreationTokens;
          promptTokens = event.message.usage?.input_tokens ?? promptTokens;
          completionTokens =
            event.message.usage?.output_tokens ?? completionTokens;
          messageStartUsagePending =
            promptTokensReported ||
            completionTokensReported ||
            cachedTokensReported ||
            cacheCreationTokensReported;
          break;
        }
        case 'content_block_start': {
          const index = event.index ?? 0;
          const type = String(event.content_block.type || 'text');
          const id =
            'id' in event.content_block ? event.content_block.id : undefined;
          const name =
            'name' in event.content_block
              ? event.content_block.name
              : undefined;
          const initialInput =
            type === 'tool_use' && 'input' in event.content_block
              ? JSON.stringify(event.content_block.input)
              : '';
          blocks.set(index, {
            type,
            id,
            name,
            inputJson: initialInput !== '{}' ? initialInput : '',
            signature:
              type === 'thinking' &&
              'signature' in event.content_block &&
              typeof event.content_block.signature === 'string'
                ? event.content_block.signature
                : '',
          });
          if (
            type === 'tool_use' &&
            typeof id === 'string' &&
            id.length > 0 &&
            typeof name === 'string' &&
            name.length > 0
          ) {
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              undefined,
              takePendingMessageStartUsage(),
            );
            setToolCallPreparations(chunk, [{ callId: id, toolName: name }]);
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        case 'content_block_delta': {
          const index = event.index ?? 0;
          const deltaType = (event.delta as { type?: string }).type || '';
          const blockState = blocks.get(index);

          if (deltaType === 'text_delta') {
            const text = 'text' in event.delta ? event.delta.text : '';
            if (text) {
              const chunk = this.buildLlmChunk(
                { text },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'thinking_delta') {
            const thinking =
              (event.delta as { thinking?: string }).thinking || '';
            if (thinking) {
              const chunk = this.buildLlmChunk(
                { text: thinking, thought: true },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'signature_delta' && blockState) {
            const signature =
              (event.delta as { signature?: string }).signature || '';
            if (signature) {
              blockState.signature += signature;
              const chunk = this.buildLlmChunk(
                { thought: true, thoughtSignature: signature },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'input_json_delta' && blockState) {
            const jsonDelta =
              (event.delta as { partial_json?: string }).partial_json || '';
            if (jsonDelta) {
              blockState.inputJson += jsonDelta;
            }
          }
          break;
        }
        case 'content_block_stop': {
          const index = event.index ?? 0;
          const blockState = blocks.get(index);
          if (blockState?.type === 'tool_use') {
            const inputJson = blockState.inputJson;
            const parseResult = inputJson
              ? parseToolCallArguments(inputJson)
              : { ok: true as const, value: {} };
            if (!parseResult.ok) {
              if (parseResult.reason === 'MALFORMED_JSON') {
                hasMalformedToolCall = true;
              } else {
                hasNonObjectToolCall = true;
              }
            } else {
              const chunk = this.buildLlmChunk(
                {
                  functionCall: {
                    id: blockState.id,
                    name: blockState.name,
                    args: parseResult.value,
                  },
                },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              hasEmptyToolCall ||= !inputJson;
              deferredToolCalls.push(chunk);
            }
          }
          blocks.delete(index);
          break;
        }
        case 'message_delta': {
          const stopReasonValue = event.delta.stop_reason;
          finishMessage ??=
            this.converter.mapAnthropicStopDetailsToFinishMessage(
              (event.delta as { stop_details?: unknown }).stop_details,
            );
          if (stopReasonValue) {
            finishReason = stopReasonValue;
            const hasOpenToolCall = [...blocks.values()].some(
              (block) => block.type === 'tool_use',
            );
            const hasUnconfirmedEmptyToolCall =
              hasEmptyToolCall && stopReasonValue !== 'tool_use';
            const hasTruncatedToolCall =
              hasMalformedToolCall ||
              hasOpenToolCall ||
              hasUnconfirmedEmptyToolCall;

            if (hasNonObjectToolCall) {
              throwMalformedToolCall(
                'completed argument buffer had a non-object JSON root',
              );
            } else if (
              hasTruncatedToolCall &&
              stopReasonValue === 'max_tokens'
            ) {
              // A zero-byte, malformed, or open argument buffer at max_tokens is
              // truncation, not an executable call. Emit only MAX_TOKENS so the
              // existing output-limit escalation/recovery path can retry with a
              // larger budget; the entire deferred tool-call batch is discarded.
              deferredToolCalls.length = 0;
              hasEmptyToolCall = false;
              hasMalformedToolCall = false;
              for (const [index, block] of blocks) {
                if (block.type === 'tool_use') blocks.delete(index);
              }
            } else if (hasTruncatedToolCall) {
              throwMalformedToolCall(
                hasOpenToolCall
                  ? 'tool-use block did not close before the stop reason'
                  : hasMalformedToolCall
                    ? 'completed argument buffer was not valid JSON'
                    : 'empty argument buffer lacked a tool-use stop reason',
              );
            } else if (deferredToolCalls.length > 0) {
              for (const chunk of deferredToolCalls.splice(0)) {
                collectedResponses.push(chunk);
                yield chunk;
              }
              hasEmptyToolCall = false;
            }
          }

          // Some Anthropic-compatible providers may include additional usage fields
          // (e.g. `input_tokens`, `cache_read_input_tokens`) even though the official
          // Anthropic SDK types only expose `output_tokens` here.
          const usageUnknown = event.usage as unknown;
          const usageRecord =
            usageUnknown && typeof usageUnknown === 'object'
              ? (usageUnknown as Record<string, unknown>)
              : undefined;

          if (event.usage?.output_tokens !== undefined) {
            completionTokens = event.usage.output_tokens;
            completionTokensReported = true;
          }
          if (usageRecord?.['input_tokens'] !== undefined) {
            const inputTokens = usageRecord['input_tokens'];
            if (typeof inputTokens === 'number') {
              promptTokens = inputTokens;
              promptTokensReported = true;
            }
          }
          if (usageRecord?.['cache_read_input_tokens'] !== undefined) {
            const cacheRead = usageRecord['cache_read_input_tokens'];
            if (typeof cacheRead === 'number') {
              cachedTokens = cacheRead;
              cachedTokensReported = true;
            }
          }
          if (usageRecord?.['cache_creation_input_tokens'] !== undefined) {
            const cacheCreate = usageRecord['cache_creation_input_tokens'];
            if (typeof cacheCreate === 'number') {
              cacheCreationTokens = cacheCreate;
              cacheCreationTokensReported = true;
            }
          }

          if (finishReason || event.usage) {
            messageStartUsagePending = false;
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              finishReason,
              buildAnthropicUsageMetadata({
                inputTokens: promptTokens,
                cacheReadTokens: cachedTokens,
                cacheCreationTokens,
                outputTokens: completionTokensReported
                  ? completionTokens
                  : undefined,
                cacheReadTokensReported: cachedTokensReported,
                cacheCreationTokensReported,
              }),
              finishMessage,
            );
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        case 'message_stop': {
          if (
            promptTokensReported ||
            completionTokensReported ||
            cachedTokensReported ||
            cacheCreationTokensReported
          ) {
            messageStartUsagePending = false;
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              finishReason,
              buildAnthropicUsageMetadata({
                inputTokens: promptTokens,
                cacheReadTokens: cachedTokens,
                cacheCreationTokens,
                outputTokens: completionTokensReported
                  ? completionTokens
                  : undefined,
                cacheReadTokensReported: cachedTokensReported,
                cacheCreationTokensReported,
              }),
              finishMessage,
            );
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        default:
          break;
      }
    }

    const hasOpenToolCall = [...blocks.values()].some(
      (block) => block.type === 'tool_use',
    );
    if (upstreamStreamFailed) {
      const upstreamErrorClassification =
        classifyRetryError(upstreamStreamError);
      // Match LlmChat's replay boundary: known mid-SSE socket cuts and
      // status-less upstream failures the provider traced with a request id
      // both release an already closed batch before the error propagates.
      // The status-less arm reaches this provider only through an id inside
      // the error body: the SDK builds a mid-stream failure as an
      // `APIConnectionError` without headers, so the `request-id` response
      // header never reaches `request_id` the way the OpenAI SDK stamps its
      // `x-request-id`. Same policy as the OpenAI path, narrower set of
      // producers — a gateway relaying its own id in the frame, rather than
      // the SDK handing one over from the response.
      // Releasing keeps the two providers' functionCall cuts on one footing —
      // the delivered call flips LlmChat's delivered flags
      // (`streamYieldedContentChunk`, `streamYieldedFunctionCall`), which
      // shuts replay and continuation, and the error-path persistence plus
      // the scheduler's repair flow take over. Withholding would instead
      // leave a resume over prose as the only recovery once answer text has
      // been delivered: a withheld batch never sets
      // `streamYieldedFunctionCall`, so the model would be asked to continue
      // an answer whose tool call it never saw.
      if (
        (isRetryableStreamTransportError(upstreamErrorClassification) ||
          isRetryableStatuslessUpstreamError(upstreamErrorClassification)) &&
        deferredToolCalls.length > 0 &&
        !hasEmptyToolCall &&
        !hasMalformedToolCall &&
        !hasNonObjectToolCall &&
        !hasOpenToolCall
      ) {
        for (const chunk of deferredToolCalls.splice(0)) {
          collectedResponses.push(chunk);
          yield chunk;
        }
      }
      throw upstreamStreamError;
    }

    const hasAssistantPayload = collectedResponses.some((response) =>
      this.responseHasAssistantPayload(response),
    );
    if (
      hasMalformedToolCall ||
      hasNonObjectToolCall ||
      deferredToolCalls.length > 0 ||
      (hasOpenToolCall && hasAssistantPayload)
    ) {
      throwMalformedToolCall(
        hasMalformedToolCall
          ? 'stream ended with a malformed argument buffer'
          : hasNonObjectToolCall
            ? 'stream ended with a non-object argument root'
            : deferredToolCalls.length > 0
              ? 'stream ended before deferred tool calls were confirmed'
              : 'stream ended with an open tool-use block',
      );
    }
  }

  // Some Anthropic-compatible gateways close the SSE stream with HTTP 200
  // but emit no assistant content or stop reason (e.g. billing / quota
  // limits hit mid-proxy). When that happens we probe once with the same
  // request in non-streaming mode so the real provider error surfaces
  // instead of the generic "stream ended without a finish reason".
  private async *processStreamWithEmptyFallback(
    stream: AsyncIterable<RawMessageStreamEvent>,
    fallbackRequest: MessageCreateParamsWithThinking,
    abortSignal: AbortSignal | undefined,
    headers: Record<string, string> | undefined,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    let hasAssistantPayload = false;
    let hasFinishReason = false;

    for await (const chunk of this.processStream(stream, telemetryAttempt)) {
      const candidates = chunk.candidates ?? [];
      hasFinishReason ||= candidates.some(
        (candidate) => candidate.finishReason !== undefined,
      );
      hasAssistantPayload ||= this.responseHasAssistantPayload(chunk);
      yield chunk;
    }

    if (hasAssistantPayload || hasFinishReason) {
      return;
    }

    debugLogger.warn(
      'Anthropic stream ended without assistant payload or finish reason; ' +
        'probing once with a non-streaming request to surface provider errors.',
    );

    let response: Message;
    // Derive a fresh short-lived child for the probe from the caller's signal.
    // Reusing the per-request controller is wrong here: the shared stream guard
    // already aborted it when the source drained (its `finally` cleanup), and
    // passing an already-aborted signal makes the SDK reject immediately with
    // a spurious AbortError instead of surfacing the provider's real error
    // (e.g. a 402 credit-balance response). A child of the caller's signal
    // keeps the probe cancellable by the user while ignoring the drain abort,
    // and aborting it once the probe settles releases the SDK's abort listener.
    const probeAc = createChildAbortController(abortSignal);
    try {
      runtimeDiagnostics.recordAnthropicWireRequest(fallbackRequest);
      const fallbackAttempt = reportAnthropicFollowingRequest(
        fallbackRequest,
        telemetryAttempt,
      );
      response = (await this.client.messages.create(fallbackRequest, {
        signal: probeAc.signal,
        ...(headers ? { headers } : {}),
        ...(shouldDisableProviderRetries() && { maxRetries: 0 }),
      })) as Message;
      reportAnthropicResponse(fallbackAttempt, response);
      yield this.converter.convertAnthropicResponseToLlm(response);
    } catch (error) {
      throw redactProxyError(error);
    } finally {
      probeAc.abort();
    }
  }

  private buildLlmChunk(
    part?: {
      text?: string;
      thought?: boolean;
      thoughtSignature?: string;
      functionCall?: unknown;
    },
    responseId?: string,
    model?: string,
    finishReason?: string,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    finishMessage?: string,
  ): GenerateContentResponse {
    const response = new GenerateContentResponse();
    response.responseId = responseId;
    response.createTime = Date.now().toString();
    response.modelVersion = model || undefined;
    response.promptFeedback = { safetyRatings: [] };

    const candidateParts = part ? [part as unknown as Part] : [];
    const mappedFinishReason =
      finishReason !== undefined
        ? this.converter.mapAnthropicFinishReasonToLlm(finishReason)
        : undefined;
    response.candidates = [
      {
        content: {
          parts: candidateParts,
          role: 'model' as const,
        },
        index: 0,
        safetyRatings: [],
        ...(mappedFinishReason ? { finishReason: mappedFinishReason } : {}),
        ...(finishMessage ? { finishMessage } : {}),
      },
    ];

    if (usageMetadata) {
      response.usageMetadata = usageMetadata;
    }

    return response;
  }
}
