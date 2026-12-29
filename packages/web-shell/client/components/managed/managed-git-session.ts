/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { normalizeGitCwd } from './managed-workspace-git';

export function sameRelativeCwd(a: string, b: string): boolean {
  try {
    return normalizeGitCwd(a) === normalizeGitCwd(b);
  } catch {
    return false;
  }
}

export function useManagedGitCatalog(provider: ManagedAgentProvider) {
  // Sidebar reconciliation can replace a newer worktree revision with cached detail.
  const [gitCatalog, setGitCatalog] = useState(
    new Map<string, ManagedAgentSessionSummary>(),
  );
  const clearGitCatalog = useCallback(() => setGitCatalog(new Map()), []);
  const recordGitPage = useCallback(
    (rows: ManagedAgentSessionSummary[]) => {
      const git = provider.gitDiscovery ?? provider.workspaceGit;
      if (!git?.inspectWorkspaceGit && !git?.previewWorkspaceGit) return;
      setGitCatalog((previous) => mergeManagedGitCatalog(previous, rows));
    },
    [provider],
  );
  return { gitCatalog, clearGitCatalog, recordGitPage };
}

export function mergeManagedGitCatalog(
  previous: Map<string, ManagedAgentSessionSummary>,
  rows: ManagedAgentSessionSummary[],
) {
  let next: Map<string, ManagedAgentSessionSummary> | undefined;
  for (const row of rows) {
    const prev = (next ?? previous).get(row.sessionId);
    if (prev === row || (prev && prev.updatedAt > row.updatedAt)) continue;
    next ??= new Map(previous);
    next.set(row.sessionId, row);
  }
  return next ?? previous;
}

export function resolveManagedGitSession(
  target: ManagedAgentSessionSummary | undefined,
  listed: ManagedAgentSessionSummary | undefined,
  discovery = false,
) {
  if (!listed) return target;
  const tree = listed.worktree;
  const detail = target?.worktree;
  if (
    !tree ||
    !detail ||
    tree.id !== detail.id ||
    tree.sessionId !== detail.sessionId ||
    tree.workspaceId !== detail.workspaceId ||
    !sameRelativeCwd(tree.cwdRelative, detail.cwdRelative) ||
    tree.baseCommit !== detail.baseCommit ||
    tree.revision !== detail.revision ||
    tree.branch !== detail.branch ||
    tree.state !== 'ready' ||
    detail.state !== 'ready' ||
    target.workspace?.workspaceId !== tree.workspaceId ||
    !sameRelativeCwd(target.workspace.cwdRelative, tree.cwdRelative) ||
    (target.workspace.state && target.workspace.state !== 'ready')
  )
    return undefined;
  const inspect = discovery
    ? detail.gitInspect !== false
    : tree.gitInspect === true && detail.gitInspect === true;
  if (!tree.gitOperations && !detail.gitOperations)
    return inspect ? listed : undefined;
  const gitOperations =
    Array.isArray(tree.gitOperations) && Array.isArray(detail.gitOperations)
      ? tree.gitOperations.filter((op) => detail.gitOperations!.includes(op))
      : [];
  return {
    ...listed,
    worktree: {
      ...tree,
      gitOperations,
      gitInspect: inspect ? tree.gitInspect : false,
    },
  };
}

function hasManagedGitWorktreeConflict(
  target: ManagedAgentSessionSummary | undefined,
  listed: ManagedAgentSessionSummary | undefined,
): boolean {
  const detail = target?.worktree;
  const tree = listed?.worktree;
  if (!detail || !tree) return false;
  return tree.branch !== detail.branch;
}

export function useManagedGitCatalogSync(
  sessionId: string | undefined,
  lifecycleSummaries: ManagedAgentSessionSummary[],
  unfilteredSessions: ManagedAgentSessionSummary[],
  gitCatalog: Map<string, ManagedAgentSessionSummary>,
  onFetchSession: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary>,
  onRecordPage: (row: ManagedAgentSessionSummary) => void,
  fetchTimeoutMs = 30_000,
) {
  const latest = useRef({
    lifecycleSummaries,
    unfilteredSessions,
    gitCatalog,
    onFetchSession,
    onRecordPage,
  });
  latest.current = {
    lifecycleSummaries,
    unfilteredSessions,
    gitCatalog,
    onFetchSession,
    onRecordPage,
  };
  const findDetail = () => {
    const { lifecycleSummaries: a, unfilteredSessions: b } = latest.current;
    return sessionId
      ? (a.find((s) => s.sessionId === sessionId) ??
          b.find((s) => s.sessionId === sessionId))
      : undefined;
  };
  const hasConflict =
    Boolean(sessionId) &&
    hasManagedGitWorktreeConflict(
      findDetail(),
      sessionId ? gitCatalog.get(sessionId) : undefined,
    );

  useEffect(() => {
    if (!sessionId || !hasConflict) return;
    const controller = new AbortController();
    const { signal } = controller;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const startedAt = Date.now();
      const attempt = new AbortController();
      const onAbort = () => attempt.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      const timeout = setTimeout(() => attempt.abort(), fetchTimeoutMs);
      try {
        const row = await latest.current.onFetchSession(
          sessionId,
          attempt.signal,
        );
        if (cancelled || signal.aborted) return;
        latest.current.onRecordPage(row);
      } catch {
        if (cancelled || signal.aborted) return;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
      }
      if (cancelled) return;
      const delay = Math.max(0, 2_000 - (Date.now() - startedAt));
      timer = setTimeout(() => {
        if (!cancelled) void tick();
      }, delay);
    };
    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [sessionId, hasConflict, fetchTimeoutMs]);
}
