/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonModelHealthResponse,
  DaemonModelRouteHealth,
  DaemonModelRouteHealthStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { isBaselineOnlyModelHealth } from '../model-health';
import { getModelHealthMessages } from '../model-health-messages';
import {
  getDaemonModelPerformanceMessages,
  type DaemonModelPerformanceMessages,
  type ModelPerfSortKey,
} from './daemon-model-performance-messages';
import styles from './DaemonModelPerformanceSection.module.css';

export interface DaemonModelPerformanceClient {
  daemonModelHealth?: (options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }) => Promise<DaemonModelHealthResponse>;
}

const SORT_KEYS: readonly ModelPerfSortKey[] = [
  'status',
  'speed',
  'ttft',
  'errorRate',
  'activeSessions',
];

const STATUS_RANK: Record<DaemonModelRouteHealthStatus, number> = {
  healthy: 0,
  degraded: 1,
  unknown: 2,
  unhealthy: 3,
};

function effectiveSpeed(route: DaemonModelRouteHealth): number | undefined {
  if (route.outputTokensPerSec !== undefined && route.outputTokensPerSec > 0) {
    return route.outputTokensPerSec;
  }
  if (
    isBaselineOnlyModelHealth(route) &&
    route.baseline?.outputTokensPerSec !== undefined &&
    route.baseline.outputTokensPerSec > 0
  ) {
    return route.baseline.outputTokensPerSec;
  }
  return undefined;
}

function effectiveTtftP50(route: DaemonModelRouteHealth): number | undefined {
  if (route.ttftP50Ms !== undefined) return route.ttftP50Ms;
  if (isBaselineOnlyModelHealth(route)) return route.baseline?.ttftP50Ms;
  return undefined;
}

function effectiveTtftP95(route: DaemonModelRouteHealth): number | undefined {
  if (route.ttftP95Ms !== undefined) return route.ttftP95Ms;
  if (isBaselineOnlyModelHealth(route)) return route.baseline?.ttftP95Ms;
  return undefined;
}

function effectiveErrorSource(route: DaemonModelRouteHealth): {
  errorRate?: number;
  retryRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  fromBaseline: boolean;
} {
  if (route.localFaultOverride && route.local) {
    return {
      errorRate: route.local.errorRate,
      retryRate: route.local.retryRate,
      requests: route.local.requests,
      errors: route.local.errors,
      retries: route.local.retries,
      fromBaseline: false,
    };
  }
  if (isBaselineOnlyModelHealth(route) && route.baseline) {
    return {
      errorRate: route.baseline.errorRate,
      retryRate: route.baseline.retryRate,
      requests: route.baseline.requests,
      fromBaseline: true,
    };
  }
  return {
    errorRate: route.errorRate,
    retryRate: route.retryRate,
    requests: route.requests,
    errors: route.errors,
    retries: route.retries,
    fromBaseline: false,
  };
}

function effectiveCacheReadRate(
  route: DaemonModelRouteHealth,
): { value: number; fromBaseline: boolean } | undefined {
  if (route.cacheReadRate !== undefined) {
    return { value: route.cacheReadRate, fromBaseline: false };
  }
  if (
    isBaselineOnlyModelHealth(route) &&
    route.baseline?.cacheReadRate !== undefined
  ) {
    return { value: route.baseline.cacheReadRate, fromBaseline: true };
  }
  return undefined;
}

