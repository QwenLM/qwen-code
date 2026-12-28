/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Read-only usage-dashboard surface behind the Web Shell Daemon Status
 * "统计 / Usage" tab. Serves the selected range's (`today`/`week`/`month`)
 * flattened token totals plus a trailing per-day heatmap, computed by core's
 * `buildUsageDashboard` from token ledgers in the registered workspaces' own
 * runtime roots and the global session history (`usage_record.jsonl` unioned with
 * a replay of recent transcripts) for sessions, tool calls, changed lines and
 * skills. A
 * day the ledger covers replaces that day's session-record tokens rather than
 * adding to them. The load never appends to `usage_record.jsonl`, but it may
 * write disposable per-transcript summaries under
 * `<runtime>/cache/usage-summary/`.
 *
 * Open GET (no `mutate` gate), consistent with `GET /daemon/status` and
 * `GET /scheduled-tasks`: it exposes only aggregate local usage counts and
 * mutates no authoritative record.
 *
 * The heavy step — the session history can replay recent transcripts — is
 * cached once (range-independent, and covering the widest heatmap window), so
 * toggling Today/7D/30D re-aggregates cheaply from a single disk read instead of
 * re-loading per range, and concurrent requests coalesce onto the in-flight load.
 */

import type { Application } from 'express';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
  loadUsageHourly,
  type UsageHourly,
  localDateKey,
  type UsageDashboard,
  type UsageDashboardProgress,
  type UsageDashboardSources,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { filterActiveQuotaWindows } from '@qwen-code/qwen-code-core/services/quota-window-tracker.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';

const DEFAULT_HEATMAP_DAYS = 183;
const MIN_HEATMAP_DAYS = 1;
const MAX_HEATMAP_DAYS = 366;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHED_DASHBOARDS_PER_SNAPSHOT = 32;

// The summary window the UI toggle exposes (Today / 7D / 30D). A subset of
// core's `TimeRange`; core maps week→7 days and month→30 days.
const USAGE_RANGES = ['today', 'week', 'month'] as const;
type UsageRange = (typeof USAGE_RANGES)[number];

export interface RegisterUsageStatsRoutesDeps {
  /** Injectable for tests; defaults to core's disk-backed source loader. */
  loadSources?: (
    onProgress?: (progress: UsageDashboardProgress) => void,
  ) => Promise<UsageDashboardSources>;
  /** Injectable for tests; defaults to core's hourly ledger aggregator. */
  loadHourly?: (
    sources: UsageDashboardSources,
    dashboard: UsageDashboard,
  ) => Promise<UsageHourly>;
  /** Coalescing/refresh window for the cached sources. Defaults to 60s. */
  cacheTtlMs?: number;
  /**
   * Window after `cacheTtlMs` during which a settled snapshot is served
   * immediately while a single background refresh updates it. Disabled (`0`)
   * whenever `cacheTtlMs` is `0`.
   */
  staleWhileRevalidateMs?: number;
  /** Resolved ledger roots for the current daemon's registered workspaces. */
  getLedgerRuntimeBaseDirs?: () => readonly string[];
}

/** Parse `?range=`; anything invalid falls back to `today` (matches core). */
function parseRange(raw: unknown): UsageRange {
  return typeof raw === 'string' &&
    (USAGE_RANGES as readonly string[]).includes(raw)
    ? (raw as UsageRange)
    : 'today';
}

function isUsageDate(date: unknown, now: number): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const earliest = new Date(now);
  earliest.setHours(12, 0, 0, 0);
  earliest.setDate(earliest.getDate() - (MAX_HEATMAP_DAYS - 1));
  return (
    date >= localDateKey(earliest.getTime()) &&
    date <= localDateKey(now) &&
    localDateKey(Date.parse(`${date}T12:00:00`)) === date
  );
}

/** Parse + clamp `?heatmapDays=`; anything invalid falls back to the default. */
function parseHeatmapDays(raw: unknown): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return DEFAULT_HEATMAP_DAYS;
  }
  const value = Number.parseInt(raw, 10);
  return Math.min(MAX_HEATMAP_DAYS, Math.max(MIN_HEATMAP_DAYS, value));
}

