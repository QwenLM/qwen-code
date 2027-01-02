/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelProvidersReloadParams,
  ModelProvidersReloadResult,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
import {
  buildQwenSubscriptionProviderEntry,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QwenSubscriptionOAuthError,
  QwenSubscriptionSession,
  type Config,
} from '@qwen-code/core';
import { applyAuxModelRouting } from '../../legacy-providers.js';
import { asWireRecord } from '../child-protocol.js';

export { QWEN_SUBSCRIPTION_PROVIDER_ID };

// Kept local because `packages/qwen/src/acp` intentionally avoids importing
// legacy `@qwen-code/qwen-code-core` (enforced by serve.e2e.test.ts).
export const SUBSCRIPTION_MODELS_UNAVAILABLE =
  'Could not load Qwen Subscription models. Your account is still signed in. Please try again.';
export const SUBSCRIPTION_MODELS_CACHED =
  'Provider model list unavailable; using the last successfully loaded models.';

export type WorkspaceModelProvidersReloadResult = ModelProvidersReloadResult;

export interface WorkspaceModelProvidersReloadHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  cancelActiveTurn?: (sessionId: string) => Promise<void>;
  stopBackgroundTasks?: (sessionId: string) => Promise<void>;
  resetModelRouting?: (sessionId: string) => void | Promise<void>;
  emitModelUpdate?: (
    sessionId: string,
    payload: { currentModelId: string; subscriptionSignedOut?: boolean },
  ) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSubscriptionSession(config: Config): boolean {
  const model = config.getModel?.();
  if (
    typeof model === 'string' &&
    model.startsWith(`${QWEN_SUBSCRIPTION_PROVIDER_ID}/`)
  ) {
    return true;
  }
  const settings = (config.getLoadedSettings?.()?.merged ??
    config.getSettings?.()) as
    | { security?: { auth?: { selectedType?: unknown } } }
    | undefined;
  return (
    settings?.security?.auth?.selectedType === QWEN_SUBSCRIPTION_PROVIDER_ID
  );
}

async function applyRefreshedSubscriptionModels(
  config: Config,
  models: readonly string[],
): Promise<void> {
  if (
    models.length === 0 ||
    typeof config.replaceCustomProviderSettings !== 'function'
  ) {
    return;
  }
  const merged = (config.getLoadedSettings?.()?.merged ??
    config.getSettings?.()) as
    | ({
        providers?: unknown;
        model?: { name?: unknown };
      } & Record<string, unknown>)
    | undefined;
  const existingProviders = isRecord(merged?.providers) ? merged.providers : {};
  const entry = buildQwenSubscriptionProviderEntry(models);
  const existingSub = existingProviders[entry.providerId];
  const existingRouting =
    isRecord(existingSub) && isRecord(existingSub['routing'])
      ? existingSub['routing']
      : undefined;
  const modelSet = new Set(models);
  const providerPrefix = `${entry.providerId}/`;
  const preservedRouting = existingRouting
    ? Object.fromEntries(
        Object.entries(existingRouting).filter(([, target]) => {
          if (typeof target !== 'string') return false;
          if (modelSet.has(target)) return true;
          return (
            target.startsWith(providerPrefix) &&
            modelSet.has(target.slice(providerPrefix.length))
          );
        }),
      )
    : undefined;
  const nextProviders: Record<string, unknown> = {
    ...existingProviders,
    [entry.providerId]: {
      ...entry.value,
      ...(preservedRouting && Object.keys(preservedRouting).length > 0
        ? { routing: preservedRouting }
        : {}),
    },
  };
  if (merged) {
    applyAuxModelRouting(nextProviders, merged);
  }
  await config.replaceCustomProviderSettings(nextProviders);

  // If settings.model.name points to a model only present in the refreshed
  // subscription catalog, adopt it now that the provider entry is live.
  const savedModel = merged?.model?.name;
  if (
    typeof savedModel === 'string' &&
    savedModel.startsWith(`${QWEN_SUBSCRIPTION_PROVIDER_ID}/`) &&
    savedModel !== config.getModel?.() &&
    typeof config.setModel === 'function'
  ) {
    const resolved = await config
      .getModelProviderManager?.()
      ?.getModel?.(savedModel)
      .catch(() => undefined);
    if (resolved?.key) {
      await config.setModel(resolved.key, true);
    }
  }
}

