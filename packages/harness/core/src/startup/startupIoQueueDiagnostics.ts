/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import {
  getResourceWatchDiagnosticsSnapshot,
  watchPathKind,
  type ResourceWatchDiagnosticsSnapshot,
  type WatchPathKind,
} from '@qwen-code/resource';

export const IO_QUEUE_SNAPSHOT_COOLDOWN_MS = 10_000;
const MAX_ACTIVE_RESOURCE_TYPES = 16;

export type PluginLoadDiagnosticStage =
  | 'init'
  | 'plugin_dirs'
  | 'additional'
  | 'installed'
  | 'local_marketplace';

export interface PluginLoadInFlightSummary {
  readonly stage: PluginLoadDiagnosticStage;
  readonly completed_plugins: number;
  readonly total_candidates: number;
  readonly current_path_kind?: WatchPathKind;
  readonly elapsed_ms: number;
}

export interface PluginLoadDiagnosticScope {
  update(state: {
    stage: PluginLoadDiagnosticStage;
    completedPlugins?: number;
    totalCandidates?: number;
    currentPath?: string;
  }): void;
  dispose(): void;
}

interface MutablePluginLoadState {
  stage: PluginLoadDiagnosticStage;
  completedPlugins: number;
  totalCandidates: number;
  currentPathKind?: WatchPathKind;
  readonly startedAt: number;
}

export interface StartupIoQueueSnapshot {
  readonly cached_age_ms: number;
  readonly active_resources_supported: boolean;
  readonly active_resources_total: number;
  readonly active_resources: Readonly<Record<string, number>>;
  readonly resource_watchers: ResourceWatchDiagnosticsSnapshot;
  readonly plugins_load_in_flight: readonly PluginLoadInFlightSummary[];
}

interface CachedCoreSnapshot {
  readonly capturedAt: number;
  readonly activeResourcesSupported: boolean;
  readonly activeResourcesTotal: number;
  readonly activeResources: Readonly<Record<string, number>>;
  readonly resourceWatchers: ResourceWatchDiagnosticsSnapshot;
}

const inFlightPluginLoads = new Set<MutablePluginLoadState>();
let cachedSnapshot: CachedCoreSnapshot | undefined;

/**
 * Lightweight scope tracking for in-flight plugin loads. Fast path only mutates
 * scalar fields in memory; path classification runs only if a path is supplied.
 */
export function beginPluginLoadDiagnosticScope(): PluginLoadDiagnosticScope {
  const record: MutablePluginLoadState = {
    stage: 'init',
    completedPlugins: 0,
    totalCandidates: 0,
    startedAt: performance.now(),
  };
  inFlightPluginLoads.add(record);
  return {
    update({ stage, completedPlugins, totalCandidates, currentPath }) {
      record.stage = stage;
      if (completedPlugins !== undefined) {
        record.completedPlugins = completedPlugins;
      }
      if (totalCandidates !== undefined) {
        record.totalCandidates = totalCandidates;
      }
      record.currentPathKind =
        currentPath !== undefined ? watchPathKind(currentPath) : undefined;
    },
    dispose() {
      inFlightPluginLoads.delete(record);
    },
  };
}

function collectActiveResources(): {
  supported: boolean;
  total: number;
  counts: Readonly<Record<string, number>>;
} {
  const getInfo = (
    process as NodeJS.Process & {
      getActiveResourcesInfo?: () => string[];
    }
  ).getActiveResourcesInfo;
  if (typeof getInfo !== 'function') {
    return { supported: false, total: 0, counts: {} };
  }
  const raw = getInfo.call(process);
  const frequency = new Map<string, number>();
  for (const name of raw) {
    frequency.set(name, (frequency.get(name) ?? 0) + 1);
  }
  const sorted = [...frequency.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_ACTIVE_RESOURCE_TYPES);
  const counts: Record<string, number> = {};
  for (const [name, count] of sorted) {
    counts[name] = count;
  }
  return {
    supported: true,
    total: raw.length,
    counts,
  };
}

function collectInFlightPluginLoads(now: number): PluginLoadInFlightSummary[] {
  const items: PluginLoadInFlightSummary[] = [];
  for (const item of inFlightPluginLoads) {
    items.push({
      stage: item.stage,
      completed_plugins: item.completedPlugins,
      total_candidates: item.totalCandidates,
      ...(item.currentPathKind
        ? { current_path_kind: item.currentPathKind }
        : {}),
      elapsed_ms: Math.max(0, Math.round(now - item.startedAt)),
    });
  }
  return items;
}

/**
 * Captures a pure in-memory snapshot of active Node/libuv resources, live file
 * watchers, and in-flight plugin loads. Cooldown-throttled so concurrent slow
 * phases do not repeatedly traverse handle lists. Never throws or touches disk.
 */
export function captureStartupIoQueueSnapshot():
  | StartupIoQueueSnapshot
  | undefined {
  try {
    const now = performance.now();
    if (
      !cachedSnapshot ||
      now < cachedSnapshot.capturedAt ||
      now - cachedSnapshot.capturedAt >= IO_QUEUE_SNAPSHOT_COOLDOWN_MS
    ) {
      const resources = collectActiveResources();
      const resourceWatchers = getResourceWatchDiagnosticsSnapshot();
      cachedSnapshot = {
        capturedAt: now,
        activeResourcesSupported: resources.supported,
        activeResourcesTotal: resources.total,
        activeResources: resources.counts,
        resourceWatchers,
      };
    }
    return {
      cached_age_ms: Math.max(0, Math.round(now - cachedSnapshot.capturedAt)),
      active_resources_supported: cachedSnapshot.activeResourcesSupported,
      active_resources_total: cachedSnapshot.activeResourcesTotal,
      active_resources: cachedSnapshot.activeResources,
      resource_watchers: cachedSnapshot.resourceWatchers,
      plugins_load_in_flight: collectInFlightPluginLoads(now),
    };
  } catch {
    return undefined;
  }
}

/** Test-only reset for cooldown cache and in-flight tracking. */
export function resetStartupIoQueueSnapshotForTesting(): void {
  cachedSnapshot = undefined;
  inFlightPluginLoads.clear();
}
