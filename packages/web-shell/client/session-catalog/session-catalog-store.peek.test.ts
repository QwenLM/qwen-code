import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  SESSION_CATALOG_RETENTION_MS,
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function query(workspaceCwd: string): SessionCatalogQuery {
  return { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } };
}

describe('SessionCatalogStore.peekSessionSummary', () => {
  it('peeks a cached session summary from the preferred workspace and falls back across workspaces', async () => {
    const parentInA: DaemonSessionSummary = {
      sessionId: 'parent-a',
      workspaceCwd: '/ws-a',
      displayName: 'Parent A',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const childInB: DaemonSessionSummary = {
      sessionId: 'child-b',
      workspaceCwd: '/ws-b',
      parentSessionId: 'parent-a',
      displayName: 'Child B',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [parentInA] : [childInB],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-b'), { fresh: true });

    expect(store.peekSessionSummary('parent-a', '/ws-a')?.displayName).toBe(
      'Parent A',
    );
    const cross = store.peekSessionSummary('parent-a', '/ws-b');
    expect(cross?.displayName).toBe('Parent A');
    expect(cross?.workspaceCwd).toBe('/ws-a');
    expect(store.peekSessionSummary('missing', '/ws-b')).toBeUndefined();
  });

  it('prefers the requested workspace over a fresher cache entry in another workspace', async () => {
    const inPreferred: DaemonSessionSummary = {
      sessionId: 'shared-id',
      workspaceCwd: '/ws-a',
      displayName: 'Preferred Workspace Session',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const inOther: DaemonSessionSummary = {
      sessionId: 'shared-id',
      workspaceCwd: '/ws-b',
      displayName: 'Other Workspace Session',
      updatedAt: '2026-01-05T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: cwd === '/ws-a' ? [inPreferred] : [inOther],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-b'), { fresh: true });

    const peeked = store.peekSessionSummary('shared-id', '/ws-a');
    expect(peeked?.displayName).toBe('Preferred Workspace Session');
    expect(peeked?.workspaceCwd).toBe('/ws-a');
  });

  it('back-fills workspaceCwd from the catalog entry when the cached row omits it', async () => {
    const cwdLess: DaemonSessionSummary = {
      sessionId: 'parent-cwdless',
      displayName: 'Cwd-less Parent',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [cwdLess],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });

    const peeked = store.peekSessionSummary('parent-cwdless', '/ws-b');
    expect(peeked?.displayName).toBe('Cwd-less Parent');
    expect(peeked?.workspaceCwd).toBe('/ws-a');
  });
});

describe('SessionCatalogStore.peekSessionSummary sessionId index', () => {
  function clientServing(
    pages: Map<string, DaemonSessionSummary[]>,
  ): DaemonClient {
    return {
      listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
        sessions: pages.get(cwd) ?? [],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
  }

  function named(
    sessionId: string,
    workspaceCwd: string,
    displayName = sessionId,
  ): DaemonSessionSummary {
    return {
      sessionId,
      workspaceCwd,
      displayName,
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
  }

  it('serves repeated peeks without rescanning cached pages and stays fresh after a snapshot replacement', async () => {
    // Every read of a cached row's sessionId is counted, so a peek that walks
    // the pages again shows up as a nonzero delta.
    let sessionIdReads = 0;
    function counted(
      sessionId: string,
      workspaceCwd: string,
      displayName = sessionId,
    ): DaemonSessionSummary {
      return {
        get sessionId() {
          sessionIdReads += 1;
          return sessionId;
        },
        workspaceCwd,
        displayName,
        updatedAt: '2026-01-02T00:00:00.000Z',
      } as DaemonSessionSummary;
    }
    const filler = (prefix: string, workspaceCwd: string) =>
      Array.from({ length: 40 }, (_, index) =>
        counted(`${prefix}-${index}`, workspaceCwd),
      );
    const pages = new Map<string, DaemonSessionSummary[]>([
      [
        '/ws-a',
        [counted('parent-a', '/ws-a', 'Parent A v1'), ...filler('a', '/ws-a')],
      ],
      ['/ws-b', [counted('child-b', '/ws-b'), ...filler('b', '/ws-b')]],
      ['/ws-c', [counted('child-c', '/ws-c'), ...filler('c', '/ws-c')]],
    ]);
    const client = clientServing(pages);
    const store = new SessionCatalogStore(client);
    for (const cwd of ['/ws-a', '/ws-b', '/ws-c']) {
      await store.loadOnce(query(cwd), { fresh: true });
    }
    expect(store.peekSessionSummary('parent-a', '/ws-b')?.displayName).toBe(
      'Parent A v1',
    );

    const warmStart = sessionIdReads;
    for (let round = 0; round < 5; round += 1) {
      expect(store.peekSessionSummary('parent-a', '/ws-b')?.displayName).toBe(
        'Parent A v1',
      );
      expect(store.peekSessionSummary('b-7', '/ws-c')?.displayName).toBe('b-7');
      expect(store.peekSessionSummary('missing', '/ws-a')).toBeUndefined();
    }
    expect(sessionIdReads).toBe(warmStart);

    // Replacing one workspace's page must not leave the other lookups stale.
    pages.set('/ws-a', [
      counted('parent-a', '/ws-a', 'Parent A v2'),
      ...filler('a', '/ws-a'),
    ]);
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(store.peekSessionSummary('parent-a', '/ws-b')?.displayName).toBe(
      'Parent A v2',
    );
    const rebuiltStart = sessionIdReads;
    store.peekSessionSummary('parent-a', '/ws-b');
    const other = store.peekSessionSummary('b-7', '/ws-c');
    expect(other?.displayName).toBe('b-7');
    expect(other?.workspaceCwd).toBe('/ws-b');
    expect(sessionIdReads).toBe(rebuiltStart);
  });

  it('breaks equal updatedAt by entry insertion order, ignores foreign-cwd rows, and keeps the first row of a repeated id', async () => {
    vi.useFakeTimers();
    try {
      // A frozen clock plus snapshots with no local commit sequence makes
      // the insertion-order fallback, rather than freshness, decisive.
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const client = clientServing(
        new Map([
          ['/ws-a', [named('shared', '/ws-a', 'Loaded first')]],
          ['/ws-b', [named('shared', '/ws-b', 'Loaded second')]],
          // A row cached under another workspace's page is not a match for
          // that page.
          ['/ws-c', [named('foreign', '/ws-a', 'Foreign row')]],
          // A repeated id inside one page resolves to its first row.
          [
            '/ws-d',
            [
              named('dup', '/ws-d', 'First occurrence'),
              named('dup', '/ws-d', 'Second occurrence'),
            ],
          ],
        ]),
      );
      const store = new SessionCatalogStore(client);
      await store.loadOnce(query('/ws-a'), { fresh: true });
      await store.loadOnce(query('/ws-b'), { fresh: true });
      await store.loadOnce(query('/ws-c'), { fresh: true });
      await store.loadOnce(query('/ws-d'), { fresh: true });
      // Test the fallback with optional sequence metadata absent, rather than
      // relying on the distinct values produced by these fresh page loads.
      const entries = Reflect.get(store, 'entries') as Map<
        string,
        { lastCommittedSeq?: number }
      >;
      for (const entry of entries.values()) {
        entry.lastCommittedSeq = undefined;
      }

      expect(store.peekSessionSummary('shared', '/ws-c')?.displayName).toBe(
        'Loaded second',
      );
      expect(store.peekSessionSummary('shared', '/ws-a')?.displayName).toBe(
        'Loaded first',
      );
      expect(store.peekSessionSummary('foreign', '/ws-c')).toBeUndefined();
      expect(store.peekSessionSummary('foreign', '/ws-a')).toBeUndefined();
      expect(store.peekSessionSummary('dup', '/ws-d')?.displayName).toBe(
        'First occurrence',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops serving rows of an entry evicted by the retention cleanup', async () => {
    vi.useFakeTimers();
    try {
      const client = clientServing(
        new Map([['/ws-a', [named('parent-a', '/ws-a')]]]),
      );
      const store = new SessionCatalogStore(client);
      await store.loadOnce(query('/ws-a'), { fresh: true });
      expect(store.peekSessionSummary('parent-a', '/ws-a')).toBeDefined();
      expect(Reflect.get(store, 'peekIndex')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(SESSION_CATALOG_RETENTION_MS);
      // Inspect before peeking: the next unanswered peek builds an empty index.
      expect(Reflect.get(store, 'peekIndex')).toBeNull();
      expect(store.peekSessionSummary('parent-a', '/ws-a')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the index on dispose', async () => {
    const store = new SessionCatalogStore(
      clientServing(new Map([['/ws-a', [named('parent-a', '/ws-a')]]])),
    );
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(store.peekSessionSummary('parent-a', '/ws-a')).toBeDefined();
    expect(Reflect.get(store, 'peekIndex')).not.toBeNull();

    store.dispose();

    expect(Reflect.get(store, 'peekIndex')).toBeNull();
  });

  it('rebuilds the index when a workspace is cached after the first peek', async () => {
    const client = clientServing(
      new Map([
        ['/ws-a', [named('child-of-b', '/ws-a', 'Child of B')]],
        ['/ws-b', [named('parent-b', '/ws-b', 'Parent B')]],
      ]),
    );
    const store = new SessionCatalogStore(client);
    // Only workspace A is cached when the first index is built; its parent's
    // workspace has not loaded yet.
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(store.peekSessionSummary('parent-b', '/ws-b')).toBeUndefined();

    await store.loadOnce(query('/ws-b'), { fresh: true });
    // The entry-count guard is what notices the newer workspace: removing it
    // from `peekIndexFor` leaves this assertion red.
    expect(store.peekSessionSummary('parent-b', '/ws-b')?.displayName).toBe(
      'Parent B',
    );
    expect(store.peekSessionSummary('parent-b', '/ws-a')?.displayName).toBe(
      'Parent B',
    );
  });
});

describe('SessionCatalogStore.peekWorkspaceSessions', () => {
  const row = (
    sessionId: string,
    updatedAt = '2026-01-01T00:00:00.000Z',
  ): DaemonSessionSummary => ({
    sessionId,
    workspaceCwd: '/ws',
    displayName: sessionId,
    updatedAt,
  });

  /**
   * One client whose page depends on the query shape, so a second query for the
   * same cwd genuinely commits a different page.
   */
  function storeWithPages() {
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (
          _cwd: string,
          options?: { pageSize?: number; archiveState?: string },
        ) => ({
          sessions:
            options?.archiveState === 'archived'
              ? [row('sess-old')]
              : options?.pageSize === 1
                ? [row('sess-open')]
                : [row('sess-open'), row('sess-up')],
          hasMore: false,
          total: 2,
        }),
      ),
    } as unknown as DaemonClient;
    return { client, store: new SessionCatalogStore(client) };
  }

  const activePage: SessionCatalogQuery = {
    routeKind: 'legacy',
    workspaceCwd: '/ws',
    options: { pageSize: 200, archiveState: 'active' },
  };

  it('keeps the listing page when an archived page commits later', async () => {
    const { store } = storeWithPages();
    await store.loadOnce(activePage, { fresh: true });
    await store.loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: '/ws',
        options: { pageSize: 200, archiveState: 'archived' },
      },
      { fresh: true },
    );

    expect(
      store
        .peekWorkspaceSessions('/ws', 'sess-open')
        .map((session) => session.sessionId),
    ).toEqual(['sess-open', 'sess-up']);
  });

  it('keeps the fuller listing when a pageSize:1 reuse lookup commits later', async () => {
    const { store } = storeWithPages();
    await store.loadOnce(activePage, { fresh: true });
    await store.loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: '/ws',
        options: { pageSize: 1, archiveState: 'active' },
      },
      { fresh: true },
    );

    expect(
      store
        .peekWorkspaceSessions('/ws', 'sess-open')
        .map((session) => session.sessionId),
    ).toEqual(['sess-open', 'sess-up']);
  });

  const lookup = { ...activePage, options: { pageSize: 1 } };

  function fixture() {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [row('sess-open')] })
      .mockResolvedValueOnce({ sessions: [row('sess-up')] });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    return { list, store };
  }

  it('returns one coherent page and never splices disjoint non-anchor rows', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [row('sess-open'), row('sess-sibling')],
      })
      .mockResolvedValueOnce({ sessions: [row('sess-up')] });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
      row('sess-sibling'),
    ]);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([
      row('sess-open'),
      row('sess-sibling'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-up')).toEqual([
      row('sess-up'),
    ]);
  });

  it('keeps non-default-source anchors on sourceType-less pages and ranks explicit default pages higher', async () => {
    const unscopedRows = [
      row('sess-open'),
      { ...row('sess-side'), sourceType: 'side_task' },
      { ...row('sess-chan'), sourceType: 'channel' },
    ];
    const defaultRows = [row('sess-open'), row('sess-default-only')];
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: unscopedRows })
      .mockResolvedValueOnce({ sessions: defaultRows });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, archiveState: 'active' },
    });
    expect(store.peekWorkspaceSessions('/ws', 'sess-chan')).toEqual(
      unscopedRows,
    );
    expect(store.peekWorkspaceSessions('/ws', 'sess-side')).toEqual(
      unscopedRows,
    );

    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: {
        pageSize: 200,
        archiveState: 'active',
        sourceType: 'default',
      },
    });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual(
      defaultRows,
    );
  });

  it('refuses subset, unlisted and future-filtered pages over the default listing', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [row('sess-open')] })
      .mockResolvedValue({
        sessions: [row('sess-leak-1'), row('sess-leak-2'), row('sess-leak-3')],
      });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    for (const scoped of [
      { sourceId: 'source' },
      { parentSessionId: 'parent' },
      { liveOnly: true },
      { cursor: 'page-2' },
      { futureFilter: 'sub' },
    ]) {
      await store.loadOnce({
        routeKind: 'legacy',
        workspaceCwd: '/ws',
        options: { pageSize: 500, archiveState: 'active', ...scoped },
      } as SessionCatalogQuery);
    }
    expect(store.peekWorkspaceSessions('/ws')).toEqual([row('sess-open')]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-leak-1')).toEqual([]);
  });

  it('uses channel, side-task and pinned listings only as fallback pages when they hold the session', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [row('sess-open')] })
      .mockResolvedValueOnce({ sessions: [row('sess-channel')] })
      .mockResolvedValueOnce({ sessions: [row('sess-pinned')] })
      .mockResolvedValueOnce({ sessions: [row('sess-side')] });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, sourceType: 'channel' },
    });
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, group: 'pinned' },
    });
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, sourceType: 'side_task' },
    });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-channel')).toEqual([
      row('sess-channel'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-pinned')).toEqual([
      row('sess-pinned'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-side')).toEqual([
      row('sess-side'),
    ]);
  });

  it('filters non-default-source rows out of explicit default pages', async () => {
    const good = { ...row('sess-open'), sourceType: 'default' };
    const bad = { ...row('sess-side'), sourceType: 'side_task' };
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [good, bad] })),
    } as unknown as DaemonClient);
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, sourceType: 'default' },
    });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([good]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-side')).toEqual([]);
  });

  it('keeps the anchor page mounted through staged refreshes and keeps skipped pages readable', async () => {
    let resolveStaged!: (value: { sessions: DaemonSessionSummary[] }) => void;
    const stagedFetch = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveStaged = resolve;
      },
    );
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [row('sess-open')] })
      .mockResolvedValueOnce({ sessions: [row('sess-up')] })
      .mockReturnValueOnce(stagedFetch);
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    const unsubscribe = store.subscribe(activePage, vi.fn());

    const staging = store.stageWorkspaceRefresh('/ws');
    await Promise.resolve();
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-up')).toEqual([
      row('sess-up'),
    ]);

    resolveStaged({ sessions: [row('sess-open'), row('sess-new')] });
    const staged = await staging;
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
      row('sess-new'),
    ]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-up')).toEqual([
      row('sess-up'),
    ]);
    unsubscribe();
  });

  it('excludes liveMergeFailed pages from peek and fresh lookup while still delivering them to head subscribers', async () => {
    let failMerge = false;
    const list = vi.fn(async () =>
      failMerge
        ? { sessions: [row('sess-bad')], liveMergeFailed: true }
        : { sessions: [row('sess-ok')] },
    );
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
      workspaceByCwd: () => ({ listWorkspaceSessionsPage: list }),
    } as unknown as DaemonClient);
    const qualified: SessionCatalogQuery = {
      ...activePage,
      routeKind: 'qualified',
    };
    await store.loadOnce(activePage);
    await store.loadOnce(qualified);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([row('sess-ok')]);

    const listener = vi.fn();
    const unsubscribe = store.subscribeQualifiedWorkspaceHead('/ws', listener);
    await store.refresh(qualified);
    await store.refresh(qualified);
    const healthyCalls = listener.mock.calls.length;
    expect(healthyCalls).toBeGreaterThan(0);

    failMerge = true;
    await Promise.all([store.refresh(activePage), store.refresh(qualified)]);
    expect(listener.mock.calls.length).toBeGreaterThan(healthyCalls);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([]);
    expect(
      store.getFreshWorkspacePage('/ws', activePage.options, 60_000),
    ).toBeUndefined();

    failMerge = false;
    await store.refresh(activePage);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([row('sess-ok')]);
    expect(
      store.getFreshWorkspacePage('/ws', activePage.options, 60_000),
    ).toEqual({ sessions: [row('sess-ok')] });
    unsubscribe();
  });

  it('never switches the chosen page during in-flight refreshes of the other page or staged skips', async () => {
    const p1Query = activePage;
    const p2Query: SessionCatalogQuery = {
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, sortBy: 'createdAt' },
    };
    const rows1 = [row('sess-open'), row('changed-left')];
    const rows2 = [row('sess-open'), row('sess-right')];
    let releaseOther: (() => void) | undefined;
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [row('sess-open'), row('initial-left')],
      })
      .mockResolvedValueOnce({ sessions: rows2 })
      .mockImplementationOnce(
        () =>
          new Promise<{ sessions: typeof rows1 }>((resolve) => {
            releaseOther = () => resolve({ sessions: rows1 });
          }),
      )
      .mockResolvedValue({ sessions: rows1 });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(p1Query);
    await store.loadOnce(p2Query);
    // 'createdAt' sorts before 'updatedAt' in the query key, so p2Query wins.
    const initial = store.peekWorkspaceSessions('/ws', 'sess-open');
    expect(initial).toEqual(rows2);

    const inflight = store.refresh(p1Query);
    await Promise.resolve();
    store.patchSession('/ws', 'changed-left', { displayName: 'renamed-left' });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual(initial);
    releaseOther?.();
    await inflight;
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual(initial);

    const staged = await store.stageWorkspaceRefresh('/ws');
    store.commitWorkspaceRefresh(staged);
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual(initial);
  });

  it('uses a stable key tie-break on equal-length pages rather than commit order', async () => {
    const list = vi.fn(async (_cwd: string, options?: { sortBy?: string }) =>
      options?.sortBy === 'createdAt'
        ? { sessions: [row('sess-open'), row('sess-right')] }
        : { sessions: [row('sess-open'), row('sess-left')] },
    );
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    const sortQuery: SessionCatalogQuery = {
      routeKind: 'legacy',
      workspaceCwd: '/ws',
      options: { pageSize: 200, sortBy: 'createdAt' },
    };
    await store.loadOnce(sortQuery);
    const initial = store.peekWorkspaceSessions('/ws', 'sess-open');
    expect(initial).toEqual([row('sess-open'), row('sess-right')]);

    for (let i = 0; i < 3; i++) {
      await store.refresh(i % 2 === 0 ? sortQuery : activePage);
      expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual(initial);
    }
  });

  it.each([
    { sourceId: 'source' },
    { parentSessionId: 'parent' },
    { liveOnly: true },
  ])('excludes subset heads %o', async (options) => {
    const { store } = fixture();
    await store.loadOnce(activePage);
    await store.loadOnce({ ...activePage, options });
    expect(store.peekWorkspaceSessions('/ws')).toEqual([row('sess-open')]);
    expect(store.peekWorkspaceSessions('/ws', 'sess-up')).toEqual([]);
  });

  it('does not restore an archived session from an invalidated lookup', async () => {
    const { store, list } = fixture();
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    store.invalidateWorkspace('/ws');
    list.mockResolvedValueOnce({ sessions: [row('sess-open')] });
    await store.loadOnce(activePage, { fresh: true });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
    ]);
  });

  it('serves last-known-good rows only when every candidate page has a load error', async () => {
    const list = vi.fn().mockResolvedValue({ sessions: [row('sess-open')] });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
    ]);
    list.mockRejectedValueOnce(new Error('offline'));
    await expect(store.refresh(activePage)).rejects.toThrow('offline');
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
    ]);
    expect(
      store.getFreshWorkspacePage('/ws', activePage.options, 60_000),
    ).toBeUndefined();
  });

  it('drops the retained page after a failed refresh', async () => {
    const { store, list } = fixture();
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    list.mockRejectedValueOnce(new Error('offline'));
    await expect(store.loadOnce(lookup, { fresh: true })).rejects.toThrow(
      'offline',
    );
    expect(store.peekWorkspaceSessions('/ws')).toEqual([row('sess-open')]);
  });

  it('prefers a fuller earlier page over a shorter later lookup for duplicate rows', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [row('sess-open'), row('sess-up')] })
      .mockResolvedValueOnce({
        sessions: [{ ...row('sess-open'), displayName: 'lookup-copy' }],
      });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
      row('sess-up'),
    ]);
  });

  it('prefers the fuller page over a shorter lookup for duplicate rows after refresh', async () => {
    const { store, list } = fixture();
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    const updated = { ...row('sess-up'), displayName: 'new' };
    list.mockResolvedValueOnce({ sessions: [row('sess-open'), updated] });
    await store.loadOnce(activePage, { fresh: true });
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
      updated,
    ]);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([
      row('sess-open'),
      updated,
    ]);
  });

  it('matches row workspaceCwd spellings inside a matching entry without crossing entry invalidation keys', async () => {
    const a = { ...row('sess-a'), workspaceCwd: '/ws/' };
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [a] })),
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    expect(store.peekWorkspaceSessions('/ws', 'sess-a')).toEqual([
      { ...row('sess-a'), workspaceCwd: '/ws' },
    ]);
    expect(store.peekWorkspaceSessions('/ws/', 'sess-a')).toEqual([]);
    store.invalidateWorkspace('/ws');
    expect(store.peekWorkspaceSessions('/ws', 'sess-a')).toEqual([]);
  });

  it('keeps a fuller default listing through a 503 instead of yielding to a shorter healthy lookup', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [row('sess-open'), row('sess-up')],
      })
      .mockResolvedValueOnce({ sessions: [row('sess-open')] });
    const store = new SessionCatalogStore({
      listWorkspaceSessionsPage: list,
    } as unknown as DaemonClient);
    await store.loadOnce(activePage);
    await store.loadOnce(lookup);
    list.mockRejectedValueOnce(new Error('HTTP 503'));
    await expect(store.refresh(activePage)).rejects.toThrow('HTTP 503');
    expect(store.peekWorkspaceSessions('/ws', 'sess-open')).toEqual([
      row('sess-open'),
      row('sess-up'),
    ]);
    expect(store.peekWorkspaceSessions('/ws')).toEqual([
      row('sess-open'),
      row('sess-up'),
    ]);
  });

  it('notifies on eviction of page-bearing entries but not on page-less shell eviction', async () => {
    vi.useFakeTimers();
    try {
      const store = new SessionCatalogStore({
        listWorkspaceSessionsPage: vi.fn(async () => ({
          sessions: [row('sess-open')],
        })),
      } as unknown as DaemonClient);
      store.getSnapshot(lookup);
      const listener = vi.fn();
      store.subscribeWorkspacePages('/ws', listener);
      vi.advanceTimersByTime(31_000);
      expect(listener).not.toHaveBeenCalled();

      await store.loadOnce(activePage);
      vi.advanceTimersByTime(31_000);
      expect(listener).toHaveBeenCalled();
      expect(store.peekWorkspaceSessions('/ws')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns nothing when no cached page lists the session', async () => {
    const { store } = storeWithPages();
    await store.loadOnce(activePage, { fresh: true });

    expect(store.peekWorkspaceSessions('/ws', 'not-on-any-page')).toEqual([]);
  });

  it('prefers the listing head over an equal-length cursored slice', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (_cwd: string, options?: { cursor?: string }) => ({
          sessions: options?.cursor
            ? [row('sess-open'), row('sess-other')]
            : [row('sess-open'), row('sess-up')],
          hasMore: false,
          total: 2,
        }),
      ),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    await store.loadOnce(activePage, { fresh: true });
    await store.loadOnce(
      {
        routeKind: 'legacy',
        workspaceCwd: '/ws',
        options: { pageSize: 200, archiveState: 'active', cursor: 'next' },
      },
      { fresh: true },
    );

    expect(
      store
        .peekWorkspaceSessions('/ws', 'sess-open')
        .map((session) => session.sessionId),
    ).toEqual(['sess-open', 'sess-up']);
  });
});

describe('SessionCatalogStore.subscribeCatalog', () => {
  function clientServing(getDisplayName: () => string): DaemonClient {
    return {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [
          {
            sessionId: 's1',
            workspaceCwd: '/ws-a',
            displayName: getDisplayName(),
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
  }

  it('notifies page subscribers and stops after unsubscribe', async () => {
    let displayName = 'first';
    const client = clientServing(() => displayName);
    const store = new SessionCatalogStore(client);
    const listener = vi.fn();
    const unsubscribe = store.subscribeCatalog(listener);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    const afterUnsubscribe = vi.fn();
    store.subscribeCatalog(afterUnsubscribe);
    displayName = 'second';
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(afterUnsubscribe).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('clears page subscribers on dispose', async () => {
    const store = new SessionCatalogStore(clientServing(() => 'first'));
    const listener = vi.fn();
    store.subscribeCatalog(listener);
    store.dispose();

    const afterDispose = vi.fn();
    store.subscribeCatalog(afterDispose);
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(afterDispose).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
  });
});
