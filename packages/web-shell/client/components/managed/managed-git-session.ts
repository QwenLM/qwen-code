/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { isNonRetryableClientError } from './managed-request-error';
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

function matchesWorktree(
  session: ManagedAgentSessionSummary,
  tree: ManagedSessionWorktree,
) {
  const { workspace, worktree } = session;
  return (
    session.sessionId === tree.sessionId &&
    workspace?.workspaceId === tree.workspaceId &&
    (!workspace.state || workspace.state === 'ready') &&
    sameRelativeCwd(workspace.cwdRelative, tree.cwdRelative) &&
    worktree?.state === 'ready' &&
    worktree.id === tree.id &&
    worktree.sessionId === tree.sessionId &&
    worktree.workspaceId === tree.workspaceId &&
    sameRelativeCwd(worktree.cwdRelative, tree.cwdRelative) &&
    worktree.baseCommit === tree.baseCommit &&
    worktree.revision === tree.revision
  );
}

export function resolveManagedGitSession(
  target: ManagedAgentSessionSummary | undefined,
  listed: ManagedAgentSessionSummary | undefined,
  discovery = false,
  confirmed?: ManagedAgentSessionSummary,
) {
  if (!listed) return target;
  const tree = listed.worktree;
  const detail = target?.worktree;
  if (
    !tree ||
    !detail ||
    !matchesWorktree(target, tree) ||
    !matchesWorktree(listed, tree)
  )
    return undefined;

  const sources = [tree, detail];
  let branch = tree.branch;
  if (branch !== detail.branch) {
    const fresh = confirmed?.worktree;
    if (
      !fresh ||
      !matchesWorktree(confirmed, tree) ||
      confirmed.updatedAt < Math.max(listed.updatedAt, target.updatedAt) ||
      (fresh.branch !== branch && fresh.branch !== detail.branch)
    )
      return undefined;
    // A targeted detail read can confirm the branch, never replace the list grant.
    branch = fresh.branch;
    sources.push(fresh);
  }

  const inspect = sources.every((source) =>
    discovery ? source.gitInspect !== false : source.gitInspect === true,
  );
  if (
    sources.every((source) => !source.gitOperations) &&
    branch === tree.branch
  )
    return inspect ? listed : undefined;
  const gitOperations = Array.isArray(tree.gitOperations)
    ? tree.gitOperations.filter((op) =>
        sources.every(
          (source) =>
            Array.isArray(source.gitOperations) &&
            source.gitOperations.includes(op),
        ),
      )
    : [];
  return {
    ...listed,
    worktree: {
      ...tree,
      branch,
      gitOperations,
      gitInspect: inspect ? tree.gitInspect : false,
    },
  };
}

export function useManagedGitCatalogSync(
  target: ManagedAgentSessionSummary | undefined,
  listed: ManagedAgentSessionSummary | undefined,
  onFetchSession?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary>,
  discovery = false,
) {
  const fetchSession = useRef(onFetchSession);
  fetchSession.current = onFetchSession;
  const tree = listed?.worktree;
  const sessionId = target?.sessionId;
  const key =
    target?.worktree &&
    tree &&
    target.worktree.branch !== tree.branch &&
    matchesWorktree(target, tree) &&
    matchesWorktree(listed, tree)
      ? JSON.stringify([
          tree,
          listed.updatedAt,
          target.worktree,
          target.updatedAt,
        ])
      : undefined;
  const [confirmed, setConfirmed] = useState<{
    key: string;
    row: ManagedAgentSessionSummary;
  }>();
  if (confirmed && confirmed.key !== key) setConfirmed(undefined);

  useEffect(() => {
    if (!sessionId || !key) return;
    let timer: ReturnType<typeof setTimeout>;
    let active: AbortController;
    const tick = async () => {
      const load = fetchSession.current;
      if (!load) return;
      const startedAt = Date.now();
      const attempt = new AbortController();
      active = attempt;
      const retry = () => {
        timer = setTimeout(tick, Math.max(0, 2_000 - (Date.now() - startedAt)));
      };
      timer = setTimeout(() => {
        attempt.abort();
        retry();
      }, 30_000);
      try {
        const row = await load(sessionId, attempt.signal);
        if (attempt.signal.aborted) return;
        clearTimeout(timer);
        setConfirmed({ key, row });
      } catch (error) {
        if (attempt.signal.aborted) return;
        clearTimeout(timer);
        if (!isNonRetryableClientError(error)) retry();
      }
    };
    void tick();
    return () => {
      clearTimeout(timer);
      active?.abort();
    };
  }, [sessionId, key]);

  return resolveManagedGitSession(
    target,
    listed,
    discovery,
    confirmed?.key === key ? confirmed?.row : undefined,
  );
}
