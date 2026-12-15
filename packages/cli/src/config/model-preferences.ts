/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  applyReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  getPersistScopeForModelSelection,
  getWritableScopes,
} from './modelProvidersScope.js';
import type { LoadedSettings } from './settings.js';

export function saveModelPreference(
  config: Config,
  settings: LoadedSettings,
  modelKey: string,
  patch: { effort: ReasoningEffort } | { contextWindow: number | undefined },
): void {
  const isEffort = 'effort' in patch;
  const writableScopes = getWritableScopes(settings);
  const existingScope = writableScopes.find((scope) => {
    const preference =
      settings.forScope(scope).settings.model?.preferences?.[modelKey];
    const value = isEffort
      ? preference?.reasoning?.effort
      : preference?.contextWindow;
    return value !== undefined;
  });
  const targetScope =
    existingScope ?? getPersistScopeForModelSelection(settings);
  const value = isEffort ? patch.effort : patch.contextWindow;
  if (value !== undefined || existingScope !== undefined) {
    settings.setValue(
      targetScope,
      [
        'model',
        'preferences',
        modelKey,
        ...(isEffort ? ['reasoning', 'effort'] : ['contextWindow']),
      ],
      value,
      undefined,
      { throwOnWriteFailure: true },
    );
  }
  const systemEnabledLocked =
    settings.system?.settings?.model?.preferences?.[modelKey]?.reasoning
      ?.enabled === false;
  if (isEffort && !systemEnabledLocked) {
    const disabledScopes = writableScopes.filter(
      (scope) =>
        settings.forScope(scope).settings.model?.preferences?.[modelKey]
          ?.reasoning?.enabled === false,
    );
    if (
      settings.systemDefaults?.settings?.model?.preferences?.[modelKey]
        ?.reasoning?.enabled === false
    ) {
      const enabledScope =
        writableScopes.find(
          (scope) =>
            settings.forScope(scope).settings.model?.preferences?.[modelKey]
              ?.reasoning?.enabled !== undefined,
        ) ?? targetScope;
      settings.setValue(
        enabledScope,
        ['model', 'preferences', modelKey, 'reasoning', 'enabled'],
        true,
        undefined,
        { throwOnWriteFailure: true },
      );
    } else {
      for (const scope of disabledScopes) {
        settings.setValue(
          scope,
          ['model', 'preferences', modelKey, 'reasoning', 'enabled'],
          undefined,
          undefined,
          { throwOnWriteFailure: true },
        );
      }
    }
  }
  config.setModelPreferences(
    settings.merged.model?.preferences ?? {},
    isEffort ? 'reasoning' : 'contextWindow',
  );
  if (
    isEffort &&
    !systemEnabledLocked &&
    config.getContentGeneratorConfig?.()?.reasoning === false
  ) {
    const enabledScope =
      writableScopes.find(
        (scope) =>
          settings.forScope(scope).settings.model?.preferences?.[modelKey]
            ?.reasoning?.enabled !== undefined,
      ) ?? targetScope;
    settings.setValue(
      enabledScope,
      ['model', 'preferences', modelKey, 'reasoning', 'enabled'],
      true,
      undefined,
      { throwOnWriteFailure: true },
    );
    config.setModelPreferences(
      settings.merged.model?.preferences ?? {},
      'reasoning',
    );
  }
}

export function applyModelReasoningEffort(
  config: Config | undefined,
  settings: LoadedSettings,
  effort: ReasoningEffort,
  persist = true,
): void {
  if (config) {
    const modelKey = persist ? config.getModelPreferenceKey() : undefined;
    if (modelKey) {
      saveModelPreference(config, settings, modelKey, { effort });
      return;
    }
    applyReasoningEffort(config, effort);
  }
  if (persist) {
    settings.setValue(
      getPersistScopeForModelSelection(settings),
      'model.reasoningEffort',
      effort,
    );
  }
}
