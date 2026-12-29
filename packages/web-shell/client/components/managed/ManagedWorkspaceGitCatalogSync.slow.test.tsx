// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import {
  resolveManagedGitSession,
  useManagedGitCatalogSync,
} from './managed-git-session';

const base = 'a'.repeat(40);
const mkRow = (branch: string) =>
  ({
    sessionId: 's1',
    updatedAt: 1,
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: {
      sessionId: 's1',
      workspaceId: 'ws',
      cwdRelative: '.',
      id: 'tree',
      revision: 1,
      branch,
      baseCommit: base,
      state: 'ready',
      gitInspect: true,
    },
  }) as unknown as ManagedAgentSessionSummary;

it('never aborts a slow in-flight list fetch and refreshes again after settle while mismatch persists', () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  let fetches = 0;
  let resolvedDefined = true;

  function HookHost({
    listedBranch,
    listLoading,
  }: {
    listedBranch: string;
    listLoading: boolean;
  }) {
    // Fresh array references on every render, mimicking list effect setSessions churn
    const detailRows = [mkRow('other-branch')];
    const listedRows = [mkRow(listedBranch)];
    const listedMap = new Map([['s1', listedRows[0]]]);
    useManagedGitCatalogSync(
      's1',
      detailRows,
      listedRows,
      listedMap,
      false,
      () => {
        fetches += 1;
      },
      listLoading,
    );
    resolvedDefined = Boolean(
      resolveManagedGitSession(detailRows[0], listedMap.get('s1')),
    );
    return null;
  }

  const render = (listedBranch: string, listLoading: boolean) => {
    act(() => {
      root.render(
        <HookHost listedBranch={listedBranch} listLoading={listLoading} />,
      );
    });
  };

  try {
    render('main', false);
    expect(fetches).toBe(0);

    // Detail moved to other-branch while catalog still lists main: first refresh fires immediately
    render('main', false);
    // First effect run had resolved row ('main'/'main'); trigger mismatch via rerender with new refs
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(fetches).toBe(1);

    // List fetch in flight for 5s (slow server worktree verification); array identities churn repeatedly
    for (let i = 0; i < 10; i++) {
      render('main', true);
      act(() => {
        vi.advanceTimersByTime(500);
      });
    }
    expect(fetches).toBe(1); // must NOT re-trigger and abort the slow in-flight list fetch

    // Slow fetch settles at t=5000ms (> 2s cooldown already elapsed) still stale: retry allowed right after settle
    render('main', false);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(fetches).toBe(2);

    // Fast settle 100ms after second trigger while STILL stale: min 2s spacing is enforced from last trigger
    render('main', true);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    render('main', false);
    act(() => {
      vi.advanceTimersByTime(1899);
    });
    expect(fetches).toBe(2);
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(fetches).toBe(3);

    // Third list fetch in flight for 3s: must not be interrupted
    render('main', true);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(fetches).toBe(3);

    // List finally converges to detail branch -> resolved, sync stops
    render('other-branch', false);
    expect(resolvedDefined).toBe(true);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(fetches).toBe(3);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
