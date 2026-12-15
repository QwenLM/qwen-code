// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  MAX_AUTO_ADVANCE_PAGES,
  mergeWorkspaceSessionPages,
  useWorkspaceSessionPages,
  type UseWorkspaceSessionPagesOptions,
  type UseWorkspaceSessionPagesResult,
} from './use-workspace-session-pages';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo',
    displayName: `Session ${id}`,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mountHook(initialProps: UseWorkspaceSessionPagesOptions) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  let latest!: UseWorkspaceSessionPagesResult;

  function Harness(props: UseWorkspaceSessionPagesOptions) {
    const result = useWorkspaceSessionPages(props);
    useEffect(() => {
      latest = result;
    });
    latest = result;
    return null;
  }

  const render = (props: UseWorkspaceSessionPagesOptions) => {
    act(() => {
      root!.render(<Harness {...props} />);
    });
  };

  render(initialProps);
  return {
    get current() {
      return latest;
    },
    rerender: render,
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      root = null;
    },
  };
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe('mergeWorkspaceSessionPages', () => {
  it('returns page 1 directly when there are no extra sessions', () => {
    const page1 = [makeSession('s1')];
    expect(mergeWorkspaceSessionPages(page1, [], '/repo')).toBe(page1);
  });

  it('prefers fresh page 1 rows on duplicate ids and backfills missing workspaceCwd', () => {
    const page1 = [makeSession('s1', { displayName: 'Fresh S1' })];
    const extra = [
      makeSession('s1', { displayName: 'Stale S1' }),
      makeSession('s2', { workspaceCwd: '' }),
    ];
    const merged = mergeWorkspaceSessionPages(page1, extra, '/repo');
    expect(
      merged.map((s) => [s.sessionId, s.displayName, s.workspaceCwd]),
    ).toEqual([
      ['s1', 'Fresh S1', '/repo'],
      ['s2', 'Session s2', '/repo'],
    ]);
  });
});