export function sortDaemonModelPerformanceRoutes(
  routes: readonly DaemonModelRouteHealth[],
  sortKey: ModelPerfSortKey,
): DaemonModelRouteHealth[] {
  return [...routes].sort((a, b) => {
    const speedA = effectiveSpeed(a) ?? -1;
    const speedB = effectiveSpeed(b) ?? -1;
    const ttftA = effectiveTtftP50(a) ?? Number.POSITIVE_INFINITY;
    const ttftB = effectiveTtftP50(b) ?? Number.POSITIVE_INFINITY;
    const errA = effectiveErrorSource(a).errorRate;
    const errB = effectiveErrorSource(b).errorRate;

    if (sortKey === 'speed') {
      if (speedA !== speedB) return speedB - speedA;
      if (ttftA !== ttftB) return ttftA - ttftB;
      return a.routeKey.localeCompare(b.routeKey);
    }

    if (sortKey === 'ttft') {
      if (ttftA !== ttftB) return ttftA - ttftB;
      if (speedA !== speedB) return speedB - speedA;
      return a.routeKey.localeCompare(b.routeKey);
    }

    if (sortKey === 'errorRate') {
      const rankErrA = errA ?? -1;
      const rankErrB = errB ?? -1;
      if (rankErrA !== rankErrB) return rankErrB - rankErrA;
      const statusDiff = STATUS_RANK[b.status] - STATUS_RANK[a.status];
      if (statusDiff !== 0) return statusDiff;
      return a.routeKey.localeCompare(b.routeKey);
    }

    if (sortKey === 'activeSessions') {
      if (a.activeSessions !== b.activeSessions) {
        return b.activeSessions - a.activeSessions;
      }
      if (speedA !== speedB) return speedB - speedA;
      return a.routeKey.localeCompare(b.routeKey);
    }

    // Default: status tier (healthy -> degraded -> unknown -> unhealthy),
    // then higher speed, then lower TTFT, then lower error rate.
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    if (speedA !== speedB) return speedB - speedA;
    if (ttftA !== ttftB) return ttftA - ttftB;
    const safeErrA = errA ?? Number.POSITIVE_INFINITY;
    const safeErrB = errB ?? Number.POSITIVE_INFINITY;
    if (safeErrA !== safeErrB) return safeErrA - safeErrB;
    return a.routeKey.localeCompare(b.routeKey);
  });
}

function formatTps(value: number): string {
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} tok/s`;
}

function formatLatencyMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(Math.round((ms / 1000) * 10) / 10).toFixed(1)}s`;
}

