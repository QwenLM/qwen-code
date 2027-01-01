/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { accessSync, constants, statSync } from 'node:fs';
import {
  resolveEnvVarsInObject,
  SettingScope,
  SettingsService,
  type SettingsMutationEditor,
} from '@qwen-code/resource';
import {
  isSDKMode,
  type SkillOverrideLayers,
  type SkillOverrideScope,
  type SkillOverrideState,
} from '@qwen-code/core';
import type { CommandSettings } from '../config/createCliSettingsService.js';

const writableScopes = [
  ['user', SettingScope.User],
  ['project', SettingScope.Project],
  ['local', SettingScope.Local],
] as const;

export function isSkillSettingsFileWritable(file: string): boolean {
  if (!file) return false;
  try {
    if ((statSync(file).mode & 0o222) === 0) return false;
    accessSync(file, constants.W_OK);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function readSkillOverrideMap(
  value: unknown,
  source: string,
): Record<string, SkillOverrideState> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(
      `Invalid skillOverrides in ${source}: expected a four-state map`,
    );
  for (const [name, state] of Object.entries(value)) {
    if (
      name === '__proto__' ||
      !['on', 'off', 'name-only', 'user-invocable-only'].includes(
        state as string,
      )
    )
      throw new Error(
        `Invalid skillOverrides entry ${JSON.stringify(name)} in ${source}`,
      );
  }
  return Object.fromEntries(Object.entries(value)) as Record<
    string,
    SkillOverrideState
  >;
}

function resolveLegacyDisabledNames(
  settings: CommandSettings,
  names: string[],
): string[] {
  const service = settings.getSettingsService?.();
  return service
    ? (service.resolveEnvironment({ skills: { disabled: names } }).skills
        ?.disabled ?? [])
    : resolveEnvVarsInObject(names);
}

export function resolveLoadSkillsFromAgentsDirectory(
  loaded: CommandSettings,
): boolean {
  // Read explicit sources: the merged schema default cannot distinguish an
  // SDK opt-in from omission. Both modes use the same source precedence.
  const scopes = [
    loaded.flag.settings,
    loaded.isTrusted ? loaded.forScope(SettingScope.Local).settings : undefined,
    loaded.forScope(SettingScope.Project).settings,
    loaded.forScope(SettingScope.User).settings,
  ];

  for (const scope of scopes) {
    const value = scope?.skills?.loadFromAgentsDirectory;
    if (typeof value === 'boolean') return value;
  }
  return !isSDKMode();
}

export function getSkillOverrideLayers(
  settings: CommandSettings,
  target?: {
    scope: (typeof writableScopes)[number][0];
    editor: SettingsMutationEditor;
  },
): SkillOverrideLayers {
  const layers: SkillOverrideLayers = {};
  const addLayer = (
    scope: SkillOverrideScope,
    path: string,
    values: { skillOverrides?: unknown; skills?: { disabled?: unknown } },
    acceptedNames?: string[],
  ) => {
    layers[scope] = readSkillOverrideMap(values.skillOverrides, path || scope);
    const disabled = acceptedNames ?? values.skills?.disabled;
    if (
      scope === 'policy' &&
      disabled !== undefined &&
      (!Array.isArray(disabled) ||
        disabled.some((name) => typeof name !== 'string'))
    )
      throw new Error(
        `Invalid skills.disabled in ${path}: expected an array of skill names`,
      );
    if (!Array.isArray(disabled)) return;
    const names = disabled.filter((name) => typeof name === 'string');
    const resolved = acceptedNames
      ? names
      : resolveLegacyDisabledNames(settings, names);
    if (resolved.length) {
      (layers.legacyDisabled ??= {})[scope] = Object.fromEntries(
        resolved.map((name) => [name.toLowerCase(), true as const]),
      );
    }
  };
  const addSnapshot = (
    scope: SkillOverrideScope,
    file: CommandSettings['flag'],
  ) =>
    addLayer(
      scope,
      file.path,
      file.originalSettings ?? file.settings,
      file.settings.skills?.disabled ?? [],
    );
  for (const [scope, settingScope] of writableScopes) {
    const file = settings.forScope(settingScope);
    if (file.readOnly || (scope !== 'user' && !settings.isTrusted)) continue;
    if (target?.scope === scope) {
      addLayer(scope, file.path, {
        skillOverrides: target.editor.get('skillOverrides'),
        skills: { disabled: target.editor.get('skills.disabled') },
      });
    } else if (target && file.path) {
      addLayer(scope, file.path, SettingsService.readFile(file.path));
    } else {
      addSnapshot(scope, file);
    }
  }
  if (settings.flag) addSnapshot('flag', settings.flag);
  const policy = settings
    .getSettingsService?.()
    ?.getPolicySettings({ rejectInvalid: true });
  if (policy) addLayer('policy', policy.path, policy.value);
  return layers;
}
