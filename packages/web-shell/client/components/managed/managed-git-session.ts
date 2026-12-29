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

export function useManagedGitCatalogSync(
  sessionId: string | undefined,
  lifecycleSummaries: ManagedAgentSessionSummary[],
  unfilteredSessions: ManagedAgentSessionSummary[],
  gitCatalog: Map<string, ManagedAgentSessionSummary>,
  discovery: boolean,
  onRefreshList: () => void,
  listLoading = false,
) {
  const refreshRef = useRef(onRefreshList);
  refreshRef.current = onRefreshList;
  const lastRefresh = useRef(0);
  useEffect(() => {
    if (!sessionId || listLoading) return;
    const listed = gitCatalog.get(sessionId);
    if (!listed) return;
    const detail =
      lifecycleSummaries.find((s) => s.sessionId === sessionId) ??
      unfilteredSessions.find((s) => s.sessionId === sessionId);
    if (resolveManagedGitSession(detail, listed, discovery)) return;
    const delay = Math.max(0, 2_000 - (Date.now() - lastRefresh.current));
    const timer = setTimeout(() => {
      lastRefresh.current = Date.now();
      refreshRef.current();
    }, delay);
    return () => clearTimeout(timer);
  }, [
    sessionId,
    lifecycleSummaries,
    unfilteredSessions,
    gitCatalog,
    discovery,
    listLoading,
  ]);
}
