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
  restoreSessionStatusSummary,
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

  it('refreshes standalone sessions via getStandaloneSession, clears unbound PRs, and resets worktreeResolvedSessionId on logicalSessionKey change', async () => {
    const getStandaloneSession = vi
      .fn()
      .mockResolvedValueOnce(
        makeSummary('standalone-1', {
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
    act(() => root.render(<Harness sid="standalone-1" keyId="standalone-A" />));

    await act(async () => {
      triggerRefresh?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStandaloneSession).toHaveBeenCalledTimes(1);
    expect(sessionStatus).not.toHaveBeenCalled();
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

describe('restoreSessionStatusSummary', () => {
  function makeArgs(overrides: Record<string, unknown> = {}) {
    const client = {
      sessionStatus: vi.fn(),
      getStandaloneSession: vi.fn(),
      listWorkspaceSessionsPage: vi.fn(),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const args = {
      client,
      sessionId: 's1' as string | undefined,
      sessionContextKind: 'workspace' as string | undefined,
      logicalSessionKey: 'key-s1' as string | undefined,
      connectionStatus: 'connected',
      loadingTranscript: false as boolean | undefined,
      catchingUp: false as boolean | undefined,
      sessionOwnerGuard: { capture: () => ({ isCurrent: () => true }) },
      sessionStatusRequestRef: { current: 0 },
      worktreeSessionKeyRef: { current: undefined as string | undefined },
      setCurrentSessionSummary: vi.fn(),
      setSessionWorktree: vi.fn(),
      setSessionBranch: vi.fn(),
      setSessionStatusDisplayName: vi.fn(),
      setWorktreeResolvedSessionId: vi.fn(),
      ...overrides,
    };
    return args;
  }

  /** Applies a functional setState argument the way React would. */
  function applied(
    setter: ReturnType<typeof vi.fn>,
    prev: DaemonSessionSummary | undefined,
  ): DaemonSessionSummary | undefined {
    const arg = setter.mock.calls.at(-1)?.[0];
    return typeof arg === 'function' ? arg(prev) : arg;
  }

  it('clears every session-scoped state when the session id disappears', () => {
    const args = makeArgs({ sessionId: undefined });
    restoreSessionStatusSummary(args);

    expect(args.setSessionWorktree).toHaveBeenCalledWith(undefined);
    expect(args.setSessionBranch).toHaveBeenCalledWith(undefined);
    expect(args.setWorktreeResolvedSessionId).toHaveBeenCalledWith(undefined);
    expect(args.setSessionStatusDisplayName).toHaveBeenCalledWith(undefined);
    expect(args.setCurrentSessionSummary).toHaveBeenCalledWith(undefined);
    expect(args.sessionStatusRequestRef.current).toBe(1);
    expect(args.worktreeSessionKeyRef.current).toBe('key-s1');
    expect(
      (args.client as unknown as { sessionStatus: ReturnType<typeof vi.fn> })
        .sessionStatus,
    ).not.toHaveBeenCalled();
  });

  it('advances the request generation but fetches nothing while disconnected, loading or catching up', () => {
    for (const gate of [
      { connectionStatus: 'connecting' },
      { loadingTranscript: true },
      { catchingUp: true },
      { loadingTranscript: undefined, catchingUp: undefined },
    ]) {
      const args = makeArgs(gate);
      const shouldFetch =
        gate.connectionStatus !== 'connecting' &&
        gate.loadingTranscript !== true &&
        gate.catchingUp !== true;
      (
        args.client as unknown as {
          sessionStatus: ReturnType<typeof vi.fn>;
        }
      ).sessionStatus.mockResolvedValue(makeSummary('s1'));
      restoreSessionStatusSummary(args);
      expect(args.sessionStatusRequestRef.current).toBe(1);
      expect(args.setSessionWorktree).not.toHaveBeenCalled();
      expect(
        (args.client as unknown as { sessionStatus: ReturnType<typeof vi.fn> })
          .sessionStatus,
      ).toHaveBeenCalledTimes(shouldFetch ? 1 : 0);
    }
  });

  it('restores worktree and branch for a workspace session and then merges the fresh catalog row', async () => {
    const worktree = { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' };
    const statusSummary = makeSummary('s1', {
      worktree,
      branch: { name: 'feat/pr', baseBranch: 'main' },
      prs: [
        {
          number: 10,
          url: 'https://github.com/example/repo/pull/10',
          state: 'open',
        },
      ],
    });
    const listPage = vi.fn().mockResolvedValue({
      sessions: [
        makeSummary('s1', {
          displayName: 'Catalog title',
          prs: [
            {
              number: 11,
              url: 'https://github.com/example/repo/pull/11',
              state: 'open',
            },
          ],
        }),
      ],
    } satisfies DaemonSessionListPage);
    const args = makeArgs();
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
      listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
    };
    client.sessionStatus.mockResolvedValue(statusSummary);
    client.listWorkspaceSessionsPage = listPage;

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(args.setSessionWorktree).toHaveBeenCalledWith(worktree);
    expect(args.setSessionBranch).toHaveBeenCalledWith(statusSummary.branch);
    expect(args.setWorktreeResolvedSessionId).toHaveBeenCalledWith('s1');
    // Display-name seeding: the status snapshot name first, then the catalog
    // row's title overriding it. Deleting either write must turn this red.
    const nameSetter = args.setSessionStatusDisplayName as ReturnType<
      typeof vi.fn
    >;
    expect(nameSetter.mock.calls.length).toBe(2);
    expect(nameSetter.mock.calls[0][0](undefined)).toBe('Session s1');
    expect(nameSetter.mock.calls[1][0](undefined)).toBe('Catalog title');
    // The catalog row wins over the status snapshot for the PR list.
    const merged = applied(args.setCurrentSessionSummary, statusSummary);
    expect(merged?.prs?.map((pr) => pr.number)).toEqual([11]);
    expect(merged?.displayName).toBe('Catalog title');
    getSessionCatalogStore(args.client).dispose();
  });

  it('never borrows worktree metadata for a live session and skips the catalog rescan', async () => {
    const args = makeArgs({ sessionContextKind: 'live' });
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
      listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
    };
    client.sessionStatus.mockResolvedValue(
      makeSummary('s1', {
        worktree: { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' },
      }),
    );

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(args.setSessionWorktree).toHaveBeenCalledWith(undefined);
    expect(args.setSessionBranch).toHaveBeenCalledWith(undefined);
    expect(args.setWorktreeResolvedSessionId).toHaveBeenCalledWith('s1');
    expect(client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  it('uses the authoritative standalone endpoint without worktree metadata', async () => {
    const args = makeArgs({ sessionContextKind: 'standalone' });
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
      getStandaloneSession: ReturnType<typeof vi.fn>;
    };
    client.getStandaloneSession.mockResolvedValue(
      makeSummary('s1', {
        worktree: { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' },
        prs: [],
      }),
    );

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.getStandaloneSession).toHaveBeenCalledWith('s1');
    expect(client.sessionStatus).not.toHaveBeenCalled();
    expect(args.setSessionWorktree).toHaveBeenCalledWith(undefined);
    // Standalone success seeds the display name from the authoritative payload.
    const standaloneNameSetter = args.setSessionStatusDisplayName as ReturnType<
      typeof vi.fn
    >;
    expect(standaloneNameSetter.mock.calls.length).toBe(1);
    expect(standaloneNameSetter.mock.calls[0][0](undefined)).toBe('Session s1');
    // `standalone` replaces prs authoritatively, so an empty list unbinds.
    const prev = makeSummary('s1', {
      prs: [
        {
          number: 9,
          url: 'https://github.com/example/repo/pull/9',
          state: 'open',
        },
      ],
    });
    expect(applied(args.setCurrentSessionSummary, prev)?.prs).toEqual([]);
  });

  it('ignores a standalone error-state payload and a superseded request generation', async () => {
    const args = makeArgs({ sessionContextKind: 'standalone' });
    const client = args.client as unknown as {
      getStandaloneSession: ReturnType<typeof vi.fn>;
    };
    client.getStandaloneSession.mockResolvedValue({ state: 'error' });
    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(args.setCurrentSessionSummary).not.toHaveBeenCalled();

    const late = makeArgs({ sessionContextKind: 'standalone' });
    const lateClient = late.client as unknown as {
      getStandaloneSession: ReturnType<typeof vi.fn>;
    };
    const pending = deferred<DaemonSessionSummary>();
    lateClient.getStandaloneSession.mockReturnValue(pending.promise);
    restoreSessionStatusSummary(late);
    // A newer request for another session supersedes this one.
    late.sessionStatusRequestRef.current += 1;
    await act(async () => {
      pending.resolve(makeSummary('s1'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(late.setCurrentSessionSummary).not.toHaveBeenCalled();
    expect(late.setSessionWorktree).not.toHaveBeenCalled();
  });

  it('clears worktree readiness when the status refresh fails, but keeps the PR snapshot', async () => {
    const args = makeArgs();
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
    };
    client.sessionStatus.mockRejectedValue(new Error('HTTP 503'));

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(args.setSessionWorktree).toHaveBeenCalledWith(undefined);
    expect(args.setSessionBranch).toHaveBeenCalledWith(undefined);
    expect(args.setWorktreeResolvedSessionId).toHaveBeenCalledWith(undefined);
    // A failed refresh must not blank the PR summary the catalog already holds.
    expect(args.setCurrentSessionSummary).not.toHaveBeenCalled();
  });

  it('drops a successful restore once the captured session owner is no longer current', async () => {
    let ownerCurrent = true;
    const args = makeArgs({
      sessionOwnerGuard: {
        capture: () => {
          const captured = ownerCurrent;
          return { isCurrent: () => captured && ownerCurrent };
        },
      },
    });
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
      listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
    };
    const pending = deferred<DaemonSessionSummary>();
    client.sessionStatus.mockReturnValue(pending.promise);
    // The catalog read is a shared, deduplicated resource, so a stale owner
    // still lets it run; only applying its result is gated. Serve a row that
    // would visibly change the PR list if the second guard were missing.
    client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        makeSummary('s1', {
          prs: [
            {
              number: 999,
              url: 'https://github.com/example/repo/pull/999',
              state: 'open',
            },
          ],
        }),
      ],
    } satisfies DaemonSessionListPage);

    restoreSessionStatusSummary(args);
    // The session owner hands off before the response lands.
    ownerCurrent = false;
    await act(async () => {
      pending.resolve(
        makeSummary('s1', {
          worktree: { slug: 'wt', path: '/repo/wt', branch: 'feat/pr' },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(args.setSessionWorktree).not.toHaveBeenCalled();
    expect(args.setSessionBranch).not.toHaveBeenCalled();
    expect(args.setWorktreeResolvedSessionId).not.toHaveBeenCalled();
    expect(args.setCurrentSessionSummary).not.toHaveBeenCalled();
    expect(args.setSessionStatusDisplayName).not.toHaveBeenCalled();
    // Only the apply is owner-gated: the shared catalog read still runs, so a
    // regression that skips it must not hide behind the negatives above.
    expect(args.client.listWorkspaceSessionsPage).toHaveBeenCalled();
    getSessionCatalogStore(args.client).dispose();
  });

  it('drops a failed restore once the captured session owner is no longer current', async () => {
    let ownerCurrent = true;
    const args = makeArgs({
      sessionOwnerGuard: {
        capture: () => {
          const captured = ownerCurrent;
          return { isCurrent: () => captured && ownerCurrent };
        },
      },
    });
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
    };
    const pending = deferred<DaemonSessionSummary>();
    client.sessionStatus.mockReturnValue(pending.promise);

    restoreSessionStatusSummary(args);
    ownerCurrent = false;
    await act(async () => {
      pending.reject(new Error('HTTP 503'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(args.setSessionWorktree).not.toHaveBeenCalled();
    expect(args.setSessionBranch).not.toHaveBeenCalled();
    expect(args.setWorktreeResolvedSessionId).not.toHaveBeenCalled();
  });

  it('drops a failed refresh that a newer session already superseded', async () => {
    const args = makeArgs();
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
    };
    const pending = deferred<DaemonSessionSummary>();
    client.sessionStatus.mockReturnValue(pending.promise);
    restoreSessionStatusSummary(args);
    args.worktreeSessionKeyRef.current = 'key-s2';
    await act(async () => {
      pending.reject(new Error('HTTP 503'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(args.setSessionWorktree).not.toHaveBeenCalled();
    expect(args.setWorktreeResolvedSessionId).not.toHaveBeenCalled();
  });
  it('keeps the last good standalone snapshot when the restore request rejects', async () => {
    const args = makeArgs({ sessionContextKind: 'standalone' });
    const client = args.client as unknown as {
      getStandaloneSession: ReturnType<typeof vi.fn>;
    };
    const requestRef = args.sessionStatusRequestRef as { current: number };
    const before = requestRef.current;
    client.getStandaloneSession.mockRejectedValue(new Error('HTTP 503'));

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // A transient failure must not blank the header entry or the seeded title.
    expect(requestRef.current).toBeGreaterThan(before);
    expect(args.setCurrentSessionSummary).not.toHaveBeenCalled();
    expect(args.setSessionWorktree).not.toHaveBeenCalled();
    expect(args.setSessionBranch).not.toHaveBeenCalled();
    expect(args.setWorktreeResolvedSessionId).not.toHaveBeenCalled();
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

  it('ignores an error envelope on the standalone refresh branch', async () => {
    const getStandaloneSession = vi.fn().mockResolvedValue({ state: 'error' });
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
