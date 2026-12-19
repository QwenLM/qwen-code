/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type { OpenSessionRequest } from './subagentDetailsContext';
import {
  isDaemonLinkCallerParent,
  isSenderLineageResolved,
} from './senderGuards';

export type SenderSessionOpener = ((request: OpenSessionRequest) => void) & {
  /** Host navigation gate; a false answer keeps the sender label static. */
  canOpen?: (request: OpenSessionRequest) => boolean;
};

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
  onOpenSession?: SenderSessionOpener;
}

/**
 * Builds the sender context value for a host that can open a session in its
 * panel. Opening obeys the host's workspace lock and trust gate through
 * `canOpenSender` and the panel callback, so the sender link matches the
 * header parent link — no `repliedHere` bypass. Kept here so a host with a
 * tight size budget (App.tsx) only calls one hook. The catalog lookup is
 * injected (`peekSenderTitle`) so importing this module never pulls the
 * session catalog into the read-only transcript bundle.
 */
export function useMessageSenderContextValue({
  currentSessionSummary,
  sessionId,
  workspaceCwd,
  client,
  peekSenderTitle,
  openSessionPanel,
  onOpenSession: hostOnOpenSession,
  canOpenSender,
  catalogRevision,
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
  ) => { displayName?: string; parentSessionId?: string } | undefined;
  openSessionPanel?: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onOpenSession?: SenderSessionOpener;
  canOpenSender?: (
    request: OpenSessionRequest,
    currentParentSessionId?: string,
    currentLineageResolved?: boolean,
  ) => boolean;
  catalogRevision?: number;
}): MessageSenderContextValue {
  const canOpenSenderRef = useRef(canOpenSender);
  canOpenSenderRef.current = canOpenSender;
  const hasCanOpenSender = canOpenSender !== undefined;
  const cachedCurrent =
    client && peekSenderTitle && sessionId && workspaceCwd
      ? peekSenderTitle(client, sessionId, workspaceCwd)
      : undefined;
  const matchingSummary =
    currentSessionSummary && currentSessionSummary.sessionId === sessionId
      ? currentSessionSummary
      : undefined;
  const parentSessionId =
    matchingSummary?.parentSessionId ?? cachedCurrent?.parentSessionId;
  // Mirrors the gate's fail-closed check so consumers re-render once the
  // current session's lineage resolves, even when it has no parent.
  const lineageResolved = isSenderLineageResolved({
    matchingSummary,
    currentLineageResolved: cachedCurrent !== undefined,
  });
  const parentSessionIdRef = useRef(parentSessionId);
  parentSessionIdRef.current = parentSessionId;
  const onOpenSession = useMemo<SenderSessionOpener | undefined>(() => {
    if (hostOnOpenSession) {
      // A host opener (e.g. the App opener shared by split panes) gates
      // against the host's own session lineage. Re-apply the viewer's lineage
      // here so a pane's daemon-link caller and unresolved cold-start lineage
      // stay static too.
      const allowed = (request: OpenSessionRequest) => {
        if (
          !isSenderLineageResolved({ currentLineageResolved: lineageResolved })
        )
          return false;
        const currentParent = parentSessionIdRef.current;
        if (isDaemonLinkCallerParent(currentParent, request.sessionId)) {
          return false;
        }
        return (
          canOpenSenderRef.current?.(request, currentParent, lineageResolved) ??
          true
        );
      };
      const permitted = (request: OpenSessionRequest) =>
        allowed(request) && hostOnOpenSession.canOpen?.(request) === true;
      const open = ((request: OpenSessionRequest) => {
        if (permitted(request)) hostOnOpenSession(request);
      }) as SenderSessionOpener;
      open.canOpen = permitted;
      return open;
    }
    if (!openSessionPanel) return undefined;
    const open = ((request: OpenSessionRequest) => {
      const gate = canOpenSenderRef.current;
      if (gate && !gate(request, parentSessionIdRef.current, lineageResolved))
        return;
      const cwd = request.workspaceCwd ?? workspaceCwd;
      if (!cwd) return;
      openSessionPanel({
        sessionId: request.sessionId,
        workspaceCwd: cwd,
        label: request.title,
      });
    }) as SenderSessionOpener;
    if (hasCanOpenSender) {
      open.canOpen = (request) =>
        canOpenSenderRef.current?.(
          request,
          parentSessionIdRef.current,
          lineageResolved,
        ) ?? true;
    }
    return open;
  }, [
    hasCanOpenSender,
    hostOnOpenSession,
    lineageResolved,
    openSessionPanel,
    workspaceCwd,
  ]);
  const resolveSenderTitle = useMemo(
    () =>
      client && peekSenderTitle
        ? (sid: string, cwd: string) =>
            peekSenderTitle(client, sid, cwd)?.displayName
        : undefined,
    // catalogRevision intentionally invalidates a lookup made before hydration
    // or before a sender was renamed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, peekSenderTitle, catalogRevision],
  );
  return useMemo(
    () => ({
      parentSessionId,
      workspaceCwd,
      resolveSenderTitle,
      onOpenSession,
    }),
    // lineageResolved intentionally invalidates the context value once the
    // current session's lineage resolves, even when parentSessionId stays
    // undefined.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      lineageResolved,
      onOpenSession,
      parentSessionId,
      resolveSenderTitle,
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
