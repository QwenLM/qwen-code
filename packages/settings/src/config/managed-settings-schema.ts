/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Local Managed Agent launcher settings, extracted from settingsSchema.ts to
 * keep that file under its production size ratchet.
 */
export const MANAGED_SETTINGS_SCHEMA = {
  type: 'object',
  label: 'Managed Local',
  category: 'Advanced',
  requiresRestart: true,
  default: {},
  description:
    'Local Managed Agent launcher settings. Only honored from User, System, and SystemDefaults settings scopes; values set in Workspace settings are ignored.',
  showInDialog: false,
  properties: {
    javaHome: {
      type: 'string',
      label: 'Managed Local Java 21 Home',
      category: 'Advanced',
      requiresRestart: true,
      default: undefined as string | undefined,
      description:
        'Path to a local Java 21 installation directory (JAVA_HOME) used by `qwen serve --managed` when the JAVA_HOME environment variable is unset. Only honored from User, System, and SystemDefaults settings scopes; values set in Workspace settings are ignored so a repository cannot redirect Java execution.',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;
