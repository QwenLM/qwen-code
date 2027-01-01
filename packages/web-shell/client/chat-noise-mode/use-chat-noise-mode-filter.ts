/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ChartLanguageRegistry } from '../components/messages/MarkdownChartRenderer';
import type { DisplayItem } from '../components/MessageList';
import { DEFAULT_CHAT_NOISE_MODE, type ChatNoiseMode } from './chat-noise-mode';
import { useChatNoiseMode } from './use-chat-noise-mode';
import {
  applyChatNoiseMode,
  isTargetFullyVisible,
  type NoiseRevealTarget,
} from './chat-noise-filter';

const EMPTY_REVEALS: readonly NoiseRevealTarget[] = [];

export interface UseChatNoiseModeFilterOptions {
  sessionKey?: string;
  disabled?: boolean;
  isResponding: boolean;
  activeTurnStartedAt?: number;
  pendingApprovalCallId?: string | null;
  chartRegistry?: ChartLanguageRegistry | null;
}

export interface ChatNoiseModeFilterHandle {
  mode: ChatNoiseMode;
  apply: (
    items: readonly DisplayItem[],
    sourceItems: readonly DisplayItem[],
  ) => DisplayItem[];
  isHiddenStreamingTail: (item: DisplayItem) => boolean;
  isTargetVisible: (
    visibleItems: readonly DisplayItem[],
    target: NoiseRevealTarget,
    sourceItems?: readonly DisplayItem[],
  ) => boolean;
  revealTarget: (
    target: NoiseRevealTarget,
    displayItems: readonly DisplayItem[],
  ) => boolean;
}

export function useChatNoiseModeFilter({
  sessionKey,
  disabled = false,
  isResponding,
  activeTurnStartedAt,
  pendingApprovalCallId,
  chartRegistry,
}: UseChatNoiseModeFilterOptions): ChatNoiseModeFilterHandle {
  const { mode: storedMode } = useChatNoiseMode();
  const mode: ChatNoiseMode = disabled ? DEFAULT_CHAT_NOISE_MODE : storedMode;
  const contextKey = `${sessionKey ?? ''}\u0000${mode}`;
  const [revealState, setRevealState] = useState<{
    key: string;
    targets: readonly NoiseRevealTarget[];
  }>(() => ({ key: contextKey, targets: EMPTY_REVEALS }));
  const revealed =
    revealState.key === contextKey ? revealState.targets : EMPTY_REVEALS;

  const [fallbackLiveStartedAt, setFallbackLiveStartedAt] = useState<
    number | undefined
  >(() => (isResponding ? Date.now() : undefined));

  useEffect(() => {
    setFallbackLiveStartedAt(
      isResponding ? (prev) => prev ?? Date.now() : undefined,
    );
  }, [isResponding]);

  useEffect(() => {
    setRevealState((prev) =>
      prev.key === contextKey && prev.targets === EMPTY_REVEALS
        ? prev
        : { key: contextKey, targets: EMPTY_REVEALS },
    );
  }, [contextKey]);

  const apply = useCallback(
    (
      items: readonly DisplayItem[],
      sourceItems: readonly DisplayItem[],
    ): DisplayItem[] =>
      applyChatNoiseMode(items, {
        mode,
        sourceItems,
        isResponding,
        activeTurnStartedAt,
        fallbackLiveStartedAt,
        pendingApprovalCallId,
        revealedTargets: revealed,
        chartRegistry,
      }),
    [
      mode,
      revealed,
      isResponding,
      activeTurnStartedAt,
      fallbackLiveStartedAt,
      pendingApprovalCallId,
      chartRegistry,
    ],
  );

  const isHiddenStreamingTail = useCallback(
    (item: DisplayItem) =>
      mode === 'zen' &&
      item.type === 'message' &&
      item.message.role === 'thinking',
    [mode],
  );

  const isTargetVisible = useCallback(
    (
      visibleItems: readonly DisplayItem[],
      target: NoiseRevealTarget,
      sourceItems?: readonly DisplayItem[],
    ) =>
      mode === 'show-all' ||
      isTargetFullyVisible(visibleItems, target, sourceItems),
    [mode],
  );

  const revealTarget = useCallback(
    (
      target: NoiseRevealTarget,
      displayItems: readonly DisplayItem[],
    ): boolean => {
      if (mode === 'show-all') return false;
      if (!isTargetFullyVisible(displayItems, target, displayItems)) {
        return false;
      }
      setRevealState((prev) => {
        const base = prev.key === contextKey ? prev.targets : EMPTY_REVEALS;
        const duplicate = base.some(
          (entry) =>
            entry.messageId === target.messageId &&
            entry.callId === target.callId &&
            (entry.records?.join(',') ?? '') ===
              (target.records?.join(',') ?? ''),
        );
        if (duplicate && prev.key === contextKey) return prev;
        return {
          key: contextKey,
          targets: duplicate ? base : [...base, target],
        };
      });
      return true;
    },
    [mode, contextKey],
  );

  return useMemo(
    () => ({
      mode,
      apply,
      isHiddenStreamingTail,
      isTargetVisible,
      revealTarget,
    }),
    [mode, apply, isHiddenStreamingTail, isTargetVisible, revealTarget],
  );
}
