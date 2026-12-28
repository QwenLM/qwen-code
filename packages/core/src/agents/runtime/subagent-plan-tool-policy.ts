/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from '../../tools/tool-names.js';
import { matchesToolPattern } from '../../permissions/rule-parser.js';
import type { ToolResult } from '../../tools/tools.js';
import type { ToolConfig } from './agent-types.js';
import { ApprovalMode } from '../../config/approval-mode.js';
import type { Config } from '../../config/config.js';
import { getTeammateContext, isTeammate } from '../team/identity.js';
import {
  getCurrentAgentId,
  isTopLevelSession,
  spawnBlockReason,
} from './agent-context.js';

export const SUBAGENT_PLAN_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.EXIT_PLAN_MODE,
]);

/**
 * Tools that must never be available to non-team subagents (including
 * forked agents spawned via the Agent tool). Moved here (from agent-core)
 * so the tool_call bridge (tools/tool-call.ts) can enforce the same
 * exclusion without a circular import (agent-core imports coreToolScheduler,
 * which imports tool-call).
 * - AgentTool is depth-gated rather than unconditionally excluded:
 *   `isExcluded()` in `prepareTools()` re-admits it while
 *   `canSpawnNestedAgent()` permits another nesting level, and consults
 *   this set only for every other tool. The entry here remains the
 *   fail-closed floor for consumers of the raw set.
 * - Cron tools are session-scoped and should only run from the main session.
 * - TaskStop and SendMessage are parent-side control-plane tools for managing
 *   background subagents; subagents have no agent IDs to manage natively, so
 *   exposing them only widens the surface for cross-agent interference if an
 *   ID leaks via prompt or transcript.
 * - Team management (team_create/team_delete) and task coordination
 *   (task_create/task_update/task_list) are leader/teammate tools. A
 *   non-team Agent subagent has no teammate identity, so isTeammate()
 *   returns false and these tools would treat it as the leader — letting
 *   it delete or rewrite the active team.
 * - Plan lifecycle tools are owned by the caller/main session. A subagent
 *   should return its plan to the caller instead of entering or exiting mode.
 * - Todo state is also parent-owned because subagents share the session's
 *   persisted Todo sidecar.
 */
export const EXCLUDED_TOOLS_FOR_SUBAGENTS: ReadonlySet<string> = new Set([
  ToolNames.AGENT,
  ToolNames.ASK_USER_QUESTION_ASYNC,
  ToolNames.WAIT_FOR_USER_INPUT,
  ToolNames.CRON_CREATE,
  ToolNames.CRON_LIST,
  ToolNames.CRON_DELETE,
  ToolNames.AUTOFIX_PR,
  ToolNames.AUTOFIX_CI,
  ToolNames.LIST_AGENTS,
  ToolNames.TASK_STOP,
  ToolNames.SEND_MESSAGE,
  ToolNames.TEAM_CREATE,
  ToolNames.TEAM_DELETE,
  ToolNames.TEAM_PLAN_APPROVAL,
  ToolNames.REQUEST_SHUTDOWN,
  ToolNames.TASK_CREATE,
  ToolNames.TASK_UPDATE,
  ToolNames.TASK_LIST,
  ToolNames.TODO_WRITE,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // Worktree management belongs to the parent session — a subagent must
  // never enter or exit the user's worktree state independently.
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  // V1 session artifacts and sources are owned by the parent daemon session.
  ToolNames.ARTIFACT,
  ToolNames.RECORD_ARTIFACT,
  ToolNames.RECORD_SOURCE,
  // FIX-8 (SEC-I1): WORKFLOW is excluded to prevent unbounded recursive
  // fan-out: a subagent spawned by Workflow that calls Workflow would create
  // O(k^n) subagents.
  ToolNames.WORKFLOW,
  // Recall state and shared memory writes belong to the parent session.
  ToolNames.SEARCH_MEMORY,
  ToolNames.MANAGE_MEMORY,
  // Reports the BASE session's numbers through deriveConfig's prototype
  // chain — a subagent would read the parent's context, not its own
  // (#17320 F1). The full fix (per-turn chat handle) is a follow-up.
  ToolNames.GET_CONTEXT_REMAINING,
  // Event subscriptions wake the main session, and reading consumes its
  // unread events.
  ToolNames.MCP_EVENTS,
  ToolNames.SUBSCRIBE_MCP_EVENT,
]);

