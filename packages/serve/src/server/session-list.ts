/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  attachHarnessPreScanStamp,
  clearHarnessDirStampsForTest,
  commitHarnessSnapshotStamp,
  deleteHarnessDirStampForScope,
  isHarnessScopeStampFresh,
  prepareHarnessListLookup,
  propagateHarnessStamp,
  readHarnessProjectDirStamp,
} from './session-list-harness.js';
import {
  GitWorktreeService,
  readWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  CATALOG_HEAD_WINDOW_BUF_SIZE,
  CATALOG_SIDECAR_BIT_ARTIFACTS,
  CATALOG_SIDECAR_BIT_GOAL,
  CATALOG_SIDECAR_BIT_LEDGER,
  CATALOG_SIDECAR_BIT_PR,
  CATALOG_SIDECAR_BIT_WORKTREE,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  collectPromptTimeScanBatchCandidates,
  runWithPromptTimeScanBatch,
  startPromptTimeScanBatch,
} from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import {
  isArchiveMetadataFilename,
  readArchiveMetadataMap,
} from '@qwen-code/qwen-code-core/services/session-archive-metadata.js';
import {
  compareSessionStorageOrder,
  extractSessionCatalogIdFromFilename,
  formatSessionCursor,
  isAfterSessionCursor,
  parseSessionCursor as parseStorageCursorBound,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { selectWorktreeSnapshot } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  GROUP_COLOR_OPTIONS,
  SessionOrganizationError,
  type SessionGroupCatalog,
} from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  applyVerifiedSidecarSnapshot,
  clearOrganizationSnapshotCache,
  extractPersistedSidecarSnapshot,
  hasActiveSessionWork,
  markPendingTaskSessions,
  readOrganizationSnapshotWithStamp,
  resolveVerifiedSidecarsForCatalog,
  selectPageWithPersistedBaseline,
  type PersistedBaselineStore,
  type PersistedRowSidecarSnapshot,
  type VerifiedPendingTaskState,
  type VerifiedPersistedSidecarsCandidate,
} from './session-list-persisted-baseline.js';
export type {
  PersistedRowSidecarSnapshot,
  VerifiedPendingTaskState,
  VerifiedPersistedSidecarsCandidate,
};
import {
  SESSION_PR_LIST_LIMIT,
  canonicalSessionPrUrl,
  readSessionPrsDetailed,
  sessionPrSourceAuthority,
  toSessionPrInfo,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  readCatalogSnapshot,
  type CachedCatalogSnapshot,
} from './session-list-snapshot.js';
import type {
  SessionArchiveState,
  SessionGroupPresetColor,
  SessionPr,
} from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { isWorkspaceSubSessionSourceType } from '@qwen-code/acp-bridge/sessionSource';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  carryPendingWorktreeMarkerPath,
  enrichArtifactSummaries,
  enrichGoalSidecars,
  enrichPromptContinuation,
  markWorktreeMarkerMissing,
} from './session-list-sidecars.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import { type CatalogSession, familySortKeys } from './session-family-sort.js';
import { preclassifyWorktreeCleanup } from './worktree-orphan-cleanup.js';
import { assertRestoreCoordinates } from './worktree-snapshot-binding.js';
import { canConvergeInterruptedSnapshotMove } from './worktree-snapshot-pairs.js';
import {
  PersistedSessionListCache,
  waitForSessionListLoad,
  type PersistedSessionListFreshVersion,
  type PersistedSessionListRefreshResult,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
  type PersistedSessionPromptTimeEntry,
  type PersistedSessionRecencyEntry,
  type PersistedSessionRecencyInFlight,
  type PersistedSessionStorageMeta,
  type SessionListLoad,
} from './persisted-session-list-cache.js';
import {
  buildPromptTimeFlightScope,
  hasActivePromptTimeFlight,
  invalidatePromptTimeFlights,
  runPromptTimeSingleFlight,
} from './session-list-prompt-time-flight.js';
import { runWithConcurrency } from '../concurrency.js';
import {
  earlierCreationTimestamp,
  laterActivityTimestamp,
} from './activity-timestamp.js';
import { classifyTopLevelConversationSource } from '../support/runtime/live-session-source.js';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../support/config/session-id.js';
import {
  HIDDEN_CATALOG_SOURCE_TYPES,
  isHiddenCatalogSource,
} from '../support/runtime/agent-session-source.js';

const DEFAULT_SESSION_PAGE_SIZE = 20;
export const MAX_SESSION_PAGE_SIZE = 500;
const MAX_ORGANIZED_SESSIONS = 50_000;
const PAGE_SIDECAR_CONCURRENCY = 8;
const PROMPT_TIME_ENRICH_CONCURRENCY = 16;
const RECENCY_ENRICH_CONCURRENCY = 16;
// Bounds the emitted-identity list an activity cursor may carry; the cursor
// travels as a query parameter, so it must stay well under URL/header limits.
const MAX_EMITTED_CURSOR_SESSION_IDS = 64;
const PERSISTED_SESSION_LIST_CACHE_TTL_MS = 2_000;
const PERSISTED_SESSION_LIST_WATCHED_TTL_MS = 300_000;
const PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS = 1_800_000;
const WATCHED_PERSISTED_SIDECAR_TTL_MS = 15_000;
const snapshotLowerSummaryIndex = new WeakMap<
  PersistedSessionListSnapshot,
  Map<string, Array<Readonly<BridgeSessionSummary>>>
>();

function getLowerSummaryIndex(
  snapshot: PersistedSessionListSnapshot,
): Map<string, Array<Readonly<BridgeSessionSummary>>> | undefined {
  if (!snapshot.summaryById) return undefined;
  let index = snapshotLowerSummaryIndex.get(snapshot);
  if (!index) {
    index = new Map<string, Array<Readonly<BridgeSessionSummary>>>();
    for (const [id, summary] of snapshot.summaryById) {
      const key = id.toLowerCase();
      const list = index.get(key);
      if (list) {
        list.push(summary);
      } else {
        index.set(key, [summary]);
      }
    }
    snapshotLowerSummaryIndex.set(snapshot, index);
  }
  return index;
}

const persistedSessionListCache = new PersistedSessionListCache(
  PERSISTED_SESSION_LIST_CACHE_TTL_MS,
  MAX_ORGANIZED_SESSIONS,
  {
    watchedTtlMs: PERSISTED_SESSION_LIST_WATCHED_TTL_MS,
    watchedIdleEvictMs: PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS,
    onPromptTimeDirty: (scope, sessionId, reason) => {
      invalidatePromptTimeFlights(
        buildPromptTimeFlightScope(
          scope.runtimeBaseDir,
          scope.workspaceCwd,
          scope.archiveState,
        ),
        sessionId,
        reason,
      );
    },
    onSidecarDirty: (snapshot, sessionId) => {
      const exact = snapshot.summaryById?.get(sessionId);
      if (exact) {
        persistedSidecarLoads.delete(exact);
        return;
      }
      const matches = getLowerSummaryIndex(snapshot)?.get(
        sessionId.toLowerCase(),
      );
      if (matches) {
        for (const summary of matches) {
          persistedSidecarLoads.delete(summary);
        }
      }
    },
    onSidecarMaskDirty: (snapshot, sessionId) => {
      sidecarMaskDirtyEpoch += 1;
      if (sessionId === null) {
        for (const summary of snapshot.summaryById?.values() ??
          snapshot.sessions) {
          persistedSidecarMasks.delete(summary);
        }
        return;
      }
      const lower = sessionId.toLowerCase();
      const index = getLowerSummaryIndex(snapshot);
      if (index) {
        for (const summary of index.get(lower) ?? []) {
          persistedSidecarMasks.delete(summary);
        }
        return;
      }
      for (const summary of snapshot.sessions) {
        if (summary.sessionId.toLowerCase() === lower) {
          persistedSidecarMasks.delete(summary);
        }
      }
    },
  },
);
// Row sidecars (PR, artifact, goal, worktree, continuation) invalidate on
// write events while a healthy directory watcher is active, with a 15s
// watchdog against silent drops. Unwatched or degraded snapshots read through.
interface PersistedSidecarLoad extends SessionListLoad<BridgeSessionSummary> {
  completedAt?: number;
  worktreeLoad?: SessionListLoad<BridgeSessionSummary>;
}

const persistedOrganizedBaselines: PersistedBaselineStore<OrganizedCursorKey> =
  new WeakMap();
const persistedMetadataBaselines: PersistedBaselineStore<LiveSessionCursorKey> =
  new WeakMap();

async function runBaselineSelection<TKey>(params: {
  store: PersistedBaselineStore<TKey>;
  baselineKey: string;
  persisted: CachedCatalogSnapshot;
  persistedById: ReadonlyMap<string, Readonly<BridgeSessionSummary>>;
  liveSessionIds: ReadonlySet<string>;
  liveRows: readonly BridgeSessionSummary[];
  liveOverrides: ReadonlyMap<string, BridgeSessionSummary>;
  sortBy: SessionListSortBy | undefined;
  cursorKey: TKey | undefined;
  emittedBeforePage: ReadonlySet<string>;
  pageSize: number;
  sessionService: SessionService;
  workspaceCwd: string;
  archiveState: SessionArchiveState;
  readOptions: ResolvedListWorkspaceSessionsReadOptions;
  preparePersistedRow: (
    session: Readonly<BridgeSessionSummary>,
  ) => BridgeSessionSummary | undefined;
  matchesLiveOverride: (row: BridgeSessionSummary) => boolean;
  keyForRow: (row: BridgeSessionSummary) => TKey;
  compare: (a: TKey, b: TKey) => number;
}) {
  const {
    persisted,
    liveSessionIds,
    liveRows,
    sortBy,
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions,
  } = params;
  const liveAuthoritative = collectLiveAuthoritativeTimelines(liveRows);
  const selected = await selectPageWithPersistedBaseline({
    store: params.store,
    snapshotRef: persisted.snapshotRef,
    baselineKey: params.baselineKey,
    versions: persisted.persistedVersions!,
    getCurrentVersions: () =>
      persistedSessionListCache.getCurrentVersions(persisted.cacheScope),
    persistedSessions: persisted.sessions,
    persistedById: params.persistedById,
    promptTimesBySessionId: persisted.promptTimesBySessionId,
    recencyBySessionId: persisted.recencyBySessionId,
    liveSessionIds,
    liveOverrides: params.liveOverrides,
    timelineSort:
      sortBy === 'lastUserPromptAt' || sortBy === 'recencyAt'
        ? sortBy
        : undefined,
    allowSidecarWrite:
      readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false,
    cursorKey: params.cursorKey,
    emittedBeforePage: params.emittedBeforePage,
    pageSize: params.pageSize,
    signal: readOptions.signal,
    cloneRow: clonePersistedSummary,
    preparePersistedRow: params.preparePersistedRow,
    matchesLiveOverride: params.matchesLiveOverride,
    enrichPromptRows: (rows, useLiveAuth) =>
      enrichPromptTimes(
        rows,
        sessionService,
        archiveState,
        readOptions,
        workspaceCwd,
        readOptions.runtimeBaseDir,
        true,
        persisted.promptTimesBySessionId,
        liveSessionIds,
        useLiveAuth ? liveAuthoritative.promptTimes : undefined,
      ),
    enrichRecencyRows: (rows, useLiveAuth) =>
      enrichRecencyTimes(
        rows,
        sessionService,
        archiveState,
        readOptions,
        persisted.recencyBySessionId,
        liveSessionIds,
        persisted.recencyInFlight,
        useLiveAuth ? liveAuthoritative.recencyTimes : undefined,
      ),
    getActivityTime: (row) => getSummaryActivityTime(row, sortBy),
    getCachedActivityTime: (row) => getCachedSummaryActivityTime(row, sortBy),
    keyForRow: params.keyForRow,
    compare: params.compare,
  });
  return { ...selected, liveAuthoritative };
}
const persistedSidecarLoads = new WeakMap<
  Readonly<BridgeSessionSummary>,
  PersistedSidecarLoad
>();

// Refreshed rows get fresh summary objects and therefore fall back to full probes.
const persistedSidecarMasks = new WeakMap<
  Readonly<BridgeSessionSummary>,
  number
>();
const sidecarMaskEligibleSessions = new WeakSet<
  Readonly<BridgeSessionSummary>
>();
let sidecarMaskDirtyEpoch = 0;

export type SessionListSortBy =
  | 'updatedAt'
  | 'lastUserPromptAt'
  | 'recencyAt'
  | 'createdAt'
  | 'archivedAt'
  | 'alphabetical';

export interface ListWorkspaceSessionsOptions {
  sortBy?: SessionListSortBy;
  groupByParent?: boolean;
  cursor?: string;
  size?: number;
  archiveState?: SessionArchiveState;
  view?: 'organized';
  group?: string;
  /**
   * Restrict the result to sessions spawned by this parent (via
   * `create_sub_session`), matched exactly against each session's
   * `parentSessionId`. When set on the default (non-organized) path the whole
   * workspace is gathered and filtered before pagination, so a page is never
   * silently short of matches; the returned cursor is opaque and activity-based
   * (not the numeric storage cursor). Absent = no parent filter.
   */
  parentSessionId?: string;
  /** Filter by source; `default` includes legacy and `qwen-live` tasks. */
  sourceType?: string;
  /** Further restrict `sourceType` matches to this source identifier. */
  sourceId?: string;
  /** Internal Conversations catalog restricted to top-level standalone rows. */
  conversationKind?: 'standalone-top-level';
}

export interface ListWorkspaceSessionsResult {
  sessions: CatalogSession[];
  groups?: SessionGroupCatalog;
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

/**
 * Aggregate session counts for `GET .../session-info`.
 *
 * `expensive` is always true: the persisted totals require a disk scan of
 * local JSONL files and must not be polled in a tight loop.
 */
export interface WorkspaceSessionInfoResult {
  active: number;
  archived: number;
  total: number;
  live?: number;
  expensive: true;
  /**
   * Stable machine-readable hint that this response came from a full disk
   * scan. Clients should refresh infrequently / on demand only.
   */
  cost: 'disk_scan';
  truncated?: boolean;
}

export interface ListWorkspaceSessionsReadOptions {
  includeSession?: (sessionId: string) => Promise<boolean>;
  /** Merge live bridge state into persisted summaries. */
  mergeLive?: boolean;
  /** Explicitly control whether prompt-time reads may persist sidecars. */
  allowSidecarWrite?: boolean;
  /** Paginate the combined persisted/live catalog, including unfiltered reads. */
  paginateMerged?: boolean;
  includeGroups?: boolean;
  /** Runtime root owned by the selected managed workspace. */
  runtimeBaseDir?: string;
  /** Resolved `worktree.root` setting (or fail-closed sentinel) for this workspace. */
  worktreeRoot?: string;
  /** Aborts this caller's wait without cancelling other shared waiters. */
  signal?: AbortSignal;
  /** Optional retirement-fence probe for search results that lack a bridge parameter. */
  isSessionRetirementFenced?: (sessionId: string) => boolean;
  /** Internal observer for ETag memoization without re-querying the bridge. */
  onLiveSessionsObserved?: (sessions: readonly BridgeSessionSummary[]) => void;
  /** Reference searches need all owner IDs but only matching timeline rows. */
  referenceSearch?: { needle: string; sessionIds: Set<string> };
  /** Internal observer capturing the exact persisted snapshot versions rendered. */
  onCatalogVersionsObserved?: (
    versions: { contentVersion: number; sidecarVersion: number } | undefined,
  ) => void;
  /** Internal pre-stat'd org stamp from ETag capture to avoid a duplicate stat. */
  prefetchedOrgStamp?: string;
  /** Internal candidate persisted sidecars verified after persisted snapshot lookup. */
  verifiedPersistedSidecarsCandidate?: VerifiedPersistedSidecarsCandidate;
  /** Internal observer capturing pure persisted sidecars before live merge for ETag reuse. */
  onPersistedSidecarsObserved?: (
    rows: ReadonlyMap<string, PersistedRowSidecarSnapshot>,
  ) => void;
  /** Internal verified cron pending-task state when cron-tasks.json stamp is unchanged. */
  verifiedPendingTaskState?: VerifiedPendingTaskState;
  /** Internal observer capturing checked scheduled-task controllers and pending IDs. */
  onPendingTaskSessionsObserved?: (state: VerifiedPendingTaskState) => void;
  onOrganizationReadFailed?: () => void;
}

interface ResolvedListWorkspaceSessionsReadOptions {
  includeSession?: ListWorkspaceSessionsReadOptions['includeSession'];
  referenceSearch?: ListWorkspaceSessionsReadOptions['referenceSearch'];
  mergeLive?: boolean;
  allowSidecarWrite?: boolean;
  paginateMerged?: boolean;
  includeGroups?: boolean;
  runtimeBaseDir: string;
  worktreeRoot?: string;
  signal?: AbortSignal;
  onLiveSessionsObserved?: (sessions: readonly BridgeSessionSummary[]) => void;
  onCatalogVersionsObserved?: (
    versions: { contentVersion: number; sidecarVersion: number } | undefined,
  ) => void;
  prefetchedOrgStamp?: string;
  verifiedPersistedSidecarsCandidate?: VerifiedPersistedSidecarsCandidate;
  onPersistedSidecarsObserved?: (
    rows: ReadonlyMap<string, PersistedRowSidecarSnapshot>,
  ) => void;
  onOrganizationReadFailed?: () => void;
}

export interface InvalidateWorkspaceSessionListCacheOptions {
  runtimeBaseDir: string;
  workspaceCwd: string;
  archiveStates: readonly SessionArchiveState[];
}

export function invalidateWorkspaceSessionListCache(
  options: InvalidateWorkspaceSessionListCacheOptions,
): void {
  for (const archiveState of options.archiveStates) {
    const scope = {
      runtimeBaseDir: options.runtimeBaseDir,
      workspaceCwd: options.workspaceCwd,
      archiveState,
    };
    deleteHarnessDirStampForScope(scope);
    persistedSessionListCache.invalidate(scope);
  }
}

export interface ReconcileWorkspaceSessionListCacheOptions {
  runtimeBaseDir: string;
  workspaceCwd: string;
  archiveStates: readonly SessionArchiveState[];
  sessionIds?: readonly string[];
}

export function reconcileWorkspaceSessionListCache(
  options: ReconcileWorkspaceSessionListCacheOptions,
): void {
  for (const archiveState of options.archiveStates) {
    persistedSessionListCache.reconcile(
      {
        runtimeBaseDir: options.runtimeBaseDir,
        workspaceCwd: options.workspaceCwd,
        archiveState,
      },
      options.sessionIds !== undefined
        ? { sessionIds: options.sessionIds }
        : undefined,
    );
  }
}

let sessionListCacheClearEpoch = 0;

export function getSessionListCacheClearEpoch(): number {
  return sessionListCacheClearEpoch;
}

export function clearPersistedSessionListCacheForTest(): void {
  sessionListCacheClearEpoch += 1;
  clearHarnessDirStampsForTest();
  persistedSessionListCache.clear();
  clearOrganizationSnapshotCache();
  invalidatePromptTimeFlights();
}

export function getPersistedSessionListCacheVersions(
  scope: PersistedSessionListScope,
): PersistedSessionListFreshVersion | undefined {
  return persistedSessionListCache.getCurrentVersions(scope);
}

export async function peekFreshPersistedSessionListVersions(
  scope: PersistedSessionListScope,
  watchDir: string | undefined,
  signal?: AbortSignal,
  focusSessionIds?: readonly string[],
): Promise<PersistedSessionListFreshVersion | undefined> {
  if (
    !(await isHarnessScopeStampFresh(persistedSessionListCache, scope, signal))
  ) {
    return undefined;
  }
  return persistedSessionListCache.peekFreshVersion(
    scope,
    watchDir,
    signal,
    focusSessionIds,
  );
}

export async function hasActivePersistedSessionsCached(
  workspaceCwd: string,
  options: {
    runtimeBaseDir?: string;
    worktreeRoot?: string;
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  options.signal?.throwIfAborted();
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    options.runtimeBaseDir,
  ).getRuntimeBaseDir();
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const sessionService = new SessionService(workspaceCwd, {
      ...(options.worktreeRoot !== undefined
        ? { worktreeRoot: options.worktreeRoot }
        : {}),
    });
    const persisted = await listAllPersistedSummaries(
      sessionService,
      workspaceCwd,
      'active',
      runtimeBaseDir,
      'default',
      options,
    );
    return persisted.sessions.length > 0;
  });
}

