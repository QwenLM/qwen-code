/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonUsageDashboardProgress,
  DaemonUsageRange,
} from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

const PROGRESS_POLL_INITIAL_DELAY_MS = 300;
const PROGRESS_POLL_INTERVAL_MS = 500;

function isHttp404(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    (err as { status?: unknown }).status === 404
  );
}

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
  const queryKey = `${range}:${date ?? ''}`;
  const workspaceActions = useDaemonWorkspaceActions();
  const forceRefreshRef = useRef(false);
  const unsupportedActionsRef = useRef<WeakSet<object>>(new WeakSet());
  const [progressEntry, setProgressEntry] = useState<
    | {
        queryKey: string;
        progress: DaemonUsageDashboardProgress;
      }
    | undefined
  >(undefined);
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

  useEffect(() => {
    setProgressEntry(undefined);
    const pollAction = workspaceActions.loadUsageDashboardProgress;
    if (
      !rest.loading ||
      !pollAction ||
      unsupportedActionsRef.current.has(workspaceActions)
    ) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;

    const schedule = (delayMs: number) => {
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      controller = new AbortController();
      try {
        const res = await pollAction({ signal: controller.signal });
        if (cancelled) return;
        if (res.active && res.progress) {
          setProgressEntry({ queryKey, progress: res.progress });
        }
      } catch (err) {
        if (cancelled) return;
        if (isHttp404(err)) {
          unsupportedActionsRef.current.add(workspaceActions);
          return;
        }
      }
      schedule(PROGRESS_POLL_INTERVAL_MS);
    };

    schedule(PROGRESS_POLL_INITIAL_DELAY_MS);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      controller?.abort();
    };
  }, [rest.loading, workspaceActions, range, date, queryKey]);
  const progress =
    progressEntry?.queryKey === queryKey ? progressEntry.progress : undefined;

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
    progress,
  };
}
