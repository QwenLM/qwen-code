/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ModelHealthEnabledContext } from '../../ModelHealthEnabledContext';
import type { WebShellModelRouteHealth } from '../model-health';
import type {
  ManagedAgentProvider,
  ManagedModelRouteHealth,
} from './managed-agent-provider';

const EMPTY_HEALTH_MAP: ReadonlyMap<string, WebShellModelRouteHealth> =
  new Map();

export interface UseManagedModelHealthOptions {
  /** Overrides `ModelHealthEnabledContext` when explicitly supplied. */
  enabled?: boolean;
  /** Optional Workspace scope filter forwarded to `/model-health/query`. */
  workspaceId?: string;
}

export interface UseManagedModelHealthResult {
  healthByModelId: ReadonlyMap<string, WebShellModelRouteHealth>;
  refreshModelHealth: () => Promise<void>;
}

function toWebShellRouteHealth(
  route: ManagedModelRouteHealth,
): WebShellModelRouteHealth {
  return {
    routeKey: route.routeKey,
    authType: route.authType,
    modelId: route.modelId,
    source: route.source,
    status: route.status,
    ...(route.outputTokensPerSec !== undefined
      ? { outputTokensPerSec: route.outputTokensPerSec }
      : {}),
    ...(route.generationTokensPerSec !== undefined
      ? { generationTokensPerSec: route.generationTokensPerSec }
      : {}),
    ...(route.ttftP50Ms !== undefined ? { ttftP50Ms: route.ttftP50Ms } : {}),
    ...(route.ttftP95Ms !== undefined ? { ttftP95Ms: route.ttftP95Ms } : {}),
    errorRate: route.errorRate,
    ...(route.retryRate !== undefined ? { retryRate: route.retryRate } : {}),
    ...(route.cacheReadRate !== undefined
      ? { cacheReadRate: route.cacheReadRate }
      : {}),
    requests: route.requests,
    errors: route.errors,
    retries: route.retries,
    consecutiveErrors: route.consecutiveErrors,
    sampleCount: route.sampleCount,
    activeSessions: route.activeSessions,
    ...(route.lastError !== undefined ? { lastError: route.lastError } : {}),
    updatedAt: route.updatedAt,
    ...(route.baseline !== undefined ? { baseline: route.baseline } : {}),
  };
}

export function buildManagedModelHealthMap(
  routes: readonly ManagedModelRouteHealth[] | undefined,
): ReadonlyMap<string, WebShellModelRouteHealth> {
  if (!routes || routes.length === 0) return EMPTY_HEALTH_MAP;
  const map = new Map<string, WebShellModelRouteHealth>();
  for (const route of routes) {
    const modelId = route.modelId?.trim();
    if (!modelId) continue;
    map.set(modelId, toWebShellRouteHealth(route));
  }
  return map.size === 0 ? EMPTY_HEALTH_MAP : map;
}

/**
 * On-demand cross-session model health hook for Managed mode.
 *
 * Strictly daemon-free so `dist-managed-host` stays isolated from local daemon
 * modules. Sends zero network requests while disabled (the default).
 */
export function useManagedModelHealth(
  provider: ManagedAgentProvider,
  options?: UseManagedModelHealthOptions,
): UseManagedModelHealthResult {
  const contextEnabled = useContext(ModelHealthEnabledContext);
  const enabled = options?.enabled ?? contextEnabled;
  const workspaceId = options?.workspaceId;
  const modelHealth = provider.modelHealth;

  const [healthByModelId, setHealthByModelId] =
    useState<ReadonlyMap<string, WebShellModelRouteHealth>>(EMPTY_HEALTH_MAP);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = null;
    setHealthByModelId(EMPTY_HEALTH_MAP);
    return () => {
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = null;
    };
  }, [enabled, provider, workspaceId]);

  const refreshModelHealth = useCallback((): Promise<void> => {
    if (!enabled || !modelHealth) return Promise.resolve();
    if (inFlightRef.current) return inFlightRef.current;

    const generation = generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;

    const task = (async () => {
      try {
        const snapshot = await modelHealth.query(
          workspaceId ? { workspaceId } : {},
          { signal: controller.signal },
        );
        if (generation !== generationRef.current || controller.signal.aborted) {
          return;
        }
        setHealthByModelId(buildManagedModelHealthMap(snapshot.routes));
      } catch {
        // Best-effort health indicator: never disrupt model selection.
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          inFlightRef.current = null;
        }
      }
    })();

    inFlightRef.current = task;
    return task;
  }, [enabled, modelHealth, workspaceId]);

  return {
    healthByModelId: enabled ? healthByModelId : EMPTY_HEALTH_MAP,
    refreshModelHealth,
  };
}
