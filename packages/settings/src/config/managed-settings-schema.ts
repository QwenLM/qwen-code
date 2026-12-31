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
    database: {
      type: 'object',
      label: 'Managed Local Database',
      category: 'Advanced',
      requiresRestart: true,
      default: undefined as
        | {
            url?: string;
            username?: string;
            password?: string;
            passwordEnv?: string;
            passwordFile?: string;
          }
        | undefined,
      description:
        'Optional MySQL database connection for `qwen serve --managed`. When omitted, Managed local uses its embedded private H2 file database. Prefer `passwordEnv` or `passwordFile` over plaintext `password`. Only honored from User, System, and SystemDefaults settings scopes; values set in Workspace settings are ignored so a repository cannot redirect Managed local persistence.',
      showInDialog: false,
      properties: {
        url: {
          type: 'string',
          label: 'Managed Local MySQL JDBC URL',
          category: 'Advanced',
          requiresRestart: true,
          default: undefined as string | undefined,
          description:
            'MySQL JDBC URL (for example `jdbc:mysql://127.0.0.1:3306/qwen_managed_agent`) for `qwen serve --managed`. Credentials must not be embedded in the URL.',
          showInDialog: false,
        },
        username: {
          type: 'string',
          label: 'Managed Local MySQL Username',
          category: 'Advanced',
          requiresRestart: true,
          default: undefined as string | undefined,
          description:
            'MySQL username for `qwen serve --managed` when `managed.database.url` is configured.',
          showInDialog: false,
        },
        password: {
          type: 'string',
          label: 'Managed Local MySQL Password',
          category: 'Advanced',
          requiresRestart: true,
          default: undefined as string | undefined,
          description:
            'MySQL password for `qwen serve --managed`. Prefer `managed.database.passwordEnv`, `managed.database.passwordFile`, or `QWEN_MANAGED_LOCAL_DB_PASSWORD` to avoid storing plaintext secrets in settings.json.',
          showInDialog: false,
        },
        passwordEnv: {
          type: 'string',
          label: 'Managed Local MySQL Password Environment Variable',
          category: 'Advanced',
          requiresRestart: true,
          default: undefined as string | undefined,
          description:
            'Name of an environment variable holding the MySQL password for `qwen serve --managed`. Mutually exclusive with `managed.database.password` and `managed.database.passwordFile`.',
          showInDialog: false,
        },
        passwordFile: {
          type: 'string',
          label: 'Managed Local MySQL Password File',
          category: 'Advanced',
          requiresRestart: true,
          default: undefined as string | undefined,
          description:
            'Path to a private owner-only file containing the MySQL password for `qwen serve --managed` (supports `~/` prefix). Mutually exclusive with `managed.database.password` and `managed.database.passwordEnv`.',
          showInDialog: false,
        },
      },
    },
  },
} as const satisfies SettingDefinition;