function parseRefresh(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

function serializeRootsKey(
  roots: readonly string[] | undefined,
): string | null {
  if (roots === undefined) return null;
  return JSON.stringify([...new Set(roots)].sort());
}

export function registerUsageStatsRoutes(
  app: Application,
  deps: RegisterUsageStatsRoutesDeps = {},
): void {
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  // Omitted `staleWhileRevalidateMs` reuses a settled snapshot for the rest
  // of the local day (`rootsKey` invalidates at midnight and on trust changes);
  // explicit values keep the duration-after-TTL semantics.
  const staleTtlMs =
    ttlMs > 0
      ? deps.staleWhileRevalidateMs !== undefined
        ? Math.max(0, deps.staleWhileRevalidateMs)
        : null
      : 0;

  // Closure-scoped, range-independent source cache (one daemon per process).
  // Concurrent cold requests coalesce onto one in-flight load for the same
  // resolved ledger root set. Once a snapshot settles, requests within `ttlMs`
  // hit memory directly, and requests within `staleTtlMs` after `ttlMs` return
  // the last settled snapshot immediately while kicking off one background
  // refresh so opening the Usage tab never stalls behind a multi-second
  // transcript rescan. If `getLedgerRuntimeBaseDirs` changes (e.g. workspace
  // trust is revoked), the cached snapshot is treated as expired immediately.
  // Passing `?refresh=1` waits for a fresh load.
  interface SettledSources {
    sources: UsageDashboardSources;
    settledAt: number;
    rootsKey: string | null;
    dashboards: Map<string, UsageDashboard>;
    hourly: Map<string, Promise<UsageHourly>>;
  }
  interface InFlightRefresh {
    promise: Promise<SettledSources>;
    rootsKey: string | null;
    startedAt: number;
    progress: UsageDashboardProgress;
  }
  let settled: SettledSources | null = null;
  let settledSeq = 0;
  let nextLoadSeq = 0;
  let activeHourlyCount = 0;
  let activeHourlyStartedAt = 0;
  const inFlightByRootsKey = new Map<string | null, InFlightRefresh>();

  const currentRootsKey = () => {
    const roots = deps.getLedgerRuntimeBaseDirs?.();
    // The ledger window moves at local midnight, even while a load is in flight.
    const rootsKey = `${localDateKey(Date.now())}:${serializeRootsKey(roots)}`;
    return { roots, rootsKey };
  };

  const startRefresh = (
    background: boolean,
    roots: readonly string[] | undefined,
    rootsKey: string | null,
  ): Promise<SettledSources> => {
    const existing = inFlightByRootsKey.get(rootsKey);
    if (existing) return existing.promise;
    const seq = ++nextLoadSeq;
    const entryRef: InFlightRefresh = {
      promise: undefined as unknown as Promise<SettledSources>,
      rootsKey,
      startedAt: Date.now(),
      progress: { stage: 'history' },
    };
    const onProgress = (progress: UsageDashboardProgress) => {
      entryRef.progress = progress;
    };
    const loadPromise = deps.loadSources
      ? deps.loadSources(onProgress)
      : loadUsageDashboardSources(roots, {
          persistCacheInBackground: true,
          onProgress,
        });
    const pending = loadPromise.then((sources) => {
      const entry: SettledSources = {
        sources,
        settledAt: Date.now(),
        rootsKey,
        dashboards: new Map(),
        hourly: new Map(),
      };
      if (seq >= settledSeq) {
        settled = entry;
        settledSeq = seq;
      }
      return entry;
    });
    const tracked = pending.finally(() => {
      if (inFlightByRootsKey.get(rootsKey) === entryRef) {
        inFlightByRootsKey.delete(rootsKey);
      }
    });
    entryRef.promise = tracked;
    inFlightByRootsKey.set(rootsKey, entryRef);
    if (background) {
      void tracked.catch((err) => {
        writeStderrLine(
          `qwen serve: background /usage/dashboard refresh failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    return tracked;
  };

  const getSourcesEntry = (forceRefresh: boolean): Promise<SettledSources> => {
    const { roots, rootsKey } = currentRootsKey();
    if (forceRefresh) {
      return startRefresh(false, roots, rootsKey);
    }
    const inFlight = inFlightByRootsKey.get(rootsKey);
    if (inFlight && (settled === null || settled.rootsKey !== rootsKey)) {
      return inFlight.promise;
    }
    if (settled !== null && settled.rootsKey === rootsKey) {
      const age = Date.now() - settled.settledAt;
      if (age < ttlMs) {
        return Promise.resolve(settled);
      }
      if (staleTtlMs === null || (staleTtlMs > 0 && age < ttlMs + staleTtlMs)) {
        void startRefresh(true, roots, rootsKey);
        return Promise.resolve(settled);
      }
    }
    return startRefresh(false, roots, rootsKey);
  };

  app.get('/usage/dashboard/progress', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { rootsKey } = currentRootsKey();
    const inFlight = inFlightByRootsKey.get(rootsKey);
    if (inFlight) {
      res.status(200).json({
        active: true,
        progress: {
          ...inFlight.progress,
          elapsedMs: Math.max(0, Date.now() - inFlight.startedAt),
        },
      });
      return;
    }
    if (activeHourlyCount > 0) {
      res.status(200).json({
        active: true,
        progress: {
          stage: 'aggregating' as const,
          elapsedMs: Math.max(0, Date.now() - activeHourlyStartedAt),
        },
      });
      return;
    }
    res.status(200).json({ active: false });
  });

  app.get('/usage/dashboard', async (req, res) => {
    const rawRange = req.query['range'];
    const requested = req.query['date'];
    if (
      requested !== undefined &&
      ((rawRange !== undefined && rawRange !== 'today') ||
        (requested !== 'yesterday' && !isUsageDate(requested, Date.now())))
    ) {
      res.status(400).json({
        error:
          'Expected yesterday or a local YYYY-MM-DD in the last 366 days with range=today or no range',
        code: 'invalid_usage_date',
      });
      return;
    }
    const range = parseRange(rawRange);
    const heatmapDays = parseHeatmapDays(req.query['heatmapDays']);
    const forceRefresh = parseRefresh(req.query['refresh']);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const startedDay = localDateKey(Date.now());
        const entry = await getSourcesEntry(forceRefresh && attempt === 0);
        const now = new Date();
        if (startedDay !== localDateKey(now.getTime())) continue;
        if (
          requested &&
          requested !== 'yesterday' &&
          !isUsageDate(requested, now.getTime())
        ) {
          res.status(400).json({
            code: 'invalid_usage_date',
            error: 'Usage date expired during load',
          });
          return;
        }
        const yesterday = new Date(now);
        yesterday.setHours(12, 0, 0, 0);
        const date =
          requested === 'yesterday'
            ? localDateKey(yesterday.setDate(now.getDate() - 1))
            : requested;
        const today = localDateKey(now.getTime());
        const day = date ?? today;
        const snapshot =
          range === 'today' && day === today
            ? `${today}:${now.getHours()}`
            : today;
        const cacheKey = `${snapshot}\0${range}\0${date ?? ''}\0${heatmapDays}`;
        let dashboard = entry.dashboards.get(cacheKey);
        if (!dashboard) {
          dashboard = buildUsageDashboard(
            entry.sources.records,
            {
              range,
              heatmapDays,
              date,
              errorRecords: entry.sources.errorRecords,
              quotaWindows: entry.sources.quotaWindows,
            },
            entry.sources.ledgerDaily,
            entry.sources.runtimeScopes,
            now,
          );
          if (entry.dashboards.size >= MAX_CACHED_DASHBOARDS_PER_SNAPSHOT) {
            entry.dashboards.delete(entry.dashboards.keys().next().value!);
          }
          entry.dashboards.set(cacheKey, dashboard);
        }
        if (range === 'today') {
          const key = `${snapshot}:${day}`;
          let hourly = entry.hourly.get(key);
          if (!hourly) {
            if (activeHourlyCount === 0) activeHourlyStartedAt = Date.now();
            activeHourlyCount += 1;
            const loadHourlyFn = deps.loadHourly ?? loadUsageHourly;
            hourly = loadHourlyFn(entry.sources, dashboard).finally(() => {
              activeHourlyCount = Math.max(0, activeHourlyCount - 1);
            });
            if (entry.hourly.size >= MAX_CACHED_DASHBOARDS_PER_SNAPSHOT) {
              entry.hourly.delete(entry.hourly.keys().next().value!);
            }
            entry.hourly.set(key, hourly);
          }
          dashboard.hourly = await hourly;
          if (today !== localDateKey(Date.now())) continue;
        }
        let payload = dashboard;
        if (dashboard.quotaWindows) {
          const activeQuotaWindows = filterActiveQuotaWindows(
            dashboard.quotaWindows,
            Date.now(),
          );
          if (activeQuotaWindows.length !== dashboard.quotaWindows.length) {
            const { quotaWindows: _expired, ...rest } = dashboard;
            payload =
              activeQuotaWindows.length > 0
                ? { ...rest, quotaWindows: activeQuotaWindows }
                : rest;
          }
        }
        res.status(200).json({
          ...payload,
          dataAsOf: new Date(entry.settledAt).toISOString(),
          serverTime: new Date().toISOString(),
        });
        return;
      }
      throw new Error('Usage day changed repeatedly during load');
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /usage/dashboard failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load usage dashboard',
        code: 'usage_dashboard_failed',
      });
    }
  });
}
