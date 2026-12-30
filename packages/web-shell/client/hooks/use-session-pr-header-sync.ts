/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  loadSessionCatalogOnce,
  peekSessionCatalogSummary,
  resolveSessionCatalogRouteKind,
  subscribeSessionCatalogWorkspacePages,
  type SessionCatalogRouteCapabilities,
} from '../session-catalog/session-catalog-store';
import {
  canonicalPrUrl,
  canonicalSessionPrBindingUrl,
} from '../utils/pr-command';

export type SessionSummaryMergeSource = 'catalog' | 'status' | 'standalone';

// Mirrors the daemon's SESSION_PR_LIST_LIMIT
// (packages/core/src/services/session-pr-service.ts, used by session-list.ts)
// so live-only status entries past the cap cannot re-append evicted bindings.
// Parity with core is enforced by `use-session-pr-header-sync.cap.test.tsx`.
export const SESSION_PR_LIST_LIMIT = 10;

// Mirrors `sessionPrSourceAuthority` in session-pr-service.ts so overflow
// eviction protects a session's own delivery bindings over reviewed PRs.
// Parity with core is enforced by `use-session-pr-header-sync.cap.test.tsx`.
export const SESSION_PR_SOURCE_AUTHORITY = {
  worktree: 3,
  create: 2,
  review: 0,
} as const satisfies Record<NonNullable<DaemonSessionPrInfo['source']>, number>;

export const DEFAULT_SESSION_PR_SOURCE_AUTHORITY = 1;

export function sessionPrSourceAuthority(
  source: DaemonSessionPrInfo['source'],
): number {
  switch (source) {
    case 'worktree':
      return SESSION_PR_SOURCE_AUTHORITY.worktree;
    case 'create':
      return SESSION_PR_SOURCE_AUTHORITY.create;
    case 'review':
      return SESSION_PR_SOURCE_AUTHORITY.review;
    default:
      return DEFAULT_SESSION_PR_SOURCE_AUTHORITY;
  }
}

interface MergedStatusPrEntry {
  pr: DaemonSessionPrInfo;
  inStatus: boolean;
}

/**
 * Caps a merged status list at {@link SESSION_PR_LIST_LIMIT} without dropping
 * retained or higher-authority bindings positionally: evict entries `/status`
 * no longer carries first, then lowest provenance authority (matching
 * `capSessionPrListByAuthority`), then oldest position.
 */
