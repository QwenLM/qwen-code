/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_DISK_PRESSURE_CRITICAL_FREE_GB,
  DEFAULT_DISK_PRESSURE_CRITICAL_USED_PERCENT,
  DEFAULT_DISK_PRESSURE_HARD_FREE_GB,
  DEFAULT_DISK_PRESSURE_HARD_USED_PERCENT,
  DEFAULT_DISK_PRESSURE_SOFT_FREE_GB,
  DEFAULT_DISK_PRESSURE_SOFT_USED_PERCENT,
  DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
  DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
  DEFAULT_STALE_AGENT_WORKTREE_DAYS,
} from '@qwen-code/serve/support/config/serve-cleanup-defaults.js';

export const SERVE_SESSION_PR_WATCH_SETTINGS = {
  type: 'object',
  label: 'Session PR Watch',
  category: 'Advanced',
  requiresRestart: true,
  default: {},
  description:
    "PR-state transitions delivered to the sessions bound to a pull request. Off until events are subscribed. Honored from user, system, and system-defaults settings only — a workspace settings file must not spend daemon-wide gh budget or inject prompts across workspaces; a hosted GitHub channel's prWatchEvents is the trust-gated per-workspace path.",
  showInDialog: false,
  properties: {
    events: {
      type: 'array',
      label: 'PR Watch Events',
      category: 'Advanced',
      requiresRestart: true,
      default: [] as string[],
      description:
        'Transition types to deliver: ci_failure, merge_conflict, head_change, state_change. Empty (the default) delivers nothing (UI observation still runs with the refresh timer). QWEN_SESSION_PR_WATCH_EVENTS overrides this as a comma-separated list; an unrecognized entry is dropped with a warning and the recognized members still apply. Files under a served project may not set either this key or its environment override.',
      showInDialog: false,
      items: { type: 'string' },
    },
    wakeDormant: {
      type: 'boolean',
      label: 'PR Watch Wake Dormant',
      category: 'Advanced',
      requiresRestart: true,
      default: true,
      description:
        "Restore a dormant bound session to deliver a transition. When false, the transition stays queued until that session's next live turn, bounded by the watch's retention (7 days) and per-PR pending cap (16 entries); older or overflow entries are dropped. QWEN_SESSION_PR_WATCH_WAKE_DORMANT overrides this.",
      showInDialog: false,
    },
    actions: {
      type: 'object',
      label: 'PR Watch Actions',
      category: 'Advanced',
      requiresRestart: true,
      default: {} as Record<string, string>,
      description:
        'Operator instruction templates keyed by event type, optionally prefixed with a role (review, verify, fix). Without it, delivery is the single most recently active binder and the generic prompt. An unrecognized key, an empty template or one over 2000 code points refuses the boot. Settings-only: no environment override.',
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
    'Automatic background housekeeping and disk-pressure thresholds for qwen serve. Honored from user, system, and system-defaults settings only — workspace settings cannot alter daemon-wide retention policies.',
  showInDialog: false,
  properties: {
    enabled: {
      type: 'boolean',
      label: 'Enable Automatic Cleanup',
      category: 'Advanced',
      requiresRestart: false,
      default: true,
      description:
        'Run periodic safe housekeeping in qwen serve (empty project dirs, expired file-history/debug/subagent/tool-result artifacts, old managed npm update versions, and stale clean agent worktrees).',
      showInDialog: false,
    },
    intervalHours: {
      type: 'number',
      label: 'Cleanup Interval (Hours)',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
      minimum: 1,
      description:
        'Hours between scheduled daemon housekeeping passes (minimum 1).',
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
        'Number of newest managed npm update versions to retain per launcher in addition to the active and pinned versions.',
      showInDialog: false,
    },
    staleAgentWorktreeDays: {
      type: 'number',
      label: 'Stale Agent Worktree Retention (Days)',
      category: 'Advanced',
      requiresRestart: false,
      default: DEFAULT_STALE_AGENT_WORKTREE_DAYS,
      minimum: 1,
      description:
        'Age in days before clean, merged ephemeral agent-<7hex> worktrees are eligible for automatic removal by the daemon.',
      showInDialog: false,
    },
    diskPressure: {
      type: 'object',
      label: 'Disk Pressure Thresholds',
      category: 'Advanced',
      requiresRestart: false,
      default: {},
      description:
        'Thresholds that classify filesystem pressure for /daemon/status and early housekeeping triggers.',
      showInDialog: false,
      properties: {
        softUsedPercent: {
          type: 'number',
          label: 'Soft Disk Pressure Used (%)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_SOFT_USED_PERCENT,
          minimum: 50,
          maximum: 99,
          description:
            'Filesystem space usage percentage that raises soft disk pressure.',
          showInDialog: false,
        },
        hardUsedPercent: {
          type: 'number',
          label: 'Hard Disk Pressure Used (%)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_HARD_USED_PERCENT,
          minimum: 55,
          maximum: 99,
          description:
            'Filesystem space usage percentage that raises hard disk pressure.',
          showInDialog: false,
        },
        criticalUsedPercent: {
          type: 'number',
          label: 'Critical Disk Pressure Used (%)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_CRITICAL_USED_PERCENT,
          minimum: 60,
          maximum: 99,
          description:
            'Filesystem space usage percentage that raises critical disk pressure.',
          showInDialog: false,
        },
        softFreeGb: {
          type: 'number',
          label: 'Soft Disk Pressure Free Floor (GiB)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_SOFT_FREE_GB,
          minimum: 0,
          description:
            'Free space floor in GiB for soft disk pressure on volumes larger than twice this floor (0 disables the absolute floor).',
          showInDialog: false,
        },
        hardFreeGb: {
          type: 'number',
          label: 'Hard Disk Pressure Free Floor (GiB)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_HARD_FREE_GB,
          minimum: 0,
          description:
            'Free space floor in GiB for hard disk pressure on volumes larger than twice this floor (0 disables the absolute floor).',
          showInDialog: false,
        },
        criticalFreeGb: {
          type: 'number',
          label: 'Critical Disk Pressure Free Floor (GiB)',
          category: 'Advanced',
          requiresRestart: false,
          default: DEFAULT_DISK_PRESSURE_CRITICAL_FREE_GB,
          minimum: 0,
          description:
            'Free space floor in GiB for critical disk pressure on volumes larger than twice this floor (0 disables the absolute floor).',
          showInDialog: false,
        },
      },
    },
  },
} as const;
