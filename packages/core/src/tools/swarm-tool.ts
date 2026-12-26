/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolInvocation,
  ToolResult,
  SwarmResultDisplay,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_LIVE_WORKERS,
  type SwarmAddParams,
  type SwarmMemberStatusEntry,
  type SwarmWorkspaceMode,
} from '../agents/swarm/types.js';
import { getSwarmMemberName } from '../agents/swarm/identity.js';
import { SwarmManager } from '../agents/swarm/swarm-manager.js';

export type SwarmToolAction =
  | 'add'
  | 'status'
  | 'models'
  | 'model'
  | 'kill'
  | 'title';

export interface SwarmToolParams {
  action: SwarmToolAction;
  name?: string;
  brief?: string;
  n?: number;
  tasks?: string[];
  model?: string;
  fork?: string;
  workspace?: SwarmWorkspaceMode;
  role?: 'worker' | 'verifier' | 'monitor';
  title?: string;
  all?: boolean;
  reason?: string;
}

function errorResult(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}

function formatStatusLines(
  title: string,
  head: number,
  members: readonly SwarmMemberStatusEntry[],
): string {
  const lines: string[] = [`Swarm "${title}" (head: #${head})`];
  for (const m of members) {
    const flags: string[] = [m.state];
    if (m.awaitingApproval) flags.push('awaiting_approval');
    if (m.model) flags.push(`model=${m.model}`);
    if (m.workspaceMode !== 'inherit') {
      flags.push(
        m.worktreeBranch
          ? `${m.workspaceMode}:${m.worktreeBranch}`
          : m.workspaceMode,
      );
    }
    if (m.unread > 0) flags.push(`unread=${m.unread}`);
    const activity = m.activity ? ` — ${m.activity}` : '';
    lines.push(`- ${m.name} (${m.role}): ${flags.join(', ')}${activity}`);
  }
  return lines.join('\n');
}

function isPrototypeKey(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(Object.prototype, name);
}

