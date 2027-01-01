/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Reasoning effort policy settings for new Web Shell threads and delegated
 * sub-sessions, extracted from settingsSchema.ts to stay within its file-size
 * ratchet while keeping generated settings.schema.json property order stable.
 */
export const SESSION_POLICY_EFFORT_SETTINGS = {
  newSessionEffort: {
    type: 'enum',
    label: 'New session reasoning effort',
    category: 'Model',
    requiresRestart: false,
    default: 'default',
    description:
      'Default reasoning effort policy for new Web Shell threads without an explicit effort selection. Unsupported tiers are clamped to the target model capabilities.',
    showInDialog: false,
    options: [
      { value: 'default', label: 'Model default' },
      { value: 'last-used', label: 'Last used' },
      { value: 'inherit', label: 'Current session' },
      { value: 'lowest', label: 'Lowest' },
      { value: 'balanced', label: 'Balanced' },
      { value: 'highest', label: 'Highest' },
      { value: 'none', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra High' },
      { value: 'max', label: 'Max' },
    ],
  },
  subSessionEffort: {
    type: 'enum',
    label: 'Sub-session reasoning effort',
    category: 'Model',
    requiresRestart: false,
    default: 'default',
    description:
      'Reasoning effort policy for new delegated sub-sessions without an explicit model selection. Unsupported tiers are clamped to the target model capabilities.',
    showInDialog: false,
    options: [
      { value: 'default', label: 'Default' },
      { value: 'model-default', label: 'Model default' },
      { value: 'inherit', label: 'Parent’s current effort' },
      { value: 'lowest', label: 'Lowest' },
      { value: 'balanced', label: 'Balanced' },
      { value: 'highest', label: 'Highest' },
      { value: 'none', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra High' },
      { value: 'max', label: 'Max' },
    ],
  },
} as const satisfies Record<string, SettingDefinition>;
