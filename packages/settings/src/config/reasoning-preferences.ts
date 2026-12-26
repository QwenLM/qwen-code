/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ModelPreference } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  getPersistScopeForModelSelection,
  getWritableScopes,
} from './modelProvidersScope.js';
import { SettingScope, type LoadedSettings } from './settings.js';
import { settingExistsInScope } from './settingsUtils.js';

export const REASONING_EFFORT_DEFAULT = 'default';
export const REASONING_EFFORT_NONE = 'none';

export type ReasoningSelection =
  | ReasoningEffort
  | typeof REASONING_EFFORT_NONE
  | typeof REASONING_EFFORT_DEFAULT;

export type PersistedReasoningScope = 'user' | 'workspace';

export interface ScopedWrite {
  scope: SettingScope;
  key: string | readonly string[];
  value: unknown;
  previous: unknown;
}

export interface PlannedReasoningWrites {
  writes: ScopedWrite[];
  scope: PersistedReasoningScope;
}

const debugLogger = createDebugLogger('MODEL_PREFERENCES');
const LEGACY_REASONING_EFFORT_KEY = 'model.reasoningEffort';

export function getDefaultReasoningConfig(
  config: Config,
  settings: LoadedSettings,
): ContentGeneratorConfig['reasoning'] {
  // Runtime snapshots already include the persisted selection, not its defaults.
  const authType = config.getAuthType?.();
  const model =
    authType && !config.getActiveRuntimeModelSnapshot?.()
      ? config.getResolvedModelConfig?.(
          authType,
          config.getModel(),
          config.getCurrentModelRegistryBaseUrl?.() ?? undefined,
        )
      : undefined;
  if (model) return model.generationConfig.reasoning;
  return (
    settings.merged.model?.generationConfig as
      | Partial<ContentGeneratorConfig>
      | undefined
  )?.reasoning;
}

function toScopeName(scope: SettingScope): PersistedReasoningScope {
  return scope === SettingScope.Workspace ? 'workspace' : 'user';
}

function readScopeModelReasoning(
  settings: LoadedSettings,
  scope: SettingScope,
  modelKey: string,
): ModelPreference['reasoning'] {
  return settings.forScope(scope).settings.model?.preferences?.[modelKey]
    ?.reasoning;
}

function readOriginalScopeModelReasoning(
  settings: LoadedSettings,
  scope: SettingScope,
  modelKey: string,
): ModelPreference['reasoning'] {
  return settings.forScope(scope).originalSettings?.model?.preferences?.[
    modelKey
  ]?.reasoning;
}

function readOriginalLegacyReasoningEffort(
  settings: LoadedSettings,
  scope: SettingScope,
): unknown {
  return settings.forScope(scope).originalSettings?.model?.reasoningEffort;
}

function cloneReasoning(
  reasoning: ModelPreference['reasoning'],
): ModelPreference['reasoning'] {
  return reasoning ? { ...reasoning } : undefined;
}

export function writeScopedSetting(
  settings: LoadedSettings,
  scope: SettingScope,
  key: string | readonly string[],
  value: unknown,
): void {
  settings.setValue(scope, key, value, undefined, {
    throwOnWriteFailure: true,
  });
}

export function applyScopedWritesWithRollback(
  settings: LoadedSettings,
  writes: readonly ScopedWrite[],
): void {
  const committed: ScopedWrite[] = [];
  for (const write of writes) {
    try {
      writeScopedSetting(settings, write.scope, write.key, write.value);
    } catch (error) {
      settings.reloadScopeFromDisk?.(write.scope);
      for (const previousWrite of [...committed].reverse()) {
        try {
          writeScopedSetting(
            settings,
            previousWrite.scope,
            previousWrite.key,
            previousWrite.previous,
          );
          settings.reloadScopeFromDisk?.(previousWrite.scope);
        } catch (rollbackError) {
          settings.reloadScopeFromDisk?.(previousWrite.scope);
          debugLogger.warn(
            `Failed to roll back reasoning preference: ${
              rollbackError instanceof Error
                ? rollbackError.message
                : String(rollbackError)
            }`,
          );
        }
      }
      throw error;
    }
    committed.push(write);
  }
}

export function persistLegacyGlobalReasoningSelection(
  settings: LoadedSettings,
  selection: ReasoningSelection,
): PersistedReasoningScope {
  const persistScope = getPersistScopeForModelSelection(settings);
  const clears = getWritableScopes(settings)
    .filter(
      (scope) =>
        (selection === REASONING_EFFORT_DEFAULT || scope !== persistScope) &&
        settingExistsInScope(
          LEGACY_REASONING_EFFORT_KEY,
          settings.forScope(scope).settings,
        ),
    )
    .map((scope) => ({
      scope,
      key: LEGACY_REASONING_EFFORT_KEY,
      value: undefined as unknown,
      previous: readOriginalLegacyReasoningEffort(settings, scope),
    }));
  const writes: ScopedWrite[] =
    selection === REASONING_EFFORT_DEFAULT
      ? clears
      : [
          {
            scope: persistScope,
            key: LEGACY_REASONING_EFFORT_KEY,
            value: selection,
            previous: readOriginalLegacyReasoningEffort(settings, persistScope),
          },
          ...clears,
        ];
  applyScopedWritesWithRollback(settings, writes);
  if (
    selection === REASONING_EFFORT_DEFAULT &&
    clears.some((write) => write.scope === SettingScope.Workspace)
  ) {
    return 'workspace';
  }
  return toScopeName(persistScope);
}

