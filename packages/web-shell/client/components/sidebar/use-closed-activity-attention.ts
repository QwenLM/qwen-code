/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useSessionCatalogQueries } from '../../session-catalog/session-catalog-hooks';

export function useClosedActivityAttention({
  client,
  workspaceCwds,
  activityEnabled,
  activityOpen,
  liveStateEnabled,
  sourceFiltered,
  recencySortSupported,
}: {
  client: DaemonClient;
  workspaceCwds: readonly string[];
  activityEnabled: boolean;
  activityOpen: boolean;
  liveStateEnabled: boolean;
  sourceFiltered: boolean;
  recencySortSupported: boolean;
}) {
  // Filtered catalog pages must not certify that an excluded session needs no
  // attention. Legacy daemons also lack the cross-source live-state snapshot.
  const enabled =
    activityEnabled && !activityOpen && (!liveStateEnabled || sourceFiltered);
  const workspaceScope = JSON.stringify(workspaceCwds);
  const queries = useMemo(
    () =>
      enabled
        ? (JSON.parse(workspaceScope) as string[]).map((workspaceCwd) => ({
            routeKind: 'qualified' as const,
            workspaceCwd,
            options: {
              archiveState: 'active' as const,
              ...(recencySortSupported ? { sortBy: 'recencyAt' as const } : {}),
              view: 'organized' as const,
              group: 'all' as const,
              pageSize: 100,
            },
          }))
        : [],
    [enabled, recencySortSupported, workspaceScope],
  );
  const snapshots = useSessionCatalogQueries(client, queries, {
    enabled,
    autoLoad: enabled,
    ...(!liveStateEnabled ? { pollIntervalMs: 30_000 } : {}),
  });
  return snapshots.flatMap((snapshot) => snapshot.page?.sessions ?? []);
}
