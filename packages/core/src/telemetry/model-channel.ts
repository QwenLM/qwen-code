/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  type ModelInvocationObservation,
  withModelObservationScope,
} from './model-observation.js';

export function modelChannelKey(
  authType: string,
  model: string,
  endpoint?: string,
  envKey?: string,
) {
  return createHash('sha256')
    .update(JSON.stringify([authType, model, endpoint, envKey]))
    .digest('hex');
}

export interface ModelChannelRoute {
  authType: string;
  id: string;
  baseUrl?: string;
  envKey?: string;
  registryBaseUrl?: string;
  runtimeSnapshotId?: string;
  isRuntimeModel?: boolean;
}

export function modelChannelKeyForCatalogModel(
  model: Pick<
    ModelChannelRoute,
    'authType' | 'id' | 'baseUrl' | 'envKey' | 'isRuntimeModel'
  >,
  runtime?: { baseUrl?: string; apiKeyEnvKey?: string },
) {
  if (model.isRuntimeModel && runtime) {
    return modelChannelKey(
      model.authType,
      model.id,
      runtime.baseUrl,
      runtime.apiKeyEnvKey,
    );
  }
  return modelChannelKey(model.authType, model.id, model.baseUrl, model.envKey);
}

export function modelChannelKeyForRequest(
  model: string,
  request: { authType: string; baseUrl?: string; apiKeyEnvKey?: string },
  routes: readonly ModelChannelRoute[],
  options: {
    registryBaseUrl?: string | null;
    runtime?: { baseUrl?: string; apiKeyEnvKey?: string };
  } = {},
): string | undefined {
  const candidates = routes.filter(
    (route) =>
      route.authType === request.authType &&
      (route.id === model || route.runtimeSnapshotId === model),
  );
  const selectedRoute =
    options.registryBaseUrl !== undefined
      ? candidates.find(
          (route) =>
            route.isRuntimeModel !== true &&
            (route.registryBaseUrl ?? null) === options.registryBaseUrl,
        )
      : undefined;
  if (selectedRoute) {
    return modelChannelKey(
      request.authType,
      selectedRoute.id,
      selectedRoute.baseUrl,
      selectedRoute.envKey,
    );
  }
  const runtime = candidates.find((route) => route.isRuntimeModel === true);
  if (runtime) {
    const runtimeBaseUrl = options.runtime
      ? options.runtime.baseUrl
      : (runtime.baseUrl ?? request.baseUrl);
    const runtimeEnvKey = options.runtime
      ? options.runtime.apiKeyEnvKey
      : (runtime.envKey ?? request.apiKeyEnvKey);
    return modelChannelKey(
      request.authType,
      runtime.id,
      runtimeBaseUrl,
      runtimeEnvKey,
    );
  }
  const requestBaseUrl = request.baseUrl ?? undefined;
  const requestEnvKey = request.apiKeyEnvKey ?? undefined;
  const exact = candidates.find(
    (route) =>
      (route.baseUrl ?? undefined) === requestBaseUrl &&
      (route.envKey ?? undefined) === requestEnvKey,
  );
  const sameEndpoint = candidates.filter(
    (route) => (route.baseUrl ?? undefined) === requestBaseUrl,
  );
  const sameEnv = candidates.filter(
    (route) => (route.envKey ?? undefined) === requestEnvKey,
  );
  if (!exact && sameEndpoint.length > 1) return undefined;
  const route =
    exact ??
    sameEndpoint[0] ??
    (sameEnv.length === 1 ? sameEnv[0] : undefined) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  return route
    ? modelChannelKey(request.authType, route.id, route.baseUrl, route.envKey)
    : undefined;
}

export type ChannelSample = {
  channelKey: string;
  executionId: string;
  at: number;
  success: boolean;
  ttftMs?: number;
};

export interface ChannelAttempt {
  readonly aborted: boolean;
  observe(observation: ModelInvocationObservation): void;
  confirm(): void;
  fail(): void;
  cancel(): void;
}

export function createModelChannelAttempt(
  channelKey: string,
  emit: (sample: ChannelSample) => void,
  signal?: AbortSignal,
): ChannelAttempt {
  let pending: ChannelSample | undefined;
  let pendingError:
    | { executionId: string; at: number; ttftMs?: number }
    | undefined;
  let settled = false;
  const aborted = () => signal?.aborted === true;
  const emitSample = (sample: ChannelSample) => {
    try {
      emit(sample);
    } catch {
      // Observation must never fail the model request.
    }
  };
  return {
    get aborted() {
      return aborted();
    },
    observe({ source, executionId, at, outcome, ttftMs }) {
      if (
        settled ||
        aborted() ||
        source !== 'main' ||
        (outcome !== 'success' && outcome !== 'error')
      ) {
        return;
      }
      if (pendingError) {
        const failed = pendingError;
        pendingError = undefined;
        emitSample({
          channelKey,
          executionId: failed.executionId,
          at: failed.at,
          success: false,
        });
      }
      if (outcome === 'success') {
        pending = {
          channelKey,
          executionId,
          at,
          success: true,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
        };
        return;
      }
      pendingError = {
        executionId,
        at,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
      };
    },
    confirm() {
      if (settled) return;
      settled = true;
      const sample = pending;
      const error = pendingError;
      pending = undefined;
      pendingError = undefined;
      if (aborted()) return;
      if (sample) emitSample(sample);
      if (error) {
        emitSample({
          channelKey,
          executionId: error.executionId,
          at: error.at,
          success: true,
          ...(error.ttftMs !== undefined ? { ttftMs: error.ttftMs } : {}),
        });
      }
    },
    fail() {
      if (settled) return;
      settled = true;
      const sample = pending;
      const error = pendingError;
      pending = undefined;
      pendingError = undefined;
      if (aborted()) return;
      if (sample) {
        emitSample({
          channelKey: sample.channelKey,
          executionId: sample.executionId,
          at: sample.at,
          success: false,
        });
      }
      if (error) {
        emitSample({
          channelKey,
          executionId: error.executionId,
          at: error.at,
          success: false,
        });
      }
    },
    cancel() {
      if (settled) return;
      settled = true;
      pending = undefined;
      pendingError = undefined;
    },
  };
}

export function observeModelChannel<T>(
  sessionId: string,
  attempt: ChannelAttempt,
  dispatch: () => T,
): T {
  return withModelObservationScope(
    {
      sessionId,
      source: 'main',
      observationFailed: () => {},
      observe: (observation) => attempt.observe(observation),
    },
    dispatch,
  );
}
