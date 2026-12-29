/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  PromptCacheSharingParameters,
} from './contentGenerator.js';
import {
  buildRequestOverrides,
  snapshotBoundRoute,
  type RequestOverrides,
} from './bound-route.js';
import type { ChatChannelSnapshot } from './llm-chat-channel.js';

type BoundRoute = NonNullable<ReturnType<typeof snapshotBoundRoute>>;
import {
  formatRetryErrorSummary,
  getRateLimitRetryDelayMs,
  getStreamRateLimitRetryPolicy,
  isAuthUnavailable503Error,
  isHttpCapacityContentionError,
  isRateLimitContentionError,
  isRateLimitError,
  type RetryInfo,
} from '../utils/rateLimit.js';
import {
  DEFAULT_RETRY_OPTIONS,
  type HeartbeatInfo,
  type RetryAttemptInfo,
  type RetryOptions,
} from '../utils/retry.js';
import { getRetryAfterDelayMs, getRetryDelayMs } from '../utils/retryPolicy.js';
import { getErrorStatus } from '../utils/errors.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import {
  classifyRetryError,
  isRetryableUpstreamError,
} from '../utils/retryErrorClassification.js';

export interface RefreshedRetryRoute {
  model: string;
  overrides: RequestOverrides | undefined;
  routeKey: string;
}

export interface RetryRouteState {
  model: string;
  boundRoute: BoundRoute | undefined;
  requestRouteKey: string;
  cgConfig: ContentGeneratorConfig | undefined;
  requestOverrides: RequestOverrides | undefined;
  maxRateLimitRetries: number;
  retryInitialDelayMs: number;
  retryMaxDelayMs: number;
  extraRetryErrorCodes: readonly number[] | undefined;
  refresh(onRouteChanged: () => void): RefreshedRetryRoute | undefined;
}

export function createRetryRouteState(options: {
  config: Config;
  initialModel: string;
  exactRoute: Parameters<typeof buildRequestOverrides>[0];
  boundRoute: BoundRoute | undefined;
  routeConfig: ContentGeneratorConfig | undefined;
  initialRouteKey: string;
  allowPersistentRetry: boolean;
  preparedRequestPresent: boolean;
  buildChannelSnapshot?: (
    routeConfig: ContentGeneratorConfig | undefined,
  ) => ChatChannelSnapshot | undefined;
  defaults: {
    maxRetries: number;
    initialDelayMs: number;
    maxDelayMs: number;
  };
}): RetryRouteState {
  const {
    config,
    exactRoute,
    allowPersistentRetry,
    preparedRequestPresent,
    defaults,
  } = options;
  const routeLocked =
    Boolean(exactRoute) ||
    preparedRequestPresent ||
    options.boundRoute === undefined ||
    options.initialModel !== config.getModel();

  const initialCgConfig =
    options.routeConfig ?? config.getContentGeneratorConfig();
  const state: RetryRouteState = {
    model: options.initialModel,
    boundRoute: options.boundRoute,
    requestRouteKey: options.initialRouteKey,
    cgConfig: initialCgConfig,
    requestOverrides: buildRequestOverrides(
      exactRoute,
      options.boundRoute,
      allowPersistentRetry,
      options.buildChannelSnapshot?.(initialCgConfig),
    ),
    maxRateLimitRetries: initialCgConfig?.maxRetries ?? defaults.maxRetries,
    retryInitialDelayMs:
      initialCgConfig?.retryInitialDelayMs ?? defaults.initialDelayMs,
    retryMaxDelayMs: initialCgConfig?.retryMaxDelayMs ?? defaults.maxDelayMs,
    extraRetryErrorCodes: initialCgConfig?.retryErrorCodes,
    refresh(onRouteChanged: () => void): RefreshedRetryRoute | undefined {
      if (routeLocked) return undefined;
      const nextModel = config.getModel();
      const nextBoundRoute = snapshotBoundRoute(config);
      if (!nextBoundRoute) return undefined;
      const nextRouteConfig = nextBoundRoute.contentGeneratorConfig;
      const nextRouteKey = config.getModelRouteIdentity(
        nextModel,
        nextRouteConfig,
      );
      if (
        nextModel === state.model &&
        nextRouteKey === state.requestRouteKey &&
        nextRouteConfig?.baseUrl === state.cgConfig?.baseUrl &&
        nextRouteConfig?.authType === state.cgConfig?.authType
      ) {
        return undefined;
      }
      state.model = nextModel;
      state.boundRoute = nextBoundRoute;
      state.requestRouteKey = nextRouteKey;
      state.cgConfig = nextRouteConfig;
      state.maxRateLimitRetries =
        nextRouteConfig?.maxRetries ?? defaults.maxRetries;
      state.retryInitialDelayMs =
        nextRouteConfig?.retryInitialDelayMs ?? defaults.initialDelayMs;
      state.retryMaxDelayMs =
        nextRouteConfig?.retryMaxDelayMs ?? defaults.maxDelayMs;
      state.extraRetryErrorCodes = nextRouteConfig?.retryErrorCodes;
      state.requestOverrides = buildRequestOverrides(
        undefined,
        nextBoundRoute,
        allowPersistentRetry,
        options.buildChannelSnapshot?.(nextRouteConfig),
      );
      onRouteChanged();
      return {
        model: state.model,
        overrides: state.requestOverrides,
        routeKey: state.requestRouteKey,
      };
    },
  };
  return state;
}

