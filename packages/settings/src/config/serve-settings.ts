/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';
import {
  DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
  DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
  DEFAULT_STALE_AGENT_WORKTREE_DAYS,
  MAX_SERVE_CLEANUP_INTERVAL_HOURS,
} from './serve-cleanup-defaults.js';

export type GitHubPrTaskAction = {
  enabled?: boolean;
  modelServiceId?: string;
};

export type GitHubPrTasksSettings = {
  enabled?: boolean;
  maxConcurrentTasks?: number;
  queuePolicy?: 'latest-head-wins';
  actions?: {
    review?: GitHubPrTaskAction;
    'verify-pr'?: GitHubPrTaskAction;
  };
  repositories?: Record<string, string>;
};

export const SERVE_GITHUB_PR_TASKS_SETTINGS = {
  type: 'object',
  label: 'GitHub PR Tasks',
  category: 'Advanced',
  requiresRestart: true,
  default: {} as Partial<GitHubPrTasksSettings>,
  description:
    'Operator-only GitHub pull request task processing configuration. Disabled by default; maps repositories to daemon workspaces and bounds review and verify-pr task concurrency.',
  showInDialog: false,
  jsonSchemaOverride: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: false },
      maxConcurrentTasks: {
        type: 'integer',
        minimum: 1,
        maximum: 16,
        default: 1,
      },
      queuePolicy: {
        type: 'string',
        enum: ['latest-head-wins'],
        default: 'latest-head-wins',
      },
      actions: {
        type: 'object',
        properties: {
          review: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean', default: false },
              modelServiceId: { type: 'string', minLength: 1 },
            },
          },
          'verify-pr': {
            type: 'object',
            properties: {
              enabled: { type: 'boolean', default: false },
              modelServiceId: { type: 'string', minLength: 1 },
            },
          },
        },
      },
      repositories: {
        type: 'object',
        additionalProperties: { type: 'string', minLength: 1 },
      },
    },
  },
  properties: {
    enabled: {
      type: 'boolean',
      label: 'Enable GitHub PR Tasks',
      category: 'Advanced',
      requiresRestart: true,
      default: false,
      description:
        'Enable GitHub pull request tasks. Defaults to false and is honored from operator settings only.',
      showInDialog: false,
    },
    maxConcurrentTasks: {
      type: 'integer',
      label: 'Max Concurrent GitHub PR Tasks',
      category: 'Advanced',
      requiresRestart: true,
      default: 1 as number,
      minimum: 1,
      maximum: 16,
      description:
        'Maximum number of GitHub pull request tasks that may run concurrently (integer 1-16, default 1).',
      showInDialog: false,
    },
    queuePolicy: {
      type: 'enum',
      label: 'GitHub PR Task Queue Policy',
      category: 'Advanced',
      requiresRestart: true,
      default: 'latest-head-wins',
      options: [{ value: 'latest-head-wins', label: 'Latest head wins' }],
      description:
        'Queue policy for repeated pull request head events. Only latest-head-wins is currently supported.',
      showInDialog: false,
    },
    actions: {
      type: 'object',
      label: 'GitHub PR Task Actions',
      category: 'Advanced',
      requiresRestart: true,
      default: {},
      description:
        'Action-specific settings for review and verify-pr tasks. Both actions are disabled by default.',
      showInDialog: false,
      properties: {
        review: {
          type: 'object',
          label: 'Review Action',
          category: 'Advanced',
          requiresRestart: true,
          default: {},
          showInDialog: false,
          properties: {
            enabled: {
              type: 'boolean',
              label: 'Enable Review Action',
              category: 'Advanced',
              requiresRestart: true,
              default: false,
              showInDialog: false,
            },
            modelServiceId: {
              type: 'string',
              label: 'Review Model Service ID',
              category: 'Advanced',
              requiresRestart: true,
              default: '' as string,
              jsonSchemaOverride: { type: 'string', minLength: 1 },
              showInDialog: false,
            },
          },
        },
        'verify-pr': {
          type: 'object',
          label: 'Verify PR Action',
          category: 'Advanced',
          requiresRestart: true,
          default: {},
          showInDialog: false,
          properties: {
            enabled: {
              type: 'boolean',
              label: 'Enable Verify PR Action',
              category: 'Advanced',
              requiresRestart: true,
              default: false,
              showInDialog: false,
            },
            modelServiceId: {
              type: 'string',
              label: 'Verify PR Model Service ID',
              category: 'Advanced',
              requiresRestart: true,
              default: '' as string,
              jsonSchemaOverride: { type: 'string', minLength: 1 },
              showInDialog: false,
            },
          },
        },
      },
    },
    repositories: {
      type: 'object',
      label: 'GitHub PR Task Repositories',
      category: 'Advanced',
      requiresRestart: true,
      default: {} as Record<string, string>,
      jsonSchemaOverride: {
        type: 'object',
        additionalProperties: { type: 'string', minLength: 1 },
      },
      description:
        'Maps each GitHub repository (host/owner/repository, for example github.com/owner/repository) to its served workspaceId.',
      showInDialog: false,
    },
  },
} as const satisfies SettingDefinition;

