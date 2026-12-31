/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import type { MessageListHandle } from '../components/MessageList';
import {
  mergeCompactToolGroups,
  splitStandaloneToolGroups,
} from '../components/messages/compactToolGroups';
import type { DaemonMessage } from '../adapters/messageTypes';
import {
  chatTarget,
  type ChatTarget,
  type TrajectoryNavigation,
} from './trajectory-links';
import type { TrajectoryPageLoader } from './useTrajectoryWindow';
import type { TrajectoryRow } from './types';

export function trajectoryTabId(sessionId: string) {
  return `trajectory:${sessionId}`;
}

export interface TrajectoryChatLocatorOptions {
  sessionId: string;
  currentSessionId: () => string | null | undefined;
  messages: () => readonly DaemonMessage[];
  transcript: () => MessageListHandle | null;
  floating: boolean;
  onClosePanel: () => void;
  onRestoreLayout: () => void;
}

export function locateTrajectoryRowInChat(
  {
    sessionId,
    currentSessionId,
    messages,
    transcript,
    floating,
    onClosePanel,
    onRestoreLayout,
  }: TrajectoryChatLocatorOptions,
  row: TrajectoryRow,
): boolean | Promise<boolean> {
  if (currentSessionId() !== sessionId) return false;
  const hit = chatTarget(messages(), row);
  if (!hit) return false;
  // Restore the transcript's width before measuring: its folded
  // projection might need that layout pass to reach the row.
  if (floating) onClosePanel();
  else onRestoreLayout();
  return new Promise<boolean>((resolve) => {
    requestAnimationFrame(() => {
      if (currentSessionId() !== sessionId) {
        resolve(false);
        return;
      }
      const reached =
        transcript()?.scrollToMessage(
          hit.id,
          hit.callId,
          undefined,
          hit.records,
        ) === true;
      if (reached || row.kind !== 'message' || !row.thought) {
        resolve(reached);
        return;
      }
      // Production hands chatTarget the pre-fold list, so a folded
      // thought resolves to its raw thinking id, which compact mode
      // removes from the display items; retry the summary carrying
      // it before reporting a failure.
      const folded = mergeCompactToolGroups(
        splitStandaloneToolGroups([...messages()]),
        null,
      ).find(
        (message) =>
          message.role === 'tool_group' &&
          message.thoughts?.some((thought) => thought.id === hit.id),
      );
      resolve(
        folded
          ? transcript()?.scrollToMessage(
              folded.id,
              hit.callId,
              undefined,
              hit.records,
            ) === true
          : false,
      );
    });
  });
}

export function useTrajectoryNavigation({
  sessionId,
  loader,
  open,
  activeTabId,
  currentSessionId,
  messages,
  transcript,
  floating,
  onClosePanel,
  onRestoreLayout,
  onOpenTrajectory,
}: {
  sessionId: string | undefined;
  loader: TrajectoryPageLoader | undefined;
  open: boolean;
  activeTabId: string | undefined;
  currentSessionId: () => string | null | undefined;
  messages: () => readonly DaemonMessage[];
  transcript: () => MessageListHandle | null;
  floating: boolean;
  onClosePanel: () => void;
  onRestoreLayout: () => void;
  onOpenTrajectory: (sessionId: string) => void;
}) {
  const [jump, setJump] = useState<{
    loader: TrajectoryPageLoader;
    target: ChatTarget;
  }>();
  const openFromChat = useCallback(
    (target: ChatTarget) => {
      if (!sessionId || !loader || currentSessionId() !== sessionId) return;
      setJump({ loader, target: { ...target } });
      onOpenTrajectory(sessionId);
    },
    [sessionId, loader, currentSessionId, onOpenTrajectory],
  );
  const jumpActive =
    sessionId &&
    loader &&
    open &&
    activeTabId === trajectoryTabId(sessionId) &&
    jump?.loader === loader;
  useEffect(() => {
    if (jump && !jumpActive) setJump(undefined);
  }, [jump, jumpActive]);
  const trajectoryNavigation: TrajectoryNavigation | undefined =
    sessionId && loader
      ? {
          sessionId,
          loader,
          target: jumpActive ? jump.target : undefined,
          consume: () => setJump(undefined),
          locate: (row) =>
            locateTrajectoryRowInChat(
              {
                sessionId,
                currentSessionId,
                messages,
                transcript,
                floating,
                onClosePanel,
                onRestoreLayout,
              },
              row,
            ),
        }
      : undefined;
  return { openFromChat, sessionId, trajectoryNavigation };
}
