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
  localDateKey,
  type UsageDashboard,
  type UsageDashboardSources,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

const DEFAULT_HEATMAP_DAYS = 183;
const MIN_HEATMAP_DAYS = 1;
const MAX_HEATMAP_DAYS = 366;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_STALE_WHILE_REVALIDATE_MS = 10 * 60_000;
const MAX_CACHED_DASHBOARDS_PER_SNAPSHOT = 32;

// The summary window the UI toggle exposes (Today / 7D / 30D). A subset of
// core's `TimeRange`; core maps week→7 days and month→30 days.
const USAGE_RANGES = ['today', 'week', 'month'] as const;
type UsageRange = (typeof USAGE_RANGES)[number];

export interface RegisterUsageStatsRoutesDeps {
  /** Injectable for tests; defaults to core's disk-backed source loader. */
  loadSources?: () => Promise<UsageDashboardSources>;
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

export function registerUsageStatsRoutes(
  app: Application,
  deps: RegisterUsageStatsRoutesDeps = {},
): void {
  const loadSources =
    deps.loadSources ??
    (() =>
      loadUsageDashboardSources(deps.getLedgerRuntimeBaseDirs?.(), {
        persistCacheInBackground: true,
      }));
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const staleTtlMs =
    deps.staleWhileRevalidateMs ??
    (ttlMs > 0 ? Math.max(ttlMs * 10, DEFAULT_STALE_WHILE_REVALIDATE_MS) : 0);

  // Closure-scoped, range-independent source cache (one daemon per process).
  // Concurrent cold requests coalesce onto one in-flight load. Once a snapshot
  // settles, requests within `ttlMs` hit memory directly, and requests between
  // `ttlMs` and `staleTtlMs` return the last settled snapshot immediately while
  // kicking off one background refresh so opening the Usage tab never stalls
  // behind a multi-second transcript rescan. Passing `?refresh=1` waits for a
  // fresh load.
  interface SettledSources {
    sources: UsageDashboardSources;
    settledAt: number;
    dashboards: Map<string, UsageDashboard>;
  }
  let settled: SettledSources | null = null;
  let inFlight: Promise<SettledSources> | null = null;

  const startRefresh = (background: boolean): Promise<SettledSources> => {
    if (inFlight) return inFlight;
    const pending = loadSources().then((sources) => {
      const entry: SettledSources = {
        sources,
        settledAt: Date.now(),
        dashboards: new Map(),
      };
      settled = entry;
      return entry;
    });
    const tracked = pending.finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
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
    if (forceRefresh) {
      return startRefresh(false);
    }
    if (inFlight && settled === null) {
      return inFlight;
    }
    if (settled !== null) {
      const age = Date.now() - settled.settledAt;
      if (age < ttlMs) {
        return Promise.resolve(settled);
      }
      if (staleTtlMs > 0 && age < staleTtlMs) {
        void startRefresh(true);
        return Promise.resolve(settled);
      }
    }
    return startRefresh(false);
  };

  app.get('/usage/dashboard', async (req, res) => {
    const range = parseRange(req.query['range']);
    const heatmapDays = parseHeatmapDays(req.query['heatmapDays']);
    const forceRefresh = parseRefresh(req.query['refresh']);
    try {
      const entry = await getSourcesEntry(forceRefresh);
      const cacheKey = `${localDateKey(Date.now())}\0${range}\0${heatmapDays}`;
      let dashboard = entry.dashboards.get(cacheKey);
      if (!dashboard) {
        dashboard = buildUsageDashboard(
          entry.sources.records,
          { range, heatmapDays },
          entry.sources.ledgerDaily,
          entry.sources.runtimeScopes,
        );
        if (entry.dashboards.size >= MAX_CACHED_DASHBOARDS_PER_SNAPSHOT) {
          entry.dashboards.clear();
        }
        entry.dashboards.set(cacheKey, dashboard);
      }
      res.status(200).json(dashboard);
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
