/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MergeStrategy } from '../utils/deepMerge.js';

// The `serve` section of SETTINGS_SCHEMA, extracted so the section can grow
// without pushing settingsSchema.ts past its size-ratchet pin.
export const SERVE_SETTINGS = {
  type: 'object',
  label: 'Serve',
  category: 'Advanced',
  requiresRestart: true,
  default: {},
  description: 'Persistent qwen serve settings.',
  showInDialog: false,
  mergeStrategy: MergeStrategy.SHALLOW_MERGE,
  properties: {
    channels: {
      type: 'array',
      label: 'Startup Channels',
      category: 'Advanced',
      requiresRestart: true,
      default: [] as string[],
      description:
        'Messaging channels to start automatically when the daemon boots.',
      showInDialog: false,
      items: { type: 'string' },
    },
    tokenQr: {
      type: 'boolean',
      label: 'Token QR',
      category: 'Advanced',
      requiresRestart: true,
      default: false,
      description:
        "Print the token-bearing QR even when stdout is captured and the bearer is an operator-supplied (stable) token. Honored from user, system, and system-defaults settings only — a workspace settings file must not be able to push the operator's credential into logs; qwen serve --no-token-qr suppresses the QR for that run. Same effect as qwen serve --token-qr.",
      showInDialog: false,
    },
    maxSessions: {
      type: 'integer',
      label: 'Max Sessions',
      category: 'Advanced',
      requiresRestart: true,
      default: 32,
      minimum: 0,
      description:
        'Per-workspace cap on concurrent live sessions. New spawn requests beyond this return 503; attaching to an existing session still works. Set to 0 to disable. Honored from user, system, and system-defaults settings only — a workspace settings file must not raise a daemon-wide resource cap; qwen serve --max-sessions wins when passed.',
      showInDialog: false,
    },
    maxConcurrentSubSessionsPerCaller: {
      type: 'integer',
      label: 'Max Concurrent Sub-Sessions Per Caller',
      category: 'Advanced',
      requiresRestart: true,
      default: 16,
      minimum: 1,
      description:
        'Per-session ceiling on concurrent in-flight sub-sessions spawned via the create_sub_session tool.',
      showInDialog: false,
    },
    maxConcurrentSubSessionsTotal: {
      type: 'integer',
      label: 'Max Concurrent Sub-Sessions Total',
      category: 'Advanced',
      requiresRestart: true,
      default: 24,
      minimum: 1,
      maximum: 1024,
      description:
        'Workspace-wide ceiling on concurrent in-flight sub-sessions across all callers, including sessions in other workspaces that start sub-sessions in this one.',
      showInDialog: false,
    },
    sessionPrWatch: {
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
    },
    subSessionCompletionTtlHours: {
      type: 'integer',
      label: 'Sub-Session Completion TTL (Hours)',
      category: 'Advanced',
      requiresRestart: true,
      default: 0,
      minimum: 0,
      description:
        "Optional auto-cleanup of completed sub-sessions: how long a sub-session finished with a clean turn end stays in the session roster before the daemon removes it (live entry, persisted transcript, and attachment bytes, making it not continuable). The default 0 keeps completed sub-sessions forever. A positive value applies retroactively at the first sweep: sub-sessions that survived a daemon restart and are already past the TTL are removed then, with no dry run. A revived sub-session (a new prompt after completion) restarts the TTL from its latest activity; running sub-sessions are never removed, and sub-sessions that failed or were cancelled keep their transcripts. Honored from user, system, and system-defaults settings only — a workspace settings file must not decide how long its users' persisted session data survives.",
      showInDialog: false,
    },
  },
} as const;
