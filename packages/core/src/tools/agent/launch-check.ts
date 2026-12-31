/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TeamManager } from '../../agents/team/TeamManager.js';
import type { Config } from '../../config/config.js';
import { DEFAULT_BUILTIN_SUBAGENT_TYPE } from '../../subagents/builtin-agents.js';
import { resolveAgentExecutionBackend } from '../../subagents/execution-backend.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { ToolNames } from '../tool-names.js';
import type { AgentParams } from './agent.js';
import { FORK_SUBAGENT_TYPE } from './fork-subagent.js';

// Explore inherits Plan. Its shell, skill and network calls still pass
// through their own permission checks. Review any new tool before adding it.
const PLAN_EXPLORE_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.SHELL,
  ToolNames.WEB_FETCH,
  ToolNames.SKILL,
  ToolNames.LSP,
]);

export function isPlanExploreAgent(
  config: Config,
  agent: SubagentConfig,
): boolean {
  return (
    agent.level === 'builtin' &&
    agent.isBuiltin === true &&
    agent.name === 'Explore' &&
    agent.approvalMode === undefined &&
    resolveAgentExecutionBackend(config, agent) === undefined &&
    !!agent.tools?.length &&
    agent.tools.every((tool) => PLAN_EXPLORE_TOOLS.has(tool))
  );
}

/**
 * What a launch does besides the calls of the agent, which are checked on
 * their own: an external process runs its own tool calls, MCP servers and
 * hooks are commands, and a worktree is another place to work in.
 */
function describeEffects(
  params: Pick<AgentParams, 'isolation' | 'working_dir'>,
  agent: SubagentConfig | null,
): string[] {
  const programs = [
    ...(agent?.executor ? ['an external executor'] : []),
    ...(Object.keys(agent?.mcpServers ?? {}).length ? ['MCP servers'] : []),
    ...(Object.keys(agent?.hooks ?? {}).length ? ['hooks'] : []),
  ];
  return [
    ...(programs.length ? [`This agent starts ${programs.join(', ')}.`] : []),
    ...(params.isolation === 'worktree' ? ['It creates a Git worktree.'] : []),
    ...(params.working_dir
      ? [`It works in the Git worktree ${params.working_dir}.`]
      : []),
  ];
}

export function checkLaunch(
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
  const effects = agent
    .catch(() => null)
    .then((definition) => describeEffects(params, definition));
  return { team, agent, effects };
}
