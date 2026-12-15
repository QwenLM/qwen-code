/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef } from 'react';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { isAbsolutePath } from '../components/sidebar/WorkspaceSection';
import {
  SESSION_LIVE_STATE_BATCH_FEATURE,
  SESSION_LIVE_STATE_FEATURE,
} from '../constants/sessions';
import type { DaemonConnectionState } from '../daemon/session/types';
import { resolveAppLiveStateWorkspaceCwds } from './app-live-state-workspaces';
import { useWorkspaceLiveStateCoverage } from './session-catalog-hooks';
import { useWorkspaceSessionLiveState } from './workspace-session-live-state';

interface AppWorkspaceLiveStateOptions {
  connection: Pick<
    DaemonConnectionState,
    'capabilities' | 'sessionId' | 'sessionContext' | 'workspaceCwd'
  >;
  sidebarEnabled: boolean;
  workspaces: readonly DaemonWorkspaceCapability[];
  trustedLiveWorkspaces: readonly DaemonWorkspaceCapability[];
  splitPaneWorkspaces: readonly string[];
  overviewLiveStateWorkspaceCwds: readonly string[];
  activePanel: string | null;
  lockedWorkspaceCwd?: string;
  pollIntervalMs?: number;
}

export function useAppWorkspaceLiveState(
  client: DaemonClient,
  {
    connection,
    sidebarEnabled,
    workspaces,
    trustedLiveWorkspaces,
    splitPaneWorkspaces,
    overviewLiveStateWorkspaceCwds,
    activePanel,
    lockedWorkspaceCwd,
    pollIntervalMs,
  }: AppWorkspaceLiveStateOptions,
) {
  const liveStateCoverage = useWorkspaceLiveStateCoverage(client);
  const appRetainedLiveStateRef = useRef<{
    client: DaemonClient;
    cwds: ReadonlySet<string>;
  }>({ client, cwds: new Set() });
  const appLiveStateWorkspaceCwds = useMemo(
    () =>
      resolveAppLiveStateWorkspaceCwds({
        sidebarEnabled,
        workspaces,
        trustedLiveWorkspaces,
        splitPaneWorkspaces,
        overviewLiveStateWorkspaceCwds,
        connectionSessionId: connection.sessionId,
        connectionSessionContextKind: connection.sessionContext?.kind,
        connectionWorkspaceCwd: connection.workspaceCwd,
        overviewOpen:
          activePanel === 'sessions' ||
          activePanel === 'monitor' ||
          activePanel === 'event-inbox',
        lockedWorkspaceCwd,
        getLiveStateUserCount: liveStateCoverage.getUserCount,
        selfRetainedCwds:
          appRetainedLiveStateRef.current.client === client
            ? appRetainedLiveStateRef.current.cwds
            : undefined,
        isAbsolutePath,
      }),
    [
      sidebarEnabled,
      splitPaneWorkspaces,
      overviewLiveStateWorkspaceCwds,
      connection.sessionId,
      connection.sessionContext?.kind,
      connection.workspaceCwd,
      activePanel,
      lockedWorkspaceCwd,
      trustedLiveWorkspaces,
      workspaces,
      client,
      liveStateCoverage,
    ],
  );
  const appLiveStateEnabled = Boolean(
    appLiveStateWorkspaceCwds.length > 0 &&
      connection.capabilities?.features?.includes(SESSION_LIVE_STATE_FEATURE) &&
      typeof client.getWorkspaceSessionLiveState === 'function',
  );
  useWorkspaceSessionLiveState(client, {
    pollIntervalMs,
    enabled: appLiveStateEnabled,
    batchEnabled: Boolean(
      connection.capabilities?.features?.includes(
        SESSION_LIVE_STATE_BATCH_FEATURE,
      ) && typeof client.getSessionsLiveState === 'function',
    ),
    maxBatchWorkspaces:
      connection.capabilities?.limits?.maxSessionLiveStateBatchWorkspaces,
    workspaceCwds: appLiveStateWorkspaceCwds,
    groupWorkspaceCwds: [],
  });
  const appLiveStateWorkspaceCwdsKey = JSON.stringify(
    appLiveStateWorkspaceCwds,
  );
  useEffect(() => {
    if (!appLiveStateEnabled || appLiveStateWorkspaceCwdsKey === '[]') {
      appRetainedLiveStateRef.current = {
        client,
        cwds: new Set(),
      };
      return;
    }
    appRetainedLiveStateRef.current = {
      client,
      cwds: new Set(JSON.parse(appLiveStateWorkspaceCwdsKey) as string[]),
    };
    return () => {
      appRetainedLiveStateRef.current = {
        client,
        cwds: new Set(),
      };
    };
  }, [appLiveStateEnabled, appLiveStateWorkspaceCwdsKey, client]);
  return { appLiveStateEnabled, appLiveStateWorkspaceCwds };
}
