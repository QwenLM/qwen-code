/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import {
  SWARM_COORDINATOR_NAME,
  type SwarmBoardMessage,
} from '../agents/swarm/types.js';
import { getSwarmMemberName } from '../agents/swarm/identity.js';

export interface SwarmReadBoardParams {
  since?: number;
  seqs?: number[];
  limit?: number;
}

function errorResult(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}

export function formatBoardMessages(
  messages: readonly SwarmBoardMessage[],
): string {
  if (messages.length === 0) return '(no messages)';
  return messages.map((m) => `#${m.seq} [@${m.agent}]: ${m.text}`).join('\n\n');
}

class SwarmReadBoardInvocation extends BaseToolInvocation<
  SwarmReadBoardParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SwarmReadBoardParams,
  ) {
    super(params);
  }

  getDescription(): string {
    if (this.params.seqs?.length) {
      return `Read Swarm board posts ${this.params.seqs.map((s) => `#${s}`).join(', ')}`;
    }
    if (this.params.since !== undefined) {
      return `Read Swarm board since #${this.params.since}`;
    }
    return 'Read Swarm board';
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

    const callerName = getSwarmMemberName() ?? SWARM_COORDINATOR_NAME;
    try {
      const res = await manager.readBoard(callerName, {
        ...(this.params.since !== undefined
          ? { since: this.params.since }
          : {}),
        ...(this.params.seqs !== undefined ? { seqs: this.params.seqs } : {}),
        ...(this.params.limit !== undefined
          ? { limit: this.params.limit }
          : {}),
      });
      const header = `Board head: #${res.head} | lastReadSeq: #${res.lastReadSeq} | unread: ${res.unread}`;
      const body = formatBoardMessages(res.messages);
      const output = `${header}\n\n${body}`;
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

export class SwarmReadBoardTool extends BaseDeclarativeTool<
  SwarmReadBoardParams,
  ToolResult
> {
  static readonly Name = ToolNames.READ_BOARD;

  constructor(private readonly config: Config) {
    super(
      SwarmReadBoardTool.Name,
      ToolDisplayNames.READ_BOARD,
      `Read messages from the shared Swarm message board, oldest first. Pass \`since\` (the highest \`seq\` you have already read) to fetch only newer posts, or \`seqs\` to fetch specific post numbers. Advances only your own \`lastReadSeq\`.`,
      Kind.Read,
      {
        type: 'object',
        properties: {
          since: {
            type: 'integer',
            minimum: 0,
            description: 'Return oldest messages strictly after this seq.',
          },
          seqs: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            description: 'Fetch exact message sequence numbers.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Maximum number of messages to return (default 20).',
          },
        },
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: SwarmReadBoardParams,
  ): ToolInvocation<SwarmReadBoardParams, ToolResult> {
    return new SwarmReadBoardInvocation(this.config, params);
  }
}
