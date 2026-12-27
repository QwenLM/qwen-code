/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonModelHealthResponse,
  DaemonModelRouteHealth,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import type { DaemonModelInfo } from '../../session/types.js';
import type { WebShellModelRouteHealth } from '../../../components/model-health.js';

const MIN_REFRESH_INTERVAL_MS = 3_000;

interface ModelIdentityMetadata {
  preferenceKey?: string;
  registryRouteKey?: string;
  authType?: string;
  baseModelId?: string;
  endpointHost?: string;
}

/**
 * Maps daemon model-route-health entries onto selectable model IDs without
 * cross-talk across same-ID providers:
 * 1. Exact canonical key match (`preferenceKey` / `registryRouteKey`).
 * 2. Unambiguous `(authType, baseModelId)` match only when that pair appears
 *    exactly once across configured models AND exactly once in the health feed.
 */
export function mapDaemonModelHealthById(
  models: readonly DaemonModelInfo[] | undefined,
  providers: DaemonWorkspaceProvidersStatus | undefined,
  snapshot: DaemonModelHealthResponse | undefined,
): ReadonlyMap<string, WebShellModelRouteHealth> {
  const result = new Map<string, WebShellModelRouteHealth>();
  if (
    !snapshot ||
    snapshot.routes.length === 0 ||
    !models ||
    models.length === 0
  ) {
    return result;
  }

  const routeByKey = new Map<string, DaemonModelRouteHealth>();
  const routesByAuthModel = new Map<string, DaemonModelRouteHealth[]>();
  for (const route of snapshot.routes) {
    routeByKey.set(route.routeKey, route);
    const pairKey = `${route.authType}\0${route.modelId}`;
    const list = routesByAuthModel.get(pairKey);
    if (list) list.push(route);
    else routesByAuthModel.set(pairKey, [route]);
  }

  const providerMetaByModelId = new Map<string, ModelIdentityMetadata>();
  if (providers?.providers) {
    for (const provider of providers.providers) {
      for (const pm of provider.models) {
        if (!providerMetaByModelId.has(pm.modelId)) {
          providerMetaByModelId.set(pm.modelId, {
            preferenceKey: pm.preferenceKey,
            registryRouteKey: pm.registryRouteKey,
            authType: provider.authType,
            baseModelId: pm.baseModelId,
            endpointHost: pm.endpointHost,
          });
        }
      }
    }
  }

  const pairCounts = new Map<string, number>();
  const resolvedMeta: Array<{
    model: DaemonModelInfo;
    meta: ModelIdentityMetadata;
  }> = models.map((model) => {
    const providerMeta = providerMetaByModelId.get(model.id);
    const meta: ModelIdentityMetadata = {
      preferenceKey: model.preferenceKey ?? providerMeta?.preferenceKey,
      registryRouteKey:
        model.registryRouteKey ?? providerMeta?.registryRouteKey,
      authType: model.authType ?? providerMeta?.authType,
      baseModelId: model.baseModelId ?? providerMeta?.baseModelId,
      endpointHost: model.endpointHost ?? providerMeta?.endpointHost,
    };
    if (meta.authType && meta.baseModelId) {
      const pairKey = `${meta.authType}\0${meta.baseModelId}`;
      pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
    }
    return { model, meta };
  });

  for (const { model, meta } of resolvedMeta) {
    let matched: DaemonModelRouteHealth | undefined;
    if (meta.preferenceKey) {
      matched = routeByKey.get(meta.preferenceKey);
    }
    if (!matched && meta.registryRouteKey) {
      matched = routeByKey.get(meta.registryRouteKey);
    }
    if (
      !matched &&
      !meta.preferenceKey &&
      !meta.registryRouteKey &&
      meta.authType &&
      meta.baseModelId
    ) {
      const pairKey = `${meta.authType}\0${meta.baseModelId}`;
      const configuredCount = pairCounts.get(pairKey) ?? 0;
      const candidates = routesByAuthModel.get(pairKey);
      if (configuredCount === 1 && candidates && candidates.length === 1) {
        const candidate = candidates[0]!;
        const endpointCompatible = candidate.routeKey.includes('#')
          ? meta.endpointHost !== undefined &&
            candidate.endpointHost === meta.endpointHost
          : !meta.endpointHost ||
            !candidate.endpointHost ||
            meta.endpointHost === candidate.endpointHost;
        if (endpointCompatible) {
          matched = candidate;
        }
      }
    }
    if (matched) {
      result.set(model.id, matched);
    }
  }

  return result;
}

