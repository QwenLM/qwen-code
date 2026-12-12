/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * team_create tool — creates a new agent team.
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type { ToolInvocation, ToolResult, TeamResultDisplay } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import {
  sanitizeName,
  formatAgentId,
  createTeamFile,
  getTeamDir,
  getTasksDir,
  tryReclaimStaleTeam,
  tryAcquireTeamOwnershipLock,
  readTeamFile,
} from '../agents/team/teamHelpers.js';
import { resetTaskList } from '../agents/team/tasks.js';
import { clearAllInboxes, getInboxPath } from '../agents/team/mailbox.js';
import { TeamManager } from '../agents/team/TeamManager.js';
import { InProcessBackend } from '../agents/backends/InProcessBackend.js';
import { isNodeError } from '../utils/errors.js';
import { readProcStartToken } from '../utils/process-liveness.js';
import type { TeamFile, TeamContext } from '../agents/team/types.js';
import { LEADER_NAME, MAX_TEAMMATES } from '../agents/team/types.js';

export interface TeamCreateParams {
  team_name: string;
  description?: string;
}

class TeamCreateInvocation extends BaseToolInvocation<
  TeamCreateParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TeamCreateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Create team "${this.params.team_name}"`;
  }

  async execute(): Promise<ToolResult> {
    const teamName = sanitizeName(this.params.team_name);
    if (!teamName) {
      const msg = 'Team name is required.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Mutual exclusion: Team and Arena cannot coexist.
    if (this.config.getArenaManager()) {
      const msg =
        'Cannot create a team while an Arena session is active. ' +
        'End the Arena session first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    if (this.config.getAgentExecutionBackend?.() === 'container') {
      const msg =
        'Container execution is required; team and Arena agents are unsupported.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const ownership = this.config.getTeamManager()
      ? null
      : await tryAcquireTeamOwnershipLock(teamName);
    try {
      // Recovery may have bound this same session while the lock was acquired.
      if (this.config.getTeamManager()) {
        const msg =
          'A team is already active. Delete it before creating a new one.';
        return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
      }
      if (!ownership) {
        const msg = `Team "${teamName}" is being created or recovered by another session. Retry once it finishes.`;
        return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
      }
      return await this.createTeam(teamName, ownership.signal);
    } finally {
      await ownership?.release();
    }
  }

  private async createTeam(
    teamName: string,
    ownership: AbortSignal,
  ): Promise<ToolResult> {
    // Build team file. The owner identity (session UUID + PID) is what
    // lets a later `team_create` distinguish "name in use by a live
    // session" from "stranded by an exit that never ran team_delete".
    const leadAgentId = formatAgentId(LEADER_NAME, teamName);
    const sessionId = this.config.getSessionId();
    const teamFile: TeamFile = {
      name: teamName,
      description: this.params.description,
      createdAt: Date.now(),
      leadAgentId,
      leadSessionId: sessionId,
      leadPid: process.pid,
      leadProcStart: readProcStartToken(process.pid),
      members: [],
    };

    // Atomically create the team file. EEXIST means another team file
    // holds this name — either a live concurrent session (the
    // in-process guard above only checks the current Config) or a
    // stale leftover: nothing deletes team dirs on normal exit, so
    // every Ctrl+C / completed headless run / crash strands the name.
    // Reclaim the stale case via the recorded leadPid and retry once;
    // only a live owner (or an unverifiable pre-leadPid file) keeps
    // the name wedged.
    try {
      await createTeamFile(teamName, teamFile);
    } catch (err) {
      if (isNodeError(err) && err.code === 'EEXIST') {
        const reclaim = await tryReclaimStaleTeam(
          teamName,
          sessionId,
          ownership,
        );
        if (reclaim !== 'reclaimed') {
          const oldSessionId =
            reclaim === 'unread-mail'
              ? (await readTeamFile(teamName).catch(() => undefined))
                  ?.leadSessionId
              : undefined;
          const msg =
            reclaim === 'unread-mail'
              ? `Team "${teamName}" has unread teammate reports in its leader ` +
                `inbox (or an unreadable inbox at "${getInboxPath(teamName, LEADER_NAME)}"), ` +
                `so it was not reclaimed. Load the owning session` +
                (oldSessionId ? ` (${oldSessionId})` : '') +
                ` to receive them, pick a different name, or — after inspecting ` +
                `"${getInboxPath(teamName, LEADER_NAME)}" — remove the on-disk artifacts manually:\n` +
                `  rm -rf "${getTeamDir(teamName)}" "${getTasksDir(teamName)}"`
              : reclaim === 'live-owner'
                ? `Team "${teamName}" already exists and appears to be ` +
                  `owned by a live qwen-code session. Pick a different ` +
                  `name, or — if you're sure no other session is using ` +
                  `it — remove the on-disk artifacts manually:\n` +
                  `  rm -rf "${getTeamDir(teamName)}" "${getTasksDir(teamName)}"`
                : `Team "${teamName}" already exists on disk and could not be ` +
                  `verified as stale (a live qwen-code session may still own it). ` +
                  `Pick a different name, or — if you're sure no other session ` +
                  `is using it — remove the on-disk artifacts manually:\n` +
                  `  rm -rf "${getTeamDir(teamName)}" "${getTasksDir(teamName)}"`;
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg },
          };
        }
        ownership.throwIfAborted();
        await createTeamFile(teamName, teamFile);
      } else {
        throw err;
      }
    }

    // Reset tasks and inboxes only after the team file is ours.
    ownership.throwIfAborted();
    await resetTaskList(teamName);
    ownership.throwIfAborted();
    await clearAllInboxes(teamName);

    // Create backend and manager.
    const backend = new InProcessBackend(this.config);
    await backend.init();
    ownership.throwIfAborted();
    const manager = new TeamManager(
      backend,
      teamFile,
      this.config.getSubagentManager(),
      {
        maxTeammates: this.config.getAgentsSettings().team?.maxTeammates,
      },
    );

    // Set on config so other tools can find it.
    this.config.setTeamManager(manager);

    const ctx: TeamContext = {
      teamName,
      leadAgentId,
      teammates: {},
    };
    this.config.setTeamContext(ctx);

    // No leader approval bridge is registered here. Teammate
    // tool approvals surface through each teammate's own
    // pendingApprovals map, which the interactive UI renders
    // in the teammate's tab (AgentChatView). The bridge
    // (leaderPermissionBridge) is available for future use if
    // approvals need to appear in the leader's context too.

    const display: TeamResultDisplay = {
      type: 'team_result',
      teamName,
      action: 'created',
    };
    const llmContent =
      `Team "${teamName}" created.` +
      (this.params.description
        ? ` Description: ${this.params.description}`
        : '');
    return {
      ...codeModeFields(() => ({ team_name: teamName })),
      llmContent,
      returnDisplay: display,
    };
  }
}

