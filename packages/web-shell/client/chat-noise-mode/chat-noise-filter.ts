/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../adapters/types';
import { isActiveToolStatus } from '../adapters/toolClassification';
import { isAskUserQuestionToolName } from '../constants/toolNames';
import {
  isCompletedAskUserQuestion,
  toolContainsCallId,
} from '../components/messages/toolFormatting';
import { isTurnStartMessage } from '../components/artifacts/attach-turn-outputs';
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

type MessageDisplayItem = Extract<DisplayItem, { type: 'message' }>;
type ParallelAgentsDisplayItem = Extract<
  DisplayItem,
  { type: 'parallel_agents' }
>;
type ToolGroupMessageItem = MessageDisplayItem & {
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

function isCrossSessionReplyStart(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'background_notification_turn_started' &&
    isTurnFromSession(item.message.data)
  );
}

function isAgentDirectReply(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    Boolean(item.message.author)
  );
}

function isExecutionWorkStep(item: DisplayItem): boolean {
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

function isDisplayItemRevealed(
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

function filterToolGroupItem(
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

function filterParallelAgentsItem(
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

function isPlainNonEmptyAssistant(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    !item.message.author &&
    item.message.content.trim().length > 0
  );
}

function expandContiguousAnswerRange(
  items: readonly DisplayItem[],
  segStart: number,
  answerIdx: number,
  retained: Set<number>,
): void {
  retained.add(answerIdx);
  let crossedCompletion = false;
  for (let i = answerIdx - 1; i >= segStart; i--) {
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
    } else if (crossedCompletion && isPlainNonEmptyAssistant(item)) {
      retained.add(i);
      crossedCompletion = false;
    } else {
      break;
    }
  }
}

function collectZenRetainedAssistantIndices(
  sourceItems: readonly DisplayItem[],
  start: number,
  end: number,
  isActiveTurn: boolean,
): {
  retained: Set<number>;
  hasTrailingAnswer: boolean;
} {
  const retained = new Set<number>();
  const boundaries: number[] = [];
  for (let i = start + 1; i <= end; i++) {
    const item = sourceItems[i]!;
    if (
      (item.type === 'message' && isMidTurnSteerMessage(item.message)) ||
      isCrossSessionReplyStart(item)
    ) {
      boundaries.push(i);
    }
  }

  const segments: Array<[number, number, boolean]> = [];
  let segStart = start + 1;
  for (const boundary of boundaries) {
    if (segStart <= boundary - 1) {
      segments.push([segStart, boundary - 1, false]);
    }
    segStart = boundary + 1;
  }
  if (segStart <= end) {
    segments.push([segStart, end, true]);
  }

  let hasTrailingAnswer = false;
  for (const [from, to, isTrailing] of segments) {
    if (!isTrailing) {
      // Retain the last completed non-empty assistant reply before a mid-turn
      // steer or cross-session boundary so the conversation reads in order.
      let lastCompletedIdx = -1;
      for (let i = to; i >= from; i--) {
        const item = sourceItems[i]!;
        if (
          isPlainNonEmptyAssistant(item) &&
          item.type === 'message' &&
          item.message.role === 'assistant' &&
          !item.message.isStreaming
        ) {
          lastCompletedIdx = i;
          break;
        }
      }
      if (lastCompletedIdx >= 0) {
        expandContiguousAnswerRange(
          sourceItems,
          from,
          lastCompletedIdx,
          retained,
        );
      }
      continue;
    }

    let hasLaterWork = false;
    let trailingAnswerIdx = -1;
    for (let i = to; i >= from; i--) {
      const item = sourceItems[i]!;
      if (isExecutionWorkStep(item)) {
        hasLaterWork = true;
      } else if (!hasLaterWork && isPlainNonEmptyAssistant(item)) {
        trailingAnswerIdx = i;
        break;
      }
    }

    if (trailingAnswerIdx >= 0) {
      expandContiguousAnswerRange(
        sourceItems,
        from,
        trailingAnswerIdx,
        retained,
      );
      hasTrailingAnswer = true;
    } else if (!isActiveTurn) {
      for (let i = to; i >= from; i--) {
        if (isPlainNonEmptyAssistant(sourceItems[i]!)) {
          expandContiguousAnswerRange(sourceItems, from, i, retained);
          hasTrailingAnswer = true;
          break;
        }
      }
    }
  }

  return { retained, hasTrailingAnswer };
}

function isZenNoiseSystemSource(source: string | undefined): boolean {
  return (
    source === 'background_notification' ||
    source === 'background_notification_turn_started' ||
    source === 'background_task_completed' ||
    source === 'vision_bridge_notice' ||
    source === 'mod_log'
  );
}

function filterZenItem(
  item: DisplayItem,
  {
    retainAssistant,
    pendingApprovalCallId,
    revealedTargets,
  }: {
    retainAssistant: boolean;
    pendingApprovalCallId?: string | null;
    revealedTargets?: readonly NoiseRevealTarget[];
  },
): DisplayItem | null {
  if (item.type === 'parallel_agents') {
    return filterParallelAgentsItem(item, {
      mode: 'zen',
      pendingApprovalCallId,
      revealedTargets,
    });
  }
  if (item.type === 'turn_outputs') return item;
  if (item.type !== 'message') return null;

  const { message } = item;
  switch (message.role) {
    case 'tool_group':
      return filterToolGroupItem(item as ToolGroupMessageItem, {
        mode: 'zen',
        pendingApprovalCallId,
        revealedTargets,
        stripNonStreamingThoughts: true,
      });
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_ready':
    case 'insight_error':
      return item;
    case 'insight_progress':
    case 'thinking':
    case 'plan':
      return isDisplayItemRevealed(item, revealedTargets) ? item : null;
    case 'assistant':
      if (
        retainAssistant ||
        isAgentDirectReply(item) ||
        isDisplayItemRevealed(item, revealedTargets)
      ) {
        return item;
      }
      return null;
    case 'system':
      if (
        isDisplayItemRevealed(item, revealedTargets) ||
        isMidTurnSteerMessage(message) ||
        isErrorSystemMessage(message) ||
        message.source === 'prompt_cancelled' ||
        isCrossSessionReplyStart(item)
      ) {
        return item;
      }
      return isZenNoiseSystemSource(message.source) ? null : item;
    default: {
      const _exhaustive: never = message;
      void _exhaustive;
      return item;
    }
  }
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

function hasPendingApprovalOrQuestion(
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

function rangeHasRunningTool(
  items: readonly DisplayItem[],
  from: number,
  to: number,
): boolean {
  for (let i = from; i <= to; i++) {
    const item = items[i];
    if (!item) continue;
    if (item.type === 'message' && item.message.role === 'tool_group') {
      if (item.message.tools.some(toolIsRunning)) return true;
    } else if (item.type === 'parallel_agents') {
      if (item.agents.some(toolIsRunning)) return true;
    }
  }
  return false;
}

function makeLiveIndicatorItem(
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

function applyZenMode(options: ApplyChatNoiseModeOptions): DisplayItem[] {
  const {
    sourceItems,
    isResponding,
    activeTurnStartedAt,
    fallbackLiveStartedAt,
    pendingApprovalCallId,
    revealedTargets,
  } = options;

  const userIdxs: number[] = [];
  for (let i = 0; i < sourceItems.length; i++) {
    const item = sourceItems[i]!;
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      userIdxs.push(i);
    }
  }

  const result: DisplayItem[] = [];
  const prefixEnd = userIdxs.length > 0 ? userIdxs[0]! : sourceItems.length;
  for (let i = 0; i < prefixEnd; i++) {
    const filtered = filterZenItem(sourceItems[i]!, {
      retainAssistant: true,
      pendingApprovalCallId,
      revealedTargets,
    });
    if (filtered) result.push(filtered);
  }

  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k]!;
    const end =
      (k + 1 < userIdxs.length ? userIdxs[k + 1]! : sourceItems.length) - 1;
    const head = sourceItems[start] as MessageDisplayItem;
    const turnId = head.message.id;
    const isLastTurn = k === userIdxs.length - 1;
    const isActiveTurn =
      isLastTurn &&
      (isResponding || rangeHasRunningTool(sourceItems, start + 1, end));

    const { retained, hasTrailingAnswer } = collectZenRetainedAssistantIndices(
      sourceItems,
      start,
      end,
      isActiveTurn,
    );

    const turnOut: DisplayItem[] = [head];
    for (let i = start + 1; i <= end; i++) {
      const filtered = filterZenItem(sourceItems[i]!, {
        retainAssistant: retained.has(i),
        pendingApprovalCallId,
        revealedTargets,
      });
      if (filtered) turnOut.push(filtered);
    }

    if (
      isActiveTurn &&
      !hasTrailingAnswer &&
      !hasPendingApprovalOrQuestion(turnOut, pendingApprovalCallId)
    ) {
      const startedAt =
        activeTurnStartedAt ??
        head.message.timestamp ??
        fallbackLiveStartedAt ??
        0;
      turnOut.push(makeLiveIndicatorItem(turnId, startedAt));
    }

    for (const item of turnOut) result.push(item);
  }

  return result;
}

function itemIdentityKey(item: DisplayItem): string | null {
  if (item.type === 'message') return `msg:${item.message.id}`;
  if (item.type === 'parallel_agents') return `group:${item.key}`;
  return null;
}

function isFoldableStepCandidate(item: DisplayItem): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type !== 'message') return false;
  switch (item.message.role) {
    case 'tool_group':
      return !item.message.tools.some(isCompletedAskUserQuestion);
    case 'plan':
    case 'thinking':
      return true;
    case 'assistant':
      return !isAgentDirectReply(item);
    case 'system':
      if (item.message.source === 'background_notification') return true;
      if (isCrossSessionReplyStart(item)) return false;
      return (
        item.message.source === 'background_notification_turn_started' ||
        item.message.source === 'background_task_completed' ||
        item.message.source === 'vision_bridge_notice'
      );
    default:
      return false;
  }
}

