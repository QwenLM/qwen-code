/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AGENT_LOOP_EXPERIMENTAL_SETTINGS } from './settings-schema-agent-loop.js';

/** Experimental settings declared outside `settingsSchema.ts`. */
export const EXPERIMENTAL_FEATURE_SETTINGS = {
  ...AGENT_LOOP_EXPERIMENTAL_SETTINGS,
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
