/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Operator defaults for `/autofix-pr` watch loops (`autofixPr`), extracted
 * from settingsSchema.ts to keep that file within its size ratchet.
 */
export const AUTOFIX_PR_SETTINGS_SCHEMA = {
  type: 'object',
  label: 'Autofix PR Watch Profile',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    'Operator defaults for /autofix-pr watch loops, read from user-level ' +
    'settings.json only (never a PR repository checkout): default round ' +
    'instructions, first-round proactive self-audit, configurable push ' +
    'budget, context-compression threshold, and trusted bot report markers.',
  showInDialog: false,
  properties: {
    defaultInstructions: {
      type: 'string',
      label: 'Autofix PR Default Instructions',
      category: 'Advanced',
      requiresRestart: false,
      default: '',
      description:
        'Default round instructions applied when scheduling an /autofix-pr watch without explicit instructions.',
      showInDialog: false,
    },
    auditOnStart: {
      type: 'boolean',
      label: 'Autofix PR Proactive First-Round Audit',
      category: 'Advanced',
      requiresRestart: false,
      default: false,
      description:
        'When true, a fresh first round with no external CI failures or review comments emits proactiveAuditDue.',
      showInDialog: false,
    },
    maxPushes: {
      type: 'integer',
      label: 'Autofix PR Maximum Fix Pushes',
      category: 'Advanced',
      requiresRestart: false,
      default: 20,
      minimum: 1,
      maximum: 100,
      description:
        'Maximum fix pushes an /autofix-pr watch may make (default 20, bounded 1..100).',
      showInDialog: false,
    },
    autoCompressBeforeRound: {
      type: 'boolean',
      label: 'Autofix PR Auto-Compress Before Round',
      category: 'Advanced',
      requiresRestart: false,
      default: false,
      description:
        'Automatically compress session context before starting a new PR ' +
        'autofix round when the session is idle and context usage reaches ' +
        'autofixPr.autoCompressContextRatio (hot-reloaded without restarting ' +
        'the daemon).',
      showInDialog: false,
    },
    autoCompressContextRatio: {
      type: 'number',
      label: 'Autofix PR Auto-Compress Context Ratio',
      category: 'Advanced',
      requiresRestart: false,
      default: 0.65,
      minimum: 0.2,
      maximum: 0.95,
      description:
        'Context usage ratio threshold at which round-begin recommends running /compress (default 0.65, bounded 0.2..0.95).',
      showInDialog: false,
    },
    trustedBotReportMarkers: {
      type: 'array',
      label: 'Autofix PR Trusted Bot Report Markers',
      category: 'Advanced',
      requiresRestart: false,
      default: undefined as string[] | undefined,
      items: { type: 'string' },
      description:
        'Additional trusted HTML comment markers for bot issue_comment reports (each 4..200 chars, up to 32 markers).',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;
