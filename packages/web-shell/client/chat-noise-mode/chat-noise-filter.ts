/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isTurnStartMessage } from '../components/artifacts/attach-turn-outputs';
import { isCompletedAskUserQuestion } from '../components/messages/toolFormatting';
import type { DisplayItem } from '../components/MessageList';
import type { ChatNoiseMode } from './chat-noise-mode';
import { applyZenMode } from './chat-noise-zen';
import {
  filterParallelAgentsItem,
  filterToolGroupItem,
  findTurnAnswerRange,
  hasPendingApprovalOrQuestion,
  isAgentDirectReply,
  isCrossSessionReplyStart,
  isDisplayItemRevealed,
  makeLiveIndicatorItem,
  rangeHasRunningTool,
  type ApplyChatNoiseModeOptions,
  type NoiseRevealTarget,
  type ToolGroupMessageItem,
} from './chat-noise-shared';

export {
  isErrorSystemMessage,
  isMidTurnSteerMessage,
  isTargetFullyVisible,
  isToolExemptFromNoise,
  toolHasAskUserQuestion,
  toolHasFailure,
  toolIsRunning,
  type ApplyChatNoiseModeOptions,
  type NoiseRevealTarget,
} from './chat-noise-shared';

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
  const lastTurnHasCompletedFinalAnswer =
    !isResponding && findTurnAnswerRange(lastTurnBody).start >= 0;
  const lastTurnIsActive =
    isResponding ||
    (rangeHasRunningTool(lastTurnBody, 0, lastTurnBody.length - 1) &&
      !lastTurnHasCompletedFinalAnswer);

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
