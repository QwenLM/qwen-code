/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { MergeStrategy } from '../utils/deepMerge.js';
import type { SettingDefinition } from './settingsSchema.js';
import { bundledMem0Hooks } from './mem0-settings.js';

export const DISABLE_ALL_HOOKS_SETTING = {
  type: 'boolean',
  label: 'Disable All Hooks',
  category: 'Advanced',
  requiresRestart: false,
  default: false,
  description:
    'Temporarily disable all hooks without deleting configurations. Default is false (hooks enabled). Changes take effect in running sessions without a restart; bare mode, safe mode and policy-locked sessions always keep hooks off.',
  showInDialog: false,
} as const satisfies SettingDefinition;

export const DISABLED_HOOKS_SETTING = {
  type: 'array',
  label: 'Disabled Hooks',
  category: 'Advanced',
  requiresRestart: false,
  default: undefined as string[] | undefined,
  description:
    'Hooks to keep configured but switched off. Each entry matches either ' +
    'a stable hook key (v1:<Event>:<matcher>:<hash>, shown by hook listings) or a hook\'s non-empty "name". UNION-merged across settings scopes — a lower scope cannot re-enable a hook a higher scope disabled. Applies on the next hooks reload or session start.',
  showInDialog: false,
  mergeStrategy: MergeStrategy.UNION,
  items: { type: 'string' },
} as const satisfies SettingDefinition;

export interface HookSettingsForConfig {
  systemHooks?: Record<string, unknown>;
  userHooks?: Record<string, unknown>;
  projectHooks?: Record<string, unknown>;
  /** Display-only raw workspace block; never feeds execution. */
  projectHooksDisplayOnly?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

/**
 * Resolves the hook fields handed to `Config`, shared by startup
 * (`loadCliConfig`) and the `/hooks` reload so both apply the same rules:
 * bare and safe mode load no hooks; per-scope hooks are preserved, with the
 * bundled Mem0 confirmation added to system hooks when enabled. The merged
 * `hooks` setting is used only when no per-scope hooks were supplied at all.
 *
 * @param mergedHooks The merged `hooks` setting.
 * @param separated System, user and project hooks read per scope. Project
 *   hooks are expected to be withheld already when the folder is untrusted.
 * @param hooksDisabled True in bare or safe mode.
 * @param mem0Server The active bundled binding, if present.
 */
export function resolveHookSettingsForConfig(
  mergedHooks: Record<string, unknown> | undefined,
  separated:
    | {
        systemHooks?: Record<string, unknown>;
        userHooks?: Record<string, unknown>;
        projectHooks?: Record<string, unknown>;
        projectHooksDisplayOnly?: Record<string, unknown>;
      }
    | undefined,
  hooksDisabled: boolean,
  mem0Server?: MCPServerConfig,
): HookSettingsForConfig {
  if (hooksDisabled) {
    return {
      systemHooks: undefined,
      userHooks: undefined,
      projectHooks: undefined,
      hooks: undefined,
    };
  }
  // The merged `hooks` is a fallback for callers that cannot separate scopes
  // at all. Per-scope data stays in its original scope:
  // falling back per field loaded system hooks under the wrong source (or not
  // at all) and registered every settings hook once under each source.
  if (!separated) {
    return { hooks: mergeMem0Hooks(mergedHooks, mem0Server) };
  }
  return {
    systemHooks: mergeMem0Hooks(separated.systemHooks, mem0Server),
    userHooks: separated.userHooks,
    projectHooks: separated.projectHooks,
    projectHooksDisplayOnly: separated.projectHooksDisplayOnly,
    hooks: undefined,
  };
}

function mergeMem0Hooks(
  hooks: Record<string, unknown> | undefined,
  mem0Server: MCPServerConfig | undefined,
): Record<string, unknown> | undefined {
  const bundled = bundledMem0Hooks(mem0Server);
  if (!bundled) return hooks;
  return {
    ...hooks,
    PreToolUse: [
      ...(Array.isArray(hooks?.['PreToolUse']) ? hooks['PreToolUse'] : []),
      ...(bundled['PreToolUse'] as unknown[]),
    ],
  };
}
