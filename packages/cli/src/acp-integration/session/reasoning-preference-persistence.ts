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
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import {
  applyScopedWritesWithRollback,
  isReasoningSelectionPolicyLocked,
  persistLegacyGlobalReasoningSelection,
  planModelReasoningPreferenceWrites,
  writeScopedSetting,
  type PersistedReasoningScope,
} from '../../config/reasoning-preferences.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
  type ReasoningSelection,
} from '../model-configuration.js';

export { persistLegacyGlobalReasoningSelection };
export type { PersistedReasoningScope };

const debugLogger = createDebugLogger('SESSION');

const LEGACY_REASONING_EFFORT_KEY = 'model.reasoningEffort';

export interface PersistReasoningPreferenceResult {
  persisted: boolean;
  scope?: PersistedReasoningScope;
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
    debugLogger.warn('Could not persist model reasoning preference:', error);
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
      writeScopedSetting(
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
  ): PersistedReasoningScope | undefined;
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
    persistedScope = session.persistReasoningSelection(selected);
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
