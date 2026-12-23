/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MAX_DIAGNOSTIC_WATCHED_ENTRIES = 10_000;
export const MAX_DIAGNOSTIC_WATCHED_DIRS = 5_000;

export type WatchPathKind = 'unc' | 'windows_drive' | 'posix' | 'other';

/** Lexical path classification only: never emits raw user or workspace paths. */
export function watchPathKind(value: string): WatchPathKind {
  const normalized = value.replaceAll('\\', '/');
  if (/^\/\/[?.]\/UNC\//i.test(normalized)) return 'unc';
  if (/^\/\/[?.]\/[a-z]:\//i.test(normalized)) return 'windows_drive';
  if (/^\/\/[^/]+\/[^/]+/.test(normalized)) return 'unc';
  if (/^[a-z]:\//i.test(normalized)) return 'windows_drive';
  return normalized.startsWith('/') ? 'posix' : 'other';
}

export interface ChokidarPoolDiagnostics {
  readonly usePolling: boolean;
  readonly anchors: number;
  readonly uncAnchors: number;
  readonly watchedDirs: number;
  readonly watchedEntries: number;
  readonly uncWatchedDirs: number;
  readonly uncWatchedEntries: number;
  readonly watchedEntriesCapped: boolean;
}

export interface FileWatcherDiagnostics {
  readonly started: boolean;
  readonly registrations: number;
  readonly fallbackRegistrations: number;
  readonly uncFallbackRegistrations: number;
  readonly nativeAnchors: number;
  readonly uncNativeAnchors: number;
  readonly pollingAnchors: number;
  readonly uncPollingAnchors: number;
  readonly pollingWatchedDirs: number;
  readonly pollingWatchedEntries: number;
  readonly uncPollingWatchedDirs: number;
  readonly uncPollingWatchedEntries: number;
  readonly nonPollingAnchors: number;
  readonly nonPollingWatchedDirs: number;
  readonly nonPollingWatchedEntries: number;
  readonly uncNonPollingWatchedEntries: number;
  readonly watchedEntriesCapped: boolean;
}

export interface ResourceServiceDiagnostics {
  readonly cachedProjects: number;
  readonly idleCachedProjects: number;
  readonly privateProjects: number;
  readonly cacheUnavailable: boolean;
  readonly cacheWatcherRegistrations: number;
  readonly cacheWatcherUncFallbacks: number;
}

export interface ResourceWatchDiagnosticsSnapshot {
  readonly active_watchers: number;
  readonly registrations: number;
  readonly fallback_registrations: number;
  readonly unc_fallback_registrations: number;
  readonly polling_anchors: number;
  readonly unc_polling_anchors: number;
  readonly polling_watched_dirs: number;
  readonly polling_watched_entries: number;
  readonly unc_polling_watched_dirs: number;
  readonly unc_polling_watched_entries: number;
  readonly non_polling_anchors: number;
  readonly non_polling_watched_dirs: number;
  readonly non_polling_watched_entries: number;
  readonly unc_non_polling_watched_entries: number;
  readonly native_anchors: number;
  readonly unc_native_anchors: number;
  readonly watched_entries_capped: boolean;
  readonly active_services: number;
  readonly cached_projects: number;
  readonly idle_cached_projects: number;
  readonly private_projects: number;
  readonly cache_unavailable_services: number;
  readonly cache_watcher_registrations: number;
  readonly cache_watcher_unc_fallbacks: number;
}

interface DiagnosticWatcherSource {
  getDiagnostics(): FileWatcherDiagnostics;
}

interface DiagnosticResourceServiceSource {
  getDiagnostics(): ResourceServiceDiagnostics;
}

const activeWatchers = new Set<WeakRef<DiagnosticWatcherSource>>();
const activeResourceServices = new Set<
  WeakRef<DiagnosticResourceServiceSource>
>();

export function registerDiagnosticFileWatcher(
  source: DiagnosticWatcherSource,
): () => void {
  const ref = new WeakRef(source);
  activeWatchers.add(ref);
  return () => {
    activeWatchers.delete(ref);
  };
}

export function registerDiagnosticResourceService(
  source: DiagnosticResourceServiceSource,
): () => void {
  const ref = new WeakRef(source);
  activeResourceServices.add(ref);
  return () => {
    activeResourceServices.delete(ref);
  };
}

/** Test-only reset for process-global weak diagnostic registries. */
export function resetResourceWatchDiagnosticsForTesting(): void {
  activeWatchers.clear();
  activeResourceServices.clear();
}

/**
 * Pure in-memory summary of started FileSystemWatchers and active
 * ResourceServices. Performs zero filesystem I/O and bounds entry traversal.
 */
export function getResourceWatchDiagnosticsSnapshot(): ResourceWatchDiagnosticsSnapshot {
  let activeWatcherCount = 0;
  let registrations = 0;
  let fallbackRegistrations = 0;
  let uncFallbackRegistrations = 0;
  let pollingAnchors = 0;
  let uncPollingAnchors = 0;
  let pollingWatchedDirs = 0;
  let pollingWatchedEntries = 0;
  let uncPollingWatchedDirs = 0;
  let uncPollingWatchedEntries = 0;
  let nonPollingAnchors = 0;
  let nonPollingWatchedDirs = 0;
  let nonPollingWatchedEntries = 0;
  let uncNonPollingWatchedEntries = 0;
  let nativeAnchors = 0;
  let uncNativeAnchors = 0;
  let watchedEntriesCapped = false;

  for (const ref of activeWatchers) {
    const watcher = ref.deref();
    if (!watcher) {
      activeWatchers.delete(ref);
      continue;
    }
    const diag = watcher.getDiagnostics();
    if (!diag.started) continue;
    activeWatcherCount++;
    registrations += diag.registrations;
    fallbackRegistrations += diag.fallbackRegistrations;
    uncFallbackRegistrations += diag.uncFallbackRegistrations;
    nativeAnchors += diag.nativeAnchors;
    uncNativeAnchors += diag.uncNativeAnchors;
    pollingAnchors += diag.pollingAnchors;
    uncPollingAnchors += diag.uncPollingAnchors;
    pollingWatchedDirs += diag.pollingWatchedDirs;
    pollingWatchedEntries = Math.min(
      MAX_DIAGNOSTIC_WATCHED_ENTRIES,
      pollingWatchedEntries + diag.pollingWatchedEntries,
    );
    uncPollingWatchedDirs += diag.uncPollingWatchedDirs;
    uncPollingWatchedEntries = Math.min(
      MAX_DIAGNOSTIC_WATCHED_ENTRIES,
      uncPollingWatchedEntries + diag.uncPollingWatchedEntries,
    );
    nonPollingAnchors += diag.nonPollingAnchors;
    nonPollingWatchedDirs += diag.nonPollingWatchedDirs;
    nonPollingWatchedEntries = Math.min(
      MAX_DIAGNOSTIC_WATCHED_ENTRIES,
      nonPollingWatchedEntries + diag.nonPollingWatchedEntries,
    );
    uncNonPollingWatchedEntries = Math.min(
      MAX_DIAGNOSTIC_WATCHED_ENTRIES,
      uncNonPollingWatchedEntries + diag.uncNonPollingWatchedEntries,
    );
    if (
      diag.watchedEntriesCapped ||
      pollingWatchedEntries >= MAX_DIAGNOSTIC_WATCHED_ENTRIES ||
      nonPollingWatchedEntries >= MAX_DIAGNOSTIC_WATCHED_ENTRIES
    ) {
      watchedEntriesCapped = true;
    }
  }

  let activeServices = 0;
  let cachedProjects = 0;
  let idleCachedProjects = 0;
  let privateProjects = 0;
  let cacheUnavailableServices = 0;
  let cacheWatcherRegistrations = 0;
  let cacheWatcherUncFallbacks = 0;

  for (const ref of activeResourceServices) {
    const service = ref.deref();
    if (!service) {
      activeResourceServices.delete(ref);
      continue;
    }
    const diag = service.getDiagnostics();
    if (
      diag.cachedProjects === 0 &&
      diag.privateProjects === 0 &&
      diag.cacheWatcherRegistrations === 0 &&
      !diag.cacheUnavailable
    ) {
      continue;
    }
    activeServices++;
    cachedProjects += diag.cachedProjects;
    idleCachedProjects += diag.idleCachedProjects;
    privateProjects += diag.privateProjects;
    if (diag.cacheUnavailable) cacheUnavailableServices++;
    cacheWatcherRegistrations += diag.cacheWatcherRegistrations;
    cacheWatcherUncFallbacks += diag.cacheWatcherUncFallbacks;
  }

  return {
    active_watchers: activeWatcherCount,
    registrations,
    fallback_registrations: fallbackRegistrations,
    unc_fallback_registrations: uncFallbackRegistrations,
    polling_anchors: pollingAnchors,
    unc_polling_anchors: uncPollingAnchors,
    polling_watched_dirs: pollingWatchedDirs,
    polling_watched_entries: pollingWatchedEntries,
    unc_polling_watched_dirs: uncPollingWatchedDirs,
    unc_polling_watched_entries: uncPollingWatchedEntries,
    non_polling_anchors: nonPollingAnchors,
    non_polling_watched_dirs: nonPollingWatchedDirs,
    non_polling_watched_entries: nonPollingWatchedEntries,
    unc_non_polling_watched_entries: uncNonPollingWatchedEntries,
    native_anchors: nativeAnchors,
    unc_native_anchors: uncNativeAnchors,
    watched_entries_capped: watchedEntriesCapped,
    active_services: activeServices,
    cached_projects: cachedProjects,
    idle_cached_projects: idleCachedProjects,
    private_projects: privateProjects,
    cache_unavailable_services: cacheUnavailableServices,
    cache_watcher_registrations: cacheWatcherRegistrations,
    cache_watcher_unc_fallbacks: cacheWatcherUncFallbacks,
  };
}
