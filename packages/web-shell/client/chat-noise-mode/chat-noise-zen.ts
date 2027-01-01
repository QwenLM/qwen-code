/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isTurnStartMessage } from '../components/artifacts/attach-turn-outputs';
import {
  hasAssistantChartBlock,
  type ChartLanguageRegistry,
} from '../components/messages/MarkdownChartRenderer';
import type { DisplayItem } from '../components/MessageList';
import {
  filterParallelAgentsItem,
  filterToolGroupItems,
  findTurnAnswerRange,
  hasNonEmptyText,
  hasPendingApprovalOrQuestion,
  isAgentDirectReply,
  isCrossSessionReplyStart,
  isDisplayItemRevealed,
  isErrorSystemMessage,
  isExecutionWorkStep,
  isMidTurnSteerMessage,
  makeLiveIndicatorItem,
  rangeHasRunningTool,
  type ApplyChatNoiseModeOptions,
  type MessageDisplayItem,
  type NoiseRevealTarget,
  type ToolGroupMessageItem,
} from './chat-noise-shared';

function isPlainNonEmptyAssistant(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    !isAgentDirectReply(item) &&
    hasNonEmptyText(item.message.content)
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
    chartRegistry,
  }: {
    retainAssistant: boolean;
    pendingApprovalCallId?: string | null;
    revealedTargets?: readonly NoiseRevealTarget[];
    chartRegistry?: ChartLanguageRegistry | null;
  },
): DisplayItem[] {
  if (item.type === 'parallel_agents') {
    const filtered = filterParallelAgentsItem(item, {
      mode: 'zen',
      pendingApprovalCallId,
      revealedTargets,
    });
    return filtered ? [filtered] : [];
  }
  if (item.type === 'turn_outputs') return [item];
  if (item.type !== 'message') return [];

  const { message } = item;
  switch (message.role) {
    case 'tool_group':
      return filterToolGroupItems(item as ToolGroupMessageItem, {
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
      return [item];
    case 'insight_progress':
    case 'thinking':
    case 'plan':
      return isDisplayItemRevealed(item, revealedTargets) ? [item] : [];
    case 'assistant':
      if (
        retainAssistant ||
        isAgentDirectReply(item) ||
        hasAssistantChartBlock(message.content, chartRegistry) ||
        isDisplayItemRevealed(item, revealedTargets)
      ) {
        return [item];
      }
      return [];
    case 'system':
      if (
        isDisplayItemRevealed(item, revealedTargets) ||
        isMidTurnSteerMessage(message) ||
        isErrorSystemMessage(message) ||
        message.source === 'prompt_cancelled' ||
        isCrossSessionReplyStart(item)
      ) {
        return [item];
      }
      return isZenNoiseSystemSource(message.source) ? [] : [item];
    default: {
      const _exhaustive: never = message;
      void _exhaustive;
      return [item];
    }
  }
}

export function applyZenMode(
  options: ApplyChatNoiseModeOptions,
): DisplayItem[] {
  const {
    sourceItems,
    isResponding,
    activeTurnStartedAt,
    fallbackLiveStartedAt,
    pendingApprovalCallId,
    revealedTargets,
    chartRegistry,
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
    result.push(
      ...filterZenItem(sourceItems[i]!, {
        retainAssistant: true,
        pendingApprovalCallId,
        revealedTargets,
        chartRegistry,
      }),
    );
  }

  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k]!;
    const end =
      (k + 1 < userIdxs.length ? userIdxs[k + 1]! : sourceItems.length) - 1;
    const head = sourceItems[start] as MessageDisplayItem;
    const turnId = head.message.id;
    const isLastTurn = k === userIdxs.length - 1;
    const hasRunningTool = rangeHasRunningTool(sourceItems, start + 1, end);
    const hasCompletedFinalAnswer =
      !isResponding &&
      findTurnAnswerRange(sourceItems, start + 1, end).start >= 0;
    const isActiveTurn =
      isLastTurn &&
      (isResponding || (hasRunningTool && !hasCompletedFinalAnswer));

    const { retained, hasTrailingAnswer } = collectZenRetainedAssistantIndices(
      sourceItems,
      start,
      end,
      isActiveTurn,
    );

    const turnOut: DisplayItem[] = [head];
    for (let i = start + 1; i <= end; i++) {
      turnOut.push(
        ...filterZenItem(sourceItems[i]!, {
          retainAssistant: retained.has(i),
          pendingApprovalCallId,
          revealedTargets,
          chartRegistry,
        }),
      );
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

    result.push(...turnOut);
  }

  return result;
}
