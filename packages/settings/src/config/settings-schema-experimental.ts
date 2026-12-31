/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AGENT_LOOP_EXPERIMENTAL_SETTINGS } from './settings-schema-agent-loop.js';

/** Experimental settings declared outside `settingsSchema.ts`. */
export const EXPERIMENTAL_FEATURE_SETTINGS = {
  ...AGENT_LOOP_EXPERIMENTAL_SETTINGS,
  goalStages: {
    type: 'boolean' as const,
    label: 'Goal Stages Workflow',
    category: 'Experimental',
    requiresRestart: true,
    default: false,
    description:
      'Enable persistent session-scoped stage tracking (task_create/task_update/task_list) for long-running Goals and surface stage progress, summaries, deliverables, and continuation controls in the Web Shell Workflow panel. Disabled by default; coexists with experimental.sessionWorkflow. Applies to new Web Shell sessions immediately; running sessions and the CLI need a restart.',
    showInDialog: true,
  },
  swarm: {
    type: 'boolean' as const,
    label: 'Swarm',
    category: 'Experimental',
    requiresRestart: false,
    default: false,
    description:
      'Enable daemon-managed Swarm multi-session orchestration (/swarm) and the Swarm panel in Web Shell. Disabled by default; takes effect immediately without restarting.',
    showInDialog: true,
  },
  swarmKvCacheWarming: {
    type: 'object' as const,
    label: 'Swarm Coordinator KV-Cache Warming',
    category: 'Experimental',
    requiresRestart: false,
    default: {},
    description:
      'Opt-in periodic KV-cache prefix warming for parked Swarm coordinators while workers are active and coordinator context exceeds the configured token threshold. Disabled by default; takes effect on new Swarm activations.',
    showInDialog: false,
    properties: {
      enabled: {
        type: 'boolean' as const,
        label: 'Enable Swarm KV-Cache Warming',
        category: 'Experimental',
        requiresRestart: false,
        default: false,
        description:
          'Enable periodic KV-cache warming probes for parked Swarm coordinators while workers remain active.',
        showInDialog: false,
      },
      intervalMs: {
        type: 'number' as const,
        label: 'Swarm KV-Cache Warming Interval (ms)',
        category: 'Experimental',
        requiresRestart: false,
        default: 240_000,
        description:
          'Interval in milliseconds between KV-cache warming probes for a parked coordinator (default 240000 ms).',
        showInDialog: false,
        jsonSchemaOverride: {
          type: 'number',
          minimum: 1000,
          maximum: 3600000,
          default: 240000,
        },
      },
      minContextTokens: {
        type: 'number' as const,
        label: 'Swarm KV-Cache Warming Min Context Tokens',
        category: 'Experimental',
        requiresRestart: false,
        default: 32_000,
        description:
          'Minimum parked coordinator context tokens required before KV-cache warming runs (default 32000 tokens).',
        showInDialog: false,
        jsonSchemaOverride: {
          type: 'number',
          minimum: 0,
          default: 32000,
        },
      },
    },
  },
  swarmDreamConsolidation: {
    type: 'object' as const,
    label: 'Swarm Offline Dream Consolidation',
    category: 'Experimental',
    requiresRestart: false,
    default: {},
    description:
      'Opt-in post-Swarm asynchronous Dream consolidation that distills verified Swarm findings into Git team memory (.qwen/team-memory/) inside an isolated Git worktree and merges back with --ff-only. Requires experimental.swarm and memory.enableTeamMemory. Disabled by default.',
    showInDialog: false,
    properties: {
      enabled: {
        type: 'boolean' as const,
        label: 'Enable Swarm Dream Consolidation',
        category: 'Experimental',
        requiresRestart: false,
        default: false,
        description:
          'Automatically run asynchronous post-Swarm Dream consolidation into team memory when a Swarm stops.',
        showInDialog: false,
      },
      maxEntries: {
        type: 'number' as const,
        label: 'Swarm Dream Consolidation Max Entries',
        category: 'Experimental',
        requiresRestart: false,
        default: 20,
        description:
          'Maximum number of distilled memory entries written per Swarm consolidation run (default 20).',
        showInDialog: false,
        jsonSchemaOverride: {
          type: 'number',
          minimum: 1,
          maximum: 50,
          default: 20,
        },
      },
    },
  },
  mcpEvents: {
    type: 'boolean' as const,
    label: 'MCP Events',
    category: 'Experimental',
    requiresRestart: true,
    default: false,
    description:
      'Let the model subscribe to events from MCP servers (SEP-3415) in the interactive terminal UI and in ACP sessions (daemon, Web Shell, IDE). Each subscription needs your approval, and arriving events start a turn. Needs a server connected with the 2026-07-28 protocol ("versionNegotiation": "auto").',
    showInDialog: false,
  },
};
