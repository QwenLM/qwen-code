// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogQueryKey,
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import { useClosedActivityAttention } from './use-closed-activity-attention';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const waitingSession: DaemonSessionSummary = {
  sessionId: 'collapsed-waiting',
  workspaceCwd: '/work/collapsed',
  isWaitingForPermission: true,
};
const activeQuery: SessionCatalogQuery = {
  routeKind: 'qualified',
  workspaceCwd: '/work/collapsed',
  options: {
    pageSize: 1000,
    archiveState: 'active',
    sortBy: 'recencyAt',
    view: 'organized',
    group: 'all',
    sourceType: 'default',
  },
};
type LiveSession = DaemonWorkspaceSessionLiveState['sessions'][number];

const live = (
  sessionId: string,
  extra: Partial<LiveSession> = {},
): LiveSession => ({
  sessionId,
  clientCount: 0,
  hasActivePrompt: false,
  isWaitingForPermission: true,
  isWaitingForUserQuestion: false,
  ...extra,
});

const flush = async (count = 10): Promise<void> => {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
};

const pageNumber = (options: { cursor?: string }): number =>
  options.cursor ? Number(String(options.cursor).replace('page', '')) : 1;
const filler = (page: number): DaemonSessionSummary => ({
  sessionId: `filler-${page}`,
  workspaceCwd: '/work/collapsed',
});

interface ProbeOptions {
  workspaceCwds?: readonly string[];
  activityEnabled?: boolean;
  activityOpen?: boolean;
  liveStateEnabled?: boolean;
}

