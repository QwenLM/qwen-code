/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type { SessionOrganizationSnapshot } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import type {
  PersistedSessionListSnapshot,
  PersistedSessionPromptTimeEntry,
  PersistedSessionRecencyEntry,
} from './persisted-session-list-cache.js';
import { getPendingWorktreeMarkerPath } from './session-list-sidecars.js';

export interface PersistedRowSidecarSnapshot {
  readonly worktree?: BridgeSessionSummary['worktree'];
  readonly dependsOnSessionIds?: BridgeSessionSummary['dependsOnSessionIds'];
  readonly prs?: BridgeSessionSummary['prs'];
  readonly artifactCount?: BridgeSessionSummary['artifactCount'];
  readonly goal?: BridgeSessionSummary['goal'];
  readonly needsContinuation?: BridgeSessionSummary['needsContinuation'];
  readonly worktreeRestoreFenced?: boolean;
  /** Checkout path whose `.qwen-session` marker is missing for this row. */
  readonly pendingWorktreeMarkerPath?: string;
}

export interface VerifiedPendingTaskState {
  readonly verifiedSessionIds: ReadonlySet<string>;
  readonly pendingSessionIds: ReadonlySet<string>;
}

export interface VerifiedPersistedSidecarsCandidate {
  readonly expectedVersions: {
    readonly contentVersion: number;
    readonly sidecarVersion: number;
  };
  readonly sidecars: ReadonlyMap<string, PersistedRowSidecarSnapshot>;
  readonly allowWhenUnwatched: boolean;
}

const MAX_ORG_SNAPSHOT_CACHE_ENTRIES = 64;
const ORG_STAMP_SETTLE_MS = 50;
const MAX_BASELINES_PER_SNAPSHOT = 8;

interface CachedOrgSnapshotEntry {
  stamp: string;
  snapshot: Readonly<SessionOrganizationSnapshot>;
}

const organizationSnapshotCache = new Map<string, CachedOrgSnapshotEntry>();

export function clearOrganizationSnapshotCache(): void {
  organizationSnapshotCache.clear();
}

export function cloneSidecarSnapshot(
  snap: PersistedRowSidecarSnapshot,
): PersistedRowSidecarSnapshot {
  return {
    ...(snap.worktree !== undefined ? { worktree: { ...snap.worktree } } : {}),
    ...(snap.dependsOnSessionIds !== undefined
      ? { dependsOnSessionIds: [...snap.dependsOnSessionIds] }
      : {}),
    ...(snap.prs !== undefined
      ? { prs: snap.prs.map((pr) => ({ ...pr })) }
      : {}),
    ...(snap.artifactCount !== undefined
      ? { artifactCount: snap.artifactCount }
      : {}),
    ...(snap.goal !== undefined ? { goal: { ...snap.goal } } : {}),
    ...(snap.needsContinuation !== undefined
      ? { needsContinuation: snap.needsContinuation }
      : {}),
    ...(snap.worktreeRestoreFenced ? { worktreeRestoreFenced: true } : {}),
    ...(snap.pendingWorktreeMarkerPath !== undefined
      ? { pendingWorktreeMarkerPath: snap.pendingWorktreeMarkerPath }
      : {}),
  };
}

export function extractPersistedSidecarSnapshot(
  enriched: Readonly<BridgeSessionSummary>,
  fenced: boolean,
): PersistedRowSidecarSnapshot {
  const pendingWorktreeMarkerPath = getPendingWorktreeMarkerPath(enriched);
  return cloneSidecarSnapshot({
    ...(enriched.worktree !== undefined ? { worktree: enriched.worktree } : {}),
    ...(enriched.dependsOnSessionIds !== undefined
      ? { dependsOnSessionIds: enriched.dependsOnSessionIds }
      : {}),
    ...(enriched.prs !== undefined ? { prs: enriched.prs } : {}),
    ...(enriched.artifactCount !== undefined
      ? { artifactCount: enriched.artifactCount }
      : {}),
    ...(enriched.goal !== undefined ? { goal: enriched.goal } : {}),
    ...(enriched.needsContinuation !== undefined
      ? { needsContinuation: enriched.needsContinuation }
      : {}),
    ...(fenced ? { worktreeRestoreFenced: true } : {}),
    ...(pendingWorktreeMarkerPath !== undefined
      ? { pendingWorktreeMarkerPath }
      : {}),
  });
}

