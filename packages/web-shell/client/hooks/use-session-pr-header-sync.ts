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
  subscribeSessionCatalogWorkspacePages,
} from '../session-catalog/session-catalog-store';
import { canonicalSessionPrUrl } from '../utils/pr-command';

export type SessionSummaryMergeSource = 'catalog' | 'status' | 'standalone';

// Mirrors the daemon's SESSION_PR_LIST_LIMIT (session-list.ts / session-pr-bindings.ts)
// so live-only status entries past the cap cannot re-append evicted bindings.
const SESSION_PR_LIST_LIMIT = 10;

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
    if (other.latestComment !== undefined) {
      nextActivity.latestComment = other.latestComment;
    } else {
      delete nextActivity.latestComment;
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
    return {
      usedPrevBase,
      activity: nextActivity,
    };
  }
  return { activity: base, usedPrevBase };
}

function mergeSingleStatusPr(
  prev: DaemonSessionPrInfo,
  next: DaemonSessionPrInfo,
): DaemonSessionPrInfo {
  const prevObsMs = parseTimestampMs(prev.activity?.observedAt);
  const nextObsMs = parseTimestampMs(next.activity?.observedAt);
  // Same-number rebind to another repository: a frozen /status response still
  // pointing at the replaced URL must not overwrite the catalog's rebound PR
  // unless /status carries a provably newer activity stamp.
  if (canonicalSessionPrUrl(prev.url) !== canonicalSessionPrUrl(next.url)) {
    return prev.activity && next.activity && nextObsMs > prevObsMs
      ? next
      : prev;
  }
  const { activity, usedPrevBase } = mergePrActivity(
    prev.activity,
    next.activity,
  );
  // A merged PR cannot reopen on GitHub; a closed PR reopens only when both
  // sides carry observedAt stamps and /status is strictly newer.
  const state =
    (prev.state === 'merged' && next.state === 'open') ||
    (prev.state === 'closed' &&
      next.state === 'open' &&
      (!next.activity || !prev.activity || prevObsMs >= nextObsMs))
      ? prev.state
      : (next.state ?? prev.state);
  const source = usedPrevBase
    ? (prev.source ?? next.source)
    : (next.source ?? prev.source);
  const issues = usedPrevBase
    ? (prev.issues ?? next.issues)
    : (next.issues ?? prev.issues);
  return {
    ...prev,
    ...next,
    ...(state !== undefined ? { state } : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(issues !== undefined ? { issues } : {}),
  };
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
  const nextByNumber = new Map(nextPrs.map((pr) => [pr.number, pr]));
  const seen = new Set<number>();
  const merged: DaemonSessionPrInfo[] = [];
  for (const prev of prevPrs) {
    const next = nextByNumber.get(prev.number);
    seen.add(prev.number);
    merged.push(next ? mergeSingleStatusPr(prev, next) : prev);
  }
  // Below the cap every unseen /status number is a new binding. At the cap the
  // list is a sliding window: an unseen number is either a binding the server
  // just appended (evicting the front) or one it already evicted, which a
  // bind-time-frozen bridge still reports. Only an observation newer than the
  // entry about to be evicted can tell those apart, so the front stays the
  // eviction boundary and `slice` drops it once the newer entry is admitted.
  const atCap = prevPrs.length >= SESSION_PR_LIST_LIMIT;
  const evictionBoundaryMs = atCap
    ? parseTimestampMs(prevPrs[0]!.activity?.observedAt)
    : -Infinity;
  for (const next of nextPrs) {
    if (seen.has(next.number)) continue;
    if (
      atCap &&
      parseTimestampMs(next.activity?.observedAt) <= evictionBoundaryMs
    ) {
      continue;
    }
    seen.add(next.number);
    merged.push(next);
  }
  return merged.slice(-SESSION_PR_LIST_LIMIT);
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
  const merged: DaemonSessionSummary = {
    ...prev,
    ...next,
    prs,
    prsUnreadable,
    worktree,
    branch,
    displayName,
  };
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

interface RestoreSessionStatusOptions extends SessionStatusSetters {
  sessionContextKind: string | undefined;
  connectionStatus: string;
  loadingTranscript: boolean | undefined;
  catchingUp: boolean | undefined;
  setWorktreeResolvedSessionId: Dispatch<SetStateAction<string | undefined>>;
}

/**
 * Restores worktree, branch and PR summary for an already-connected session.
 * Runs the same `createGuardedStatusRequest` / `applyStatusSummary` protocol as
 * `useSessionPrHeaderSync`'s refresh; its own deltas are the catalog follow-up
 * and the readiness-clearing catch.
 */
export function restoreSessionStatusSummary({
  client,
  sessionId,
  sessionContextKind,
  logicalSessionKey,
  connectionStatus,
  loadingTranscript,
  catchingUp,
  sessionOwnerGuard,
  sessionStatusRequestRef,
  worktreeSessionKeyRef,
  setCurrentSessionSummary,
  setSessionWorktree,
  setSessionBranch,
  setSessionStatusDisplayName,
  setWorktreeResolvedSessionId,
}: RestoreSessionStatusOptions): void {
  const isCurrentRequest = createGuardedStatusRequest(
    { sessionOwnerGuard, sessionStatusRequestRef, worktreeSessionKeyRef },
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
  const setters: StatusSummarySetters = {
    setCurrentSessionSummary,
    setSessionWorktree,
    setSessionBranch,
    setSessionStatusDisplayName,
    setWorktreeResolvedSessionId,
  };
  if (sessionContextKind === 'standalone') {
    client
      .getStandaloneSession(sessionId)
      .then((summary) => {
        if ('state' in summary || !isCurrentRequest()) return;
        applyStatusSummary(setters, sessionId, summary, false, 'standalone');
      })
      .catch(() => undefined);
    return;
  }
  client
    .sessionStatus(sessionId)
    .then((summary) => {
      const isLive = sessionContextKind === 'live';
      if (isCurrentRequest()) {
        applyStatusSummary(setters, sessionId, summary, !isLive);
      }
      if (isLive) return;
      return loadSessionCatalogOnce(
        client,
        {
          routeKind: 'legacy',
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
      client
        .getStandaloneSession(sessionId)
        .then((summary) => {
          if ('state' in summary || !isCurrent()) return;
          applyStatusSummary(setters, sessionId, summary, false, 'standalone');
        })
        .catch(() => undefined);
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
