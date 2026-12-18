/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';
import { useSessionCatalogQueries } from '../../session-catalog/session-catalog-hooks';
import { useWorkspaceSessionLiveState } from '../../session-catalog/workspace-session-live-state';
import type { SessionSort } from './session-display-options';
import {
  buildSecondaryActiveQueries,
  buildSecondaryPinnedQueries,
  orderLiveStateWorkspaceCwds,
  selectSecondaryPinnedWorkspaceCwds,
} from './sidebar-workspace-priority';

export const ACTIVE_SESSION_POLL_INTERVAL_MS = 2000;
export const IDLE_SESSION_POLL_INTERVAL_MS = 30_000;

const EMPTY_LIVE_STATE_CWDS: ReadonlySet<string> = new Set();

export interface UseSidebarSecondaryCatalogsOptions {
  client: DaemonClient;
  displayedWorkspaces: readonly DaemonWorkspaceCapability[];
  liveStateWorkspaceCwdSet: ReadonlySet<string>;
  workspaceOrder: readonly string[];
  primaryWorkspaceCwd: string | undefined;
  primaryExpanded: boolean;
  secondaryExpanded: Readonly<Record<string, boolean>>;
  activeWorkspaceCwds: ReadonlyArray<string | undefined>;
  workspaceSessionLiveStateEnabled: boolean;
  workspaceSessionLiveStateBatchSupported: boolean;
  maxBatchWorkspaces?: number;
  sessionLiveStatePollIntervalMs: number | undefined;
  organizationEnabled: boolean;
  channelGroupingEnabled: boolean;
  secondaryWorkspaceCwds: readonly string[];
  sessionSort: SessionSort;
  sessionSortSupported: boolean;
  requestSort?: SessionSort;
  groupByParent?: boolean;
  selectedSessionSource: SessionCatalogQuery['options']['sourceType'];
  sessionCatalogRequestsEnabled: boolean;
  statusSurfaceHidden: boolean;
  secondaryWorkspaceSessionLiveStateEnabled: boolean;
  onCatalogVersionChange: (workspaceCwd: string) => void;
}