export function applyVerifiedSidecarSnapshot(
  reused: BridgeSessionSummary,
  verified: PersistedRowSidecarSnapshot,
): BridgeSessionSummary {
  const snap = cloneSidecarSnapshot(verified);
  if (snap.worktree !== undefined) reused.worktree = snap.worktree;
  else delete reused.worktree;
  if (snap.dependsOnSessionIds !== undefined) {
    reused.dependsOnSessionIds = snap.dependsOnSessionIds;
  } else {
    delete reused.dependsOnSessionIds;
  }
  if (snap.prs !== undefined) reused.prs = snap.prs;
  else delete reused.prs;
  if (snap.artifactCount !== undefined) {
    reused.artifactCount = snap.artifactCount;
  } else {
    delete reused.artifactCount;
  }
  if (snap.goal !== undefined) reused.goal = snap.goal;
  else delete reused.goal;
  if (snap.needsContinuation !== undefined) {
    reused.needsContinuation = snap.needsContinuation;
  } else {
    delete reused.needsContinuation;
  }
  return reused;
}

export function resolveVerifiedSidecarsForCatalog(
  persisted: {
    persistedVersions?: { contentVersion: number; sidecarVersion: number };
    isWatcherHealthy: () => boolean;
  },
  candidate: VerifiedPersistedSidecarsCandidate | undefined,
): ReadonlyMap<string, PersistedRowSidecarSnapshot> | undefined {
  if (candidate === undefined || persisted.persistedVersions === undefined) {
    return undefined;
  }
  if (
    persisted.persistedVersions.contentVersion !==
      candidate.expectedVersions.contentVersion ||
    persisted.persistedVersions.sidecarVersion !==
      candidate.expectedVersions.sidecarVersion
  ) {
    return undefined;
  }
  if (!persisted.isWatcherHealthy() && !candidate.allowWhenUnwatched) {
    return undefined;
  }
  return candidate.sidecars;
}

function isSettledOrgStamp(stamp: string): boolean {
  if (stamp === 'enoent') return true;
  if (stamp === 'none' || stamp.startsWith('err:')) return false;
  const parts = stamp.split(':');
  if (parts.length !== 5) return false;
  const mtimeMs = Number(parts[3]);
  const ctimeMs = Number(parts[4]);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(ctimeMs)) return false;
  const nowMs = Date.now();
  return (
    nowMs - mtimeMs >= ORG_STAMP_SETTLE_MS &&
    nowMs - ctimeMs >= ORG_STAMP_SETTLE_MS
  );
}

