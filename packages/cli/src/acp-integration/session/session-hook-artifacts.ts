/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import type { ToolArtifact } from '@qwen-code/qwen-code-core';
import { backgroundTurnContext } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import { getInvocationContext } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { notifyDaemon } from '../child-protocol.js';

export async function emitHookArtifactsNotification(
  client: Pick<AgentSideConnection, 'extNotification'>,
  sessionId: string,
  args: {
    hookEventName: 'PostToolUse' | 'PostToolUseFailure';
    toolName?: string;
    toolCallId?: string;
    artifacts?: ToolArtifact[];
  },
): Promise<void> {
  if (!args.artifacts || args.artifacts.length === 0) {
    return;
  }

  const invocation = getInvocationContext();
  const background = backgroundTurnContext.getStore();
  const daemonPromptId =
    background?.active && background.sessionId === sessionId
      ? background.turn.turnId
      : invocation?.sessionId === sessionId
        ? invocation.promptId
        : undefined;
  const promptId = promptIdContext.getStore();

  try {
    await notifyDaemon(client, CHILD_NOTIFICATIONS.artifactEvent, {
      v: 1,
      sessionId,
      source: 'hook',
      hookEventName: args.hookEventName,
      toolName: args.toolName,
      toolCallId: args.toolCallId,
      ...(daemonPromptId ? { daemonPromptId } : {}),
      ...(promptId ? { promptId } : {}),
      artifacts: args.artifacts,
    });
  } catch (error) {
    writeStderrLine(
      `Hook artifact notification dropped for ${args.toolName ?? args.hookEventName}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
