/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../adapters/types';
import {
  backgroundShellTaskId,
  isActiveToolStatus,
  isBackgroundSubAgentToolCall,
} from '../adapters/toolClassification';
import { isAskUserQuestionToolName } from '../constants/toolNames';
import {
  isCompletedAskUserQuestion,
  toolContainsCallId,
} from '../components/messages/toolFormatting';
import type { DisplayItem } from '../components/MessageList';
import type { ChatNoiseMode } from './chat-noise-mode';

export interface NoiseRevealTarget {
  messageId?: string;
  callId?: string;
  records?: readonly string[];
}

export interface ApplyChatNoiseModeOptions {
  mode: ChatNoiseMode;
  sourceItems: readonly DisplayItem[];
  isResponding: boolean;
  activeTurnStartedAt?: number;
  fallbackLiveStartedAt?: number;
  pendingApprovalCallId?: string | null;
  revealedTargets?: readonly NoiseRevealTarget[];
}

export type MessageDisplayItem = Extract<DisplayItem, { type: 'message' }>;
export type ParallelAgentsDisplayItem = Extract<
  DisplayItem,
  { type: 'parallel_agents' }
>;
export type ToolGroupMessageItem = MessageDisplayItem & {
  message: Extract<Message, { role: 'tool_group' }>;
};

export function toolHasAskUserQuestion(tool: ACPToolCall): boolean {
  if (
    isAskUserQuestionToolName(tool.toolName) ||
    isCompletedAskUserQuestion(tool)
  ) {
    return true;
  }
  return tool.subTools?.some((sub) => toolHasAskUserQuestion(sub)) ?? false;
}

export function toolHasFailure(tool: ACPToolCall): boolean {
  if (tool.status === 'failed') return true;
  return tool.subTools?.some((sub) => toolHasFailure(sub)) ?? false;
}

export function toolIsRunning(tool: ACPToolCall): boolean {
  if (isActiveToolStatus(tool.status)) return true;
  return tool.subTools?.some((sub) => toolIsRunning(sub)) ?? false;
}

export function isToolExemptFromNoise(
  tool: ACPToolCall,
  pendingApprovalCallId?: string | null,
): boolean {
  if (
    pendingApprovalCallId &&
    toolContainsCallId(tool, pendingApprovalCallId)
  ) {
    return true;
  }
  return toolHasAskUserQuestion(tool) || toolHasFailure(tool);
}

export function isErrorSystemMessage(message: Message): boolean {
  return (
    message.role === 'system' &&
    (message.variant === 'error' || message.source === 'turn_error')
  );
}

export function isMidTurnSteerMessage(message: Message): boolean {
  return (
    (message.role === 'system' || message.role === 'user') &&
    message.source === 'mid_turn_message_injected'
  );
}

function isTurnFromSession(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !('backgroundTask' in data)) {
    return false;
  }
  const task = (data as { backgroundTask?: { fromSession?: unknown } })
    .backgroundTask;
  return Boolean(task?.fromSession);
}

export function isCrossSessionReplyStart(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'background_notification_turn_started' &&
    isTurnFromSession(item.message.data)
  );
}

export function isAgentDirectReply(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    item.message.agentMessage?.kind === 'agent_message'
  );
}

export function isExecutionWorkStep(item: DisplayItem): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type !== 'message') return false;
  return item.message.role === 'tool_group' || item.message.role === 'plan';
}

function recordsOverlap(
  itemRecords: readonly string[] | undefined,
  targetRecords: readonly string[] | undefined,
): boolean {
  if (!targetRecords?.length) return true;
  if (!itemRecords?.length) return false;
  return itemRecords.some((id) => targetRecords.includes(id));
}

function toolMatchesRevealTarget(
  tool: ACPToolCall,
  parentMessageId: string | undefined,
  parentRecords: readonly string[] | undefined,
  target: NoiseRevealTarget,
): boolean {
  if (target.callId) {
    if (!toolContainsCallId(tool, target.callId)) return false;
    return (
      !target.records?.length ||
      recordsOverlap(tool.sourceRecordIds, target.records) ||
      recordsOverlap(parentRecords, target.records)
    );
  }
  if (parentMessageId && target.messageId === parentMessageId) return true;
  if (target.records?.length) {
    return (
      recordsOverlap(tool.sourceRecordIds, target.records) ||
      recordsOverlap(parentRecords, target.records)
    );
  }
  return false;
}

function isToolRevealed(
  tool: ACPToolCall,
  parentMessageId: string | undefined,
  parentRecords: readonly string[] | undefined,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
): boolean {
  if (!revealedTargets?.length) return false;
  return revealedTargets.some((target) =>
    toolMatchesRevealTarget(tool, parentMessageId, parentRecords, target),
  );
}

