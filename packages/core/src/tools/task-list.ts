/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * task_list tool — list tasks with optional filters.
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type {
  ToolInvocation,
  ToolResult,
  TaskListResultDisplay,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { getTeamName } from '../agents/team/identity.js';
import { resolveTaskScope } from '../agents/team/goal-stages.js';
import { sanitizeName } from '../agents/team/teamHelpers.js';
import {
  assertValidTaskId,
  listTasks,
  normalizeTaskId,
} from '../agents/team/tasks.js';

export interface TaskListParams {
  status?: 'pending' | 'in_progress' | 'completed';
  owner?: string;
  blockedBy?: string;
}

class TaskListInvocation extends BaseToolInvocation<
  TaskListParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TaskListParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const filters: string[] = [];
    if (this.params.status) {
      filters.push(`status=${this.params.status}`);
    }
    if (this.params.owner?.trim()) {
      filters.push(`owner=${this.params.owner}`);
    }
    if (this.params.blockedBy?.trim()) {
      filters.push(`blockedBy=${this.params.blockedBy}`);
    }
    return filters.length > 0
      ? `List tasks (${filters.join(', ')})`
      : 'List all tasks';
  }

  async execute(): Promise<ToolResult> {
    const scope = resolveTaskScope(this.config);
    if (!scope) {
      const msg = 'No active team. Create a team first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Blank (empty/whitespace-only) optional filters behave as absent:
    // the schema marks them optional and `getDescription()` only shows
    // truthy filter values, so a blank value must not activate a
    // filter (#9281).
    let ownerFilter: string | undefined;
    if (this.params.owner !== undefined && this.params.owner.trim() !== '') {
      ownerFilter = sanitizeName(this.params.owner);
      if (!ownerFilter) {
        const msg =
          'Cannot filter by owner: owner must include at least one ' +
          'letter, number, or hyphen.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    let blockedByFilter: string | undefined;
    if (this.params.blockedBy?.trim()) {
      blockedByFilter = normalizeTaskId(this.params.blockedBy);
      if (blockedByFilter === undefined) {
        // Non-blank input that normalizes to nothing (e.g. a bare
        // '#'): fail closed like the owner path instead of
        // activating a filter that can never match.
        const msg =
          'Cannot filter by blockedBy: blockedBy must be a task ID, ' +
          'optionally prefixed with #.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      try {
        assertValidTaskId(blockedByFilter);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    const tasks = await listTasks(scope.listName, {
      status: this.params.status,
      owner: ownerFilter,
      blockedBy: blockedByFilter,
    });

    const lines = tasks.map(
      (t) =>
        `#${t.id} [${t.status}]` +
        (t.owner ? ` @${t.owner}` : '') +
        ` — ${t.subject}`,
    );

    const emptyDisplay = 'No tasks found.';
    if (lines.length === 0) {
      lines.push(emptyDisplay);
      if (getTeamName()) {
        lines.push(
          '',
          'NOTE: There are no tasks in the task list. Do NOT poll ' +
            'task_list repeatedly — work on your assigned prompt or end ' +
            'your turn and wait for instructions from the leader.',
        );
      }
    }

    // Include unread leader messages if called by the
    // leader (no teammate identity = leader context).
    const manager =
      scope.kind === 'team' ? (this.config.getTeamManager?.() ?? null) : null;
    if (manager && !getTeamName()) {
      try {
        const msgs = await manager.getLeaderMessages();
        if (msgs.length > 0) {
          lines.push('');
          lines.push('--- Teammate messages ---');
          // Run the same `<teammate_message>` envelope `pollLeaderInbox`
          // uses (stable tag + structural escaping) so a teammate can't
          // slip a forged `[leader]: ...` header into the leader's
          // conversation through the `task_list` path.
          for (const wrapped of manager.formatLeaderEnvelope(msgs)) {
            lines.push(wrapped);
          }
        }
      } catch {
        // Ignore — leader inbox may not exist.
      }

      // Hint to the leader: don't poll task_list repeatedly.
      if (manager.hasActiveTeammates()) {
        lines.push('');
        lines.push(
          'NOTE: Teammates are still working. Their results' +
            ' will be delivered as messages — do NOT call' +
            ' task_list again to check. End your turn and' +
            ' wait for teammate messages.',
        );
      }
    }

    const llmContent = lines.join('\n');
    if (tasks.length === 0) {
      return {
        ...codeModeFields(() => ({ tasks: [] })),
        llmContent,
        returnDisplay: emptyDisplay,
      };
    }

    const display: TaskListResultDisplay = {
      type: 'task_list',
      tasks: tasks.map((t) => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        owner: t.owner,
      })),
    };

    return {
      ...codeModeFields(() => ({ tasks: display.tasks })),
      llmContent,
      returnDisplay: display,
    };
  }
}

export class TaskListTool extends BaseDeclarativeTool<
  TaskListParams,
  ToolResult
> {
  override readonly codeModeResultSignature =
    'tasks?: Array<{ id: string; subject: string; status: string; owner?: string }>; truncated?: boolean';
  static readonly Name = ToolNames.TASK_LIST;

  constructor(private config: Config) {
    super(
      TaskListTool.Name,
      ToolDisplayNames.TASK_LIST,
      'List tasks in the team task list. ' +
        'All filter parameters are optional.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed'],
            description: 'Filter by task status.',
          },
          owner: {
            type: 'string',
            description: 'Filter by owner agent name.',
          },
          blockedBy: {
            type: 'string',
            description: 'Filter for tasks blocked by this task ID.',
          },
        },
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TaskListParams,
  ): ToolInvocation<TaskListParams, ToolResult> {
    return new TaskListInvocation(this.config, params);
  }
}
