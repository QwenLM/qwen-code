/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { readOwnEnvironmentEntry } from '@qwen-code/qwen-code-core/utils/process-environment.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { persistSubscriptionModel } from '../../config/subscription-model-persistence.js';

export function hydrateApiKeyEnvFromSettings(
  settings: Pick<LoadedSettings, 'merged'>,
  envKey: string | undefined,
): void {
  if (!envKey || process.env[envKey]) return;
  const value = readOwnEnvironmentEntry(settings.merged?.env, envKey);
  if (typeof value === 'string' && value.trim()) process.env[envKey] = value;
}

/**
 * Build a unique selection key for a model entry in the model dialog.
 * When baseUrl is present, it's appended after a \0 separator to ensure
 * entries with the same model id but different baseUrls get distinct keys.
 */
export function buildModelSelectionKey(
  authType: string,
  modelId: string,
  baseUrl?: string,
): string {
  const base = `${authType}::${modelId}`;
  return baseUrl ? `${base}\0${baseUrl}` : base;
}

/**
 * Parse a model selection key back into its components.
 */
export function parseModelSelectionKey(key: string): {
  authType: string;
  modelId: string;
  baseUrl?: string;
} {
  const sep = '::';
  const idx = key.indexOf(sep);
  if (idx < 0) return { authType: '', modelId: key };

  const authType = key.slice(0, idx);
  const rest = key.slice(idx + sep.length);
  const nullIdx = rest.indexOf('\0');
  if (nullIdx >= 0) {
    return {
      authType,
      modelId: rest.slice(0, nullIdx),
      baseUrl: rest.slice(nullIdx + 1),
    };
  }
  return { authType, modelId: rest };
}

/**
 * Encode a dialog selection key into the `authType:modelId[\0baseUrl]` form
 * persisted for the fast/vision auxiliary models. The baseUrl is kept when
 * the row carries one so same-id endpoints under a single authType stay
 * unambiguous — the registry keys entries by id+baseUrl and otherwise falls
 * back to a first-match scan that can bind another provider's key (#12760).
 * Handles the three selection-key shapes:
 * `authType::modelId[\0baseUrl]`, `$runtime|authType|modelId`, and a bare id.
 */
export function encodeAuxModelSelector(selected: string): string {
  if (selected.includes('::')) {
    const parsed = parseModelSelectionKey(selected);
    const selector = `${parsed.authType}:${parsed.modelId}`;
    // The suffix is persisted registry-exact: it is the routing key every
    // consumer compares with `===`. Egress surfaces scrub it on the way out
    // through `aux-model-selector.ts`.
    return parsed.baseUrl ? `${selector}\0${parsed.baseUrl}` : selector;
  }
  if (selected.startsWith('$runtime|')) {
    const parts = selected.split('|');
    return parts[1] && parts[2] ? `${parts[1]}:${parts[2]}` : selected;
  }
  return selected;
}

export function resolveModelPersistScope(
  settings: LoadedSettings,
  persistScope?: 'workspace' | 'user',
): SettingScope {
  // Workspace settings are ignored when untrusted, so fall back to user scope.
  if (persistScope === 'workspace' && !settings.isTrusted) {
    return SettingScope.User;
  }
  if (persistScope === 'workspace') return SettingScope.Workspace;
  if (persistScope === 'user') return SettingScope.User;
  return getPersistScopeForModelSelection(settings);
}

export function encodeGenerationModelSelector(selected: string): string {
  const value = encodeAuxModelSelector(selected);
  return value.startsWith(AuthType.QWEN_SUBSCRIPTION + ':')
    ? value.split('\0')[0]
    : value;
}

export function applyGenerationModel(
  settings: LoadedSettings,
  config: Config,
  scope: SettingScope,
  key: 'videoModel' | 'imageModel',
  value: string,
) {
  persistSubscriptionModel(settings, config, value, scope);
  settings.setValue(scope, key, value);
  return key === 'videoModel'
    ? config.setVideoModel(value)
    : config.setImageModel(value);
}