export function isReasoningSelectionPolicyLocked(
  settings: LoadedSettings,
  modelKey: string,
  selection: ReasoningSelection,
  toggleOnly = false,
): boolean {
  const systemReasoning =
    settings.system?.settings?.model?.preferences?.[modelKey]?.reasoning;
  if (!systemReasoning) return false;
  if (selection === REASONING_EFFORT_NONE) {
    return systemReasoning.enabled !== undefined;
  }
  if (selection === REASONING_EFFORT_DEFAULT) {
    return toggleOnly && systemReasoning.enabled === false;
  }
  return (
    systemReasoning.effort !== undefined || systemReasoning.enabled === false
  );
}

export function planModelReasoningPreferenceWrites(
  settings: LoadedSettings,
  modelKey: string,
  selection: ReasoningSelection,
  defaultReasoning: ContentGeneratorConfig['reasoning'],
  toggleOnly = false,
): PlannedReasoningWrites {
  const writableScopes = getWritableScopes(settings);
  const persistScope = getPersistScopeForModelSelection(settings);
  const systemDefaultsReasoning =
    settings.systemDefaults?.settings?.model?.preferences?.[modelKey]
      ?.reasoning;
  const writes: ScopedWrite[] = [];
  const effortPath = [
    'model',
    'preferences',
    modelKey,
    'reasoning',
    'effort',
  ] as const;
  const enabledPath = [
    'model',
    'preferences',
    modelKey,
    'reasoning',
    'enabled',
  ] as const;
  const reasoningPath = [
    'model',
    'preferences',
    modelKey,
    'reasoning',
  ] as const;

  if (selection === REASONING_EFFORT_NONE) {
    const targetScope =
      writableScopes.find(
        (scope) =>
          readScopeModelReasoning(settings, scope, modelKey)?.enabled !==
          undefined,
      ) ?? persistScope;
    writes.push({
      scope: targetScope,
      key: enabledPath,
      value: false,
      previous: readOriginalScopeModelReasoning(settings, targetScope, modelKey)
        ?.enabled,
    });
    return { writes, scope: toScopeName(targetScope) };
  }

  if (selection === REASONING_EFFORT_DEFAULT) {
    if (toggleOnly) {
      const clearingLeavesEnabled =
        defaultReasoning !== false &&
        settings.merged.model?.reasoningEffort !== REASONING_EFFORT_NONE &&
        systemDefaultsReasoning?.enabled !== false;
      if (clearingLeavesEnabled) {
        for (const scope of writableScopes) {
          const current = readScopeModelReasoning(
            settings,
            scope,
            modelKey,
          )?.enabled;
          if (current !== undefined) {
            writes.push({
              scope,
              key: enabledPath,
              value: undefined,
              previous: readOriginalScopeModelReasoning(
                settings,
                scope,
                modelKey,
              )?.enabled,
            });
          }
        }
        const effectiveScope = writes.some(
          (w) => w.scope === SettingScope.Workspace,
        )
          ? SettingScope.Workspace
          : (writes[0]?.scope ?? persistScope);
        return { writes, scope: toScopeName(effectiveScope) };
      }
      const targetScope =
        writableScopes.find(
          (scope) =>
            readScopeModelReasoning(settings, scope, modelKey)?.enabled !==
            undefined,
        ) ?? persistScope;
      writes.push({
        scope: targetScope,
        key: enabledPath,
        value: true,
        previous: readOriginalScopeModelReasoning(
          settings,
          targetScope,
          modelKey,
        )?.enabled,
      });
      return { writes, scope: toScopeName(targetScope) };
    }

    for (const scope of writableScopes) {
      const current = readScopeModelReasoning(settings, scope, modelKey);
      if (current !== undefined) {
        writes.push({
          scope,
          key: reasoningPath,
          value: undefined,
          previous: cloneReasoning(
            readOriginalScopeModelReasoning(settings, scope, modelKey),
          ),
        });
      }
    }
    const effectiveScope = writes.some(
      (w) => w.scope === SettingScope.Workspace,
    )
      ? SettingScope.Workspace
      : (writes[0]?.scope ?? persistScope);
    return { writes, scope: toScopeName(effectiveScope) };
  }

  const effortScope =
    writableScopes.find(
      (scope) =>
        readScopeModelReasoning(settings, scope, modelKey)?.effort !==
        undefined,
    ) ?? persistScope;
  writes.push({
    scope: effortScope,
    key: effortPath,
    value: selection,
    previous: readOriginalScopeModelReasoning(settings, effortScope, modelKey)
      ?.effort,
  });

  const needsExplicitEnable =
    defaultReasoning === false || systemDefaultsReasoning?.enabled === false;
  if (needsExplicitEnable) {
    const enabledScope =
      writableScopes.find(
        (scope) =>
          readScopeModelReasoning(settings, scope, modelKey)?.enabled !==
          undefined,
      ) ?? effortScope;
    const current = readScopeModelReasoning(
      settings,
      enabledScope,
      modelKey,
    )?.enabled;
    if (current !== true) {
      writes.push({
        scope: enabledScope,
        key: enabledPath,
        value: true,
        previous: readOriginalScopeModelReasoning(
          settings,
          enabledScope,
          modelKey,
        )?.enabled,
      });
    }
  } else {
    for (const scope of writableScopes) {
      const current = readScopeModelReasoning(
        settings,
        scope,
        modelKey,
      )?.enabled;
      if (current === false) {
        writes.push({
          scope,
          key: enabledPath,
          value: undefined,
          previous: readOriginalScopeModelReasoning(settings, scope, modelKey)
            ?.enabled,
        });
      }
    }
  }

  const effectiveScope = writes.some((w) => w.scope === SettingScope.Workspace)
    ? SettingScope.Workspace
    : effortScope;
  return { writes, scope: toScopeName(effectiveScope) };
}
