/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AttachmentExternalContext } from '../../attachments/types.js';
import { normalizeMessagesWithInstructionBudget } from '../../protocol/provider/request-converter.js';
import type { Message } from '../../protocol/transcript/message.js';
import type {
  ModelStreamMessage,
  ModelStreamTool,
} from '../../provider/modelStreamRequest.js';
import { consumeCommandContinuations } from '../../services/messageQueueManager.js';
import {
  clearInFlightDrainBatch,
  consumeInFlightBatchCancellation,
  isMidTurnConsumableCommand,
  remove as removeFromQueue,
  setInFlightDrainBatch,
  type QueuedCommand,
} from '../../services/messageQueueManager.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import {
  countRequestTokens,
  type RequestTokenInput,
} from '../../utils/request-token-count.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  getRequestBaseHistory,
  type QueryRuntimeState,
} from '../../core/query-runtime-state.js';

/** 集中确定本轮历史边界、请求专用前缀、对话投影和容量计数。 */
export function prepareRequestConversation(
  options: {
    state: QueryRuntimeState;
    pendingTurnMessages: readonly Message[];
    startupMemoryPrefix: readonly Message[];
    workingDirectory?: string;
    projectRuleRoots?: readonly string[];
  } & Omit<RequestTokenInput, 'messages' | 'normalizedMessages'>,
) {
  const { state, pendingTurnMessages, startupMemoryPrefix } = options;
  const projectionOptions = options.projectionOptions ?? {};
  const history = getRequestBaseHistory(state, pendingTurnMessages);
  const prefixMessages = state.preProjectedMessages ? [] : startupMemoryPrefix;
  const inheritedPrefix = state.preProjectedMessages;
  const projectedBoundary = inheritedPrefix
    ? Math.min(state.preProjectedMessageCount ?? 0, history.length)
    : 0;
  // Keep an inherited provider prefix byte-for-byte. An opaque prefix can
  // already contain the full instruction budget, so it has no proven balance.
  const projected = normalizeMessagesWithInstructionBudget(
    [
      ...prefixMessages,
      ...history.slice(projectedBoundary),
      ...pendingTurnMessages,
    ],
    projectionOptions,
    inheritedPrefix?.length
      ? (state.preProjectedProjectInstructionRemainingBytes ?? {
          agentsMd: 0,
          rules: 0,
        })
      : undefined,
    options.workingDirectory,
    options.projectRuleRoots,
  );
  const messages: ModelStreamMessage[] = inheritedPrefix
    ? [...inheritedPrefix, ...projected.messages]
    : projected.messages;
  const tokenCount = countRequestTokens({
    model: options.model,
    systemPrompt: options.systemPrompt,
    tools: options.tools,
    projectionOptions,
    workingDirectory: options.workingDirectory,
    latestUsage: options.latestUsage,
    // 预投影前缀没有完整的 transcript 对应关系，计数只使用投影结果。
    messages: inheritedPrefix ? [] : projected.boundedMessages,
    normalizedMessages: messages,
  });
  return {
    history,
    prefixMessages,
    messages,
    tokenCount,
    limitedInstructionPaths: projected.limitedPaths,
    projectInstructionRemainingBytes: projected.remainingBytes,
  };
}

// ── Mid-turn queue drain helpers ──

export { getMidTurnEligibleCommands as drainMidTurnQueue } from '../../services/messageQueueManager.js';

/**
 * Remove consumed commands from the queue AFTER successful attachment generation.
 */
export function getConsumedMidTurnCommands(
  commands: readonly QueuedCommand[],
): QueuedCommand[] {
  return commands.filter(isMidTurnConsumableCommand);
}

export async function runInFlightDrainBatch<T>(
  commands: QueuedCommand[],
  operation: () => Promise<T>,
): Promise<{ value: T; dropConsumedBatch: boolean }> {
  if (commands.length > 0) {
    setInFlightDrainBatch(commands);
  }

  const settleCancellation = () => {
    const dropConsumedBatch = consumeInFlightBatchCancellation(commands);
    if (dropConsumedBatch) {
      removeFromQueue(commands);
    }
    return dropConsumedBatch;
  };

  try {
    const value = await operation();
    return {
      value,
      dropConsumedBatch: settleCancellation(),
    };
  } catch (error) {
    settleCancellation();
    throw error;
  } finally {
    clearInFlightDrainBatch(commands);
  }
}

export function removeConsumedMidTurnCommands(
  commands: QueuedCommand[],
): QueuedCommand[] {
  if (commands.length === 0) return [];
  const consumed = getConsumedMidTurnCommands(commands);
  if (consumed.length === 0) return [];
  consumeCommandContinuations(consumed);
  removeFromQueue(consumed, 'consumed');
  for (const cmd of consumed) {
    if (cmd.uuid) {
      runLogger.log(`[AgentLoop] Mid-turn command started: uuid=${cmd.uuid}`);
    }
  }
  runLogger.log(
    `[AgentLoop] Mid-turn drain: ${consumed.length} consumed command(s)`,
  );
  return consumed;
}

/**
 * Keep session discovery sources available between tool rounds so new memory
 * and MCP capabilities reach the next model request.
 */
export function buildInterTurnExternalContext(
  config: import('../../config/config.js').Config | undefined,
  toolRegistryOverride?: ToolRegistry,
  effectiveModel?: string,
  declaredTools?: readonly ModelStreamTool[],
): AttachmentExternalContext | undefined {
  const mgr = config?.getMemoryContextManager?.();
  const mcpClientManager = config?.getSessionMcpManager?.();
  const toolRegistry = toolRegistryOverride ?? config?.getToolRegistry?.();
  const agentRegistry = config?.getAgentRegistry?.();
  if (!mgr && !mcpClientManager && !toolRegistry && !agentRegistry)
    return undefined;
  return {
    effectiveModel,
    declaredTools,
    ...(mgr ? { memoryContextManager: mgr } : {}),
    ...(mcpClientManager ? { mcpClientManager } : {}),
    ...(toolRegistry ? { toolRegistry } : {}),
    ...(agentRegistry ? { agentRegistry } : {}),
  };
}
