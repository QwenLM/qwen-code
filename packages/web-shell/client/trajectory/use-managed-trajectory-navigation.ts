/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MessageListHandle } from '../components/MessageList';
import type { DaemonMessage } from '../adapters/messageTypes';
import type { ChatTarget } from './trajectory-links';
import { locateTrajectoryRowInChat } from './trajectory-navigation';
import type { TrajectoryRow } from './types';

export interface ManagedTrajectoryNavigation {
  readonly sessionId: string;
  readonly target?: ChatTarget;
  readonly consume: () => void;
  readonly locate: (row: TrajectoryRow) => boolean | Promise<boolean>;
}

export interface ManagedTrajectoryNavigationOptions {
  providerKey: string;
  sessionId: string | undefined;
  canOpenTrajectory: boolean;
  interactive: boolean;
  open: boolean;
  currentOwner: () => string | undefined;
  messages: () => readonly DaemonMessage[];
  transcript: () => MessageListHandle | null;
  floating: boolean;
  onClosePanel: () => void;
  onRestoreLayout: () => void;
  onOpenTrajectory: (sessionId: string) => void;
}

export function managedTrajectoryOwnerKey(
  providerKey: string,
  sessionId: string | undefined,
): string | undefined {
  return sessionId ? `${providerKey}\0${sessionId}` : undefined;
}

/**
 * Owns bidirectional chat <-> trajectory navigation for Managed sessions.
 * Stays free of daemon imports so managed-host keeps its zero-daemon boundary;
 * `ManagedTrajectoryView` binds its own `TrajectoryPageLoader` when adapting
 * this bridge into `TrajectoryNavigation`.
 */
export function useManagedTrajectoryNavigation({
  providerKey,
  sessionId,
  canOpenTrajectory,
  interactive,
  open,
  currentOwner,
  messages,
  transcript,
  floating,
  onClosePanel,
  onRestoreLayout,
  onOpenTrajectory,
}: ManagedTrajectoryNavigationOptions): {
  trajectorySessionId: string | undefined;
  openFromChat: ((target: ChatTarget) => void) | undefined;
  trajectoryNavigation: ManagedTrajectoryNavigation | undefined;
} {
  const ownerKey =
    canOpenTrajectory && interactive
      ? managedTrajectoryOwnerKey(providerKey, sessionId)
      : undefined;
  const [jump, setJump] = useState<{
    ownerKey: string;
    target: ChatTarget;
  }>();

  const openFromChat = useMemo(
    () =>
      sessionId && ownerKey
        ? (target: ChatTarget) => {
            if (currentOwner() !== ownerKey) return;
            setJump({ ownerKey, target: { ...target } });
            onOpenTrajectory(sessionId);
          }
        : undefined,
    [sessionId, ownerKey, currentOwner, onOpenTrajectory],
  );

  const consume = useCallback(() => setJump(undefined), []);

  const jumpActive = Boolean(
    ownerKey && open && jump && jump.ownerKey === ownerKey,
  );

  useEffect(() => {
    if (jump && !jumpActive) setJump(undefined);
  }, [jump, jumpActive]);

  const trajectoryNavigation = useMemo<
    ManagedTrajectoryNavigation | undefined
  >(() => {
    if (!sessionId || !ownerKey) return undefined;
    return {
      sessionId,
      target: jumpActive ? jump?.target : undefined,
      consume,
      locate: (row: TrajectoryRow) =>
        locateTrajectoryRowInChat(
          {
            sessionId: ownerKey,
            currentSessionId: currentOwner,
            messages,
            transcript,
            floating,
            onClosePanel,
            onRestoreLayout,
          },
          row,
        ),
    };
  }, [
    sessionId,
    ownerKey,
    jump,
    jumpActive,
    consume,
    currentOwner,
    messages,
    transcript,
    floating,
    onClosePanel,
    onRestoreLayout,
  ]);

  return {
    trajectorySessionId: ownerKey ? sessionId : undefined,
    openFromChat,
    trajectoryNavigation,
  };
}
