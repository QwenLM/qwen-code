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
  isAuthUnavailable503Error,
  isHttpCapacityContentionError,
  isRateLimitContentionError,
  type RetryInfo,
} from '../utils/rateLimit.js';
import {
  DEFAULT_RETRY_OPTIONS,
  type RetryAttemptInfo,
} from '../utils/retry.js';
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

/**
 * Bounded inner HTTP attempt budget used on outer rate-limit rounds (`rateLimitRetryCount > 0`)
 * after transient rate-limit contention (HTTP 429 / 529 / statusless throttling).
 * Gives each outer retry a ~10.5s short burst (`1.5s + 3s + 6s`) to catch an open slot
 * without re-introducing `7 × 11 = 77` amplification or forcing single-shot probes into
 * 120s/240s/300s outer escalation under sustained 429 load.
 */
export const OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS = 4;

/**
 * Default outer backoff overrides for stream-establishment HTTP 429 errors (which already
 * spent ~76.5s across 7 inner attempts in round 0) when the route did not explicitly
 * configure `retryInitialDelayMs` or `retryMaxDelayMs`.
 */
export const HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS = 15_000;
export const HTTP_429_ESTABLISHMENT_MAX_DELAY_MS = 60_000;
export const HTTP_429_ESTABLISHMENT_JITTER_RATIO = 0.25;

export function getOuterRateLimitInnerMaxAttempts(
  rateLimitRetryCount: number,
  lastRateLimitError: unknown,
): number | undefined {
  if (rateLimitRetryCount <= 0) return undefined;
  return isRateLimitContentionError(lastRateLimitError)
    ? OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS
    : 1;
}

export function emitHttpRetryProgress(
  info: RetryAttemptInfo,
  maxAttempts: number | undefined,
  onHttpRetryProgress?: (retryInfo: RetryInfo) => void,
): void {
  if (!onHttpRetryProgress) return;
  if (info.delayMs < 2000 && info.attempt < 2) return;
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
  },
  guards: {
    isSchemaDepthError: (msg: string) => boolean;
    isInvalidArgumentError: (msg: string) => boolean;
  },
): boolean {
  if (isAuthUnavailable503Error(error)) {
    return false;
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
