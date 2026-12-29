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
const PERSISTENT_SSE_PATH_RE =
  /^(?:\/workspaces\/[^/]+)?\/(?:session\/[^/]+\/events|agent\/session-events|acp|events\/multiplex)\/?$/;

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
  const out: string[] = [];
  let prevRaw: string | undefined;
  let pos = 0;
  const len = rawPath.length;
  while (pos < len && out.length < MAX_FALLBACK_SEGMENTS) {
    while (pos < len && rawPath.charCodeAt(pos) === 47) pos += 1;
    if (pos >= len) break;
    let end = rawPath.indexOf('/', pos);
    if (end === -1) end = len;
    const segLen = end - pos;
    const seg = segLen > 40 ? '' : rawPath.slice(pos, end);
    if (prevRaw === 'workspaces') {
      out.push(':workspace');
    } else if (
      prevRaw !== undefined &&
      DYNAMIC_COLLECTION_PARENTS.has(prevRaw)
    ) {
      out.push(':id');
    } else if (
      segLen > 40 ||
      !SAFE_STATIC_SEGMENT_RE.test(seg) ||
      UUID_OR_HEX_RE.test(seg) ||
      /^\d+$/.test(seg)
    ) {
      out.push(':id');
    } else {
      out.push(seg);
    }
    prevRaw = seg;
    pos = end + 1;
  }
  return out.length === 0 ? '/' : `/${out.join('/')}`;
}

export function normalizeInFlightRoute(
  req: Request,
  resolveKnownRoute?: (req: Request) => string | undefined,
): string | undefined {
  const method = (req.method || 'GET').toUpperCase();
  const rawPath = typeof req.path === 'string' && req.path ? req.path : '/';
  if (method === 'GET' && PERSISTENT_SSE_PATH_RE.test(rawPath)) {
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
    const cleanup = (): void => {
      res.off('finish', cleanup);
      res.off('close', cleanup);
      release();
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    try {
      next();
    } catch (err) {
      cleanup();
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
