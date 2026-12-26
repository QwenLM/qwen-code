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
import { SWARM_COORDINATOR_NAME } from '../agents/swarm/types.js';
import { getSwarmMemberName } from '../agents/swarm/identity.js';

export interface SwarmPostMessageParams {
  text: string;
  request_id?: string;
  waiting_on?: string[];
}

function errorResult(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}

class SwarmPostMessageInvocation extends BaseToolInvocation<
  SwarmPostMessageParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SwarmPostMessageParams,
  ) {
    super(params);
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  getDescription(): string {
    const preview = this.params.text.replace(/\s+/g, ' ').trim().slice(0, 60);
    return `Post to Swarm board: ${preview}`;
  }

  async execute(): Promise<ToolResult> {
    if (!this.config.isSwarmEnabled()) {
      return errorResult(
        'Swarm is disabled. Enable `experimental.swarm` in settings to use Swarm.',
      );
    }
    const manager = this.config.getSwarmManager();
    if (!manager) {
      return errorResult('No active Swarm in this session.');
    }
    if (!this.params.text?.trim()) {
      return errorResult('`text` must be a non-empty string.');
    }

    const callerName = getSwarmMemberName() ?? SWARM_COORDINATOR_NAME;
    try {
      const res = await manager.postMessage(callerName, {
        text: this.params.text,
        ...(this.params.request_id
          ? { requestId: this.params.request_id }
          : {}),
        ...(this.params.waiting_on
          ? { waitingOn: this.params.waiting_on }
          : {}),
      });
      const targets = res.all
        ? '@all'
        : res.mentions.length > 0
          ? res.mentions.map((m) => `@${m}`).join(', ')
          : 'none';
      const lines = [
        `Posted #${res.seq} (head #${res.head}, mentions: ${targets}${res.deduplicated ? ', deduplicated' : ''}).`,
      ];
      if (res.warnings && res.warnings.length > 0) {
        lines.push(`Warnings: ${res.warnings.join('; ')}`);
      }
      const summary = lines.join('\n');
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

export class SwarmPostMessageTool extends BaseDeclarativeTool<
  SwarmPostMessageParams,
  ToolResult
> {
  static readonly Name = ToolNames.POST_MESSAGE;

  constructor(private readonly config: Config) {
    super(
      SwarmPostMessageTool.Name,
      ToolDisplayNames.POST_MESSAGE,
      `Post a message to the shared Swarm message board, tagged with your member name. Use \`@member\` to wake specific peers (or \`@all\` only for swarm-wide decisions) and \`#seq\` to reference earlier posts.`,
      Kind.Other,
      {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'Message body to post to the public board.',
          },
          request_id: {
            type: 'string',
            description: 'Optional idempotency key for retry-safe posting.',
          },
          waiting_on: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional peer names you are now waiting on after this handoff.',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: SwarmPostMessageParams,
  ): ToolInvocation<SwarmPostMessageParams, ToolResult> {
    return new SwarmPostMessageInvocation(this.config, params);
  }
}
