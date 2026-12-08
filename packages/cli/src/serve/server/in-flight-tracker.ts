/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';

const MAX_STALL_SUMMARY_ENTRIES = 5;
const MAX_FALLBACK_SEGMENTS = 5;
const SAFE_STATIC_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const DYNAMIC_COLLECTION_PARENTS = new Set([
  'workspace',
  'session',
  'session-groups',
  'channels',
  'extensions',
  'workflows',
  'schedules',
  'goals',
  'artifacts',
  'subagents',
  'mcp',
]);
const UUID_OR_HEX_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;
const SSE_EVENTS_PATH_RE =
  /^(?:\/workspaces\/[^/]+)?\/session\/[^/]+\/events\/?$/;

export interface DaemonInFlightSnapshot {
  inFlightRequests: number;
  inFlightRoutes?: string;
  activeTasks?: string;
}

function incrementMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrementMap(map: Map<string, number>, key: string): void {
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) {
    map.delete(key);
  } else {
    map.set(key, next);
  }
}

function formatTopEntries(
  map: ReadonlyMap<string, number>,
  maxEntries: number,
): string | undefined {
  if (map.size === 0) return undefined;
  const sorted = [...map.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const shown = sorted
    .slice(0, maxEntries)
    .map(([label, count]) => (count > 1 ? `${label} (${count})` : label));
  const hidden = sorted.length - shown.length;
  if (hidden > 0) {
    shown.push(`+${hidden} more`);
  }
  return shown.join(', ');
}

function normalizeFallbackPath(rawPath: string): string {
  const rawSegments = rawPath.split('/').filter(Boolean);
  if (rawSegments.length === 0) return '/';
  const out: string[] = [];
  for (let i = 0; i < rawSegments.length && i < MAX_FALLBACK_SEGMENTS; i += 1) {
    const seg = rawSegments[i]!;
    const prev = i > 0 ? rawSegments[i - 1] : undefined;
    if (prev === 'workspaces') {
      out.push(':workspace');
    } else if (prev !== undefined && DYNAMIC_COLLECTION_PARENTS.has(prev)) {
      out.push(':id');
    } else if (
      !SAFE_STATIC_SEGMENT_RE.test(seg) ||
      UUID_OR_HEX_RE.test(seg) ||
      /^\d+$/.test(seg) ||
      seg.length > 40
    ) {
      out.push(':id');
    } else {
      out.push(seg);
    }
  }
  return `/${out.join('/')}`;
}

export function normalizeInFlightRoute(
  req: Request,
  resolveKnownRoute?: (req: Request) => string | undefined,
): string | undefined {
  const method = req.method.toUpperCase();
  const rawPath = req.path || '/';
  if (method === 'GET' && SSE_EVENTS_PATH_RE.test(rawPath)) {
    return undefined;
  }
  const matched = resolveKnownRoute?.(req);
  if (matched) {
    if (matched === 'GET /session/:id/events') return undefined;
    return matched;
  }
  return `${method} ${normalizeFallbackPath(rawPath)}`;
}

/**
 * Lightweight O(1) tracker for in-flight HTTP routes and active background
 * tasks, sampled only when `daemon event loop stall detected` fires so hot
 * request paths pay no sorting or formatting cost.
 */
export class DaemonInFlightTracker {
  private totalRequests = 0;
  private readonly routes = new Map<string, number>();
  private readonly tasks = new Map<string, number>();

  trackRequest(route: string): () => void {
    this.totalRequests += 1;
    incrementMap(this.routes, route);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.totalRequests = Math.max(0, this.totalRequests - 1);
      decrementMap(this.routes, route);
    };
  }

  trackTask(name: string): () => void {
    incrementMap(this.tasks, name);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      decrementMap(this.tasks, name);
    };
  }

  snapshot(maxRoutes = MAX_STALL_SUMMARY_ENTRIES): DaemonInFlightSnapshot {
    const inFlightRoutes = formatTopEntries(this.routes, maxRoutes);
    const activeTasks = formatTopEntries(this.tasks, maxRoutes);
    return {
      inFlightRequests: this.totalRequests,
      ...(inFlightRoutes !== undefined ? { inFlightRoutes } : {}),
      ...(activeTasks !== undefined ? { activeTasks } : {}),
    };
  }

  stallLogContext(maxMs: number): Record<string, string | number> {
    const active = this.snapshot();
    return {
      maxMs,
      inFlightRequests: active.inFlightRequests,
      ...(active.inFlightRoutes !== undefined
        ? { inFlightRoutes: active.inFlightRoutes }
        : {}),
      ...(active.activeTasks !== undefined
        ? { activeTasks: active.activeTasks }
        : {}),
    };
  }
}

export interface DaemonPipeDirectionStats {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

export interface DaemonPromptQueueWaitStats {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number | null;
}

export function createDaemonPerfCounters(): {
  pipeStats: {
    inbound: DaemonPipeDirectionStats;
    outbound: DaemonPipeDirectionStats;
  };
  promptQueueWaitStats: DaemonPromptQueueWaitStats;
} {
  return {
    pipeStats: {
      inbound: { count: 0, totalBytes: 0, maxBytes: 0 },
      outbound: { count: 0, totalBytes: 0, maxBytes: 0 },
    },
    promptQueueWaitStats: { count: 0, totalMs: 0, maxMs: 0, lastMs: null },
  };
}

export function buildDaemonPerfSnapshot<TEventLoop, TPipe>(
  eventLoop: TEventLoop,
  promptQueueWait: DaemonPromptQueueWaitStats,
  pipe: { inbound: TPipe; outbound: TPipe },
): {
  eventLoop: TEventLoop;
  promptQueueWait: {
    count: number;
    meanMs: number;
    maxMs: number;
    lastMs: number | null;
  };
  pipe: { inbound: TPipe; outbound: TPipe };
} {
  return {
    eventLoop,
    promptQueueWait: {
      count: promptQueueWait.count,
      meanMs:
        promptQueueWait.count === 0
          ? 0
          : promptQueueWait.totalMs / promptQueueWait.count,
      maxMs: promptQueueWait.maxMs,
      lastMs: promptQueueWait.lastMs,
    },
    pipe: {
      inbound: { ...pipe.inbound },
      outbound: { ...pipe.outbound },
    },
  };
}

export function createInFlightTrackingMiddleware(
  tracker: DaemonInFlightTracker,
  resolveKnownRoute?: (req: Request) => string | undefined,
): RequestHandler {
  return (req, res, next) => {
    const route = normalizeInFlightRoute(req, resolveKnownRoute);
    if (!route) {
      next();
      return;
    }
    const release = tracker.trackRequest(route);
    res.once('finish', release);
    res.once('close', release);
    try {
      next();
    } catch (err) {
      release();
      throw err;
    }
  };
}

export function installInFlightTrackingMiddleware(
  app: Application,
  tracker: DaemonInFlightTracker | undefined,
  resolveKnownRoute?: (req: Request) => string | undefined,
): void {
  if (tracker) {
    app.use(createInFlightTrackingMiddleware(tracker, resolveKnownRoute));
  }
}
