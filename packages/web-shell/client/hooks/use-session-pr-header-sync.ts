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
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  peekSessionCatalogSummary,
  subscribeSessionCatalogWorkspacePages,
} from '../session-catalog/session-catalog-store';
import { canonicalSessionPrUrl } from '../utils/pr-command';

export type SessionSummaryMergeSource = 'catalog' | 'status';

function prIdentityKey(pr: DaemonSessionPrInfo): string {
  return `${pr.number}:${canonicalSessionPrUrl(pr.url)}`;
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function prActivityFreshnessMs(pr: DaemonSessionPrInfo): number {
  return Math.max(
    parseTimestampMs(pr.activity?.observedAt),
    parseTimestampMs(pr.activity?.commentsObservedAt),
  );
}

function isTerminalPrState(state: DaemonSessionPrInfo['state']): boolean {
  return state === 'merged' || state === 'closed';
}

function mergeSingleStatusPr(
  prev: DaemonSessionPrInfo,
  next: DaemonSessionPrInfo,
): DaemonSessionPrInfo {
  const prevMs = prActivityFreshnessMs(prev);
  const nextMs = prActivityFreshnessMs(next);
  const preferPrevActivity =
    Boolean(prev.activity) && (!next.activity || prevMs > nextMs);
  const state =
    isTerminalPrState(prev.state) &&
    next.state === 'open' &&
    (!next.activity || prevMs >= nextMs)
      ? prev.state
      : (next.state ?? prev.state);
  const activity = preferPrevActivity
    ? prev.activity
    : (next.activity ?? prev.activity);
  const issues = preferPrevActivity
    ? (prev.issues ?? next.issues)
    : (next.issues ?? prev.issues);
  return {
    ...prev,
    ...next,
    ...(state !== undefined ? { state } : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(issues !== undefined ? { issues } : {}),
  };
}

/**
 * Merges `GET /session/:id/status` PR bindings without letting a daemon whose
 * live bridge entry is frozen at bind-time regress newer sidecar snapshots or
 * drop shell-hook bindings already observed through the session catalog.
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
  const nextByKey = new Map(nextPrs.map((pr) => [prIdentityKey(pr), pr]));
  const seen = new Set<string>();
  const merged: DaemonSessionPrInfo[] = [];
  for (const prev of prevPrs) {
    const key = prIdentityKey(prev);
    const next = nextByKey.get(key);
    seen.add(key);
    merged.push(next ? mergeSingleStatusPr(prev, next) : prev);
  }
  for (const next of nextPrs) {
    const key = prIdentityKey(next);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(next);
  }
  return merged;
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
      : next.prs;
  const prsUnreadable =
    source === 'status'
      ? (next.prsUnreadable ??
        (prs && prs.length > 0 ? undefined : prev.prsUnreadable))
      : next.prsUnreadable;
  const worktree = next.worktree ?? prev.worktree;
  const branch = next.branch ?? prev.branch;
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
    const sessionKey = logicalSessionKey;
    const owner = sessionOwnerGuard.capture();
    const requestId = ++sessionStatusRequestRef.current;
    worktreeSessionKeyRef.current = sessionKey;
    const isCurrent = () =>
      sessionStatusRequestRef.current === requestId &&
      worktreeSessionKeyRef.current === sessionKey &&
      owner.isCurrent();

    if (sessionContextKind === 'standalone') {
      client
        .getStandaloneSession(sessionId)
        .then((summary) => {
          if ('state' in summary || !isCurrent()) return;
          setSessionWorktree(undefined);
          setSessionBranch(undefined);
          setWorktreeResolvedSessionId(sessionId);
          setSessionStatusDisplayName((prev) => summary.displayName ?? prev);
          setCurrentSessionSummary((prev) =>
            mergeSessionSummary(prev, summary, 'status'),
          );
        })
        .catch(() => undefined);
      return;
    }

    client
      .sessionStatus(sessionId)
      .then((summary) => {
        if (!isCurrent()) return;
        if (sessionContextKind === 'live') {
          setSessionWorktree(undefined);
          setSessionBranch(undefined);
        } else {
          setSessionWorktree(summary.worktree);
          setSessionBranch(summary.branch);
        }
        setWorktreeResolvedSessionId(sessionId);
        setSessionStatusDisplayName((prev) => summary.displayName ?? prev);
        setCurrentSessionSummary((prev) =>
          mergeSessionSummary(prev, summary, 'status'),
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
