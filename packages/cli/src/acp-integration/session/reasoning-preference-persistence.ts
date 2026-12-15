/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { RequestError } from '@agentclientprotocol/sdk';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  copyModelPreferences,
  type ModelPreference,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  getPersistScopeForModelSelection,
  getWritableScopes,
} from '../../config/modelProvidersScope.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  deleteNestedPropertySafe,
  settingExistsInScope,
} from '../../config/settingsUtils.js';
import {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NONE,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
  type ReasoningSelection,
} from '../model-configuration.js';

const debugLogger = createDebugLogger('SESSION');

const LEGACY_REASONING_EFFORT_KEY = 'model.reasoningEffort';

export type PersistedReasoningScope = 'user' | 'workspace';

export interface PersistReasoningPreferenceResult {
  persisted: boolean;
  scope?: PersistedReasoningScope;
}

interface ScopedWrite {
  scope: SettingScope;
  key: string | readonly string[];
  value: unknown;
  previous: unknown;
}

function toScopeName(scope: SettingScope): PersistedReasoningScope {
  return scope === SettingScope.Workspace ? 'workspace' : 'user';
}

function writeSettingValue(
  settings: LoadedSettings,
  scope: SettingScope,
  key: string | readonly string[],
  value: unknown,
): void {
  settings.setValue(scope, key, value, undefined, {
    throwOnWriteFailure: true,
  });
  if (value !== undefined) return;
  const file = settings.forScope(scope);
  const pruneEmptyParents = Array.isArray(key);
  for (const target of [file.settings, file.originalSettings]) {
    if (target) {
      deleteNestedPropertySafe(
        target as Record<string, unknown>,
        key,
        pruneEmptyParents ? { pruneEmptyParents: true } : undefined,
      );
    }
  }
  settings.recomputeMerged();
}

function applyScopedWritesWithRollback(
  settings: LoadedSettings,
  writes: readonly ScopedWrite[],
): void {
  const committed: ScopedWrite[] = [];
  for (const write of writes) {
    try {
      writeSettingValue(settings, write.scope, write.key, write.value);
    } catch (error) {
      settings.reloadScopeFromDisk(write.scope);
      for (const previousWrite of [...committed].reverse()) {
        try {
          writeSettingValue(
            settings,
            previousWrite.scope,
            previousWrite.key,
            previousWrite.previous,
          );
        } catch (rollbackError) {
          settings.reloadScopeFromDisk(previousWrite.scope);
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
      previous: settings.forScope(scope).settings.model?.reasoningEffort,
    }));
  const writes: ScopedWrite[] =
    selection === REASONING_EFFORT_DEFAULT
      ? clears
      : [
          {
            scope: persistScope,
            key: LEGACY_REASONING_EFFORT_KEY,
            value: selection,
            previous:
              settings.forScope(persistScope).settings.model?.reasoningEffort,
          },
          ...clears,
        ];
  applyScopedWritesWithRollback(settings, writes);
  return toScopeName(persistScope);
}

function readScopeModelReasoning(
  settings: LoadedSettings,
  scope: SettingScope,
  modelKey: string,
): ModelPreference['reasoning'] {
  return settings.forScope(scope).settings.model?.preferences?.[modelKey]
    ?.reasoning;
}

function cloneReasoning(
  reasoning: ModelPreference['reasoning'],
): ModelPreference['reasoning'] {
  return reasoning ? { ...reasoning } : undefined;
}

function syncConfigPreferences(config: Config, settings: LoadedSettings): void {
  const nextPrefs = copyModelPreferences(settings.merged.model?.preferences);
  if (config.usesWorkspaceModelPreferences?.()) {
    config.setWorkspaceModelPreferences?.(
      nextPrefs,
      settings.merged.model?.reasoningEffort,
      true,
    );
  } else {
    config.setModelPreferences?.(nextPrefs);
  }
}

function isSelectionPolicyLocked(
  settings: LoadedSettings,
  modelKey: string,
  selection: ReasoningSelection,
  toggleOnly: boolean,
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

function planModelPreferenceWrites(
  settings: LoadedSettings,
  modelKey: string,
  selection: ReasoningSelection,
  defaultReasoning: ContentGeneratorConfig['reasoning'],
  toggleOnly: boolean,
): { writes: ScopedWrite[]; scope: PersistedReasoningScope } {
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
      previous: readScopeModelReasoning(settings, targetScope, modelKey)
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
          const previous = readScopeModelReasoning(
            settings,
            scope,
            modelKey,
          )?.enabled;
          if (previous !== undefined) {
            writes.push({
              scope,
              key: enabledPath,
              value: undefined,
              previous,
            });
          }
        }
        const effectiveScope = writes.some(
          (w) => w.scope === SettingScope.Workspace,
        )
          ? SettingScope.Workspace
          : persistScope;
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
        previous: readScopeModelReasoning(settings, targetScope, modelKey)
          ?.enabled,
      });
      return { writes, scope: toScopeName(targetScope) };
    }

    for (const scope of writableScopes) {
      const previous = cloneReasoning(
        readScopeModelReasoning(settings, scope, modelKey),
      );
      if (previous !== undefined) {
        writes.push({
          scope,
          key: reasoningPath,
          value: undefined,
          previous,
        });
      }
    }
    const effectiveScope = writes.some(
      (w) => w.scope === SettingScope.Workspace,
    )
      ? SettingScope.Workspace
      : persistScope;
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
    previous: readScopeModelReasoning(settings, effortScope, modelKey)?.effort,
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
    writes.push({
      scope: enabledScope,
      key: enabledPath,
      value: true,
      previous: readScopeModelReasoning(settings, enabledScope, modelKey)
        ?.enabled,
    });
  } else {
    for (const scope of writableScopes) {
      const previous = readScopeModelReasoning(
        settings,
        scope,
        modelKey,
      )?.enabled;
      if (previous === false) {
        writes.push({
          scope,
          key: enabledPath,
          value: undefined,
          previous,
        });
      }
    }
  }

  const effectiveScope = writes.some((w) => w.scope === SettingScope.Workspace)
    ? SettingScope.Workspace
    : effortScope;
  return { writes, scope: toScopeName(effectiveScope) };
}

