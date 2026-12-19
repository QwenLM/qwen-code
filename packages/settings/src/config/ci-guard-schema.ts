/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * Generic branch CI guard configuration (`ciGuard`), extracted from
 * `settingsSchema.ts` to keep that file under the diff-scoped size ratchet.
 */
export const CI_GUARD_SETTINGS_SCHEMA = {
  type: 'object',
  label: 'Branch CI Guard',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    'Generic branch CI guard that detects settled CI failures on a target branch, filters infrastructure and superseded noise, verifies local reproduction, and opens controlled Draft fix PRs.',
  showInDialog: false,
  properties: {
    enabled: {
      type: 'boolean',
      label: 'Enable Branch CI Guard',
      category: 'Advanced',
      requiresRestart: false,
      default: false,
      description:
        'Opt-in switch enabling branch CI guard probing and remediation for this repository.',
      showInDialog: false,
    },
    branch: {
      type: 'string',
      label: 'Guarded Branch',
      category: 'Advanced',
      requiresRestart: false,
      default: '',
      description:
        'Target branch to watch (leave empty to auto-detect the repository default branch).',
      showInDialog: false,
    },
    workflows: {
      type: 'array',
      items: { type: 'string' },
      label: 'Watched Workflows',
      category: 'Advanced',
      requiresRestart: false,
      default: [] as string[],
      description:
        'Optional allowlist of workflow names to monitor. Empty monitors all push workflows on the guarded branch.',
      showInDialog: false,
    },
    ignoreWorkflows: {
      type: 'array',
      items: { type: 'string' },
      label: 'Ignored Workflows',
      category: 'Advanced',
      requiresRestart: false,
      default: [] as string[],
      description: 'Workflow names excluded from branch CI guard monitoring.',
      showInDialog: false,
    },
    pollIntervalMinutes: {
      type: 'integer',
      label: 'Poll Interval (Minutes)',
      category: 'Advanced',
      requiresRestart: false,
      default: 10,
      minimum: 5,
      maximum: 1440,
      description:
        'Minimum interval in minutes between automated CI guard probes (5-1440, default 10).',
      showInDialog: false,
    },
    mode: {
      type: 'enum',
      label: 'CI Guard Mode',
      category: 'Advanced',
      requiresRestart: false,
      default: 'draft_pr',
      description:
        'Action mode on reproducible failures: triage_only (report only), draft_pr (open Draft PR), or draft_pr_and_watch (open Draft PR and hand off to /autofix-pr).',
      showInDialog: false,
      options: [
        { value: 'triage_only', label: 'Triage only' },
        { value: 'draft_pr', label: 'Draft PR' },
        { value: 'draft_pr_and_watch', label: 'Draft PR & watch' },
      ],
    },
    fixStrategy: {
      type: 'enum',
      label: 'Fix Strategy',
      category: 'Advanced',
      requiresRestart: false,
      default: 'fix_or_revert',
      description:
        'Remediation strategy: fix_or_revert (minimal forward fix or clean single-commit revert), fix_only, or revert_only.',
      showInDialog: false,
      options: [
        { value: 'fix_or_revert', label: 'Fix or revert' },
        { value: 'fix_only', label: 'Fix only' },
        { value: 'revert_only', label: 'Revert only' },
      ],
    },
    maxOpenFixPrs: {
      type: 'integer',
      label: 'Max Open Fix PRs',
      category: 'Advanced',
      requiresRestart: false,
      default: 1,
      minimum: 1,
      maximum: 3,
      description:
        'Maximum concurrent open autofix-ci PRs allowed for the guarded branch (1-3, default 1).',
      showInDialog: false,
    },
    maxChangedFiles: {
      type: 'integer',
      label: 'Max Changed Files',
      category: 'Advanced',
      requiresRestart: false,
      default: 10,
      minimum: 1,
      maximum: 50,
      description:
        'Maximum number of changed files permitted in an automated fix PR (1-50, default 10).',
      showInDialog: false,
    },
    maxNetLines: {
      type: 'integer',
      label: 'Max Diff Lines',
      category: 'Advanced',
      requiresRestart: false,
      default: 300,
      minimum: 20,
      maximum: 2000,
      description:
        'Maximum total added + deleted lines permitted in an automated fix PR (20-2000, default 300).',
      showInDialog: false,
    },
    protectedPaths: {
      type: 'array',
      items: { type: 'string' },
      label: 'Protected Paths',
      category: 'Advanced',
      requiresRestart: false,
      default: ['.github/workflows/**'] as string[],
      description:
        'Glob patterns that an automated fix PR is refused from modifying.',
      showInDialog: false,
    },
    autoRerunInfra: {
      type: 'boolean',
      label: 'Auto-Rerun Infrastructure Failures',
      category: 'Advanced',
      requiresRestart: false,
      default: true,
      description:
        'Automatically re-run failed jobs once on attempt 1 when all failed jobs match infrastructure failure patterns.',
      showInDialog: false,
    },
    infraFailurePatterns: {
      type: 'array',
      items: { type: 'string' },
      label: 'Extra Infrastructure Failure Patterns',
      category: 'Advanced',
      requiresRestart: false,
      default: [] as string[],
      description:
        'Additional case-insensitive regex patterns classified as transient CI infrastructure failures.',
      showInDialog: false,
    },
    pushRemote: {
      type: 'string',
      label: 'Push Remote',
      category: 'Advanced',
      requiresRestart: false,
      default: 'auto',
      description:
        'Git remote receiving autofix-ci branches: auto, origin, fork, or an explicit remote name.',
      showInDialog: false,
    },
    closeStaleDraftOnGreen: {
      type: 'boolean',
      label: 'Close Stale Draft PRs When Green',
      category: 'Advanced',
      requiresRestart: false,
      default: true,
      description:
        'Automatically comment on and close unmerged autofix-ci Draft PRs once the guarded branch returns to green.',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;