/**
 * Whether an agent running with `toolConfig` is declared the Skill tool.
 *
 * Mirrors the *Direct-mode* declaration filter `AgentCore.prepareTools()`
 * applies to the Skill tool, so it answers from the `ToolConfig` alone and
 * does not re-run it. A filter added there propagates here only by hand.
 *
 * Shared by `AgentCore.willHaveSkillTool()` (whether the agent is shown the
 * `<available_skills>` listing) and `SubagentManager.createAgentHeadless()`
 * (whether the agent's Config holds a `SkillManager`, which decides whether a
 * bundled reference reaches it as a pointer or inline). One predicate, so the
 * listing and the pointer cannot disagree about whether a skill can actually
 * be loaded — the disagreement #12424 reports.
 *
 * Tool mode is an input; registry state deliberately is not. A
 * `permissions.deny` or `excludeTools` entry is a registry property, and
 * `resolveBundledReferenceRoute` answers the route from it. The per-agent
 * policy is the one input that resolver cannot see (#12424).
 *
 * Of the two `ToolMode.CodeModeOnly` arms, this predicate covers the `exec`
 * gateway: `prepareTools()` additionally admits every `code-mode-callable`
 * registry tool when the configured names include `exec`
 * (`inheritsCodeModeBindings`, `agent-core.ts`), and `getToolExposure(SKILL)`
 * is `code-mode-callable` because SKILL is in neither `HIDDEN_TOOLS` nor
 * `DIRECT_ONLY_TOOLS`. So an agent whose finite list names `exec` but not
 * `skill` reaches the Skill tool, and callers must pass the mode — with it
 * omitted this answers `false` for that shape, which would withhold the manager
 * and, through the `config.ts` registration guard, the Skill tool itself.
 *
 * The `exec` arm also holds when a `tools.eager` allowlist demotes `skill`:
 * `prepareTools()` keeps eager-demoted tools in the code-mode allowlist
 * (#12898), where they stay callable and discoverable through `ALL_TOOLS`,
 * so the pointer this answer leads to can be followed (#12809).
 *
 * Matching is exact, as `prepareTools()`'s is: `SubagentManager` resolves
 * configured names to canonical tool names before they reach a `ToolConfig`.
 *
 * Where this cannot tell, it answers true. A wrong `true` costs a pointer the
 * agent cannot follow at the `SubagentManager` call site, and at
 * `AgentCore.willHaveSkillTool()` additionally an `<available_skills>` block in
 * the cached prompt prefix listing skills the agent cannot load; a wrong `false`
 * takes skills away from an agent that could load them.
 */
export function toolConfigAllowsSkill(
  toolConfig: ToolConfig | undefined,
  codeModeOnly = false,
): boolean {
  if (EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.SKILL)) {
    return false;
  }
  // No per-agent config inherits the whole registry.
  if (!toolConfig) {
    return true;
  }
  if (matchesAgentToolBlocklist(toolConfig.disallowedTools, ToolNames.SKILL)) {
    return false;
  }
  const names = toolConfig.tools.filter(
    (tool): tool is string => typeof tool === 'string',
  );
  // Only a wildcard inherits the registry, exactly as `prepareTools()` does.
  // Neither an explicit empty list (the documented deny-all contract) nor a
  // list holding only inline declarations inherits: both take the explicit
  // branch there, which declares no registry tool.
  const inheritsRegistry = names.includes('*');
  // Under CodeModeOnly, naming `exec` inherits every code-mode-callable
  // binding (`prepareTools()`), and `skill` is one of them.
  const reachesThroughExec = codeModeOnly && names.includes(ToolNames.EXEC);
  return (
    inheritsRegistry || names.includes(ToolNames.SKILL) || reachesThroughExec
  );
}

/**
 * Tools excluded from teammates. Teammates need send_message and the
 * task_* coordination tools to do their job, but they must not be able
 * to create or destroy the team itself — only the leader can do that.
 * Plan lifecycle tools remain caller-owned for teammates too.
 */