function findTurnAnswerRange(turnBody: readonly DisplayItem[]): {
  start: number;
  end: number;
} {
  let hasLaterWork = false;
  let answerEnd = -1;
  for (let i = turnBody.length - 1; i >= 0; i--) {
    const item = turnBody[i]!;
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
        !item.message.author &&
        item.message.content.trim().length > 0) ||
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
  for (let i = answerEnd - 1; i >= 0; i--) {
    const item = turnBody[i]!;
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

function filterToolLikeItem(
  item: DisplayItem,
  mode: ChatNoiseMode,
  pendingApprovalCallId: string | null | undefined,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
  exemptOnly = false,
): DisplayItem | null {
  if (item.type === 'message' && item.message.role === 'tool_group') {
    return filterToolGroupItem(item as ToolGroupMessageItem, {
      mode,
      pendingApprovalCallId,
      revealedTargets,
      stripNonStreamingThoughts: false,
      exemptOnly,
    });
  }
  if (item.type === 'parallel_agents') {
    return filterParallelAgentsItem(item, {
      mode,
      pendingApprovalCallId,
      revealedTargets,
      exemptOnly,
    });
  }
  return item;
}

function toolItemCount(item: DisplayItem): number {
  if (item.type === 'message' && item.message.role === 'tool_group') {
    return item.message.tools.length;
  }
  if (item.type === 'parallel_agents') {
    return item.agents.length;
  }
  return 1;
}

function resolveExemptSurface(
  src: DisplayItem,
  mode: ChatNoiseMode,
  pendingApprovalCallId: string | null | undefined,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
): DisplayItem | null {
  const isToolOrAgent =
    src.type === 'parallel_agents' ||
    (src.type === 'message' && src.message.role === 'tool_group');
  if (isToolOrAgent) {
    return filterToolLikeItem(
      src,
      mode,
      pendingApprovalCallId,
      revealedTargets,
      true,
    );
  }
  return isDisplayItemRevealed(src, revealedTargets) ? src : null;
}

function surfaceHiddenGroupItems(
  hiddenIds: ReadonlySet<string>,
  sourceByMessageId: ReadonlyMap<string, DisplayItem>,
  existingKeys: ReadonlySet<string>,
  emittedSurfacedKeys: Set<string>,
  mode: ChatNoiseMode,
  pendingApprovalCallId: string | null | undefined,
  revealedTargets: readonly NoiseRevealTarget[] | undefined,
): { surfaced: DisplayItem[]; remainingAny: boolean } {
  const surfaced: DisplayItem[] = [];
  let remainingAny = false;
  for (const hiddenId of hiddenIds) {
    const src = sourceByMessageId.get(hiddenId);
    if (!src) continue;
    const filtered = filterToolLikeItem(
      src,
      mode,
      pendingApprovalCallId,
      revealedTargets,
    );
    if (!filtered) continue;
    const srcKey = itemIdentityKey(src);
    const alreadyVisible =
      srcKey !== null &&
      (existingKeys.has(srcKey) || emittedSurfacedKeys.has(srcKey));
    if (alreadyVisible) continue;
    const exemptSurface = resolveExemptSurface(
      src,
      mode,
      pendingApprovalCallId,
      revealedTargets,
    );
    if (exemptSurface) {
      surfaced.push(exemptSurface);
      if (srcKey) emittedSurfacedKeys.add(srcKey);
      if (toolItemCount(filtered) > toolItemCount(exemptSurface)) {
        remainingAny = true;
      }
    } else {
      remainingAny = true;
    }
  }
  return { surfaced, remainingAny };
}

function applyToolFilterMode(
  items: readonly DisplayItem[],
  options: ApplyChatNoiseModeOptions,
): DisplayItem[] {
  const {
    mode,
    sourceItems,
    isResponding,
    activeTurnStartedAt,
    fallbackLiveStartedAt,
    pendingApprovalCallId,
    revealedTargets,
  } = options;

  const sourceByTurnId = new Map<string, DisplayItem[]>();
  const sourceByMessageId = new Map<string, DisplayItem>();
  let activeSourceTurnId: string | null = null;
  for (const item of sourceItems) {
    if (item.type === 'message') {
      sourceByMessageId.set(item.message.id, item);
      if (isTurnStartMessage(item.message)) {
        activeSourceTurnId = item.message.id;
        sourceByTurnId.set(activeSourceTurnId, []);
        continue;
      }
    }
    if (activeSourceTurnId !== null) {
      sourceByTurnId.get(activeSourceTurnId)!.push(item);
    }
  }

  const existingKeys = new Set<string>();
  for (const item of items) {
    const key = itemIdentityKey(item);
    if (key) existingKeys.add(key);
  }

  const emittedSurfacedKeys = new Set<string>();
  const result: DisplayItem[] = [];
  let lastTurnId: string | null = null;
  let lastTurnPromptTs: number | undefined;
  let lastTurnResultStart = 0;

  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      lastTurnId = item.message.id;
      lastTurnPromptTs = item.message.timestamp;
      lastTurnResultStart = result.length;
      result.push(item);
      continue;
    }

    if (item.type === 'turn_collapse') {
      const turnBody = sourceByTurnId.get(item.turnCollapse.turnId) ?? [];
      const answerRange = findTurnAnswerRange(turnBody);
      const isFinalAt = (idx: number) =>
        answerRange.start >= 0 &&
        idx >= answerRange.start &&
        idx <= answerRange.end;

      const surfaced: DisplayItem[] = [];
      let remainingFoldableCount = 0;

      for (let i = 0; i < turnBody.length; i++) {
        const src = turnBody[i]!;
        if (!isFoldableStepCandidate(src) || isFinalAt(i)) continue;
        const filtered = filterToolLikeItem(
          src,
          mode,
          pendingApprovalCallId,
          revealedTargets,
        );
        if (!filtered) continue;

        if (item.turnCollapse.collapsed) {
          const srcKey = itemIdentityKey(src);
          const alreadyVisible =
            srcKey !== null &&
            (existingKeys.has(srcKey) || emittedSurfacedKeys.has(srcKey));
          if (!alreadyVisible) {
            const exemptSurface = resolveExemptSurface(
              src,
              mode,
              pendingApprovalCallId,
              revealedTargets,
            );
            if (exemptSurface) {
              surfaced.push(exemptSurface);
              if (srcKey) emittedSurfacedKeys.add(srcKey);
              if (toolItemCount(filtered) <= toolItemCount(exemptSurface)) {
                continue;
              }
            }
          }
        }
        remainingFoldableCount++;
      }

      const isHideAllLive =
        mode === 'hide-all' && item.turnCollapse.liveStartedAt !== undefined;
      if (
        isHideAllLive ||
        remainingFoldableCount !== item.turnCollapse.hiddenCount
      ) {
        result.push({
          ...item,
          ...(isHideAllLive ? { tools: [] } : {}),
          turnCollapse: {
            ...item.turnCollapse,
            hiddenCount: remainingFoldableCount,
            ...(isHideAllLive ? { toolCallCount: undefined } : {}),
          },
        });
      } else {
        result.push(item);
      }
      for (const s of surfaced) result.push(s);
      continue;
    }

    if (
      (item.type === 'background_round_collapse' &&
        item.backgroundRoundCollapse.collapsed) ||
      (item.type === 'watch_fix_check_collapse' &&
        item.watchFixCheckCollapse.collapsed)
    ) {
      const hiddenIds =
        item.type === 'background_round_collapse'
          ? item.backgroundRoundCollapse.hiddenMessageIdSet
          : item.watchFixCheckCollapse.hiddenMessageIdSet;
      const { surfaced, remainingAny } = surfaceHiddenGroupItems(
        hiddenIds,
        sourceByMessageId,
        existingKeys,
        emittedSurfacedKeys,
        mode,
        pendingApprovalCallId,
        revealedTargets,
      );
      if (mode !== 'hide-all' || remainingAny) {
        result.push(item);
      }
      for (const s of surfaced) result.push(s);
      continue;
    }

    if (
      item.type === 'parallel_agents' ||
      (item.type === 'message' && item.message.role === 'tool_group')
    ) {
      const filtered = filterToolLikeItem(
        item,
        mode,
        pendingApprovalCallId,
        revealedTargets,
      );
      if (filtered) result.push(filtered);
      continue;
    }

    result.push(item);
  }

  const lastTurnBody =
    lastTurnId !== null ? (sourceByTurnId.get(lastTurnId) ?? []) : [];
  const lastTurnIsActive =
    isResponding ||
    rangeHasRunningTool(lastTurnBody, 0, lastTurnBody.length - 1);

  if (mode === 'hide-all' && lastTurnIsActive && lastTurnId !== null) {
    const lastTurnSlice = result.slice(lastTurnResultStart);
    const hasLiveIndicator = lastTurnSlice.some(
      (item) =>
        (item.type === 'turn_collapse' &&
          item.turnCollapse.liveStartedAt !== undefined) ||
        (item.type === 'message' &&
          (item.message.role === 'thinking' ||
            item.message.role === 'assistant') &&
          item.message.isStreaming === true),
    );
    if (
      !hasLiveIndicator &&
      !hasPendingApprovalOrQuestion(lastTurnSlice, pendingApprovalCallId)
    ) {
      const startedAt =
        activeTurnStartedAt ?? lastTurnPromptTs ?? fallbackLiveStartedAt ?? 0;
      result.push(makeLiveIndicatorItem(lastTurnId, startedAt));
    }
  }

  return result;
}

export function applyChatNoiseMode(
  items: readonly DisplayItem[],
  options: ApplyChatNoiseModeOptions,
): DisplayItem[] {
  if (options.mode === 'show-all' || items.length === 0) {
    return items as DisplayItem[];
  }
  if (options.mode === 'zen') {
    return applyZenMode(options);
  }
  return applyToolFilterMode(items, options);
}
