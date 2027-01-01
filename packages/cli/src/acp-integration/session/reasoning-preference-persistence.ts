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
import { copyModelPreferences } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { getPersistScopeForModelSelection } from '@qwen-code/settings/config/modelProvidersScope.js';
import {
  applyScopedWritesWithRollback,
  isReasoningSelectionPolicyLocked,
  persistLegacyGlobalReasoningSelection,
  planModelReasoningPreferenceWrites,
  writeScopedSetting,
  type PersistedReasoningScope,
} from '@qwen-code/settings/config/reasoning-preferences.js';
import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  parseReasoningSelection,
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
  type ReasoningSelection,
  type ReasoningSelectionPersistedKey,
} from '../model-configuration.js';

export function buildReasoningEffortTransition(
  previousValue: unknown,
  nextValue: unknown,
):
  | {
      previousReasoningEffort?: ReasoningSelection;
      nextReasoningEffort: ReasoningSelection;
    }
  | undefined {
  const previous = parseReasoningSelection(previousValue);
  const next = parseReasoningSelection(nextValue);
  if (!next || previous === next) return undefined;
  return {
    ...(previous ? { previousReasoningEffort: previous } : {}),
    nextReasoningEffort: next,
  };
}

export function withReasoningEffortChangeMeta(
  meta: Record<string, unknown> | undefined,
  previousValue: unknown,
  nextValue: unknown,
): Record<string, unknown> | undefined {
  const transition = buildReasoningEffortTransition(previousValue, nextValue);
  if (!transition) return meta;
  return {
    ...(meta ?? {}),
    qwenReasoningEffortChange: {
      ...(transition.previousReasoningEffort
        ? { previous: transition.previousReasoningEffort }
        : {}),
      next: transition.nextReasoningEffort,
    },
  };
}

export { persistLegacyGlobalReasoningSelection };
export type { PersistedReasoningScope };

const debugLogger = createDebugLogger('SESSION');

const LEGACY_REASONING_EFFORT_KEY = 'model.reasoningEffort';

export interface PersistReasoningPreferenceResult {
  persisted: boolean;
  scope?: PersistedReasoningScope;
  settingsKey?: ReasoningSelectionPersistedKey;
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
    config.setModelPreferences?.(nextPrefs, 'reasoning');
  }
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
    const routeModelKey = config.getModelPreferenceKey?.({
      includeInactive: true,
    });
    const modelKey =
      config.hasModelPreferencesStore?.() === false ? undefined : routeModelKey;
    if (!modelKey) {
      if (
        routeModelKey &&
        isReasoningSelectionPolicyLocked(
          settings,
          routeModelKey,
          selection,
          toggleOnly,
        )
      ) {
        if (bestEffort) return { persisted: false };
        throw RequestError.invalidParams(
          undefined,
          'This model reasoning preference is managed by policy',
        );
      }
      const scope = persistLegacyGlobalReasoningSelection(settings, selection);
      return { persisted: true, scope, settingsKey: 'model.reasoningEffort' };
    }
    if (
      isReasoningSelectionPolicyLocked(
        settings,
        modelKey,
        selection,
        toggleOnly,
      )
    ) {
      if (bestEffort) return { persisted: false };
      throw RequestError.invalidParams(
        undefined,
        'This model reasoning preference is managed by policy',
      );
    }
    const { writes, scope } = planModelReasoningPreferenceWrites(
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

  const runWithSettingsLock = (): PersistReasoningPreferenceResult => {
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
        throw new Error(
          'Could not reload settings from disk for reasoning preference',
        );
      }
      return commit();
    } finally {
      unlock();
    }
  };

  if (!bestEffort) {
    return runWithSettingsLock();
  }

  try {
    return runWithSettingsLock();
  } catch (error) {
    debugLogger.warn('Could not persist model reasoning preference:', error);
    return { persisted: false };
  }
}

export function seedLegacyReasoningDefault(
  config: Config,
  settings: LoadedSettings,
  effort: ReasoningEffort,
): PersistedReasoningScope | undefined {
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
        return undefined;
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
        return undefined;
      }
      const scope = getPersistScopeForModelSelection(settings);
      writeScopedSetting(settings, scope, LEGACY_REASONING_EFFORT_KEY, effort);
      return scope === SettingScope.Workspace ? 'workspace' : 'user';
    } finally {
      unlock();
    }
  } catch (error) {
    debugLogger.debug('Could not initialize the reasoning default:', error);
    return undefined;
  }
}

export interface ReasoningPersistenceSession {
  persistReasoningSelection(
    selection: ReasoningSelection,
  ): PersistReasoningPreferenceResult;
  persistModelReasoningPreference(
    selection: ReasoningSelection,
  ): PersistReasoningPreferenceResult;
  seedReasoningDefault(
    effort: ReasoningEffort,
  ): PersistedReasoningScope | undefined;
  setSessionReasoningSelection(
    selection: ReasoningSelection | undefined,
    transition?: {
      previousReasoningEffort?: ReasoningSelection;
      nextReasoningEffort?: ReasoningSelection;
    },
  ): void | Promise<void>;
}

export async function commitSessionReasoningPersistence(options: {
  session: ReasoningPersistenceSession;
  selected: ReasoningSelection;
  meta: Record<string, unknown> | undefined;
  tierSelected: boolean;
  transition?: {
    previousReasoningEffort?: ReasoningSelection;
    nextReasoningEffort?: ReasoningSelection;
  };
}): Promise<{ persisted: boolean; _meta?: Record<string, unknown> }> {
  const { session, selected, meta, tierSelected, transition } = options;
  const persist = meta?.[PERSIST_REASONING_SELECTION_META_KEY] === true;
  let persistedScope: PersistedReasoningScope | undefined;
  let settingsKey: ReasoningSelectionPersistedKey | undefined;
  let persisted = false;
  if (persist) {
    const saved = session.persistReasoningSelection(selected);
    persistedScope = saved?.scope;
    settingsKey = saved?.settingsKey;
    persisted = saved?.persisted !== false;
  }
  if (transition) {
    await session.setSessionReasoningSelection(selected, transition);
  } else {
    await session.setSessionReasoningSelection(selected);
  }
  if (
    !persisted &&
    meta?.[PERSIST_MODEL_REASONING_PREFERENCE_META_KEY] === true
  ) {
    const saved = session.persistModelReasoningPreference(selected);
    persisted = saved.persisted;
    persistedScope = saved.scope;
    settingsKey = saved.settingsKey;
  } else if (
    !persisted &&
    tierSelected &&
    meta?.[SEED_REASONING_DEFAULT_META_KEY] === true
  ) {
    persistedScope = session.seedReasoningDefault(selected as ReasoningEffort);
    if (persistedScope) {
      persisted = true;
      settingsKey = 'model.reasoningEffort';
    }
  }
  if (!persisted) return { persisted: false };
  return {
    persisted: true,
    _meta: {
      [REASONING_SELECTION_PERSISTED_META_KEY]: true,
      ...(persistedScope
        ? { [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: persistedScope }
        : {}),
      ...(settingsKey === 'model.reasoningEffort'
        ? { [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: settingsKey }
        : {}),
    },
  };
}