function formatPct(rate: number): string {
  const pct = Math.round(rate * 1000) / 10;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function formatLastErrorHint(
  route: DaemonModelRouteHealth,
  language: string,
): string | undefined {
  const err =
    route.lastError ??
    (route.localFaultOverride ? route.local?.lastError : undefined);
  if (!err) return undefined;
  const hm = getModelHealthMessages(language);
  const parts: string[] = [];
  if (err.statusCode !== undefined) parts.push(String(err.statusCode));
  if (err.failureReason) {
    parts.push(hm.reasonLabels[err.failureReason] ?? err.failureReason);
  } else if (err.errorType) {
    parts.push(err.errorType);
  } else if (err.message) {
    parts.push(err.message);
  }
  return parts.join(' · ') || undefined;
}

function statusDotClass(status: DaemonModelRouteHealthStatus): string {
  switch (status) {
    case 'healthy':
      return styles.statusDotHealthy;
    case 'degraded':
      return styles.statusDotDegraded;
    case 'unhealthy':
      return styles.statusDotUnhealthy;
    default:
      return styles.statusDotUnknown;
  }
}

function formatTtftCell(route: DaemonModelRouteHealth): {
  text: string;
  fromBaseline: boolean;
} {
  const baselineOnly = isBaselineOnlyModelHealth(route);
  const p50 = effectiveTtftP50(route);
  const p95 = effectiveTtftP95(route);
  const prefix = baselineOnly ? '~' : '';
  if (p50 !== undefined && p95 !== undefined) {
    return {
      text: `${prefix}${formatLatencyMs(p50)} / ${formatLatencyMs(p95)}`,
      fromBaseline: baselineOnly,
    };
  }
  if (p50 !== undefined) {
    return {
      text: `${prefix}${formatLatencyMs(p50)}`,
      fromBaseline: baselineOnly,
    };
  }
  if (p95 !== undefined) {
    return {
      text: `${prefix}P95 ${formatLatencyMs(p95)}`,
      fromBaseline: baselineOnly,
    };
  }
  return { text: '—', fromBaseline: false };
}

function formatErrorRetryCell(
  route: DaemonModelRouteHealth,
  messages: DaemonModelPerformanceMessages,
): { text: string; title?: string; fromBaseline: boolean } {
  const src = effectiveErrorSource(route);
  if (src.errorRate === undefined && src.retryRate === undefined) {
    return { text: '—', fromBaseline: false };
  }
  const prefix = src.fromBaseline ? '~' : '';
  const errStr = src.errorRate !== undefined ? formatPct(src.errorRate) : '—';
  const retryStr = src.retryRate !== undefined ? formatPct(src.retryRate) : '—';
  const title = src.fromBaseline
    ? messages.baselineRateTitle
    : src.requests !== undefined
      ? messages.requestsTooltip(
          src.requests,
          src.errors ?? 0,
          src.retries ?? 0,
        )
      : undefined;
  return {
    text: `${prefix}${errStr} / ${retryStr}`,
    title,
    fromBaseline: src.fromBaseline,
  };
}

export function DaemonModelPerformanceSection({
  client,
}: {
  client?: DaemonModelPerformanceClient;
}) {
  const { language } = useI18n();
  const messages = getDaemonModelPerformanceMessages(language);
  const [snapshot, setSnapshot] = useState<
    DaemonModelHealthResponse | undefined
  >(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ detail?: string } | undefined>(
    undefined,
  );
  const [sortKey, setSortKey] = useState<ModelPerfSortKey>('status');

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const loadModelHealth = client?.daemonModelHealth;

  const fetchHealth = useCallback(
    async (refresh: boolean) => {
      if (typeof loadModelHealth !== 'function') return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = (requestIdRef.current += 1);
      setLoading(true);
      setError(undefined);
      try {
        const next = await loadModelHealth.call(client, {
          ...(refresh ? { refresh: true } : {}),
          signal: controller.signal,
        });
        if (!mountedRef.current || reqId !== requestIdRef.current) return;
        setSnapshot(
          next && Array.isArray(next.routes)
            ? next
            : {
                v: 1,
                generatedAt: Date.now(),
                windowMs: 0,
                activeSessionWindowMs: 0,
                routes: [],
              },
        );
      } catch (err) {
        if (
          !mountedRef.current ||
          reqId !== requestIdRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setError({
          detail: err instanceof Error && err.message ? err.message : undefined,
        });
      } finally {
        if (mountedRef.current && reqId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [client, loadModelHealth],
  );

  useEffect(() => {
    mountedRef.current = true;
    setSnapshot(undefined);
    setError(undefined);
    void fetchHealth(false);
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [fetchHealth]);

  const sortedRoutes = useMemo(
    () => sortDaemonModelPerformanceRoutes(snapshot?.routes ?? [], sortKey),
    [snapshot?.routes, sortKey],
  );

  if (typeof loadModelHealth !== 'function') {
    return null;
  }

  return (
    <section
      className={styles.card}
      data-daemon-section="model-performance"
      aria-label={messages.title}
    >
      <div className={styles.header}>
        <div className={styles.headerMeta}>
          <h3 className={styles.title}>{messages.title}</h3>
          {snapshot && (
            <span className={styles.subtitle}>
              {messages.subtitle(snapshot.routes.length)}
            </span>
          )}
        </div>
        <div className={styles.actions}>
          {sortedRoutes.length > 1 && (
            <div
              className={styles.sortBar}
              role="group"
              aria-label={messages.sortLabel}
            >
              {SORT_KEYS.map((key) => {
                const active = sortKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`${styles.sortChip} ${
                      active ? styles.sortChipActive : ''
                    }`}
                    aria-pressed={active}
                    data-model-perf-sort={key}
                    onClick={() => setSortKey(key)}
                  >
                    {messages.sortOptions[key]}
                  </button>
                );
              })}
            </div>
          )}
          <button
            type="button"
            className={styles.refreshButton}
            disabled={loading}
            data-model-perf-refresh=""
            onClick={() => void fetchHealth(true)}
          >
            {loading ? messages.refreshing : messages.refresh}
          </button>
        </div>
      </div>

      {error && (
        <div className={styles.error} role="alert">
          {error.detail
            ? `${messages.loadFailed}: ${error.detail}`
            : messages.loadFailed}
        </div>
      )}

      {!snapshot && loading ? (
        <div className={styles.empty}>{messages.loading}</div>
      ) : sortedRoutes.length === 0 ? (
        !error && <div className={styles.empty}>{messages.empty}</div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">{messages.columns.model}</th>
                <th scope="col">{messages.columns.status}</th>
                <th scope="col" className={styles.numHeader}>
                  {messages.columns.speed}
                </th>
                <th scope="col" className={styles.numHeader}>
                  {messages.columns.ttft}
                </th>
                <th scope="col" className={styles.numHeader}>
                  {messages.columns.errorRetry}
                </th>
                <th scope="col" className={styles.numHeader}>
                  {messages.columns.cacheRead}
                </th>
                <th scope="col" className={styles.numHeader}>
                  {messages.columns.activeSessions}
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedRoutes.map((route) => {
                const baselineOnly = isBaselineOnlyModelHealth(route);
                const speed = effectiveSpeed(route);
                const ttft = formatTtftCell(route);
                const errRetry = formatErrorRetryCell(route, messages);
                const cache = effectiveCacheReadRate(route);
                const errorHint = formatLastErrorHint(route, language);
                const sourceLabel = baselineOnly
                  ? messages.sourceBaseline
                  : route.source === 'provider'
                    ? messages.sourceProvider
                    : messages.sourceLocal;
                const statusLabel = messages.statusLabels[route.status];

                return (
                  <tr
                    key={route.routeKey}
                    data-model-perf-route={route.routeKey}
                    data-model-perf-status={route.status}
                    data-model-perf-baseline={baselineOnly ? 'true' : undefined}
                  >
                    <td className={styles.modelCell}>
                      <div className={styles.modelPrimary}>
                        <span className={styles.modelId}>{route.modelId}</span>
                        <span
                          className={`${styles.sourceBadge} ${
                            baselineOnly
                              ? styles.sourceBadgeBaseline
                              : route.source === 'provider'
                                ? styles.sourceBadgeProvider
                                : ''
                          }`}
                          title={
                            baselineOnly ? messages.baselineTooltip : undefined
                          }
                        >
                          {sourceLabel}
                        </span>
                        {route.localFaultOverride && (
                          <span className={styles.sourceBadge}>
                            {messages.localFaultBadge}
                          </span>
                        )}
                      </div>
                      {route.endpointHost && (
                        <div className={styles.endpointHost}>
                          {route.endpointHost}
                        </div>
                      )}
                    </td>
                    <td className={styles.statusCell}>
                      <span
                        className={styles.statusLine}
                        title={
                          baselineOnly ? messages.baselineTooltip : route.note
                        }
                      >
                        <span
                          className={`${styles.statusDot} ${statusDotClass(route.status)}`}
                          aria-hidden="true"
                        />
                        <span>{statusLabel}</span>
                      </span>
                      {errorHint && (
                        <div className={styles.statusReason} title={errorHint}>
                          {errorHint}
                        </div>
                      )}
                    </td>
                    <td
                      className={`${styles.numCell} ${
                        baselineOnly ? styles.baselineValue : ''
                      }`}
                      title={
                        baselineOnly && speed !== undefined
                          ? messages.baselineSpeedTitle
                          : undefined
                      }
                    >
                      {speed !== undefined
                        ? `${baselineOnly ? '~' : ''}${formatTps(speed)}`
                        : '—'}
                    </td>
                    <td
                      className={`${styles.numCell} ${
                        ttft.fromBaseline ? styles.baselineValue : ''
                      }`}
                      title={
                        ttft.fromBaseline
                          ? messages.baselineTtftTitle
                          : undefined
                      }
                    >
                      {ttft.text}
                    </td>
                    <td
                      className={`${styles.numCell} ${
                        errRetry.fromBaseline ? styles.baselineValue : ''
                      }`}
                      title={errRetry.title}
                    >
                      {errRetry.text}
                    </td>
                    <td
                      className={`${styles.numCell} ${
                        cache?.fromBaseline ? styles.baselineValue : ''
                      }`}
                      title={
                        cache?.fromBaseline
                          ? messages.baselineCacheTitle
                          : undefined
                      }
                    >
                      {cache !== undefined
                        ? `${cache.fromBaseline ? '~' : ''}${formatPct(cache.value)}`
                        : '—'}
                    </td>
                    <td className={styles.numCell}>{route.activeSessions}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