class SwarmToolInvocation extends BaseToolInvocation<
  SwarmToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SwarmToolParams,
  ) {
    super(params);
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (this.params.action === 'status' || this.params.action === 'models') {
      return 'allow';
    }
    return 'ask';
  }

  getDescription(): string {
    const { action, name, title } = this.params;
    if (action === 'add' && name) return `Add swarm worker "${name}"`;
    if (action === 'kill' && name) return `Kill swarm worker "${name}"`;
    if (action === 'model') {
      return `Switch swarm model${name ? ` for "${name}"` : ''}`;
    }
    if (action === 'title' && title) return `Set swarm title to "${title}"`;
    return `Swarm ${action}`;
  }

  private async resolveManager(
    createIfMissing: boolean,
  ): Promise<SwarmManager> {
    const existing = this.config.getSwarmManager();
    if (existing) return existing;
    if (!createIfMissing) {
      throw new Error(
        'No active Swarm in this session. Start one with /swarm <goal> or add a worker first.',
      );
    }
    const created = await SwarmManager.create(this.config, {
      title: this.params.title,
    });
    this.config.setSwarmManager(created);
    return created;
  }

  async execute(): Promise<ToolResult> {
    if (!this.config.isSwarmEnabled()) {
      return errorResult(
        'Swarm is disabled. Enable `experimental.swarm` in settings to use Swarm.',
      );
    }

    const callerName = getSwarmMemberName() ?? SWARM_COORDINATOR_NAME;
    const { action } = this.params;

    try {
      switch (action) {
        case 'add': {
          const trimmedName = this.params.name?.trim();
          if (!trimmedName) {
            return errorResult('`name` is required for swarm action "add".');
          }
          if (isPrototypeKey(trimmedName)) {
            return errorResult(
              `Invalid swarm member name "${trimmedName}". Reserved prototype key.`,
            );
          }
          if (!this.params.brief?.trim()) {
            return errorResult('`brief` is required for swarm action "add".');
          }
          const manager = await this.resolveManager(
            callerName === SWARM_COORDINATOR_NAME,
          );
          const addParams: SwarmAddParams = {
            name: trimmedName,
            brief: this.params.brief,
            ...(this.params.n !== undefined ? { n: this.params.n } : {}),
            ...(this.params.tasks !== undefined
              ? { tasks: this.params.tasks }
              : {}),
            ...(this.params.model !== undefined
              ? { model: this.params.model }
              : {}),
            ...(this.params.fork !== undefined
              ? { fork: this.params.fork }
              : {}),
            ...(this.params.workspace !== undefined
              ? { workspace: this.params.workspace }
              : {}),
            ...(this.params.role !== undefined
              ? { role: this.params.role }
              : {}),
          };
          const res = await manager.add(callerName, addParams);
          const addedNames = res.added.map((m) => m.name).join(', ');
          const seqs = res.briefPosts.map((p) => `#${p.seq}`).join(', ');
          const summary = `Added ${res.added.length} worker(s): ${addedNames} (brief ${seqs}, head #${res.head}).`;
          const status = await manager.status(callerName);
          const activeMembers = status.members.filter(
            (m) => m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed',
          );
          const workingCount = activeMembers.filter(
            (m) => m.state === 'working',
          ).length;
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: res.swarmId,
            title: res.title,
            action: 'add',
            createdAt: res.createdAt,
            head: res.head,
            memberCount: activeMembers.length + 1,
            workingCount,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        case 'status': {
          const manager = await this.resolveManager(false);
          const status = await manager.status(callerName);
          const activeMembers = status.members.filter(
            (m) => m.name !== SWARM_COORDINATOR_NAME && m.state !== 'killed',
          );
          const workingCount = activeMembers.filter(
            (m) => m.state === 'working',
          ).length;
          const summary = formatStatusLines(
            status.title,
            status.head,
            status.members,
          );
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: status.swarmId,
            title: status.title,
            action: 'status',
            createdAt: status.createdAt,
            head: status.head,
            memberCount: activeMembers.length + 1,
            workingCount,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        case 'models': {
          const manager = await this.resolveManager(
            callerName === SWARM_COORDINATOR_NAME,
          );
          const res = manager.models(this.params.all);
          const lines = [
            `Current model: ${res.currentModel}`,
            ...res.models.map(
              (m) =>
                `- ${m.id}${m.label && m.label !== m.id ? ` (${m.label})` : ''}${m.provider ? ` [${m.provider}]` : ''}${m.isCurrent ? ' *current*' : ''}`,
            ),
          ];
          const summary = lines.join('\n');
          const status = await manager.status(callerName);
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: status.swarmId,
            title: status.title,
            action: 'models',
            createdAt: status.createdAt,
            head: status.head,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        case 'model': {
          if (!this.params.model?.trim()) {
            return errorResult('`model` is required for swarm action "model".');
          }
          const targetName = this.params.name?.trim();
          if (!targetName || targetName === SWARM_COORDINATOR_NAME) {
            return errorResult(
              'Switching the coordinator model via `swarm(action: "model")` is not supported; pass a worker name (or "all" / "<base>-*") or use `/model` for the coordinator.',
            );
          }
          if (isPrototypeKey(targetName)) {
            return errorResult(
              `Invalid swarm member name "${targetName}". Reserved prototype key.`,
            );
          }
          const manager = await this.resolveManager(false);
          const res = await manager.switchModel(callerName, {
            name: targetName,
            model: this.params.model.trim(),
            ...(this.params.reason ? { reason: this.params.reason } : {}),
          });
          const parts: string[] = [];
          if (res.switched.length > 0) {
            parts.push(
              `Switched: ${res.switched
                .map(
                  (s) =>
                    `${s.name} (${s.previousModel ?? 'default'} -> ${s.newModel}, ${s.state})`,
                )
                .join(', ')}`,
            );
          }
          if (res.skipped.length > 0) {
            parts.push(
              `Skipped: ${res.skipped
                .map((s) => `${s.name} (${s.reason})`)
                .join(', ')}`,
            );
          }
          const summary =
            parts.join('\n') || 'No members matched model switch.';
          const status = await manager.status(callerName);
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: status.swarmId,
            title: status.title,
            action: 'model',
            createdAt: status.createdAt,
            head: status.head,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        case 'kill': {
          const targetName = this.params.name?.trim();
          if (!targetName) {
            return errorResult('`name` is required for swarm action "kill".');
          }
          if (isPrototypeKey(targetName)) {
            return errorResult(
              `Invalid swarm member name "${targetName}". Reserved prototype key.`,
            );
          }
          const manager = await this.resolveManager(false);
          const res = await manager.kill(callerName, {
            name: targetName,
          });
          const wtNote = res.worktreeRemoved
            ? ' (isolated worktree removed)'
            : res.worktreeError
              ? ` (worktree cleanup warning: ${res.worktreeError})`
              : '';
          const summary = `Permanently killed worker "${res.name}"${wtNote}.`;
          const status = await manager.status(callerName);
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: status.swarmId,
            title: status.title,
            action: 'kill',
            createdAt: status.createdAt,
            head: status.head,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        case 'title': {
          if (!this.params.title?.trim()) {
            return errorResult('`title` is required for swarm action "title".');
          }
          const manager = await this.resolveManager(
            callerName === SWARM_COORDINATOR_NAME,
          );
          const res = await manager.setTitle(callerName, {
            title: this.params.title.trim(),
          });
          const summary = `Swarm title set to "${res.title}".`;
          const status = await manager.status(callerName);
          const display: SwarmResultDisplay = {
            type: 'swarm_result',
            swarmId: res.swarmId,
            title: res.title,
            action: 'title',
            createdAt: status.createdAt,
            head: status.head,
            summary,
          };
          return {
            llmContent: summary,
            returnDisplay: display,
          };
        }

        default:
          return errorResult(`Unknown swarm action "${String(action)}".`);
      }
    } catch (error) {
      return errorResult(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

export class SwarmTool extends BaseDeclarativeTool<
  SwarmToolParams,
  ToolResult
> {
  static readonly Name = ToolNames.SWARM;

  constructor(private readonly config: Config) {
    super(
      SwarmTool.Name,
      ToolDisplayNames.SWARM,
      `Manage persistent Swarm peer workers sharing an ordered public message board.

Actions:
- \`add\`: Spawn a named worker (or \`<name>-1..k\` via \`n\` or sharded \`tasks\`, max ${SWARM_MAX_LIVE_WORKERS} live workers excluding coordinator). Posts \`brief\` publicly to the board as an \`@mention\`. Use \`workspace: "share"\` or \`"branch"\` for concurrent writers in Git repos; \`"inherit"\` (default) for read-only workers/verifiers. Pass \`fork\` to branch from an existing member's conversation.
- \`status\`: List member states (\`working\`/\`waiting\`/\`stopped\`/\`killed\`), pending approvals, models, unread counts, and board head.
- \`models\`: List selectable models (\`all: true\` for full catalog).
- \`model\`: Switch a \`waiting\` or \`stopped\` worker (or \`<base>-*\` / \`all\`) to another model in place while preserving conversation history.
- \`kill\`: Permanently terminate a worker and remove its isolated worktree. Land worktree edits first. Refuses killing \`coordinator\`; workers may only kill helpers they added.
- \`title\`: Set the Swarm title (Coordinator only).`,
      Kind.Other,
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'status', 'models', 'model', 'kill', 'title'],
            description: 'Lifecycle action to perform.',
          },
          name: {
            type: 'string',
            description:
              'Canonical worker roster name (lowercase [a-z0-9][a-z0-9-_]{0,23}) for add, model, or kill.',
          },
          brief: {
            type: 'string',
            description:
              'Public assignment brief for `add` (owned files, off-limits, done criteria).',
          },
          n: {
            type: 'integer',
            minimum: 1,
            description:
              'Number of homogeneous copies (<name>-1..n) to spawn for `add`.',
          },
          tasks: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Per-worker slice targets (<name>-1..k) combined with `brief` for `add`.',
          },
          model: {
            type: 'string',
            description: 'Model ID to pin for `add` or switch to for `model`.',
          },
          fork: {
            type: 'string',
            description:
              'Existing member name (or "coordinator") to fork conversation history from on `add`.',
          },
          workspace: {
            type: 'string',
            enum: ['inherit', 'share', 'branch'],
            description:
              'Workspace isolation mode for `add` (default: inherit).',
          },
          role: {
            type: 'string',
            enum: ['worker', 'verifier', 'monitor'],
            description: 'Optional worker role for `add` (default: worker).',
          },
          title: {
            type: 'string',
            description: 'Short Swarm title for `title`.',
          },
          all: {
            type: 'boolean',
            description: 'Return full model catalog for `models`.',
          },
          reason: {
            type: 'string',
            description: 'Optional rationale for switching model in `model`.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: SwarmToolParams,
  ): ToolInvocation<SwarmToolParams, ToolResult> {
    return new SwarmToolInvocation(this.config, params);
  }
}