export function persistModelReasoningPreference(options: {
  config: Config;
  settings: LoadedSettings;
  selection: ReasoningSelection;
  bestEffort: boolean;
  defaultReasoning?: ContentGeneratorConfig['reasoning'];
  toggleOnly?: boolean;
}): PersistReasoningPreferenceResult {
  const {
    config,
    settings,
    selection,
    bestEffort,
    defaultReasoning,
    toggleOnly = false,
  } = options;

  const commit = (): PersistReasoningPreferenceResult => {
    const modelKey = config.getModelPreferenceKey?.({ includeInactive: true });
    if (!modelKey) {
      const scope = persistLegacyGlobalReasoningSelection(settings, selection);
      return { persisted: true, scope };
    }
    if (isSelectionPolicyLocked(settings, modelKey, selection, toggleOnly)) {
      if (bestEffort) return { persisted: false };
      throw RequestError.invalidParams(
        undefined,
        'This model reasoning preference is managed by policy',
      );
    }
    const { writes, scope } = planModelPreferenceWrites(
      settings,
      modelKey,
      selection,
      defaultReasoning,
      toggleOnly,
    );
    applyScopedWritesWithRollback(settings, writes);
    syncConfigPreferences(config, settings);
    return { persisted: true, scope };
  };

  if (!bestEffort) {
    return commit();
  }

  try {
    const userSettingsPath = settings.user.path;
    mkdirSync(path.dirname(userSettingsPath), { recursive: true });
    // Workspace daemons may share user settings across processes.
    const unlock = lockfile.lockSync(userSettingsPath, { realpath: false });
    try {
      if (
        !settings.reloadScopesFromDiskAtomically([
          SettingScope.User,
          SettingScope.Workspace,
        ])
      ) {
        return { persisted: false };
      }
      return commit();
    } finally {
      unlock();
    }
  } catch (error) {
    debugLogger.debug('Could not persist model reasoning preference:', error);
    return { persisted: false };
  }
}

export function seedLegacyReasoningDefault(
  config: Config,
  settings: LoadedSettings,
  effort: ReasoningEffort,
): boolean {
  try {
    const userSettingsPath = settings.user.path;
    mkdirSync(path.dirname(userSettingsPath), { recursive: true });
    // Workspace daemons may share the same user default across processes.
    const unlock = lockfile.lockSync(userSettingsPath, { realpath: false });
    try {
      if (
        !settings.reloadScopesFromDiskAtomically([
          SettingScope.User,
          SettingScope.Workspace,
        ])
      ) {
        return false;
      }
      const model = settings.merged.model;
      const modelKey = config.getModelPreferenceKey({
        includeInactive: true,
      });
      if (
        model?.reasoningEffort !== undefined ||
        (model?.generationConfig && 'reasoning' in model.generationConfig) ||
        (modelKey && model?.preferences?.[modelKey]?.reasoning !== undefined)
      ) {
        return false;
      }
      writeSettingValue(
        settings,
        getPersistScopeForModelSelection(settings),
        LEGACY_REASONING_EFFORT_KEY,
        effort,
      );
      return true;
    } finally {
      unlock();
    }
  } catch (error) {
    debugLogger.debug('Could not initialize the reasoning default:', error);
    return false;
  }
}

export interface ReasoningPersistenceSession {
  persistReasoningSelection(
    selection: ReasoningSelection,
  ): PersistedReasoningScope | undefined | void;
  persistModelReasoningPreference(
    selection: ReasoningSelection,
  ): PersistReasoningPreferenceResult;
  seedReasoningDefault(effort: ReasoningEffort): boolean;
  setSessionReasoningSelection(selection: ReasoningSelection | undefined): void;
}

export function commitSessionReasoningPersistence(options: {
  session: ReasoningPersistenceSession;
  selected: ReasoningSelection;
  meta: Record<string, unknown> | undefined;
  tierSelected: boolean;
}): { persisted: boolean; _meta?: Record<string, unknown> } {
  const { session, selected, meta, tierSelected } = options;
  const persist = meta?.[PERSIST_REASONING_SELECTION_META_KEY] === true;
  let persistedScope: PersistedReasoningScope | undefined;
  if (persist) {
    const scope = session.persistReasoningSelection(selected);
    persistedScope =
      scope === 'workspace' || scope === 'user' ? scope : undefined;
  }
  session.setSessionReasoningSelection(persist ? undefined : selected);
  let persisted = persist;
  if (
    !persisted &&
    meta?.[PERSIST_MODEL_REASONING_PREFERENCE_META_KEY] === true
  ) {
    const saved = session.persistModelReasoningPreference(selected);
    persisted = saved.persisted;
    persistedScope = saved.scope;
  } else if (
    !persisted &&
    tierSelected &&
    meta?.[SEED_REASONING_DEFAULT_META_KEY] === true
  ) {
    persisted = session.seedReasoningDefault(selected as ReasoningEffort);
  }
  if (!persisted) return { persisted: false };
  return {
    persisted: true,
    _meta: {
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      ...(persistedScope
        ? { [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: persistedScope }
        : {}),
    },
  };
}