export class TeamCreateTool extends BaseDeclarativeTool<
  TeamCreateParams,
  ToolResult
> {
  override readonly codeModeResultSignature =
    'team_name?: string; truncated?: boolean';
  static readonly Name = ToolNames.TEAM_CREATE;

  constructor(private config: Config) {
    super(
      TeamCreateTool.Name,
      ToolDisplayNames.TEAM_CREATE,
      `# TeamCreate

## When to Use

Use this tool proactively whenever:
- The user explicitly asks to use a team, swarm, or group of agents
- The user mentions wanting agents to work together, coordinate, or collaborate
- A task is complex enough that it would benefit from parallel work by multiple agents (e.g., building a full-stack feature with frontend and backend work, refactoring a codebase while keeping tests passing, implementing a multi-step project with research, planning, and coding phases)

When in doubt about whether a task warrants a team, prefer spawning a team.

## Choosing Agent Types for Teammates

When spawning teammates via the Agent tool, choose the \`subagent_type\` based on what tools the agent needs for its task. Each agent type has a different set of available tools — match the agent to the work:

- **Enforced read-only teammates** use the Agent tool's read_only option. This replaces the selected agent's tool surface with inspection and team-coordination tools, so shell and file writes are unavailable. Use them for research, search, review, or planning tasks.
- **Full-capability agents** (e.g., general-purpose) have access to all tools including file editing, writing, and bash. Use these for tasks that require making changes.
- **Custom agents** defined in \`.qwen/agents/\` may have their own tool restrictions. Check their descriptions to understand what they can and cannot do.

Always review the agent type descriptions and their available tools listed in the Agent tool prompt before selecting a \`subagent_type\` for a teammate.

Create a new team to coordinate multiple agents working on a project. Teams have a 1:1 correspondence with task lists (Team = TaskList).

\`\`\`
{
  "team_name": "my-project",
  "description": "Working on feature X"
}
\`\`\`

This creates:
- A team file at \`~/.qwen/teams/{team-name}/config.json\`
- A corresponding task list directory at \`~/.qwen/tasks/{team-name}/\`

## Team Workflow

1. **Create a team** with TeamCreate - this creates both the team and its task list
2. **Create tasks** using the Task tools (TaskCreate, TaskList, etc.) - they automatically use the team's task list
3. **Spawn teammates** using the Agent tool with explicit \`name\` and \`subagent_type\` parameters to create teammates that join the active team (max ${config.getAgentsSettings().team?.maxTeammates ?? MAX_TEAMMATES} teammates per team). Set \`read_only: true\` for investigation workers; pin a single writer to a leader-owned worktree with \`working_dir\` when code changes are required, then shut it down before removing that worktree.
4. **Assign tasks** using TaskUpdate with \`owner\` to give tasks to idle teammates
5. **Teammates work on assigned tasks** and mark them completed via TaskUpdate
6. **Teammates go idle between turns** - after each turn, teammates automatically go idle and send a notification. IMPORTANT: Be patient with idle teammates! Don't comment on their idleness until it actually impacts your work.
7. **Shutdown your team** - when the task is completed, gracefully shut down each teammate with ${ToolNames.REQUEST_SHUTDOWN} (\`to\`: the teammate name). ${ToolNames.SEND_MESSAGE} carries ordinary text only.

## Task Ownership

Tasks are assigned using TaskUpdate with the \`owner\` parameter. Any agent can set or change task ownership via TaskUpdate.

## Automatic Message Delivery

**IMPORTANT**: Messages from teammates are automatically delivered to you. You do NOT need to manually check your inbox.

When you spawn teammates:
- They will send you messages when they complete tasks or need help
- These messages appear automatically as new conversation turns (like user messages)
- If you're busy (mid-turn), messages are queued and delivered when your turn ends
- The UI shows a brief notification with the sender's name when messages are waiting

Messages will be delivered automatically.

When reporting on teammate messages, you do NOT need to quote the original message—it's already rendered to the user.

## Teammate Idle State

Teammates go idle after every turn—this is completely normal and expected. A teammate going idle immediately after sending you a message does NOT mean they are done or unavailable. Idle simply means they are waiting for input.

- **Idle teammates can receive messages.** Sending a message to an idle teammate wakes them up and they will process it normally.
- **Idle notifications are automatic.** The system sends an idle notification whenever a teammate's turn ends. You do not need to react to idle notifications unless you want to assign new work or send a follow-up message.
- **Do not treat idle as an error.** A teammate sending a message and then going idle is the normal flow—they sent their message and are now waiting for a response. When a teammate's turn ends, the runtime forwards that teammate's final text output of the turn to you automatically; if they also called send_message earlier, that earlier report is delivered too. There is no summary of teammate-to-teammate messages; ask the teammate directly when you need peer-collaboration detail.

## Discovering Team Members

Teammates can read the team config file to discover other team members:
- **Team config location**: \`~/.qwen/teams/{team-name}/config.json\`

The config file contains a \`members\` array with each teammate's:
- \`name\`: Human-readable name (**always use this** for messaging and task assignment)
- \`agentId\`: Unique identifier (for reference only - do not use for communication)
- \`agentType\`: Role/type of the agent

**IMPORTANT**: Always refer to teammates by their NAME (e.g., "team-lead", "researcher", "tester"). Names are used for:
- \`to\` when sending messages
- Identifying task owners

Example of reading team config:
\`\`\`
Use the Read tool to read ~/.qwen/teams/{team-name}/config.json
\`\`\`

## Task List Coordination

Teams share a task list that all teammates can access at \`~/.qwen/tasks/{team-name}/\`.

Teammates should:
1. Check TaskList periodically, **especially after completing each task**, to find available work or see newly unblocked tasks
2. Claim unassigned, unblocked tasks with TaskUpdate (set \`owner\` to your name). **Prefer tasks in ID order** (lowest ID first) when multiple tasks are available, as earlier tasks often set up context for later ones
3. Create new tasks with \`TaskCreate\` when identifying additional work
4. Mark tasks as completed with \`TaskUpdate\` when done, then check TaskList for next work
5. Coordinate with other teammates by reading the task list status
6. If all available tasks are blocked, notify the team lead or help resolve blocking tasks

**IMPORTANT notes for communication with your team**:
- Do not use terminal tools to view your team's activity; always send a message to your teammates (and remember, refer to them by name).
- Your team cannot hear you if you do not use the SendMessage tool. Always send a message to your teammates if you are responding to them.
- Do NOT send structured JSON status messages like \`{"type":"idle",...}\` or \`{"type":"task_completed",...}\`. Just communicate in plain text when you need to message teammates.
- Use TaskUpdate to mark tasks completed.
- If you are an agent in the team, the system will automatically send idle notifications to the team lead when you stop.`,
      Kind.Other,
      {
        type: 'object',
        properties: {
          team_name: {
            type: 'string',
            description: 'Name for the team (alphanumeric and hyphens).',
          },
          description: {
            type: 'string',
            description: 'Optional description of the team.',
          },
        },
        required: ['team_name'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TeamCreateParams,
  ): ToolInvocation<TeamCreateParams, ToolResult> {
    return new TeamCreateInvocation(this.config, params);
  }
}