export const EXCLUDED_TOOLS_FOR_TEAMMATES: ReadonlySet<string> = new Set([
  ToolNames.AGENT,
  ToolNames.ASK_USER_QUESTION_ASYNC,
  ToolNames.WAIT_FOR_USER_INPUT,
  ToolNames.CRON_CREATE,
  ToolNames.CRON_LIST,
  ToolNames.CRON_DELETE,
  ToolNames.AUTOFIX_PR,
  ToolNames.AUTOFIX_CI,
  ToolNames.LIST_AGENTS,
  ToolNames.TASK_STOP,
  ToolNames.TEAM_CREATE,
  ToolNames.TEAM_DELETE,
  ToolNames.TEAM_PLAN_APPROVAL,
  ToolNames.REQUEST_SHUTDOWN,
  ToolNames.TODO_WRITE,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // Worktree management belongs to the parent session.
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  ToolNames.RECORD_SOURCE,
  // Same recursion guard as EXCLUDED_TOOLS_FOR_SUBAGENTS: the teammate
  // identity propagates through AsyncLocalStorage into anything it
  // spawns, so prepareTools() would keep choosing THIS exclusion set
  // for nested agents — without WORKFLOW here, a teammate-launched
  // workflow re-arms the O(k^n) fan-out the subagent set prevents.
  ToolNames.WORKFLOW,
  // Teammates also share the leader's memory state.
  ToolNames.SEARCH_MEMORY,
  ToolNames.MANAGE_MEMORY,
  // Same base-session hazard as the subagent set: the tool reports the
  // leader's chat through the deriveConfig prototype chain (#17320 R6-1).
  ToolNames.GET_CONTEXT_REMAINING,
  // Event subscriptions belong to the leader's session.
  ToolNames.MCP_EVENTS,
  ToolNames.SUBSCRIBE_MCP_EVENT,
]);

/**
 * The tool-exclusion set for the current execution context: subagents get
 * EXCLUDED_TOOLS_FOR_SUBAGENTS, teammates get EXCLUDED_TOOLS_FOR_TEAMMATES
 * (with EXIT_PLAN_MODE re-admitted for plan-required teammates). Shared by
 * prepareTools (declaration-level) and the tool_call bridge
 * (resolveDeferredToolCall, invocation-level) so both enforce the same set.
 */
export function getExcludedToolsForCurrentContext(): ReadonlySet<string> {
  if (!isTeammate()) {
    return EXCLUDED_TOOLS_FOR_SUBAGENTS;
  }
  if (!isPlanRequiredTeammateContext()) {
    return EXCLUDED_TOOLS_FOR_TEAMMATES;
  }

  const excluded = new Set(EXCLUDED_TOOLS_FOR_TEAMMATES);
  excluded.delete(ToolNames.EXIT_PLAN_MODE);
  return excluded;
}

export const READ_ONLY_INSPECTION_TOOLS: readonly string[] = [
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  ToolNames.TOOL_SEARCH,
  ToolNames.READ_MCP_RESOURCE,
];

const PLAN_REQUIRED_TEAMMATE_PRE_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.TASK_LIST,
  ...READ_ONLY_INSPECTION_TOOLS,
]);

const PRE_APPROVAL_TASK_CLAIM_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'status',
  'owner',
  'addBlocks',
  'addBlockedBy',
]);

export function isSubagentLikeExecutionContext(): boolean {
  return getCurrentAgentId() !== null || isTeammate();
}

/**
 * Whether `toolName` matches a per-agent `disallowedTools` blocklist, with
 * the exact match semantics AgentCore.prepareTools() applies at declaration
 * level: delegates to {@link matchesToolPattern} — exact match for non-MCP
 * names, MCP patterns via `matchesMcpPattern` with the caller-resolved alias
 * channel. Shared so a fork's inherited execution
 * allowlist (tools/agent/agent.ts) cannot drift from the parent's own
 * declaration/invocation enforcement.
 *
 * `toolAliases` is the tool's own advertised `permissionAliases`; deny lists
 * are fail-open on a lost match, so callers resolve them from the registry.
 */
export function matchesAgentToolBlocklist(
  blocklist: readonly string[] | undefined,
  toolName: string,
  toolAliases?: readonly string[],
  mcpIdentity?: { serverName: string; serverToolName: string },
): boolean {
  if (!blocklist?.length) {
    return false;
  }
  return blocklist.some((pattern) =>
    matchesToolPattern(pattern, toolName, toolAliases, mcpIdentity),
  );
}

/**
 * The effective exclusion test, shared by `prepareTools()` (declaration
 * level) and the tool_call bridge (`resolveDeferredToolCall`, invocation
 * level) so the two layers cannot drift.
 *
 * Deliberately NOT gated on isSubagentLikeExecutionContext(): prepareTools()
 * only ever serves agents and must fail closed on a missing agent frame
 * (isTopLevelSession() below), while the bridge wraps this predicate in its
 * own context gate so the top-level leader session stays unaffected.
 *
 * AgentTool is depth-gated rather than unconditionally excluded — mirroring
 * `prepareTools()`: while `spawnBlockReason()` permits another nesting level
 * inside a genuine agent frame, AgentTool is re-admitted even though it is a
 * member of the raw exclusion sets. The raw-set entry remains the fail-closed
 * floor: when `maxSubagentDepth` is unknown (undefined) AgentTool stays
 * excluded, as do teammate and fork contexts (spawnBlockReason reports
 * 'teammate'/'fork' for them).
 */
