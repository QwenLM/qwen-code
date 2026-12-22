/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
}: UseChatNoiseModeFilterOptions): ChatNoiseModeFilterHandle {
  const { mode: storedMode } = useChatNoiseMode();
  const mode: ChatNoiseMode = disabled ? DEFAULT_CHAT_NOISE_MODE : storedMode;
  const [revealed, setRevealed] =
    useState<readonly NoiseRevealTarget[]>(EMPTY_REVEALS);

  const fallbackLiveStartedAtRef = useRef<number | undefined>(undefined);
  if (isResponding) {
    if (fallbackLiveStartedAtRef.current === undefined) {
      fallbackLiveStartedAtRef.current = Date.now();
    }
  } else {
    fallbackLiveStartedAtRef.current = undefined;
  }

  useEffect(() => {
    setRevealed(EMPTY_REVEALS);
  }, [sessionKey, mode]);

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
        fallbackLiveStartedAt: fallbackLiveStartedAtRef.current,
        pendingApprovalCallId,
        revealedTargets: revealed,
      }),
    [mode, revealed, isResponding, activeTurnStartedAt, pendingApprovalCallId],
  );

  const isHiddenStreamingTail = useCallback(
    (item: DisplayItem) =>
      mode === 'zen' &&
      item.type === 'message' &&
      item.message.role === 'thinking',
    [mode],
  );

  const isTargetVisible = useCallback(
    (visibleItems: readonly DisplayItem[], target: NoiseRevealTarget) =>
      mode === 'show-all' || isTargetFullyVisible(visibleItems, target),
    [mode],
  );

  const revealTarget = useCallback(
    (
      target: NoiseRevealTarget,
      displayItems: readonly DisplayItem[],
    ): boolean => {
      if (mode === 'show-all') return false;
      if (!isTargetFullyVisible(displayItems, target)) return false;
      setRevealed((prev) => {
        const duplicate = prev.some(
          (entry) =>
            entry.messageId === target.messageId &&
            entry.callId === target.callId &&
            (entry.records?.join(',') ?? '') ===
              (target.records?.join(',') ?? ''),
        );
        return duplicate ? prev : [...prev, target];
      });
      return true;
    },
    [mode],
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
