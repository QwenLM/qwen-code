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

type BoundRoute = NonNullable<ReturnType<typeof snapshotBoundRoute>>;
import {
  formatRetryErrorSummary,
  getRateLimitRetryDelayMs,
  getStreamRateLimitRetryPolicy,
  type RetryInfo,
} from '../utils/rateLimit.js';
import {
  DEFAULT_RETRY_OPTIONS,
  type RetryAttemptInfo,
} from '../utils/retry.js';
import { getRetryDelayMs } from '../utils/retryPolicy.js';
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

export function emitHttpRetryProgress(
  info: RetryAttemptInfo,
  singleAttempt: boolean,
  onHttpRetryProgress?: (retryInfo: RetryInfo) => void,
): void {
  if (!onHttpRetryProgress) return;
  if (info.delayMs < 2000 && info.attempt < 2) return;
  onHttpRetryProgress({
    message: formatRetryErrorSummary(info.error, info.errorStatus),
    attempt: info.attempt,
    maxRetries: singleAttempt ? 1 : DEFAULT_RETRY_OPTIONS.maxAttempts,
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
  },
  guards: {
    isSchemaDepthError: (msg: string) => boolean;
    isInvalidArgumentError: (msg: string) => boolean;
  },
): boolean {
  if (error instanceof ResponsesHttpError) {
    return error.shouldRetry(context.extraRetryErrorCodes);
  }
  if (error instanceof Error) {
    if (guards.isSchemaDepthError(error.message)) return false;
    if (guards.isInvalidArgumentError(error.message)) return false;
  }
  const status = getErrorStatus(error);
  if (status === 400) {
    return classifyRetryError(error, context).kind === 'transport';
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
}): {
  shouldRetry: boolean;
  maxRetries: number;
  delayMs: number;
  message: string;
  statusCode: number | undefined;
} {
  const { error, attemptCount, retryRoute, defaults, statusCode } = options;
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
  const delayMs = getRateLimitRetryDelayMs(attemptCount + 1, {
    ...defaults,
    initialDelayMs: retryPolicy.initialDelayMs,
    maxDelayMs: retryPolicy.maxDelayMs,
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
    onRequestUpdated: (request: PromptCacheSharingParameters) => void,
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
    refreshIfNeeded(attemptNumber, refreshRetryRoute, onRequestUpdated) {
      if (attemptNumber <= 1 || !refreshRetryRoute) return;
      const nextRoute = refreshRetryRoute();
      if (!nextRoute) return;
      active.model = nextRoute.model;
      active.overrides = nextRoute.overrides;
      active.routeKey = nextRoute.routeKey;
      active.generator =
        active.overrides?.contentGenerator ?? config.getContentGenerator();
      active.config =
        active.overrides?.contentGeneratorConfig ??
        config.getContentGeneratorConfig();
      active.authType =
        active.overrides?.retryAuthType ?? active.config?.authType;
      active.retryErrorCodes =
        active.overrides?.retryErrorCodes ?? active.config?.retryErrorCodes;
      active.request = buildRequest(active.model);
      onRequestUpdated(active.request);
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
