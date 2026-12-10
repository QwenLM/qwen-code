// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionCatalogStore,
  loadSessionCatalogOnce,
} from '../session-catalog/session-catalog-store';
import {
  mergeSessionSummary,
  useSessionPrHeaderSync,
} from './use-session-pr-header-sync';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSummary(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/repo/demo',
    displayName: `Session ${sessionId}`,
    updatedAt: '2026-12-10T06:00:00.000Z',
    clientCount: 1,
    ...overrides,
  };
}

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  document.body.replaceChildren();
});

describe('mergeSessionSummary', () => {
  it('replaces prs authoritatively for catalog updates including unbinding while keeping worktree and title fallbacks', () => {
    const prev = makeSummary('s1', {
      displayName: 'Catalog title',
      worktree: { slug: 'wt', path: '/repo/.wt', branch: 'feat/x' },
      branch: { name: 'feat/x', baseBranch: 'main' },
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });
    const nextWithoutPrs = makeSummary('s1', {
      displayName: undefined,
      worktree: undefined,
      branch: undefined,
      prs: undefined,
    });

    const merged = mergeSessionSummary(prev, nextWithoutPrs, 'catalog');
    expect(merged.prs).toBeUndefined();
    expect(merged.displayName).toBe('Catalog title');
    expect(merged.worktree).toEqual(prev.worktree);
    expect(merged.branch).toEqual(prev.branch);
  });

  it('prevents a frozen bind-time /status snapshot from regressing newer catalog PR activity, terminal state, or shell-hook bindings and normalizes URL casing', () => {
    const newerCatalogSummary = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42/',
          state: 'merged',
          activity: {
            observedAt: '2026-12-10T06:30:00.000Z',
            headSha: 'b'.repeat(40),
            checks: 'passing',
          },
        },
        {
          number: 43,
          url: 'https://github.com/QwenLM/qwen-code/pull/43',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:35:00.000Z',
            headSha: 'c'.repeat(40),
            checks: 'pending',
          },
        },
      ],
    });
    const frozenStatusSummary = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/qwenlm/qwen-code/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            headSha: 'a'.repeat(40),
            checks: 'failing',
            failingChecks: ['CI / old'],
          },
        },
      ],
    });

    const merged = mergeSessionSummary(
      newerCatalogSummary,
      frozenStatusSummary,
      'status',
    );
    expect(merged.prs?.map((pr) => pr.number)).toEqual([42, 43]);
    expect(merged.prs?.[0]?.state).toBe('merged');
    expect(merged.prs?.[0]?.activity?.checks).toBe('passing');
  });

  it('allows a strictly newer /status snapshot to reopen a previously closed PR', () => {
    const closedPrev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            headSha: 'a'.repeat(40),
          },
        },
      ],
    });
    const reopenedNext = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:45:00.000Z',
            headSha: 'b'.repeat(40),
            checks: 'pending',
          },
        },
      ],
    });

    const merged = mergeSessionSummary(closedPrev, reopenedNext, 'status');
    expect(merged.prs?.[0]?.state).toBe('open');
    expect(merged.prs?.[0]?.activity?.checks).toBe('pending');
  });

  it('returns the previous reference only when every summary field is unchanged, and propagates titleSource / waiting-state updates', () => {
    const prev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });
    const identicalClone = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });
    expect(mergeSessionSummary(prev, identicalClone, 'catalog')).toBe(prev);
    expect(mergeSessionSummary(prev, identicalClone, 'status')).toBe(prev);

    const withTitleSource = makeSummary('s1', {
      titleSource: 'manual',
      prs: identicalClone.prs,
    });
    const mergedTitleSource = mergeSessionSummary(
      prev,
      withTitleSource,
      'catalog',
    );
    expect(mergedTitleSource).not.toBe(prev);
    expect(mergedTitleSource.titleSource).toBe('manual');

    const withApproval = makeSummary('s1', {
      isWaitingForPermission: true,
      prs: identicalClone.prs,
    });
    const mergedApproval = mergeSessionSummary(prev, withApproval, 'status');
    expect(mergedApproval).not.toBe(prev);
    expect(mergedApproval.isWaitingForPermission).toBe(true);
  });
});