export class InvalidCursorError extends Error {
  constructor(
    cursor: string,
    kind:
      | 'numeric'
      | 'persisted'
      | 'organized'
      | 'live'
      | 'parent'
      | 'metadata' = 'numeric',
  ) {
    super(`Invalid cursor: "${cursor}" is not a valid ${kind} cursor`);
    this.name = 'InvalidCursorError';
  }
}

/**
 * True when `cursor` addresses a position in the persisted session store: a
 * bare page offset, or one of the composite `"<mtime>|<name>"` cursors minted
 * by listSessions when a page ends inside a group of files sharing an mtime.
 * Callers use this to pick the persisted listing path over the live one; it
 * only classifies the shape, `parseSessionCursor` still rejects bad values.
 */
export function isPersistedSessionCursor(cursor: string): boolean {
  if (cursor === '') return false;
  const trimmed = cursor.trim();
  if (trimmed === '') return false;
  // Composite cursors are opaque to this layer beyond their mtime prefix. An
  // empty prefix ("|name") is malformed: Number('') is 0, so without this
  // guard it would pass as a real position and answer 200 with an empty page.
  const parts = trimmed.split('|');
  if (parts.length === 2 && parts[0].trim() !== '' && parts[1].length > 0) {
    const mtime = Number(parts[0]);
    if (Number.isFinite(mtime) && mtime >= 0) return true;
  }
  const parsed = Number(trimmed);
  return (
    Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER
  );
}

function parseSessionCursor(cursor: string): number | string | undefined {
  if (cursor === '') return undefined;
  if (!isPersistedSessionCursor(cursor)) {
    throw new InvalidCursorError(cursor, 'persisted');
  }
  const trimmed = cursor.trim();
  // A bare offset parses as a number; a composite cursor stays opaque so it
  // can be handed back to the persisted listing layer verbatim.
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : trimmed;
}

interface OrganizedCursor {
  sortBy?: SessionListSortBy;
  catalogKind?: 'organized';
  paginateMerged?: boolean;
  group: string;
  archiveState: SessionArchiveState;
  sourceType?: string;
  sourceId?: string;
  conversationKind?: 'standalone-top-level';
  last: OrganizedCursorKey;
  emitted?: string[];
}

interface OrganizedCursorKey extends LiveSessionCursorKey {
  isPinned: boolean;
}

interface LiveSessionCursorKey {
  familyHeight?: number;
  activityTime: number;
  sessionId: string;
  hasPrimaryTime?: boolean;
  hasTitle?: boolean;
  normalizedTitle?: string;
}

function isValidSortCursorKey(
  key: LiveSessionCursorKey | OrganizedCursorKey,
  sortBy: SessionListSortBy | undefined,
  grouped?: boolean,
): boolean {
  if (grouped) {
    const height = key.familyHeight ?? -1;
    if (!Number.isSafeInteger(height) || height < 0) return false;
  } else if (key.familyHeight !== undefined) return false;
  if (
    typeof key.activityTime !== 'number' ||
    !Number.isFinite(key.activityTime) ||
    typeof key.sessionId !== 'string' ||
    key.sessionId.length === 0
  ) {
    return false;
  }
  if (sortBy === 'archivedAt') {
    return (
      typeof key.hasPrimaryTime === 'boolean' &&
      key.hasTitle === undefined &&
      key.normalizedTitle === undefined
    );
  }
  if (sortBy === 'alphabetical') {
    return (
      typeof key.hasTitle === 'boolean' &&
      typeof key.normalizedTitle === 'string' &&
      key.hasPrimaryTime === undefined
    );
  }
  return (
    key.hasPrimaryTime === undefined &&
    key.hasTitle === undefined &&
    key.normalizedTitle === undefined
  );
}

/**
 * `emitted` is optional so cursors minted before the field existed stay
 * valid; absent means no identities are excluded.
 */
function parseEmittedSessionIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((id) => typeof id !== 'string' || id.length === 0)
  ) {
    return undefined;
  }
  return value as string[];
}

function parseOrganizedCursor(
  cursor: string,
  expected: {
    group: string;
    archiveState: SessionArchiveState;
    paginateMerged: boolean;
    groupByParent?: boolean;
    sortBy?: SessionListSortBy;
    sourceType?: string;
    sourceId?: string;
    conversationKind?: 'standalone-top-level';
  },
): { last: OrganizedCursorKey; emitted: readonly string[] } | undefined {
  if (cursor === '') return undefined;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    const last = (parsed as OrganizedCursor).last;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof last !== 'object' ||
      last === null ||
      Array.isArray(last) ||
      typeof last.isPinned !== 'boolean' ||
      !isValidSortCursorKey(last, expected.sortBy, expected.groupByParent) ||
      ((parsed as OrganizedCursor).catalogKind !== undefined &&
        (parsed as OrganizedCursor).catalogKind !== 'organized') ||
      ((parsed as OrganizedCursor).paginateMerged !== undefined &&
        (parsed as OrganizedCursor).paginateMerged !==
          expected.paginateMerged) ||
      ((parsed as OrganizedCursor).sortBy ?? 'updatedAt') !==
        (expected.sortBy ?? 'updatedAt') ||
      (parsed as OrganizedCursor).group !== expected.group ||
      (parsed as OrganizedCursor).archiveState !== expected.archiveState ||
      (parsed as OrganizedCursor).sourceType !== expected.sourceType ||
      (parsed as OrganizedCursor).sourceId !== expected.sourceId ||
      (parsed as OrganizedCursor).conversationKind !== expected.conversationKind
    ) {
      throw new Error('invalid organized cursor');
    }
    const emitted = parseEmittedSessionIds((parsed as OrganizedCursor).emitted);
    if (emitted === undefined) {
      throw new Error('invalid organized cursor');
    }
    return { last, emitted };
  } catch {
    throw new InvalidCursorError(cursor, 'organized');
  }
}

function encodeOrganizedCursor(
  last: OrganizedCursorKey,
  group: string,
  archiveState: SessionArchiveState,
  paginateMerged: boolean,
  sourceType?: string,
  sourceId?: string,
  conversationKind?: 'standalone-top-level',
  emitted: readonly string[] = [],
  sortBy?: SessionListSortBy,
): string {
  return Buffer.from(
    JSON.stringify({
      catalogKind: 'organized',
      sortBy,
      paginateMerged,
      group,
      archiveState,
      sourceType,
      sourceId,
      conversationKind,
      last,
      ...(emitted.length > 0 ? { emitted } : {}),
    }),
    'utf8',
  ).toString('base64url');
}

function parseLiveSessionCursor(
  cursor: string,
  sortBy: SessionListSortBy = 'updatedAt',
): LiveSessionCursorKey | undefined {
  if (cursor === '') return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      ((parsed as { sortBy?: unknown }).sortBy ?? 'updatedAt') !== sortBy ||
      (parsed as LiveSessionCursorKey).familyHeight !== undefined ||
      typeof (parsed as LiveSessionCursorKey).activityTime !== 'number' ||
      !Number.isFinite((parsed as LiveSessionCursorKey).activityTime) ||
      typeof (parsed as LiveSessionCursorKey).sessionId !== 'string' ||
      (parsed as LiveSessionCursorKey).sessionId.length === 0
    ) {
      throw new Error('invalid live cursor');
    }
    return parsed as LiveSessionCursorKey;
  } catch {
    throw new InvalidCursorError(cursor, 'live');
  }
}

function encodeLiveSessionCursor(
  last: LiveSessionCursorKey,
  sortBy?: SessionListSortBy,
): string {
  return Buffer.from(JSON.stringify({ ...last, sortBy }), 'utf8').toString(
    'base64url',
  );
}

/** Binds an opaque cursor to the metadata filter that produced it. */
interface SessionMetadataFilter {
  sortBy?: SessionListSortBy;
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  conversationKind?: 'standalone-top-level';
}

function matchesSessionMetadataSource(
  session: BridgeSessionSummary,
  filter: Pick<
    SessionMetadataFilter,
    'sourceType' | 'sourceId' | 'conversationKind'
  >,
): boolean {
  if (
    filter.conversationKind === 'standalone-top-level' &&
    classifyTopLevelConversationSource(session)?.kind !== 'standalone'
  ) {
    return false;
  }
  const sourceTypeMatches =
    filter.sourceType === undefined ||
    session.sourceType === filter.sourceType ||
    // Live-created tasks retain attribution while sharing the task catalog.
    (filter.sourceType === 'default' &&
      (session.sourceType === undefined ||
        session.sourceType === 'qwen-live' ||
        isWorkspaceSubSessionSourceType(session.sourceType)));
  return (
    sourceTypeMatches &&
    // Source identifiers remain exact within the selected catalog.
    (filter.sourceId === undefined || session.sourceId === filter.sourceId)
  );
}

function parseMetadataSessionCursor(
  cursor: string,
  expected: SessionMetadataFilter & {
    groupByParent?: boolean;
    archiveState: SessionArchiveState;
    paginateMerged: boolean;
  },
): { last: LiveSessionCursorKey; emitted: readonly string[] } | undefined {
  if (cursor === '') return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as unknown;
    const last = (parsed as { last?: LiveSessionCursorKey }).last;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof last !== 'object' ||
      last === null ||
      Array.isArray(last) ||
      !isValidSortCursorKey(last, expected.sortBy, expected.groupByParent) ||
      ((parsed as { catalogKind?: unknown }).catalogKind !== undefined &&
        (parsed as { catalogKind?: unknown }).catalogKind !== 'metadata') ||
      ((parsed as { paginateMerged?: unknown }).paginateMerged !== undefined &&
        (parsed as { paginateMerged?: unknown }).paginateMerged !==
          expected.paginateMerged) ||
      ((parsed as { sortBy?: unknown }).sortBy ?? 'updatedAt') !==
        (expected.sortBy ?? 'updatedAt') ||
      (parsed as { parentSessionId?: unknown }).parentSessionId !==
        expected.parentSessionId ||
      (parsed as { sourceType?: unknown }).sourceType !== expected.sourceType ||
      (parsed as { sourceId?: unknown }).sourceId !== expected.sourceId ||
      (parsed as { conversationKind?: unknown }).conversationKind !==
        expected.conversationKind ||
      (parsed as { archiveState?: unknown }).archiveState !==
        expected.archiveState
    ) {
      throw new Error('invalid metadata cursor');
    }
    const emitted = parseEmittedSessionIds(
      (parsed as { emitted?: unknown }).emitted,
    );
    if (emitted === undefined) {
      throw new Error('invalid metadata cursor');
    }
    return {
      last: {
        activityTime: last.activityTime,
        sessionId: last.sessionId,
        familyHeight: last.familyHeight,
        ...(last.hasPrimaryTime !== undefined
          ? { hasPrimaryTime: last.hasPrimaryTime }
          : {}),
        ...(last.hasTitle !== undefined ? { hasTitle: last.hasTitle } : {}),
        ...(last.normalizedTitle !== undefined
          ? { normalizedTitle: last.normalizedTitle }
          : {}),
      },
      emitted,
    };
  } catch {
    throw new InvalidCursorError(
      cursor,
      expected.parentSessionId !== undefined ? 'parent' : 'metadata',
    );
  }
}

function encodeMetadataSessionCursor(
  last: LiveSessionCursorKey,
  filter: SessionMetadataFilter,
  archiveState: SessionArchiveState,
  paginateMerged: boolean,
  emitted: readonly string[] = [],
): string {
  return Buffer.from(
    JSON.stringify({
      catalogKind: 'metadata',
      paginateMerged,
      ...filter,
      archiveState,
      last,
      ...(emitted.length > 0 ? { emitted } : {}),
    }),
    'utf8',
  ).toString('base64url');
}

/**
 * Enrich persisted session summaries with worktree metadata from sidecar
 * files so the ⑂ badge survives daemon restarts. Shared by all three
 * listing paths (default, organized, metadata-filtered).
 */
export function isBridgeSessionRetirementFenced(
  bridge: Partial<Pick<AcpSessionBridge, 'getSessionRetirement'>>,
  sessionId: string,
): boolean {
  if (!bridge.getSessionRetirement) return false;
  const normalized = normalizeSessionIdForLookup(sessionId);
  const ids = normalized === sessionId ? [sessionId] : [sessionId, normalized];
  try {
    return ids.some((id) => Boolean(bridge.getSessionRetirement!(id)));
  } catch {
    // Unreadable or corrupt retirement ledger entries fail closed.
    return true;
  }
}

function createRuntimeRootsLoader(
  sessionService: SessionService,
): () => Promise<readonly string[]> {
  let runtimeRootsPromise: Promise<readonly string[]> | undefined;
  return () => {
    if (runtimeRootsPromise !== undefined) return runtimeRootsPromise;
    runtimeRootsPromise = (async () => {
      const roots = new Set([sessionService.getProjectRoot()]);
      try {
        const repoTop = await new GitWorktreeService(
          sessionService.getProjectRoot(),
        ).getRepoTopLevel();
        if (repoTop) roots.add(repoTop);
      } catch {
        // The runtime root still bounds a plain workspace. Ownership
        // calibration and the actual restore use a fresh Git read.
      }
      return [...roots];
    })();
    return runtimeRootsPromise;
  };
}

export async function enrichWorktreeSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState = 'active',
  signal?: AbortSignal,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
  sharedGetRuntimeRoots?: () => Promise<readonly string[]>,
  onObservedFile?: (sessionId: string) => void,
): Promise<void> {
  const getRuntimeRoots =
    sharedGetRuntimeRoots ?? createRuntimeRootsLoader(sessionService);
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    const sidecarPath = sessionService.getWorktreeSessionPathForArchiveState(
      sessionId,
      archiveState,
    );
    let sidecar: Awaited<ReturnType<typeof readWorktreeSession>>;
    let readFailed = false;
    try {
      sidecar = await readWorktreeSession(sidecarPath, {
        signal,
        onInvalid: () => {
          readFailed = true;
        },
      });
    } catch {
      signal?.throwIfAborted();
      sidecar = null;
      readFailed = true;
    }
    if (!sidecar) {
      if (readFailed) {
        onObservedFile?.(sessionId);
        if (summary.worktree?.worktreeRemoved) {
          bySessionId.set(sessionId, {
            ...summary,
            worktree: { ...summary.worktree, canRestore: false },
          });
        }
        continue;
      }
      if (summary.worktree) {
        const updated = { ...summary };
        delete updated.worktree;
        delete updated.dependsOnSessionIds;
        bySessionId.set(sessionId, updated);
      }
      continue;
    }
    onObservedFile?.(sessionId);
    let removed = sidecar.worktreeRemoved;
    if (
      !removed &&
      (await readWorktreeSessionMarker(sidecar.worktreePath)) !== sessionId
    ) {
      // A historical removal can lose the checkout and its marker before the
      // sidecar binding is written. Only a genuinely absent checkout with an
      // exact session/slug pair may be exposed as a retained snapshot.
      try {
        await fs.lstat(sidecar.worktreePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const candidate = await preclassifyWorktreeCleanup(
            sessionService,
            sessionId,
            sessionService.getProjectRoot(),
            {
              quiet: true,
              runtimeRoots: await getRuntimeRoots(),
              worktreeRoot: sessionService.getWorktreeRoot?.(),
            },
          );
          if (
            candidate &&
            path.dirname(candidate.sidecarPath) === path.dirname(sidecarPath)
          ) {
            try {
              await assertRestoreCoordinates(candidate);
              const selected = await selectWorktreeSnapshot({
                directory: path.dirname(candidate.sidecarPath),
                sessionId,
                slug: candidate.sidecar.slug,
              });
              if (selected) {
                removed = { archiveKey: path.basename(selected.snapshotPath) };
              }
            } catch {
              // Invalid coordinates or an unreadable pair are not a restore
              // capability; leave the ordinary missing-owner handling intact.
            }
          }
        }
      }
      if (!removed) {
        markWorktreeMarkerMissing(
          sessionId,
          summary,
          bySessionId,
          sidecar.worktreePath,
        );
        continue;
      }
    }
    let canRestore = false;
    if (
      removed &&
      archiveState === 'active' &&
      !isSessionRetirementFenced?.(sessionId)
    ) {
      try {
        // The restore route refuses every non-active location, so a row that
        // still has an archived twin must not advertise a capability the
        // click can never satisfy.
        if (
          (await sessionService.getMaintainableSessionLocation(sessionId)) ===
          'active'
        ) {
          const candidate = await preclassifyWorktreeCleanup(
            sessionService,
            sessionId,
            sessionService.getProjectRoot(),
            {
              quiet: true,
              runtimeRoots: await getRuntimeRoots(),
              worktreeRoot: sessionService.getWorktreeRoot?.(),
            },
          );
          if (
            candidate &&
            path.dirname(candidate.sidecarPath) === path.dirname(sidecarPath)
          ) {
            await assertRestoreCoordinates(candidate);
            try {
              canRestore =
                (await selectWorktreeSnapshot({
                  directory: path.dirname(sidecarPath),
                  sessionId,
                  slug: sidecar.slug,
                  archiveKey: removed.archiveKey,
                })) !== undefined;
            } catch {
              canRestore = false;
            }
            if (!canRestore && candidate.otherStateSidecarDir !== undefined) {
              canRestore = await canConvergeInterruptedSnapshotMove(
                candidate.otherStateSidecarDir,
                path.dirname(sidecarPath),
                sessionId,
                sidecar.slug,
                removed.archiveKey,
              );
            }
          }
        }
      } catch {
        // An unavailable pair is shown as such, never as a restore capability.
      }
    }
    // Normal metadata remains with its scan snapshot so a concurrent sidecar
    // write never tears a cold response; refresh coordinates only when a
    // previously removed entry has just been restored or no worktree was
    // cached yet.
    const worktree =
      !removed &&
      summary.worktree &&
      summary.worktree.worktreeRemoved === undefined
        ? { ...summary.worktree }
        : {
            ...(summary.worktree ?? {}),
            slug: sidecar.slug,
            path: sidecar.worktreePath,
            branch: sidecar.worktreeBranch,
            baseCommit:
              sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
            baseBranch: sidecar.originalBranch || undefined,
          };
    delete worktree.worktreeRemoved;
    delete worktree.canRestore;
    if (removed) {
      worktree.worktreeRemoved = removed;
      worktree.canRestore = canRestore;
    }
    // The sidecar owns the stack metadata: a cached scan snapshot may predate
    // the binding, and a cleared binding must not leave a stale link behind.
    const dependsOnSessionIds = sidecar.dependsOnSessionIds;
    if (dependsOnSessionIds) {
      worktree.dependsOnSessionIds = dependsOnSessionIds;
    } else {
      delete worktree.dependsOnSessionIds;
    }
    const enriched: BridgeSessionSummary = { ...summary, worktree };
    if (dependsOnSessionIds) {
      enriched.dependsOnSessionIds = dependsOnSessionIds;
    } else {
      delete enriched.dependsOnSessionIds;
    }
    bySessionId.set(sessionId, enriched);
  }
}

/**
 * Enrich persisted session summaries with GitHub PR bindings from sidecar
 * files so the binding survives daemon restarts. Same pattern as
 * {@link enrichWorktreeSidecars}. Runs before the live merge, when the map
 * only holds persisted summaries — {@link mergeLiveSessionSummary} merges
 * these with the live entry's daemon-lifetime bindings.
 */
async function enrichPrSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  // Required (no default): silently defaulting to 'active' would let a
  // future archived-listing call site that omits the argument enrich from
  // the wrong chats dir and drop every binding.
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
  onObservedFile?: (sessionId: string) => void,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let result: Awaited<ReturnType<typeof readSessionPrsDetailed>>;
    try {
      const sidecarPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      result = signal
        ? await readSessionPrsDetailed(sidecarPath, { signal })
        : await readSessionPrsDetailed(sidecarPath);
    } catch {
      signal?.throwIfAborted();
      result = { status: 'invalid' };
    }
    if (result.status !== 'absent') {
      onObservedFile?.(sessionId);
    }
    if (result.status === 'ok') {
      bySessionId.set(sessionId, {
        ...summary,
        prs: sidecarToPrInfos(result.prs),
      });
    }
    // An unreadable sidecar is UNKNOWN bindings, not an unbind: leave `prs`
    // unset rather than projecting an empty list. The PR-bindings snapshot
    // reads the sidecars itself and reports such a session as partial.
  }
}

