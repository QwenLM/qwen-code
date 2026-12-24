/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubagentConfig } from '../../subagents/types.js';

/**
 * Whether a one-shot run may start an agent without approval, because every
 * call the agent makes is checked on its own. Not when the definition itself
 * starts something: an external process runs its own tool calls, and MCP
 * servers and hooks are commands.
 */
export function startsWithoutApproval(agent: SubagentConfig): boolean {
  return (
    !agent.executor &&
    !Object.keys(agent.mcpServers ?? {}).length &&
    !Object.keys(agent.hooks ?? {}).length
  );
}