describe('useSessionPrHeaderSync', () => {
  it('seeds from catalog cache without marking worktree resolved, tracks server catalog updates, ignores live-state noise, and refreshes without rescanning catalog', async () => {
    const listPage = vi.fn().mockResolvedValue({
      sessions: [
        makeSummary('s1', {
          prs: [
            {
              number: 100,
              url: 'https://github.com/example/repo/pull/100',
              state: 'open',
            },
          ],
        }),
      ],
    } satisfies DaemonSessionListPage);
    const sessionStatus = vi.fn().mockResolvedValue(
      makeSummary('s1', {
        displayName: undefined,
        worktree: { slug: 'wt1', path: '/repo/wt1', branch: 'feat/pr' },
        prs: [
          {
            number: 100,
            url: 'https://github.com/example/repo/pull/100',
            state: 'open',
            activity: {
              observedAt: '2026-12-10T06:10:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'failing',
              failingChecks: ['CI / unit'],
            },
          },
        ],
      }),
    );
    const client = {
      listWorkspaceSessionsPage: listPage,
      sessionStatus,
      getStandaloneSession: vi.fn(),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;

    await loadSessionCatalogOnce(client, {
      routeKind: 'legacy',
      workspaceCwd: '/repo/demo',
      options: { pageSize: 200 },
    });
    expect(listPage).toHaveBeenCalledTimes(1);

    let latestSummary: DaemonSessionSummary | undefined;
    let latestWorktreeResolved: string | undefined;
    let renderCount = 0;
    let triggerRefresh: (() => void) | undefined;
    const requestRef = { current: 0 };
    const keyRef: { current: string | undefined } = { current: 'key-s1' };

    function Harness() {
      renderCount += 1;
      const [summary, setSummary] = useState<DaemonSessionSummary | undefined>(
        undefined,
      );
      latestSummary = summary;
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: 's1',
        workspaceCwd: '/repo/demo',
        sessionContextKind: 'workspace',
        logicalSessionKey: 'key-s1',
        canRefresh: true,
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        sessionStatusRequestRef: requestRef,
        worktreeSessionKeyRef: keyRef,
        setCurrentSessionSummary: setSummary,
        setSessionWorktree: vi.fn(),
        setSessionBranch: vi.fn(),
        setSessionStatusDisplayName: vi.fn(),
      });
      triggerRefresh = sync.refresh;
      latestWorktreeResolved = sync.worktreeResolvedSessionId;
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Harness />));

    // Catalog seeding populates PR summary immediately without prematurely
    // claiming worktree metadata has been resolved from /status.
    expect(latestSummary?.prs?.[0]?.number).toBe(100);
    expect(latestWorktreeResolved).toBeUndefined();
    expect(sessionStatus).not.toHaveBeenCalled();

    // Lightweight refresh hits sessionStatus only, resolves worktree readiness,
    // and never rescans 200 catalog rows.
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionStatus).toHaveBeenCalledTimes(1);
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(latestWorktreeResolved).toBe('s1');
    expect(latestSummary?.prs?.[0]?.activity?.checks).toBe('failing');
    expect(latestSummary?.displayName).toBe('Session s1');

    // Volatile live-state updates on the workspace must not re-render or clobber PRs.
    const rendersBeforeLiveState = renderCount;
    act(() => {
      getSessionCatalogStore(client).applyLiveState('/repo/demo', [
        {
          sessionId: 's1',
          workspaceCwd: '/repo/demo',
          clientCount: 3,
          hasActivePrompt: true,
          updatedAt: '2026-12-10T06:15:00.000Z',
        },
      ]);
    });
    expect(renderCount).toBe(rendersBeforeLiveState);
    expect(latestSummary?.prs?.[0]?.activity?.checks).toBe('failing');

    // A later server catalog update refreshes the in-session summary too.
    listPage.mockResolvedValueOnce({
      sessions: [
        makeSummary('s1', {
          prs: [
            {
              number: 100,
              url: 'https://github.com/example/repo/pull/100',
              state: 'merged',
            },
          ],
        }),
      ],
    } satisfies DaemonSessionListPage);
    await act(async () => {
      await loadSessionCatalogOnce(
        client,
        {
          routeKind: 'legacy',
          workspaceCwd: '/repo/demo',
          options: { pageSize: 200 },
        },
        { fresh: true },
      );
    });
    expect(latestSummary?.prs?.[0]?.state).toBe('merged');
    expect(latestSummary?.worktree?.branch).toBe('feat/pr');

    // A refresh failure keeps the last good snapshot intact.
    sessionStatus.mockRejectedValueOnce(new Error('HTTP 503'));
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSummary?.prs?.[0]?.state).toBe('merged');

    getSessionCatalogStore(client).dispose();
  });

  it('drops delayed responses on session switch, superseded requestId, and stale owner without remounting', async () => {
    const delayedFirst = deferred<DaemonSessionSummary>();
    const delayedSecond = deferred<DaemonSessionSummary>();
    const delayedOwner = deferred<DaemonSessionSummary>();
    let call = 0;
    const sessionStatus = vi.fn().mockImplementation(() => {
      call += 1;
      if (call === 1) return delayedFirst.promise;
      if (call === 2) return delayedSecond.promise;
      return delayedOwner.promise;
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      sessionStatus,
      getStandaloneSession: vi.fn(),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;

    let latestSummary: DaemonSessionSummary | undefined;
    let setExternalSummary:
      | ((value: DaemonSessionSummary | undefined) => void)
      | undefined;
    let triggerRefresh: (() => void) | undefined;
    let ownerCurrent = true;
    const requestRef = { current: 0 };
    const keyRef: { current: string | undefined } = { current: 'key-A' };
    const setWorktree = vi.fn();
    const setDisplayName = vi.fn();

    // Single mounted Harness (no React key change) shares one state setter,
    // mirroring App.tsx so every guard is load-bearing.
    function Harness({ sid, keyId }: { sid: string; keyId: string }) {
      const [summary, setSummary] = useState<DaemonSessionSummary | undefined>(
        () =>
          makeSummary('sA', {
            prs: [
              {
                number: 101,
                url: 'https://github.com/example/repo/pull/101',
                state: 'open',
              },
            ],
          }),
      );
      latestSummary = summary;
      setExternalSummary = setSummary;
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: sid,
        workspaceCwd: '/repo/demo',
        sessionContextKind: 'workspace',
        logicalSessionKey: keyId,
        canRefresh: true,
        sessionOwnerGuard: {
          capture: () => {
            const captured = ownerCurrent;
            return { isCurrent: () => captured && ownerCurrent };
          },
        },
        sessionStatusRequestRef: requestRef,
        worktreeSessionKeyRef: keyRef,
        setCurrentSessionSummary: setSummary,
        setSessionWorktree: setWorktree,
        setSessionBranch: vi.fn(),
        setSessionStatusDisplayName: setDisplayName,
      });
      triggerRefresh = sync.refresh;
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Harness sid="sA" keyId="key-A" />));

    // 1) In-flight session A request followed by switching to session B.
    act(() => triggerRefresh?.());
    keyRef.current = 'key-B';
    act(() => {
      setExternalSummary?.(
        makeSummary('sB', {
          prs: [
            {
              number: 202,
              url: 'https://github.com/example/repo/pull/202',
              state: 'open',
            },
          ],
        }),
      );
      root.render(<Harness sid="sB" keyId="key-B" />);
    });
    await act(async () => {
      delayedFirst.resolve(
        makeSummary('sA', {
          prs: [
            {
              number: 999,
              url: 'https://github.com/example/repo/pull/999',
              state: 'closed',
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSummary?.sessionId).toBe('sB');
    expect(latestSummary?.prs?.map((pr) => pr.number)).toEqual([202]);
    expect(setWorktree).not.toHaveBeenCalled();

    // 2) Two overlapping requests for session B: older requestId is dropped
    // once the newer request advances sessionStatusRequestRef.
    act(() => triggerRefresh?.());
    act(() => triggerRefresh?.());
    await act(async () => {
      delayedSecond.resolve(
        makeSummary('sB', {
          prs: [
            {
              number: 888,
              url: 'https://github.com/example/repo/pull/888',
              state: 'closed',
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSummary?.prs?.map((pr) => pr.number)).toEqual([202]);
    expect(setWorktree).not.toHaveBeenCalled();
    expect(setDisplayName).not.toHaveBeenCalled();

    // 3) Owner becomes non-current before the newest request settles.
    ownerCurrent = false;
    await act(async () => {
      delayedOwner.resolve(
        makeSummary('sB', {
          prs: [
            {
              number: 777,
              url: 'https://github.com/example/repo/pull/777',
              state: 'closed',
            },
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSummary?.prs?.map((pr) => pr.number)).toEqual([202]);
    expect(setWorktree).not.toHaveBeenCalled();
    expect(setDisplayName).not.toHaveBeenCalled();
  });
});