export async function* establishStreamWithRetryEvents<TEvent>(
  start: (
    onRetryProgress: (retryInfo: RetryInfo) => void,
  ) => Promise<AsyncGenerator<GenerateContentResponse>>,
  makeRetryEvent: (retryInfo: RetryInfo) => TEvent,
): AsyncGenerator<TEvent, AsyncGenerator<GenerateContentResponse>> {
  const pendingRetries: RetryInfo[] = [];
  let wake: (() => void) | undefined;
  let settled:
    | { ok: true; stream: AsyncGenerator<GenerateContentResponse> }
    | { ok: false; error: unknown }
    | undefined;

  start((retryInfo) => {
    pendingRetries.push(retryInfo);
    wake?.();
  }).then(
    (stream) => {
      settled = { ok: true, stream };
      wake?.();
    },
    (error: unknown) => {
      settled = { ok: false, error };
      wake?.();
    },
  );

  for (;;) {
    if (settled) {
      if (!settled.ok) throw settled.error;
      return settled.stream;
    }
    const retryInfo = pendingRetries.shift();
    if (retryInfo) {
      yield makeRetryEvent(retryInfo);
      continue;
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (settled || pendingRetries.length > 0) resolve();
    });
    wake = undefined;
  }
}

/**
 * Bounded inner HTTP attempt budget used on outer rate-limit rounds (`rateLimitRetryCount > 0`)
 * after transient rate-limit contention (HTTP 429 / 529 / statusless throttling).
 * Gives each outer retry a ~10.5s short burst (`1.5s + 3s + 6s`) to catch an open slot
 * without re-introducing `7 × 11 = 77` amplification or forcing single-shot probes into
 * 120s/240s/300s outer escalation under sustained 429 load.
 */
export const OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS = 4;

/**
 * Server-directed `Retry-After` threshold (ms) at or above which an outer-round
 * inner retry burst exits immediately and defers the wait to `LlmChat`'s outer
 * rate-limit loop, preventing long `Retry-After` waits (e.g. 300s) from being
 * multiplied across the 4-attempt inner burst.
 */
export const OUTER_BURST_DEFER_RETRY_AFTER_MS = 10_000;

/**
 * Default outer backoff overrides for stream-establishment HTTP 429/529 errors (which already
 * spent ~76.5s across 7 inner attempts in round 0) when the route did not explicitly
 * configure `retryInitialDelayMs` or `retryMaxDelayMs`.
 */
export const HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS = 15_000;
export const HTTP_429_ESTABLISHMENT_MAX_DELAY_MS = 60_000;
export const HTTP_429_ESTABLISHMENT_JITTER_RATIO = 0.25;

/**
 * Internal control-flow sentinel thrown when a hot route switch (`setModel`) is
 * detected before dispatching an inner retry attempt, so `LlmChat` exits the
 * old route's `retryWithBackoff` loop and starts a fresh round 0 (full inner
 * attempt budget, delay ladder, and provider config) for the new route.
 */
