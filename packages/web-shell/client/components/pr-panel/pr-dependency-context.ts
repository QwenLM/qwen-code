/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../../daemon/session/types';

export const PrDependencyContext = createContext<{
  session: DaemonSessionSummary;
  clientId: string;
  sendPrompt: DaemonSessionActions['sendPrompt'];
} | null>(null);

export function appDependencyScope({
  managedMode,
  mainView,
  isDisabled,
  sessionHasActivePrompt,
  activeWorkspaceTrusted,
  activeWorkspaceCwd,
  connection,
  session,
  sendPrompt,
}: {
  managedMode: boolean;
  mainView: string;
  isDisabled: boolean;
  sessionHasActivePrompt: boolean;
  activeWorkspaceTrusted: boolean | undefined;
  activeWorkspaceCwd: string | null | undefined;
  connection: DaemonConnectionState;
  session: DaemonSessionSummary | undefined;
  sendPrompt: DaemonSessionActions['sendPrompt'];
}) {
  if (
    managedMode ||
    mainView !== 'chat' ||
    isDisabled ||
    sessionHasActivePrompt ||
    !activeWorkspaceTrusted ||
    activeWorkspaceCwd !== connection.workspaceCwd
  )
    return null;
  return dependencyScope(connection, session, sendPrompt);
}

export function dependencyScope(
  connection: DaemonConnectionState,
  session: DaemonSessionSummary | undefined,
  sendPrompt: DaemonSessionActions['sendPrompt'],
) {
  const command = connection.commands?.find(({ name }) => name === 'pr');
  if (
    !session ||
    session.sessionId !== connection.sessionId ||
    session.hasActivePrompt ||
    (session.pendingPromptCount ?? 0) > 0 ||
    !connection.clientId ||
    connection.status !== 'connected' ||
    connection.catchingUp ||
    connection.runtimeStopped ||
    connection.sessionContext?.kind !== 'workspace' ||
    connection.sessionContext.cwd !== connection.workspaceCwd ||
    !session.workspaceCwd ||
    session.workspaceCwd !== connection.workspaceCwd ||
    command?.source !== 'builtin-command' ||
    !command.argumentHint?.includes('--if-empty')
  )
    return null;
  return { session, clientId: connection.clientId, sendPrompt };
}
