/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../../daemon/session/types';

export interface SessionVisit {
  sessionId: string;
  workspaceCwd?: string;
}

export function useSessionVisits(
  client: DaemonClient,
  connection: Pick<
    DaemonConnectionState,
    'status' | 'error' | 'sessionId' | 'workspaceCwd' | 'sessionContext'
  >,
  scope: {
    active: boolean;
    workspaces: readonly DaemonWorkspaceCapability[];
    primaryWorkspaceCwd?: string;
    includeStandalone: boolean;
  },
) {
  const [history, setHistory] = useState<{
    client: DaemonClient;
    visits: SessionVisit[];
  }>(() => ({ client, visits: [] }));
  const context = connection.sessionContext;
  const workspaceCwd =
    context?.kind === 'workspace'
      ? context.cwd
      : context
        ? undefined
        : connection.workspaceCwd || scope.primaryWorkspaceCwd;
  const allowed =
    context?.kind === 'standalone'
      ? scope.includeStandalone
      : scope.workspaces.some((ws) => ws.trusted && ws.cwd === workspaceCwd);
  const sessionId =
    scope.active &&
    allowed &&
    connection.status === 'connected' &&
    !connection.error
      ? connection.sessionId
      : undefined;
  useEffect(() => {
    const record = () => {
      if (!sessionId || document.hidden) return;
      setHistory((previous) => {
        const visits = previous.client === client ? previous.visits : [];
        if (
          visits[0]?.sessionId === sessionId &&
          visits[0].workspaceCwd === workspaceCwd
        )
          return previous;
        return {
          client,
          visits: [
            { sessionId, workspaceCwd },
            ...visits.filter(
              (item) =>
                item.sessionId !== sessionId ||
                item.workspaceCwd !== workspaceCwd,
            ),
          ].slice(0, 6),
        };
      });
    };
    record();
    document.addEventListener('visibilitychange', record);
    return () => document.removeEventListener('visibilitychange', record);
  }, [client, sessionId, workspaceCwd]);
  return history.client === client ? history.visits : [];
}