function toSummary(
  item: {
    sessionId: string;
    startTime: string;
    mtime: number;
    prompt: string;
    customTitle?: string;
    titleSource?: 'manual' | 'auto';
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
    isArchived?: boolean;
    archivedAt?: string;
  },
  workspaceCwd: string,
): BridgeSessionSummary {
  return {
    sessionId: item.sessionId,
    // Report the owning registered workspace rather than the transcript's
    // recorded `cwd`: worktree sessions record their checkout path, which is
    // not a registered workspace and is rejected by session load/restore.
    workspaceCwd,
    createdAt: item.startTime,
    updatedAt: new Date(item.mtime).toISOString(),
    displayName: item.customTitle || item.prompt,
    ...(item.customTitle && item.titleSource
      ? { titleSource: item.titleSource }
      : {}),
    ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
    ...(item.sourceType ? { sourceType: item.sourceType } : {}),
    ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {}),
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: item.isArchived === true,
    ...(item.archivedAt !== undefined ? { archivedAt: item.archivedAt } : {}),
  };
}

/**
 * Merges a live session's summary onto its persisted counterpart for a session
 * that exists in both. The persisted record owns identity/immutable facts
 * (`parentSessionId` lineage) while the live entry owns volatile state
 * (`clientCount`, `hasActivePrompt`, a fresher `displayName`). `updatedAt`
 * is the one field neither side owns outright: the later valid value wins.
 * `createdAt` takes the earlier valid value, because the persisted anchor is
 * the first transcript record and a session's first turn writes it after the
 * bridge registered the session.
 * Shared by all three list paths (default, organized, metadata-filtered) so the merge
 * rule lives in one place.
 */
function mergeLiveSessionSummary(
  existing: BridgeSessionSummary,
  live: BridgeSessionSummary,
): BridgeSessionSummary {
  const merged: BridgeSessionSummary = {
    ...existing,
    ...live,
    createdAt: earlierCreationTimestamp(live.createdAt, existing.createdAt),
    displayName: live.displayName ?? existing.displayName,
    // Immutable lineage; the persisted transcript is authoritative, and a live
    // entry only carries it when spawned this run.
    parentSessionId: existing.parentSessionId ?? live.parentSessionId,
    // Stack metadata is durable on the worktree sidecar; the live entry only
    // carries it for a session spawned this run.
    dependsOnSessionIds:
      existing.dependsOnSessionIds ?? live.dependsOnSessionIds,
    sourceType: existing.sourceType ?? live.sourceType,
    sourceId:
      existing.sourceType !== undefined ? existing.sourceId : live.sourceId,
    updatedAt: laterActivityTimestamp(live.updatedAt, existing.updatedAt),
    recencyAt: laterActivityTimestamp(live.recencyAt, existing.recencyAt),
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    isArchived: false,
  };
  if (live.worktree) {
    // Snapshot lifecycle changes are owned by the sidecar, not a live
    // summary that may predate its removal or restoration.
    const worktree = { ...live.worktree };
    delete worktree.worktreeRemoved;
    delete worktree.canRestore;
    const removed = existing.worktree?.worktreeRemoved;
    if (removed) {
      merged.worktree = {
        ...worktree,
        worktreeRemoved: removed,
        ...(existing.worktree?.canRestore !== undefined
          ? { canRestore: existing.worktree.canRestore }
          : {}),
      };
    } else {
      merged.worktree = worktree;
    }
    // Both surfaces publish the dependency list, so the durable owner picked
    // above has to win on the nested copy too. Otherwise one row can name two
    // different upstreams and a consumer reading `worktree` renders a link the
    // sidecar says was cleared.
    if (merged.dependsOnSessionIds !== undefined) {
      merged.worktree = {
        ...merged.worktree,
        dependsOnSessionIds: merged.dependsOnSessionIds,
      };
    }
  }
  // Work in flight supersedes the persisted cut-off evidence: the running
  // turn owns the transcript tail now, so a fresh catalog read of a running
  // session must not carry the continuation hint.
  if (hasActiveSessionWork(merged)) {
    delete merged.needsContinuation;
  }
  // The live entry only knows PR bindings from this daemon lifetime while the
  // sidecar-enriched persisted summary holds the full history. The sidecar is
  // the append-only binding-time record (last = latest — the order the badge
  // renders by), so it supplies the merged order; the live entry overlays
  // fresher volatile data onto it. Positional concatenation (persisted-only
  // before live) breaks that order whenever a persisted-only binding is
  // NEWER than a live one — exactly what a shell-hook write lands after a
  // GitDialog bind. For `state` and `activity` the sidecar wins: the refresh
  // timer rewrites both there, while the live entry is frozen at bind-time.
  if (existing.prs || live.prs) {
    merged.prs = mergeSummaryPrs(existing.prs, live.prs);
  }
  // The live entry is authoritative for its artifact count (the spread above
  // already overlays a non-zero one). When it omits the field — count zero —
  // a stale sidecar-derived count from the persisted summary must not survive.
  // The exception is a pending restore: the entry is live but its store is
  // not hydrated yet, so the omission is unknown, not zero, and the
  // sidecar-enriched count stays until the restore settles.
  if (live.artifactCount === undefined && live.artifactCountPending !== true) {
    delete merged.artifactCount;
  }
  return merged;
}

function sidecarToPrInfos(sidecar: readonly SessionPr[]): SessionPrInfo[] {
  return sidecar.map(toSessionPrInfo);
}

/**
 * Merges persisted (sidecar-enriched) PR bindings with a live entry's for
 * summary rendering. The sidecar is the append-only binding-time record
 * (last = latest — the order the badge renders by), so it supplies the
 * merged order; the live entry overlays fresher volatile data onto it.
 * Positional concatenation (persisted-only before live) breaks that order
 * whenever a persisted-only binding is NEWER than a live one — exactly what
 * a shell-hook write lands after a GitDialog bind. For `state`, `issues` and
 * `activity` the persisted sidecar wins: the refresh timer rewrites them there, while
 * the live entry is frozen at bind-time — and only for the same PR (same
 * canonical url), whose live spelling (a query, a trailing slash) is kept
 * unless an explicit dependency edge is published: the wire guard rejects a
 * non-canonical URL beside an edge, so the sidecar's canonical URL replaces
 * it in that case. A same-numbered entry at a DIFFERENT canonical url is another PR: the
 * sidecar-only writers (the shell hook, backfill) re-bind without touching
 * the live entry, so the persisted binding wins wholesale and no stale live
 * field survives; when a hand-edited sidecar holds two same-numbered
 * entries, the live binding attaches to the url-matched one. A binding
 * present only in the live entry was either bound this daemon lifetime and
 * has not landed in the sidecar yet (the newest binding), or was EVICTED
 * from the sidecar once it overflowed; eviction only happens at the cap, so
 * below it a live-only entry is genuinely the newest and at the cap it must
 * not be re-appended as the session's latest.
 */
function mergeSummaryPrs(
  persistedPrs: readonly SessionPrInfo[] | undefined,
  livePrs: readonly SessionPrInfo[] | undefined,
): SessionPrInfo[] {
  const live = livePrs ?? [];
  const persisted = persistedPrs ?? [];
  const liveByNumber = new Map(live.map((l) => [l.number, l]));
  const persistedNumbers = new Set(persisted.map((p) => p.number));
  const consumedLive = new Set<number>();
  const ordered: SessionPrInfo[] = [];
  for (const p of persisted) {
    const liveEntry = liveByNumber.get(p.number);
    if (!liveEntry) {
      ordered.push(p);
      continue;
    }
    const samePr =
      canonicalSessionPrUrl(p.url) === canonicalSessionPrUrl(liveEntry.url);
    // Matched by url, not a number-keyed map: a hand-edited sidecar can
    // hold two same-numbered entries, and the live binding must attach to
    // its own entry, not whichever one comes last.
    const matchedTwinExists = persisted.some(
      (q) =>
        q.number === p.number &&
        canonicalSessionPrUrl(q.url) === canonicalSessionPrUrl(liveEntry.url),
    );
    if (!samePr && matchedTwinExists) continue;
    if (consumedLive.has(p.number)) continue;
    consumedLive.add(p.number);
    if (samePr) {
      const liveBase = { ...liveEntry };
      delete liveBase.dependsOnPrs;
      delete liveBase.dependsOnPrsUpdatedAt;
      const effectiveSource =
        p.source !== undefined &&
        sessionPrSourceAuthority(p.source) >
          sessionPrSourceAuthority(liveEntry.source)
          ? p.source
          : liveEntry.source;
      const deliveryEligible =
        (effectiveSource === 'create' || effectiveSource === 'worktree') &&
        liveEntry.role !== 'review' &&
        liveEntry.role !== 'verify';
      const includeDependencies =
        p.dependsOnPrs !== undefined && deliveryEligible;
      ordered.push({
        ...liveBase,
        ...(includeDependencies
          ? {
              dependsOnPrs: p.dependsOnPrs,
              // The wire guard requires the canonical pull URL beside an
              // edge; a non-canonical live spelling would drop the binding.
              url: p.url,
              source: effectiveSource,
            }
          : {}),
        ...(deliveryEligible && p.dependsOnPrsUpdatedAt
          ? {
              dependsOnPrsUpdatedAt: p.dependsOnPrsUpdatedAt,
              source: effectiveSource,
            }
          : {}),
        ...(p.state ? { state: p.state } : {}),
        ...(p.activity ? { activity: p.activity } : {}),
        ...(p.issues ? { issues: p.issues } : {}),
        // Daemon-derived like activity and issues: the sweep writes them
        // to the sidecar only, so a live binding that never carried them
        // must still publish what the sweep learned.
        ...(p.headRefName ? { headRefName: p.headRefName } : {}),
        ...(p.baseRefName ? { baseRefName: p.baseRefName } : {}),
      });
    } else {
      ordered.push(p);
    }
  }
  for (const liveEntry of live) {
    // Gate on the PERSISTED size: eviction only happens at the cap, so
    // below it a live-only entry is genuinely the newest binding and must
    // not be dropped once the running total fills up — the final slice
    // keeps the newest and evicts the oldest persisted instead.
    if (
      !persistedNumbers.has(liveEntry.number) &&
      persisted.length < SESSION_PR_LIST_LIMIT
    ) {
      ordered.push(liveEntry);
    }
  }
  return ordered.slice(-SESSION_PR_LIST_LIMIT);
}

/**
 * Builds the first-page insertion for a session that is live but has no
 * persisted record yet. The bind route persists the PR sidecar before the
 * session's first flush, so best-effort read it: the row then renders the
 * sidecar's refreshed `state` instead of the live entry's bind-time
 * snapshot, matching {@link mergeLiveSessionSummary}.
 */
async function liveOnlySummary(
  live: BridgeSessionSummary,
  sessionService: SessionService,
  signal?: AbortSignal,
): Promise<BridgeSessionSummary> {
  const summary: BridgeSessionSummary = {
    ...live,
    createdAt: live.createdAt,
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    isArchived: false,
  };
  let result: Awaited<ReturnType<typeof readSessionPrsDetailed>>;
  try {
    const sidecarPath = sessionService.getPrSessionPathForArchiveState(
      live.sessionId,
      'active',
    );
    result = signal
      ? await readSessionPrsDetailed(sidecarPath, { signal })
      : await readSessionPrsDetailed(sidecarPath);
  } catch {
    signal?.throwIfAborted();
    result = { status: 'invalid' };
  }
  if (result.status === 'ok') {
    summary.prs = mergeSummaryPrs(sidecarToPrInfos(result.prs), live.prs);
  }
  // Invalid: unknown bindings, not an unbind; the live entry's own bindings
  // (if any) survive via the spread above.
  return summary;
}

function clonePersistedSummary(
  session: Readonly<BridgeSessionSummary>,
): BridgeSessionSummary {
  const clone: BridgeSessionSummary = {
    ...session,
    ...(session.worktree ? { worktree: { ...session.worktree } } : {}),
  };
  carryPendingWorktreeMarkerPath(clone, session);
  return clone;
}

async function enrichSingleRowSidecars(
  session: Readonly<BridgeSessionSummary>,
  service: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal | undefined,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
  sharedGetRuntimeRoots?: (() => Promise<readonly string[]>) | null,
  sidecarMask?: number,
  observedMaskOut?: { mask: number },
): Promise<BridgeSessionSummary> {
  signal?.throwIfAborted();
  const checkLedger =
    sidecarMask === undefined ||
    (sidecarMask & CATALOG_SIDECAR_BIT_LEDGER) !== 0;
  const checkWorktree =
    sharedGetRuntimeRoots !== null &&
    (session.worktree !== undefined ||
      sidecarMask === undefined ||
      (sidecarMask & CATALOG_SIDECAR_BIT_WORKTREE) !== 0);
  const checkPr =
    sidecarMask === undefined || (sidecarMask & CATALOG_SIDECAR_BIT_PR) !== 0;
  const checkArtifacts =
    sidecarMask === undefined ||
    (sidecarMask & CATALOG_SIDECAR_BIT_ARTIFACTS) !== 0;
  const checkGoal =
    sidecarMask === undefined || (sidecarMask & CATALOG_SIDECAR_BIT_GOAL) !== 0;

  if (
    !checkLedger &&
    !checkWorktree &&
    !checkPr &&
    !checkArtifacts &&
    !checkGoal
  ) {
    return { ...session };
  }

  const continuationRows = checkLedger
    ? new Map([[session.sessionId, { ...session }]])
    : undefined;
  const worktreeRows = checkWorktree
    ? new Map([[session.sessionId, { ...session }]])
    : undefined;
  const prRows = checkPr
    ? new Map([[session.sessionId, { ...session }]])
    : undefined;
  const artifactRows = checkArtifacts
    ? new Map([[session.sessionId, { ...session }]])
    : undefined;
  const goalRows = checkGoal
    ? new Map([[session.sessionId, { ...session }]])
    : undefined;

  let observedMask = 0;
  const markBit = (bit: number) =>
    observedMaskOut
      ? () => {
          observedMask |= bit;
        }
      : undefined;
  const tasks: Array<Promise<void>> = [];
  for (const [rows, enrich, bit] of [
    [continuationRows, enrichPromptContinuation, CATALOG_SIDECAR_BIT_LEDGER],
    [prRows, enrichPrSidecars, CATALOG_SIDECAR_BIT_PR],
    [artifactRows, enrichArtifactSummaries, CATALOG_SIDECAR_BIT_ARTIFACTS],
    [goalRows, enrichGoalSidecars, CATALOG_SIDECAR_BIT_GOAL],
  ] as const) {
    if (rows) {
      tasks.push(enrich(rows, service, archiveState, signal, markBit(bit)));
    }
  }
  if (worktreeRows && sharedGetRuntimeRoots !== null) {
    tasks.push(
      enrichWorktreeSidecars(
        worktreeRows,
        service,
        archiveState,
        signal,
        isSessionRetirementFenced,
        sharedGetRuntimeRoots,
        markBit(CATALOG_SIDECAR_BIT_WORKTREE),
      ),
    );
  }
  await Promise.all(tasks);
  signal?.throwIfAborted();
  if (observedMaskOut !== undefined && sidecarMask === undefined) {
    observedMaskOut.mask = observedMask;
  }
  const merged: BridgeSessionSummary = { ...session };
  const worktreeRow = worktreeRows?.get(session.sessionId);
  const continuation = continuationRows?.get(session.sessionId);
  if (continuation?.needsContinuation !== undefined) {
    merged.needsContinuation = continuation.needsContinuation;
  }
  if (worktreeRows) {
    const worktree = worktreeRow;
    if (worktree?.worktree !== undefined) {
      merged.worktree = worktree.worktree;
    } else {
      delete merged.worktree;
    }
    // The stack link is lifted beside the binding, so it has to cross the
    // same copy-back boundary or the enrichment silently loses it.
    if (worktree?.dependsOnSessionIds !== undefined) {
      merged.dependsOnSessionIds = worktree.dependsOnSessionIds;
    } else {
      delete merged.dependsOnSessionIds;
    }
  }
  carryPendingWorktreeMarkerPath(merged, worktreeRow, session);
  const pr = prRows?.get(session.sessionId);
  if (pr?.prs !== undefined) {
    merged.prs = pr.prs;
  }
  const artifact = artifactRows?.get(session.sessionId);
  if (artifact?.artifactCount !== undefined) {
    merged.artifactCount = artifact.artifactCount;
  }
  const goal = goalRows?.get(session.sessionId);
  if (goal?.goal !== undefined) {
    merged.goal = goal.goal;
  }
  return merged;
}

async function enrichPersistedSummariesSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  service: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
  sharedGetRuntimeRoots?: (() => Promise<readonly string[]>) | null,
): Promise<void> {
  const entries = [...bySessionId.entries()];
  if (entries.length === 0) return;
  const getRuntimeRoots =
    sharedGetRuntimeRoots === undefined
      ? createRuntimeRootsLoader(service)
      : sharedGetRuntimeRoots;
  await runWithConcurrency(
    entries,
    PAGE_SIDECAR_CONCURRENCY,
    async ([sessionId, summary]) => {
      const enriched = await enrichSingleRowSidecars(
        summary,
        service,
        archiveState,
        signal,
        isSessionRetirementFenced,
        getRuntimeRoots,
      );
      bySessionId.set(sessionId, enriched);
    },
    { signal },
  );
}

function readPersistedSidecars(
  session: Readonly<BridgeSessionSummary>,
  service: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal | undefined,
  revalidateWorktree: boolean,
  isWatcherHealthy: () => boolean,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
  sharedGetRuntimeRoots?: () => Promise<readonly string[]>,
): Promise<BridgeSessionSummary> {
  signal?.throwIfAborted();
  const cachedLoad = persistedSidecarLoads.get(session);
  // Healthy watchers evict exact dirty rows; without one, only an in-flight
  // load may be shared and every settled sidecar projection is read through.
  const watcherHealthy = isWatcherHealthy();
  const sidecarExpired =
    cachedLoad !== undefined &&
    cachedLoad.settled &&
    (!watcherHealthy ||
      cachedLoad.completedAt === undefined ||
      Date.now() - cachedLoad.completedAt >= WATCHED_PERSISTED_SIDECAR_TTL_MS);
  let load = sidecarExpired ? undefined : cachedLoad;
  // A load created or still pending for this call already read the sidecar
  // in this request; revalidating it again would double every page read.
  const revalidateCachedWorktree =
    revalidateWorktree &&
    !sidecarExpired &&
    cachedLoad !== undefined &&
    !cachedLoad.controller.signal.aborted &&
    cachedLoad.settled;
  if (!load || load.controller.signal.aborted) {
    const controller = new AbortController();
    // A silently missed create must still be discovered by the 15s watchdog.
    if (sidecarExpired) persistedSidecarMasks.delete(session);
    const maskEpochBefore = sidecarMaskDirtyEpoch;
    let observedMask: number | undefined;
    const previousSummary =
      cachedLoad?.settled && !cachedLoad.controller.signal.aborted
        ? cachedLoad.promise.catch(() => undefined)
        : undefined;
    const read = async () => {
      const previous = previousSummary ? await previousSummary : undefined;
      // Only a removed binding is carried forward. Seeding a live projection
      // would take the anti-tear branch in enrichWorktreeSidecars and freeze
      // the coordinates this very revalidation just refreshed.
      const seeded =
        previous?.worktree?.worktreeRemoved !== undefined &&
        session.worktree === undefined
          ? {
              ...session,
              worktree: { ...previous.worktree },
              ...(previous.dependsOnSessionIds !== undefined
                ? { dependsOnSessionIds: previous.dependsOnSessionIds }
                : {}),
            }
          : session;
      const activeMask = isWatcherHealthy()
        ? persistedSidecarMasks.get(session)
        : undefined;
      const maskOut =
        activeMask === undefined && sidecarMaskEligibleSessions.has(session)
          ? { mask: 0 }
          : undefined;
      const enriched = await enrichSingleRowSidecars(
        seeded,
        service,
        archiveState,
        controller.signal,
        isSessionRetirementFenced,
        sharedGetRuntimeRoots,
        activeMask,
        maskOut,
      );
      if (maskOut !== undefined) {
        observedMask = maskOut.mask;
      }
      return enriched;
    };
    const started: PersistedSidecarLoad = {
      controller,
      waiterCount: 0,
      settled: false,
      promise: Promise.resolve()
        .then(read)
        .then((result) => {
          started.completedAt = Date.now();
          if (
            observedMask !== undefined &&
            isWatcherHealthy() &&
            persistedSidecarLoads.get(session) === started &&
            sidecarMaskDirtyEpoch === maskEpochBefore
          ) {
            persistedSidecarMasks.set(session, observedMask);
          }
          return result;
        })
        .catch((error: unknown) => {
          if (persistedSidecarLoads.get(session) === started) {
            persistedSidecarLoads.delete(session);
          }
          throw error;
        })
        .finally(() => {
          started.settled = true;
        }),
    };
    persistedSidecarLoads.set(session, started);
    load = started;
  }
  const metadataLoad = load;
  return waitForSessionListLoad(metadataLoad, signal).then(async (cached) => {
    // A fresh scan and its joiners already share this validated projection.
    if (!revalidateCachedWorktree) {
      return clonePersistedSummary(cached);
    }
    if (cached.worktree === undefined && isWatcherHealthy()) {
      const liveMask = persistedSidecarMasks.get(session);
      if (
        liveMask !== undefined &&
        (liveMask & CATALOG_SIDECAR_BIT_WORKTREE) === 0
      ) {
        return clonePersistedSummary(cached);
      }
    }
    let worktreeLoad = metadataLoad.worktreeLoad;
    if (
      !worktreeLoad ||
      worktreeLoad.settled ||
      worktreeLoad.controller.signal.aborted
    ) {
      // Removal and restoration can change while metadata is cached. Share
      // only the pending read; a later view validates the sidecar again.
      const controller = new AbortController();
      const started: SessionListLoad<BridgeSessionSummary> = {
        controller,
        waiterCount: 0,
        settled: false,
        promise: Promise.resolve()
          .then(async () => {
            controller.signal.throwIfAborted();
            const rows = new Map([
              [session.sessionId, clonePersistedSummary(cached)],
            ]);
            await enrichWorktreeSidecars(
              rows,
              service,
              archiveState,
              controller.signal,
              isSessionRetirementFenced,
              sharedGetRuntimeRoots,
            );
            controller.signal.throwIfAborted();
            return rows.get(session.sessionId)!;
          })
          .catch((error: unknown) => {
            if (metadataLoad.worktreeLoad === started) {
              delete metadataLoad.worktreeLoad;
            }
            throw error;
          })
          .finally(() => {
            started.settled = true;
          }),
      };
      worktreeLoad = started;
      metadataLoad.worktreeLoad = started;
    }
    return waitForSessionListLoad(worktreeLoad, signal).then(
      clonePersistedSummary,
    );
  });
}

