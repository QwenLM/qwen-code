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
type PageOptions = { sourceType?: string; cursor?: string };
type Store = ReturnType<typeof getSessionCatalogStore>;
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
const compatRow = (sessionId: string): DaemonSessionSummary => ({
  sessionId,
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
  const renderProbe = async (props: ProbeOptions = {}): Promise<void> => {
    await act(async () => {
      root.render(<Probe {...props} />);
      await flush(10);
    });
  };
  const ids = () => sessions.map((s) => s.sessionId);
  const surfaced = (id: string) => ids().includes(id);
  const refreshRequested = (store: Store, cwd = '/work/collapsed') =>
    store.hasWorkspaceLiveStateRefreshRequest(cwd);
  const expectRefresh = (store: Store, expected: boolean, cwd?: string) =>
    expect(refreshRequested(store, cwd)).toBe(expected);
  const applyLiveState = async (
    store: Store,
    liveSessions: LiveSession[],
    cwd = '/work/collapsed',
  ) => {
    await act(async () => {
      store.applyLiveState(cwd, liveSessions);
      await flush(20);
    });
  };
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
    const poll = async (settle = 20, cwd = '/work/collapsed') => {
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
  function pageChain(pages: Record<number, DaemonSessionSummary[]>): void {
    listSessionsByCwd.mockImplementation(
      async (_cwd: string, options: PageOptions) => {
        if (options?.sourceType === 'default') return { sessions: [] };
        const page = pageNumber(options);
        return {
          sessions: pages[page] ?? [filler(page)],
          nextCursor: `page${page + 1}`,
        };
      },
    );
  }
  const cursorReads = (cursor: string) =>
    listSessionsByCwd.mock.calls.filter(
      ([, options]) => (options as PageOptions).cursor === cursor,
    );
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
    expectRefresh(store, false, '/work/idle');
    expectRefresh(store, false);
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
    expectRefresh(store, false);
    expect(listSessionsByCwd).not.toHaveBeenCalled();
    release();
    unsubscribe();
  });
  it('loads the unfiltered root only for a workspace with an unloaded live attention session after its active page settles', async () => {
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/idle', '/work/collapsed'],
      { '/work/idle': [], '/work/collapsed': [live(waitingSession.sessionId)] },
    );
    // Wait for the filtered active page to settle before loading the compat root.
    await renderProbe({ workspaceCwds: ['/work/idle', '/work/collapsed'] });
    expectRefresh(store, false);
    expect(listSessionsByCwd).not.toHaveBeenCalled();
    // Filtered active page settles without the excluded channel session.
    listSessionsByCwd.mockResolvedValueOnce({ sessions: [] });
    await poll(10);
    // Only /work/collapsed requests the compat-root refresh; /work/idle stays untouched.
    expectRefresh(store, false, '/work/idle');
    expectRefresh(store, true);
    // Compat page and root stage together and stay subscribed after commit.
    listSessionsByCwd.mockImplementation(
      async (_cwd: string, options: { sourceType?: string }) => ({
        sessions: options?.sourceType === 'default' ? [] : [waitingSession],
      }),
    );
    await poll(10);
    expect(sessions).toEqual([waitingSession]);
    // Clearing attention in live state drops the compatibility subscription.
    await applyLiveState(store, []);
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
    // Compat chain subscriptions must stay stable across live-state polls.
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
    // Root is truncated; attention is on page 2, and page 3 must not be followed.
    pageChain({ 2: [waitingSession] });
    await renderProbe();
    await poll();
    expect(cursorReads('page2')).toHaveLength(0);
    expectRefresh(store, true);
    // Each poll lands one chain page; subscribing wakes an interactive live refresh.
    await poll();
    // Root rows stay observable while the pending cursor page loads.
    expect(cursorReads('page2')).toHaveLength(0);
    expect(surfaced('filler-1')).toBe(true);
    const pendingSubscribes = page2Subscribes();
    await renotifyLiveState();
    expect(surfaced('filler-1')).toBe(true);
    expect(page2Subscribes()).toBe(pendingSubscribes);
    expectRefresh(store, true);
    await poll();
    // Landing the attention page must not disarm the scope while it is waiting.
    expect(surfaced(waitingSession.sessionId)).toBe(true);
    expect(cursorReads('page2')).toHaveLength(1);
    expect(cursorReads('page3')).toHaveLength(0);
    const landedSubscribes = page2Subscribes();
    await renotifyLiveState();
    expect(surfaced(waitingSession.sessionId)).toBe(true);
    expect(page2Subscribes()).toBe(landedSubscribes);
    await poll();
    expect(cursorReads('page3')).toHaveLength(0);
    expect(surfaced(waitingSession.sessionId)).toBe(true);
    subscribeSpy.mockRestore();
    release();
    unsubscribe();
  });
  it('R10-1: reaches a deep attention session with one read per cursor page, not a triangular re-read storm', async () => {
    const depth = 12;
    const deepWaiting = compatRow('deep-waiting');
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live(deepWaiting.sessionId)] },
    );
    const pages: Record<number, DaemonSessionSummary[]> = {
      [depth]: [deepWaiting],
    };
    pageChain(pages);
    await renderProbe();
    for (let polls = 0; !surfaced(deepWaiting.sessionId) && polls < 40; polls++)
      await poll();
    expect(surfaced(deepWaiting.sessionId)).toBe(true);
    // One read per cursor page, not the triangular storm (78 reads for 12 pages).
    const readsPerCursor = new Map<string, number>();
    for (const [, options] of listSessionsByCwd.mock.calls) {
      const { sourceType, cursor } = options as PageOptions;
      if (sourceType === 'default') continue;
      const key = cursor ?? 'root';
      readsPerCursor.set(key, (readsPerCursor.get(key) ?? 0) + 1);
    }
    expect(readsPerCursor.size).toBe(depth);
    // Cursor pages read once; the root is the freshness anchor and may re-read.
    const cursorPageReads = [...readsPerCursor.entries()].filter(
      ([cursor]) => cursor !== 'root',
    );
    expect(cursorPageReads).toHaveLength(depth - 1);
    expect(cursorPageReads.map(([, reads]) => reads)).toEqual(
      Array(depth - 1).fill(1),
    );
    const totalCompatReads = [...readsPerCursor.values()].reduce(
      (sum, reads) => sum + reads,
      0,
    );
    expect(totalCompatReads).toBeLessThanOrEqual(2 * depth);
    // A real invalidation must still re-read a retained cursor page.
    const page2Before = cursorReads('page2').length;
    await act(async () => {
      store.invalidateWorkspace('/work/collapsed');
      await flush(20);
    });
    await poll();
    expect(cursorReads('page2').length).toBeGreaterThan(page2Before);
    // Keep the root re-readable so later-waiting sessions surface.
    const laterWaiting = compatRow('later-waiting');
    pages[1] = [laterWaiting];
    await applyLiveState(store, [
      live(deepWaiting.sessionId),
      live(laterWaiting.sessionId),
    ]);
    for (let i = 0; i < 6 && !surfaced(laterWaiting.sessionId); i += 1) {
      await poll();
    }
    expect(surfaced(laterWaiting.sessionId)).toBe(true);
    release();
    unsubscribe();
  });
  it('DEF-1: keeps walking past the first page that holds an attention row so a second one is surfaced too', async () => {
    const depth = 12;
    const firstWaiting = compatRow('attention-first');
    const deepWaiting = compatRow('attention-target');
    const { release, unsubscribe, poll } = openCatalog(['/work/collapsed'], {
      '/work/collapsed': [
        live(firstWaiting.sessionId),
        live(deepWaiting.sessionId),
      ],
    });
    pageChain({ 1: [firstWaiting], [depth]: [deepWaiting] });
    await renderProbe();
    for (let polls = 0; !surfaced(deepWaiting.sessionId) && polls < 40; polls++)
      await poll();
    // Keep walking past the first attention row so a deeper one is surfaced.
    expect(ids()).toEqual(
      expect.arrayContaining([firstWaiting.sessionId, deepWaiting.sessionId]),
    );
    expect(cursorReads(`page${depth}`).length).toBeGreaterThan(0);
    release();
    unsubscribe();
  });
  it.each([
    {
      name: 'R11-2: a second session that starts waiting deeper than a settled chain is still located',
      secondPage: 9,
    },
    {
      name: 'R11-1: a live-state pass alone re-arms the walk past a settled chain',
      secondPage: 6,
    },
  ])('$name', async ({ secondPage }) => {
    const firstId = 'early-waiting';
    const secondId = 'late-waiting';
    const { store, release, unsubscribe, poll } = openCatalog(
      ['/work/collapsed'],
      { '/work/collapsed': [live(firstId)] },
    );
    pageChain({
      2: [compatRow(firstId)],
      [secondPage]: [compatRow(secondId)],
    });
    await renderProbe();
    for (let i = 0; i < 30 && !surfaced(firstId); i += 1) await poll();
    expect(surfaced(firstId)).toBe(true);
    const cursors = () =>
      listSessionsByCwd.mock.calls
        .map(([, options]) => (options as PageOptions).cursor)
        .filter((cursor): cursor is string => Boolean(cursor));
    const settledCursors = new Set(cursors());
    expect(settledCursors.has('page3')).toBe(false);
    // A live-state pass re-arms the walk past the settled chain.
    await applyLiveState(store, [live(firstId), live(secondId)]);
    for (let i = 0; i < 30 && !surfaced(secondId); i += 1) await poll();
    expect(ids()).toEqual(expect.arrayContaining([firstId, secondId]));
    expect(cursorReads(`page${secondPage}`)).toHaveLength(1);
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
      expectRefresh(store, false);
      // Active page failure unblocks the compat root instead of waiting forever.
      listSessionsByCwd.mockRejectedValueOnce(new Error('active page failed'));
      await act(async () => {
        await expect(
          store.stageWorkspaceRefresh('/work/collapsed'),
        ).rejects.toThrow('active page failed');
        await flush(10);
      });
      expectRefresh(store, true);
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
  it.each([
    { name: 'activity is disabled', props: { activityEnabled: false } },
    { name: 'Activity opens', props: { activityOpen: true } },
  ])('subscribes nothing when $name', async ({ props }) => {
    await renderProbe({ ...props, liveStateEnabled: false });
    expect(sessions).toEqual([]);
    expect(listSessionsByCwd).not.toHaveBeenCalled();
  });
});
