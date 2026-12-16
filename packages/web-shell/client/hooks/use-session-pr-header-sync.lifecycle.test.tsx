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
import { useSessionPrHeaderSync } from './use-session-pr-header-sync';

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
        branch: { name: 'feat/pr', baseBranch: 'main' },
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
    const setWorktree = vi.fn();
    const setBranch = vi.fn();
    const setDisplayName = vi.fn();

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
        setSessionWorktree: setWorktree,
        setSessionBranch: setBranch,
        setSessionStatusDisplayName: setDisplayName,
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
    // The refresh must actually write the header worktree/branch payload App
    // reads (`path` and `branch || slug`), not just merge the summary.
    expect(setWorktree).toHaveBeenCalledWith({
      slug: 'wt1',
      path: '/repo/wt1',
      branch: 'feat/pr',
    });
    expect(setBranch).toHaveBeenCalledWith({
      name: 'feat/pr',
      baseBranch: 'main',
    });
    // The refresh also seeds the display name; with no name in the payload it
    // must preserve the previous title rather than blanking it.
    const nameCall = setDisplayName.mock.calls.at(-1);
    expect(nameCall).toBeDefined();
    expect(nameCall![0]('Keep existing title')).toBe('Keep existing title');
    expect(latestSummary?.prs?.[0]?.activity?.checks).toBe('failing');
    expect(latestSummary?.displayName).toBe('Session s1');

    // Volatile live-state updates on the workspace must not re-render or clobber PRs.
    const rendersBeforeLiveState = renderCount;
    act(() => {
      getSessionCatalogStore(client).applyLiveState('/repo/demo', [
        {
          sessionId: 's1',
          clientCount: 3,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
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

    // 1) Isolate the `worktreeSessionKeyRef` conjunct: advance only the key ref
    // (without bumping `requestRef`) so dropping the key guard alone fails here;
    // arms (2) and (3) isolate `sessionStatusRequestRef` and `owner.isCurrent()`.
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

  it('refreshes standalone sessions via getStandaloneSession, clears unbound PRs, and resets worktreeResolvedSessionId on logicalSessionKey change', async () => {
    const getStandaloneSession = vi
      .fn()
      .mockResolvedValueOnce(
        makeSummary('standalone-1', {
          worktree: { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' },
          branch: { name: 'feat/pr', baseBranch: 'main' },
          prs: [
            {
              number: 77,
              url: 'https://github.com/example/repo/pull/77',
              state: 'open',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(makeSummary('standalone-1', { prs: [] }));
    const sessionStatus = vi.fn();
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      sessionStatus,
      getStandaloneSession,
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;

    let latestSummary: DaemonSessionSummary | undefined;
    let latestWorktreeResolved: string | undefined;
    let triggerRefresh: (() => void) | undefined;
    const setSessionWorktree = vi.fn();
    const setSessionBranch = vi.fn();
    const requestRef = { current: 0 };
    const keyRef: { current: string | undefined } = { current: 'standalone-A' };

    function Harness({ sid, keyId }: { sid: string; keyId: string }) {
      const [summary, setSummary] = useState<DaemonSessionSummary | undefined>(
        undefined,
      );
      latestSummary = summary;
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: sid,
        workspaceCwd: undefined,
        sessionContextKind: 'standalone',
        logicalSessionKey: keyId,
        canRefresh: true,
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        sessionStatusRequestRef: requestRef,
        worktreeSessionKeyRef: keyRef,
        setCurrentSessionSummary: setSummary,
        setSessionWorktree,
        setSessionBranch,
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
    act(() => root.render(<Harness sid="standalone-1" keyId="standalone-A" />));

    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStandaloneSession).toHaveBeenCalledTimes(1);
    expect(sessionStatus).not.toHaveBeenCalled();
    expect(setSessionWorktree).toHaveBeenLastCalledWith(undefined);
    expect(setSessionBranch).toHaveBeenLastCalledWith(undefined);
    expect(latestWorktreeResolved).toBe('standalone-1');
    expect(latestSummary?.prs?.map((pr) => pr.number)).toEqual([77]);

    // Authoritative empty prs from standalone endpoint clears the bound PR.
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStandaloneSession).toHaveBeenCalledTimes(2);
    expect(latestSummary?.prs).toEqual([]);

    // Switching logicalSessionKey immediately clears worktreeResolvedSessionId.
    act(() => root.render(<Harness sid="standalone-2" keyId="standalone-B" />));
    expect(latestWorktreeResolved).toBeUndefined();
  });
});

describe('useSessionPrHeaderSync refresh gating', () => {
  it('issues no request and does not advance the request generation while canRefresh is false', async () => {
    const sessionStatus = vi.fn().mockResolvedValue(makeSummary('s1'));
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      sessionStatus,
      getStandaloneSession: vi.fn(),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;

    let triggerRefresh: (() => void) | undefined;
    const requestRef = { current: 7 };
    // Seed a value the hook would never write, so "did not advance the ref"
    // cannot pass vacuously.
    const keyRef: { current: string | undefined } = {
      current: 'key-previous',
    };

    function Harness({ canRefresh }: { canRefresh: boolean }) {
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: 's1',
        workspaceCwd: '/repo/demo',
        sessionContextKind: 'workspace',
        logicalSessionKey: 'key-s1',
        canRefresh,
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        sessionStatusRequestRef: requestRef,
        worktreeSessionKeyRef: keyRef,
        setCurrentSessionSummary: vi.fn(),
        setSessionWorktree: vi.fn(),
        setSessionBranch: vi.fn(),
        setSessionStatusDisplayName: vi.fn(),
      });
      triggerRefresh = sync.refresh;
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Harness canRefresh={false} />));

    // Tapping the pill while the transcript is still catching up must not
    // supersede the App's in-flight status request.
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
    });
    expect(sessionStatus).not.toHaveBeenCalled();
    expect(requestRef.current).toBe(7);
    expect(keyRef.current).toBe('key-previous');

    // Once the connection settles the same trigger issues exactly one request.
    act(() => root.render(<Harness canRefresh />));
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionStatus).toHaveBeenCalledTimes(1);
    expect(requestRef.current).toBe(8);
  });

  it('never borrows worktree metadata on the refresh path for a live session', async () => {
    const sessionStatus = vi.fn().mockResolvedValue(
      makeSummary('s1', {
        worktree: { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' },
        branch: { name: 'feat/pr', baseBranch: 'main' },
      }),
    );
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      sessionStatus,
      getStandaloneSession: vi.fn(),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const setWorktree = vi.fn();
    const setBranch = vi.fn();

    let triggerRefresh: (() => void) | undefined;
    function Harness() {
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: 's1',
        workspaceCwd: '/repo/demo',
        sessionContextKind: 'live',
        logicalSessionKey: 'key-s1',
        canRefresh: true,
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        sessionStatusRequestRef: { current: 0 },
        worktreeSessionKeyRef: { current: undefined },
        setCurrentSessionSummary: vi.fn(),
        setSessionWorktree: setWorktree,
        setSessionBranch: setBranch,
        setSessionStatusDisplayName: vi.fn(),
      });
      triggerRefresh = sync.refresh;
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Harness />));
    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionStatus).toHaveBeenCalledTimes(1);
    // A live session does not own the worktree in /status; borrowing it would
    // re-root useWorkspaceFileChanges onto a foreign worktree. React setters are
    // last-wins, so a clear-then-assign regression has to fail here too.
    expect(setWorktree).toHaveBeenCalledTimes(1);
    expect(setWorktree).toHaveBeenLastCalledWith(undefined);
    expect(setBranch).toHaveBeenCalledTimes(1);
    expect(setBranch).toHaveBeenLastCalledWith(undefined);
  });

  it('ignores a creating-state payload on the standalone refresh branch', async () => {
    const getStandaloneSession = vi.fn().mockResolvedValue({
      sessionId: 'standalone-1',
      state: 'creating',
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      sessionStatus: vi.fn(),
      getStandaloneSession,
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const setSessionWorktree = vi.fn();
    const setSessionBranch = vi.fn();
    const setSessionStatusDisplayName = vi.fn();
    let latestSummary: DaemonSessionSummary | undefined;
    let triggerRefresh: (() => void) | undefined;
    let latestWorktreeResolved: string | undefined;
    const requestRef = { current: 0 };
    const keyRef: { current: string | undefined } = { current: 'standalone-A' };

    function Harness() {
      const [summary, setSummary] = useState<DaemonSessionSummary | undefined>(
        makeSummary('standalone-1', {
          prs: [
            {
              number: 77,
              url: 'https://github.com/example/repo/pull/77',
              state: 'open',
            },
          ],
        }),
      );
      latestSummary = summary;
      const sync = useSessionPrHeaderSync({
        client,
        sessionId: 'standalone-1',
        workspaceCwd: undefined,
        sessionContextKind: 'standalone',
        logicalSessionKey: 'standalone-A',
        canRefresh: true,
        sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
        sessionStatusRequestRef: requestRef,
        worktreeSessionKeyRef: keyRef,
        setCurrentSessionSummary: setSummary,
        setSessionWorktree,
        setSessionBranch,
        setSessionStatusDisplayName,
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

    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getStandaloneSession).toHaveBeenCalledTimes(1);
    expect(setSessionWorktree).not.toHaveBeenCalled();
    expect(setSessionBranch).not.toHaveBeenCalled();
    expect(setSessionStatusDisplayName).not.toHaveBeenCalled();
    expect(latestWorktreeResolved).toBeUndefined();
    expect(latestSummary?.prs?.map((pr) => pr.number)).toEqual([77]);
  });
});
