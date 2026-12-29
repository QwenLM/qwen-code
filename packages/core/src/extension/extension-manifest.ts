/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { validateExtensionSettingEnvVars } from './extensionSettings.js';
import {
  resolveExtensionConfigLocale,
  type RawExtensionConfig,
} from './i18n.js';
import { parseSkillStates } from './skill-states.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  recursivelyHydrateStrings,
  type JsonValue,
} from './variables.js';

export function resolveQwenExtensionManifest(
  manifest: JsonValue,
  extensionDir: string,
  workspaceDir: string,
  locale: string,
) {
  const skillStates = parseSkillStates(
    manifest && typeof manifest === 'object' && !Array.isArray(manifest)
      ? manifest['skillStates']
      : undefined,
  );
  const rawConfig = recursivelyHydrateStrings(manifest, {
    extensionPath: extensionDir,
    CLAUDE_PLUGIN_ROOT: extensionDir,
    workspacePath: workspaceDir,
    '/': path.sep,
    pathSeparator: path.sep,
  }) as unknown as RawExtensionConfig;
  const config = resolveExtensionConfigLocale(rawConfig, locale);
  if (skillStates !== undefined) config.skillStates = skillStates;

  if (typeof config.name !== 'string' || !config.name) {
    const configFilePath = path.join(extensionDir, EXTENSIONS_CONFIG_FILENAME);
    throw new Error(
      `Invalid configuration in ${configFilePath}: missing "name"`,
    );
  }
  validateName(config.name);
  validateExtensionSettingEnvVars(config.settings);
  return config;
}

export function validateName(name: string) {
  if (!/^[a-zA-Z0-9-_.]+$/.test(name)) {
    throw new Error(
      `Invalid extension name: "${name}". Only letters (a-z, A-Z), numbers (0-9), underscores (_), dots (.), and dashes (-) are allowed.`,
    );
  }
}
