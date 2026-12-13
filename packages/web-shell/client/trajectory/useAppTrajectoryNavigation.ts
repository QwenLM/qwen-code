/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useTrajectoryNavigation } from './trajectory-navigation';
import { createTrajectoryPageLoader } from './transcriptPageLoader';
import type { MessageListHandle } from '../components/MessageList';
import type { DaemonMessage } from '../adapters/messageTypes';

/**
 * App-level wiring for the trajectory jump: keeps the session/loader decision
 * and the navigation hook out of App.tsx, whose size ratchet only goes down.
 */
export function useAppTrajectoryNavigation({
  enabled,
  sessionId,
  contextKey,
  client,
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
  enabled: boolean;
  sessionId: string | undefined;
  contextKey: Parameters<typeof createTrajectoryPageLoader>[2];
  client: Parameters<typeof createTrajectoryPageLoader>[0];
  open: boolean;
  activeTabId: string | undefined;
  /** Stable getter: openFromChat lists it as a dependency, and an inline
   * arrow at the call site would republish the context and defeat the
   * transcript memo. */
  currentSessionId: () => string | undefined;
  messages: () => DaemonMessage[];
  transcript: () => MessageListHandle | null;
  floating: boolean;
  onClosePanel: () => void;
  onRestoreLayout: () => void;
  onOpenTrajectory: (sessionId: string) => void;
}) {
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