export function isDisplayItemRevealed(
  item: DisplayItem,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
): boolean {
  if (!revealedTargets?.length) return false;
  if (item.type === 'message') {
    const message = item.message;
    const messageRecords =
      'sourceRecordIds' in message ? message.sourceRecordIds : undefined;
    return revealedTargets.some((target) => {
      if (target.callId) {
        if (message.role !== 'tool_group') return false;
        return message.tools.some((tool) =>
          toolMatchesRevealTarget(tool, message.id, messageRecords, target),
        );
      }
      if (target.messageId && message.id === target.messageId) return true;
      if (target.records?.length && messageRecords?.length) {
        return recordsOverlap(messageRecords, target.records);
      }
      return false;
    });
  }
  if (item.type === 'parallel_agents') {
    return revealedTargets.some((target) =>
      item.agents.some((agent) =>
        toolMatchesRevealTarget(agent, undefined, undefined, target),
      ),
    );
  }
  return false;
}

export function isTargetFullyVisible(
  visibleItems: readonly DisplayItem[],
  target: NoiseRevealTarget,
): boolean {
  if (target.callId) {
    return visibleItems.some((item) => {
      if (item.type === 'message' && item.message.role === 'tool_group') {
        const messageRecords = item.message.sourceRecordIds;
        return item.message.tools.some(
          (tool) =>
            toolContainsCallId(tool, target.callId!) &&
            (!target.records?.length ||
              recordsOverlap(tool.sourceRecordIds, target.records) ||
              recordsOverlap(messageRecords, target.records)),
        );
      }
      if (item.type === 'parallel_agents') {
        return item.agents.some(
          (agent) =>
            toolContainsCallId(agent, target.callId!) &&
            (!target.records?.length ||
              recordsOverlap(agent.sourceRecordIds, target.records)),
        );
      }
      return false;
    });
  }
  return visibleItems.some((item) => {
    if (item.type === 'message' && target.messageId) {
      if (item.message.id === target.messageId) return true;
    }
    if (target.records?.length) {
      if (item.type === 'message' && 'sourceRecordIds' in item.message) {
        return recordsOverlap(item.message.sourceRecordIds, target.records);
      }
      if (item.type === 'parallel_agents') {
        return item.agents.some((agent) =>
          recordsOverlap(agent.sourceRecordIds, target.records),
        );
      }
    }
    return false;
  });
}

function shouldKeepTool(
  tool: ACPToolCall,
  mode: ChatNoiseMode,
  pendingApprovalCallId: string | null | undefined,
  parentMessageId: string | undefined,
  parentRecords: readonly string[] | undefined,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
  exemptOnly = false,
): boolean {
  if (isToolExemptFromNoise(tool, pendingApprovalCallId)) return true;
  if (isToolRevealed(tool, parentMessageId, parentRecords, revealedTargets)) {
    return true;
  }
  if (exemptOnly) return false;
  if (mode === 'hide-successful') return toolIsRunning(tool);
  return false;
}

export function filterToolGroupItem(
  item: ToolGroupMessageItem,
  {
    mode,
    pendingApprovalCallId,
    revealedTargets,
    stripNonStreamingThoughts,
    exemptOnly = false,
  }: {
    mode: ChatNoiseMode;
    pendingApprovalCallId?: string | null;
    revealedTargets?: readonly NoiseRevealTarget[];
    stripNonStreamingThoughts: boolean;
    exemptOnly?: boolean;
  },
): ToolGroupMessageItem | null {
  const { message } = item;
  const kept = message.tools.filter((tool) =>
    shouldKeepTool(
      tool,
      mode,
      pendingApprovalCallId,
      message.id,
      message.sourceRecordIds,
      revealedTargets,
      exemptOnly,
    ),
  );
  if (kept.length === 0) return null;

  const nextThoughts =
    stripNonStreamingThoughts && message.thoughts
      ? message.thoughts.filter((thought) => thought.isStreaming)
      : message.thoughts;
  const thoughtsChanged =
    stripNonStreamingThoughts &&
    message.thoughts !== undefined &&
    (nextThoughts?.length ?? 0) !== message.thoughts.length;

  if (kept.length === message.tools.length && !thoughtsChanged) {
    return item;
  }

  return {
    ...item,
    message: {
      ...message,
      tools: kept,
      ...(thoughtsChanged
        ? nextThoughts && nextThoughts.length > 0
          ? { thoughts: nextThoughts }
          : { thoughts: undefined }
        : {}),
    },
  };
}

export function filterParallelAgentsItem(
  item: ParallelAgentsDisplayItem,
  {
    mode,
    pendingApprovalCallId,
    revealedTargets,
    exemptOnly = false,
  }: {
    mode: ChatNoiseMode;
    pendingApprovalCallId?: string | null;
    revealedTargets?: readonly NoiseRevealTarget[];
    exemptOnly?: boolean;
  },
): ParallelAgentsDisplayItem | null {
  const kept = item.agents.filter((agent) =>
    shouldKeepTool(
      agent,
      mode,
      pendingApprovalCallId,
      undefined,
      undefined,
      revealedTargets,
      exemptOnly,
    ),
  );
  if (kept.length === 0) return null;
  if (kept.length === item.agents.length) return item;
  return { ...item, agents: kept };
}

