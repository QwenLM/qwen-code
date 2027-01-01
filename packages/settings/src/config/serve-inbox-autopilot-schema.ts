/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

export const INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS = 60_000;
export const INBOX_AUTOPILOT_MIN_INTERVAL_MS = 15_000;
export const INBOX_AUTOPILOT_MAX_INTERVAL_MS = 3_600_000;

export const INBOX_AUTOPILOT_DEFAULT_SETTLE_MS = 120_000;
export const INBOX_AUTOPILOT_MIN_SETTLE_MS = 0;
export const INBOX_AUTOPILOT_MAX_SETTLE_MS = 86_400_000;

export const INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK = 10;
export const INBOX_AUTOPILOT_MIN_MAX_ACTIONS_PER_TICK = 1;
export const INBOX_AUTOPILOT_MAX_MAX_ACTIONS_PER_TICK = 50;

export const SERVE_INBOX_AUTOPILOT_SETTING = {
  type: 'object',
  label: 'Event Inbox Autopilot',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    'Opt-in daemon-wide background Layer 0 auto-archive settings for Event Inbox merged pull requests. Honored from operator scopes only.',
  showInDialog: false,
  properties: {
    enabled: {
      type: 'boolean',
      label: 'Enable Inbox Autopilot',
      category: 'Advanced',
      requiresRestart: false,
      default: false,
      description:
        'Automatically archive settled Layer 0 merged-PR sessions (idle, unwatched, no active worktree, no open PR) in the background without calling an LLM. Defaults to false.',
      showInDialog: false,
    },
    intervalMs: {
      type: 'integer',
      label: 'Inbox Autopilot Poll Interval (ms)',
      category: 'Advanced',
      requiresRestart: false,
      default: INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
      minimum: INBOX_AUTOPILOT_MIN_INTERVAL_MS,
      maximum: INBOX_AUTOPILOT_MAX_INTERVAL_MS,
      description:
        'Milliseconds between background Event Inbox Autopilot ticks (15000-3600000, default 60000).',
      showInDialog: false,
    },
    settleMs: {
      type: 'integer',
      label: 'Inbox Autopilot Cooldown (ms)',
      category: 'Advanced',
      requiresRestart: false,
      default: INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
      minimum: INBOX_AUTOPILOT_MIN_SETTLE_MS,
      maximum: INBOX_AUTOPILOT_MAX_SETTLE_MS,
      description:
        'Minimum milliseconds after an event occurs before Autopilot may auto-archive the merged session (0-86400000, default 120000).',
      showInDialog: false,
    },
    maxActionsPerTick: {
      type: 'integer',
      label: 'Inbox Autopilot Max Actions Per Tick',
      category: 'Advanced',
      requiresRestart: false,
      default: INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
      minimum: INBOX_AUTOPILOT_MIN_MAX_ACTIONS_PER_TICK,
      maximum: INBOX_AUTOPILOT_MAX_MAX_ACTIONS_PER_TICK,
      description:
        'Maximum Layer 0 archive actions Autopilot may execute in a single background tick (1-50, default 10).',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;