function capMergedStatusPrs(
  entries: readonly MergedStatusPrEntry[],
): DaemonSessionPrInfo[] {
  const overflow = entries.length - SESSION_PR_LIST_LIMIT;
  if (overflow <= 0) {
    return entries.map((entry) => entry.pr);
  }
  const evictPositions = new Set(
    entries
      .map((_, index) => index)
      .sort(
        (a, b) =>
          Number(entries[a]!.inStatus) - Number(entries[b]!.inStatus) ||
          sessionPrSourceAuthority(entries[a]!.pr.source) -
            sessionPrSourceAuthority(entries[b]!.pr.source) ||
          a - b,
      )
      .slice(0, overflow),
  );
  return entries
    .filter((_, index) => !evictPositions.has(index))
    .map((entry) => entry.pr);
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function mergePrActivity(
  prev: DaemonSessionPrActivity | undefined,
  next: DaemonSessionPrActivity | undefined,
): { activity: DaemonSessionPrActivity | undefined; usedPrevBase: boolean } {
  if (!prev) return { activity: next, usedPrevBase: false };
  if (!next) return { activity: prev, usedPrevBase: true };
  const prevObsMs = parseTimestampMs(prev.observedAt);
  const nextObsMs = parseTimestampMs(next.observedAt);
  const usedPrevBase = prevObsMs >= nextObsMs;
  const base = usedPrevBase ? prev : next;
  const other = usedPrevBase ? next : prev;
  const baseCommentsMs = parseTimestampMs(base.commentsObservedAt);
  const otherCommentsMs = parseTimestampMs(other.commentsObservedAt);
  if (otherCommentsMs > baseCommentsMs) {
    const nextActivity: DaemonSessionPrActivity = {
      ...base,
      commentsObservedAt: other.commentsObservedAt,
    };
    if (other.approvedBy !== undefined) {
      nextActivity.approvedBy = [...other.approvedBy];
    } else {
      delete nextActivity.approvedBy;
    }
    if (other.approvedByTotal !== undefined) {
      nextActivity.approvedByTotal = other.approvedByTotal;
    } else {
      delete nextActivity.approvedByTotal;
    }
    if (other.changesRequestedBy !== undefined) {
      nextActivity.changesRequestedBy = [...other.changesRequestedBy];
    } else {
      delete nextActivity.changesRequestedBy;
    }
    if (other.changesRequestedByTotal !== undefined) {
      nextActivity.changesRequestedByTotal = other.changesRequestedByTotal;
    } else {
      delete nextActivity.changesRequestedByTotal;
    }
    if (other.latestComment !== undefined) {
      nextActivity.latestComment = other.latestComment;
    } else {
      delete nextActivity.latestComment;
    }
    if (other.verification !== undefined) {
      nextActivity.verification = other.verification;
    } else {
      delete nextActivity.verification;
    }
    // The daemon advances `commentsObservedAt` only alongside a valid
    // thread-count observation (pr-watch-observation.ts), so the stamp and the
    // counts must travel together; keeping older counts under the newer stamp
    // would certify a thread count that observation never saw.
    if (other.unresolvedReviewThreads !== undefined) {
      nextActivity.unresolvedReviewThreads = other.unresolvedReviewThreads;
    } else {
      delete nextActivity.unresolvedReviewThreads;
    }
    if (other.unresolvedReviewThreadsTruncated !== undefined) {
      nextActivity.unresolvedReviewThreadsTruncated =
        other.unresolvedReviewThreadsTruncated;
    } else {
      delete nextActivity.unresolvedReviewThreadsTruncated;
    }
    if (other.unresolvedReviewThreadAuthors !== undefined) {
      nextActivity.unresolvedReviewThreadAuthors =
        other.unresolvedReviewThreadAuthors.map((entry) => ({ ...entry }));
    } else {
      delete nextActivity.unresolvedReviewThreadAuthors;
    }
    if (other.unresolvedReviewThreadAuthorsTotal !== undefined) {
      nextActivity.unresolvedReviewThreadAuthorsTotal =
        other.unresolvedReviewThreadAuthorsTotal;
    } else {
      delete nextActivity.unresolvedReviewThreadAuthorsTotal;
    }
    return {
      usedPrevBase,
      activity: nextActivity,
    };
  }
  return { activity: base, usedPrevBase };
}

function sessionPrIdentityKey(pr: DaemonSessionPrInfo): string {
  return `${pr.number}\0${canonicalSessionPrBindingUrl(pr.url)}`;
}

function canonicalDependencyDeliveryUrl(url: string): string {
  const parsed = canonicalPrUrl(url);
  return parsed
    ? parsed.url.replace(/^http:/i, 'https:')
    : canonicalSessionPrBindingUrl(url);
}

function mergeSingleStatusPr(
  prev: DaemonSessionPrInfo,
  next: DaemonSessionPrInfo,
): DaemonSessionPrInfo {
  const prevObsMs = parseTimestampMs(prev.activity?.observedAt);
  const nextObsMs = parseTimestampMs(next.activity?.observedAt);
  const hasPrevObs = Number.isFinite(prevObsMs);
  const hasNextObs = Number.isFinite(nextObsMs);
  // Same-number rebind to another repository: a frozen /status response still
  // pointing at the replaced URL must not overwrite the catalog's rebound PR
  // unless /status carries a provably newer activity stamp.
  if (
    canonicalSessionPrBindingUrl(prev.url) !==
    canonicalSessionPrBindingUrl(next.url)
  ) {
    return hasPrevObs && hasNextObs && nextObsMs > prevObsMs ? next : prev;
  }
  const { activity, usedPrevBase } = mergePrActivity(
    prev.activity,
    next.activity,
  );
  // State non-regression is symmetric across open/closed and absolute for
  // merged:
  // 1. `merged` is irreversible on GitHub (neither `open` nor `closed` can
  //    supersede it; conversely a `merged` status always wins).
  // 2. When `prev` carries a valid observation and `/status` is either
  //    strictly older or carries no observation at all (a bind-time-frozen
  //    live projection), `prev.state` wins — so a stale `/status` `closed`
  //    cannot overwrite a fresher catalog `open` (nor vice versa).
  // 3. A `closed` PR still only reopens when both sides carry valid
  //    `observedAt` stamps and `/status` is strictly newer.
  const keepPrevState =
    prev.state === 'merged' ||
    (next.state !== 'merged' &&
      hasPrevObs &&
      (!hasNextObs || prevObsMs > nextObsMs)) ||
    (prev.state === 'closed' &&
      next.state === 'open' &&
      !(hasPrevObs && hasNextObs && nextObsMs > prevObsMs));
  const state = keepPrevState ? prev.state : (next.state ?? prev.state);
  // Mirrors session-pr-service.ts: when both sides record provenance for the
  // same PR, the higher authority wins regardless of observation timestamp so a
  // fresher `review` snapshot cannot demote a `create`/`worktree` binding.
  const source =
    sessionPrSourceAuthority(prev.source) >=
    sessionPrSourceAuthority(next.source)
      ? (prev.source ?? next.source)
      : (next.source ?? prev.source);
  const issues = usedPrevBase
    ? (prev.issues ?? next.issues)
    : (next.issues ?? prev.issues);
  const statusSnapshotIsStale =
    hasPrevObs && (!hasNextObs || prevObsMs > nextObsMs);
  const nextProvidesFreshObservation =
    hasNextObs && (!hasPrevObs || nextObsMs > prevObsMs);
  const role = statusSnapshotIsStale
    ? prev.role
    : (next.role ?? (nextProvidesFreshObservation ? undefined : prev.role));
  const prevDependencyTime = parseTimestampMs(prev.dependsOnPrsUpdatedAt);
  const nextDependencyTime = parseTimestampMs(next.dependsOnPrsUpdatedAt);
  let dependencySource: DaemonSessionPrInfo;
  if (
    Number.isFinite(prevDependencyTime) ||
    Number.isFinite(nextDependencyTime)
  ) {
    if (prevDependencyTime > nextDependencyTime) {
      dependencySource = prev;
    } else if (nextDependencyTime > prevDependencyTime) {
      dependencySource = next;
    } else if (prev.dependsOnPrs && next.dependsOnPrs) {
      dependencySource =
        JSON.stringify(prev.dependsOnPrs) <= JSON.stringify(next.dependsOnPrs)
          ? prev
          : next;
    } else if (!prev.dependsOnPrs && !next.dependsOnPrs) {
      dependencySource = prev;
    } else {
      dependencySource = prev.dependsOnPrs ? prev : next;
    }
  } else {
    dependencySource = statusSnapshotIsStale ? prev : next;
  }
  const delivery =
    (source === 'create' || source === 'worktree') &&
    role !== 'review' &&
    role !== 'verify';
  const dependsOnPrs = delivery ? dependencySource.dependsOnPrs : undefined;
  const dependsOnPrsUpdatedAt = delivery
    ? dependencySource.dependsOnPrsUpdatedAt
    : undefined;
  const merged: DaemonSessionPrInfo = {
    ...prev,
    ...next,
    ...(state !== undefined ? { state } : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(issues !== undefined ? { issues } : {}),
  };
  delete merged.role;
  if (role !== undefined) merged.role = role;
  if (dependsOnPrs === undefined) delete merged.dependsOnPrs;
  else {
    merged.dependsOnPrs = dependsOnPrs;
    merged.url = canonicalDependencyDeliveryUrl(dependencySource.url);
  }
  if (dependsOnPrsUpdatedAt === undefined) delete merged.dependsOnPrsUpdatedAt;
  else merged.dependsOnPrsUpdatedAt = dependsOnPrsUpdatedAt;
  return merged;
}

/**
 * Merges `GET /session/:id/status` PR bindings without letting a daemon whose
 * live bridge entry is frozen at bind-time regress newer sidecar snapshots,
 * duplicate same-number rebinds, or re-append evicted bindings past the cap.
 */
function mergeNonRegressingStatusPrs(
  prevPrs: readonly DaemonSessionPrInfo[] | undefined,
  nextPrs: readonly DaemonSessionPrInfo[] | undefined,
): DaemonSessionPrInfo[] | undefined {
  if (!prevPrs || prevPrs.length === 0) {
    return nextPrs ? [...nextPrs] : undefined;
  }
  if (!nextPrs || nextPrs.length === 0) {
    return [...prevPrs];
  }
  // Key by `(number, canonicalUrl)` so same-numbered bindings from different
  // repositories never collide or duplicate. Fold any duplicate identical keys
  // within `/status` itself through the same non-regressing rule.
  const nextByKey = new Map<string, DaemonSessionPrInfo>();
  for (const pr of nextPrs) {
    const key = sessionPrIdentityKey(pr);
    const existing = nextByKey.get(key);
    nextByKey.set(key, existing ? mergeSingleStatusPr(existing, pr) : pr);
  }
  const prevCountByNumber = new Map<number, number>();
  for (const pr of prevPrs) {
    prevCountByNumber.set(
      pr.number,
      (prevCountByNumber.get(pr.number) ?? 0) + 1,
    );
  }
  const nextByNumber = new Map<number, DaemonSessionPrInfo[]>();
  for (const pr of nextByKey.values()) {
    const bucket = nextByNumber.get(pr.number);
    if (bucket) {
      bucket.push(pr);
    } else {
      nextByNumber.set(pr.number, [pr]);
    }
  }
  const consumedNextKeys = new Set<string>();
  const merged: MergedStatusPrEntry[] = [];
  for (const prev of prevPrs) {
    const key = sessionPrIdentityKey(prev);
    const exactNext = nextByKey.get(key);
    if (exactNext) {
      consumedNextKeys.add(key);
      merged.push({
        pr: mergeSingleStatusPr(prev, exactNext),
        inStatus: true,
      });
      continue;
    }
    // Single-entry same-number rebind: only when neither side holds multiple
    // distinct URLs for this number can a cross-URL `/status` entry represent
    // a rebind rather than a twin binding.
    const sameNumberNext = nextByNumber.get(prev.number);
    if (
      prevCountByNumber.get(prev.number) === 1 &&
      sameNumberNext?.length === 1
    ) {
      const soleNext = sameNumberNext[0]!;
      consumedNextKeys.add(sessionPrIdentityKey(soleNext));
      merged.push({
        pr: mergeSingleStatusPr(prev, soleNext),
        inStatus: true,
      });
      continue;
    }
    merged.push({ pr: prev, inStatus: false });
  }
  // Mirrors the daemon's own `mergeSummaryPrs`: at the cap an unseen /status
  // binding is indistinguishable from one the server already evicted by
  // provenance, so re-admitting there would resurrect evicted bindings; the
  // bind route invalidates the catalog, which delivers the new number. Below
  // the cap unseen entries are genuinely new, and `capMergedStatusPrs` drops
  // entries `/status` no longer carries (then lowest provenance, then oldest)
  // before ever touching a retained or higher-authority binding.
  if (prevPrs.length < SESSION_PR_LIST_LIMIT) {
    for (const [key, next] of nextByKey) {
      if (consumedNextKeys.has(key)) continue;
      merged.push({ pr: next, inStatus: true });
    }
  }
  return capMergedStatusPrs(merged);
}

function sameOptionalValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function summariesEqual(
  left: DaemonSessionSummary,
  right: DaemonSessionSummary,
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  const leftRecord = left as unknown as Record<string, unknown>;
  const rightRecord = right as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (!sameOptionalValue(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

export function mergeSessionSummary(
  prev: DaemonSessionSummary | undefined,
  next: DaemonSessionSummary,
  source: SessionSummaryMergeSource = 'catalog',
): DaemonSessionSummary {
  if (!prev || prev.sessionId !== next.sessionId) return next;
  const prs =
    source === 'status'
      ? mergeNonRegressingStatusPrs(prev.prs, next.prs)
      : next.prs === undefined
        ? prev.prs
        : next.prs;
  const prsUnreadable =
    source === 'status'
      ? (next.prsUnreadable ??
        (prs && prs.length > 0 ? undefined : prev.prsUnreadable))
      : (next.prsUnreadable ??
        (next.prs !== undefined ? undefined : prev.prsUnreadable));
  const worktree =
    source === 'catalog' ? (next.worktree ?? prev.worktree) : next.worktree;
  const branch =
    source === 'catalog' ? (next.branch ?? prev.branch) : next.branch;
  const displayName = next.displayName ?? prev.displayName;
  const retryStatus = next.retryStatus;
  const merged: DaemonSessionSummary = {
    ...prev,
    ...next,
    prs,
    prsUnreadable,
    worktree,
    branch,
    displayName,
  };
  if (retryStatus === undefined) {
    delete merged.retryStatus;
  } else {
    merged.retryStatus = retryStatus;
  }
  return summariesEqual(prev, merged) ? prev : merged;
}

interface UseSessionPrHeaderSyncOptions {
  client: DaemonClient;
  sessionId: string | undefined;
  workspaceCwd: string | undefined;
  sessionContextKind: string | undefined;
  logicalSessionKey: string | undefined;
  canRefresh: boolean;
  sessionOwnerGuard: { capture(): { isCurrent(): boolean } };
  sessionStatusRequestRef: MutableRefObject<number>;
  worktreeSessionKeyRef: MutableRefObject<string | undefined>;
  setCurrentSessionSummary: Dispatch<
    SetStateAction<DaemonSessionSummary | undefined>
  >;
  setSessionWorktree: Dispatch<
    SetStateAction<{ slug: string; path: string; branch: string } | undefined>
  >;
  setSessionBranch: Dispatch<
    SetStateAction<{ name: string; baseBranch: string } | undefined>
  >;
  setSessionStatusDisplayName: Dispatch<SetStateAction<string | undefined>>;
}

export interface SessionPrHeaderSyncResult {
  refresh: () => void;
  worktreeResolvedSessionId: string | undefined;
  setWorktreeResolvedSessionId: Dispatch<SetStateAction<string | undefined>>;
}

type SessionStatusSetters = Pick<
  UseSessionPrHeaderSyncOptions,
  | 'client'
  | 'sessionId'
  | 'logicalSessionKey'
  | 'sessionOwnerGuard'
  | 'sessionStatusRequestRef'
  | 'worktreeSessionKeyRef'
  | 'setCurrentSessionSummary'
  | 'setSessionWorktree'
  | 'setSessionBranch'
  | 'setSessionStatusDisplayName'
>;

/**
 * Stamps a new request generation and returns the predicate every response
 * handler must check before touching a setter. Restore and refresh share it so
 * a late response from a previous session cannot overwrite the current one.
 */
function createGuardedStatusRequest(
  {
    sessionOwnerGuard,
    sessionStatusRequestRef,
    worktreeSessionKeyRef,
  }: Pick<
    SessionStatusSetters,
    'sessionOwnerGuard' | 'sessionStatusRequestRef' | 'worktreeSessionKeyRef'
  >,
  logicalSessionKey: string | undefined,
): () => boolean {
  const owner = sessionOwnerGuard.capture();
  const requestId = ++sessionStatusRequestRef.current;
  worktreeSessionKeyRef.current = logicalSessionKey;
  return () =>
    sessionStatusRequestRef.current === requestId &&
    worktreeSessionKeyRef.current === logicalSessionKey &&
    owner.isCurrent();
}

type StatusSummarySetters = Pick<
  SessionStatusSetters,
  | 'setCurrentSessionSummary'
  | 'setSessionWorktree'
  | 'setSessionBranch'
  | 'setSessionStatusDisplayName'
> & {
  setWorktreeResolvedSessionId: Dispatch<SetStateAction<string | undefined>>;
};

/** The one apply sequence both status paths run once their guard holds. */
function applyStatusSummary(
  setters: StatusSummarySetters,
  sessionId: string,
  summary: DaemonSessionSummary,
  withWorktree: boolean,
  source: SessionSummaryMergeSource = 'status',
): void {
  setters.setSessionWorktree(withWorktree ? summary.worktree : undefined);
  setters.setSessionBranch(withWorktree ? summary.branch : undefined);
  setters.setWorktreeResolvedSessionId(sessionId);
  setters.setSessionStatusDisplayName((prev) => summary.displayName ?? prev);
  setters.setCurrentSessionSummary((prev) =>
    mergeSessionSummary(prev, summary, source),
  );
}

/** Shared standalone fetch used by both restore and on-demand refresh. */
function fetchStandaloneStatus(
  client: DaemonClient,
  sessionId: string,
  isCurrent: () => boolean,
  setters: StatusSummarySetters,
): void {
  client
    .getStandaloneSession(sessionId)
    .then((summary) => {
      if ('state' in summary || !isCurrent()) return;
      applyStatusSummary(setters, sessionId, summary, false, 'standalone');
    })
    .catch(() => undefined);
}

interface RestoreSessionStatusOptions extends SessionStatusSetters {
  sessionContextKind: string | undefined;
  capabilities?: SessionCatalogRouteCapabilities;
  connectionStatus: string;
  loadingTranscript: boolean | undefined;
  catchingUp: boolean | undefined;
  /**
   * When true (freshly created empty session), skip the follow-up full
   * `GET /workspaces/:ws/sessions?pageSize=200` catalog scan because the
   * session was already seeded locally by `sessionCreated`.
   */
  freshEmptySession?: boolean;
  setWorktreeResolvedSessionId: Dispatch<SetStateAction<string | undefined>>;
}

/**
 * Restores worktree, branch and PR summary for an already-connected session.
 * Runs the same `createGuardedStatusRequest` / `fetchStandaloneStatus` /
 * `applyStatusSummary` protocol as `useSessionPrHeaderSync`'s refresh; its own
 * deltas are the workspace catalog follow-up and the readiness-clearing catch.
 */
export function restoreSessionStatusSummary(
  options: RestoreSessionStatusOptions,
): void {
  const {
    client,
    sessionId,
    sessionContextKind,
    logicalSessionKey,
    connectionStatus,
    loadingTranscript,
    catchingUp,
    freshEmptySession,
    setCurrentSessionSummary,
    setSessionWorktree,
    setSessionBranch,
    setSessionStatusDisplayName,
    setWorktreeResolvedSessionId,
  } = options;
  const isCurrentRequest = createGuardedStatusRequest(
    options,
    logicalSessionKey,
  );
  if (!sessionId) {
    setSessionWorktree(undefined);
    setSessionBranch(undefined);
    setWorktreeResolvedSessionId(undefined);
    setSessionStatusDisplayName(undefined);
    setCurrentSessionSummary(undefined);
    return;
  }
  if (connectionStatus !== 'connected' || loadingTranscript || catchingUp) {
    return;
  }
  if (sessionContextKind === 'standalone') {
    fetchStandaloneStatus(client, sessionId, isCurrentRequest, options);
    return;
  }
  client
    .sessionStatus(sessionId)
    .then((summary) => {
      const isLive = sessionContextKind === 'live';
      if (isCurrentRequest()) {
        applyStatusSummary(options, sessionId, summary, !isLive);
      }
      if (isLive || freshEmptySession) return;
      return loadSessionCatalogOnce(
        client,
        {
          routeKind: resolveSessionCatalogRouteKind(
            client,
            options.capabilities,
            summary.workspaceCwd,
          ),
          workspaceCwd: summary.workspaceCwd,
          options: { pageSize: 200 },
        },
        { fresh: true },
      )
        .then((page) => {
          if (!isCurrentRequest()) return;
          const listedSession = page.sessions.find(
            (session) => session.sessionId === sessionId,
          );
          setSessionStatusDisplayName(
            (prev) => listedSession?.displayName ?? summary.displayName ?? prev,
          );
          setCurrentSessionSummary((prev) =>
            mergeSessionSummary(
              prev,
              listedSession ?? summary,
              listedSession ? 'catalog' : 'status',
            ),
          );
        })
        .catch(() => undefined);
    })
    .catch(() => {
      if (isCurrentRequest()) {
        setSessionWorktree(undefined);
        setSessionBranch(undefined);
        setWorktreeResolvedSessionId(undefined);
      }
    });
}

/**
 * Seeds the current session summary synchronously from the session catalog,
 * keeps it aligned with server-committed catalog updates while the user stays
 * in the conversation, tracks server worktree readiness separately from
 * catalog seeding, and exposes a lightweight single-session refresh that
 * avoids both 200-row legacy catalog rescans and bind-time PR regressions.
 */
export function useSessionPrHeaderSync({
  client,
  sessionId,
  workspaceCwd,
  sessionContextKind,
  logicalSessionKey,
  canRefresh,
  sessionOwnerGuard,
  sessionStatusRequestRef,
  worktreeSessionKeyRef,
  setCurrentSessionSummary,
  setSessionWorktree,
  setSessionBranch,
  setSessionStatusDisplayName,
}: UseSessionPrHeaderSyncOptions): SessionPrHeaderSyncResult {
  const [worktreeResolvedSessionId, setWorktreeResolvedSessionId] = useState<
    string | undefined
  >(undefined);

  useLayoutEffect(() => {
    setWorktreeResolvedSessionId(undefined);
  }, [logicalSessionKey]);

  useLayoutEffect(() => {
    if (sessionContextKind === 'standalone' || !sessionId || !workspaceCwd) {
      return;
    }
    const cached = peekSessionCatalogSummary(client, sessionId, workspaceCwd);
    if (!cached) return;
    setCurrentSessionSummary((prev) =>
      mergeSessionSummary(prev, cached, 'catalog'),
    );
  }, [
    logicalSessionKey,
    client,
    sessionId,
    workspaceCwd,
    sessionContextKind,
    setCurrentSessionSummary,
  ]);

  useEffect(() => {
    if (sessionContextKind === 'standalone' || !sessionId || !workspaceCwd) {
      return undefined;
    }
    const syncFromCatalog = () => {
      const latest = peekSessionCatalogSummary(client, sessionId, workspaceCwd);
      if (!latest) return;
      setCurrentSessionSummary((prev) =>
        mergeSessionSummary(prev, latest, 'catalog'),
      );
    };
    const unsubscribe = subscribeSessionCatalogWorkspacePages(
      client,
      workspaceCwd,
      syncFromCatalog,
    );
    syncFromCatalog();
    return unsubscribe;
  }, [
    client,
    sessionId,
    workspaceCwd,
    sessionContextKind,
    setCurrentSessionSummary,
  ]);

  const refresh = useCallback(() => {
    if (!sessionId || !canRefresh) return;
    const isCurrent = createGuardedStatusRequest(
      { sessionOwnerGuard, sessionStatusRequestRef, worktreeSessionKeyRef },
      logicalSessionKey,
    );
    const setters: StatusSummarySetters = {
      setCurrentSessionSummary,
      setSessionWorktree,
      setSessionBranch,
      setSessionStatusDisplayName,
      setWorktreeResolvedSessionId,
    };

    if (sessionContextKind === 'standalone') {
      fetchStandaloneStatus(client, sessionId, isCurrent, setters);
      return;
    }

    client
      .sessionStatus(sessionId)
      .then((summary) => {
        if (!isCurrent()) return;
        applyStatusSummary(
          setters,
          sessionId,
          summary,
          sessionContextKind !== 'live',
        );
      })
      .catch(() => undefined);
  }, [
    canRefresh,
    client,
    logicalSessionKey,
    sessionContextKind,
    sessionId,
    sessionOwnerGuard,
    sessionStatusRequestRef,
    setCurrentSessionSummary,
    setSessionBranch,
    setSessionStatusDisplayName,
    setSessionWorktree,
    worktreeSessionKeyRef,
  ]);

  return {
    refresh,
    worktreeResolvedSessionId,
    setWorktreeResolvedSessionId,
  };
}
