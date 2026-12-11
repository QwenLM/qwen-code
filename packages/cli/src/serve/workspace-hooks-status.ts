/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Serve-layer enrichment of the workspace hooks status: stable hookKey,
 * static health, and the persisted disable state (`hooks.disabled`,
 * `disableAllHooks`). Shared by the primary and workspace-qualified GET so
 * the two surfaces cannot drift. The disable overlay reflects the persisted
 * state even before the hooks-core PR (PR 1) teaches the registry to consume
 * `hooks.disabled`.
 */

import type {
  ServeHookEntry,
  ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import {
  checkHookHealth,
  computeHookKey,
} from './hooks-management-contract.js';

const DISABLED_KEY_SCOPES = [
  SettingScope.SystemDefaults,
  SettingScope.System,
  SettingScope.User,
  SettingScope.Workspace,
] as const;

const ALL_DISABLED_SCOPES = [
  SettingScope.Workspace,
  SettingScope.User,
  SettingScope.System,
  SettingScope.SystemDefaults,
] as const;

const SCOPE_LABEL: Record<
  (typeof ALL_DISABLED_SCOPES)[number],
  'user' | 'workspace' | 'system'
> = {
  [SettingScope.Workspace]: 'workspace',
  [SettingScope.User]: 'user',
  [SettingScope.System]: 'system',
  [SettingScope.SystemDefaults]: 'system',
};

function readDisabledKeys(settings: LoadedSettings): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const scope of DISABLED_KEY_SCOPES) {
    const hooks = settings.forScope(scope).originalSettings.hooks as
      | Record<string, unknown>
      | undefined;
    const disabled = hooks?.['disabled'];
    if (!Array.isArray(disabled)) continue;
    for (const key of disabled) {
      if (typeof key === 'string' && key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

function readAllDisabled(settings: LoadedSettings): {
  allHooksDisabled: boolean;
  allHooksDisabledScope?: 'user' | 'workspace' | 'system';
} {
  for (const scope of ALL_DISABLED_SCOPES) {
    const value = settings.forScope(scope).settings.disableAllHooks;
    if (typeof value === 'boolean') {
      return value
        ? { allHooksDisabled: true, allHooksDisabledScope: SCOPE_LABEL[scope] }
        : {
            allHooksDisabled: false,
            allHooksDisabledScope: SCOPE_LABEL[scope],
          };
    }
  }
  return { allHooksDisabled: false };
}

export function enrichWorkspaceHooksStatus(
  status: ServeWorkspaceHooksStatus,
  settings: LoadedSettings,
): ServeWorkspaceHooksStatus {
  const disabledKeys = readDisabledKeys(settings);
  const disabledSet = new Set(disabledKeys);
  let brokenCount = 0;
  const hooks: ServeHookEntry[] = status.hooks.map((entry) => {
    // Prefer the key the child computed from its registry config: the wire
    // redacts exec-form args, so a wire-only key would miss them.
    const hookKey =
      entry.hookKey ??
      computeHookKey(entry.eventName, entry.matcher, entry.config);
    const health = checkHookHealth(entry.config, status.workspaceCwd);
    if (health.status === 'broken') brokenCount += 1;
    const disabledByKey = entry.enabled && disabledSet.has(hookKey);
    return {
      ...entry,
      hookKey,
      health,
      ...(disabledByKey
        ? { enabled: false, disabledReason: 'disabled_by_key' }
        : {}),
    };
  });
  const { allHooksDisabled, allHooksDisabledScope } = readAllDisabled(settings);
  return {
    ...status,
    hooks,
    allHooksDisabled,
    ...(allHooksDisabledScope ? { allHooksDisabledScope } : {}),
    disabledHookKeys: disabledKeys,
    brokenCount,
  };
}
