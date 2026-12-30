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