export interface UseDaemonModelHealthOptions {
  enabled: boolean;
  models: readonly DaemonModelInfo[] | undefined;
  providers: DaemonWorkspaceProvidersStatus | undefined;
  loadDaemonModelHealth?: (options?: {
    refresh?: boolean;
  }) => Promise<DaemonModelHealthResponse>;
}

export function useDaemonModelHealth({
  enabled,
  models,
  providers,
  loadDaemonModelHealth,
}: UseDaemonModelHealthOptions): {
  modelHealthById: ReadonlyMap<string, WebShellModelRouteHealth>;
  refreshModelHealth: (force?: boolean) => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<
    DaemonModelHealthResponse | undefined
  >(undefined);
  const inFlightRef = useRef<Promise<void> | undefined>(undefined);
  const lastFetchedAtRef = useRef(0);
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const requestEpochRef = useRef(0);
  const loadRef = useRef(loadDaemonModelHealth);
  loadRef.current = loadDaemonModelHealth;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshModelHealth = useCallback(
    async (force = false) => {
      if (!enabled || !loadRef.current) return;
      if (inFlightRef.current) return inFlightRef.current;
      const now = Date.now();
      if (!force && now - lastFetchedAtRef.current < MIN_REFRESH_INTERVAL_MS) {
        return;
      }
      const epoch = requestEpochRef.current;
      const run = (async () => {
        try {
          const next = await loadRef.current?.(
            force ? { refresh: true } : undefined,
          );
          if (
            mountedRef.current &&
            enabledRef.current &&
            epoch === requestEpochRef.current &&
            next &&
            Array.isArray(next.routes)
          ) {
            setSnapshot(next);
            lastFetchedAtRef.current = Date.now();
          }
        } catch {
          // Graceful degradation when connected to an older daemon without
          // /daemon/model-health or during transient network blips.
        } finally {
          if (epoch === requestEpochRef.current) {
            inFlightRef.current = undefined;
          }
        }
      })();
      inFlightRef.current = run;
      return run;
    },
    [enabled],
  );

  // One lightweight initial fetch so the composer trigger button can show a
  // subtle warning dot if the currently selected model is already unhealthy.
  useEffect(() => {
    if (!enabled) {
      requestEpochRef.current += 1;
      inFlightRef.current = undefined;
      lastFetchedAtRef.current = 0;
      setSnapshot(undefined);
      return;
    }
    void refreshModelHealth(false);
  }, [enabled, refreshModelHealth]);

  const mappedModelHealthById = useMemo(
    () => mapDaemonModelHealthById(models, providers, snapshot),
    [models, providers, snapshot],
  );
  const stableHealthByIdRef = useRef(mappedModelHealthById);
  if (
    !areModelHealthMapsEqual(stableHealthByIdRef.current, mappedModelHealthById)
  ) {
    stableHealthByIdRef.current = mappedModelHealthById;
  }
  const modelHealthById = stableHealthByIdRef.current;

  return { modelHealthById, refreshModelHealth };
}

function areModelHealthMapsEqual(
  a: ReadonlyMap<string, WebShellModelRouteHealth>,
  b: ReadonlyMap<string, WebShellModelRouteHealth>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, health] of a) {
    if (b.get(id) !== health) return false;
  }
  return true;
}
