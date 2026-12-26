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
import { formatBoardMessages } from './swarm-read-board.js';

export interface SwarmWaitParams {
  since?: number;
  mentions_only?: boolean;
  waiting_on?: string[];
}

function errorResult(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}

class SwarmWaitInvocation extends BaseToolInvocation<
  SwarmWaitParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SwarmWaitParams,
  ) {
    super(params);
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  getDescription(): string {
    const sinceLabel =
      this.params.since !== undefined ? ` after #${this.params.since}` : '';
    return `Park on Swarm board${sinceLabel}`;
  }

  /**
   * Strictly non-blocking: records deferred park intent and returns
   * immediately (with unseen qualifying messages if any already arrived,
   * or a deferred-park acknowledgment so the turn ends cleanly without
   * blocking user input or burning tokens).
   */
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

    const callerName = getSwarmMemberName() ?? SWARM_COORDINATOR_NAME;
    try {
      const res = await manager.wait(callerName, {
        ...(this.params.since !== undefined
          ? { since: this.params.since }
          : {}),
        ...(this.params.mentions_only !== undefined
          ? { mentionsOnly: this.params.mentions_only }
          : {}),
        ...(this.params.waiting_on !== undefined
          ? { waitingOn: this.params.waiting_on }
          : {}),
      });

      if (!res.parked && res.messages.length > 0) {
        const output =
          `Qualifying board messages already arrived (head #${res.head}, waitSince #${res.waitSince}):\n\n` +
          formatBoardMessages(res.messages);
        return {
          llmContent: output,
          returnDisplay: output,
        };
      }

      const mode = res.mentionsOnly ? 'mentions-only' : 'all posts';
      const output =
        `Deferred park armed (since #${res.waitSince}, head #${res.head}, mode: ${mode}). ` +
        `End your turn now without polling; you will be woken automatically when a qualifying message arrives.`;
      return {
        llmContent: output,
        returnDisplay: output,
      };
    } catch (error) {
      return errorResult(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

export class SwarmWaitTool extends BaseDeclarativeTool<
  SwarmWaitParams,
  ToolResult
> {
  static readonly Name = ToolNames.SWARM_WAIT;

  constructor(private readonly config: Config) {
    super(
      SwarmWaitTool.Name,
      ToolDisplayNames.SWARM_WAIT,
      `Register non-blocking wait intent on the Swarm board and conclude your turn cleanly at zero idle token cost. Pass \`since\` as the highest \`seq\` you have actually read. Returns immediately with unseen qualifying messages if any already exist, or arms deferred park so you wake automatically when mentioned.`,
      Kind.Other,
      {
        type: 'object',
        properties: {
          since: {
            type: 'integer',
            minimum: 0,
            description:
              'Highest seq you have already read; wake for qualifying messages after this seq.',
          },
          mentions_only: {
            type: 'boolean',
            description:
              'Wake only on @your-name or @all (default: true). Set false to wake on any post.',
          },
          waiting_on: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional peer names you are waiting on (used for status/Hive visibility).',
          },
        },
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: SwarmWaitParams,
  ): ToolInvocation<SwarmWaitParams, ToolResult> {
    return new SwarmWaitInvocation(this.config, params);
  }
}
