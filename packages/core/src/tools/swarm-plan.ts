/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import {
  SWARM_COORDINATOR_NAME,
  type SwarmPlanPatch,
  type SwarmThreadGroup,
  type SwarmWorkItemInput,
} from '../agents/swarm/types.js';
import { isSwarmWorker } from '../agents/swarm/identity.js';

export interface SwarmPlanParams {
  goal?: string;
  goalSummary?: string;
  threads?: SwarmThreadGroup[];
  upsertWorkItems?: SwarmWorkItemInput[];
  removeWorkItemIds?: string[];
}

function errorResult(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}

class SwarmPlanInvocation extends BaseToolInvocation<
  SwarmPlanParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SwarmPlanParams,
  ) {
    super(params);
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  getDescription(): string {
    const count = this.params.upsertWorkItems?.length ?? 0;
    return count > 0
      ? `Update Swarm plan (${count} work item(s))`
      : 'Update Swarm plan';
  }

  async execute(): Promise<ToolResult> {
    if (!this.config.isSwarmEnabled()) {
      return errorResult(
        'Swarm is disabled. Enable `experimental.swarm` in settings to use Swarm.',
      );
    }
    if (isSwarmWorker()) {
      return errorResult(
        'Only the Swarm Coordinator may call `swarm_plan`. Post status updates to the board with `post_message` instead.',
      );
    }
    const manager = this.config.getSwarmManager();
    if (!manager) {
      return errorResult(
        'No active Swarm in this session. Activate Swarm first.',
      );
    }

    try {
      const patch: SwarmPlanPatch = {
        ...(this.params.goal !== undefined ? { goal: this.params.goal } : {}),
        ...(this.params.goalSummary !== undefined
          ? { goalSummary: this.params.goalSummary }
          : {}),
        ...(this.params.threads !== undefined
          ? { threads: this.params.threads }
          : {}),
        ...(this.params.upsertWorkItems !== undefined
          ? { upsertWorkItems: this.params.upsertWorkItems }
          : {}),
        ...(this.params.removeWorkItemIds !== undefined
          ? { removeWorkItemIds: this.params.removeWorkItemIds }
          : {}),
      };
      const res = await manager.updatePlan(SWARM_COORDINATOR_NAME, patch);
      const summary = `Swarm plan updated (rev ${res.revision}): ${res.doneWorkItems}/${res.totalWorkItems} work items done across ${res.threadsCount} thread(s).`;
      return {
        llmContent: summary,
        returnDisplay: summary,
      };
    } catch (error) {
      return errorResult(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

export class SwarmPlanTool extends BaseDeclarativeTool<
  SwarmPlanParams,
  ToolResult
> {
  static readonly Name = ToolNames.SWARM_PLAN;

  constructor(private readonly config: Config) {
    super(
      SwarmPlanTool.Name,
      ToolDisplayNames.SWARM_PLAN,
      `Coordinator-only tool for atomic partial updates to the Swarm plan (\`plan.json\`) powering Overview and workstream progress.

Use at clear milestones (initial plan, verification handoff, completion/blockers). Keep \`submissionState\` and \`verificationState\` separate so worker submissions are never marked verified \`done\` without independent verification.`,
      Kind.Other,
      {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description: 'High-level Swarm goal.',
          },
          goalSummary: {
            type: 'string',
            description: 'Concise summary of the goal and current milestone.',
          },
          threads: {
            type: 'array',
            description: 'Workstream groupings referencing work item IDs.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                workItemIds: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
              required: ['id', 'title', 'workItemIds'],
              additionalProperties: false,
            },
          },
          upsertWorkItems: {
            type: 'array',
            description: 'Work items to create or update by stable `id`.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                owners: {
                  type: 'array',
                  items: { type: 'string' },
                },
                status: {
                  type: 'string',
                  enum: ['queued', 'running', 'blocked', 'done', 'stopped'],
                },
                submissionState: {
                  type: 'string',
                  enum: ['not_submitted', 'submitted', 'rejected'],
                },
                verificationState: {
                  type: 'string',
                  enum: [
                    'unverified',
                    'pending',
                    'in_progress',
                    'passed',
                    'failed',
                  ],
                },
                blockedReason: { type: 'string' },
              },
              required: ['id', 'title', 'owners', 'status'],
              additionalProperties: false,
            },
          },
          removeWorkItemIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Work item IDs to remove from the plan.',
          },
        },
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: SwarmPlanParams,
  ): ToolInvocation<SwarmPlanParams, ToolResult> {
    return new SwarmPlanInvocation(this.config, params);
  }
}
