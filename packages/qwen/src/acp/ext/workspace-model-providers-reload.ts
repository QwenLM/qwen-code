/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildQwenSubscriptionProviderEntry,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QwenSubscriptionSession,
  type Config,
} from '@qwen-code/core';

export { QWEN_SUBSCRIPTION_PROVIDER_ID };

// Kept local because `packages/qwen/src/acp` intentionally avoids importing
// legacy `@qwen-code/qwen-code-core` (enforced by serve.e2e.test.ts).
export const SUBSCRIPTION_MODELS_UNAVAILABLE =
  'Could not load Qwen Subscription models. Your account is still signed in. Please try again.';
export const SUBSCRIPTION_MODELS_CACHED =
  'Provider model list unavailable; using the last successfully loaded models.';

export interface WorkspaceModelProvidersReloadResult {
  configsRefreshed: number;
  configsFailed: number;
  modelCatalogWarning?: string;
}

export interface WorkspaceModelProvidersReloadHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  cancelActiveTurn?: (sessionId: string) => Promise<void>;
  stopBackgroundTasks?: (sessionId: string) => Promise<void>;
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
    config.getSettings?.()) as { providers?: unknown } | undefined;
  const existingProviders = isRecord(merged?.providers) ? merged.providers : {};
  const entry = buildQwenSubscriptionProviderEntry(models);
  await config.replaceCustomProviderSettings({
    ...existingProviders,
    [entry.providerId]: entry.value,
  });
}

export async function handleWorkspaceModelProvidersReload(
  params: Record<string, unknown>,
  host: WorkspaceModelProvidersReloadHost,
): Promise<WorkspaceModelProvidersReloadResult> {
  const subscriptionSignedOut = params['subscriptionSignedOut'] === true;
  const refreshModels = params['refreshModels'] === true;
  let configsRefreshed = 0;
  let configsFailed = 0;
  let modelCatalogWarning: string | undefined;
  let refreshedSubscriptionModels: readonly string[] | undefined;

  if (!subscriptionSignedOut && refreshModels) {
    const subscriptionSession = new QwenSubscriptionSession();
    if (subscriptionSession.isSignedIn()) {
      try {
        const catalog = await subscriptionSession.getModels();
        if (Array.isArray(catalog.models) && catalog.models.length > 0) {
          refreshedSubscriptionModels = catalog.models;
        }
        if (catalog.cached) {
          modelCatalogWarning = SUBSCRIPTION_MODELS_CACHED;
        }
      } catch {
        modelCatalogWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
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
      if (refreshedSubscriptionModels) {
        await applyRefreshedSubscriptionModels(
          config,
          refreshedSubscriptionModels,
        );
      }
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
