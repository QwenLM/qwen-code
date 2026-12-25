/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { JavaManagedAgentHttpError } from '../java-managed-agent-client';
import type {
  ManagedStatusIncidentsResponse,
  ManagedStatusPerformanceResponse,
  ManagedStatusPerformanceWindow,
  ManagedStatusProvider,
  ManagedStatusSessionFilter,
  ManagedStatusSessionsResponse,
  ManagedStatusSummary,
  ManagedStatusUsageQuery,
  ManagedStatusUsageRange,
  ManagedStatusUsageResponse,
} from './managed-status-types';

export const MANAGED_STATUS_SUMMARY_POLL_MS = 20_000;
export const MANAGED_STATUS_OPEN_TAB_POLL_MS = 15_000;

function isDocumentHidden(): boolean {
  return (
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  );
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function isWorkspaceNotFoundError(error: unknown): boolean {
  return (
    error instanceof JavaManagedAgentHttpError &&
    error.status === 404 &&
    error.code === 'workspace_not_found'
  );
}

function isUnsupportedStatusError(error: unknown): boolean {
  return (
    error instanceof JavaManagedAgentHttpError &&
    (error.status === 405 ||
      (error.status === 404 && !isWorkspaceNotFoundError(error)))
  );
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export interface ManagedStatusSummaryState {
  summary: ManagedStatusSummary | undefined;
  summaryScope: string | undefined;
  loading: boolean;
  error: Error | null;
  unsupported: boolean;
  refresh: () => Promise<void>;
}

/**
 * Lightweight summary poller for the sidebar entry and Overview tab.
 * Polls every 20s when closed, pauses when `document.hidden` or suspended
 * (dialog open), deduplicates in-flight calls, and stops cleanly on unsupported
 * 404/405 responses. A `workspace_not_found` 404 clears the stale summary but
 * keeps polling so the entry recovers once the workspace becomes available.
 */
export function useManagedStatusSummary({
  statusProvider,
  clientId,
  workspaceId,
  enabled,
  suspended,
  pollIntervalMs = MANAGED_STATUS_SUMMARY_POLL_MS,
}: {
  statusProvider: ManagedStatusProvider | undefined;
  clientId: string;
  workspaceId?: string;
  enabled: boolean;
  suspended: boolean;
  pollIntervalMs?: number;
}): ManagedStatusSummaryState {
  const [summary, setSummary] = useState<ManagedStatusSummary | undefined>();
  const [summaryScope, setSummaryScope] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [unsupported, setUnsupported] = useState(false);

  const inFlightRef = useRef(false);
  const unsupportedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef(0);

  // Reset unsupported/stale state when provider or scope changes.
  useEffect(() => {
    epochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    unsupportedRef.current = false;
    setUnsupported(false);
    setSummary(undefined);
    setSummaryScope(undefined);
    setError(null);
  }, [statusProvider, workspaceId]);

  const fetchOnce = useCallback(
    async (force: boolean) => {
      if (!statusProvider || !enabled) return;
      if (!force && (unsupportedRef.current || inFlightRef.current)) return;
      if (inFlightRef.current) return;

      const epoch = epochRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = true;
      setLoading(true);
      try {
        const next = await statusProvider.getSummary(
          workspaceId ? { workspaceId } : {},
          { clientId, signal: controller.signal },
        );
        if (epoch !== epochRef.current || controller.signal.aborted) return;
        unsupportedRef.current = false;
        setUnsupported(false);
        setSummary(next);
        setSummaryScope(workspaceId ?? '');
        setError(null);
      } catch (err: unknown) {
        if (
          epoch !== epochRef.current ||
          controller.signal.aborted ||
          isAbortError(err)
        ) {
          return;
        }
        if (isWorkspaceNotFoundError(err)) {
          unsupportedRef.current = false;
          setUnsupported(false);
          setSummary(undefined);
          setSummaryScope(undefined);
          setError(toError(err));
          return;
        }
        if (isUnsupportedStatusError(err)) {
          unsupportedRef.current = true;
          setUnsupported(true);
          setSummary(undefined);
          setSummaryScope(undefined);
          setError(null);
          return;
        }
        setError(toError(err));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          inFlightRef.current = false;
        }
        if (epoch === epochRef.current) {
          setLoading(false);
        }
      }
    },
    [clientId, enabled, statusProvider, workspaceId],
  );

  useEffect(() => {
    if (!statusProvider || !enabled || suspended) {
      return;
    }

    let timer: ReturnType<typeof setInterval> | undefined;

    const startPolling = () => {
      if (timer !== undefined || isDocumentHidden() || unsupportedRef.current) {
        return;
      }
      void fetchOnce(false);
      timer = setInterval(() => {
        if (!isDocumentHidden() && !unsupportedRef.current) {
          void fetchOnce(false);
        }
      }, pollIntervalMs);
    };

    const stopPolling = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const onVisibilityChange = () => {
      if (isDocumentHidden()) {
        stopPolling();
      } else {
        startPolling();
      }
    };

    startPolling();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [enabled, fetchOnce, pollIntervalMs, statusProvider, suspended]);

  const refresh = useCallback(async () => {
    await fetchOnce(true);
  }, [fetchOnce]);

  return { summary, summaryScope, loading, error, unsupported, refresh };
}

export function buildManagedStatusUsageRequest(
  range: ManagedStatusUsageRange,
  workspaceId: string | undefined,
  heatmapDays: number,
  utcOffsetMinutes: number = -new Date().getTimezoneOffset(),
): ManagedStatusUsageQuery {
  return {
    range,
    ...(workspaceId ? { workspaceId } : {}),
    utcOffsetMinutes,
    heatmapDays,
  };
}

export function useManagedStatusUsage({
  statusProvider,
  clientId,
  workspaceId,
  range,
  heatmapDays,
  active,
}: {
  statusProvider: ManagedStatusProvider | undefined;
  clientId: string;
  workspaceId?: string;
  range: ManagedStatusUsageRange;
  heatmapDays: number;
  active: boolean;
}) {
  const [data, setData] = useState<ManagedStatusUsageResponse | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef(0);

  const load = useCallback(async () => {
    if (!statusProvider || !active || inFlightRef.current) return;
    const epoch = ++epochRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const next = await statusProvider.queryUsage(
        buildManagedStatusUsageRequest(range, workspaceId, heatmapDays),
        { clientId, signal: controller.signal },
      );
      if (epoch !== epochRef.current || controller.signal.aborted) return;
      setData(next);
      setError(null);
    } catch (err: unknown) {
      if (
        epoch !== epochRef.current ||
        controller.signal.aborted ||
        isAbortError(err)
      ) {
        return;
      }
      setError(toError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
      }
      if (epoch === epochRef.current) setLoading(false);
    }
  }, [active, clientId, heatmapDays, range, statusProvider, workspaceId]);

  useEffect(() => {
    if (!active) return;
    inFlightRef.current = false;
    void load();
    return () => {
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [active, load]);

  return { data, loading, error, reload: load };
}

export function useManagedStatusPerformance({
  statusProvider,
  clientId,
  workspaceId,
  window,
  active,
}: {
  statusProvider: ManagedStatusProvider | undefined;
  clientId: string;
  workspaceId?: string;
  window: ManagedStatusPerformanceWindow;
  active: boolean;
}) {
  const [data, setData] = useState<
    ManagedStatusPerformanceResponse | undefined
  >();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef(0);

  const load = useCallback(async () => {
    if (!statusProvider || !active || inFlightRef.current) return;
    const epoch = ++epochRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const next = await statusProvider.queryPerformance(
        {
          window,
          ...(workspaceId ? { workspaceId } : {}),
        },
        { clientId, signal: controller.signal },
      );
      if (epoch !== epochRef.current || controller.signal.aborted) return;
      setData(next);
      setError(null);
    } catch (err: unknown) {
      if (
        epoch !== epochRef.current ||
        controller.signal.aborted ||
        isAbortError(err)
      ) {
        return;
      }
      setError(toError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
      }
      if (epoch === epochRef.current) setLoading(false);
    }
  }, [active, clientId, statusProvider, window, workspaceId]);

  useEffect(() => {
    if (!active) return;
    inFlightRef.current = false;
    void load();
    return () => {
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [active, load]);

  return { data, loading, error, reload: load };
}

export function useManagedStatusDiagnostics({
  statusProvider,
  clientId,
  workspaceId,
  filter,
  active,
  pollIntervalMs = MANAGED_STATUS_OPEN_TAB_POLL_MS,
}: {
  statusProvider: ManagedStatusProvider | undefined;
  clientId: string;
  workspaceId?: string;
  filter: ManagedStatusSessionFilter;
  active: boolean;
  pollIntervalMs?: number;
}) {
  const [sessions, setSessions] = useState<
    ManagedStatusSessionsResponse | undefined
  >();
  const [incidents, setIncidents] = useState<
    ManagedStatusIncidentsResponse | undefined
  >();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef(0);

  const load = useCallback(async () => {
    if (!statusProvider || !active || inFlightRef.current) return;
    const epoch = ++epochRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const [nextSessions, nextIncidents] = await Promise.all([
        statusProvider.querySessions(
          {
            ...(workspaceId ? { workspaceId } : {}),
            filter,
            limit: 50,
          },
          { clientId, signal: controller.signal },
        ),
        statusProvider.queryIncidents(
          {
            ...(workspaceId ? { workspaceId } : {}),
            limit: 50,
          },
          { clientId, signal: controller.signal },
        ),
      ]);
      if (epoch !== epochRef.current || controller.signal.aborted) return;
      setSessions(nextSessions);
      setIncidents(nextIncidents);
      setError(null);
    } catch (err: unknown) {
      if (
        epoch !== epochRef.current ||
        controller.signal.aborted ||
        isAbortError(err)
      ) {
        return;
      }
      setError(toError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
      }
      if (epoch === epochRef.current) setLoading(false);
    }
  }, [active, clientId, filter, statusProvider, workspaceId]);

  useEffect(() => {
    if (!active || !statusProvider) return;
    inFlightRef.current = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const start = () => {
      if (timer !== undefined || isDocumentHidden()) return;
      void load();
      timer = setInterval(() => {
        if (!isDocumentHidden()) {
          void load();
        }
      }, pollIntervalMs);
    };

    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const onVisibilityChange = () => {
      if (isDocumentHidden()) stop();
      else start();
    };

    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [active, load, pollIntervalMs, statusProvider]);

  return { sessions, incidents, loading, error, reload: load };
}
