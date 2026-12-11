/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonDiskSpaceSnapshot,
  DaemonStatusReport,
  DaemonStatusReportLevel,
} from '@qwen-code/sdk/daemon';
import { useOptionalDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import { useDaemonResource } from './useDaemonResource.js';

export const DAEMON_HEALTH_POLL_INTERVAL_MS = 5_000;

export interface DaemonHealthSyncUpdate {
  report?: DaemonStatusReport;
  error?: Error;
}

export interface DaemonHealthSummary {
  /** Overall daemon health rollup (`undefined` while disabled, loading, or errored). */
  status: DaemonStatusReportLevel | undefined;
  /** Issue count from the latest fresh summary (`0` while unavailable or errored). */
  issueCount: number;
  /** Latest `runtime.loadAdmission` reading from the last fetched report. */
  loadAdmission:
    | NonNullable<DaemonStatusReport['runtime']['loadAdmission']>
    | undefined;
  /** Latest fresh enabled `runtime.diskSpace` reading, or `undefined` when unavailable/errored. */
  diskSpace: DaemonDiskSpaceSnapshot | undefined;
  /** True iff the latest fresh summary reports `loadAdmission.overloaded === true`. */
  pollOverloaded: boolean;
  /** Latest fetched status report (undefined before first success). */
  report: DaemonStatusReport | undefined;
  /**
   * Feeds a summary poll outcome from an active `DaemonStatusDialog` so outer
   * health and overload indicators stay live while `suspended` prevents
   * duplicate 5 s requests.
   */
  syncSummary: (update: DaemonHealthSyncUpdate) => void;
}

/**
 * Shared App-level lightweight daemon health poller (`GET /daemon/status?metrics=0`).
 *
 * Respects tab visibility (`document.hidden`), coalesces overlapping in-flight
 * polls across mount and interval ticks, and suspends polling while an open
 * `DaemonStatusDialog` already owns the 5 s full-summary poll.
 *
 * Best-effort by design: outside a workspace provider the poll simply stays
 * idle instead of throwing.
 */
export function useDaemonHealthSummary(options: {
  enabled: boolean;
  /** True while `DaemonStatusDialog` is open and owns summary polling. */
  suspended?: boolean;
}): DaemonHealthSummary {
  const { enabled, suspended = false } = options;
  const workspace = useOptionalDaemonWorkspace();
  const actions = workspace?.actions;

  // A backgrounded tab must not issue the mount request either; becoming
  // visible re-enables the resource and its autoLoad effect.
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const [syncedError, setSyncedError] = useState<Error | undefined>(undefined);
  useEffect(() => {
    if (!enabled) setSyncedError(undefined);
  }, [enabled]);

  // Guard in-flight outer polls against clearing a dialog-synced error after
  // suspension takes effect.
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  // Track the mount/autoLoad request too: the interval guard alone would
  // stack a second summary on top of a mount request the daemon holds for
  // the full 30 s client timeout.
  const pendingRef = useRef(0);
  const load = useCallback(() => {
    pendingRef.current += 1;
    return actions!
      .loadDaemonStatus('summary', { includeMetrics: false })
      .then((next) => {
        if (!suspendedRef.current) setSyncedError(undefined);
        return next;
      })
      .finally(() => {
        pendingRef.current -= 1;
      });
  }, [actions]);

  const canPoll = enabled && !suspended && actions !== undefined && visible;
  const {
    data: report,
    error,
    reload,
    replaceData,
  } = useDaemonResource(load, {
    enabled: canPoll,
    autoLoad: true,
  });
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!enabled || suspended || actions === undefined) return;
    const timer = setInterval(() => {
      // Same guards as the status dialog poller: a saturated daemon can hold
      // a summary request for the full 30 s client timeout, and a hidden tab
      // should not add load to the condition being reported.
      if (document.hidden || inFlightRef.current || pendingRef.current > 0)
        return;
      inFlightRef.current = true;
      void reload().finally(() => {
        inFlightRef.current = false;
      });
    }, DAEMON_HEALTH_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, suspended, actions, reload]);

  const syncSummary = useCallback(
    (update: DaemonHealthSyncUpdate) => {
      if (update.error !== undefined) {
        setSyncedError(update.error);
        return;
      }
      if (update.report !== undefined) {
        setSyncedError(undefined);
        replaceData(update.report);
      }
    },
    [replaceData],
  );

  const effectiveError = error ?? syncedError;
  const fresh = enabled && effectiveError === undefined && report !== undefined;
  // A daemon (or a test fixture) may answer with an envelope carrying no
  // `runtime` block at all; guard the nested read so a partial payload degrades
  // to "no reading" instead of throwing the App into its root ErrorBoundary.
  const loadAdmission = report?.runtime?.loadAdmission;
  const rawDiskSpace = report?.runtime?.diskSpace;
  const diskSpace =
    fresh && rawDiskSpace?.enabled === true ? rawDiskSpace : undefined;

  return {
    status: fresh ? report.status : undefined,
    issueCount:
      fresh && Array.isArray(report.issues) ? report.issues.length : 0,
    loadAdmission,
    diskSpace,
    pollOverloaded: fresh && loadAdmission?.overloaded === true,
    report,
    syncSummary,
  };
}
