import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';
import { sessionBlocksDelete } from './session-live-work';

function query(workspaceCwd: string): SessionCatalogQuery {
  return { routeKind: 'legacy', workspaceCwd, options: { pageSize: 200 } };
}

describe('SessionCatalogStore.peekSessionSummary', () => {
  it('keeps a restored session blocked after its new background work ends', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'restored',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
          detachedBackgroundWork: 'running' as const,
        },
        {
          sessionId: 'unverifiable',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
          detachedBackgroundWork: 'unknown' as const,
        },
        {
          sessionId: 'unheld',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
          detachedBackgroundWork: 'running' as const,
        },
      ],
    });
    const client = { listWorkspaceSessionsPage } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    await store.loadOnce(query('/work'), { fresh: true });

    const restored = {
      sessionId: 'restored',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      hasRunningBackgroundTasks: false,
    };
    const unverifiable = { ...restored, sessionId: 'unverifiable' };
    const row = () => store.peekSessionSummary('restored', '/work')!;

    store.applyLiveState('/work', [restored, unverifiable]);
    expect(row().detachedBackgroundWork).toBe('running');
    expect(sessionBlocksDelete(row(), false)).toBe(true);

    store.applyLiveState('/work', [
      { ...restored, hasRunningBackgroundTasks: true },
      unverifiable,
    ]);
    expect(row().hasRunningBackgroundTasks).toBe(true);
    expect(sessionBlocksDelete(row(), false)).toBe(true);

    // A live-state sample reports the new work ended. The old process is
    // still running and there has been no new catalog probe (#17819).
    store.applyLiveState('/work', [restored, unverifiable]);
    expect(row().hasRunningBackgroundTasks).toBe(false);
    expect(row().detachedBackgroundWork).toBe('running');
    expect(sessionBlocksDelete(row(), false)).toBe(true);
    expect(
      store.peekSessionSummary('unverifiable', '/work')?.detachedBackgroundWork,
    ).toBe('unknown');
    expect(
      store.peekSessionSummary('unheld', '/work')?.detachedBackgroundWork,
    ).toBe('running');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    store.dispose();
  });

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
    expect(
      store.peekSessionSummary('parent-a', '/ws-b', { workspaceOnly: true }),
    ).toBeUndefined();
    expect(
      store.peekSessionSummary('parent-a', '/ws-a', { workspaceOnly: true })
        ?.displayName,
    ).toBe('Parent A');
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
