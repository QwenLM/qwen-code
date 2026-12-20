/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import type { DaemonUsageRange } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

export interface DaemonUsageDashboardOptions extends DaemonResourceOptions {
  /** Summary window: `today` (default) / `week` (7D) / `month` (30D). */
  range?: DaemonUsageRange;
  date?: string;
  /** Trailing days for the heatmap; the server default (~6 months) is used
   * when omitted. Clamped server-side to 1..366. */
  heatmapDays?: number;
}

export interface UsageDashboardReloadOptions {
  /**
   * When `true` (the default for explicit Refresh), sends `?refresh=1` to
   * bypass server SWR and await a fresh load. Pass `false` when retrying a
   * failed/timed-out open so a snapshot the daemon just finished can be served
   * immediately.
   */
  refresh?: boolean;
}

/**
 * Loads the aggregate token-usage dashboard (`GET /usage/dashboard`) behind the
 * Daemon Status "统计 / Usage" tab. Like {@link useDaemonStatusReport}, this is a
 * read-only resource; callers typically fetch on open + manual refresh rather
 * than polling, since the underlying aggregation can be I/O heavy.
 */
export function useDaemonUsageDashboard(
  options: DaemonUsageDashboardOptions = {},
) {
  const { range, date, heatmapDays, ...resourceOptions } = options;
  const workspaceActions = useDaemonWorkspaceActions();
  const forceRefreshRef = useRef(false);
  const load = useCallback(() => {
    const refresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    return workspaceActions.loadUsageDashboard({
      range,
      ...(date !== undefined && { date }),
      heatmapDays,
      ...(refresh ? { refresh: true } : {}),
    });
  }, [workspaceActions, range, date, heatmapDays]);
  const {
    reload: baseReload,
    reloadWithOutcome: baseReloadWithOutcome,
    ...rest
  } = useDaemonResource(load, resourceOptions);
  const runWithRefresh = useCallback(
    <T>(runner: () => T, reloadOptions?: UsageDashboardReloadOptions): T => {
      const shouldForce = reloadOptions?.refresh !== false;
      forceRefreshRef.current = shouldForce;
      try {
        return runner();
      } finally {
        forceRefreshRef.current = false;
      }
    },
    [],
  );
  const reload = useCallback(
    (reloadOptions?: UsageDashboardReloadOptions) =>
      runWithRefresh(baseReload, reloadOptions),
    [baseReload, runWithRefresh],
  );
  const reloadWithOutcome = useCallback(
    (reloadOptions?: UsageDashboardReloadOptions) =>
      runWithRefresh(baseReloadWithOutcome, reloadOptions),
    [baseReloadWithOutcome, runWithRefresh],
  );
  return {
    ...rest,
    reload,
    reloadWithOutcome,
    dashboard: rest.data,
  };
}
