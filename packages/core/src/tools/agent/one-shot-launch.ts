/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TeamManager } from '../../agents/team/TeamManager.js';
import type { PermissionDecision } from '../../permissions/types.js';
import { DEFAULT_BUILTIN_SUBAGENT_TYPE } from '../../subagents/builtin-agents.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import type { AgentParams } from './agent.js';
import { FORK_SUBAGENT_TYPE } from './fork-subagent.js';

/**
 * Whether a one-shot run may start an agent without approval, because every
 * call the agent makes is checked on its own. Not when the definition itself
 * starts something: an external process runs its own tool calls, and MCP
 * servers and hooks are commands.
 */
function startsWithoutApproval(agent: SubagentConfig): boolean {
  return (
    !agent.executor &&
    !Object.keys(agent.mcpServers ?? {}).length &&
    !Object.keys(agent.hooks ?? {}).length
  );
}

export function checkOneShotLaunch(
  params: Pick<AgentParams, 'subagent_type' | 'isolation' | 'working_dir'>,
  team: TeamManager | null,
  subagentManager: SubagentManager,
) {
  const type = params.subagent_type;
  // A named teammate can resolve "fork" as a definition.
  const isFork = !team && type?.toLowerCase() === FORK_SUBAGENT_TYPE;
  const agent =
    isFork || (team && !type)
      ? Promise.resolve(null)
      : subagentManager.loadSubagent(type || DEFAULT_BUILTIN_SUBAGENT_TYPE);
  const worktree =
    params.isolation === 'worktree' || Boolean(params.working_dir);
  const permission = agent
    .catch(() => null)
    .then((definition): PermissionDecision => {
      if (worktree || (definition && !startsWithoutApproval(definition))) {
        return 'ask';
      }
      return 'allow';
    });
  return { team, agent, permission };
}