export class RetryRouteSwitchedError extends Error {
  constructor() {
    super('Retry route switched');
    this.name = 'RetryRouteSwitchedError';
  }
}

export function getOuterRateLimitInnerMaxAttempts(
  rateLimitRetryCount: number,
  lastRateLimitError: unknown,
  lastRateLimitStatusCode?: number,
): number | undefined {
  if (rateLimitRetryCount <= 0) return undefined;
  return isRateLimitContentionError(lastRateLimitError, lastRateLimitStatusCode)
    ? OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS
    : 1;
}

export function resolveInnerRetryPolicy(options: {
  singleAttempt: boolean;
  maxInnerAttempts: number | undefined;
  allowPersistentRetry: boolean;
  unattendedMode: boolean;
}): {
  retryOptions: Partial<RetryOptions>;
  progressMaxAttempts: number | undefined;
  deferLongRetryAfter: boolean;
} {
  const {
    singleAttempt,
    maxInnerAttempts,
    allowPersistentRetry,
    unattendedMode,
  } = options;
  const persistentMode =
    !singleAttempt &&
    maxInnerAttempts === undefined &&
    allowPersistentRetry &&
    unattendedMode;
  return {
    retryOptions: {
      persistentMode,
      boundedRetries: true,
      ...(singleAttempt
        ? { singleAttempt: true }
        : maxInnerAttempts !== undefined
          ? { maxAttempts: maxInnerAttempts }
          : {}),
      ...(persistentMode
        ? {
            heartbeatFn: (info: HeartbeatInfo) => {
              process.stderr.write(
                `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
              );
            },
          }
        : {}),
    },
    progressMaxAttempts: singleAttempt ? 1 : maxInnerAttempts,
    deferLongRetryAfter: !singleAttempt && (maxInnerAttempts ?? 0) > 1,
  };
}

export function shouldEnterStreamRateLimitRetry(
  error: unknown,
  options: {
    extraRetryErrorCodes: readonly number[] | undefined;
    streamEstablished: boolean;
    statusCode: number | undefined;
  },
): boolean {
  if (
    error instanceof ResponsesHttpError &&
    error.headers.get('x-should-retry') === 'false'
  ) {
    return false;
  }
  if (isRateLimitError(error, options.extraRetryErrorCodes)) {
    return true;
  }
  // Proxy `503 auth_unavailable` responses can embed numeric upstream 4xx codes
  // (e.g. `{"error":{"code":401,"message":"auth_unavailable"}}`) that cause
  // `isRateLimitError` (body-code-first) to return false. Admit them here so
  // they still receive the narrowed 2-probe (15s/30s) outer recovery window.
  if (isAuthUnavailable503Error(error)) {
    return true;
  }
  // Admit stream-establishment HTTP 529 (capacity overload) into the outer
  // capacity-retry ladder by default without changing mid-stream 529 replay.
  return (
    !options.streamEstablished &&
    isHttpCapacityContentionError(error, options.statusCode)
  );
}

export function emitHttpRetryProgress(
  info: RetryAttemptInfo,
  maxAttempts: number | undefined,
  onHttpRetryProgress?: (retryInfo: RetryInfo) => void,
  reportAllHttpRetries = false,
): void {
  if (!onHttpRetryProgress) return;
  if (!reportAllHttpRetries && info.delayMs < 2000 && info.attempt < 2) return;
  onHttpRetryProgress({
    message: formatRetryErrorSummary(info.error, info.errorStatus),
    attempt: info.attempt,
    maxRetries: maxAttempts ?? DEFAULT_RETRY_OPTIONS.maxAttempts,
    delayMs: info.delayMs,
    skipDelay: info.skipDelay ?? (() => {}),
    ...(info.errorStatus !== undefined ? { statusCode: info.errorStatus } : {}),
    phase: 'http',
  });
}

export function shouldRetryStreamEstablishmentError(
  error: unknown,
  context: {
    authType: string | undefined;
    extraRetryErrorCodes: readonly number[] | undefined;
    deferLongRetryAfter?: boolean;
  },
  guards: {
    isSchemaDepthError: (msg: string) => boolean;
    isInvalidArgumentError: (msg: string) => boolean;
  },
): boolean {
  if (error instanceof RetryRouteSwitchedError) {
    return false;
  }
  if (isAuthUnavailable503Error(error)) {
    return false;
  }
  if (
    context.deferLongRetryAfter &&
    (isRateLimitError(error, context.extraRetryErrorCodes) ||
      isHttpCapacityContentionError(error))
  ) {
    const retryAfterMs = getRetryAfterDelayMs(error);
    if (
      retryAfterMs !== null &&
      retryAfterMs >= OUTER_BURST_DEFER_RETRY_AFTER_MS
    ) {
      return false;
    }
  }
  if (error instanceof ResponsesHttpError) {
    return error.shouldRetry(context.extraRetryErrorCodes);
  }
  if (error instanceof Error) {
    if (guards.isSchemaDepthError(error.message)) return false;
    if (guards.isInvalidArgumentError(error.message)) return false;
  }
  const status = getErrorStatus(error);
  if (status === 400) {
    const classification = classifyRetryError(error, context);
    return (
      classification.kind === 'transport' ||
      classification.reason === 'upstream-model-output-error'
    );
  }
  if (status === 429) return true;
  if (status && status >= 500 && status < 600) return true;
  return isRetryableUpstreamError(error, context.extraRetryErrorCodes);
}

export function planStreamRateLimitRetry(options: {
  error: unknown;
  attemptCount: number;
  retryRoute: RetryRouteState;
  defaults: {
    maxRetries: number;
    initialDelayMs: number;
    maxDelayMs: number;
  };
  statusCode: number | undefined;
  streamEstablished?: boolean;
  random?: () => number;
}): {
  shouldRetry: boolean;
  maxRetries: number;
  delayMs: number;
  message: string;
  statusCode: number | undefined;
} {
  const {
    error,
    attemptCount,
    retryRoute,
    defaults,
    statusCode,
    streamEstablished = true,
    random,
  } = options;
  const retryPolicy = getStreamRateLimitRetryPolicy(error, {
    maxRetries: retryRoute.maxRateLimitRetries,
    initialDelayMs: retryRoute.retryInitialDelayMs,
    maxDelayMs: retryRoute.retryMaxDelayMs,
  });
  if (attemptCount >= retryPolicy.maxRetries) {
    return {
      shouldRetry: false,
      maxRetries: retryPolicy.maxRetries,
      delayMs: 0,
      message: '',
      statusCode,
    };
  }
  const hasExplicitDelayConfig =
    retryRoute.cgConfig?.retryInitialDelayMs !== undefined ||
    retryRoute.cgConfig?.retryMaxDelayMs !== undefined;
  const useHttp429EstablishmentDefaults =
    !streamEstablished &&
    !hasExplicitDelayConfig &&
    isHttpCapacityContentionError(error, statusCode);
  const maxDelayMs = useHttp429EstablishmentDefaults
    ? Math.min(retryPolicy.maxDelayMs, HTTP_429_ESTABLISHMENT_MAX_DELAY_MS)
    : retryPolicy.maxDelayMs;
  const initialDelayMs = useHttp429EstablishmentDefaults
    ? Math.min(
        retryPolicy.initialDelayMs,
        HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS,
        maxDelayMs,
      )
    : retryPolicy.initialDelayMs;
  const delayMs = getRateLimitRetryDelayMs(attemptCount + 1, {
    ...defaults,
    initialDelayMs,
    maxDelayMs,
    retryAfterMaxDelayMs: retryPolicy.maxDelayMs,
    ...(useHttp429EstablishmentDefaults
      ? { jitterRatio: HTTP_429_ESTABLISHMENT_JITTER_RATIO }
      : {}),
    ...(random !== undefined ? { random } : {}),
    error,
  });
  return {
    shouldRetry: true,
    maxRetries: retryPolicy.maxRetries,
    delayMs,
    message: formatRetryErrorSummary(error, statusCode),
    statusCode,
  };
}

export interface ActiveAttemptRoute {
  model: string;
  overrides: RequestOverrides | undefined;
  routeKey: string;
  generator: ContentGenerator;
  config: ContentGeneratorConfig | undefined;
  authType: string | undefined;
  retryErrorCodes: readonly number[] | undefined;
  request: PromptCacheSharingParameters;
  refreshIfNeeded(
    attemptNumber: number,
    refreshRetryRoute: (() => RefreshedRetryRoute | undefined) | undefined,
  ): void;
}

export function createActiveAttemptRoute(options: {
  config: Config;
  model: string;
  overrides: RequestOverrides | undefined;
  routeKey: string;
  buildRequest: (requestModel: string) => PromptCacheSharingParameters;
}): ActiveAttemptRoute {
  const { config, buildRequest } = options;
  const initialConfig =
    options.overrides?.contentGeneratorConfig ??
    config.getContentGeneratorConfig();
  const active: ActiveAttemptRoute = {
    model: options.model,
    overrides: options.overrides,
    routeKey: options.routeKey,
    generator:
      options.overrides?.contentGenerator ?? config.getContentGenerator(),
    config: initialConfig,
    authType: options.overrides?.retryAuthType ?? initialConfig?.authType,
    retryErrorCodes:
      options.overrides?.retryErrorCodes ?? initialConfig?.retryErrorCodes,
    request: buildRequest(options.model),
    refreshIfNeeded(attemptNumber, refreshRetryRoute) {
      if (attemptNumber <= 1 || !refreshRetryRoute) return;
      const nextRoute = refreshRetryRoute();
      if (!nextRoute) return;
      throw new RetryRouteSwitchedError();
    },
  };
  return active;
}

/**
 * The mid-stream retry budget a route gets when it sets none of the `stream*`
 * keys of its generation config: replays and continuations of a stream that
 * was cut while being read, as opposed to retries of a request that failed to
 * establish (#7898).
 */
const DEFAULT_STREAM_RETRY_CONFIG = {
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
   * this is sized like `MAX_OUTPUT_RECOVERY_ATTEMPTS` in `llm-chat.ts` rather
   * than like the replay budget.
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
  /** The largest a replay or continuation delay grows to. */
  maxDelayMs: 30_000,
};

/** The jitter the establishment path applies to its own delays. */
const STREAM_RETRY_JITTER_RATIO = 0.3;

export interface StreamRetryConfig {
  maxRetries: number;
  maxContinuationRetries: number;
  maxToolArgumentStallRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

/**
 * The mid-stream budget of the route in use (#21400): what the model's
 * provider entry or `model.generationConfig` sets, and the defaults above
 * where neither does. The stall budget stays fixed: it is a guard against
 * retrying the same stall over and over, not a budget to size.
 */
export function resolveStreamRetryConfig(
  cgConfig: ContentGeneratorConfig | undefined,
): StreamRetryConfig {
  return {
    maxRetries:
      cgConfig?.streamReplayMaxRetries ??
      DEFAULT_STREAM_RETRY_CONFIG.maxRetries,
    maxContinuationRetries:
      cgConfig?.streamContinuationMaxRetries ??
      DEFAULT_STREAM_RETRY_CONFIG.maxContinuationRetries,
    maxToolArgumentStallRetries:
      DEFAULT_STREAM_RETRY_CONFIG.maxToolArgumentStallRetries,
    initialDelayMs:
      cgConfig?.streamRetryInitialDelayMs ??
      DEFAULT_STREAM_RETRY_CONFIG.initialDelayMs,
    maxDelayMs:
      cgConfig?.streamRetryMaxDelayMs ?? DEFAULT_STREAM_RETRY_CONFIG.maxDelayMs,
  };
}

/**
 * The delay before the given replay or continuation (1-based): exponential
 * from the initial delay, capped, with jitter — the policy the establishment
 * path uses. With the default budgets the steps are 1 s and 2 s before a
 * replay and 1 s, 2 s and 4 s before a continuation.
 */
export function streamRetryDelayMs(
  config: StreamRetryConfig,
  attempt: number,
): number {
  return getRetryDelayMs({
    attempt,
    initialDelayMs: config.initialDelayMs,
    maxDelayMs: config.maxDelayMs,
    jitterRatio: STREAM_RETRY_JITTER_RATIO,
  });
}