export async function readOrganizationSnapshotWithStamp(
  workspaceCwd: string,
  signal?: AbortSignal,
  prefetchedOrgStamp?: string,
): Promise<{
  snapshot: Readonly<SessionOrganizationSnapshot>;
  settledStamp: string | undefined;
  readFailed: boolean;
}> {
  signal?.throwIfAborted();
  const organizationService = createSessionOrganizationService(workspaceCwd);
  const storePath = organizationService.getStorePath();
  let stamp: string | undefined;
  let settled = false;
  if (
    prefetchedOrgStamp !== undefined &&
    prefetchedOrgStamp !== 'none' &&
    !prefetchedOrgStamp.startsWith('err:')
  ) {
    stamp = prefetchedOrgStamp;
    settled = isSettledOrgStamp(stamp);
    if (settled) {
      const cached = organizationSnapshotCache.get(storePath);
      if (cached !== undefined && cached.stamp === stamp) {
        organizationSnapshotCache.delete(storePath);
        organizationSnapshotCache.set(storePath, cached);
        return {
          snapshot: cached.snapshot,
          settledStamp: stamp,
          readFailed: false,
        };
      }
    }
  } else {
    try {
      const st = await fs.stat(storePath);
      signal?.throwIfAborted();
      stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      const nowMs = Date.now();
      // Skip caching within the coarse filesystem mtime window so same-tick
      // rewrites are never served from a stale entry.
      settled =
        nowMs - st.mtimeMs >= ORG_STAMP_SETTLE_MS &&
        nowMs - st.ctimeMs >= ORG_STAMP_SETTLE_MS;
      if (settled) {
        const cached = organizationSnapshotCache.get(storePath);
        if (cached !== undefined && cached.stamp === stamp) {
          organizationSnapshotCache.delete(storePath);
          organizationSnapshotCache.set(storePath, cached);
          return {
            snapshot: cached.snapshot,
            settledStamp: stamp,
            readFailed: false,
          };
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        stamp = 'enoent';
        settled = true;
        const cached = organizationSnapshotCache.get(storePath);
        if (cached !== undefined && cached.stamp === 'enoent') {
          organizationSnapshotCache.delete(storePath);
          organizationSnapshotCache.set(storePath, cached);
          return {
            snapshot: cached.snapshot,
            settledStamp: 'enoent',
            readFailed: false,
          };
        }
      } else {
        organizationSnapshotCache.delete(storePath);
      }
    }
  }
  const snapshot = await organizationService.readSnapshot();
  signal?.throwIfAborted();
  if (organizationService.storeReadFailed) {
    // A transient read failure produces an empty snapshot at the same stat
    // stamp; never cache it (or let it key a baseline / ETag) so the next
    // request re-reads and recovers.
    organizationSnapshotCache.delete(storePath);
    return { snapshot, settledStamp: undefined, readFailed: true };
  }
  const canCacheEnoent =
    stamp !== 'enoent' ||
    (snapshot.groups.length === 0 && snapshot.sessions.size === 0);
  if (settled && stamp !== undefined && canCacheEnoent) {
    if (
      organizationSnapshotCache.size >= MAX_ORG_SNAPSHOT_CACHE_ENTRIES &&
      !organizationSnapshotCache.has(storePath)
    ) {
      const oldest = organizationSnapshotCache.keys().next().value;
      if (oldest !== undefined) organizationSnapshotCache.delete(oldest);
    }
    organizationSnapshotCache.set(storePath, { stamp, snapshot });
    return { snapshot, settledStamp: stamp, readFailed: false };
  }
  organizationSnapshotCache.delete(storePath);
  return { snapshot, settledStamp: undefined, readFailed: false };
}

export function hasActiveSessionWork(session: BridgeSessionSummary): boolean {
  return (
    session.hasActivePrompt ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true ||
    Boolean(session.backgroundTurn)
  );
}

export async function markPendingTaskSessions(
  sessions: BridgeSessionSummary[],
  workspaceCwd: string,
  runtimeBaseDir: string,
  onReadFailed?: () => void,
  verifiedPendingTaskState?: VerifiedPendingTaskState,
  onPendingTaskSessionsObserved?: (state: VerifiedPendingTaskState) => void,
): Promise<void> {
  const controllers = sessions.filter(
    (session) =>
      session.sourceType === 'scheduled_task' &&
      session.sourceId &&
      !session.lastUserPromptAt &&
      !hasActiveSessionWork(session) &&
      !session.pendingPromptCount &&
      !session.hasTurnError,
  );
  if (!controllers.length) {
    if (onPendingTaskSessionsObserved !== undefined) {
      onPendingTaskSessionsObserved(
        verifiedPendingTaskState ?? {
          verifiedSessionIds: new Set(),
          pendingSessionIds: new Set(),
        },
      );
    }
    return;
  }
  if (
    verifiedPendingTaskState !== undefined &&
    controllers.every((session) =>
      verifiedPendingTaskState.verifiedSessionIds.has(session.sessionId),
    )
  ) {
    for (const session of controllers) {
      if (verifiedPendingTaskState.pendingSessionIds.has(session.sessionId)) {
        session.scheduledTaskPending = true;
      }
    }
    onPendingTaskSessionsObserved?.(verifiedPendingTaskState);
    return;
  }
  // Creation and resume both seed lastFiredAt. Only run history proves a fire.
  let readFailed = false;
  const tasks = await Storage.runWithResolvedRuntimeBaseDir(
    runtimeBaseDir,
    () =>
      readCronTasks(workspaceCwd).catch(() => {
        readFailed = true;
        onReadFailed?.();
        return [];
      }),
  );
  const verifiedSessionIds = new Set<string>(
    verifiedPendingTaskState?.verifiedSessionIds,
  );
  const pendingSessionIds = new Set<string>(
    verifiedPendingTaskState?.pendingSessionIds,
  );
  for (const session of controllers) {
    verifiedSessionIds.add(session.sessionId);
    const task = tasks.find(
      (candidate) =>
        candidate.id === session.sourceId &&
        candidate.sessionId === session.sessionId,
    );
    if (task && !task.runs?.length) {
      session.scheduledTaskPending = true;
      pendingSessionIds.add(session.sessionId);
    } else {
      pendingSessionIds.delete(session.sessionId);
    }
  }
  if (!readFailed && onPendingTaskSessionsObserved !== undefined) {
    onPendingTaskSessionsObserved({ verifiedSessionIds, pendingSessionIds });
  }
}

export interface BaselineEntry<TKey> {
  readonly summary: Readonly<BridgeSessionSummary>;
  readonly key: TKey;
  readonly persistedTime: number | undefined;
}

export interface PersistedQueryBaseline<TKey> {
  readonly sorted: ReadonlyArray<BaselineEntry<TKey>>;
  readonly entryById: ReadonlyMap<string, BaselineEntry<TKey>>;
  readonly unresolvedPersistedIds: ReadonlySet<string>;
}

export type PersistedBaselineStore<TKey> = WeakMap<
  PersistedSessionListSnapshot,
  Map<string, PersistedQueryBaseline<TKey>>
>;

function getBaselineFromSnapshot<TKey>(
  store: PersistedBaselineStore<TKey>,
  snapshot: PersistedSessionListSnapshot,
  key: string,
): PersistedQueryBaseline<TKey> | undefined {
  const byQuery = store.get(snapshot);
  const existing = byQuery?.get(key);
  if (existing !== undefined && byQuery !== undefined) {
    byQuery.delete(key);
    byQuery.set(key, existing);
  }
  return existing;
}

function setBaselineOnSnapshot<TKey>(
  store: PersistedBaselineStore<TKey>,
  snapshot: PersistedSessionListSnapshot,
  key: string,
  baseline: PersistedQueryBaseline<TKey>,
): void {
  let byQuery = store.get(snapshot);
  if (byQuery === undefined) {
    byQuery = new Map();
    store.set(snapshot, byQuery);
  } else if (byQuery.size >= MAX_BASELINES_PER_SNAPSHOT && !byQuery.has(key)) {
    const oldest = byQuery.keys().next().value;
    if (oldest !== undefined) byQuery.delete(oldest);
  }
  byQuery.set(key, baseline);
}

function mergeBaselineWithDynamic<TKey>(params: {
  baseline: ReadonlyArray<BaselineEntry<TKey>>;
  dynamic: ReadonlyArray<BaselineEntry<TKey>>;
  overriddenIds: ReadonlySet<string>;
  cursorKey: TKey | undefined;
  emittedBeforePage: ReadonlySet<string>;
  pageSize: number;
  compare: (a: TKey, b: TKey) => number;
}): {
  selected: Array<{ entry: BaselineEntry<TKey>; fromBaseline: boolean }>;
  hasMore: boolean;
} {
  const {
    baseline,
    dynamic,
    overriddenIds,
    cursorKey,
    emittedBeforePage,
    pageSize,
    compare,
  } = params;
  let bi = 0;
  if (cursorKey !== undefined) {
    let lo = 0;
    let hi = baseline.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(cursorKey, baseline[mid]!.key) < 0) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    bi = lo;
  }

  const eligibleDynamic: Array<BaselineEntry<TKey>> = [];
  for (const entry of dynamic) {
    if (emittedBeforePage.has(entry.summary.sessionId)) continue;
    if (cursorKey !== undefined && compare(cursorKey, entry.key) >= 0) continue;
    eligibleDynamic.push(entry);
  }
  eligibleDynamic.sort((a, b) => compare(a.key, b.key));

  const targetCount = pageSize + 1;
  const selected: Array<{
    entry: BaselineEntry<TKey>;
    fromBaseline: boolean;
  }> = [];
  let di = 0;

  while (selected.length < targetCount) {
    while (bi < baseline.length) {
      const id = baseline[bi]!.summary.sessionId;
      if (overriddenIds.has(id) || emittedBeforePage.has(id)) {
        bi += 1;
        continue;
      }
      break;
    }
    const hasB = bi < baseline.length;
    const hasD = di < eligibleDynamic.length;
    if (!hasB && !hasD) break;
    if (
      hasB &&
      (!hasD || compare(baseline[bi]!.key, eligibleDynamic[di]!.key) <= 0)
    ) {
      selected.push({ entry: baseline[bi]!, fromBaseline: true });
      bi += 1;
    } else {
      selected.push({ entry: eligibleDynamic[di]!, fromBaseline: false });
      di += 1;
    }
  }

  if (selected.length > pageSize) {
    selected.length = pageSize;
    return { selected, hasMore: true };
  }
  return { selected, hasMore: false };
}

