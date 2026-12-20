/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { RefObject } from 'react';
import { useTrajectoryNavigation } from './trajectory-navigation';
import { createTrajectoryPageLoader } from './transcriptPageLoader';
import type { MessageListHandle } from '../components/MessageList';
import type { DaemonMessage } from '../adapters/messageTypes';

/**
 * App-level wiring for the trajectory jump: keeps the session/loader decision
 * and the navigation hook out of App.tsx, whose size ratchet only goes down.
 */
export function useAppTrajectoryNavigation({
  gate,
  sessionId,
  contextKey,
  client,
  open,
  activeTabId,
  currentSessionIdRef,
  messages,
  transcript,
  floating,
  onClosePanel,
  onRestoreLayout,
  onOpenTrajectory,
}: {
  gate: {
    trajectoryAvailable: boolean;
    managedMode: boolean;
    activePanel: unknown;
    mainView: string;
  };
  sessionId: string | undefined;
  contextKey: Parameters<typeof createTrajectoryPageLoader>[2];
  client: Parameters<typeof createTrajectoryPageLoader>[0];
  open: boolean;
  activeTabId: string | undefined;
  currentSessionIdRef: RefObject<string | undefined>;
  messages: () => DaemonMessage[];
  transcript: () => MessageListHandle | null;
  floating: boolean;
  onClosePanel: () => void;
  onRestoreLayout: () => void;
  onOpenTrajectory: (sessionId: string) => void;
}) {
  const enabled =
    gate.trajectoryAvailable &&
    !gate.managedMode &&
    !gate.activePanel &&
    gate.mainView === 'chat';
  // Stable getter: openFromChat lists it as a dependency, and an inline
  // arrow at the call site would republish the context and defeat the
  // transcript memo.
  const currentSessionId = useCallback(
    () => currentSessionIdRef.current,
    [currentSessionIdRef],
  );
  const trajectorySession = enabled ? sessionId : undefined;
  const chatLoader = trajectorySession
    ? createTrajectoryPageLoader(client, trajectorySession, contextKey)
    : undefined;
  const { trajectoryNavigation, openFromChat } = useTrajectoryNavigation({
    sessionId: trajectorySession ?? undefined,
    loader: chatLoader,
    open,
    activeTabId,
    currentSessionId,
    messages,
    transcript,
    floating,
    onClosePanel,
    onRestoreLayout,
    onOpenTrajectory,
  });
  return { trajectoryNavigation, openFromChat, trajectorySession };
}
