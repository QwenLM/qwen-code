/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  mergeManagedGitCatalog,
  resolveManagedGitSession,
} from './managed-git-session';

it('rejects an unresolved detail even when the listed worktree matches and allows inspect', () => {
  const listed = {
    sessionId: 's1',
    updatedAt: 20,
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: {
      id: 'wt1',
      sessionId: 's1',
      workspaceId: 'ws',
      cwdRelative: '.',
      baseCommit: 'a'.repeat(40),
      revision: 1,
      state: 'ready',
      gitInspect: true,
    },
  } as unknown as ManagedAgentSessionSummary;
  const detailUnverified = {
    ...listed,
    worktree: { ...listed.worktree, gitInspect: undefined },
  } as ManagedAgentSessionSummary;
  expect(resolveManagedGitSession(detailUnverified, listed)).toBeUndefined();
  expect(resolveManagedGitSession(listed, listed)).toBe(listed);
});

function row(sessionId: string, updatedAt: number, gitInspect: boolean) {
  return {
    sessionId,
    updatedAt,
    worktree: { id: `wt-${sessionId}`, revision: updatedAt, gitInspect },
  } as unknown as ManagedAgentSessionSummary;
}

it('keeps newer list rows over stale pages and returns the same map when nothing changes', () => {
  const revoked = row('s1', 20, false);
  const initial = mergeManagedGitCatalog(new Map(), [revoked]);
  expect(mergeManagedGitCatalog(initial, [row('s1', 10, true)])).toBe(initial);
  expect(mergeManagedGitCatalog(initial, [revoked])).toBe(initial);
  expect(initial.get('s1')).toBe(revoked);

  const later = row('s1', 20, true);
  const replaced = mergeManagedGitCatalog(initial, [later]);
  expect(replaced).not.toBe(initial);
  expect(replaced.get('s1')).toBe(later);
  expect(initial.get('s1')).toBe(revoked);
});
