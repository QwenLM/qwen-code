/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getCurrentAgentChat,
  getCurrentAgentId,
} from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import { getErrorMessage } from '../utils/errors.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';

export interface PruneToolResultParams {
  call_id: string;
  summary: string;
}

const PRUNE_TOOL_RESULT_DESCRIPTION =
  'Replace a noisy or irrelevant tool result from the current turn with a concise one-line summary in model context while preserving the original output in the user-facing transcript. Only current-turn results from compactable tools are pruned so the cached prompt prefix of earlier turns stays intact.';

const PRUNE_TOOL_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    call_id: {
      type: 'string',
      description:
        'The tool call id of the current-turn tool result to replace.',
    },
    summary: {
      type: 'string',
      description:
        'A concise one-line summary that replaces the tool result in model context (newlines are collapsed and long text is truncated).',
    },
  },
  required: ['call_id', 'summary'],
  additionalProperties: false,
  $schema: 'http://json-schema.org/draft-07/schema#',
} as const;

function errorResult(message: string, type: ToolErrorType): ToolResult {
  return {
    llmContent: message,
    returnDisplay: `Error: ${message}`,
    error: { message, type },
  };
}

class PruneToolResultInvocation extends BaseToolInvocation<
  PruneToolResultParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: PruneToolResultParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Prune tool result ${this.params.call_id}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();

    const agentChat = getCurrentAgentChat();
    if (getCurrentAgentId() && !agentChat) {
      return errorResult(
        'prune_tool_result has no active conversation for this agent.',
        ToolErrorType.EXECUTION_FAILED,
      );
    }

    const client = this.config.getGeminiClient?.();
    if (!client) {
      return errorResult(
        'No active LLM client is available to prune tool results.',
        ToolErrorType.EXECUTION_FAILED,
      );
    }

    try {
      const outcome = await client.pruneToolResult(
        this.params.call_id,
        this.params.summary,
        agentChat ? { chat: agentChat } : undefined,
      );

      if (!outcome.pruned) {
        const message =
          outcome.rejection?.message ??
          `Tool result "${this.params.call_id}" could not be pruned.`;
        return errorResult(message, ToolErrorType.INVALID_TOOL_PARAMS);
      }

      const savedNote =
        outcome.tokensSaved !== undefined
          ? ` (~${outcome.tokensSaved} tokens saved)`
          : '';
      const replacement = outcome.replacementText ?? '';
      return {
        llmContent: `Pruned tool result ${outcome.callId}${savedNote}: ${replacement}`,
        returnDisplay: `Pruned ${outcome.callId}${savedNote}: ${replacement}`,
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return errorResult(
        `Failed to prune tool result: ${getErrorMessage(error)}`,
        ToolErrorType.EXECUTION_FAILED,
      );
    }
  }
}

export class PruneToolResultTool extends BaseDeclarativeTool<
  PruneToolResultParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.PRUNE_TOOL_RESULT,
      ToolDisplayNames.PRUNE_TOOL_RESULT,
      PRUNE_TOOL_RESULT_DESCRIPTION,
      Kind.Think,
      PRUNE_TOOL_RESULT_SCHEMA,
      false, // isOutputMarkdown
      false, // canUpdateOutput
      true, // shouldDefer — keep per-request schema cost at zero until needed
      false, // alwaysLoad
      'prune junk tool result context summary compact reduce tokens',
    );
  }

  protected override validateToolParamValues(
    params: PruneToolResultParams,
  ): string | null {
    if (!params.call_id || !params.call_id.trim()) {
      return "The 'call_id' parameter must be a non-empty string.";
    }
    if (!params.summary || !params.summary.trim()) {
      return "The 'summary' parameter must be a non-empty string.";
    }
    return null;
  }

  protected createInvocation(
    params: PruneToolResultParams,
  ): ToolInvocation<PruneToolResultParams, ToolResult> {
    return new PruneToolResultInvocation(this.config, params);
  }
}