function toolHasPendingAskUserQuestion(tool: ACPToolCall): boolean {
  if (
    isAskUserQuestionToolName(tool.toolName) &&
    !isCompletedAskUserQuestion(tool) &&
    tool.status !== 'failed'
  ) {
    return true;
  }
  return (
    tool.subTools?.some((sub) => toolHasPendingAskUserQuestion(sub)) ?? false
  );
}

export function hasPendingApprovalOrQuestion(
  items: readonly DisplayItem[],
  pendingApprovalCallId: string | null | undefined,
): boolean {
  return items.some((item) => {
    if (item.type === 'message' && item.message.role === 'tool_group') {
      return item.message.tools.some(
        (tool) =>
          (Boolean(pendingApprovalCallId) &&
            toolContainsCallId(tool, pendingApprovalCallId!)) ||
          toolHasPendingAskUserQuestion(tool),
      );
    }
    if (item.type === 'parallel_agents') {
      return item.agents.some(
        (agent) =>
          (Boolean(pendingApprovalCallId) &&
            toolContainsCallId(agent, pendingApprovalCallId!)) ||
          toolHasPendingAskUserQuestion(agent),
      );
    }
    return false;
  });
}

const SHELL_TOOL_NAMES = new Set([
  'shell',
  'bash',
  'run_shell_command',
  'exec',
]);

function isNonBlockingBackgroundTool(tool: ACPToolCall): boolean {
  if (backgroundShellTaskId(tool) !== undefined) return true;
  if (isBackgroundSubAgentToolCall(tool)) return true;
  return (
    tool.args?.['is_background'] === true &&
    SHELL_TOOL_NAMES.has(tool.toolName.toLowerCase())
  );
}

function toolIsBlockingRunning(tool: ACPToolCall): boolean {
  return isActiveToolStatus(tool.status) && !isNonBlockingBackgroundTool(tool);
}

export function rangeHasRunningTool(
  items: readonly DisplayItem[],
  from: number,
  to: number,
): boolean {
  for (let i = from; i <= to; i++) {
    const item = items[i];
    if (!item) continue;
    if (item.type === 'message' && item.message.role === 'tool_group') {
      if (item.message.tools.some(toolIsBlockingRunning)) return true;
    } else if (item.type === 'parallel_agents') {
      if (item.agents.some(toolIsBlockingRunning)) return true;
    }
  }
  return false;
}

export function hasNonEmptyText(content: unknown): boolean {
  return typeof content === 'string' && content.trim().length > 0;
}

export function findTurnAnswerRange(
  items: readonly DisplayItem[],
  from = 0,
  to = items.length - 1,
): { start: number; end: number } {
  let hasLaterWork = false;
  let answerEnd = -1;
  for (let i = to; i >= from; i--) {
    const item = items[i]!;
    if (
      item.type === 'message' &&
      item.message.role === 'system' &&
      item.message.source === 'background_notification_turn_started'
    ) {
      hasLaterWork = false;
    } else if (isExecutionWorkStep(item)) {
      hasLaterWork = true;
    } else if (
      !hasLaterWork &&
      item.type === 'message' &&
      ((item.message.role === 'assistant' &&
        !isAgentDirectReply(item) &&
        hasNonEmptyText(item.message.content)) ||
        (item.message.role === 'system' &&
          item.message.source === 'background_notification'))
    ) {
      answerEnd = i;
      break;
    }
  }
  if (answerEnd < 0) return { start: -1, end: -1 };
  let answerStart = answerEnd;
  let crossedCompletion = false;
  for (let i = answerEnd - 1; i >= from; i--) {
    const item = items[i]!;
    if (item.type !== 'message') break;
    if (item.message.role === 'system' && item.message.source === 'mod_log') {
      continue;
    }
    if (
      item.message.role === 'system' &&
      item.message.source === 'background_task_completed'
    ) {
      crossedCompletion = true;
    } else if (crossedCompletion && item.message.role === 'assistant') {
      answerStart = i;
      crossedCompletion = false;
    } else {
      break;
    }
  }
  return { start: answerStart, end: answerEnd };
}

export function makeLiveIndicatorItem(
  turnId: string,
  liveStartedAt: number,
): DisplayItem {
  return {
    type: 'turn_collapse',
    key: `noise-live:${turnId}`,
    tools: [],
    turnCollapse: {
      turnId,
      collapsed: false,
      hiddenCount: 0,
      liveStartedAt,
    },
  };
}
