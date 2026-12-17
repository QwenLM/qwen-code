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
} from '@qwen-code/settings/config/modelProvidersScope.js';
import {
  applyScopedWritesWithRollback,
  getDefaultReasoningConfig,
  isReasoningSelectionPolicyLocked,
  planModelReasoningPreferenceWrites,
} from '@qwen-code/settings/config/reasoning-preferences.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

export function saveModelPreference(
  config: Config,
  settings: LoadedSettings,
  modelKey: string,
  patch: { effort: ReasoningEffort } | { contextWindow: number | undefined },
): void {
  if ('effort' in patch) {
    if (isReasoningSelectionPolicyLocked(settings, modelKey, patch.effort)) {
      return;
    }
    const { writes } = planModelReasoningPreferenceWrites(
      settings,
      modelKey,
      patch.effort,
      getDefaultReasoningConfig(config, settings),
    );
    applyScopedWritesWithRollback(settings, writes);
    config.setModelPreferences(
      settings.merged.model?.preferences ?? {},
      'reasoning',
    );
    return;
  }

  const existingScope = getWritableScopes(settings).find((scope) => {
    const preference =
      settings.forScope(scope).settings.model?.preferences?.[modelKey];
    return preference?.contextWindow !== undefined;
  });
  if (patch.contextWindow !== undefined || existingScope !== undefined) {
    settings.setValue(
      existingScope ?? getPersistScopeForModelSelection(settings),
      ['model', 'preferences', modelKey, 'contextWindow'],
      patch.contextWindow,
      undefined,
      { throwOnWriteFailure: true },
    );
  }
  config.setModelPreferences(
    settings.merged.model?.preferences ?? {},
    'contextWindow',
  );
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
