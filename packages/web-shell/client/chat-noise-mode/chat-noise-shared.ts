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
import { getMcpAppDisplay } from '../components/messages/McpApp';
import type { ChartLanguageRegistry } from '../components/messages/MarkdownChartRenderer';
import type { DisplayItem } from '../components/MessageList';
import { messageSegmentKey } from '../components/message-locate-records';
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
  chartRegistry?: ChartLanguageRegistry | null;
}

export type MessageDisplayItem = Extract<DisplayItem, { type: 'message' }>;
export type ParallelAgentsDisplayItem = Extract<
  DisplayItem,
  { type: 'parallel_agents' }
>;
export type ToolGroupMessageItem = MessageDisplayItem & {
  message: Extract<Message, { role: 'tool_group' }>;
};
type ToolGroupThought = NonNullable<
  Extract<Message, { role: 'tool_group' }>['thoughts']
>[number];
type ThinkingMessage = Extract<Message, { role: 'thinking' }>;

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

function toolHasMcpAppResult(tool: ACPToolCall): boolean {
  if (getMcpAppDisplay(tool.rawOutput) !== undefined) return true;
  return tool.subTools?.some((sub) => toolHasMcpAppResult(sub)) ?? false;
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
  return (
    toolHasAskUserQuestion(tool) ||
    toolHasFailure(tool) ||
    toolHasMcpAppResult(tool)
  );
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
  if (!data || typeof data !== 'object') return false;
  // A Managed Turn names its source only here, so it stays in view as well.
  if ('startedBy' in data) return true;
  if (!('backgroundTask' in data)) return false;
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

// Records live on the node that owns the call: a parent agent's records
// exclude its sub-agent blocks, so a nested call id must be checked against
// the sub-node's own records (id-only when the node carries none).
function toolOwningNodeMatchesCallId(
  tool: ACPToolCall,
  callId: string,
  records?: readonly string[],
): boolean {
  if (tool.callId === callId) {
    return (
      !records?.length ||
      !tool.sourceRecordIds?.length ||
      tool.sourceRecordIds.some((id) => records.includes(id))
    );
  }
  return (
    tool.subTools?.some((sub) =>
      toolOwningNodeMatchesCallId(sub, callId, records),
    ) ?? false
  );
}

function toolMatchesRevealTarget(
  tool: ACPToolCall,
  parentMessageId: string | undefined,
  parentRecords: readonly string[] | undefined,
  target: NoiseRevealTarget,
): boolean {
  if (target.callId) {
    return toolOwningNodeMatchesCallId(tool, target.callId, target.records);
  }
  if (parentMessageId && target.messageId === parentMessageId) return true;
  if (target.records?.length) {
    if (tool.sourceRecordIds?.length) {
      if (tool.sourceRecordIds.some((id) => target.records!.includes(id))) {
        return true;
      }
    } else if (parentRecords?.some((id) => target.records!.includes(id))) {
      return true;
    }
    return (
      tool.subTools?.some((sub) =>
        toolMatchesRevealTarget(sub, undefined, undefined, target),
      ) ?? false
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

function thoughtMatchesRevealTarget(
  thought: ToolGroupThought,
  target: NoiseRevealTarget,
): boolean {
  if (target.callId) return false;
  if (target.messageId && thought.id === target.messageId) return true;
  if (target.records?.length) {
    return (
      !!thought.sourceRecordIds?.length &&
      thought.sourceRecordIds.some((id) => target.records!.includes(id))
    );
  }
  return false;
}

function isThoughtRevealed(
  thought: ToolGroupThought,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
): boolean {
  if (!revealedTargets?.length) return false;
  return revealedTargets.some((target) =>
    thoughtMatchesRevealTarget(thought, target),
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
      if (target.messageId) {
        if (message.id === target.messageId) return true;
        if (
          message.role === 'tool_group' &&
          message.thoughts?.some((thought) =>
            thoughtMatchesRevealTarget(thought, target),
          )
        ) {
          return true;
        }
      }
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
  sourceItems?: readonly DisplayItem[],
): boolean {
  if (target.callId) {
    return visibleItems.some((item) => {
      if (item.type === 'message' && item.message.role === 'tool_group') {
        return item.message.tools.some((tool) =>
          toolOwningNodeMatchesCallId(tool, target.callId!, target.records),
        );
      }
      if (item.type === 'parallel_agents') {
        return item.agents.some((agent) =>
          toolOwningNodeMatchesCallId(agent, target.callId!, target.records),
        );
      }
      return false;
    });
  }
  if (target.messageId) {
    const exactVisible = visibleItems.some((item) => {
      if (item.type !== 'message') return false;
      if (item.message.id === target.messageId) return true;
      return (
        item.message.role === 'tool_group' &&
        item.message.thoughts?.some(
          (thought) => thought.id === target.messageId,
        ) === true
      );
    });
    if (exactVisible) return true;
    if (!sourceItems) return false;
    const targetInSource = sourceItems.some((item) => {
      if (item.type !== 'message') return false;
      if (item.message.id === target.messageId) return true;
      return (
        item.message.role === 'tool_group' &&
        item.message.thoughts?.some(
          (thought) => thought.id === target.messageId,
        ) === true
      );
    });
    if (targetInSource) return false;
  }
  if (target.records?.length) {
    const targetSegment = target.messageId
      ? messageSegmentKey(target.messageId)
      : undefined;
    return visibleItems.some((item) => {
      if (item.type === 'message') {
        if (
          targetSegment !== undefined &&
          item.message.id &&
          messageSegmentKey(item.message.id) !== targetSegment
        ) {
          return false;
        }
        if (
          'sourceRecordIds' in item.message &&
          recordsOverlap(item.message.sourceRecordIds, target.records)
        ) {
          return true;
        }
        return (
          item.message.role === 'tool_group' &&
          item.message.thoughts?.some((thought) =>
            recordsOverlap(thought.sourceRecordIds, target.records),
          ) === true
        );
      }
      if (item.type === 'parallel_agents') {
        return item.agents.some((agent) =>
          recordsOverlap(agent.sourceRecordIds, target.records),
        );
      }
      return false;
    });
  }
  return false;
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

function thoughtToDisplayItem(
  item: ToolGroupMessageItem,
  thought: ToolGroupThought,
  index: number,
): DisplayItem {
  const id = thought.id ?? `${item.message.id}:thought:${index}`;
  const message: ThinkingMessage = {
    id,
    role: 'thinking',
    content: thought.content,
    ...(thought.isStreaming ? { isStreaming: true } : {}),
    ...(thought.parentToolCallId
      ? { parentToolCallId: thought.parentToolCallId }
      : {}),
    ...(thought.sourceRecordIds?.length
      ? { sourceRecordIds: thought.sourceRecordIds }
      : {}),
    ...(thought.segmentId ? { segmentId: thought.segmentId } : {}),
    ...(item.message.timestamp !== undefined
      ? { timestamp: item.message.timestamp }
      : {}),
  };
  return { type: 'message', key: `thought:${id}`, message };
}

export function filterToolGroupItems(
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
): DisplayItem[] {
  const { message } = item;
  const keptTools = message.tools.filter((tool) =>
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
  const originalThoughts = message.thoughts ?? [];
  const keptToolIds = new Set(keptTools.map((tool) => tool.callId));
  const keptThoughts: ToolGroupThought[] = [];
  for (const thought of originalThoughts) {
    const keepThought = stripNonStreamingThoughts
      ? Boolean(thought.isStreaming) ||
        isThoughtRevealed(thought, revealedTargets)
      : true;
    if (!keepThought) continue;
    if (
      thought.beforeToolCallId === undefined ||
      keptToolIds.has(thought.beforeToolCallId)
    ) {
      keptThoughts.push(thought);
      continue;
    }
    const originalIdx = message.tools.findIndex(
      (tool) => tool.callId === thought.beforeToolCallId,
    );
    const nextKept =
      originalIdx >= 0
        ? message.tools
            .slice(originalIdx + 1)
            .find((tool) => keptToolIds.has(tool.callId))
        : undefined;
    if (nextKept) {
      keptThoughts.push({ ...thought, beforeToolCallId: nextKept.callId });
    } else {
      const { beforeToolCallId: _removed, ...rest } = thought;
      void _removed;
      keptThoughts.push(rest);
    }
  }

  if (keptTools.length > 0) {
    const toolsChanged = keptTools.length !== message.tools.length;
    const thoughtsChanged =
      message.thoughts !== undefined &&
      (keptThoughts.length !== originalThoughts.length ||
        keptThoughts.some(
          (thought, index) => thought !== originalThoughts[index],
        ));
    if (!toolsChanged && !thoughtsChanged) return [item];
    return [
      {
        ...item,
        message: {
          ...message,
          tools: keptTools,
          ...(keptThoughts.length > 0
            ? { thoughts: keptThoughts }
            : message.thoughts !== undefined
              ? { thoughts: undefined }
              : {}),
        },
      },
    ];
  }

  if (exemptOnly) return [];
  const standaloneThoughts = stripNonStreamingThoughts
    ? keptThoughts.filter((thought) =>
        isThoughtRevealed(thought, revealedTargets),
      )
    : keptThoughts;
  return standaloneThoughts.map((thought, index) =>
    thoughtToDisplayItem(item, thought, index),
  );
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