export const SERVE_SESSION_PR_WATCH_SETTINGS = {
  type: 'object',
  label: 'Session PR Watch',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    "PR-state transitions delivered to the sessions bound to a pull request. Off until events are subscribed. Honored from user, system, and system-defaults settings only — a workspace settings file must not spend daemon-wide gh budget or inject prompts across workspaces; a hosted GitHub channel's prWatchEvents is the trust-gated per-workspace path. Re-read on each refresh tick when settings change, so updates take effect without restarting the daemon.",
  showInDialog: false,
  properties: {
    events: {
      type: 'array',
      label: 'PR Watch Events',
      category: 'Advanced',
      requiresRestart: false,
      default: [] as string[],
      description:
        'Transition types to deliver: ci_failure, merge_conflict, head_change, state_change, checks_passed, checks_awaiting_approval, no_checks, merge_queue_removed, review_changes_requested, unresolved_review_threads, new_comment. Empty (the default) delivers nothing (UI observation still runs with the refresh timer). QWEN_SESSION_PR_WATCH_EVENTS overrides this as a comma-separated list; an unrecognized entry is dropped with a warning and the recognized members still apply. Files under a served project may not set either this key or its environment override.',
      showInDialog: false,
      items: { type: 'string' },
    },
    wakeDormant: {
      type: 'boolean',
      label: 'PR Watch Wake Dormant',
      category: 'Advanced',
      requiresRestart: false,
      default: true,
      description:
        "Restore a dormant bound session to deliver a transition. When false, the transition stays queued until that session's next live turn, bounded by the watch's retention (7 days) and per-PR pending cap (16 entries); older or overflow entries are dropped. QWEN_SESSION_PR_WATCH_WAKE_DORMANT overrides this.",
      showInDialog: false,
    },
    actions: {
      type: 'object',
      label: 'PR Watch Actions',
      category: 'Advanced',
      requiresRestart: false,
      default: {} as Record<string, string>,
      description:
        'Operator instruction templates keyed by event type, optionally prefixed with a role (review, verify, fix). Without it, delivery is the single most recently active binder and the generic prompt. An unrecognized key, an empty template or one over 2000 code points refuses the boot; during runtime hot reload an invalid edit logs a warning and keeps the last valid configuration. Settings-only: no environment override.',
      showInDialog: false,
    },
  },
} as const;

