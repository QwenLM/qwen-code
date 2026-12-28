/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Operator-only remote OAuth login configuration (`serve.oauth`), extracted
 * from settingsSchema.ts to keep that file within its size ratchet.
 */
export const SERVE_OAUTH_SETTING_SCHEMA = {
  type: 'object',
  label: 'Remote OAuth Login',
  category: 'Advanced',
  requiresRestart: true,
  default: undefined as Record<string, unknown> | undefined,
  description:
    'Built-in third-party OAuth (GitHub, standard OIDC, DingTalk, and WeChat) login for qwen serve. ' +
    'Honored from user, system, and system-defaults settings only — a workspace ' +
    'settings file must not enable OAuth, point at another issuer, or alter the ' +
    'identity allowlist. Can also be supplied via --oauth-config or ' +
    'QWEN_SERVE_OAUTH_CONFIG.',
  showInDialog: false,
} as const satisfies SettingDefinition;
