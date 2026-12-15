/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Operator-only `serve.autofixPr` settings definition, extracted from
 * `settingsSchema.ts` to keep that file under the diff-scoped size ratchet.
 */
export const SERVE_AUTOFIX_PR_SETTING = {
  type: 'object',
  label: 'Autofix PR Central Scheduler',
  category: 'Advanced',
  requiresRestart: true,
  default: {},
  description:
    'Daemon-wide autofix PR concurrency cap, central watch driver, and post-merge closeout policy. Honored from operator scopes only.',
  showInDialog: false,
  properties: {
    maxConcurrentRounds: {
      type: 'integer',
      label: 'Max Concurrent Autofix Rounds',
      category: 'Advanced',
      requiresRestart: true,
      default: 2,
      minimum: 1,
      maximum: 16,
      description:
        'Maximum number of autofix PR repair rounds allowed to run concurrently across the daemon (integer 1-16, default 2).',
      showInDialog: false,
    },
    centralDriver: {
      type: 'boolean',
      label: 'Central PR Watch Driver',
      category: 'Advanced',
      requiresRestart: true,
      default: false,
      description:
        'Drive bounded autofix rounds from the daemon central PR watch scheduler with a global concurrency cap. Legacy per-session durable watch crons are removed separately by Slices 1 and 2 and are not disabled by this setting.',
      showInDialog: false,
    },
    onMerged: {
      type: 'enum',
      label: 'On PR Merged',
      category: 'Advanced',
      requiresRestart: true,
      default: 'notify_only',
      description:
        'Post-merge handling when an observed PR transitions to merged: notify_only (default) or safe_closeout (one-shot per PR/workspace; refused closeouts are not retried until restart, while error sub-results retry).',
      showInDialog: false,
      options: [
        { value: 'notify_only', label: 'Notify only' },
        { value: 'safe_closeout', label: 'Safe closeout' },
      ],
    },
    deleteMergedBranch: {
      type: 'boolean',
      label: 'Delete Merged Branch',
      category: 'Advanced',
      requiresRestart: true,
      default: false,
      description:
        'In safe_closeout mode, delete the merged local branch via its pinned OID and any origin branch still at that same OID (--force-with-lease) after detaching a clean dedicated linked worktree.',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;