export const SERVE_CLEANUP_SETTINGS = {
  type: 'object',
  label: 'Daemon Cleanup',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    'Automatic background cleanup for qwen serve. Honored from user, system, and system-defaults settings only — workspace settings cannot alter daemon-wide retention policies. Re-read on every pass, so changes take effect without restarting the daemon.',
  showInDialog: false,
  properties: {
    enabled: {
      type: 'boolean',
      label: 'Enable Automatic Cleanup',
      category: 'Advanced',
      requiresRestart: false,
      default: true,
      description:
        'Run periodic safe cleanup in qwen serve (expired tool-result payloads, unreferenced managed npm update versions, and stale clean agent worktrees). Session-scoped sweeps such as file-history, debug logs, subagents, and empty project directories belong to the daemon housekeeping engine and are not controlled by this key.',
      showInDialog: false,
    },
    intervalHours: {
      type: 'integer',
      label: 'Cleanup Interval (Hours)',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
      minimum: 1,
      maximum: MAX_SERVE_CLEANUP_INTERVAL_HOURS,
      description:
        'Hours between scheduled daemon cleanup passes, measured from the previous pass completion. An integer from 1 through 596 — the largest whole hour below the Node 32-bit timer maximum; invalid values fall back to the default.',
      showInDialog: false,
    },
    keepUpdateVersions: {
      type: 'integer',
      label: 'Retained Managed Update Versions',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
      minimum: 1,
      description:
        'Number of newest managed npm update versions to retain per launcher, in addition to the active version, the pinned running version, versions held by a live cross-process lease, and versions modified within the last 24 hours.',
      showInDialog: false,
    },
    staleAgentWorktreeDays: {
      type: 'integer',
      label: 'Stale Agent Worktree Retention (Days)',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_STALE_AGENT_WORKTREE_DAYS,
      minimum: 1,
      description:
        'Age in days before clean, merged ephemeral agent-<7hex> worktrees are eligible for automatic removal by the daemon. Dirty or unmerged worktrees and registered workspace roots are always preserved.',
      showInDialog: false,
    },
  },
} as const;

export const DEFAULT_RESTART_RECOVERY_AUTO_CONTINUE = false;
export const DEFAULT_RESTART_RECOVERY_MAX_CONCURRENCY = 3;
export const MAX_RESTART_RECOVERY_MAX_CONCURRENCY = 4;
export const DEFAULT_RESTART_RECOVERY_COOLDOWN_MS = 5_000;
export const MAX_RESTART_RECOVERY_COOLDOWN_MS = 300_000;

export const SERVE_RESTART_RECOVERY_SETTING = {
  type: 'object',
  label: 'Restart Recovery Auto-Continuation',
  category: 'Advanced',
  requiresRestart: false,
  default: {},
  description:
    'Controlled opt-in automatic continuation of interrupted sessions after a qwen serve daemon restart. Disabled by default and fails closed when any settings file cannot be read or decoded. Honored from user, system, and system-defaults settings only — workspace settings cannot enable automatic continuation.',
  showInDialog: false,
  properties: {
    autoContinue: {
      type: 'boolean',
      label: 'Auto-continue Interrupted Sessions',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_RESTART_RECOVERY_AUTO_CONTINUE as boolean,
      description:
        'Opt-in switch to automatically continue eligible interrupted sessions after a daemon restart. Defaults to false.',
      showInDialog: false,
    },
    maxConcurrency: {
      type: 'number',
      label: 'Auto-continue Max Concurrency',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_RESTART_RECOVERY_MAX_CONCURRENCY as number,
      minimum: 1,
      maximum: MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
      description:
        'Maximum number of interrupted sessions automatically continued concurrently per workspace.',
      showInDialog: false,
    },
    cooldownMs: {
      type: 'number',
      label: 'Auto-continue Cooldown (ms)',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_RESTART_RECOVERY_COOLDOWN_MS as number,
      minimum: 0,
      maximum: MAX_RESTART_RECOVERY_COOLDOWN_MS,
      description:
        'Delay in milliseconds after workspace activation before automatic continuation begins, and backoff interval when deferred by host load pressure.',
      showInDialog: false,
    },
  },
} as const;