export function useSidebarSecondaryCatalogs({
  client,
  displayedWorkspaces,
  liveStateWorkspaceCwdSet,
  workspaceOrder,
  primaryWorkspaceCwd,
  primaryExpanded,
  secondaryExpanded,
  activeWorkspaceCwds,
  workspaceSessionLiveStateEnabled,
  workspaceSessionLiveStateBatchSupported,
  maxBatchWorkspaces,
  sessionLiveStatePollIntervalMs,
  organizationEnabled,
  channelGroupingEnabled,
  secondaryWorkspaceCwds,
  sessionSort,
  sessionSortSupported,
  requestSort,
  groupByParent,
  selectedSessionSource,
  sessionCatalogRequestsEnabled,
  statusSurfaceHidden,
  secondaryWorkspaceSessionLiveStateEnabled,
  onCatalogVersionChange,
}: UseSidebarSecondaryCatalogsOptions) {
  const prioritizedLiveState = useMemo(
    () =>
      orderLiveStateWorkspaceCwds({
        workspaces: displayedWorkspaces,
        eligibleCwds: liveStateWorkspaceCwdSet,
        workspaceOrder,
        primaryExpanded,
        secondaryExpanded,
        activeWorkspaceCwds,
      }),
    [
      activeWorkspaceCwds,
      displayedWorkspaces,
      liveStateWorkspaceCwdSet,
      primaryExpanded,
      secondaryExpanded,
      workspaceOrder,
    ],
  );
  const liveStateGroupCatalogs = useWorkspaceSessionLiveState(client, {
    enabled: workspaceSessionLiveStateEnabled,
    batchEnabled: workspaceSessionLiveStateBatchSupported,
    maxBatchWorkspaces,
    pollIntervalMs: sessionLiveStatePollIntervalMs,
    workspaceCwds: prioritizedLiveState.workspaceCwds,
    groupWorkspaceCwds:
      organizationEnabled && !channelGroupingEnabled
        ? prioritizedLiveState.expandedWorkspaceCwds
        : [],
    onCatalogVersionChange,
  });
  const primaryLiveStateGroupCatalog = primaryWorkspaceCwd
    ? liveStateGroupCatalogs.get(primaryWorkspaceCwd)
    : undefined;
  const secondaryActiveQueries = useMemo(
    () =>
      buildSecondaryActiveQueries(secondaryWorkspaceCwds, {
        sortBy: sessionSortSupported ? sessionSort : undefined,
        sourceType: selectedSessionSource,
        organizationEnabled,
      }),
    [
      organizationEnabled,
      secondaryWorkspaceCwds,
      selectedSessionSource,
      sessionSort,
      sessionSortSupported,
    ],
  );
  const secondaryStatusQueriesActive =
    sessionCatalogRequestsEnabled &&
    statusSurfaceHidden &&
    !secondaryWorkspaceSessionLiveStateEnabled;
  const [secondaryActiveRunning, setSecondaryActiveRunning] = useState(false);
  const secondaryActiveSnapshots = useSessionCatalogQueries(
    client,
    secondaryActiveQueries,
    {
      autoLoad: secondaryStatusQueriesActive,
      pollIntervalMs: secondaryStatusQueriesActive
        ? secondaryActiveRunning
          ? ACTIVE_SESSION_POLL_INTERVAL_MS
          : IDLE_SESSION_POLL_INTERVAL_MS
        : undefined,
    },
  );
  const secondaryActiveSessions = useMemo<DaemonSessionSummary[]>(
    () =>
      secondaryActiveSnapshots.flatMap(
        (snapshot) => snapshot.page?.sessions ?? [],
      ),
    [secondaryActiveSnapshots],
  );
  const secondaryActiveRunningNow = secondaryActiveSessions.some(
    (session) =>
      session.hasActivePrompt || session.activeWorkState === 'active',
  );
  if (secondaryActiveRunningNow !== secondaryActiveRunning) {
    setSecondaryActiveRunning(secondaryActiveRunningNow);
  }
  const pinnedCoveredCwds = useMemo(
    () =>
      workspaceSessionLiveStateEnabled
        ? liveStateWorkspaceCwdSet
        : EMPTY_LIVE_STATE_CWDS,
    [liveStateWorkspaceCwdSet, workspaceSessionLiveStateEnabled],
  );
  const secondaryPinnedQueries = useMemo(
    () =>
      buildSecondaryPinnedQueries(
        selectSecondaryPinnedWorkspaceCwds(
          secondaryActiveQueries,
          secondaryActiveSnapshots,
          pinnedCoveredCwds,
        ),
        selectedSessionSource,
        { groupByParent, sortBy: requestSort },
      ),
    [
      groupByParent,
      pinnedCoveredCwds,
      requestSort,
      secondaryActiveQueries,
      secondaryActiveSnapshots,
      selectedSessionSource,
    ],
  );
  const secondaryPinnedSnapshots = useSessionCatalogQueries(
    client,
    secondaryPinnedQueries,
    {
      autoLoad:
        sessionCatalogRequestsEnabled && secondaryPinnedQueries.length > 0,
      enabled:
        organizationEnabled &&
        selectedSessionSource !== 'channel' &&
        secondaryPinnedQueries.length > 0,
    },
  );
  const secondaryPinnedSessions = useMemo<DaemonSessionSummary[]>(
    () =>
      secondaryPinnedSnapshots.flatMap(
        (snapshot) => snapshot.page?.sessions ?? [],
      ),
    [secondaryPinnedSnapshots],
  );
  return {
    liveStateGroupCatalogs,
    primaryLiveStateGroupCatalog,
    secondaryActiveQueries,
    secondaryStatusQueriesActive,
    secondaryActiveSnapshots,
    secondaryActiveSessions,
    secondaryPinnedSnapshots,
    secondaryPinnedSessions,
  };
}
