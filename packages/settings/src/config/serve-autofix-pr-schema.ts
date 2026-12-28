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
    audit: {
      type: 'object',
      label: 'Post-Fix Audit Pipeline',
      category: 'Advanced',
      requiresRestart: true,
      default: {},
      description:
        'Post-fix multi-round open-ended and adversarial code audit settings for Watch and Fix pull requests. Configured in user or system settings; repository workspace overrides are ignored for trust safety.',
      showInDialog: false,
      properties: {
        enabled: {
          type: 'boolean',
          label: 'Enable Post-Fix Audit Pipeline',
          category: 'Advanced',
          requiresRestart: true,
          default: false,
          description:
            'When true (together with centralDriver), run isolated read-only multi-round open-ended and adversarial audits after a fix pushes a new head SHA. Defaults to false.',
          showInDialog: false,
        },
        modelServiceId: {
          type: 'string',
          label: 'Audit Model Service ID',
          category: 'Advanced',
          requiresRestart: true,
          default: '' as string,
          description:
            'Preferred ACP modelServiceId for read-only audit sessions (for example "<model>(<provider>)" or a bare model ID). Leave empty to use the workspace default model.',
          showInDialog: false,
        },
        fallbackModelServiceIds: {
          type: 'array',
          label: 'Fallback Audit Model Service IDs',
          category: 'Advanced',
          requiresRestart: true,
          default: [] as string[],
          items: {
            type: 'string',
          },
          jsonSchemaOverride: {
            type: 'array',
            items: {
              type: 'string',
              maxLength: 256,
            },
            maxItems: 8,
            default: [],
          },
          description:
            'Ordered fallback ACP modelServiceIds (up to 8) tried when the primary audit model hits HTTP 403 quota exhaustion, HTTP 429 rate limiting, or is not registered.',
          showInDialog: false,
        },
        reasoningEffort: {
          type: 'enum',
          label: 'Audit Reasoning Effort',
          category: 'Advanced',
          requiresRestart: true,
          default: 'max',
          description:
            'Explicit reasoning effort applied to read-only audit sessions via startupConfig. Defaults to "max".',
          showInDialog: false,
          options: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra High' },
            { value: 'max', label: 'Max' },
            { value: 'default', label: 'Default' },
            { value: 'none', label: 'None' },
          ],
        },
        openEndedCleanRounds: {
          type: 'integer',
          label: 'Open-Ended Clean Rounds',
          category: 'Advanced',
          requiresRestart: true,
          default: 2 as number,
          minimum: 1,
          maximum: 5,
          description:
            'Number of consecutive clean Stage 1 open-ended blind audit rounds required before entering Stage 2 adversarial audit (integer 1-5, default 2).',
          showInDialog: false,
        },
        maxAuditRounds: {
          type: 'integer',
          label: 'Max Audit Rounds',
          category: 'Advanced',
          requiresRestart: true,
          default: 5 as number,
          minimum: 1,
          maximum: 10,
          description:
            'Maximum total audit rounds for one fix-audit cycle before escalating to needs_human (integer 1-10, default 5).',
          showInDialog: false,
        },
        adversarial: {
          type: 'boolean',
          label: 'Enable Stage 2 Adversarial Audit',
          category: 'Advanced',
          requiresRestart: true,
          default: true,
          description:
            'When true, run a Stage 2 adversarial red-team audit round after Stage 1 achieves the required consecutive clean rounds. Defaults to true.',
          showInDialog: false,
        },
        maxConcurrentAudits: {
          type: 'integer',
          label: 'Max Concurrent Audits',
          category: 'Advanced',
          requiresRestart: true,
          default: 2 as number,
          minimum: 1,
          maximum: 8,
          description:
            'Maximum number of concurrent read-only audit sessions running across all watched PRs (integer 1-8, default 2).',
          showInDialog: false,
        },
        auditTimeoutMs: {
          type: 'integer',
          label: 'Audit Round Timeout (ms)',
          category: 'Advanced',
          requiresRestart: true,
          default: 900_000 as number,
          minimum: 60_000,
          maximum: 3_600_000,
          description:
            'Maximum wall-clock duration in milliseconds for a single audit session round (integer 60000-3600000, default 900000).',
          showInDialog: false,
        },
      },
    },
    repair: {
      type: 'object',
      label: 'PR Repair Model Pool',
      category: 'Advanced',
      requiresRestart: true,
      default: {},
      description:
        'Repair model pool with multi-channel failover, cooldowns, and automatic escalation after consecutive PR repair failures. Configured in user or system settings; repository workspace overrides are ignored for trust safety.',
      showInDialog: false,
      properties: {
        modelServiceId: {
          type: 'string',
          label: 'Repair Model Service ID',
          category: 'Advanced',
          requiresRestart: true,
          default: '' as string,
          description:
            'Preferred ACP modelServiceId for PR repair rounds (for example "<model>(<provider>)" or a bare model ID). Leave empty to keep the session current model.',
          showInDialog: false,
        },
        fallbackModelServiceIds: {
          type: 'array',
          label: 'Fallback Repair Model Service IDs',
          category: 'Advanced',
          requiresRestart: true,
          default: [] as string[],
          items: {
            type: 'string',
          },
          jsonSchemaOverride: {
            type: 'array',
            items: {
              type: 'string',
              maxLength: 256,
            },
            maxItems: 8,
            default: [],
          },
          description:
            'Ordered fallback ACP modelServiceIds (up to 8) tried when a repair channel hits HTTP 403 quota exhaustion, HTTP 429 rate limiting, transient 5xx/overload errors, or is not registered.',
          showInDialog: false,
        },
        escalationModelServiceId: {
          type: 'string',
          label: 'Escalation Repair Model Service ID',
          category: 'Advanced',
          requiresRestart: true,
          default: '' as string,
          description:
            'Optional stronger ACP modelServiceId automatically prioritized after consecutive failed repair rounds for a pull request.',
          showInDialog: false,
        },
        escalateAfterConsecutiveFailures: {
          type: 'integer',
          label: 'Escalate After Consecutive Failures',
          category: 'Advanced',
          requiresRestart: true,
          default: 2 as number,
          minimum: 1,
          maximum: 10,
          description:
            'Number of consecutive failed repair rounds for a pull request before automatically escalating to escalationModelServiceId (integer 1-10, default 2).',
          showInDialog: false,
        },
        cooldownMs: {
          type: 'integer',
          label: 'Repair Channel Cooldown (ms)',
          category: 'Advanced',
          requiresRestart: true,
          default: 120_000 as number,
          minimum: 5_000,
          maximum: 3_600_000,
          description:
            'Cooldown duration in milliseconds after a repair model channel hits a failover-eligible error (integer 5000-3600000, default 120000).',
          showInDialog: false,
        },
      },
    },
  },
} as const satisfies SettingDefinition;
