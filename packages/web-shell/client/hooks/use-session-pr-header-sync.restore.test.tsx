// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import {
  getSessionCatalogStore,
  loadSessionCatalogOnce,
} from '../session-catalog/session-catalog-store';
import { restoreSessionStatusSummary } from './use-session-pr-header-sync';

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
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          makeSummary('s1', {
            displayName: 'Stale cached title',
            prs: [
              {
                number: 9,
                url: 'https://github.com/example/repo/pull/9',
                state: 'open',
              },
            ],
          }),
        ],
      } satisfies DaemonSessionListPage)
      .mockResolvedValueOnce({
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

    // Warm the exact catalog query first so dropping `{ fresh: true }` would
    // serve the stale cached PR #9 instead of fetching the fresh PR #11.
    await loadSessionCatalogOnce(args.client, {
      routeKind: 'legacy',
      workspaceCwd: '/repo/demo',
      options: { pageSize: 200 },
    });
    expect(listPage).toHaveBeenCalledTimes(1);

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listPage).toHaveBeenCalledTimes(2);
    expect(args.setSessionWorktree).toHaveBeenCalledWith(worktree);
    expect(args.setSessionBranch).toHaveBeenCalledWith(statusSummary.branch);
    expect(args.setWorktreeResolvedSessionId).toHaveBeenCalledWith('s1');
    // Display-name seeding: pass non-undefined previous titles so reversing
    // `next ?? prev` precedence turns this red, while still verifying both writes.
    const nameSetter = args.setSessionStatusDisplayName as ReturnType<
      typeof vi.fn
    >;
    expect(nameSetter.mock.calls.length).toBe(2);
    expect(nameSetter.mock.calls[0][0]('Earlier title')).toBe('Session s1');
    expect(nameSetter.mock.calls[1][0]('Session s1')).toBe('Catalog title');
    // The fresh catalog row wins over both the cached page (#9) and status (#10).
    const merged = applied(args.setCurrentSessionSummary, statusSummary);
    expect(merged?.prs?.map((pr) => pr.number)).toEqual([11]);
    expect(merged?.displayName).toBe('Catalog title');
    getSessionCatalogStore(args.client).dispose();
  });

  it('fetches the restored catalog row through the qualified route when capabilities advertise it', async () => {
    const statusSummary = makeSummary('s1', {
      displayName: 'Status title',
    });
    const qualified = vi.fn().mockResolvedValue({
      sessions: [makeSummary('s1', { displayName: 'Catalog title' })],
    } satisfies DaemonSessionListPage);
    const args = makeArgs({
      capabilities: {
        features: ['workspace_qualified_rest_core'],
        workspaces: [{ cwd: '/repo/demo', trusted: true }],
      },
    });
    const client = args.client as unknown as {
      sessionStatus: ReturnType<typeof vi.fn>;
      listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
      workspaceByCwd: ReturnType<typeof vi.fn>;
    };
    client.sessionStatus.mockResolvedValue(statusSummary);
    client.workspaceByCwd.mockReturnValue({
      listWorkspaceSessionsPage: qualified,
    });

    restoreSessionStatusSummary(args);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/repo/demo');
    expect(qualified).toHaveBeenCalledWith({ pageSize: 200 });
    const merged = applied(args.setCurrentSessionSummary, statusSummary);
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

  it('ignores a standalone creating-state payload and a superseded request generation', async () => {
    const args = makeArgs({ sessionContextKind: 'standalone' });
    const client = args.client as unknown as {
      getStandaloneSession: ReturnType<typeof vi.fn>;
    };
    client.getStandaloneSession.mockResolvedValue({
      sessionId: 's1',
      state: 'creating',
    });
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