export async function handleWorkspaceModelProvidersReload(
  rawParams: Omit<ModelProvidersReloadParams, 'cwd'> & { cwd?: string },
  host: WorkspaceModelProvidersReloadHost,
): Promise<WorkspaceModelProvidersReloadResult> {
  const params = asWireRecord(rawParams);
  let subscriptionSignedOut = params['subscriptionSignedOut'] === true;
  const refreshModels = params['refreshModels'] === true;
  let configsRefreshed = 0;
  let configsFailed = 0;
  let modelCatalogWarning: string | undefined;
  let effectiveSubscriptionModels: readonly string[] | undefined;

  if (!subscriptionSignedOut) {
    const subscriptionSession = new QwenSubscriptionSession();
    if (subscriptionSession.isSignedIn()) {
      if (refreshModels) {
        try {
          const catalog = await subscriptionSession.getModels();
          if (Array.isArray(catalog.models) && catalog.models.length > 0) {
            effectiveSubscriptionModels = catalog.models;
          }
          if (catalog.cached) {
            modelCatalogWarning = SUBSCRIPTION_MODELS_CACHED;
          }
        } catch (error) {
          if (
            error instanceof QwenSubscriptionOAuthError &&
            (error.status === undefined || error.status < 500)
          ) {
            modelCatalogWarning = error.description || error.message;
            if (!subscriptionSession.isSignedIn()) {
              subscriptionSignedOut = true;
            }
          } else {
            modelCatalogWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
          }
        }
      } else {
        // Re-apply the last fetched account catalog stored in credentials so
        // subsequent non-refresh reloads do not revert to stale settings.json.
        const cached = subscriptionSession.getCachedModels();
        if (cached.length > 0) {
          effectiveSubscriptionModels = cached;
        }
      }
    }
  }

  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (!config) continue;

    if (subscriptionSignedOut) {
      const isSub = isSubscriptionSession(config);
      try {
        if (isSub) {
          await host.cancelActiveTurn?.(sessionId);
          await host.stopBackgroundTasks?.(sessionId);
        }
        await config.reloadModelConfigFromDisk();
        await host.resetModelRouting?.(sessionId);
        await config
          .getModelProviderManager?.()
          ?.listModels({ skipCache: true })
          .catch(() => undefined);
        if (isSub) {
          host.emitModelUpdate?.(sessionId, {
            currentModelId: config.getModel?.() ?? '',
            subscriptionSignedOut: true,
          });
        }
        configsRefreshed += 1;
      } catch {
        configsFailed += 1;
      }
      continue;
    }

    const previousModel = config.getModel?.();
    try {
      await config.reloadModelConfigFromDisk();
      if (effectiveSubscriptionModels) {
        await applyRefreshedSubscriptionModels(
          config,
          effectiveSubscriptionModels,
        );
      }
      await host.resetModelRouting?.(sessionId);
      if (refreshModels) {
        await config
          .getModelProviderManager?.()
          ?.listModels({ skipCache: true })
          .catch(() => undefined);
      }
      const nextModel = config.getModel?.();
      if (
        typeof nextModel === 'string' &&
        nextModel.length > 0 &&
        nextModel !== previousModel
      ) {
        host.emitModelUpdate?.(sessionId, { currentModelId: nextModel });
      }
      configsRefreshed += 1;
    } catch {
      configsFailed += 1;
    }
  }

  return {
    configsRefreshed,
    configsFailed,
    ...(modelCatalogWarning ? { modelCatalogWarning } : {}),
  };
}