async function enrichCatalogPage(
  page: BridgeSessionSummary[],
  persistedById: ReadonlyMap<string, Readonly<BridgeSessionSummary>>,
  liveRows: readonly BridgeSessionSummary[],
  service: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal | undefined,
  revalidateWorktree: boolean,
  isWatcherHealthy: () => boolean,
  bridge: AcpSessionBridge | undefined,
  verifiedPersistedSidecars?: ReadonlyMap<string, PersistedRowSidecarSnapshot>,
  onPersistedSidecarsObserved?: (
    rows: ReadonlyMap<string, PersistedRowSidecarSnapshot>,
  ) => void,
): Promise<void> {
  const selectedIds = new Set(page.map((session) => session.sessionId));
  const detailsById = new Map<string, BridgeSessionSummary>();
  const observedSidecars =
    onPersistedSidecarsObserved !== undefined
      ? new Map<string, PersistedRowSidecarSnapshot>()
      : undefined;
  const getRuntimeRoots = createRuntimeRootsLoader(service);
  const persistedTargets: Array<{
    sessionId: string;
    stored: Readonly<BridgeSessionSummary>;
    fenced: boolean;
  }> = [];
  for (const { sessionId } of page) {
    const stored = persistedById.get(sessionId);
    if (!stored) continue;
    const fenced = Boolean(
      bridge && isBridgeSessionRetirementFenced(bridge, sessionId),
    );
    const verified = bridge
      ? verifiedPersistedSidecars?.get(sessionId)
      : undefined;
    if (
      verified !== undefined &&
      Boolean(verified.worktreeRestoreFenced) === fenced
    ) {
      detailsById.set(
        sessionId,
        applyVerifiedSidecarSnapshot(clonePersistedSummary(stored), verified),
      );
      observedSidecars?.set(sessionId, verified);
      continue;
    }
    persistedTargets.push({ sessionId, stored, fenced });
  }
  if (persistedTargets.length > 0) {
    await runWithConcurrency(
      persistedTargets,
      PAGE_SIDECAR_CONCURRENCY,
      async ({ sessionId, stored, fenced }) => {
        if (!bridge) {
          detailsById.set(
            sessionId,
            await enrichSingleRowSidecars(
              stored,
              service,
              archiveState,
              signal,
              undefined,
              null,
            ),
          );
          return;
        }
        const enriched = clonePersistedSummary(
          await readPersistedSidecars(
            stored,
            service,
            archiveState,
            signal,
            revalidateWorktree,
            isWatcherHealthy,
            (id) => isBridgeSessionRetirementFenced(bridge, id),
            getRuntimeRoots,
          ),
        );
        detailsById.set(sessionId, enriched);
        observedSidecars?.set(
          sessionId,
          extractPersistedSidecarSnapshot(enriched, fenced),
        );
      },
      { signal },
    );
  }
  if (observedSidecars !== undefined) {
    onPersistedSidecarsObserved?.(observedSidecars);
  }
  // Replay live merges on the enriched rows. The selected summaries keep
  // their organization, sort keys, and cursor identity.
  const liveOnlyTargets: BridgeSessionSummary[] = [];
  for (const live of liveRows) {
    signal?.throwIfAborted();
    if (!selectedIds.has(live.sessionId)) continue;
    const stored = detailsById.get(live.sessionId);
    if (stored) {
      detailsById.set(live.sessionId, mergeLiveSessionSummary(stored, live));
    } else {
      liveOnlyTargets.push(live);
    }
  }
  if (liveOnlyTargets.length > 0) {
    await runWithConcurrency(
      liveOnlyTargets,
      PAGE_SIDECAR_CONCURRENCY,
      async (live) => {
        detailsById.set(
          live.sessionId,
          await liveOnlySummary(live, service, signal),
        );
      },
      { signal },
    );
  }
  signal?.throwIfAborted();
  for (const session of page) {
    const details = detailsById.get(session.sessionId);
    if (!details) continue;
    if (details.worktree !== undefined) session.worktree = details.worktree;
    if (details.dependsOnSessionIds !== undefined)
      session.dependsOnSessionIds = details.dependsOnSessionIds;
    if (details.prs !== undefined) session.prs = details.prs;
    if (details.artifactCount !== undefined)
      session.artifactCount = details.artifactCount;
    if (details.goal !== undefined) session.goal = details.goal;
    if (details.needsContinuation !== undefined)
      session.needsContinuation = details.needsContinuation;
  }
}

const INCREMENTAL_REFRESH_CONCURRENCY = 8;
const INCREMENTAL_BINARY_INSERT_MAX = 16;
const snapshotNonCanonicalFileNameToId = new WeakMap<
  PersistedSessionListSnapshot,
  Map<string, string>
>();

function compareStorageMeta(
  a: PersistedSessionStorageMeta,
  b: PersistedSessionStorageMeta,
): number {
  return compareSessionStorageOrder(
    { mtime: a.mtimeMs, name: a.fileName },
    { mtime: b.mtimeMs, name: b.fileName },
  );
}

function getNonCanonicalFileNameToId(
  snapshot: PersistedSessionListSnapshot,
): Map<string, string> {
  const existing = snapshotNonCanonicalFileNameToId.get(snapshot);
  if (existing !== undefined) return existing;
  const built = new Map<string, string>();
  if (snapshot.storageMetaById !== undefined) {
    for (const [id, meta] of snapshot.storageMetaById) {
      if (meta.fileName !== `${id}.jsonl`) {
        built.set(meta.fileName, id);
      }
    }
  }
  snapshotNonCanonicalFileNameToId.set(snapshot, built);
  return built;
}

function findExistingIdByFileName(
  storageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
  nonCanonicalByFileName: ReadonlyMap<string, string>,
  fileId: string,
): string | undefined {
  const targetFileName = `${fileId}.jsonl`;
  const direct = storageMetaById.get(fileId);
  if (direct !== undefined && direct.fileName === targetFileName) {
    return fileId;
  }
  return nonCanonicalByFileName.get(targetFileName);
}

function sortSessionsByStorageMeta<T extends Readonly<BridgeSessionSummary>>(
  sessions: T[],
  storageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
): T[] {
  return sessions.sort((a, b) => {
    const metaA = storageMetaById.get(a.sessionId);
    const metaB = storageMetaById.get(b.sessionId);
    if (metaA && metaB) return compareStorageMeta(metaA, metaB);
    return 0;
  });
}

function ensureSessionsSortedByStorageMeta<
  T extends Readonly<BridgeSessionSummary>,
>(
  sessions: T[],
  storageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
): T[] {
  for (let i = 1; i < sessions.length; i += 1) {
    const prevMeta = storageMetaById.get(sessions[i - 1]!.sessionId);
    const currMeta = storageMetaById.get(sessions[i]!.sessionId);
    if (prevMeta && currMeta && compareStorageMeta(prevMeta, currMeta) > 0) {
      return sortSessionsByStorageMeta(sessions, storageMetaById);
    }
  }
  return sessions;
}

function findStorageInsertIndex(
  sessions: ReadonlyArray<Readonly<BridgeSessionSummary>>,
  storageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
  targetMeta: PersistedSessionStorageMeta,
): number {
  let lo = 0;
  let hi = sessions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midMeta = storageMetaById.get(sessions[mid]!.sessionId);
    if (midMeta && compareStorageMeta(midMeta, targetMeta) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function findSessionIndexByStorageMeta(
  sessions: ReadonlyArray<Readonly<BridgeSessionSummary>>,
  storageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
  sessionId: string,
  meta: PersistedSessionStorageMeta | undefined,
): number {
  if (meta !== undefined) {
    let idx = findStorageInsertIndex(sessions, storageMetaById, meta);
    while (idx < sessions.length) {
      const candidate = sessions[idx]!;
      if (candidate.sessionId === sessionId) return idx;
      const candidateMeta = storageMetaById.get(candidate.sessionId);
      if (!candidateMeta || compareStorageMeta(candidateMeta, meta) !== 0) {
        break;
      }
      idx += 1;
    }
  }
  return sessions.findIndex((session) => session.sessionId === sessionId);
}

function buildIncrementallyUpdatedSessions(
  currentSessions: ReadonlyArray<Readonly<BridgeSessionSummary>>,
  currentStorageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
  nextSummaryById: ReadonlyMap<string, Readonly<BridgeSessionSummary>>,
  nextStorageMetaById: ReadonlyMap<string, PersistedSessionStorageMeta>,
  removedIds: ReadonlySet<string>,
  inserted: ReadonlyArray<{
    summary: Readonly<BridgeSessionSummary>;
    meta: PersistedSessionStorageMeta;
  }>,
): ReadonlyArray<Readonly<BridgeSessionSummary>> {
  if (inserted.length > INCREMENTAL_BINARY_INSERT_MAX) {
    return sortSessionsByStorageMeta(
      [...nextSummaryById.values()],
      nextStorageMetaById,
    );
  }

  // Hot path: a single existing session updated in place (e.g. an active
  // session appending a line to its transcript).
  if (removedIds.size === 1 && inserted.length === 1) {
    const [removedId] = removedIds;
    const item = inserted[0]!;
    const oldIdx = findSessionIndexByStorageMeta(
      currentSessions,
      currentStorageMetaById,
      removedId!,
      currentStorageMetaById.get(removedId!),
    );
    if (oldIdx !== -1) {
      const prevMeta =
        oldIdx > 0
          ? nextStorageMetaById.get(currentSessions[oldIdx - 1]!.sessionId)
          : undefined;
      const nextMeta =
        oldIdx + 1 < currentSessions.length
          ? nextStorageMetaById.get(currentSessions[oldIdx + 1]!.sessionId)
          : undefined;
      const afterPrev =
        prevMeta === undefined || compareStorageMeta(prevMeta, item.meta) <= 0;
      const beforeNext =
        nextMeta === undefined || compareStorageMeta(item.meta, nextMeta) <= 0;
      const nextSessions = currentSessions.slice();
      if (afterPrev && beforeNext) {
        nextSessions[oldIdx] = item.summary;
        return nextSessions;
      }
      nextSessions.splice(oldIdx, 1);
      const insertIdx = findStorageInsertIndex(
        nextSessions,
        nextStorageMetaById,
        item.meta,
      );
      nextSessions.splice(insertIdx, 0, item.summary);
      return nextSessions;
    }
  }

  let nextSessions: Array<Readonly<BridgeSessionSummary>>;
  if (removedIds.size === 0) {
    nextSessions = currentSessions.slice();
  } else if (removedIds.size === 1) {
    const [removedId] = removedIds;
    const oldIdx = findSessionIndexByStorageMeta(
      currentSessions,
      currentStorageMetaById,
      removedId!,
      currentStorageMetaById.get(removedId!),
    );
    nextSessions = currentSessions.slice();
    if (oldIdx !== -1) {
      nextSessions.splice(oldIdx, 1);
    }
  } else {
    nextSessions = [];
    for (const session of currentSessions) {
      if (!removedIds.has(session.sessionId)) {
        nextSessions.push(session);
      }
    }
  }

  for (const item of inserted) {
    const insertIdx = findStorageInsertIndex(
      nextSessions,
      nextStorageMetaById,
      item.meta,
    );
    nextSessions.splice(insertIdx, 0, item.summary);
  }
  return nextSessions;
}

async function refreshPersistedCatalogFiles(
  sessionService: SessionService,
  workspaceCwd: string,
  archiveState: SessionArchiveState,
  filenames: ReadonlySet<string>,
  current: PersistedSessionListSnapshot,
  signal: AbortSignal,
): Promise<PersistedSessionListRefreshResult> {
  if (current.truncated || !current.storageMetaById || !current.summaryById) {
    return undefined;
  }
  if (
    archiveState === 'archived' &&
    [...filenames].some((name) => isArchiveMetadataFilename(name))
  ) {
    // Re-read the full archived snapshot when any archive-meta ledger
    // generation changes so archivedAt updates stay fresh.
    return undefined;
  }

  const currentNonCanonical = getNonCanonicalFileNameToId(current);

  const filenamesByFileId = new Map<string, string[]>();
  for (const name of filenames) {
    const rawId = extractSessionCatalogIdFromFilename(name);
    if (!rawId) {
      // SessionService.listSessions only enumerates SESSION_FILE_PATTERN names;
      // ignore non-session .jsonl/.title.json files without evicting the cache.
      continue;
    }
    let fileId = rawId;
    if (name.endsWith('.title.json')) {
      const ownerMeta = current.storageMetaById.get(rawId);
      if (ownerMeta?.fileName.endsWith('.jsonl')) {
        fileId = ownerMeta.fileName.slice(0, -'.jsonl'.length);
      }
    }
    const list = filenamesByFileId.get(fileId);
    if (list) list.push(name);
    else filenamesByFileId.set(fileId, [name]);
  }
  if (filenamesByFileId.size === 0) return current;

  const fileIds = [...filenamesByFileId.keys()];
  const updates = new Map<
    string,
    {
      summary: BridgeSessionSummary;
      meta: PersistedSessionStorageMeta;
      recencyAt?: string;
    } | null
  >();
  const retryFilenames = new Set<string>();
  const archiveMetadata =
    archiveState === 'archived'
      ? await readArchiveMetadataMap(
          sessionService.getChatsDirForArchiveState('archived'),
          { signal },
        )
      : undefined;
  let nextIdx = 0;
  const workerCount = Math.min(INCREMENTAL_REFRESH_CONCURRENCY, fileIds.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      // Reuse one 128 KiB scratch buffer per concurrency worker across items.
      const scratchBuffer = Buffer.alloc(CATALOG_HEAD_WINDOW_BUF_SIZE);
      while (nextIdx < fileIds.length) {
        signal.throwIfAborted();
        const fileId = fileIds[nextIdx++]!;
        const item = await sessionService.readCatalogSessionItem(
          fileId,
          archiveState,
          {
            excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
            signal,
            scratchBuffer,
            ...(archiveMetadata !== undefined ? { archiveMetadata } : {}),
          },
        );
        signal.throwIfAborted();
        if (item === undefined) {
          // Transiently unreadable (e.g. EMFILE/EACCES/EIO): preserve any
          // existing row and re-queue the dirty filename(s) for retry.
          for (const rawName of filenamesByFileId.get(fileId) ?? []) {
            retryFilenames.add(rawName);
          }
        } else if (item === null) {
          updates.set(fileId, null);
        } else {
          updates.set(fileId, {
            summary: toSummary(item, workspaceCwd),
            meta: {
              mtimeMs: item.mtime,
              fileName: path.basename(item.filePath),
            },
            ...(item.recencyAt !== undefined
              ? { recencyAt: item.recencyAt }
              : {}),
          });
        }
      }
    }),
  );
  signal.throwIfAborted();

  // If two distinct transcript files declare the exact same sessionId string,
  // fail closed to a full scan so full-scan mtime precedence governs.
  const seenUpdatedIds = new Set<string>();
  for (const update of updates.values()) {
    if (update === null) continue;
    const id = update.summary.sessionId;
    if (seenUpdatedIds.has(id)) return undefined;
    seenUpdatedIds.add(id);
    const existingOwnerMeta = current.storageMetaById.get(id);
    if (
      existingOwnerMeta !== undefined &&
      existingOwnerMeta.fileName !== update.meta.fileName
    ) {
      return undefined;
    }
  }

  let anyVisibleChange = false;
  for (const [fileId, update] of updates) {
    if (
      update !== null ||
      findExistingIdByFileName(
        current.storageMetaById,
        currentNonCanonical,
        fileId,
      ) !== undefined
    ) {
      anyVisibleChange = true;
      break;
    }
  }
  if (!anyVisibleChange) {
    return retryFilenames.size > 0
      ? { snapshot: current, retryFilenames }
      : current;
  }

  const nextSummaryById = new Map<string, Readonly<BridgeSessionSummary>>(
    current.summaryById,
  );
  const nextStorageMetaById = new Map<string, PersistedSessionStorageMeta>(
    current.storageMetaById,
  );
  const nextPromptTimes =
    current.promptTimesBySessionId && current.promptTimesBySessionId.size > 0
      ? new Map<string, PersistedSessionPromptTimeEntry>(
          current.promptTimesBySessionId,
        )
      : new Map<string, PersistedSessionPromptTimeEntry>();
  let hasRefreshedRecency = false;
  for (const update of updates.values()) {
    if (update !== null && update.recencyAt !== undefined) {
      hasRefreshedRecency = true;
      break;
    }
  }
  // When no refreshed item writes a new recencyAt (the hot .jsonl-append path),
  // reuse the mutable recency cache and its in-flight epoch tracker in place so
  // we avoid cloning all N prefilled recency entries while only performing safe
  // dirty evictions. When a refreshed item supplies recencyAt, clone into a
  // private map so `runIncrementalRefresh` can evict any mid-refresh dirty IDs
  // before publishing the new snapshot.
  const nextRecency = hasRefreshedRecency
    ? new Map<string, PersistedSessionRecencyEntry>(current.recencyBySessionId)
    : (current.recencyBySessionId ??
      new Map<string, PersistedSessionRecencyEntry>());
  const nextRecencyInFlight = hasRefreshedRecency
    ? new Map<string, PersistedSessionRecencyInFlight>()
    : (current.recencyInFlight ??
      new Map<string, PersistedSessionRecencyInFlight>());
  const nextNonCanonical = new Map<string, string>(currentNonCanonical);
  const removedIds = new Set<string>();
  const dirtyRecencyLowers = new Set<string>();
  const inserted: Array<{
    summary: Readonly<BridgeSessionSummary>;
    meta: PersistedSessionStorageMeta;
    recencyAt?: string;
  }> = [];
  for (const [fileId, update] of updates) {
    const prevKey = findExistingIdByFileName(
      current.storageMetaById,
      currentNonCanonical,
      fileId,
    );
    if (prevKey !== undefined) {
      removedIds.add(prevKey);
      dirtyRecencyLowers.add(prevKey.toLowerCase());
      const prevMeta = current.storageMetaById.get(prevKey);
      if (prevMeta !== undefined && prevMeta.fileName !== `${prevKey}.jsonl`) {
        nextNonCanonical.delete(prevMeta.fileName);
      }
      nextSummaryById.delete(prevKey);
      nextStorageMetaById.delete(prevKey);
      nextPromptTimes.delete(prevKey);
      sessionService.invalidateLastUserPromptAt(prevKey);
    }
    dirtyRecencyLowers.add(fileId.toLowerCase());
    nextPromptTimes.delete(fileId);
    sessionService.invalidateLastUserPromptAt(fileId);
    if (update !== null) {
      dirtyRecencyLowers.add(update.summary.sessionId.toLowerCase());
      nextSummaryById.set(update.summary.sessionId, update.summary);
      nextStorageMetaById.set(update.summary.sessionId, update.meta);
      if (update.meta.fileName !== `${update.summary.sessionId}.jsonl`) {
        nextNonCanonical.set(update.meta.fileName, update.summary.sessionId);
      }
      nextPromptTimes.delete(update.summary.sessionId);
      sessionService.invalidateLastUserPromptAt(update.summary.sessionId);
      inserted.push({
        summary: update.summary,
        meta: update.meta,
        ...(update.recencyAt !== undefined
          ? { recencyAt: update.recencyAt }
          : {}),
      });
    }
  }
  for (const lower of dirtyRecencyLowers) {
    const inFlight = nextRecencyInFlight.get(lower);
    if (inFlight !== undefined) {
      inFlight.epoch += 1;
    }
  }
  if (nextRecency.size > 0 && dirtyRecencyLowers.size > 0) {
    for (const key of nextRecency.keys()) {
      if (dirtyRecencyLowers.has(key.toLowerCase())) {
        nextRecency.delete(key);
      }
    }
  }
  for (const item of inserted) {
    if (item.recencyAt !== undefined) {
      nextRecency.set(item.summary.sessionId, {
        value: item.recencyAt,
        persisted: true,
      });
    }
  }
  const nextSessions = buildIncrementallyUpdatedSessions(
    current.sessions,
    current.storageMetaById,
    nextSummaryById,
    nextStorageMetaById,
    removedIds,
    inserted,
  );
  const nextSnapshot: PersistedSessionListSnapshot = {
    sessions: nextSessions,
    truncated: false,
    scanPages: current.scanPages,
    catalogReadFallbacks: current.catalogReadFallbacks,
    scanDurationMs: current.scanDurationMs,
    storageMetaById: nextStorageMetaById,
    summaryById: nextSummaryById,
    promptTimesBySessionId: nextPromptTimes,
    recencyBySessionId: nextRecency,
    recencyInFlight: nextRecencyInFlight,
  };
  snapshotNonCanonicalFileNameToId.set(nextSnapshot, nextNonCanonical);
  propagateHarnessStamp(current, nextSnapshot);
  return retryFilenames.size > 0
    ? { snapshot: nextSnapshot, retryFilenames }
    : nextSnapshot;
}

