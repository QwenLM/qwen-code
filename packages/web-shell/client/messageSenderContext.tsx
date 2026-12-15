/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createContext, useContext, type ReactNode } from 'react';
import type { OpenSessionRequest } from './subagentDetailsContext';

/**
 * Ambient facts a user bubble needs to name and open the session that sent it:
 * the viewer's own parent lineage and workspace, the catalog client for a
 * title fallback, and an optional navigation callback. Hosts that cannot open
 * another session (embedded read-only surfaces) omit `onOpenSession`, and the
 * sender line renders as a static label.
 */
export interface MessageSenderContextValue {
  parentSessionId?: string;
  workspaceCwd?: string;
  client?: DaemonClient;
  onOpenSession?: (request: OpenSessionRequest) => void;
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
