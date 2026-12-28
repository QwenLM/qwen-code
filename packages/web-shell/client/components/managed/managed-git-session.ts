/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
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
      if (
        !(provider.gitDiscovery ?? provider.workspaceGit)?.inspectWorkspaceGit
      )
        return;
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
    (!discovery && tree.gitInspect !== true) ||
    tree.state !== 'ready' ||
    (discovery ? detail.gitInspect === false : detail.gitInspect !== true) ||
    detail.state !== 'ready' ||
    target.workspace?.workspaceId !== tree.workspaceId ||
    !sameRelativeCwd(target.workspace.cwdRelative, tree.cwdRelative) ||
    (target.workspace.state && target.workspace.state !== 'ready')
  )
    return undefined;
  return listed;
}
