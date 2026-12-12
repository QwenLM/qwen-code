/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MergeStrategy } from '../utils/deepMerge.js';
import type { SettingDefinition } from './settingsSchema.js';

/**
 * Skill listing / discovery-level settings, extracted from settingsSchema.ts to
 * keep that file under its size ratchet. Spread into `skills.properties` with
 * `listing` first so property order (and the generated settings.schema.json)
 * stays unchanged.
 */
export const SKILL_SETTINGS_PROPERTIES = {
  listing: {
    type: 'enum',
    label: 'Skill Listing Mode',
    category: 'Advanced',
    requiresRestart: true,
    default: 'names',
    description:
      'Tier for the session-start <available_skills> listing. ' +
      "'names' (default) renders skill names only; descriptions are " +
      "discovered on demand via the Skill tool's `query` parameter " +
      '(select:<name> or keywords), cutting the resident listing by ~85%. ' +
      "'full' renders name + description for every skill as before. " +
      'Event-driven deltas (skills enabled mid-session or activated by ' +
      'file access) always carry full descriptions in either mode.',
    showInDialog: false,
    options: [
      { value: 'names', label: 'Names only (on-demand descriptions)' },
      { value: 'full', label: 'Full (name + description)' },
    ],
  },
  disabledLevels: {
    type: 'array',
    label: 'Disabled Skill Levels',
    category: 'Advanced',
    requiresRestart: true,
    default: undefined as string[] | undefined,
    description:
      'Skill discovery levels to skip entirely. Supported levels are ' +
      'project, user, extension, and bundled. UNION-merged across settings ' +
      'scopes.',
    showInDialog: false,
    mergeStrategy: MergeStrategy.UNION,
    items: {
      type: 'string',
      enum: ['project', 'user', 'extension', 'bundled'],
    },
  },
} as const satisfies Record<string, SettingDefinition>;