async function loadAllPersistedSummaries(
  sessionService: SessionService,
  workspaceCwd: string,
  archiveState: SessionArchiveState,
  signal: AbortSignal,
): Promise<PersistedSessionListSnapshot> {
  const scanStartedAt = performance.now();
  signal.throwIfAborted();
  const preScanHarnessStamp = await readHarnessProjectDirStamp(
    sessionService.getHarnessDirForArchiveState(archiveState),
    signal,
  );
  signal.throwIfAborted();
  // Organized view needs global pin/group ordering before pagination; v1 keeps
  // the storage API unchanged and performs that merge in memory.
  const sessions: BridgeSessionSummary[] = [];
  const storageMetaById = new Map<string, PersistedSessionStorageMeta>();
  const recencyBySessionId = new Map<string, PersistedSessionRecencyEntry>();
  const nonCanonicalByFileName = new Map<string, string>();
  const retryFilenames = new Set<string>();
  let truncated = false;
  let scanPages = 0;
  let catalogReadFallbacks = 0;
  let cursor: number | string | undefined;
  do {
    scanPages += 1;
    const page = await sessionService.listSessions({
      cursor,
      size: 10_000,
      archiveState,
      signal,
      forCatalog: true,
      includeSidecarMask: true,
      excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
    });
    signal.throwIfAborted();
    catalogReadFallbacks += page.catalogReadFallbacks ?? 0;
    if (page.retryFilenames !== undefined) {
      for (const name of page.retryFilenames) {
        retryFilenames.add(name);
      }
    }
    const remaining = MAX_ORGANIZED_SESSIONS - sessions.length;
    for (const item of page.items.slice(0, remaining)) {
      const summary = toSummary(item, workspaceCwd);
      if (item.sidecarMask !== undefined) {
        persistedSidecarMasks.set(summary, item.sidecarMask);
        sidecarMaskEligibleSessions.add(summary);
      }
      const fileName = path.basename(item.filePath);
      const prevMeta = storageMetaById.get(summary.sessionId);
      if (
        prevMeta !== undefined &&
        prevMeta.fileName !== `${summary.sessionId}.jsonl`
      ) {
        nonCanonicalByFileName.delete(prevMeta.fileName);
      }
      sessions.push(summary);
      storageMetaById.set(summary.sessionId, {
        mtimeMs: item.mtime,
        fileName,
      });
      if (fileName !== `${summary.sessionId}.jsonl`) {
        nonCanonicalByFileName.set(fileName, summary.sessionId);
      }
      // Keep recency in the invalidatable cache map (never on the immutable
      // BridgeSessionSummary) so watcher evictions and downward timestamp
      // updates are never pinned by `laterActivityTimestamp`.
      if (item.recencyAt !== undefined) {
        recencyBySessionId.set(summary.sessionId, {
          value: item.recencyAt,
          persisted: true,
        });
      } else {
        recencyBySessionId.delete(summary.sessionId);
      }
    }
    cursor = page.nextCursor;
    if (page.items.length === 0 && (page.retryFilenames?.length ?? 0) === 0) {
      break;
    }
    if (
      page.items.length > remaining ||
      (sessions.length >= MAX_ORGANIZED_SESSIONS && cursor !== undefined)
    ) {
      writeStderrLine(
        `qwen serve: organized session list truncated at ${MAX_ORGANIZED_SESSIONS} sessions`,
      );
      truncated = true;
      break;
    }
  } while (cursor !== undefined);
  const bySessionId = new Map(
    sessions.map((session) => [session.sessionId, session]),
  );
  const orderedSessions = ensureSessionsSortedByStorageMeta(
    [...bySessionId.values()],
    storageMetaById,
  );
  signal.throwIfAborted();
  const snapshot: PersistedSessionListSnapshot = {
    sessions: orderedSessions,
    truncated,
    scanPages,
    catalogReadFallbacks,
    scanDurationMs: Math.max(0, performance.now() - scanStartedAt),
    storageMetaById,
    summaryById: bySessionId,
    promptTimesBySessionId: new Map<string, PersistedSessionPromptTimeEntry>(),
    recencyBySessionId,
    recencyInFlight: new Map<string, PersistedSessionRecencyInFlight>(),
    ...(retryFilenames.size > 0 ? { retryFilenames } : {}),
  };
  snapshotNonCanonicalFileNameToId.set(snapshot, nonCanonicalByFileName);
  attachHarnessPreScanStamp(snapshot, preScanHarnessStamp);
  return snapshot;
}

async function listAllPersistedSummaries(
  sessionService: SessionService,
  workspaceCwd: string,
  archiveState: SessionArchiveState,
  runtimeBaseDir: string,
  queryKind: 'organized' | 'metadata' | 'default',
  readOptions: ListWorkspaceSessionsReadOptions,
): Promise<CachedCatalogSnapshot> {
  const scope: PersistedSessionListScope = {
    runtimeBaseDir,
    workspaceCwd,
    archiveState,
  };
  const harnessStamp = await prepareHarnessListLookup(
    persistedSessionListCache,
    scope,
    sessionService.getHarnessDirForArchiveState(archiveState),
    readOptions.signal,
  );
  const lookup = await persistedSessionListCache.lookup(
    scope,
    (loadSignal) =>
      loadAllPersistedSummaries(
        sessionService,
        workspaceCwd,
        archiveState,
        loadSignal,
      ),
    {
      signal: readOptions.signal,
      watchDir: sessionService.getChatsDirForArchiveState(archiveState),
      trustHealthyWatcher: true,
      refreshFiles: (filenames, current, refreshSignal) =>
        refreshPersistedCatalogFiles(
          sessionService,
          workspaceCwd,
          archiveState,
          filenames,
          current,
          refreshSignal,
        ),
    },
  );
  const snapshot = await readCatalogSnapshot(
    persistedSessionListCache,
    scope,
    lookup,
    queryKind,
    readOptions,
  );
  commitHarnessSnapshotStamp(scope, snapshot.snapshotRef, harnessStamp);
  return snapshot;
}

const cachedSummaryActivityTimes = new WeakMap<
  BridgeSessionSummary,
  Map<string, number>
>();

function getCachedSummaryActivityTime(
  session: BridgeSessionSummary,
  sortBy?: SessionListSortBy,
): number {
  const cacheKey = sortBy ?? 'updatedAt';
  let bySort = cachedSummaryActivityTimes.get(session);
  if (bySort === undefined) {
    bySort = new Map();
    cachedSummaryActivityTimes.set(session, bySort);
  }
  const existing = bySort.get(cacheKey);
  if (existing !== undefined) return existing;
  const time = getSummaryActivityTime(session, sortBy);
  bySort.set(cacheKey, time);
  return time;
}

const cachedLiveSessionCursorKeys = new WeakMap<
  BridgeSessionSummary,
  Map<string, LiveSessionCursorKey>
>();

function getCachedLiveSessionCursorKey(
  session: BridgeSessionSummary,
  sortBy?: SessionListSortBy,
): LiveSessionCursorKey {
  const cacheKey = sortBy ?? 'updatedAt';
  let bySort = cachedLiveSessionCursorKeys.get(session);
  if (bySort === undefined) {
    bySort = new Map();
    cachedLiveSessionCursorKeys.set(session, bySort);
  }
  const existing = bySort.get(cacheKey);
  if (existing !== undefined) return existing;
  const key =
    sortBy === 'archivedAt' || sortBy === 'alphabetical'
      ? getLiveSessionCursorKey(session, sortBy)
      : {
          activityTime: getCachedSummaryActivityTime(session, sortBy),
          sessionId: session.sessionId,
        };
  bySort.set(cacheKey, key);
  return key;
}

function getOrganizedCursorKeyForRow(
  session: BridgeSessionSummary,
  sortBy?: SessionListSortBy,
): OrganizedCursorKey {
  if (sortBy === 'archivedAt' || sortBy === 'alphabetical') {
    return {
      isPinned: session.isPinned === true,
      ...getCachedLiveSessionCursorKey(session, sortBy),
    };
  }
  return {
    isPinned: session.isPinned === true,
    activityTime: getCachedSummaryActivityTime(session, sortBy),
    sessionId: session.sessionId,
  };
}

function getSummaryActivityTime(
  session: BridgeSessionSummary,
  sortBy?: SessionListSortBy,
): number {
  if (sortBy === 'lastUserPromptAt') {
    const time = Date.parse(session.lastUserPromptAt ?? '');
    return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
  }
  if (sortBy === 'archivedAt') {
    const archived = Date.parse(session.archivedAt ?? '');
    if (Number.isFinite(archived)) return archived;
    const fallback = Date.parse(session.updatedAt ?? session.createdAt);
    return Number.isFinite(fallback) ? fallback : 0;
  }
  if (sortBy === 'alphabetical') {
    return 0;
  }
  const time = Date.parse(session[sortBy ?? 'updatedAt'] ?? session.createdAt);
  return Number.isFinite(time) ? time : 0;
}

function getLiveSessionCursorKey(
  session: BridgeSessionSummary,
  sortBy?: SessionListSortBy,
): LiveSessionCursorKey {
  if (sortBy === 'archivedAt') {
    const archived = Date.parse(session.archivedAt ?? '');
    if (Number.isFinite(archived)) {
      return {
        hasPrimaryTime: true,
        activityTime: archived,
        sessionId: session.sessionId,
      };
    }
    const fallback = Date.parse(session.updatedAt ?? session.createdAt);
    return {
      hasPrimaryTime: false,
      activityTime: Number.isFinite(fallback) ? fallback : 0,
      sessionId: session.sessionId,
    };
  }
  if (sortBy === 'alphabetical') {
    const trimmed = session.displayName?.trim() ?? '';
    return {
      activityTime: 0,
      sessionId: session.sessionId,
      hasTitle: trimmed.length > 0,
      normalizedTitle: trimmed.toLocaleLowerCase('en'),
    };
  }
  return {
    activityTime: getSummaryActivityTime(session, sortBy),
    sessionId: session.sessionId,
  };
}

function compareLiveSessionCursorKeys(
  a: LiveSessionCursorKey,
  b: LiveSessionCursorKey,
  sortBy?: SessionListSortBy,
): number {
  if (sortBy === 'alphabetical') {
    const byHasTitle =
      Number(b.hasTitle === true) - Number(a.hasTitle === true);
    if (byHasTitle !== 0) return byHasTitle;
    const aTitle = a.normalizedTitle ?? '';
    const bTitle = b.normalizedTitle ?? '';
    if (aTitle !== bTitle) {
      const byTitle = aTitle.localeCompare(bTitle, 'en');
      if (byTitle !== 0) return byTitle;
      return aTitle < bTitle ? -1 : 1;
    }
    return a.sessionId.localeCompare(b.sessionId);
  }
  if (sortBy === 'archivedAt') {
    const byPrimary =
      Number(b.hasPrimaryTime === true) - Number(a.hasPrimaryTime === true);
    if (byPrimary !== 0) return byPrimary;
  }
  const byTime = b.activityTime - a.activityTime;
  if (byTime !== 0) return byTime;
  const byHeight = (b.familyHeight ?? 0) - (a.familyHeight ?? 0);
  if (byHeight !== 0) return byHeight;
  return a.sessionId.localeCompare(b.sessionId);
}

function catalogCursorKeys(
  rows: BridgeSessionSummary[],
  options: ListWorkspaceSessionsOptions,
): (row: BridgeSessionSummary) => LiveSessionCursorKey {
  if (options.groupByParent) {
    return familySortKeys(rows, (row) =>
      getSummaryActivityTime(row, options.sortBy),
    );
  }
  if (options.view !== 'organized') {
    return (row) => getLiveSessionCursorKey(row, options.sortBy);
  }
  const keys = new Map(
    rows.map((row) => [
      row.sessionId,
      getLiveSessionCursorKey(row, options.sortBy),
    ]),
  );
  return (row) => keys.get(row.sessionId)!;
}

function compareOrganizedCursorKeys(
  a: OrganizedCursorKey,
  b: OrganizedCursorKey,
  sortBy?: SessionListSortBy,
): number {
  const byPinned = Number(b.isPinned) - Number(a.isPinned);
  if (byPinned !== 0) return byPinned;
  return compareLiveSessionCursorKeys(a, b, sortBy);
}

/**
 * Rebuilds the emitted-identity list an activity cursor carries across a
 * pagination pass. A row's activity key is not stable: a live watermark that
 * leads the transcript mtime evaporates when the live entry retires, and a
 * live-only row gains a persisted key only after its first flush. Either
 * transition can drop a row already emitted on an earlier page back behind
 * the cursor boundary, where the strictly-older key filter would admit it a
 * second time. The cursor therefore names the emitted rows whose keys were
 * live-derived, and the after-cursor filter excludes them for the rest of the
 * pass.
 *
 * The list stays bounded. An identity is dropped once its persisted key alone
 * can no longer pass the key filter (`reenters`). Past
 * MAX_EMITTED_CURSOR_SESSION_IDS the identities with the highest persisted
 * keys are dropped first — they leave the re-admission window soonest — and a
 * dropped identity degrades to an at-most-once duplicate instead of failing
 * the pass.
 */
function nextEmittedSessionIds(options: {
  carried: ReadonlySet<string>;
  page: readonly BridgeSessionSummary[];
  key: (row: BridgeSessionSummary) => LiveSessionCursorKey;
  liveSessionIds: ReadonlySet<string>;
  listedById: ReadonlyMap<string, BridgeSessionSummary>;
  persistedTimeById: ReadonlyMap<string, number>;
  reenters: (row: BridgeSessionSummary, persistedTime: number) => boolean;
}): string[] {
  const candidates = new Set(options.carried);
  for (const row of options.page) {
    // An equal-time parent can also regress if its live child disappears.
    if (
      options.liveSessionIds.has(row.sessionId) ||
      options.key(row).familyHeight
    ) {
      candidates.add(row.sessionId);
    }
  }
  const kept: Array<{ sessionId: string; persistedTime: number }> = [];
  for (const sessionId of candidates) {
    const row = options.listedById.get(sessionId);
    if (!row) {
      // Absent from the filtered collection — but absence can be transient:
      // the persisted snapshot is a short-TTL cache that can predate a
      // live-only row's first flush, group membership can move mid-pass, and
      // the live list can be unavailable. Retain the identity until a
      // persisted floor rules re-admission out; the cap bounds the list.
      kept.push({ sessionId, persistedTime: Number.NEGATIVE_INFINITY });
      continue;
    }
    const persistedTime = options.persistedTimeById.get(sessionId);
    if (persistedTime === undefined) {
      // Live-only: no persisted floor yet, so it can land anywhere once it
      // flushes.
      kept.push({ sessionId, persistedTime: Number.NEGATIVE_INFINITY });
      continue;
    }
    if (options.reenters(row, persistedTime)) {
      kept.push({ sessionId, persistedTime });
    }
  }
  if (kept.length > MAX_EMITTED_CURSOR_SESSION_IDS) {
    kept.sort((a, b) => a.persistedTime - b.persistedTime);
    kept.length = MAX_EMITTED_CURSOR_SESSION_IDS;
  }
  return kept.map((entry) => entry.sessionId);
}

function applyOrganization(
  session: BridgeSessionSummary,
  organization:
    | {
        groupId: string | null;
        color?: SessionGroupPresetColor | null;
        isPinned: boolean;
        pinnedAt?: string;
      }
    | undefined,
): BridgeSessionSummary {
  return {
    ...session,
    groupId: organization?.groupId ?? null,
    color: organization?.color ?? null,
    isPinned: organization?.isPinned === true,
    ...(organization?.pinnedAt !== undefined
      ? { pinnedAt: organization.pinnedAt }
      : {}),
  };
}

interface InternalListWorkspaceSessionsResult {
  result: ListWorkspaceSessionsResult;
  promptTimesBySessionId?: Map<string, PersistedSessionPromptTimeEntry>;
  recencyBySessionId?: Map<string, PersistedSessionRecencyEntry>;
  recencyInFlight?: Map<string, PersistedSessionRecencyInFlight>;
  liveSessionIds?: ReadonlySet<string>;
  liveAuthoritativePromptTimes?: ReadonlyMap<string, string>;
  liveAuthoritativeRecencyTimes?: ReadonlyMap<string, string>;
}

function collectLiveAuthoritativeTimelines(
  liveSessions: readonly BridgeSessionSummary[],
): {
  promptTimes: Map<string, string>;
  recencyTimes: Map<string, string>;
} {
  const promptTimes = new Map<string, string>();
  const recencyTimes = new Map<string, string>();
  for (const live of liveSessions) {
    if (live.lastUserPromptAt !== undefined) {
      promptTimes.set(live.sessionId, live.lastUserPromptAt);
    }
    if (live.recencyAt !== undefined) {
      recencyTimes.set(live.sessionId, live.recencyAt);
    }
  }
  return { promptTimes, recencyTimes };
}