describe('useWorkspaceSessionPages', () => {
  it('fetches subsequent pages via qualified workspaceByCwd route and deduplicates against page 1 refreshes', async () => {
    const listPage = vi
      .fn<
        (opts?: DaemonSessionListPageOptions) => Promise<DaemonSessionListPage>
      >()
      .mockResolvedValueOnce({
        sessions: [makeSession('s3', { workspaceCwd: '' }), makeSession('s4')],
        nextCursor: 'c3',
      })
      .mockResolvedValueOnce({
        sessions: [makeSession('s5')],
        nextCursor: undefined,
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({ listWorkspaceSessionsPage: listPage })),
    } as unknown as DaemonClient;

    const page1 = [makeSession('s1'), makeSession('s2')];
    const baseProps: UseWorkspaceSessionPagesOptions = {
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: page1,
      firstPageNextCursor: 'c2',
      pageOptions: {
        pageSize: 1000,
        archiveState: 'active',
        view: 'organized',
        group: 'all',
      },
      enabled: true,
      scopeKey: '/repo|default',
    };

    const hook = mountHook(baseProps);
    expect(hook.current.sessions).toBe(page1);
    expect(hook.current.hasMore).toBe(true);
    expect(hook.current.nextCursor).toBe('c2');

    let loadResult!: { addedSessions: number; addedTopLevel: number };
    await act(async () => {
      loadResult = await hook.current.loadMore();
    });
    expect(loadResult).toEqual({ addedSessions: 2, addedTopLevel: 2 });
    expect(listPage).toHaveBeenCalledWith({
      pageSize: 1000,
      archiveState: 'active',
      view: 'organized',
      group: 'all',
      cursor: 'c2',
    });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      's1',
      's2',
      's3',
      's4',
    ]);
    expect(hook.current.sessions[2]?.workspaceCwd).toBe('/repo');
    expect(hook.current.hasMore).toBe(true);
    expect(hook.current.nextCursor).toBe('c3');

    // Simulate a live update promoting s3 into page 1 with a new title.
    hook.rerender({
      ...baseProps,
      firstPageSessions: [
        makeSession('s3', { displayName: 'Updated S3' }),
        makeSession('s1'),
        makeSession('s2'),
      ],
    });
    expect(
      hook.current.sessions.map((s) => [s.sessionId, s.displayName]),
    ).toEqual([
      ['s3', 'Updated S3'],
      ['s1', 'Session s1'],
      ['s2', 'Session s2'],
      ['s4', 'Session s4'],
    ]);

    await act(async () => {
      await hook.current.loadMore();
    });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      's3',
      's1',
      's2',
      's4',
      's5',
    ]);
    expect(hook.current.hasMore).toBe(false);
    expect(hook.current.nextCursor).toBeUndefined();
  });

  it('auto-advances across pages containing only sub-sessions of known parents and guards cursor cycles', async () => {
    const listPage = vi
      .fn<
        (
          cwd: string,
          opts?: DaemonSessionListPageOptions,
        ) => Promise<DaemonSessionListPage>
      >()
      .mockResolvedValueOnce({
        // Page 2: only sub-sessions of p1 (already in page 1) -> 0 new roots.
        sessions: [
          makeSession('sub-1', { parentSessionId: 'p1' }),
          makeSession('sub-2', { parentSessionId: 'p1' }),
        ],
        nextCursor: 'c3',
      })
      .mockResolvedValueOnce({
        // Page 3: contains a new parent p2 and its own child sub-3.
        sessions: [
          makeSession('p2'),
          makeSession('sub-3', { parentSessionId: 'p2' }),
        ],
        nextCursor: 'c4',
      });
    const client = {
      listWorkspaceSessionsPage: listPage,
    } as unknown as DaemonClient;

    const hook = mountHook({
      client,
      routeKind: 'legacy',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('p1')],
      firstPageNextCursor: 'c2',
      pageOptions: { pageSize: 1000, archiveState: 'active' },
      enabled: true,
      scopeKey: '/repo|legacy',
    });

    let result!: { addedSessions: number; addedTopLevel: number };
    await act(async () => {
      result = await hook.current.loadMore();
    });
    expect(listPage).toHaveBeenCalledTimes(2);
    // p2 is the only new top-level root; sub-1, sub-2, sub-3 all nest under known parents.
    expect(result).toEqual({ addedSessions: 4, addedTopLevel: 1 });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      'p1',
      'sub-1',
      'sub-2',
      'p2',
      'sub-3',
    ]);
    expect(hook.current.nextCursor).toBe('c4');

    // Repeating cursor must break cleanly instead of spinning.
    listPage.mockResolvedValueOnce({
      sessions: [makeSession('sub-4', { parentSessionId: 'p1' })],
      nextCursor: 'c4',
    });
    await act(async () => {
      await hook.current.loadMore();
    });
    expect(listPage).toHaveBeenCalledTimes(3);
    expect(hook.current.hasMore).toBe(false);
    expect(hook.current.nextCursor).toBeUndefined();
  });

  it('caps sub-session auto-advance at MAX_AUTO_ADVANCE_PAGES per click', async () => {
    let pageNo = 1;
    const listPage = vi.fn(async () => {
      pageNo += 1;
      return {
        sessions: [makeSession(`sub-${pageNo}`, { parentSessionId: 'p1' })],
        nextCursor: `c${pageNo + 1}`,
      };
    });
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const hook = mountHook({
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('p1')],
      firstPageNextCursor: 'c2',
      enabled: true,
      scopeKey: '/repo',
    });

    await act(async () => {
      await hook.current.loadMore();
    });
    expect(listPage).toHaveBeenCalledTimes(MAX_AUTO_ADVANCE_PAGES);
    expect(hook.current.hasMore).toBe(true);
    expect(hook.current.nextCursor).toBe(`c${MAX_AUTO_ADVANCE_PAGES + 2}`);
  });

  it('preserves partial progress on auto-advance error and retries from the failing cursor', async () => {
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [makeSession('sub-1', { parentSessionId: 'p1' })],
        nextCursor: 'c3',
      })
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        sessions: [makeSession('p2')],
        nextCursor: undefined,
      });
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const hook = mountHook({
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('p1')],
      firstPageNextCursor: 'c2',
      enabled: true,
      scopeKey: '/repo',
    });

    await act(async () => {
      await hook.current.loadMore();
    });
    expect(hook.current.loadMoreError).toBe('network down');
    // Partial sub-1 page was kept and nextCursor stayed at failing cursor c3.
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      'p1',
      'sub-1',
    ]);
    expect(hook.current.nextCursor).toBe('c3');
    expect(hook.current.hasMore).toBe(true);

    // Retry resumes cleanly from c3.
    await act(async () => {
      await hook.current.loadMore();
    });
    expect(listPage).toHaveBeenLastCalledWith({ cursor: 'c3' });
    expect(hook.current.loadMoreError).toBeUndefined();
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      'p1',
      'sub-1',
      'p2',
    ]);
    expect(hook.current.hasMore).toBe(false);
  });

  it('ignores duplicate concurrent loadMore calls and discards stale responses after scope reset', async () => {
    const gate = deferred<DaemonSessionListPage>();
    const listPage = vi.fn(() => gate.promise);
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const props: UseWorkspaceSessionPagesOptions = {
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('s1')],
      firstPageNextCursor: 'c2',
      enabled: true,
      scopeKey: '/repo|recencyAt',
    };
    const hook = mountHook(props);

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = hook.current.loadMore();
      p2 = hook.current.loadMore();
    });
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(hook.current.loadingMore).toBe(true);

    // Switch sort before page 2 resolves -> must discard stale response.
    hook.rerender({ ...props, scopeKey: '/repo|createdAt' });
    expect(hook.current.loadingMore).toBe(false);

    await act(async () => {
      gate.resolve({
        sessions: [makeSession('stale-s2')],
        nextCursor: undefined,
      });
      await Promise.all([p1, p2]);
    });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual(['s1']);
  });

  it('re-walks loaded extra pages after reloadToken advances once page 1 settles', async () => {
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          makeSession('s2', { displayName: 'Before' }),
          makeSession('s3'),
        ],
        nextCursor: 'c3',
      })
      .mockResolvedValueOnce({
        sessions: [makeSession('s2', { displayName: 'Renamed' })],
        nextCursor: undefined,
      });
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const base: UseWorkspaceSessionPagesOptions = {
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('s1')],
      firstPageNextCursor: 'c2',
      firstPageLoading: false,
      enabled: true,
      scopeKey: '/repo',
      reloadToken: 0,
    };
    const hook = mountHook(base);

    await act(async () => {
      await hook.current.loadMore();
    });
    expect(
      hook.current.sessions.map((s) => [s.sessionId, s.displayName]),
    ).toEqual([
      ['s1', 'Session s1'],
      ['s2', 'Before'],
      ['s3', 'Session s3'],
    ]);

    // Mutation bumps reloadToken while page 1 starts reloading -> wait until settled.
    hook.rerender({ ...base, reloadToken: 1, firstPageLoading: true });
    expect(listPage).toHaveBeenCalledTimes(1);

    // Page 1 settles with fresh cursor -> extra page re-walks and removes deleted s3 / updates s2.
    await act(async () => {
      hook.rerender({
        ...base,
        reloadToken: 1,
        firstPageLoading: false,
        firstPageNextCursor: 'c2-fresh',
      });
      await Promise.resolve();
    });
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage).toHaveBeenLastCalledWith({ cursor: 'c2-fresh' });
    expect(
      hook.current.sessions.map((s) => [s.sessionId, s.displayName]),
    ).toEqual([
      ['s1', 'Session s1'],
      ['s2', 'Renamed'],
    ]);
    expect(hook.current.hasMore).toBe(false);
  });

  it('cancels an in-flight loadMore when reloadToken bumps and re-walks after page 1 settles', async () => {
    const staleGate = deferred<DaemonSessionListPage>();
    const listPage = vi
      .fn()
      .mockImplementationOnce(() => staleGate.promise)
      .mockResolvedValueOnce({
        sessions: [makeSession('s2-fresh')],
        nextCursor: undefined,
      });
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const base: UseWorkspaceSessionPagesOptions = {
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('s1')],
      firstPageNextCursor: 'c2-old',
      firstPageLoading: false,
      enabled: true,
      scopeKey: '/repo',
      reloadToken: 0,
    };
    const hook = mountHook(base);

    let inFlight!: Promise<unknown>;
    act(() => {
      inFlight = hook.current.loadMore();
    });
    expect(hook.current.loadingMore).toBe(true);

    hook.rerender({ ...base, reloadToken: 1, firstPageLoading: true });
    expect(hook.current.loadingMore).toBe(false);

    await act(async () => {
      staleGate.resolve({
        sessions: [makeSession('s2-stale')],
        nextCursor: 'c3-stale',
      });
      await inFlight;
    });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual(['s1']);

    await act(async () => {
      hook.rerender({
        ...base,
        reloadToken: 1,
        firstPageLoading: false,
        firstPageNextCursor: 'c2-new',
      });
      await Promise.resolve();
    });
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage).toHaveBeenLastCalledWith({ cursor: 'c2-new' });
    expect(hook.current.sessions.map((s) => s.sessionId)).toEqual([
      's1',
      's2-fresh',
    ]);
  });

  it('respects flat mode and hidePinned when counting new top-level rows', async () => {
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [makeSession('pin-2', { isPinned: true })],
        nextCursor: 'c3',
      })
      .mockResolvedValueOnce({
        sessions: [makeSession('unpinned-child', { parentSessionId: 'p1' })],
        nextCursor: 'c4',
      });
    const client = {
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: listPage }),
    } as unknown as DaemonClient;

    const hook = mountHook({
      client,
      routeKind: 'qualified',
      workspaceCwd: '/repo',
      firstPageSessions: [makeSession('p1')],
      firstPageNextCursor: 'c2',
      enabled: true,
      scopeKey: '/repo|flat-hidePinned',
      flat: true,
      hidePinned: true,
    });

    let res!: { addedSessions: number; addedTopLevel: number };
    await act(async () => {
      res = await hook.current.loadMore();
    });
    // Page 2 had only a pinned session (skipped because hidePinned=true);
    // Page 3 had a child session that counts as top-level because flat=true.
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(res).toEqual({ addedSessions: 2, addedTopLevel: 1 });
  });
});
