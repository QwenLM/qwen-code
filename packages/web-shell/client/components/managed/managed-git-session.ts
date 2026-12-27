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

export function useManagedGitCatalog(provider: ManagedAgentProvider) {
  // Sidebar reconciliation can replace a newer worktree revision with cached detail.
  const [gitCatalog, setGitCatalog] = useState(
    () => new Map<string, ManagedAgentSessionSummary>(),
  );
  const recordGitPage = useCallback(
    (rows: ManagedAgentSessionSummary[]) => {
      if (
        !(provider.gitDiscovery ?? provider.workspaceGit)?.inspectWorkspaceGit
      )
        return;
      setGitCatalog((previous) => {
        const next = new Map(previous);
        for (const row of rows) next.set(row.sessionId, row);
        return next;
      });
    },
    [provider],
  );
  return { gitCatalog, setGitCatalog, recordGitPage };
}

export function resolveManagedGitSession(
  target: ManagedAgentSessionSummary | undefined,
  listed: ManagedAgentSessionSummary | undefined,
  discovery: boolean,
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
    tree.cwdRelative !== detail.cwdRelative ||
    tree.baseCommit !== detail.baseCommit ||
    tree.revision !== detail.revision ||
    (discovery ? detail.gitInspect === false : detail.gitInspect !== true) ||
    detail.state !== 'ready' ||
    target.workspace?.workspaceId !== tree.workspaceId ||
    target.workspace.cwdRelative !== tree.cwdRelative ||
    (target.workspace.state && target.workspace.state !== 'ready')
  )
    return undefined;
  return listed;
}