async function listOrganizedWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge | undefined,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions,
  pageSize: number,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<InternalListWorkspaceSessionsResult> {
  const archiveState = options.archiveState ?? 'active';
  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  readOptions.signal?.throwIfAborted();
  const orgSnapshot = await readOrganizationSnapshotWithStamp(
    workspaceCwd,
    readOptions.signal,
    readOptions.prefetchedOrgStamp,
  );
  if (orgSnapshot.readFailed) readOptions.onOrganizationReadFailed?.();
  const { snapshot, settledStamp: settledOrgStamp } = orgSnapshot;
  readOptions.signal?.throwIfAborted();
  const knownGroupIds = new Set(snapshot.groups.map((group) => group.id));
  const group = options.group ?? 'all';
  if (
    group !== 'all' &&
    group !== 'pinned' &&
    group !== 'ungrouped' &&
    !knownGroupIds.has(group)
  ) {
    throw new SessionOrganizationError(
      `Group not found: ${group}`,
      'group_not_found',
      'group',
    );
  }
  const cursor =
    options.cursor !== undefined
      ? parseOrganizedCursor(options.cursor, {
          paginateMerged: readOptions.paginateMerged === true,
          groupByParent: options.groupByParent,
          group,
          sortBy: options.sortBy,
          archiveState,
          sourceType: options.sourceType,
          sourceId: options.sourceId,
          conversationKind: options.conversationKind,
        })
      : undefined;
  const cursorKey = cursor?.last;
  const emittedBeforePage = new Set(cursor?.emitted ?? []);
  const isFirstPage = cursorKey === undefined;
  let liveMergeFailed = false;
  const sortBy = options.sortBy;

  const persisted = await listAllPersistedSummaries(
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions.runtimeBaseDir,
    'organized',
    readOptions,
  );
  readOptions.signal?.throwIfAborted();
  const persistedById: ReadonlyMap<
    string,
    Readonly<BridgeSessionSummary>
  > = persisted.summaryById ??
  new Map(persisted.sessions.map((session) => [session.sessionId, session]));

  const liveSessionIds = new Set<string>();
  const liveRows: BridgeSessionSummary[] = [];
  const liveOverrides = new Map<string, BridgeSessionSummary>();
  if (
    bridge &&
    readOptions.mergeLive !== false &&
    archiveState !== 'archived'
  ) {
    try {
      const liveSessions = bridge.listWorkspaceSessions(workspaceCwd);
      readOptions.onLiveSessionsObserved?.(liveSessions);
      for (const live of liveSessions) {
        liveSessionIds.add(live.sessionId);
        const existing = persistedById.get(live.sessionId);
        const organization = snapshot.sessions.get(live.sessionId);
        if (existing) {
          liveOverrides.set(
            live.sessionId,
            applyOrganization(
              mergeLiveSessionSummary(existing as BridgeSessionSummary, live),
              organization,
            ),
          );
        } else if (
          // Preserve legacy first-page-only insertion unless the caller
          // requests the complete merged catalog or a non-default sort,
          // which can place a live-only row on any page.
          (isFirstPage ||
            readOptions.paginateMerged ||
            options.groupByParent ||
            (sortBy ?? 'updatedAt') !== 'updatedAt') &&
          // `listAllPersistedSummaries` already scanned every persisted
          // session when the scan wasn't truncated, so a `sessionId` missing
          // from `persistedById` is definitively new — no disk re-check
          // needed. Re-checking here raced a session that persists its
          // first write (e.g. a `displayName` update) between the scan
          // above and this point: `existing` stayed undefined but
          // `sessionExists` flipped to true, silently dropping the live
          // session from the response instead of merging it.
          (!persisted.truncated ||
            !(await (readOptions.signal
              ? sessionService.sessionExists(live.sessionId, {
                  signal: readOptions.signal,
                })
              : sessionService.sessionExists(live.sessionId))))
        ) {
          liveOverrides.set(
            live.sessionId,
            applyOrganization({ ...live, isArchived: false }, organization),
          );
        } else {
          continue;
        }
        liveRows.push(live);
      }
    } catch (error) {
      readOptions.signal?.throwIfAborted();
      liveMergeFailed = true;
      writeStderrLine(
        `qwen serve: organized session list live merge failed; using persisted sessions only: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const canUseOrganizedBaseline =
    !options.groupByParent &&
    !persisted.truncated &&
    persisted.persistedVersions !== undefined &&
    settledOrgStamp !== undefined;
  if (canUseOrganizedBaseline) {
    const matchesRow = (
      session: BridgeSessionSummary,
      organization:
        | {
            groupId: string | null;
            color?: SessionGroupPresetColor | null;
            isPinned: boolean;
            pinnedAt?: string;
          }
        | undefined,
    ): boolean => {
      if (isHiddenCatalogSource(session.sourceType)) return false;
      if (!matchesSessionMetadataSource(session, options)) return false;
      if (group === 'all') return true;
      if (group === 'pinned') return organization?.isPinned === true;
      const groupId = organization?.groupId ?? null;
      const color = organization?.color ?? null;
      if (group === 'ungrouped') return groupId == null && color == null;
      return color == null && groupId === group;
    };
    const allowSidecarWrite =
      readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false;
    const versions = persisted.persistedVersions!;
    const baselineKey = JSON.stringify([
      versions.contentVersion,
      versions.sidecarVersion,
      settledOrgStamp,
      group,
      sortBy ?? 'updatedAt',
      options.sourceType ?? '',
      options.sourceId ?? '',
      options.conversationKind ?? '',
      allowSidecarWrite ? 1 : 0,
    ]);
    const {
      page,
      boundary,
      hasMore,
      listedById,
      persistedTimeById,
      liveAuthoritative,
    } = await runBaselineSelection({
      store: persistedOrganizedBaselines,
      baselineKey,
      persisted,
      persistedById,
      liveSessionIds,
      liveRows,
      liveOverrides,
      sortBy,
      cursorKey,
      emittedBeforePage,
      pageSize,
      sessionService,
      workspaceCwd,
      archiveState,
      readOptions,
      preparePersistedRow: (session) => {
        const organization = snapshot.sessions.get(session.sessionId);
        if (!matchesRow(session as BridgeSessionSummary, organization)) {
          return undefined;
        }
        return applyOrganization(clonePersistedSummary(session), organization);
      },
      matchesLiveOverride: (row) =>
        matchesRow(row, {
          groupId: row.groupId ?? null,
          color: row.color ?? null,
          isPinned: row.isPinned === true,
          ...(row.pinnedAt !== undefined ? { pinnedAt: row.pinnedAt } : {}),
        }),
      keyForRow: (row) => getOrganizedCursorKeyForRow(row, sortBy),
      compare: (a, b) => compareOrganizedCursorKeys(a, b, sortBy),
    });
    let nextCursor: string | undefined;
    if (boundary !== undefined && hasMore) {
      const emitted = nextEmittedSessionIds({
        carried: emittedBeforePage,
        page,
        key: (row) => getLiveSessionCursorKey(row, sortBy),
        liveSessionIds,
        listedById,
        persistedTimeById,
        reenters: (row, persistedTime) => {
          const persistedRow = persistedById.get(row.sessionId);
          const persistedKey =
            sortBy === 'archivedAt' || sortBy === 'alphabetical'
              ? persistedRow
                ? getLiveSessionCursorKey(
                    persistedRow as BridgeSessionSummary,
                    sortBy,
                  )
                : undefined
              : { activityTime: persistedTime, sessionId: row.sessionId };
          if (!persistedKey) return true;
          return [true, false].some(
            (isPinned) =>
              compareOrganizedCursorKeys(
                boundary,
                { isPinned, ...persistedKey },
                sortBy,
              ) < 0,
          );
        },
      });
      nextCursor = encodeOrganizedCursor(
        boundary,
        group,
        archiveState,
        readOptions.paginateMerged === true,
        options.sourceType,
        options.sourceId,
        options.conversationKind,
        emitted,
        sortBy,
      );
    }
    await enrichCatalogPage(
      page,
      persistedById,
      liveRows,
      sessionService,
      archiveState,
      readOptions.signal,
      persisted.revalidateWorktree,
      persisted.isWatcherHealthy,
      bridge,
      resolveVerifiedSidecarsForCatalog(
        persisted,
        readOptions.verifiedPersistedSidecarsCandidate,
      ),
      readOptions.onPersistedSidecarsObserved,
    );
    return {
      result: {
        sessions: page,
        ...(readOptions.includeGroups
          ? {
              groups: {
                groups: snapshot.groups.map((g) => ({ ...g })),
                colorOptions: [...GROUP_COLOR_OPTIONS],
              },
            }
          : {}),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
        ...(persisted.truncated ? { truncated: true } : {}),
      },
      promptTimesBySessionId: persisted.promptTimesBySessionId,
      recencyBySessionId: persisted.recencyBySessionId,
      recencyInFlight: persisted.recencyInFlight,
      liveSessionIds,
      liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
      liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
    };
  }

  // Fallback path for groupByParent, truncated workspaces, or unsettled org snapshots.
  const bySessionId = new Map<string, BridgeSessionSummary>();
  for (const session of persisted.sessions) {
    bySessionId.set(
      session.sessionId,
      applyOrganization(
        { ...(session as BridgeSessionSummary) },
        snapshot.sessions.get(session.sessionId),
      ),
    );
  }
  for (const [sessionId, row] of liveOverrides) {
    bySessionId.set(sessionId, row);
  }
  const persistedTimeById = new Map(
    persisted.sessions.map((session) => [
      session.sessionId,
      getSummaryActivityTime(session, sortBy),
    ]),
  );
  const filtered = [...bySessionId.values()].filter((session) => {
    if (isHiddenCatalogSource(session.sourceType)) return false;
    if (!matchesSessionMetadataSource(session, options)) return false;
    if (group === 'all') return true;
    if (group === 'pinned') return session.isPinned === true;
    if (group === 'ungrouped')
      return session.groupId == null && session.color == null;
    return session.color == null && session.groupId === group;
  });
  const liveAuthoritative = collectLiveAuthoritativeTimelines(liveRows);
  readOptions.signal?.throwIfAborted();
  if (options.sortBy === 'lastUserPromptAt') {
    await enrichPromptTimes(
      filtered,
      sessionService,
      archiveState,
      readOptions,
      workspaceCwd,
      readOptions.runtimeBaseDir,
      true,
      persisted.promptTimesBySessionId,
      liveSessionIds,
      liveAuthoritative.promptTimes,
    );
    for (const session of filtered) {
      if (!persistedById.has(session.sessionId)) {
        persistedTimeById.delete(session.sessionId);
        continue;
      }
      const cachedPrompt = persisted.promptTimesBySessionId?.get(
        session.sessionId,
      );
      const parsed = cachedPrompt ? Date.parse(cachedPrompt.value ?? '') : NaN;
      persistedTimeById.set(
        session.sessionId,
        Number.isFinite(parsed)
          ? parsed
          : getSummaryActivityTime(
              persistedById.get(session.sessionId)!,
              options.sortBy,
            ),
      );
    }
  }
  if (options.sortBy === 'recencyAt') {
    const persistedRecency = await enrichRecencyTimes(
      filtered,
      sessionService,
      archiveState,
      readOptions,
      persisted.recencyBySessionId,
      liveSessionIds,
      persisted.recencyInFlight,
      liveAuthoritative.recencyTimes,
    );
    for (const [id, time] of persistedRecency) {
      if (!persistedById.has(id)) continue;
      persistedTimeById.set(id, time);
    }
  }
  const key = catalogCursorKeys(filtered, options);
  const organizedKey = (row: BridgeSessionSummary) => ({
    isPinned: row.isPinned === true,
    ...key(row),
  });
  filtered.sort((a, b) =>
    compareOrganizedCursorKeys(
      organizedKey(a),
      organizedKey(b),
      options.sortBy,
    ),
  );
  readOptions.signal?.throwIfAborted();
  const afterCursor =
    cursorKey === undefined
      ? filtered
      : filtered.filter(
          (session) =>
            // A row already emitted at a live-derived key stays excluded even
            // if its key regressed behind the cursor (live retirement, or a
            // live-only row that persisted mid-pass).
            !emittedBeforePage.has(session.sessionId) &&
            compareOrganizedCursorKeys(
              cursorKey,
              organizedKey(session),
              options.sortBy,
            ) < 0,
        );
  const page = afterCursor.slice(0, pageSize);
  let nextCursor: string | undefined;
  if (page.length < afterCursor.length) {
    const boundary = organizedKey(page[page.length - 1]!);
    const emitted = nextEmittedSessionIds({
      carried: emittedBeforePage,
      page,
      key,
      liveSessionIds,
      listedById: new Map(
        filtered.map((session) => [session.sessionId, session]),
      ),
      persistedTimeById,
      // `isPinned` is re-read from the organization snapshot on every page
      // request, so a pin flip between fetches can move the persisted key
      // across the pinned/unpinned blocks. Keep the identity while the key
      // could re-enter under either state.
      reenters: (row, persistedTime) => {
        const persistedRow = persistedById.get(row.sessionId);
        const persistedKey =
          options.sortBy === 'archivedAt' || options.sortBy === 'alphabetical'
            ? persistedRow
              ? getLiveSessionCursorKey(persistedRow, options.sortBy)
              : undefined
            : { activityTime: persistedTime, sessionId: row.sessionId };
        if (!persistedKey) return true;
        return [true, false].some(
          (isPinned) =>
            compareOrganizedCursorKeys(
              boundary,
              { isPinned, ...persistedKey },
              options.sortBy,
            ) < 0,
        );
      },
    });
    nextCursor = encodeOrganizedCursor(
      boundary,
      group,
      archiveState,
      readOptions.paginateMerged === true,
      options.sourceType,
      options.sourceId,
      options.conversationKind,
      emitted,
      options.sortBy,
    );
  }
  await enrichCatalogPage(
    page,
    persistedById,
    liveRows,
    sessionService,
    archiveState,
    readOptions.signal,
    persisted.revalidateWorktree,
    persisted.isWatcherHealthy,
    bridge,
    resolveVerifiedSidecarsForCatalog(
      persisted,
      readOptions.verifiedPersistedSidecarsCandidate,
    ),
    readOptions.onPersistedSidecarsObserved,
  );
  return {
    result: {
      sessions: page,
      ...(readOptions.includeGroups
        ? {
            groups: {
              groups: snapshot.groups.map((g) => ({ ...g })),
              colorOptions: [...GROUP_COLOR_OPTIONS],
            },
          }
        : {}),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
      ...(persisted.truncated ? { truncated: true } : {}),
    },
    promptTimesBySessionId: persisted.promptTimesBySessionId,
    recencyBySessionId: persisted.recencyBySessionId,
    recencyInFlight: persisted.recencyInFlight,
    liveSessionIds,
    liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
    liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
  };
}

/**
 * Applies persisted metadata filters before pagination so pages are not
 * silently short of matches.
 */
async function listWorkspaceSessionsByMetadataForResponse(
  bridge: AcpSessionBridge | undefined,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions,
  pageSize: number,
  filter: SessionMetadataFilter,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<InternalListWorkspaceSessionsResult> {
  const archiveState = options.archiveState ?? 'active';
  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  const persisted = await listAllPersistedSummaries(
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions.runtimeBaseDir,
    'metadata',
    readOptions,
  );
  readOptions.signal?.throwIfAborted();
  const canonicalizeStandaloneIds =
    filter.conversationKind === 'standalone-top-level';
  const sortBy = options.sortBy;
  const canUseMetadataBaseline =
    !canonicalizeStandaloneIds &&
    !options.groupByParent &&
    !persisted.truncated &&
    !readOptions.referenceSearch &&
    persisted.persistedVersions !== undefined;
  if (canUseMetadataBaseline) {
    const persistedById: ReadonlyMap<
      string,
      Readonly<BridgeSessionSummary>
    > = persisted.summaryById ??
    new Map(persisted.sessions.map((session) => [session.sessionId, session]));
    const liveSessionIds = new Set<string>();
    const liveRows: BridgeSessionSummary[] = [];
    const liveOverrides = new Map<string, BridgeSessionSummary>();
    let liveMergeFailed = false;
    if (
      bridge &&
      readOptions.mergeLive !== false &&
      archiveState !== 'archived'
    ) {
      try {
        const liveSessions = bridge.listWorkspaceSessions(workspaceCwd);
        readOptions.onLiveSessionsObserved?.(liveSessions);
        for (const live of liveSessions) {
          const sessionId = live.sessionId;
          liveSessionIds.add(sessionId);
          const existing = persistedById.get(sessionId);
          if (existing) {
            liveOverrides.set(
              sessionId,
              mergeLiveSessionSummary(existing as BridgeSessionSummary, live),
            );
          } else {
            liveOverrides.set(sessionId, { ...live, isArchived: false });
          }
          liveRows.push(live);
        }
      } catch (error) {
        readOptions.signal?.throwIfAborted();
        liveMergeFailed = true;
        writeStderrLine(
          `qwen serve: session metadata filter live merge failed; using persisted sessions only: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const matchesMetadataFilter = (session: BridgeSessionSummary): boolean =>
      !isHiddenCatalogSource(session.sourceType) &&
      (filter.parentSessionId === undefined ||
        session.parentSessionId === filter.parentSessionId) &&
      matchesSessionMetadataSource(session, filter);
    // Reject a cross-sort cursor before paying for any transcript read.
    const cursor =
      options.cursor !== undefined && options.cursor !== ''
        ? parseMetadataSessionCursor(options.cursor, {
            paginateMerged: readOptions.paginateMerged === true,
            ...filter,
            archiveState,
          })
        : undefined;
    const cursorKey = cursor?.last;
    const emittedBeforePage = new Set(cursor?.emitted ?? []);
    const allowSidecarWrite =
      readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false;
    const versions = persisted.persistedVersions!;
    const baselineKey = JSON.stringify([
      versions.contentVersion,
      versions.sidecarVersion,
      sortBy ?? 'updatedAt',
      filter.parentSessionId ?? '',
      filter.sourceType ?? '',
      filter.sourceId ?? '',
      filter.conversationKind ?? '',
      allowSidecarWrite ? 1 : 0,
    ]);
    const {
      page,
      boundary,
      hasMore,
      listedById,
      persistedTimeById,
      liveAuthoritative,
    } = await runBaselineSelection({
      store: persistedMetadataBaselines,
      baselineKey,
      persisted,
      persistedById,
      liveSessionIds,
      liveRows,
      liveOverrides,
      sortBy,
      cursorKey,
      emittedBeforePage,
      pageSize,
      sessionService,
      workspaceCwd,
      archiveState,
      readOptions,
      preparePersistedRow: (session) =>
        matchesMetadataFilter(session as BridgeSessionSummary)
          ? clonePersistedSummary(session)
          : undefined,
      matchesLiveOverride: matchesMetadataFilter,
      keyForRow: (row) => getCachedLiveSessionCursorKey(row, sortBy),
      compare: (a, b) => compareLiveSessionCursorKeys(a, b, sortBy),
    });
    let nextCursor: string | undefined;
    if (boundary !== undefined && hasMore) {
      const emitted = nextEmittedSessionIds({
        carried: emittedBeforePage,
        page,
        key: (row) => getLiveSessionCursorKey(row, sortBy),
        liveSessionIds,
        listedById,
        persistedTimeById,
        reenters: (row, persistedTime) => {
          const persistedRow = persistedById.get(row.sessionId);
          const persistedKey =
            sortBy === 'archivedAt' || sortBy === 'alphabetical'
              ? persistedRow
                ? getLiveSessionCursorKey(
                    persistedRow as BridgeSessionSummary,
                    sortBy,
                  )
                : undefined
              : { activityTime: persistedTime, sessionId: row.sessionId };
          if (!persistedKey) return true;
          return (
            compareLiveSessionCursorKeys(boundary, persistedKey, sortBy) < 0
          );
        },
      });
      nextCursor = encodeMetadataSessionCursor(
        boundary,
        filter,
        archiveState,
        readOptions.paginateMerged === true,
        emitted,
      );
    }
    await enrichCatalogPage(
      page,
      persistedById,
      liveRows,
      sessionService,
      archiveState,
      readOptions.signal,
      persisted.revalidateWorktree,
      persisted.isWatcherHealthy,
      bridge,
      resolveVerifiedSidecarsForCatalog(
        persisted,
        readOptions.verifiedPersistedSidecarsCandidate,
      ),
      readOptions.onPersistedSidecarsObserved,
    );
    return {
      result: {
        sessions: page,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
        ...(persisted.truncated ? { truncated: true } : {}),
      },
      promptTimesBySessionId: persisted.promptTimesBySessionId,
      recencyBySessionId: persisted.recencyBySessionId,
      recencyInFlight: persisted.recencyInFlight,
      liveSessionIds,
      liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
      liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
    };
  }
  const bySessionId = new Map<string, BridgeSessionSummary>();
  const conflictedStandaloneIds = new Set<string>();
  const persistedById = new Map<string, Readonly<BridgeSessionSummary>>();
  const persistedTimeById = new Map<string, number>();
  for (const session of persisted.sessions) {
    let sessionId = session.sessionId;
    if (canonicalizeStandaloneIds) {
      const parsed = parseCallerSuppliedSessionId(sessionId);
      if (parsed.kind !== 'valid') continue;
      sessionId = parsed.sessionId;
      if (conflictedStandaloneIds.has(sessionId)) continue;
      if (bySessionId.has(sessionId)) {
        bySessionId.delete(sessionId);
        persistedById.delete(sessionId);
        persistedTimeById.delete(sessionId);
        conflictedStandaloneIds.add(sessionId);
        continue;
      }
    }
    persistedById.set(sessionId, session);
    bySessionId.set(sessionId, {
      ...session,
      sessionId,
    });
    persistedTimeById.set(
      sessionId,
      getSummaryActivityTime(session, options.sortBy),
    );
  }
  // Activity floors: the key a row falls back to once its live entry is gone.
  const liveSessionIds = new Set<string>();
  const liveRows: BridgeSessionSummary[] = [];

  let liveMergeFailed = false;
  if (
    bridge &&
    readOptions.mergeLive !== false &&
    archiveState !== 'archived'
  ) {
    try {
      const liveSessions = bridge.listWorkspaceSessions(workspaceCwd);
      readOptions.onLiveSessionsObserved?.(liveSessions);
      for (const live of liveSessions) {
        let sessionId = live.sessionId;
        if (canonicalizeStandaloneIds) {
          const parsed = parseCallerSuppliedSessionId(sessionId);
          if (
            parsed.kind !== 'valid' ||
            conflictedStandaloneIds.has(parsed.sessionId)
          ) {
            continue;
          }
          sessionId = parsed.sessionId;
        }
        const canonicalLive =
          sessionId === live.sessionId ? live : { ...live, sessionId };
        liveSessionIds.add(sessionId);
        const existing = bySessionId.get(sessionId);
        if (existing) {
          bySessionId.set(
            sessionId,
            mergeLiveSessionSummary(existing, canonicalLive),
          );
        } else if (
          // See the matching comment in
          // `listOrganizedWorkspaceSessionsForResponse`: an untruncated scan
          // already covers every persisted session, so skip the racy
          // re-check when nothing was truncated.
          !persisted.truncated ||
          !(await (readOptions.signal
            ? sessionService.sessionExists(sessionId, {
                signal: readOptions.signal,
              })
            : sessionService.sessionExists(sessionId)))
        ) {
          bySessionId.set(sessionId, { ...canonicalLive, isArchived: false });
        } else {
          continue;
        }
        liveRows.push(canonicalLive);
      }
    } catch (error) {
      readOptions.signal?.throwIfAborted();
      liveMergeFailed = true;
      writeStderrLine(
        `qwen serve: session metadata filter live merge failed; using persisted sessions only: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const reference = readOptions.referenceSearch;
  if (reference && !options.cursor) {
    for (const id of bySessionId.keys())
      reference.sessionIds.add(id.toLowerCase());
  }
  const matches = [...bySessionId.values()].filter(
    (session) =>
      (!reference ||
        session.displayName?.toLowerCase().includes(reference.needle) ||
        session.sessionId.toLowerCase().includes(reference.needle)) &&
      !isHiddenCatalogSource(session.sourceType) &&
      (filter.parentSessionId === undefined ||
        session.parentSessionId === filter.parentSessionId) &&
      matchesSessionMetadataSource(session, filter),
  );
  readOptions.signal?.throwIfAborted();
  // Reject a cross-sort cursor before paying for any transcript read.
  const cursor =
    options.cursor !== undefined && options.cursor !== ''
      ? parseMetadataSessionCursor(options.cursor, {
          paginateMerged: readOptions.paginateMerged === true,
          groupByParent: options.groupByParent,
          ...filter,
          archiveState,
        })
      : undefined;
  const liveAuthoritative = collectLiveAuthoritativeTimelines(liveRows);
  if (options.sortBy === 'lastUserPromptAt') {
    await enrichPromptTimes(
      matches,
      sessionService,
      archiveState,
      readOptions,
      workspaceCwd,
      readOptions.runtimeBaseDir,
      true,
      persisted.promptTimesBySessionId,
      liveSessionIds,
      liveAuthoritative.promptTimes,
    );
    for (const session of matches) {
      if (!persistedById.has(session.sessionId)) {
        persistedTimeById.delete(session.sessionId);
        continue;
      }
      const cachedPrompt = persisted.promptTimesBySessionId?.get(
        session.sessionId,
      );
      const parsed = cachedPrompt ? Date.parse(cachedPrompt.value ?? '') : NaN;
      persistedTimeById.set(
        session.sessionId,
        Number.isFinite(parsed)
          ? parsed
          : getSummaryActivityTime(
              persistedById.get(session.sessionId)!,
              options.sortBy,
            ),
      );
    }
  }
  if (options.sortBy === 'recencyAt') {
    const persistedRecency = await enrichRecencyTimes(
      matches,
      sessionService,
      archiveState,
      readOptions,
      persisted.recencyBySessionId,
      liveSessionIds,
      persisted.recencyInFlight,
      liveAuthoritative.recencyTimes,
    );
    for (const [id, time] of persistedRecency) {
      if (!persistedById.has(id)) continue;
      persistedTimeById.set(id, time);
    }
  }
  const key = catalogCursorKeys(matches, options);
  matches.sort((a, b) =>
    compareLiveSessionCursorKeys(key(a), key(b), options.sortBy),
  );
  const cursorKey = cursor?.last;
  const emittedBeforePage = new Set(cursor?.emitted ?? []);
  const afterCursor =
    cursorKey === undefined
      ? matches
      : matches.filter(
          (session) =>
            // See the organized path: exclude rows already emitted at a
            // live-derived key whose key regressed behind the cursor.
            !emittedBeforePage.has(session.sessionId) &&
            compareLiveSessionCursorKeys(
              cursorKey,
              key(session),
              options.sortBy,
            ) < 0,
        );
  const page = afterCursor.slice(0, pageSize);
  let nextCursor: string | undefined;
  if (page.length < afterCursor.length) {
    const boundary = key(page[page.length - 1]!);
    const emitted = nextEmittedSessionIds({
      carried: emittedBeforePage,
      page,
      key,
      liveSessionIds,
      listedById: new Map(
        matches.map((session) => [session.sessionId, session]),
      ),
      persistedTimeById,
      reenters: (row, persistedTime) => {
        const persistedRow = persistedById.get(row.sessionId);
        const persistedKey =
          options.sortBy === 'archivedAt' || options.sortBy === 'alphabetical'
            ? persistedRow
              ? getLiveSessionCursorKey(persistedRow, options.sortBy)
              : undefined
            : { activityTime: persistedTime, sessionId: row.sessionId };
        if (!persistedKey) return true;
        return (
          compareLiveSessionCursorKeys(boundary, persistedKey, options.sortBy) <
          0
        );
      },
    });
    nextCursor = encodeMetadataSessionCursor(
      boundary,
      filter,
      archiveState,
      readOptions.paginateMerged === true,
      emitted,
    );
  }
  await enrichCatalogPage(
    page,
    persistedById,
    liveRows,
    sessionService,
    archiveState,
    readOptions.signal,
    persisted.revalidateWorktree,
    persisted.isWatcherHealthy,
    bridge,
    resolveVerifiedSidecarsForCatalog(
      persisted,
      readOptions.verifiedPersistedSidecarsCandidate,
    ),
    readOptions.onPersistedSidecarsObserved,
  );
  return {
    result: {
      sessions: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
      ...(persisted.truncated ? { truncated: true } : {}),
    },
    promptTimesBySessionId: persisted.promptTimesBySessionId,
    recencyBySessionId: persisted.recencyBySessionId,
    recencyInFlight: persisted.recencyInFlight,
    liveSessionIds,
    liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
    liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
  };
}

function waitForQuestionTime(
  promise: Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

export async function listWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge | undefined,
  workspaceCwd: string,
  options?: ListWorkspaceSessionsOptions,
  readOptions: ListWorkspaceSessionsReadOptions = {},
): Promise<ListWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const archiveState = options?.archiveState ?? 'active';
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  const listed = await Storage.runWithResolvedRuntimeBaseDir(
    runtimeBaseDir,
    () =>
      listWorkspaceSessionsForResponseInRuntime(bridge, workspaceCwd, options, {
        referenceSearch: readOptions.referenceSearch,
        includeSession: readOptions.includeSession,
        ...(readOptions.mergeLive !== undefined
          ? { mergeLive: readOptions.mergeLive }
          : {}),
        ...(readOptions.allowSidecarWrite !== undefined
          ? { allowSidecarWrite: readOptions.allowSidecarWrite }
          : {}),
        ...(readOptions.paginateMerged !== undefined
          ? { paginateMerged: readOptions.paginateMerged }
          : {}),
        ...(readOptions.includeGroups !== undefined
          ? { includeGroups: readOptions.includeGroups }
          : {}),
        ...(readOptions.worktreeRoot !== undefined
          ? { worktreeRoot: readOptions.worktreeRoot }
          : {}),
        ...(readOptions.signal !== undefined
          ? { signal: readOptions.signal }
          : {}),
        ...(readOptions.onLiveSessionsObserved !== undefined
          ? { onLiveSessionsObserved: readOptions.onLiveSessionsObserved }
          : {}),
        ...(readOptions.onCatalogVersionsObserved !== undefined
          ? {
              onCatalogVersionsObserved: readOptions.onCatalogVersionsObserved,
            }
          : {}),
        ...(readOptions.prefetchedOrgStamp !== undefined
          ? {
              prefetchedOrgStamp: readOptions.prefetchedOrgStamp,
            }
          : {}),
        ...(readOptions.verifiedPersistedSidecarsCandidate !== undefined
          ? {
              verifiedPersistedSidecarsCandidate:
                readOptions.verifiedPersistedSidecarsCandidate,
            }
          : {}),
        ...(readOptions.onPersistedSidecarsObserved !== undefined
          ? {
              onPersistedSidecarsObserved:
                readOptions.onPersistedSidecarsObserved,
            }
          : {}),
        onOrganizationReadFailed: readOptions.onOrganizationReadFailed,
        runtimeBaseDir,
      }),
  );
  const {
    result,
    promptTimesBySessionId,
    recencyBySessionId,
    recencyInFlight,
    liveSessionIds,
    liveAuthoritativePromptTimes,
    liveAuthoritativeRecencyTimes,
  } = listed;
  readOptions.signal?.throwIfAborted();
  if (options?.sortBy !== 'lastUserPromptAt') {
    await enrichPromptTimes(
      result.sessions,
      new SessionService(workspaceCwd, {
        runtimeBaseDir,
        ...(readOptions.worktreeRoot !== undefined
          ? { worktreeRoot: readOptions.worktreeRoot }
          : {}),
      }),
      archiveState,
      readOptions,
      workspaceCwd,
      runtimeBaseDir,
      false,
      promptTimesBySessionId,
      liveSessionIds,
      liveAuthoritativePromptTimes,
    );
  }
  if (options?.sortBy !== 'recencyAt') {
    await enrichRecencyTimes(
      result.sessions,
      () =>
        new SessionService(workspaceCwd, {
          runtimeBaseDir,
          ...(readOptions.worktreeRoot !== undefined
            ? { worktreeRoot: readOptions.worktreeRoot }
            : {}),
        }),
      archiveState,
      readOptions,
      recencyBySessionId,
      liveSessionIds,
      recencyInFlight,
      liveAuthoritativeRecencyTimes,
    );
  }
  if (
    bridge &&
    archiveState === 'active' &&
    readOptions.mergeLive !== false &&
    !result.liveMergeFailed
  ) {
    // A prompt can start and write its admission while the page is enriched.
    for (const session of result.sessions) {
      if (!session.needsContinuation) continue;
      try {
        const live = bridge.getSessionSummary(session.sessionId);
        if (live.workspaceCwd === workspaceCwd && hasActiveSessionWork(live)) {
          delete session.needsContinuation;
          // This late read changed the body after the live snapshot. Even a
          // second fingerprint could miss work that has already finished.
          readOptions.onCatalogVersionsObserved?.(undefined);
        }
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
    }
  }
  await markPendingTaskSessions(
    result.sessions,
    workspaceCwd,
    runtimeBaseDir,
    () => readOptions.onCatalogVersionsObserved?.(undefined),
    readOptions.verifiedPendingTaskState,
    readOptions.onPendingTaskSessionsObserved,
  );
  return result;
}

async function enrichRecencyTimes(
  sessions: BridgeSessionSummary[],
  service: SessionService | (() => SessionService),
  archiveState: SessionArchiveState,
  readOptions: Pick<
    ListWorkspaceSessionsReadOptions,
    'signal' | 'mergeLive' | 'allowSidecarWrite'
  >,
  recencyCache?: Map<string, PersistedSessionRecencyEntry>,
  liveSessionIds?: ReadonlySet<string>,
  recencyInFlight?: Map<string, PersistedSessionRecencyInFlight>,
  liveAuthoritativeRecencyTimes?: ReadonlyMap<string, string>,
): Promise<Map<string, number>> {
  readOptions.signal?.throwIfAborted();
  const persistedTimes = new Map<string, number>();
  const allowSidecarWrite =
    readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false;
  const applyPersisted = (
    session: BridgeSessionSummary,
    persisted: string | undefined,
  ) => {
    persisted ??= session.createdAt;
    persistedTimes.set(session.sessionId, Date.parse(persisted) || 0);
    session.recencyAt = laterActivityTimestamp(session.recencyAt, persisted);
  };
  const toResolve: BridgeSessionSummary[] = [];
  for (const session of sessions) {
    const liveAuthoritative = liveAuthoritativeRecencyTimes?.get(
      session.sessionId,
    );
    if (liveAuthoritative !== undefined) {
      const cachedPersisted = recencyCache?.get(session.sessionId)?.value;
      const floor = cachedPersisted ?? session.createdAt;
      persistedTimes.set(session.sessionId, Date.parse(floor) || 0);
      session.recencyAt = laterActivityTimestamp(
        laterActivityTimestamp(session.recencyAt, liveAuthoritative),
        cachedPersisted,
      );
      continue;
    }
    if (recencyCache !== undefined && !liveSessionIds?.has(session.sessionId)) {
      const cached = recencyCache.get(session.sessionId);
      if (cached !== undefined && (!allowSidecarWrite || cached.persisted)) {
        applyPersisted(session, cached.value);
        continue;
      }
    }
    toResolve.push(session);
  }
  if (toResolve.length === 0) return persistedTimes;
  const resolvedService = typeof service === 'function' ? service() : service;
  await runWithConcurrency(
    toResolve,
    RECENCY_ENRICH_CONCURRENCY,
    async (session) => {
      let persisted: string | undefined;
      let sidecarWriteObserved = false;
      let sidecarReadObserved = false;
      let sidecarUnreadableObserved = false;
      let transientReadErrorObserved = false;
      const cacheable =
        recencyCache !== undefined && !liveSessionIds?.has(session.sessionId);
      const inFlightKey =
        cacheable && recencyInFlight !== undefined
          ? session.sessionId.toLowerCase()
          : undefined;
      let inFlightState: PersistedSessionRecencyInFlight | undefined;
      let epochBefore = 0;
      if (inFlightKey !== undefined && recencyInFlight !== undefined) {
        inFlightState = recencyInFlight.get(inFlightKey);
        if (inFlightState === undefined) {
          inFlightState = { count: 0, epoch: 0 };
          recencyInFlight.set(inFlightKey, inFlightState);
        }
        inFlightState.count += 1;
        epochBefore = inFlightState.epoch;
      }
      try {
        persisted = await waitForQuestionTime(
          resolvedService.getSessionRecencyAt(session.sessionId, archiveState, {
            allowSidecarWrite,
            ...(readOptions.signal ? { signal: readOptions.signal } : {}),
            ...(cacheable
              ? {
                  onSidecarRead: () => {
                    sidecarReadObserved = true;
                  },
                  onSidecarUnreadable: () => {
                    sidecarUnreadableObserved = true;
                  },
                  onTransientReadError: () => {
                    transientReadErrorObserved = true;
                  },
                }
              : {}),
            ...(cacheable && allowSidecarWrite
              ? {
                  onSidecarWrite: () => {
                    sidecarWriteObserved = true;
                  },
                }
              : {}),
          }),
          readOptions.signal,
        );
        readOptions.signal?.throwIfAborted();
        const authoritative =
          sidecarWriteObserved ||
          sidecarReadObserved ||
          sidecarUnreadableObserved;
        if (
          cacheable &&
          persisted !== undefined &&
          (authoritative ||
            (!allowSidecarWrite && !transientReadErrorObserved)) &&
          (inFlightState === undefined || inFlightState.epoch === epochBefore)
        ) {
          recencyCache.set(session.sessionId, {
            value: persisted,
            persisted: authoritative,
            ...(sidecarWriteObserved
              ? { ignoreSidecarEchoUntil: Date.now() + 500 }
              : {}),
          });
        }
      } catch {
        readOptions.signal?.throwIfAborted();
      } finally {
        if (
          inFlightKey !== undefined &&
          inFlightState !== undefined &&
          recencyInFlight !== undefined
        ) {
          inFlightState.count -= 1;
          if (inFlightState.count === 0) {
            recencyInFlight.delete(inFlightKey);
          }
        }
      }
      applyPersisted(session, persisted);
    },
    { signal: readOptions.signal },
  );
  return persistedTimes;
}

async function enrichPromptTimes(
  sessions: BridgeSessionSummary[],
  service: SessionService,
  archiveState: SessionArchiveState,
  readOptions: Pick<
    ListWorkspaceSessionsReadOptions,
    'signal' | 'mergeLive' | 'allowSidecarWrite'
  >,
  workspaceCwd: string,
  runtimeBaseDir: string,
  preferCache = false,
  promptTimeCache?: Map<string, PersistedSessionPromptTimeEntry>,
  liveSessionIds?: ReadonlySet<string>,
  liveAuthoritativePromptTimes?: ReadonlyMap<string, string>,
): Promise<void> {
  const allowSidecarWrite =
    readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false;
  const toResolve: BridgeSessionSummary[] = [];
  for (const session of sessions) {
    const liveAuthoritative = liveAuthoritativePromptTimes?.get(
      session.sessionId,
    );
    if (liveAuthoritative !== undefined) {
      session.lastUserPromptAt = liveAuthoritative;
      continue;
    }
    if (
      promptTimeCache !== undefined &&
      !liveSessionIds?.has(session.sessionId)
    ) {
      const cached = promptTimeCache.get(session.sessionId);
      if (cached !== undefined && (!allowSidecarWrite || cached.persisted)) {
        session.lastUserPromptAt = cached.value;
        continue;
      }
    }
    toResolve.push(session);
  }
  if (toResolve.length === 0) return;
  const flightScopeKey = buildPromptTimeFlightScope(
    runtimeBaseDir,
    workspaceCwd,
    archiveState,
  );
  const batchCandidatesToCollect =
    toResolve.length > 1
      ? toResolve.filter(
          (session) =>
            !hasActivePromptTimeFlight(
              flightScopeKey,
              session.sessionId,
              allowSidecarWrite,
              preferCache,
              promptTimeCache,
            ),
        )
      : [];
  const batch =
    batchCandidatesToCollect.length > 1
      ? startPromptTimeScanBatch(
          await collectPromptTimeScanBatchCandidates(
            batchCandidatesToCollect.map((session) => session.sessionId),
            (sessionId) =>
              service.resolveColdPromptTimeScanCandidate(
                sessionId,
                archiveState,
                {
                  ...(preferCache ? { preferCache: true } : {}),
                  ...(readOptions.signal ? { signal: readOptions.signal } : {}),
                },
              ),
            { signal: readOptions.signal },
          ),
          {
            ...service.getPromptTimeScanLimits(),
            ...(readOptions.signal ? { signal: readOptions.signal } : {}),
          },
        )
      : undefined;
  readOptions.signal?.throwIfAborted();
  const resolveAll = () =>
    runWithConcurrency(
      toResolve,
      PROMPT_TIME_ENRICH_CONCURRENCY,
      async (session) => {
        try {
          const { value: resolved, stale } = await runPromptTimeSingleFlight(
            flightScopeKey,
            session.sessionId,
            allowSidecarWrite,
            preferCache,
            readOptions.signal,
            (flightSignal) => {
              const flightReadOptions =
                preferCache || readOptions.signal || !allowSidecarWrite
                  ? {
                      ...(preferCache ? { preferCache: true } : {}),
                      ...(readOptions.signal ? { signal: flightSignal } : {}),
                      ...(!allowSidecarWrite
                        ? { allowSidecarWrite: false }
                        : {}),
                    }
                  : undefined;
              return waitForQuestionTime(
                flightReadOptions
                  ? service.getLastUserPromptAt(
                      session.sessionId,
                      archiveState,
                      flightReadOptions,
                    )
                  : service.getLastUserPromptAt(
                      session.sessionId,
                      archiveState,
                    ),
                flightSignal,
              );
            },
            promptTimeCache,
          );
          session.lastUserPromptAt = resolved;
          if (
            !stale &&
            promptTimeCache !== undefined &&
            !liveSessionIds?.has(session.sessionId)
          ) {
            promptTimeCache.set(session.sessionId, {
              value: resolved,
              persisted: allowSidecarWrite,
              ...(allowSidecarWrite
                ? { ignoreSidecarEchoUntil: Date.now() + 500 }
                : {}),
            });
          }
        } catch {
          // One unreadable transcript must not fail the page; abort still wins.
          readOptions.signal?.throwIfAborted();
          session.lastUserPromptAt = undefined;
        }
      },
      { signal: readOptions.signal },
    );
  if (!batch) {
    await resolveAll();
    return;
  }
  try {
    await runWithPromptTimeScanBatch(batch.lookup, resolveAll);
  } finally {
    batch.dispose();
  }
}

async function listWorkspaceSessionsForResponseInRuntime(
  bridge: AcpSessionBridge | undefined,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions | undefined,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<InternalListWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const rawSize = options?.size;
  const requestedSize =
    typeof rawSize === 'number' && Number.isSafeInteger(rawSize)
      ? rawSize
      : DEFAULT_SESSION_PAGE_SIZE;
  const pageSize = Math.min(Math.max(requestedSize, 1), MAX_SESSION_PAGE_SIZE);

  if (
    options?.groupByParent &&
    (options.archiveState === 'archived' ||
      options.sortBy === 'createdAt' ||
      options.sortBy === 'alphabetical' ||
      options.sortBy === 'archivedAt')
  ) {
    options = { ...options, groupByParent: false };
  }
  if (options?.view === 'organized') {
    return listOrganizedWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      pageSize,
      readOptions,
    );
  }

  if (
    readOptions.paginateMerged ||
    readOptions.referenceSearch !== undefined ||
    options?.groupByParent ||
    (options?.sortBy ?? 'updatedAt') !== 'updatedAt' ||
    options?.parentSessionId !== undefined ||
    options?.sourceType !== undefined ||
    options?.conversationKind !== undefined
  ) {
    return listWorkspaceSessionsByMetadataForResponse(
      bridge,
      workspaceCwd,
      options ?? {},
      pageSize,
      {
        ...(options?.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
        ...(options?.parentSessionId !== undefined
          ? { parentSessionId: options.parentSessionId }
          : {}),
        ...(options?.sourceType !== undefined
          ? { sourceType: options.sourceType }
          : {}),
        ...(options?.sourceId !== undefined
          ? { sourceId: options.sourceId }
          : {}),
        ...(options?.conversationKind !== undefined
          ? { conversationKind: options.conversationKind }
          : {}),
      },
      readOptions,
    );
  }

  let persistedCursor: number | string | undefined;
  if (options?.cursor != null) {
    persistedCursor = parseSessionCursor(options.cursor);
  }
  const isFirstPage = persistedCursor === undefined;

  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  const archiveState = options?.archiveState ?? 'active';
  const cachedCatalog = await listAllPersistedSummaries(
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions.runtimeBaseDir,
    'default',
    readOptions,
  );
  readOptions.signal?.throwIfAborted();

  if (!cachedCatalog.truncated && cachedCatalog.storageMetaById !== undefined) {
    const storageMetaById = cachedCatalog.storageMetaById;
    const persistedById =
      cachedCatalog.summaryById ??
      new Map(cachedCatalog.sessions.map((s) => [s.sessionId, s]));
    const bound =
      persistedCursor !== undefined
        ? parseStorageCursorBound(persistedCursor)
        : undefined;
    // Both `loadAllPersistedSummaries` and `refreshPersistedCatalogFiles` keep
    // `sessions` strictly ordered by `compareStorageMeta`.
    const ordered = cachedCatalog.sessions;
    const afterCursor =
      bound === undefined
        ? ordered
        : ordered.filter((session) => {
            const meta = storageMetaById.get(session.sessionId);
            return meta
              ? isAfterSessionCursor(
                  { mtime: meta.mtimeMs, name: meta.fileName },
                  bound,
                )
              : false;
          });
    const pageRows = afterCursor
      .slice(0, pageSize)
      .map((session) => clonePersistedSummary(session));
    let nextCursor: string | undefined;
    if (afterCursor.length > pageSize && pageRows.length > 0) {
      const lastMeta = storageMetaById.get(
        pageRows[pageRows.length - 1]!.sessionId,
      );
      if (lastMeta) {
        nextCursor = formatSessionCursor(lastMeta.mtimeMs, lastMeta.fileName);
      }
    }

    if (
      !bridge ||
      archiveState === 'archived' ||
      readOptions.mergeLive === false
    ) {
      await enrichCatalogPage(
        pageRows,
        persistedById,
        [],
        sessionService,
        archiveState,
        readOptions.signal,
        cachedCatalog.revalidateWorktree,
        cachedCatalog.isWatcherHealthy,
        bridge,
        resolveVerifiedSidecarsForCatalog(
          cachedCatalog,
          readOptions.verifiedPersistedSidecarsCandidate,
        ),
        readOptions.onPersistedSidecarsObserved,
      );
      return {
        result: { sessions: pageRows, nextCursor },
        promptTimesBySessionId: cachedCatalog.promptTimesBySessionId,
        recencyBySessionId: cachedCatalog.recencyBySessionId,
        recencyInFlight: cachedCatalog.recencyInFlight,
      };
    }

    const rawLiveSessions = bridge.listWorkspaceSessions(workspaceCwd);
    readOptions.onLiveSessionsObserved?.(rawLiveSessions);
    const liveSessions = rawLiveSessions.filter(
      (session) => !isHiddenCatalogSource(session.sourceType),
    );
    const liveById = new Map(liveSessions.map((s) => [s.sessionId, s]));
    const liveSessionIds = new Set(liveById.keys());
    const liveAuthoritative = collectLiveAuthoritativeTimelines(liveSessions);
    const mergedPage: BridgeSessionSummary[] = pageRows.map((row) => {
      const live = liveById.get(row.sessionId);
      return live ? mergeLiveSessionSummary(row, live) : row;
    });
    const pageIds = new Set(pageRows.map((s) => s.sessionId));
    for (const live of liveSessions) {
      if (
        !pageIds.has(live.sessionId) &&
        isFirstPage &&
        !persistedById.has(live.sessionId)
      ) {
        mergedPage.push({ ...live, isArchived: false });
      }
    }
    await enrichCatalogPage(
      mergedPage,
      persistedById,
      liveSessions,
      sessionService,
      archiveState,
      readOptions.signal,
      cachedCatalog.revalidateWorktree,
      cachedCatalog.isWatcherHealthy,
      bridge,
      resolveVerifiedSidecarsForCatalog(
        cachedCatalog,
        readOptions.verifiedPersistedSidecarsCandidate,
      ),
      readOptions.onPersistedSidecarsObserved,
    );
    mergedPage.sort((a, b) => {
      const aTime = Date.parse(a.updatedAt ?? a.createdAt);
      const bTime = Date.parse(b.updatedAt ?? b.createdAt);
      return bTime - aTime;
    });
    readOptions.signal?.throwIfAborted();
    return {
      result: { sessions: mergedPage, nextCursor },
      promptTimesBySessionId: cachedCatalog.promptTimesBySessionId,
      recencyBySessionId: cachedCatalog.recencyBySessionId,
      recencyInFlight: cachedCatalog.recencyInFlight,
      liveSessionIds,
      liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
      liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
    };
  }

  // Fallback for workspaces exceeding MAX_ORGANIZED_SESSIONS (>50,000 files).
  const persisted = await sessionService.listSessions({
    cursor: persistedCursor,
    size: pageSize,
    ...(readOptions.includeSession
      ? { includeSession: readOptions.includeSession }
      : {}),
    archiveState,
    forCatalog: true,
    excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
    ...(readOptions.signal ? { signal: readOptions.signal } : {}),
  });
  readOptions.signal?.throwIfAborted();
  const bySessionId = new Map<string, BridgeSessionSummary>();
  const recencyBySessionId = new Map<string, PersistedSessionRecencyEntry>();

  for (const item of persisted.items) {
    bySessionId.set(item.sessionId, toSummary(item, workspaceCwd));
    if (item.recencyAt !== undefined) {
      recencyBySessionId.set(item.sessionId, {
        value: item.recencyAt,
        persisted: true,
      });
    } else {
      recencyBySessionId.delete(item.sessionId);
    }
  }

  await enrichPersistedSummariesSidecars(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
    bridge && ((id) => isBridgeSessionRetirementFenced(bridge, id)),
    bridge ? undefined : null,
  );
  readOptions.signal?.throwIfAborted();

  if (
    !bridge ||
    archiveState === 'archived' ||
    readOptions.mergeLive === false
  ) {
    const sessions = [...bySessionId.values()];
    const nextCursor =
      persisted.nextCursor != null ? String(persisted.nextCursor) : undefined;
    return {
      result: { sessions, nextCursor },
      ...(recencyBySessionId.size > 0 ? { recencyBySessionId } : {}),
    };
  }

  const rawFallbackLiveSessions = bridge.listWorkspaceSessions(workspaceCwd);
  readOptions.onLiveSessionsObserved?.(rawFallbackLiveSessions);
  const liveSessions = rawFallbackLiveSessions.filter(
    (session) => !isHiddenCatalogSource(session.sourceType),
  );
  const liveSessionIds = new Set(liveSessions.map((s) => s.sessionId));
  const liveAuthoritative = collectLiveAuthoritativeTimelines(liveSessions);
  for (const live of liveSessions) {
    const existing = bySessionId.get(live.sessionId);
    if (existing) {
      bySessionId.set(live.sessionId, mergeLiveSessionSummary(existing, live));
    } else if (
      isFirstPage &&
      (persisted.nextCursor == null ||
        !(await (readOptions.signal
          ? sessionService.sessionExists(live.sessionId, {
              signal: readOptions.signal,
            })
          : sessionService.sessionExists(live.sessionId))))
    ) {
      bySessionId.set(
        live.sessionId,
        await liveOnlySummary(live, sessionService, readOptions.signal),
      );
    }
  }

  const sessions = [...bySessionId.values()].sort((a, b) => {
    const aTime = Date.parse(a.updatedAt ?? a.createdAt);
    const bTime = Date.parse(b.updatedAt ?? b.createdAt);
    return bTime - aTime;
  });
  readOptions.signal?.throwIfAborted();

  const nextCursor =
    persisted.nextCursor != null ? String(persisted.nextCursor) : undefined;

  return {
    result: { sessions, nextCursor },
    ...(recencyBySessionId.size > 0 ? { recencyBySessionId } : {}),
    liveSessionIds,
    liveAuthoritativePromptTimes: liveAuthoritative.promptTimes,
    liveAuthoritativeRecencyTimes: liveAuthoritative.recencyTimes,
  };
}

export async function listLiveWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options?: Pick<ListWorkspaceSessionsOptions, 'cursor' | 'size' | 'sortBy'>,
  readOptions: {
    runtimeBaseDir?: string;
    signal?: AbortSignal;
    onLiveSessionsObserved?: (
      sessions: readonly BridgeSessionSummary[],
    ) => void;
  } = {},
): Promise<ListWorkspaceSessionsResult> {
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const rawSize = options?.size;
    const requestedSize =
      typeof rawSize === 'number' && Number.isSafeInteger(rawSize)
        ? rawSize
        : DEFAULT_SESSION_PAGE_SIZE;
    const pageSize = Math.min(
      Math.max(requestedSize, 1),
      MAX_SESSION_PAGE_SIZE,
    );
    const sortBy = options?.sortBy;
    const cursorKey =
      options?.cursor !== undefined
        ? parseLiveSessionCursor(options.cursor, sortBy)
        : undefined;
    const rawLive = bridge.listWorkspaceSessions(workspaceCwd);
    readOptions.onLiveSessionsObserved?.(rawLive);
    const sessions = rawLive
      .filter((session) => !isHiddenCatalogSource(session.sourceType))
      .sort((a, b) =>
        compareLiveSessionCursorKeys(
          getLiveSessionCursorKey(a, sortBy),
          getLiveSessionCursorKey(b, sortBy),
          sortBy,
        ),
      );
    const afterCursor =
      cursorKey === undefined
        ? sessions
        : sessions.filter(
            (session) =>
              compareLiveSessionCursorKeys(
                cursorKey,
                getLiveSessionCursorKey(session, sortBy),
                sortBy,
              ) < 0,
          );
    const page = afterCursor.slice(0, pageSize);
    // The bind route persists the PR sidecar before the session's first
    // flush, and a bridge entry re-created after a restart/close/reload
    // carries no `prs`, so every live-only row must read the sidecar like
    // the sibling live-only paths do — unconditionally.
    const sessionService = new SessionService(workspaceCwd);
    const enriched = await Promise.all(
      page.map((summary) =>
        liveOnlySummary(summary, sessionService, readOptions.signal),
      ),
    );
    await markPendingTaskSessions(enriched, workspaceCwd, runtimeBaseDir);
    const nextCursor =
      page.length < afterCursor.length
        ? encodeLiveSessionCursor(
            getLiveSessionCursorKey(page[page.length - 1]!, sortBy),
            sortBy,
          )
        : undefined;
    return {
      sessions: enriched,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  });
}

export interface SearchWorkspaceSessionsResult {
  results: Array<{ session: BridgeSessionSummary; snippet: string }>;
  /**
   * The native helper hit its deadline and `results` is partial. Omitted when
   * the scan completed, so existing clients see the previous shape.
   */
  timedOut?: boolean;
  /**
   * More persisted session files existed than the scan cap allowed, leaving
   * older sessions unsearched. Omitted when every session file was inspected.
   */
  truncated?: boolean;
}

export interface SearchWorkspaceSessionsOptions {
  maxResults?: number;
  /** Native helper worker threads, bounded by the caller. */
  threads?: number;
  onProgress?: (progress: { scannedFiles: number; totalFiles: number }) => void;
  /**
   * Each enriched hit, as the scanner confirms it rather than after the whole
   * workspace scan resolves. Omitting it keeps the batch-at-end behaviour.
   */
  onHit?: (
    entry: SearchWorkspaceSessionsResult['results'][number],
  ) => void | Promise<void>;
}

/**
 * Searches user/assistant message text across the workspace's persisted
 * active sessions and returns one summary + snippet per matching session,
 * most recently modified first. Persisted-only: live sessions without a
 * flushed transcript have no searchable content yet, and read-only secondary
 * runtimes may only inspect the persisted store.
 */
export async function searchWorkspaceSessionsForResponse(
  workspaceCwd: string,
  query: string,
  options: SearchWorkspaceSessionsOptions = {},
  readOptions: ListWorkspaceSessionsReadOptions = {},
): Promise<SearchWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const sessionService = new SessionService(workspaceCwd, {
      ...(readOptions.worktreeRoot !== undefined
        ? { worktreeRoot: readOptions.worktreeRoot }
        : {}),
    });
    const bySessionId = new Map<string, BridgeSessionSummary>();
    const results: SearchWorkspaceSessionsResult['results'] = [];
    // Ghost hits (sessions the client's loaded catalog page doesn't carry)
    // must render with the same organization state as catalog entries —
    // pin/group/color — or they break the pin/group invariants downstream.
    const organizationSnapshot =
      await createSessionOrganizationService(workspaceCwd).readSnapshot();
    readOptions.signal?.throwIfAborted();
    // Shared across batches: streaming a workspace's hits incrementally must
    // not turn into one `git rev-parse` per hit.
    const getRuntimeRoots = createRuntimeRootsLoader(sessionService);
    let pending: Array<
      Awaited<
        ReturnType<SessionService['searchSessionContent']>
      >['hits'][number]
    > = [];
    let chain: Promise<void> = Promise.resolve();
    let flushError: unknown;
    // Session ids the scanner has already streamed. The tail flush covers only
    // hits never streamed, so nothing is emitted twice.
    const streamed = new Set<string>();
    const flush = async () => {
      const batch = pending;
      pending = [];
      if (batch.length === 0) return;
      const added = new Map<string, BridgeSessionSummary>();
      // Each lookup is an independent disk read; serialising twenty of them
      // dominated the route's latency once the native scan itself got fast.
      await runWithConcurrency(
        batch,
        PAGE_SIDECAR_CONCURRENCY,
        async (hit) => {
          const item = await sessionService.getSessionListItem(hit.sessionId);
          if (item && !isHiddenCatalogSource(item.sourceType)) {
            const summary = applyOrganization(
              toSummary(item, workspaceCwd),
              organizationSnapshot.sessions.get(hit.sessionId),
            );
            bySessionId.set(hit.sessionId, summary);
            added.set(hit.sessionId, summary);
          }
        },
        { signal: readOptions.signal },
      );
      await enrichPersistedSummariesSidecars(
        added,
        sessionService,
        'active',
        readOptions.signal,
        readOptions.isSessionRetirementFenced,
        readOptions.mergeLive === false ? null : getRuntimeRoots,
      );
      readOptions.signal?.throwIfAborted();
      await enrichRecencyTimes(
        [...added.values()],
        sessionService,
        'active',
        readOptions,
      );
      // Enrichment may replace or merge entries, so publish the enriched
      // objects back before emitting: artifact counts, PR badges and recency
      // timestamps must be the ones the results carry.
      for (const [sessionId, summary] of added)
        bySessionId.set(sessionId, summary);
      for (const hit of batch) {
        const session = bySessionId.get(hit.sessionId);
        if (!session) continue;
        const row = { session, snippet: hit.snippet };
        results.push(row);
        await options.onHit?.(row);
      }
    };
    const schedule = () => {
      chain = chain.then(flush).catch((error: unknown) => {
        flushError ??= error;
      });
    };
    const search = await sessionService.searchSessionContent(query, {
      ...(readOptions.includeSession
        ? {
            includeSession: async (id: string, name: string) =>
              name === id + '.jsonl' && readOptions.includeSession!(id),
          }
        : {}),
      ...(options.maxResults !== undefined
        ? { maxResults: options.maxResults }
        : {}),
      ...(readOptions.signal ? { signal: readOptions.signal } : {}),
      ...(options.threads !== undefined ? { threads: options.threads } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.onHit
        ? {
            onHit: (hit) => {
              if (streamed.has(hit.sessionId)) return;
              streamed.add(hit.sessionId);
              pending.push(hit);
              schedule();
            },
          }
        : {}),
      allowSidecarWrite:
        readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false,
    });
    // Tail: hits the scanner confirmed before it stopped are flushed even when
    // it timed out, so Stop no longer discards confirmed results.
    for (const hit of search.hits) {
      if (streamed.has(hit.sessionId)) continue;
      streamed.add(hit.sessionId);
      pending.push(hit);
    }
    schedule();
    await chain;
    if (flushError !== undefined) throw flushError;
    return {
      results,
      ...(search.timedOut ? { timedOut: true } : {}),
      ...(search.truncated ? { truncated: true } : {}),
    };
  });
}

/**
 * Scans local persisted session JSONL files for aggregate counts and merges
 * the current in-memory live count from the bridge.
 *
 * This is an O(n) disk walk. Callers (and HTTP clients) must treat it as an
 * infrequent / on-demand operator endpoint, not a polling source.
 */
export async function getWorkspaceSessionInfoForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options: { includeLive?: boolean; worktreeRoot?: string } = {},
): Promise<WorkspaceSessionInfoResult> {
  const counts = await new SessionService(workspaceCwd, {
    ...(options.worktreeRoot !== undefined
      ? { worktreeRoot: options.worktreeRoot }
      : {}),
  }).getSessionInfoCounts({
    excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
  });
  return {
    active: counts.active,
    archived: counts.archived,
    total: counts.total,
    ...(options.includeLive === false
      ? {}
      : {
          live: bridge
            .listWorkspaceSessions(workspaceCwd)
            .filter((session) => !isHiddenCatalogSource(session.sourceType))
            .length,
        }),
    expensive: true,
    cost: 'disk_scan',
    ...(counts.truncated ? { truncated: true } : {}),
  };
}

export function parseSessionPageSizeQuery(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return undefined;
  if (Number.isSafeInteger(parsed)) return parsed;
  return trimmed.startsWith('-') ? 1 : MAX_SESSION_PAGE_SIZE;
}
