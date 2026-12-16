/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { OpenSessionRequest } from './subagentDetailsContext';

/**
 * Ambient facts a user bubble needs to name and open the session that sent it:
 * the viewer's own parent lineage and workspace, a resolved-title fallback, and
 * an optional navigation callback. Hosts that cannot open another session
 * (embedded read-only surfaces) omit `onOpenSession`, and the sender line
 * renders as a static label.
 */
export interface MessageSenderContextValue {
  parentSessionId?: string;
  workspaceCwd?: string;
  /** Host-supplied cache lookup; kept out of the transcript bundle. */
  resolveSenderTitle?: (
    sessionId: string,
    workspaceCwd: string,
  ) => string | undefined;
  onOpenSession?: (request: OpenSessionRequest) => void;
}

/**
 * Builds the sender context value for a host that can open a session in its
 * panel. Opening obeys the host's workspace lock (the panel callback decides),
 * so the sender link matches the header parent link — no `repliedHere` bypass.
 * Kept here so a host with a tight size budget (App.tsx) only calls one hook.
 * The catalog lookup is injected (`peekSenderTitle`) so importing this module
 * never pulls the session catalog into the read-only transcript bundle.
 */
export function useMessageSenderContextValue({
  currentSessionSummary,
  sessionId,
  workspaceCwd,
  client,
  peekSenderTitle,
  openSessionPanel,
}: {
  currentSessionSummary?: {
    sessionId?: string;
    parentSessionId?: string;
  };
  sessionId?: string;
  workspaceCwd?: string;
  client?: DaemonClient;
  peekSenderTitle?: (
    client: DaemonClient,
    sessionId: string,
    workspaceCwd: string,
  ) => { displayName?: string } | undefined;
  openSessionPanel?: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
}): MessageSenderContextValue {
  const onOpenSession = useMemo(
    () =>
      openSessionPanel
        ? (request: OpenSessionRequest) => {
            const cwd = request.workspaceCwd ?? workspaceCwd;
            if (!cwd) return;
            openSessionPanel({
              sessionId: request.sessionId,
              workspaceCwd: cwd,
              label: request.title,
            });
          }
        : undefined,
    [openSessionPanel, workspaceCwd],
  );
  const resolveSenderTitle = useMemo(
    () =>
      client && peekSenderTitle
        ? (sid: string, cwd: string) =>
            peekSenderTitle(client, sid, cwd)?.displayName
        : undefined,
    [client, peekSenderTitle],
  );
  return useMemo(
    () => ({
      parentSessionId:
        currentSessionSummary?.sessionId === sessionId
          ? currentSessionSummary?.parentSessionId
          : undefined,
      workspaceCwd,
      resolveSenderTitle,
      onOpenSession,
    }),
    [
      currentSessionSummary,
      onOpenSession,
      resolveSenderTitle,
      sessionId,
      workspaceCwd,
    ],
  );
}

const MessageSenderContext = createContext<
  MessageSenderContextValue | undefined
>(undefined);

export function MessageSenderProvider({
  value,
  children,
}: {
  value: MessageSenderContextValue;
  children: ReactNode;
}) {
  return (
    <MessageSenderContext.Provider value={value}>
      {children}
    </MessageSenderContext.Provider>
  );
}

export function useMessageSender(): MessageSenderContextValue | undefined {
  return useContext(MessageSenderContext);
}