describe('useClosedActivityAttention', () => {
  let root: Root;
  let listSessionsByCwd: ReturnType<typeof vi.fn>;
  let client: DaemonClient;
  let sessions: readonly DaemonSessionSummary[];

  beforeEach(() => {
    listSessionsByCwd = vi.fn(async (cwd: string) => ({
      sessions: cwd === '/work/collapsed' ? [waitingSession] : [],
    }));
    client = {
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: (options: unknown) =>
          listSessionsByCwd(cwd, options),
      }),
    } as unknown as DaemonClient;
    sessions = [];
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  function Probe({
    workspaceCwds = ['/work/collapsed'],
    activityEnabled = true,
    activityOpen = false,
    liveStateEnabled = true,
  }: ProbeOptions) {
    sessions = useClosedActivityAttention({
      client,
      workspaceCwds,
      activityEnabled,
      activityOpen,
      liveStateEnabled,
      sortBy: 'recencyAt',
    });
    return null;
  }

  async function renderProbe(props: ProbeOptions = {}): Promise<void> {
    await act(async () => {
      root.render(<Probe {...props} />);
      await flush(10);
    });
  }

  function openCatalog(
    cwds: readonly string[] = ['/work/collapsed'],
    liveByCwd: Record<string, LiveSession[]> = {},
  ) {
    const store = getSessionCatalogStore(client);
    const unsubscribe = store.subscribe(activeQuery, () => undefined);
    const releases = cwds.map((cwd) => {
      const release = store.retainWorkspaceLiveState(cwd);
      if (liveByCwd[cwd]) store.applyLiveState(cwd, liveByCwd[cwd]);
      return release;
    });
    const poll = async (
      settle = 20,
      cwd = '/work/collapsed',
    ): Promise<void> => {
      await act(async () => {
        store.commitWorkspaceRefresh(await store.stageWorkspaceRefresh(cwd));
        await flush(settle);
      });
    };
    return {
      store,
      unsubscribe,
      release: () => releases.forEach((release) => release()),
      poll,
    };
  }

  it('keeps an unfiltered collapsed legacy workspace observable', async () => {
    await renderProbe({ liveStateEnabled: false });
    expect(sessions).toContain(waitingSession);
    expect(listSessionsByCwd).toHaveBeenCalledTimes(1);
    expect(listSessionsByCwd).toHaveBeenCalledWith(
      '/work/collapsed',
      expect.objectContaining({ pageSize: 100 }),
    );
    expect(listSessionsByCwd.mock.calls[0]?.[1]).not.toHaveProperty(
      'sourceType',
    );

    await renderProbe({ liveStateEnabled: false });
    expect(listSessionsByCwd).toHaveBeenCalledTimes(1);
  });

  it('subscribes nothing on live-state daemons when no unloaded session needs attention', async () => {
    const { store, release, unsubscribe } = openCatalog(
      ['/work/idle', '/work/collapsed'],
      {
        '/work/idle': [],
        '/work/collapsed': [
          live('running-only', {
            clientCount: 1,
            hasActivePrompt: true,
            isWaitingForPermission: false,
          }),
        ],
      },
    );
    await renderProbe({ workspaceCwds: ['/work/idle', '/work/collapsed'] });
    expect(sessions).toEqual([]);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/idle')).toBe(false);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    release();
    unsubscribe();
  });

  it('skips the compatibility root when the live attention session is already in a loaded catalog page', async () => {
    const { store, release, unsubscribe } = openCatalog();
    listSessionsByCwd.mockResolvedValueOnce({
      sessions: [waitingSession],
    } satisfies DaemonSessionListPage);
    await act(async () => {
      store.commitWorkspaceRefresh(
        await store.stageWorkspaceRefresh('/work/collapsed'),
      );
    });
    listSessionsByCwd.mockClear();
    store.applyLiveState('/work/collapsed', [live(waitingSession.sessionId)]);

    await renderProbe();
    expect(sessions).toEqual([]);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    release();
    unsubscribe();
  });

  it('loads the unfiltered root only for a workspace with an unloaded live attention session after its active page settles', async () => {
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/idle', '/work/collapsed'],
      { '/work/idle': [], '/work/collapsed': [live(waitingSession.sessionId)] },
    );

    // Live state reports an attention session while the filtered active page
    // is still loading: wait rather than racing the first render.
    await renderProbe({ workspaceCwds: ['/work/idle', '/work/collapsed'] });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      false,
    );
    expect(listSessionsByCwd).not.toHaveBeenCalled();

    // Filtered active page settles without the excluded channel session.
    listSessionsByCwd.mockResolvedValueOnce({ sessions: [] });
    await poll(10);

    // Only /work/collapsed requests a live-state refresh for the compat root;
    // /work/idle stays untouched.
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/idle')).toBe(false);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      true,
    );

    // Next reconcile stages both the filtered active page and the unfiltered
    // compat root; once committed, the compat root stays subscribed cleanly.
    listSessionsByCwd.mockImplementation(
      async (_cwd: string, options: { sourceType?: string }) => ({
        sessions: options?.sourceType === 'default' ? [] : [waitingSession],
      }),
    );
    await poll(10);
    expect(sessions).toEqual([waitingSession]);

    // Clearing attention in live state drops the compatibility subscription.
    await act(async () => {
      store.applyLiveState('/work/collapsed', []);
      await flush(10);
    });
    expect(sessions).toEqual([]);

    release();
    unsubscribe();
  });

  it('R5-7: follows nextCursor when the attention session is past the truncated root page', async () => {
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live(waitingSession.sessionId)] },
    );
    const subscribeSpy = vi.spyOn(store, 'subscribe');
    const page2Key = getSessionCatalogQueryKey({
      routeKind: 'qualified',
      workspaceCwd: '/work/collapsed',
      options: {
        archiveState: 'active',
        sortBy: 'recencyAt',
        view: 'organized',
        group: 'all',
        pageSize: 100,
        cursor: 'page2',
      },
    });
    // The compat chain must stay stably subscribed across live-state polls.
    // A scope gate that counts the hook's own cursor page as "other pending"
    // or "already loaded" disarms and re-arms on every notification, tearing
    // down and rebuilding the subscription; counting re-subscribes witnesses
    // that churn even when the oscillation happens to rest armed.
    const page2Subscribes = () =>
      subscribeSpy.mock.calls.filter(
        ([query]) => getSessionCatalogQueryKey(query) === page2Key,
      ).length;
    const liveAttention = [live(waitingSession.sessionId)];
    const renotifyLiveState = async () => {
      await act(async () => {
        store.applyLiveState('/work/collapsed', liveAttention);
        await flush(20);
      });
    };
    // Filtered active page settles empty; the compat root's first page is
    // truncated and does NOT contain the attention session, which lives on
    // the second cursor page. Page 2 advertises a further cursor too: the
    // chain must stop because the attention session was found, not because
    // the catalog ran out of pages.
    listSessionsByCwd.mockImplementation(
      async (
        _cwd: string,
        options: { sourceType?: string; cursor?: string },
      ) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        if (options?.cursor === 'page2') {
          return { sessions: [waitingSession], nextCursor: 'page3' };
        }
        return { sessions: [filler(1)], nextCursor: 'page2' };
      },
    );
    await renderProbe();
    const cursorRequests = (cursor: string) =>
      listSessionsByCwd.mock.calls.filter(
        ([, options]) => (options as { cursor?: string }).cursor === cursor,
      ).length;
    const surfacesAttention = () =>
      sessions.some(
        (session) => session.sessionId === waitingSession.sessionId,
      );

    await poll();
    expect(cursorRequests('page2')).toBe(0);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      true,
    );

    // Each poll lands one more page of the chain: the filtered active page
    // settles first, then the truncated compat root arms the cursor follow,
    // then the cursor page itself lands. Subscribing each new page requests an
    // interactive live-state refresh, which the app's wake handler serves
    // immediately; drive those polls here.
    await poll();
    // The root's own rows must stay observable while the cursor page loads:
    // the hook's pending cursor page is not a reason to disarm the workspace
    // it is still loading.
    expect(cursorRequests('page2')).toBe(0);
    expect(sessions.some((session) => session.sessionId === 'filler-1')).toBe(
      true,
    );
    const pendingSubscribes = page2Subscribes();
    await renotifyLiveState();
    expect(sessions.some((session) => session.sessionId === 'filler-1')).toBe(
      true,
    );
    expect(page2Subscribes()).toBe(pendingSubscribes);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
      true,
    );

    await poll();
    // Landing the attention page must not disarm the scope either: the row
    // stays surfaced for as long as live state reports it waiting.
    expect(surfacesAttention()).toBe(true);
    expect(cursorRequests('page2')).toBe(1);
    expect(cursorRequests('page3')).toBe(0);
    const landedSubscribes = page2Subscribes();
    await renotifyLiveState();
    expect(surfacesAttention()).toBe(true);
    expect(page2Subscribes()).toBe(landedSubscribes);

    await poll();
    expect(cursorRequests('page3')).toBe(0);
    expect(surfacesAttention()).toBe(true);

    subscribeSpy.mockRestore();
    release();
    unsubscribe();
  });

  it('R10-1: reaches a deep attention session with one read per cursor page, not a triangular re-read storm', async () => {
    const depth = 12;
    const deepWaiting: DaemonSessionSummary = {
      sessionId: 'deep-waiting',
      workspaceCwd: '/work/collapsed',
      isWaitingForPermission: true,
    };
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live(deepWaiting.sessionId)] },
    );
    const rootRows: { current?: DaemonSessionSummary[] } = {};
    listSessionsByCwd.mockImplementation(
      async (
        _cwd: string,
        options: { sourceType?: string; cursor?: string },
      ) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        const page = pageNumber(options);
        if (page === 1 && rootRows.current) {
          return { sessions: rootRows.current, nextCursor: 'page2' };
        }
        return {
          sessions: page === depth ? [deepWaiting] : [filler(page)],
          nextCursor: `page${page + 1}`,
        };
      },
    );

    await renderProbe();
    const surfaced = () =>
      sessions.some((session) => session.sessionId === deepWaiting.sessionId);
    for (let polls = 0; !surfaced() && polls < 40; polls += 1) {
      await poll();
    }
    expect(surfaced()).toBe(true);

    // Every landed chain page is re-read by a workspace-wide stage unless the
    // subscription opts out, so reaching page N used to cost N(N+1)/2 reads
    // (78 for 12 pages). Count per cursor, not just the total: a storm that
    // re-reads only the root would still pass a total-only bound.
    const readsPerCursor = new Map<string, number>();
    for (const [, options] of listSessionsByCwd.mock.calls) {
      const { sourceType, cursor } = options as {
        sourceType?: string;
        cursor?: string;
      };
      if (sourceType === 'default') continue;
      const key = cursor ?? 'root';
      readsPerCursor.set(key, (readsPerCursor.get(key) ?? 0) + 1);
    }
    expect(readsPerCursor.size).toBe(depth);
    // Every landed cursor page must be read exactly once. The root is the
    // freshness anchor and is legitimately re-read, so bound the total rather
    // than pin it: the triangular storm read 78 pages for this 12-page chain.
    const cursorReads = [...readsPerCursor.entries()].filter(
      ([cursor]) => cursor !== 'root',
    );
    expect(cursorReads).toHaveLength(depth - 1);
    expect(cursorReads.map(([, reads]) => reads)).toEqual(
      Array(depth - 1).fill(1),
    );
    const totalCompatReads = [...readsPerCursor.values()].reduce(
      (sum, reads) => sum + reads,
      0,
    );
    expect(totalCompatReads).toBeLessThanOrEqual(2 * depth);

    // The opt-out is scoped to steady state: a real invalidation must still
    // re-read a retained cursor page, or the chain would freeze on stale rows.
    const page2Before = readsPerCursor.get('page2') ?? 0;
    await act(async () => {
      store.invalidateWorkspace('/work/collapsed');
      await flush(20);
    });
    await poll();
    const page2After = listSessionsByCwd.mock.calls.filter(
      ([, options]) => (options as { cursor?: string }).cursor === 'page2',
    ).length;
    expect(page2After).toBeGreaterThan(page2Before);

    // The root must stay re-readable. A session that starts waiting later lands
    // on the newest window, so retaining the root too would leave the chain
    // parked on its old rows and never surface that session.
    const laterWaiting: DaemonSessionSummary = {
      sessionId: 'later-waiting',
      workspaceCwd: '/work/collapsed',
      isWaitingForPermission: true,
    };
    rootRows.current = [laterWaiting];
    await act(async () => {
      store.applyLiveState('/work/collapsed', [
        live(deepWaiting.sessionId),
        live(laterWaiting.sessionId),
      ]);
      await flush(20);
    });
    const surfacesLater = () =>
      sessions.some((session) => session.sessionId === laterWaiting.sessionId);
    for (let i = 0; i < 6 && !surfacesLater(); i += 1) await poll();
    expect(surfacesLater()).toBe(true);

    release();
    unsubscribe();
  });

  it('DEF-1: keeps walking past the first page that holds an attention row so a second one is surfaced too', async () => {
    const depth = 12;
    const firstWaiting: DaemonSessionSummary = {
      sessionId: 'attention-first',
      workspaceCwd: '/work/collapsed',
      isWaitingForPermission: true,
    };
    const deepWaiting: DaemonSessionSummary = {
      sessionId: 'attention-target',
      workspaceCwd: '/work/collapsed',
      isWaitingForPermission: true,
    };
    const { release, unsubscribe, poll } = openCatalog(['/work/collapsed'], {
      '/work/collapsed': [
        live(firstWaiting.sessionId),
        live(deepWaiting.sessionId),
      ],
    });
    listSessionsByCwd.mockImplementation(
      async (
        _cwd: string,
        options: { sourceType?: string; cursor?: string },
      ) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        const page = pageNumber(options);
        if (page === 1) {
          return { sessions: [firstWaiting], nextCursor: 'page2' };
        }
        return {
          sessions: page === depth ? [deepWaiting] : [filler(page)],
          nextCursor: `page${page + 1}`,
        };
      },
    );

    await renderProbe();
    const surfacedIds = () => sessions.map((session) => session.sessionId);
    for (
      let polls = 0;
      !surfacedIds().includes(deepWaiting.sessionId) && polls < 40;
      polls += 1
    ) {
      await poll();
    }
    // The root already holds an attention row on the very first page. Stopping
    // there lit the bell but left the deeper waiting session out of the
    // fallback set, so any consumer enumerating it under-reported.
    expect(surfacedIds()).toEqual(
      expect.arrayContaining([firstWaiting.sessionId, deepWaiting.sessionId]),
    );
    expect(
      listSessionsByCwd.mock.calls.some(
        ([, options]) =>
          (options as { cursor?: string }).cursor === `page${depth}`,
      ),
    ).toBe(true);

    release();
    unsubscribe();
  });

  it('R11-2: a second session that starts waiting deeper than a settled chain is still located', async () => {
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live('early-waiting')] },
    );
    listSessionsByCwd.mockImplementation(
      async (
        _cwd: string,
        options: { sourceType?: string; cursor?: string },
      ) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        const page = pageNumber(options);
        const rows =
          page === 2
            ? [{ sessionId: 'early-waiting', workspaceCwd: '/work/collapsed' }]
            : page === 9
              ? [{ sessionId: 'late-waiting', workspaceCwd: '/work/collapsed' }]
              : [filler(page)];
        return { sessions: rows, nextCursor: `page${page + 1}` };
      },
    );

    await renderProbe();
    const surfacedIds = () => sessions.map((session) => session.sessionId);
    for (
      let i = 0;
      i < 30 && !surfacedIds().includes('early-waiting');
      i += 1
    ) {
      await poll();
    }
    expect(surfacedIds()).toContain('early-waiting');

    // The chain has settled on page 2. A second session now starts waiting on
    // page 9: the needed scope is unchanged and no page has committed, so only
    // a live-state pass announces it. The root is re-read on every reconcile
    // and its commit re-derives the chain, so the walk resumes and reaches it.
    await act(async () => {
      store.applyLiveState('/work/collapsed', [
        live('early-waiting'),
        live('late-waiting'),
      ]);
      await flush(20);
    });
    for (let i = 0; i < 30 && !surfacedIds().includes('late-waiting'); i += 1) {
      await poll();
    }
    expect(surfacedIds()).toEqual(
      expect.arrayContaining(['early-waiting', 'late-waiting']),
    );
    expect(
      listSessionsByCwd.mock.calls.filter(
        ([, options]) => (options as { cursor?: string }).cursor === 'page9',
      ),
    ).toHaveLength(1);

    release();
    unsubscribe();
  });

  it('R11-1: a live-state pass alone re-arms the walk past a settled chain', async () => {
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live('settled-waiting')] },
    );
    listSessionsByCwd.mockImplementation(
      async (
        _cwd: string,
        options: { sourceType?: string; cursor?: string },
      ) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        const page = pageNumber(options);
        const rows =
          page === 2
            ? [
                {
                  sessionId: 'settled-waiting',
                  workspaceCwd: '/work/collapsed',
                },
              ]
            : page === 6
              ? [
                  {
                    sessionId: 'later-waiting',
                    workspaceCwd: '/work/collapsed',
                  },
                ]
              : [filler(page)];
        return { sessions: rows, nextCursor: `page${page + 1}` };
      },
    );

    await renderProbe();
    const cursors = () =>
      listSessionsByCwd.mock.calls
        .map(([, options]) => (options as { cursor?: string }).cursor)
        .filter((cursor): cursor is string => Boolean(cursor));
    for (
      let i = 0;
      i < 30 && !sessions.some((s) => s.sessionId === 'settled-waiting');
      i += 1
    ) {
      await poll();
    }
    expect(sessions.some((s) => s.sessionId === 'settled-waiting')).toBe(true);
    const settledCursors = new Set(cursors());
    expect(settledCursors.has('page3')).toBe(false);

    // Only a live-state pass announces the second waiting session: no page
    // commits, and the needed scope is unchanged. The chain must re-derive on
    // that pass so the very next reconcile walks past where it settled.
    await act(async () => {
      store.applyLiveState('/work/collapsed', [
        live('settled-waiting'),
        live('later-waiting'),
      ]);
      await flush(20);
    });
    await poll();
    expect(cursors().some((cursor) => !settledCursors.has(cursor))).toBe(true);

    release();
    unsubscribe();
  });

  it.each([
    [
      'user question',
      live('q-1', {
        isWaitingForPermission: false,
        isWaitingForUserQuestion: true,
      }),
    ],
    [
      'turn error',
      live('e-1', { isWaitingForPermission: false, hasTurnError: true }),
    ],
  ])(
    'arms the compatibility root after a pending active page errors when live state reports a %s',
    async (_label, liveSession) => {
      const { store, release, unsubscribe } = openCatalog(['/work/collapsed'], {
        '/work/collapsed': [liveSession],
      });

      await renderProbe();
      expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
        false,
      );

      // Active page fails during reconcile: error notification must unblock
      // the compatibility root instead of leaving it waiting forever.
      listSessionsByCwd.mockRejectedValueOnce(new Error('active page failed'));
      await act(async () => {
        await expect(
          store.stageWorkspaceRefresh('/work/collapsed'),
        ).rejects.toThrow('active page failed');
        await flush(10);
      });
      expect(store.hasWorkspaceLiveStateRefreshRequest('/work/collapsed')).toBe(
        true,
      );

      release();
      unsubscribe();
    },
  );

  it('drops foreign-workspace and archived rows from compatibility pages', async () => {
    listSessionsByCwd.mockResolvedValue({
      sessions: [
        {
          sessionId: 'foreign-waiting',
          workspaceCwd: '/work/hidden-elsewhere',
          isWaitingForPermission: true,
        },
        {
          sessionId: 'archived-waiting',
          workspaceCwd: '/work/collapsed',
          isArchived: true,
          isWaitingForPermission: true,
        },
        waitingSession,
      ],
    });
    await renderProbe({ liveStateEnabled: false });
    expect(sessions).toEqual([waitingSession]);
  });

  it('subscribes nothing when activity is disabled', async () => {
    await renderProbe({ activityEnabled: false, liveStateEnabled: false });
    expect(sessions).toEqual([]);
    expect(listSessionsByCwd).not.toHaveBeenCalled();
  });

  it('unloads the compatibility source when Activity opens', async () => {
    await renderProbe({ liveStateEnabled: false, activityOpen: true });
    expect(listSessionsByCwd).not.toHaveBeenCalled();
  });
});