export function isToolExcludedForCurrentContext(
  toolName: string,
  maxSubagentDepth?: number,
): boolean {
  if (toolName === ToolNames.AGENT) {
    if (maxSubagentDepth === undefined) {
      return true;
    }
    const nestingAllowed =
      !isTopLevelSession() && spawnBlockReason(maxSubagentDepth) === null;
    return !nestingAllowed;
  }
  return getExcludedToolsForCurrentContext().has(toolName);
}

/**
 * The model-facing denial message for a tool refused by the exclusion set.
 * Shared by the tool_call bridge and tool_search's discovery-side filter so
 * both halves of the bridge report the same wording.
 */
export function getExcludedToolUnavailableMessage(toolName: string): string {
  return `Tool "${toolName}" is not available to this agent.`;
}

export function isPlanRequiredTeammateContext(): boolean {
  return getTeammateContext()?.planModeRequired === true;
}

export function isPlanRequiredTeammateAwaitingApproval(
  config: Config,
): boolean {
  return (
    isPlanRequiredTeammateContext() &&
    config.getApprovalMode() === ApprovalMode.PLAN
  );
}

export function isPlanLifecycleToolUnavailableInSubagent(
  toolName: string,
): boolean {
  if (!isSubagentLikeExecutionContext()) return false;
  if (toolName === ToolNames.ENTER_PLAN_MODE) return true;
  if (toolName === ToolNames.EXIT_PLAN_MODE) {
    return !isPlanRequiredTeammateContext();
  }
  return false;
}

export function shouldUsePlanOnlyReminderInSubagentContext(): boolean {
  return isSubagentLikeExecutionContext() && !isPlanRequiredTeammateContext();
}

export function isLeaderOnlyToolUnavailableInSubagent(
  toolName: string,
): boolean {
  return (
    isSubagentLikeExecutionContext() &&
    toolName === ToolNames.TEAM_PLAN_APPROVAL
  );
}

export function getLeaderOnlyToolUnavailableMessage(toolName: string): string {
  return `${toolName} is only available to the team leader. Subagents and teammates cannot approve teammate plans.`;
}

export function getPlanRequiredTeammatePreApprovalMessage(
  toolName: string,
): string {
  return `${toolName} is not available while this plan-required teammate is waiting for leader approval. Finish investigation, call exit_plan_mode with the proposed plan, and wait for the leader to approve it before taking execution actions.`;
}

export function isPlanRequiredTeammatePreApprovalAllowedTool(
  toolName: string,
  params: unknown,
): boolean {
  if (PLAN_REQUIRED_TEAMMATE_PRE_APPROVAL_TOOLS.has(toolName)) {
    return true;
  }
  if (toolName !== ToolNames.TASK_UPDATE) {
    return false;
  }
  return isPreApprovalClaimOnlyTaskUpdate(params);
}

function isPreApprovalClaimOnlyTaskUpdate(params: unknown): boolean {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return false;
  }

  const taskParams = params as Record<string, unknown>;
  for (const key of Object.keys(taskParams)) {
    if (!PRE_APPROVAL_TASK_CLAIM_KEYS.has(key)) {
      return false;
    }
  }

  const agentName = getTeammateContext()?.agentName;
  return (
    typeof taskParams['taskId'] === 'string' &&
    taskParams['status'] === 'in_progress' &&
    (taskParams['owner'] === undefined || taskParams['owner'] === agentName) &&
    isAbsentOrEmptyArray(taskParams['addBlocks']) &&
    isAbsentOrEmptyArray(taskParams['addBlockedBy'])
  );
}

function isAbsentOrEmptyArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

export function getSubagentPlanToolUnavailableMessage(
  toolName: string,
): string {
  return `${toolName} is not available inside subagents or team agents. Plan mode is owned by the caller/main session; return your plan, findings, or constraints to the caller in your normal response instead of entering or exiting plan mode.`;
}

export function buildSubagentPlanToolBlockedResult(
  toolName: string,
  logTag: string,
  logger: { warn(message: string): void },
): ToolResult {
  const message = getSubagentPlanToolUnavailableMessage(toolName);
  logger.warn(
    `[${logTag}] Blocked plan lifecycle tool call from subagent: ${toolName}`,
  );
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}