export async function selectPageWithPersistedBaseline<TKey>(params: {
  store: PersistedBaselineStore<TKey>;
  snapshotRef: PersistedSessionListSnapshot;
  baselineKey: string;
  versions: {
    readonly contentVersion: number;
    readonly sidecarVersion: number;
  };
  getCurrentVersions: () =>
    | { readonly contentVersion: number; readonly sidecarVersion: number }
    | undefined;
  persistedSessions: ReadonlyArray<Readonly<BridgeSessionSummary>>;
  persistedById: ReadonlyMap<string, Readonly<BridgeSessionSummary>>;
  promptTimesBySessionId?: Map<string, PersistedSessionPromptTimeEntry>;
  recencyBySessionId?: Map<string, PersistedSessionRecencyEntry>;
  liveSessionIds: ReadonlySet<string>;
  liveOverrides: ReadonlyMap<string, BridgeSessionSummary>;
  timelineSort: 'lastUserPromptAt' | 'recencyAt' | undefined;
  allowSidecarWrite: boolean;
  cursorKey: TKey | undefined;
  emittedBeforePage: ReadonlySet<string>;
  pageSize: number;
  signal?: AbortSignal;
  cloneRow: (row: Readonly<BridgeSessionSummary>) => BridgeSessionSummary;
  preparePersistedRow: (
    session: Readonly<BridgeSessionSummary>,
  ) => BridgeSessionSummary | undefined;
  matchesLiveOverride: (row: BridgeSessionSummary) => boolean;
  enrichPromptRows: (
    rows: BridgeSessionSummary[],
    useLiveAuthoritative: boolean,
  ) => Promise<void>;
  enrichRecencyRows: (
    rows: BridgeSessionSummary[],
    useLiveAuthoritative: boolean,
  ) => Promise<Map<string, number>>;
  getActivityTime: (row: BridgeSessionSummary) => number;
  getCachedActivityTime: (row: BridgeSessionSummary) => number;
  keyForRow: (row: BridgeSessionSummary) => TKey;
  compare: (a: TKey, b: TKey) => number;
}): Promise<{
  page: BridgeSessionSummary[];
  boundary: TKey | undefined;
  hasMore: boolean;
  listedById: Map<string, BridgeSessionSummary>;
  persistedTimeById: Map<string, number>;
}> {
  const {
    store,
    snapshotRef,
    baselineKey,
    versions,
    getCurrentVersions,
    persistedSessions,
    persistedById,
    promptTimesBySessionId,
    recencyBySessionId,
    liveSessionIds,
    liveOverrides,
    timelineSort,
    allowSidecarWrite,
    cursorKey,
    emittedBeforePage,
    pageSize,
    signal,
    cloneRow,
    preparePersistedRow,
    matchesLiveOverride,
    enrichPromptRows,
    enrichRecencyRows,
    getActivityTime,
    getCachedActivityTime,
    keyForRow,
    compare,
  } = params;

  let baseline = getBaselineFromSnapshot(store, snapshotRef, baselineKey);
  let builtThisPass = false;
  if (baseline === undefined) {
    builtThisPass = true;
    const persistedMatched: BridgeSessionSummary[] = [];
    for (const session of persistedSessions) {
      const prepared = preparePersistedRow(session);
      if (prepared !== undefined) persistedMatched.push(prepared);
    }
    const unresolvedPersistedIds = new Set<string>();
    const persistedTimeById = new Map<string, number>();
    if (timelineSort !== undefined) {
      const nonLiveRows: BridgeSessionSummary[] = [];
      for (const row of persistedMatched) {
        if (liveSessionIds.has(row.sessionId)) {
          unresolvedPersistedIds.add(row.sessionId);
        } else {
          nonLiveRows.push(row);
        }
      }
      if (nonLiveRows.length > 0) {
        if (timelineSort === 'lastUserPromptAt') {
          await enrichPromptRows(nonLiveRows, false);
          for (const row of nonLiveRows) {
            const cached = promptTimesBySessionId?.get(row.sessionId);
            if (
              cached === undefined ||
              (allowSidecarWrite && !cached.persisted)
            ) {
              unresolvedPersistedIds.add(row.sessionId);
            }
          }
        } else {
          const recencyTimes = await enrichRecencyRows(nonLiveRows, false);
          for (const [id, time] of recencyTimes) {
            persistedTimeById.set(id, time);
          }
          for (const row of nonLiveRows) {
            const cached = recencyBySessionId?.get(row.sessionId);
            if (
              cached === undefined ||
              (allowSidecarWrite && !cached.persisted)
            ) {
              unresolvedPersistedIds.add(row.sessionId);
            }
          }
        }
      }
      if (timelineSort === 'lastUserPromptAt') {
        for (const row of persistedMatched) {
          persistedTimeById.set(row.sessionId, getActivityTime(row));
        }
      }
    }
    const sorted: Array<BaselineEntry<TKey>> = persistedMatched.map((row) => ({
      summary: row,
      key: keyForRow(row),
      persistedTime:
        persistedTimeById.get(row.sessionId) ?? getCachedActivityTime(row),
    }));
    sorted.sort((a, b) => compare(a.key, b.key));
    const entryById = new Map<string, BaselineEntry<TKey>>();
    for (const entry of sorted) {
      entryById.set(entry.summary.sessionId, entry);
    }
    baseline = { sorted, entryById, unresolvedPersistedIds };
    const liveVersions = getCurrentVersions();
    if (
      liveVersions !== undefined &&
      liveVersions.contentVersion === versions.contentVersion &&
      liveVersions.sidecarVersion === versions.sidecarVersion
    ) {
      setBaselineOnSnapshot(store, snapshotRef, baselineKey, baseline);
    }
  }

  const overriddenIds = new Set<string>();
  const dynamicRows: BridgeSessionSummary[] = [];
  for (const [sessionId, row] of liveOverrides) {
    overriddenIds.add(sessionId);
    if (matchesLiveOverride(row)) dynamicRows.push(row);
  }
  if (!builtThisPass) {
    for (const sessionId of baseline.unresolvedPersistedIds) {
      if (overriddenIds.has(sessionId)) continue;
      overriddenIds.add(sessionId);
      const persistedRow = persistedById.get(sessionId);
      if (!persistedRow) continue;
      const prepared = preparePersistedRow(persistedRow);
      if (prepared !== undefined) dynamicRows.push(prepared);
    }
  }

  const dynamicPersistedTimeById = new Map<string, number>();
  if (timelineSort === 'lastUserPromptAt' && dynamicRows.length > 0) {
    await enrichPromptRows(dynamicRows, true);
    for (const row of dynamicRows) {
      if (!persistedById.has(row.sessionId)) continue;
      const cachedPrompt = promptTimesBySessionId?.get(row.sessionId);
      const parsed = cachedPrompt ? Date.parse(cachedPrompt.value ?? '') : NaN;
      if (Number.isFinite(parsed)) {
        dynamicPersistedTimeById.set(row.sessionId, parsed);
      }
    }
  } else if (timelineSort === 'recencyAt' && dynamicRows.length > 0) {
    const recencyTimes = await enrichRecencyRows(dynamicRows, true);
    for (const [id, time] of recencyTimes) {
      if (!persistedById.has(id)) continue;
      dynamicPersistedTimeById.set(id, time);
    }
  }

  const dynamicEntries: Array<BaselineEntry<TKey>> = [];
  const dynamicById = new Map<string, BaselineEntry<TKey>>();
  for (const row of dynamicRows) {
    const persistedRow = persistedById.get(row.sessionId);
    const entry: BaselineEntry<TKey> = {
      summary: row,
      key: keyForRow(row),
      persistedTime:
        dynamicPersistedTimeById.get(row.sessionId) ??
        (persistedRow
          ? getCachedActivityTime(persistedRow as BridgeSessionSummary)
          : undefined),
    };
    dynamicEntries.push(entry);
    dynamicById.set(row.sessionId, entry);
  }

  const { selected, hasMore } = mergeBaselineWithDynamic({
    baseline: baseline.sorted,
    dynamic: dynamicEntries,
    overriddenIds,
    cursorKey,
    emittedBeforePage,
    pageSize,
    compare,
  });
  signal?.throwIfAborted();
  const page = selected.map(({ entry, fromBaseline }) =>
    fromBaseline
      ? cloneRow(entry.summary)
      : (entry.summary as BridgeSessionSummary),
  );
  const boundary =
    selected.length > 0 ? selected[selected.length - 1]!.entry.key : undefined;
  const listedById = new Map<string, BridgeSessionSummary>();
  const persistedTimeById = new Map<string, number>();
  if (boundary !== undefined && hasMore) {
    const candidates = new Set<string>(emittedBeforePage);
    for (const row of page) {
      if (liveSessionIds.has(row.sessionId)) candidates.add(row.sessionId);
    }
    for (const sessionId of candidates) {
      const dynamicEntry = dynamicById.get(sessionId);
      if (dynamicEntry !== undefined) {
        listedById.set(sessionId, dynamicEntry.summary as BridgeSessionSummary);
        if (dynamicEntry.persistedTime !== undefined) {
          persistedTimeById.set(sessionId, dynamicEntry.persistedTime);
        }
        continue;
      }
      const baselineEntry = baseline.entryById.get(sessionId);
      if (baselineEntry !== undefined && !overriddenIds.has(sessionId)) {
        listedById.set(
          sessionId,
          baselineEntry.summary as BridgeSessionSummary,
        );
        if (baselineEntry.persistedTime !== undefined) {
          persistedTimeById.set(sessionId, baselineEntry.persistedTime);
        }
      }
    }
  }
  return { page, boundary, hasMore, listedById, persistedTimeById };
}
