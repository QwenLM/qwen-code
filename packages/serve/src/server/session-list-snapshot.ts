/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { addDaemonRequestAttribute } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { runWithConcurrency } from '../concurrency.js';
import type {
  PersistedSessionListCache,
  PersistedSessionListLookup,
  PersistedSessionListScope,
  PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';
import type { ListWorkspaceSessionsReadOptions } from './session-list.js';

const HISTORY_CHECK_CONCURRENCY = 8;

export interface CachedCatalogSnapshot extends PersistedSessionListSnapshot {
  snapshotRef: PersistedSessionListSnapshot;
  cacheScope: PersistedSessionListScope;
  persistedVersions?: { contentVersion: number; sidecarVersion: number };
  revalidateWorktree: boolean;
  isWatcherHealthy: () => boolean;
}

export async function readCatalogSnapshot(
  cache: PersistedSessionListCache,
  scope: PersistedSessionListScope,
  lookup: PersistedSessionListLookup,
  queryKind: 'organized' | 'metadata' | 'default',
  {
    signal,
    includeSession,
    onCatalogVersionsObserved,
  }: ListWorkspaceSessionsReadOptions,
  options?: {
    hasHarnessSessions?: boolean;
  },
): Promise<CachedCatalogSnapshot> {
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.cache_status',
    lookup.status,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.archive_state',
    scope.archiveState,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.query_kind',
    queryKind,
  );
  if (lookup.cacheAgeMs !== undefined) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.cache_age_ms',
      lookup.cacheAgeMs,
    );
  }

  const snapshot = await lookup.promise;
  signal?.throwIfAborted();
  if (includeSession) {
    // Active and archive caches invalidate separately. Check both copies for
    // this request without publishing a filtered page into the shared cache.
    const visible = new Set<string>();
    await runWithConcurrency(
      snapshot.sessions,
      HISTORY_CHECK_CONCURRENCY,
      async ({ sessionId }) => {
        if (
          snapshot.storageMetaById?.get(sessionId)?.fileName ===
            sessionId + '.jsonl' &&
          (await includeSession(sessionId))
        ) {
          visible.add(sessionId);
        }
      },
      { signal },
    );
    const sessions = snapshot.sessions.filter((session) =>
      visible.has(session.sessionId),
    );
    return {
      ...snapshot,
      snapshotRef: snapshot,
      cacheScope: scope,
      sessions,
      summaryById: new Map(sessions.map((row) => [row.sessionId, row])),
      revalidateWorktree: false,
      isWatcherHealthy: () => false,
    };
  }
  const snapshotContentVersion = snapshot.truncated
    ? undefined
    : cache.getSnapshotContentVersion(snapshot);
  const currentVersions =
    snapshotContentVersion !== undefined
      ? cache.getCurrentVersions(scope)
      : undefined;
  const matchedVersions =
    snapshotContentVersion !== undefined &&
    currentVersions !== undefined &&
    currentVersions.contentVersion === snapshotContentVersion
      ? currentVersions
      : undefined;
  if (onCatalogVersionsObserved !== undefined) {
    onCatalogVersionsObserved(
      matchedVersions !== undefined
        ? {
            contentVersion: snapshotContentVersion!,
            sidecarVersion: matchedVersions.sidecarVersion,
          }
        : undefined,
    );
  }
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.persisted_sessions',
    snapshot.sessions.length,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.scan_pages',
    snapshot.scanPages,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.truncated',
    snapshot.truncated,
  );
  if (lookup.status !== 'cache_hit') {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.scan_duration_ms',
      snapshot.scanDurationMs,
    );
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.catalog_read_fallbacks',
      snapshot.catalogReadFallbacks ?? 0,
    );
  }
  const isWatcherHealthy = (): boolean => {
    if (options?.hasHarnessSessions) return false;
    if (snapshotContentVersion === undefined) return false;
    const liveVersions = cache.getCurrentVersions(scope);
    return (
      liveVersions !== undefined &&
      liveVersions.contentVersion === snapshotContentVersion &&
      liveVersions.hasHealthyWatcher
    );
  };
  return {
    ...snapshot,
    snapshotRef: snapshot,
    cacheScope: scope,
    ...(matchedVersions !== undefined
      ? {
          persistedVersions: {
            contentVersion: snapshotContentVersion!,
            sidecarVersion: matchedVersions.sidecarVersion,
          },
        }
      : {}),
    revalidateWorktree: lookup.status === 'cache_hit',
    isWatcherHealthy,
  };
}
