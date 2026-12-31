/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonDiskSpaceSnapshot,
  type DaemonHostMemorySnapshot,
  type DaemonStatusHealthReport,
  type DaemonStatusReport,
  type DaemonStatusReportIssue,
  type DaemonStatusReportLevel,
} from '@qwen-code/sdk/daemon';
import { useOptionalDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import { useDaemonResource } from './useDaemonResource.js';

export const DAEMON_HEALTH_POLL_INTERVAL_MS = 5_000;

const LIGHTWEIGHT_STATUS_FEATURE = 'daemon_status_lightweight';
const NO_ISSUES: readonly DaemonStatusReportIssue[] = [];

type DaemonHealthReport = DaemonStatusReport | DaemonStatusHealthReport;

export function isInvalidDetailHttpError(err: unknown): boolean {
  if (!(err instanceof DaemonHttpError) || err.status !== 400) return false;
  if (typeof err.body !== 'object' || err.body === null) return false;
  return (err.body as { code?: unknown }).code === 'invalid_detail';
}

export interface DaemonHealthSyncUpdate {
  report?: DaemonHealthReport;
  error?: Error;
}

export interface DaemonHealthSummary {
  /** Overall daemon health rollup (`undefined` while disabled, loading, or errored). */
  status: DaemonStatusReportLevel | undefined;
  /** Issue count from the latest fresh summary (`0` while unavailable or errored). */
  issueCount: number;
  /** Issues from the latest fresh summary (empty while unavailable or errored). */
  issues: readonly DaemonStatusReportIssue[];
  /** Latest `runtime.loadAdmission` reading from the last fetched report. */
  loadAdmission:
    | NonNullable<DaemonStatusReport['runtime']['loadAdmission']>
    | undefined;
  /** Latest fresh enabled `runtime.hostMemory` reading, or `undefined` when unavailable/errored. */
  hostMemory: DaemonHostMemorySnapshot | undefined;
  /** Latest fresh enabled `runtime.diskSpace` reading, or `undefined` when unavailable/errored. */
  diskSpace: DaemonDiskSpaceSnapshot | undefined;
  /** True iff the latest fresh summary reports `loadAdmission.overloaded === true`. */
  pollOverloaded: boolean;
  /**
   * Feeds a summary poll outcome from an active `DaemonStatusDialog` so outer
   * health and overload indicators stay live while `suspended` prevents
   * duplicate 5 s requests.
   */
  syncSummary: (update: DaemonHealthSyncUpdate) => void;
}

/**
 * Shared App-level lightweight daemon health poller
 * (`GET /daemon/status?detail=health`, falling back to `?metrics=0` on older
 * daemons).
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

  // Read capability and client via refs so late capabilities resolution switches
  // subsequent 5 s ticks to `?detail=health` without tearing down `reload`.
  const supportsHealthRef = useRef(false);
  supportsHealthRef.current =
    workspace?.capabilities?.features.includes(LIGHTWEIGHT_STATUS_FEATURE) ===
    true;
  const clientRef = useRef(workspace?.client);
  const healthFallbackRef = useRef(false);
  if (clientRef.current !== workspace?.client) {
    clientRef.current = workspace?.client;
    healthFallbackRef.current = false;
  }

  // Track the mount/autoLoad request too: the interval guard alone would
  // stack a second summary on top of a mount request the daemon holds for
  // the full 30 s client timeout.
  const pendingRef = useRef(0);
  const load = useCallback(async (): Promise<DaemonHealthReport> => {
    pendingRef.current += 1;
    try {
      const activeClient = clientRef.current;
      const useHealth = supportsHealthRef.current && !healthFallbackRef.current;
      let next: DaemonHealthReport;
      if (useHealth) {
        try {
          next = await actions!.loadDaemonStatus('health');
        } catch (err) {
          if (!isInvalidDetailHttpError(err)) throw err;
          if (clientRef.current === activeClient) {
            healthFallbackRef.current = true;
          }
          next = await actions!.loadDaemonStatus('summary', {
            includeMetrics: false,
          });
        }
      } else {
        next = await actions!.loadDaemonStatus('summary', {
          includeMetrics: false,
        });
      }
      if (!suspendedRef.current) setSyncedError(undefined);
      return next;
    } finally {
      pendingRef.current -= 1;
    }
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
  const rawLoadAdmission = report?.runtime?.loadAdmission;
  const loadAdmission = fresh ? rawLoadAdmission : undefined;
  const rawHostMemory = report?.runtime?.hostMemory;
  const hostMemory =
    fresh && rawHostMemory?.enabled === true ? rawHostMemory : undefined;
  const rawDiskSpace = report?.runtime?.diskSpace;
  const diskSpace =
    fresh && rawDiskSpace?.enabled === true ? rawDiskSpace : undefined;

  const issues =
    fresh && Array.isArray(report.issues) ? report.issues : NO_ISSUES;

  return {
    status: fresh ? report.status : undefined,
    issueCount: issues.length,
    issues,
    loadAdmission,
    hostMemory,
    diskSpace,
    pollOverloaded: fresh && loadAdmission?.overloaded === true,
    syncSummary,
  };
}
