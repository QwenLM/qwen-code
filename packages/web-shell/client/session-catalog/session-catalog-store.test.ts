// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import {
  SESSION_CATALOG_RETENTION_MS,
  SessionCatalogStore,
  getSessionCatalogQueryKey,
  loadSessionCatalogOnce,
  peekSessionCatalogDisplayName,
  peekSessionCatalogSummary,
  subscribeSessionCatalogWorkspacePages,
  type SessionCatalogQuery,
} from './session-catalog-store';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function page(
  sessionId: string,
  workspaceCwd = '/work',
): DaemonSessionListPage {
  return {
    sessions: [{ sessionId, workspaceCwd }],
    nextCursor: 'next',
    liveMergeFailed: true,
    truncated: true,
  };
}

function query(
  workspaceCwd: string,
  routeKind: SessionCatalogQuery['routeKind'] = 'legacy',
): SessionCatalogQuery {
  return {
    routeKind,
    workspaceCwd,
    options: { pageSize: 1000, archiveState: 'active' },
  };
}

describe('SessionCatalogStore', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let qualified: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    qualified = vi.fn();
    const client = {
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: qualified,
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  it('preserves the catalog while paused and refreshes subscribers after recovery', async () => {
    legacy.mockResolvedValue(page('cached'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 10_000,
    });
    await flushMicrotasks();
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
      'cached',
    );
    store.setPaused(true);
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
      'cached',
    );
    await expect(store.refresh(target)).rejects.toMatchObject({
      name: 'DaemonUnavailableError',
    });
    legacy.mockResolvedValue(page('fresh'));
    store.setPaused(false);
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe('fresh');
    unsubscribe();
  });

  it.each(['success', 'failure'])(
    'queues a recovery read behind an old in-flight %s without polling',
    async (completion) => {
      const old = deferred<DaemonSessionListPage>();
      legacy.mockReturnValueOnce(old.promise).mockResolvedValue(page('fresh'));
      const target = query('/work');
      const unsubscribe = store.subscribe(target, vi.fn(), {
        autoLoad: true,
        maxAgeMs: 1_000,
      });
      await flushMicrotasks();
      expect(legacy).toHaveBeenCalledOnce();
      store.setPaused(true);
      store.setPaused(false);
      expect(legacy).toHaveBeenCalledOnce();

      if (completion === 'success') old.resolve(page('old'));
      else old.reject(new TypeError('offline'));
      await flushMicrotasks();
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
        'fresh',
      );
      expect(store.getSnapshot(target).stale).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(legacy).toHaveBeenCalledTimes(2);
      unsubscribe();
    },
  );

  it('keys every wire-affecting option and route kind', () => {
    const base = query('/work');
    expect(getSessionCatalogQueryKey(base)).toBe(
      getSessionCatalogQueryKey({ ...base, options: { ...base.options } }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({ ...base, routeKind: 'qualified' }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({ ...base, workspaceCwd: '/other' }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({
        ...base,
        options: { ...base.options, sourceId: 'source' },
      }),
    );
    for (const options of [
      { pageSize: 25 },
      { cursor: 'cursor' },
      { archiveState: 'archived' as const },
      { view: 'organized' as const },
      { group: 'pinned' },
      { parentSessionId: 'parent' },
      { sourceType: 'side-task' },
      { sourceId: 'source' },
      { liveOnly: true },
    ]) {
      expect(getSessionCatalogQueryKey(base)).not.toBe(
        getSessionCatalogQueryKey({
          ...base,
          options: { ...base.options, ...options },
        }),
      );
    }
  });

  it('updates and clears turn errors from live state', async () => {
    const target = query('/work');
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'one', workspaceCwd: '/work' }],
    });
    await store.loadOnce(target);
    const live = {
      sessionId: 'one',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    store.applyLiveState('/work', [{ ...live, hasTurnError: true }]);
    expect(store.getSnapshot(target).page?.sessions[0]).toMatchObject({
      hasTurnError: true,
    });
    store.applyLiveState('/work', [{ ...live, hasTurnError: false }]);
    expect(store.getSnapshot(target).page?.sessions[0]).toMatchObject({
      hasTurnError: false,
    });
  });

  describe('continuation hint freshness', () => {
    const target = query('/work');
    const live = {
      sessionId: 'one',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };

    beforeEach(async () => {
      legacy.mockResolvedValue({
        sessions: [
          {
            sessionId: 'one',
            workspaceCwd: '/work',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:01:00.000Z',
            needsContinuation: true,
          },
        ],
      });
      await store.loadOnce(target);
    });

    it('clears the hint when a newer live terminal watermark lands', () => {
      store.applyLiveState('/work', [
        { ...live, updatedAt: '2026-01-01T00:02:00.000Z' },
      ]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBeUndefined();
    });

    it.each([
      ['equal', '2026-01-01T00:01:00.000Z'],
      ['older', '2026-01-01T00:00:30.000Z'],
    ])('keeps the hint for an %s watermark', (_label, updatedAt) => {
      store.applyLiveState('/work', [{ ...live, updatedAt }]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBe(true);
    });

    it('keeps the hint when the live entry carries no watermark', () => {
      store.applyLiveState('/work', [live]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBe(true);
    });
  });

  it('keeps a pending prompt title on every catalog read until a custom title lands', async () => {
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Fix login');

    legacy.mockResolvedValueOnce({
      ...page('session-1'),
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/work',
          displayName: 'a long first prompt',
        },
      ],
    });
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Fix login');

    legacy.mockResolvedValueOnce({
      ...page('session-1'),
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/work',
          displayName: 'Server title',
          titleSource: 'manual',
        },
      ],
    });
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Server title');

    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBeUndefined();
  });

  it('drops a pending title when a real rename clears it', async () => {
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    store.clearPendingSessionTitle('/work', 'session-1');
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBeUndefined();
  });

  it('does not let a cleared pending title overwrite a manual rename', async () => {
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    store.clearPendingSessionTitle('/work', 'session-1');
    store.patchSession('/work', 'session-1', { displayName: 'Bug hunt' });
    store.invalidateWorkspace('/work');
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Bug hunt');
  });

  it('peeks a cached display name without scheduling a request', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    response.resolve({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          displayName: 'Fix the header',
        },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    legacy.mockClear();
    const timersBefore = vi.getTimerCount();
    expect(store.peekSessionDisplayName('s1', '/work')).toBe('Fix the header');
    // "Without scheduling a request" means no request AND no timer: a trailing
    // refresh would only fire on a later tick, so check both before and after
    // letting the timers run.
    expect(vi.getTimerCount()).toBe(timersBefore);
    await vi.advanceTimersByTimeAsync(0);
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'peeks the most recently refreshed title regardless of query insertion order (reversed: %s)',
    async (reversed) => {
      const legacyQuery = query('/work');
      const qualifiedQuery = query('/work', 'qualified');
      for (const target of reversed
        ? [qualifiedQuery, legacyQuery]
        : [legacyQuery, qualifiedQuery]) {
        store.getSnapshot(target);
      }
      legacy.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Old' },
        ],
      });
      await store.loadOnce(legacyQuery);
      await vi.advanceTimersByTimeAsync(1);
      qualified.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'New' },
        ],
      });
      await store.loadOnce(qualifiedQuery);
      expect(store.peekSessionDisplayName('s1', '/work')).toBe('New');

      await vi.advanceTimersByTimeAsync(1);
      legacy.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Newest' },
        ],
      });
      await store.loadOnce(legacyQuery, { fresh: true });
      expect(store.peekSessionDisplayName('s1', '/work')).toBe('Newest');
    },
  );

  it('peeks by workspace and ignores blank or unknown names', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    response.resolve({
      ...page('s1'),
      sessions: [
        { sessionId: 's1', workspaceCwd: '/work', displayName: 'Named' },
        { sessionId: 's2', workspaceCwd: '/work', displayName: '   ' },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    expect(store.peekSessionDisplayName('s1', '/work')).toBe('Named');
    expect(store.peekSessionDisplayName('s2', '/work')).toBeUndefined();
    expect(store.peekSessionDisplayName('missing', '/work')).toBeUndefined();
    // A same-id session in another workspace must not answer.
    expect(store.peekSessionDisplayName('s1', '/other')).toBeUndefined();
    expect(store.peekSessionDisplayName('s1', undefined)).toBeUndefined();
  });

  it('does not answer with a row from another workspace', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    response.resolve({
      ...page('foreign'),
      sessions: [
        {
          sessionId: 'foreign',
          workspaceCwd: '/elsewhere',
          displayName: 'Foreign title',
        },
        { sessionId: 'bare', displayName: 'Row without a workspace' },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    // A page for one workspace can carry rows from another (the daemon merges
    // live runtime state); they must not name a session here.
    expect(store.peekSessionDisplayName('foreign', '/work')).toBeUndefined();
    expect(store.peekSessionDisplayName('bare', '/work')).toBe(
      'Row without a workspace',
    );
  });

  it('delegates the exported peek to the client store', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Named' },
        ],
      }),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const loaded = loadSessionCatalogOnce(client, query('/work'));
    // Only the zero-delay load schedule may run: `runAllTimersAsync` would
    // also fire the retention cleanup and drop the entry this peeks at.
    await vi.advanceTimersByTimeAsync(0);
    await loaded;

    expect(peekSessionCatalogDisplayName(client, 's1', '/work')).toBe('Named');
    expect(
      peekSessionCatalogDisplayName(client, undefined, '/work'),
    ).toBeUndefined();
    expect(peekSessionCatalogSummary(client, 's1', '/work')?.displayName).toBe(
      'Named',
    );
    expect(peekSessionCatalogSummary(client, 's1', '/other')).toBeUndefined();
    expect(
      peekSessionCatalogSummary(client, undefined, '/work'),
    ).toBeUndefined();
  });

  it('notifies workspace page listeners only when a page changes and stops after unsubscribe', async () => {
    const pageListener = vi.fn();
    const otherWorkspaceListener = vi.fn();
    const unsubscribe = store.subscribeWorkspacePages('/work', pageListener);
    const unsubscribeOther = store.subscribeWorkspacePages(
      '/other',
      otherWorkspaceListener,
    );

    const first = deferred<DaemonSessionListPage>();
    legacy.mockReturnValueOnce(first.promise);
    const target = query('/work');
    const unsubQuery = store.subscribe(target, vi.fn(), { autoLoad: true });
    // Loading state flip without a page must not fire workspace page listeners.
    expect(pageListener).not.toHaveBeenCalled();

    first.resolve({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 42,
              url: 'https://github.com/example/repo/pull/42',
              state: 'open',
            },
          ],
        },
      ],
    });
    await flushMicrotasks();
    expect(pageListener).toHaveBeenCalledTimes(1);
    expect(otherWorkspaceListener).not.toHaveBeenCalled();
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(42);

    // Marking stale alone must not fire page listeners.
    store.invalidateWorkspace('/work', { background: true });
    expect(pageListener).toHaveBeenCalledTimes(1);

    // Volatile live-state updates must not fire workspace page listeners
    // either (otherwise unrelated active sessions would re-render App every 2s).
    store.applyLiveState('/work', [
      {
        sessionId: 's1',
        workspaceCwd: '/work',
        clientCount: 2,
        hasActivePrompt: true,
        updatedAt: '2026-12-10T06:05:00.000Z',
      },
    ]);
    expect(pageListener).toHaveBeenCalledTimes(1);

    // Fresh non-stale pages take precedence over retained stale pages even when
    // the stale page carries a strictly newer timestamp.
    const freshTarget: SessionCatalogQuery = {
      ...query('/work'),
      options: { ...query('/work').options, pageSize: 20 },
    };
    legacy.mockResolvedValueOnce({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 99,
              url: 'https://github.com/example/repo/pull/99',
              state: 'merged',
            },
          ],
        },
      ],
    });
    const unsubFresh = store.subscribe(freshTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    expect(pageListener).toHaveBeenCalledTimes(2);
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(99);

    // Advance time and load a newer legacy page: its commit sequence is newer,
    // so it wins while both pages are healthy.
    await vi.advanceTimersByTimeAsync(1_000);
    const newerStaleTarget: SessionCatalogQuery = {
      ...query('/work'),
      options: { ...query('/work').options, pageSize: 50 },
    };
    legacy.mockResolvedValueOnce({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 88,
              url: 'https://github.com/example/repo/pull/88',
              state: 'open',
            },
          ],
        },
      ],
    });
    const unsubStale = store.subscribe(newerStaleTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    expect(pageListener).toHaveBeenCalledTimes(3);
    // Before marking stale, the strictly newer fresh page (#88) wins.
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(88);
    // Failing a refresh on newerStaleTarget retains its last-known-good page
    // and only adds `error`/`stale`. The retained page still carries the newer
    // commit sequence, so it must keep winning over the older healthy page:
    // ranking health first would regress the header to the older PR (#99).
    legacy.mockRejectedValueOnce(new Error('HTTP 503'));
    await expect(store.refresh(newerStaleTarget)).rejects.toThrow('HTTP 503');
    expect(store.getSnapshot(newerStaleTarget).stale).toBe(true);
    expect(store.getSnapshot(newerStaleTarget).error).toBeDefined();
    expect(store.getSnapshot(freshTarget).stale).toBe(false);
    expect(
      (store.getSnapshot(newerStaleTarget).updatedAt ?? 0) >
        (store.getSnapshot(freshTarget).updatedAt ?? 0),
    ).toBe(true);
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(88);

    // An in-flight background invalidation marks entries stale while retaining
    // the error above; the newer commit sequence must still win during the
    // request window instead of demoting to the older page (#99).
    const pendingRefresh = deferred<DaemonSessionListPage>();
    legacy.mockReturnValueOnce(pendingRefresh.promise);
    store.invalidateWorkspace('/work', { background: true });
    expect(store.getSnapshot(freshTarget).stale).toBe(true);
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(88);
    pendingRefresh.resolve(page('s1'));
    await flushMicrotasks();

    unsubStale();
    unsubFresh();

    // patchSession notifies workspace page listeners once per metadata patch
    // (prs, prsUnreadable, displayName), and never for unrelated fields.
    const callsBeforePatch = pageListener.mock.calls.length;
    store.patchSession('/work', 's1', { isArchived: true });
    expect(pageListener).toHaveBeenCalledTimes(callsBeforePatch);
    store.patchSession('/work', 's1', {
      prs: [
        {
          number: 101,
          url: 'https://github.com/example/repo/pull/101',
          state: 'open',
        },
      ],
    });
    expect(pageListener).toHaveBeenCalledTimes(callsBeforePatch + 1);
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(101);
    store.patchSession('/work', 's1', { prsUnreadable: true });
    expect(pageListener).toHaveBeenCalledTimes(callsBeforePatch + 2);
    store.patchSession('/work', 's1', { displayName: 'Renamed via patch' });
    expect(pageListener).toHaveBeenCalledTimes(callsBeforePatch + 3);

    // Coordinated commitWorkspaceRefresh must notify listeners once.
    const callsBeforeCommit = pageListener.mock.calls.length;
    legacy.mockResolvedValue({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 100,
              url: 'https://github.com/example/repo/pull/100',
              state: 'open',
            },
          ],
        },
      ],
    });
    const staged = await store.stageWorkspaceRefresh('/work');
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(pageListener).toHaveBeenCalledTimes(callsBeforeCommit + 1);
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(100);

    unsubscribe();
    unsubscribeOther();
    unsubQuery();

    const callsAfterUnsub = pageListener.mock.calls.length;
    // Force a real publication after the workspace listener unsubscribed:
    // invalidate so the re-subscribe must issue a request, then commit a page.
    // A no-op unsubscribe would leave pageListener subscribed and this commit
    // would notify it, turning the unchanged-count assertion red.
    store.invalidateWorkspace('/work', { background: true });
    const second = deferred<DaemonSessionListPage>();
    legacy.mockReturnValueOnce(second.promise);
    const unsubQuery2 = store.subscribe(target, vi.fn(), { autoLoad: true });
    second.resolve(page('s1'));
    await flushMicrotasks();
    expect(pageListener).toHaveBeenCalledTimes(callsAfterUnsub);
    unsubQuery2();
  });

  it('ranks pages by commit sequence when timestamps tie and both pages are healthy', async () => {
    // Same-millisecond commits make `updatedAt` tie, so only the commit
    // sequence can decide. The FIRST-inserted entry is re-committed last, so
    // dropping the sequence comparison would let Map iteration order pick the
    // later-inserted entry instead.
    const firstTarget = query('/work');
    const secondTarget: SessionCatalogQuery = {
      ...query('/work'),
      options: { ...query('/work').options, pageSize: 50 },
    };
    const pageWith = (n: number) => ({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: n,
              url: `https://github.com/example/repo/pull/${n}`,
              state: 'open' as const,
            },
          ],
        },
      ],
    });
    legacy.mockResolvedValueOnce(pageWith(77));
    const unsubFirst = store.subscribe(firstTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    legacy.mockResolvedValueOnce(pageWith(88));
    const unsubSecond = store.subscribe(secondTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    expect(store.getSnapshot(firstTarget).error).toBeUndefined();
    expect(store.getSnapshot(secondTarget).error).toBeUndefined();
    expect(store.getSnapshot(firstTarget).updatedAt).toBe(
      store.getSnapshot(secondTarget).updatedAt,
    );
    // Re-commit the first-inserted entry within the same millisecond.
    legacy.mockResolvedValueOnce(pageWith(77));
    await store.refresh(firstTarget);
    await flushMicrotasks();
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(77);
    unsubFirst();
    unsubSecond();
  });

  it('keeps the freshest page winning after a metadata patch touches every loaded page', async () => {
    // The FIRST-inserted page is the freshest. A per-entry commit sequence would
    // hand the higher sequence to the later-inserted older page, letting Map
    // insertion order outrank freshness and demote the freshest page.
    const fresherTarget = query('/work');
    const olderTarget: SessionCatalogQuery = {
      ...query('/work'),
      options: { ...query('/work').options, pageSize: 50 },
    };
    legacy.mockResolvedValueOnce({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 22,
              url: 'https://github.com/example/repo/pull/22',
              state: 'open',
            },
          ],
        },
      ],
    });
    const unsubFresher = store.subscribe(fresherTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();

    // The second page is loaded later but carries an older server timestamp.
    legacy.mockResolvedValueOnce({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 11,
              url: 'https://github.com/example/repo/pull/11',
              state: 'open',
            },
          ],
        },
      ],
    });
    const unsubOlder = store.subscribe(olderTarget, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    legacy.mockResolvedValueOnce({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          prs: [
            {
              number: 22,
              url: 'https://github.com/example/repo/pull/22',
              state: 'open',
            },
          ],
        },
      ],
    });
    await store.refresh(fresherTarget);
    await flushMicrotasks();

    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(22);
    expect(
      (store.getSnapshot(fresherTarget).updatedAt ?? 0) >
        (store.getSnapshot(olderTarget).updatedAt ?? 0),
    ).toBe(true);

    store.patchSession('/work', 's1', { displayName: 'Renamed everywhere' });

    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(22);
    expect(store.peekSessionSummary('s1', '/work')?.displayName).toBe(
      'Renamed everywhere',
    );
    unsubFresher();
    unsubOlder();
  });

  it('delegates workspace page subscriptions through the client helper', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue(page('s2')),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const onPage = vi.fn();
    const unsubscribe = subscribeSessionCatalogWorkspacePages(
      client,
      '/work',
      onPage,
    );
    const loaded = loadSessionCatalogOnce(client, query('/work'));
    await vi.advanceTimersByTimeAsync(0);
    await loaded;

    expect(onPage).toHaveBeenCalledTimes(1);
    expect(peekSessionCatalogSummary(client, 's2', '/work')?.sessionId).toBe(
      's2',
    );
    unsubscribe();
  });

  it('shares an automatic request and preserves page metadata', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = store.subscribe(target, first, { autoLoad: true });
    const unsubscribeSecond = store.subscribe(target, second, {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    response.resolve(page('s1'));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot(target).page).toEqual(page('s1'));
    expect(store.getSnapshot(target).stale).toBe(false);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it('refreshes an expired retained page for a new automatic subscriber', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    unsubscribe();

    const unsubscribeFresh = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribeFresh();

    await vi.advanceTimersByTimeAsync(1_000);
    const unsubscribeAgain = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('refreshed'));
    unsubscribeAgain();
  });

  it('shares an in-flight request between non-fresh command loads', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');

    const first = store.loadOnce(target);
    const second = store.loadOnce(target);

    expect(legacy).toHaveBeenCalledTimes(1);
    response.resolve(page('shared'));
    await expect(Promise.all([first, second])).resolves.toEqual([
      page('shared'),
      page('shared'),
    ]);
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  it('does not attach a command load to an already failed revision', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    let recovery: Promise<DaemonSessionListPage> | undefined;
    let recoveryStarted = false;
    const unsubscribe = store.subscribe(
      target,
      () => {
        if (store.getSnapshot(target).error && !recoveryStarted) {
          recoveryStarted = true;
          recovery = store.loadOnce(target);
        }
      },
      { autoLoad: true },
    );

    first.reject(new Error('offline'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);

    second.resolve(page('recovered'));
    await expect(recovery).resolves.toEqual(page('recovered'));
    unsubscribe();
  });

  it('reserves one request slot for interactive work', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeC = store.subscribe(query('/c'), vi.fn(), {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    const interactive = store.loadOnce(query('/interactive'), { fresh: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(legacy).toHaveBeenLastCalledWith('/interactive', expect.any(Object));

    requests.get('/interactive')?.resolve(page('interactive'));
    await interactive;
    expect(legacy).toHaveBeenCalledTimes(2);
    requests.get('/a')?.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(3);
    requests.get('/b')?.resolve(page('b'));
    requests.get('/c')?.resolve(page('c'));
    unsubscribeA();
    unsubscribeB();
    unsubscribeC();
  });

  it('caps total concurrency at two and upgrades an existing queued job', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeC = store.subscribe(query('/c'), vi.fn(), {
      autoLoad: true,
    });

    const refreshC = store.refresh(query('/c'));
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/c']);

    const refreshD = store.refresh(query('/d'));
    expect(legacy).toHaveBeenCalledTimes(2);
    requests.get('/c')?.resolve(page('c'));
    await refreshC;
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/c', '/d']);

    requests.get('/d')?.resolve(page('d'));
    await refreshD;
    expect(legacy).toHaveBeenCalledTimes(3);
    requests.get('/a')?.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/a',
      '/c',
      '/d',
      '/b',
    ]);
    requests.get('/b')?.resolve(page('b'));
    await flushMicrotasks();
    unsubscribeA();
    unsubscribeB();
    unsubscribeC();
  });

  it('upgrades a queued poll when the query gains an initial-load subscriber', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeBlocker = store.subscribe(query('/blocker'), vi.fn(), {
      autoLoad: true,
    });
    const target = query('/poll');
    const unsubscribePoll = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(100);
    const unsubscribeInitial = store.subscribe(query('/initial'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeTargetLoad = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });

    requests.get('/blocker')?.resolve(page('blocker'));
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/blocker',
      '/poll',
    ]);

    requests.get('/poll')?.resolve(page('poll'));
    await flushMicrotasks();
    requests.get('/initial')?.resolve(page('initial'));
    await flushMicrotasks();
    unsubscribeTargetLoad();
    unsubscribeInitial();
    unsubscribePoll();
    unsubscribeBlocker();
  });

  it('discards an in-flight response invalidated by a fresh reload', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    const reload = store.refresh(target);

    first.resolve(page('stale'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toBeUndefined();

    second.resolve(page('fresh'));
    await expect(reload).resolves.toEqual(page('fresh'));
    expect(store.getSnapshot(target).page?.sessions[0]?.sessionId).toBe(
      'fresh',
    );
    unsubscribe();
  });

  it('finishes an unobserved fresh load after an in-flight invalidation', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    const load = store.loadOnce(target, { fresh: true });

    store.invalidateWorkspace('/work', { background: true });
    first.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toBeUndefined();

    second.resolve(page('fresh'));
    await expect(load).resolves.toEqual(page('fresh'));
  });

  it('coalesces poll ticks while a request is in flight', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(legacy).toHaveBeenCalledTimes(1);
    response.resolve(page('done'));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(99);
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('uses the shortest subscriber poll interval', async () => {
    legacy.mockResolvedValue(page('polled'));
    const target = query('/work');
    const unsubscribeSlow = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 300,
    });
    const unsubscribeFast = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 100,
    });
    await flushMicrotasks();
    legacy.mockClear();

    await vi.advanceTimersByTimeAsync(99);
    expect(legacy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribeFast();
    unsubscribeSlow();
  });

  it('retains stale data on error, backs off automatic retries, and lets manual refresh bypass backoff', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    legacy.mockRejectedValueOnce(new Error('offline'));
    await expect(store.refresh(target)).rejects.toThrow('offline');
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      stale: true,
      error: expect.objectContaining({ message: 'offline' }),
    });

    legacy.mockResolvedValueOnce(page('manual'));
    await expect(store.refresh(target)).resolves.toEqual(page('manual'));
    expect(legacy).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('waits thirty seconds before retrying a failed automatic load', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('retried'));
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(legacy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('preserves an automatic retry when a query resubscribes during backoff', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('retried'));
    const target = query('/work');
    const unsubscribeFirst = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    const unsubscribeSecond = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });
    unsubscribeFirst();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(legacy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(2);

    unsubscribeSecond();
  });

  it('patches only the owning workspace without changing page metadata', async () => {
    legacy.mockImplementation(async (cwd: string) => page(cwd, cwd));
    await store.loadOnce(query('/a'), { fresh: true });
    await store.loadOnce(query('/b'), { fresh: true });

    store.patchSession('/a', '/a', {
      displayName: 'Renamed',
      hasActivePrompt: true,
    });

    const patched = store.getSnapshot(query('/a')).page;
    expect(patched?.sessions[0]).toMatchObject({
      displayName: 'Renamed',
      hasActivePrompt: true,
    });
    expect(patched?.nextCursor).toBe('next');
    expect(store.getSnapshot(query('/b')).page?.sessions[0]?.displayName).toBe(
      undefined,
    );
  });

  describe('applySessionPinToggle', () => {
    const pinnedView = (workspaceCwd: string): SessionCatalogQuery => ({
      routeKind: 'legacy',
      workspaceCwd,
      options: {
        pageSize: 1000,
        archiveState: 'active',
        view: 'organized',
        group: 'pinned',
      },
    });

    it('pins across loaded pages and leaves unloaded or foreign pages alone', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const existingPin = {
        sessionId: 'other',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(async (cwd: string) => ({
        sessions:
          cwd === '/work'
            ? [row]
            : [{ sessionId: 'foreign', workspaceCwd: cwd }],
      }));
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(query('/other'), { fresh: true });
      // The pinned-view page stays unloaded for /work: no entry may be
      // invented for it.
      await store.loadOnce(pinnedView('/other'), { fresh: true });
      legacy.mockImplementation(async () => ({ sessions: [existingPin] }));

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );

      expect(store.getSnapshot(query('/work')).page?.sessions[0]).toMatchObject(
        {
          isPinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );
      expect(
        store.getSnapshot(query('/other')).page?.sessions[0],
      ).toMatchObject({ sessionId: 'foreign' });
      expect(store.getSnapshot(pinnedView('/work')).page).toBeUndefined();
    });

    it('inserts the row into a loaded pinned-view page and patches it in place when already present', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const existingPin = {
        sessionId: 'other',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [existingPin] }
            : { sessions: [row] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );

      expect(store.getSnapshot(pinnedView('/work')).page?.sessions).toEqual([
        existingPin,
        {
          ...row,
          isPinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      ]);

      // Re-pin patches the existing row instead of duplicating it.
      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-03-03T00:00:00.000Z',
        },
      );
      expect(
        store.getSnapshot(pinnedView('/work')).page?.sessions,
      ).toHaveLength(2);
    });

    it('unpins by removing the row from the pinned page and clearing pinnedAt elsewhere', async () => {
      const row = {
        sessionId: 'plain',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [row] }
            : { sessions: [row] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle('/work', { ...row }, { pinned: false });

      expect(store.getSnapshot(pinnedView('/work')).page?.sessions).toEqual([]);
      const patched = store.getSnapshot(query('/work')).page?.sessions[0];
      expect(patched?.isPinned).toBe(false);
      expect(patched?.pinnedAt).toBeUndefined();
    });

    it('survives unrelated patchSession churn after the toggle (R5-1)', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const sibling = {
        sessionId: 'sibling',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [sibling] }
            : { sessions: [row, sibling] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );
      // Churn that never touches pin state: a rename of another session and
      // a live-state tick both mint fresh page references.
      store.patchSession('/work', 'sibling', { displayName: 'Renamed' });
      store.applyLiveState('/work', [
        {
          sessionId: 'sibling',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-02-03T00:00:00.000Z',
        },
      ]);

      expect(
        store
          .getSnapshot(pinnedView('/work'))
          .page?.sessions.map((session) => session.sessionId),
      ).toEqual(['sibling', 'plain']);
      // The all-sessions page keeps activity order; the toggled row must
      // still carry the pin state after the churn.
      expect(
        store
          .getSnapshot(query('/work'))
          .page?.sessions.find((session) => session.sessionId === 'plain'),
      ).toMatchObject({
        isPinned: true,
        pinnedAt: '2026-02-02T00:00:00.000Z',
      });
    });
  });

  it('overlays live state and clears volatile fields for persisted-only sessions', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'live',
          workspaceCwd: '/work',
          displayName: 'Live session',
          clientCount: 0,
          hasActivePrompt: false,
        },
        {
          sessionId: 'persisted',
          workspaceCwd: '/work',
          displayName: 'Persisted session',
          clientCount: 2,
          hasActivePrompt: true,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: true,
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'live',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);

    expect(store.getSnapshot(target).page?.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'live',
        displayName: 'Live session',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      }),
      expect.objectContaining({
        sessionId: 'persisted',
        displayName: 'Persisted session',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      }),
    ]);
  });

  it('stamps a fresher live watermark and reorders the active page', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:03.000Z',
      },
    ]);

    expect(
      store.getSnapshot(target).page?.sessions.map((session) => ({
        sessionId: session.sessionId,
        updatedAt: session.updatedAt,
      })),
    ).toEqual([
      { sessionId: 'a', updatedAt: '2026-08-17T00:00:03.000Z' },
      { sessionId: 'b', updatedAt: '2026-08-17T00:00:02.000Z' },
    ]);
  });

  it('keeps recency ordering on output updates and reorders only for a new turn', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'newer',
          workspaceCwd: '/work',
          recencyAt: '2026-08-17T00:00:02.000Z',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'older',
          workspaceCwd: '/work',
          recencyAt: '2026-08-17T00:00:01.000Z',
          updatedAt: '2026-08-17T00:00:01.000Z',
          needsContinuation: { reason: 'cancelled' },
        },
      ],
    });
    const target = query('/work');
    target.options.sortBy = 'recencyAt';
    await store.loadOnce(target, { fresh: true });
    const live = {
      sessionId: 'older',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      updatedAt: '2026-08-17T00:00:04.000Z',
      recencyAt: '2026-08-17T00:00:01.000Z',
    };
    store.applyLiveState('/work', [live]);
    const outputPage = store.getSnapshot(target).page!;
    expect(outputPage.sessions.map((row) => row.sessionId)).toEqual([
      'newer',
      'older',
    ]);
    expect(outputPage.sessions[1].updatedAt).toBe(live.updatedAt);
    expect(outputPage.sessions[1].needsContinuation).toBeUndefined();
    store.applyLiveState('/work', [
      { ...live, recencyAt: '2026-08-17T00:00:05.000Z' },
    ]);
    expect(
      store.getSnapshot(target).page!.sessions.map((row) => row.sessionId),
    ).toEqual(['older', 'newer']);
    store.applyLiveState('/work', [
      { ...live, recencyAt: '2026-08-17T00:00:03.000Z' },
    ]);
    expect(store.getSnapshot(target).page!.sessions[0].recencyAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );
    expect(
      store.getSnapshot(target).page!.sessions.map((row) => row.sessionId),
    ).toEqual(['older', 'newer']);
    store.applyLiveState('/work', [{ ...live, recencyAt: 'invalid' }]);
    expect(store.getSnapshot(target).page!.sessions[0].recencyAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );
  });

  it('keeps cursor pages outside live recency reordering', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'old',
          workspaceCwd: '/work',
          recencyAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    target.options = { ...target.options, sortBy: 'recencyAt', cursor: 'next' };
    await store.loadOnce(target, { fresh: true });
    store.applyLiveState('/work', [
      {
        sessionId: 'old',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        recencyAt: '2026-08-17T00:00:05.000Z',
      },
    ]);
    expect(store.getSnapshot(target).page!.sessions[0].recencyAt).toBe(
      '2026-08-17T00:00:01.000Z',
    );
  });

  it.each(['active', 'archived'] as const)(
    'does not advance recency for an archived row on an %s page',
    async (archiveState) => {
      legacy.mockResolvedValue({
        sessions: [
          {
            sessionId: 'newer',
            workspaceCwd: '/work',
            recencyAt: '2026-08-17T00:00:02.000Z',
          },
          {
            sessionId: 'archived',
            workspaceCwd: '/work',
            isArchived: true,
            recencyAt: '2026-08-17T00:00:01.000Z',
          },
        ],
      });
      const target = query('/work');
      target.options = { ...target.options, sortBy: 'recencyAt', archiveState };
      await store.loadOnce(target, { fresh: true });
      store.applyLiveState('/work', [
        {
          sessionId: 'archived',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          recencyAt: '2026-08-17T00:00:05.000Z',
        },
        {
          sessionId: 'newer',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          recencyAt: '2026-08-17T00:00:04.000Z',
        },
      ]);
      expect(
        store
          .getSnapshot(target)
          .page!.sessions.map(({ sessionId, recencyAt }) => ({
            sessionId,
            recencyAt,
          })),
      ).toEqual([
        {
          sessionId: 'newer',
          recencyAt:
            archiveState === 'active'
              ? '2026-08-17T00:00:04.000Z'
              : '2026-08-17T00:00:02.000Z',
        },
        { sessionId: 'archived', recencyAt: '2026-08-17T00:00:01.000Z' },
      ]);
    },
  );

  it('ignores stale, invalid, or archived-row watermarks', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'gone',
          workspaceCwd: '/work',
          isArchived: true,
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    // Each case applies separately — live-state rows are indexed by session
    // id, so batching duplicate ids would drop all but the last entry.
    // Stale and unparsable stamps must not regress or corrupt the row.
    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:01.000Z',
      },
    ]);
    store.applyLiveState('/work', [
      { sessionId: 'a', ...volatileState, updatedAt: 'not-a-timestamp' },
    ]);
    // An archived row never accepts a live activity stamp.
    store.applyLiveState('/work', [
      {
        sessionId: 'gone',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:09.000Z',
      },
    ]);

    expect(
      store.getSnapshot(target).page?.sessions.map((session) => ({
        sessionId: session.sessionId,
        updatedAt: session.updatedAt,
      })),
    ).toEqual([
      { sessionId: 'a', updatedAt: '2026-08-17T00:00:02.000Z' },
      { sessionId: 'gone', updatedAt: '2026-08-17T00:00:01.000Z' },
    ]);
  });

  it('never stamps archived or cursored pages', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const archived = {
      ...query('/work'),
      options: { pageSize: 1000, archiveState: 'archived' as const },
    };
    const cursored = {
      ...query('/work'),
      options: { ...query('/work').options, cursor: 'cursor-1' },
    };
    await store.loadOnce(archived, { fresh: true });
    await store.loadOnce(cursored, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 3,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:09.000Z',
      },
    ]);

    for (const target of [archived, cursored]) {
      const row = store.getSnapshot(target).page?.sessions[0];
      // The volatile overlay still applies; only the activity stamp is
      // rejected outside reorder-owning pages.
      expect(row).toMatchObject({
        sessionId: 'a',
        clientCount: 3,
        updatedAt: '2026-08-17T00:00:01.000Z',
      });
    }
  });

  it('separates question-sort cache pages and preserves their order on assistant activity', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          lastUserPromptAt: '2026-08-17T00:00:02.000Z',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          lastUserPromptAt: '2026-08-17T00:00:01.000Z',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const sorted = {
      ...query('/work'),
      options: {
        ...query('/work').options,
        sortBy: 'lastUserPromptAt' as const,
      },
    };
    expect(getSessionCatalogQueryKey(sorted)).not.toBe(
      getSessionCatalogQueryKey(query('/work')),
    );
    await store.loadOnce(sorted, { fresh: true });
    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:10:00.000Z',
      },
    ]);
    const rows = store.getSnapshot(sorted).page?.sessions;
    expect(rows?.map((row) => row.sessionId)).toEqual(['b', 'a']);
    expect(rows?.[1].updatedAt).toBe('2026-08-17T00:10:00.000Z');
  });

  it('keeps pinned rows ahead when reordering an organized page', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'pinned',
          workspaceCwd: '/work',
          isPinned: true,
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:03.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
      ],
    });
    const organized = {
      ...query('/work'),
      options: {
        ...query('/work').options,
        view: 'organized' as const,
        group: 'all',
      },
    };
    await store.loadOnce(organized, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:04.000Z',
      },
    ]);

    expect(
      store
        .getSnapshot(organized)
        .page?.sessions.map((session) => session.sessionId),
    ).toEqual(['pinned', 'a', 'b']);
  });

  it('records, snapshots, and resolves pending session activity', async () => {
    const wake = vi.fn();
    const stopWake = store.onLiveStateWake(wake);

    // Without live-state ownership the record is a no-op.
    store.recordSessionActivity('/work', 'a');
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();

    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    store.recordSessionActivity('/work', 'a');
    expect(wake).toHaveBeenCalledWith('/work');
    const first = store.snapshotSessionActivity('/work');
    const firstSequence = first?.get('a');
    expect(firstSequence).toBeDefined();

    // A completion recorded mid-flight bumps the sequence; settling with
    // the stale sequence must keep the newer pending entry.
    store.recordSessionActivity('/work', 'a');
    store.resolveSessionActivity('/work', 'a', firstSequence!);
    const second = store.snapshotSessionActivity('/work');
    expect(second?.get('a')).toBeGreaterThan(firstSequence!);

    store.resolveSessionActivity('/work', 'a', second!.get('a')!);
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();

    // Releasing the last live-state user drops pending completions.
    store.recordSessionActivity('/work', 'b');
    releaseLiveState();
    await Promise.resolve();
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    stopWake();
  });

  it('absorbs watermarks only for rows on reorder-owning pages', async () => {
    legacy.mockImplementation(
      async (_cwd: string, options: { archiveState?: string }) => ({
        sessions:
          options.archiveState === 'archived'
            ? [{ sessionId: 'archived-only', workspaceCwd: '/work' }]
            : [
                { sessionId: 'a', workspaceCwd: '/work' },
                {
                  sessionId: 'row-archived',
                  workspaceCwd: '/work',
                  isArchived: true,
                },
                { sessionId: 'foreign-row', workspaceCwd: '/elsewhere' },
                { sessionId: 'no-watermark', workspaceCwd: '/work' },
              ],
      }),
    );
    await store.loadOnce(query('/work'), { fresh: true });
    await store.loadOnce(
      {
        ...query('/work'),
        options: { pageSize: 1000, archiveState: 'archived' as const },
      },
      { fresh: true },
    );
    // The cursored page holds the only copy of a distinct session id, so a
    // watermark for it must not be reported as absorbed.
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'cursor-only', workspaceCwd: '/work' }],
    });
    await store.loadOnce(
      {
        ...query('/work'),
        options: { ...query('/work').options, cursor: 'cursor-1' },
      },
      { fresh: true },
    );

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    const stamp = '2026-08-17T00:00:09.000Z';
    const absorbed = store.applyLiveState('/work', [
      { sessionId: 'a', ...volatileState, updatedAt: stamp },
      { sessionId: 'row-archived', ...volatileState, updatedAt: stamp },
      { sessionId: 'foreign-row', ...volatileState, updatedAt: stamp },
      { sessionId: 'archived-only', ...volatileState, updatedAt: stamp },
      { sessionId: 'cursor-only', ...volatileState, updatedAt: stamp },
      { sessionId: 'unknown', ...volatileState, updatedAt: stamp },
      { sessionId: 'no-watermark', ...volatileState },
    ]);

    expect([...absorbed]).toEqual(['a']);
  });

  it('orders unstamped rows by createdAt and bounds stamps by createdAt', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'm',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:03.000Z',
        },
        {
          sessionId: 'zzz',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'aaa',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    // A live stamp older than a row's createdAt lower bound is rejected.
    store.applyLiveState('/work', [
      {
        sessionId: 'zzz',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:01.500Z',
      },
    ]);
    expect(
      store
        .getSnapshot(target)
        .page?.sessions.find((session) => session.sessionId === 'zzz')
        ?.updatedAt,
    ).toBeUndefined();

    // A fresher stamp on another row triggers a re-sort; the unstamped rows
    // must order by their createdAt lower bound, not the id tie-break.
    store.applyLiveState('/work', [
      {
        sessionId: 'm',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:04.000Z',
      },
    ]);
    expect(
      store.getSnapshot(target).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['m', 'zzz', 'aaa']);

    // A stamp above the createdAt lower bound is accepted.
    store.applyLiveState('/work', [
      {
        sessionId: 'zzz',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:05.000Z',
      },
    ]);
    expect(
      store.getSnapshot(target).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['zzz', 'm', 'aaa']);
  });

  it('stages active queries through their own route kind and stales retained pages', async () => {
    legacy.mockImplementation(async (cwd: string) => page(cwd, cwd));
    const active = query('/work');
    const pinned = {
      ...query('/work'),
      options: { ...query('/work').options, view: 'organized' as const },
    };
    const other = query('/other');
    await store.loadOnce(active, { fresh: true });
    await store.loadOnce(pinned, { fresh: true });
    await store.loadOnce(other, { fresh: true });
    const unsubscribe = store.subscribe(active, vi.fn());
    const activeBefore = store.getSnapshot(active).page;
    const pinnedBefore = store.getSnapshot(pinned).page;
    qualified.mockResolvedValue(page('fresh'));

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(qualified).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot(active).page).toBe(activeBefore);
    expect(store.getSnapshot(pinned).page).toBe(pinnedBefore);
    expect(store.getSnapshot(active).stale).toBe(true);
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(active).stale).toBe(false);
    expect(store.getSnapshot(pinned).stale).toBe(true);
    expect(store.getSnapshot(other).stale).toBe(false);
    expect(store.getSnapshot(active).page?.sessions[0]?.sessionId).toBe(
      '/work',
    );
    unsubscribe();
  });

  it('applies a pending title when a staged workspace refresh commits', async () => {
    const active = query('/work');
    legacy.mockResolvedValueOnce(page('cached'));
    await store.loadOnce(active, { fresh: true });
    const unsubscribe = store.subscribe(active, vi.fn());
    store.setPendingSessionTitle('/work', 'fresh', 'Fix login');
    legacy.mockResolvedValueOnce(page('fresh'));

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(active).page?.sessions[0]?.displayName).toBe(
      'Fix login',
    );
    unsubscribe();
  });

  it('routes live workspace invalidations and new queries through reconciliation', async () => {
    legacy.mockResolvedValue(page('cached'));
    const active = query('/work');
    await store.loadOnce(active, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    store.invalidateWorkspace('/work');
    const unsubscribeActive = store.subscribe(active, vi.fn(), {
      autoLoad: true,
    });

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );
    expect(
      store.consumeWorkspaceLiveStateRefreshRequest('/work'),
    ).toBeUndefined();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    const channel = {
      ...active,
      options: { ...active.options, sourceType: 'channel' },
    };
    const unsubscribeChannel = store.subscribe(channel, vi.fn());

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );

    unsubscribeChannel();
    releaseLiveState();
    unsubscribeActive();
  });

  it('resolves an explicit live-state refresh only from a staged commit', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    const refresh = store.refresh(target);

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );

    const staged = await store.stageWorkspaceRefresh('/work');
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.getSnapshot(target).page).toEqual(page('cached'));
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    await expect(refresh).resolves.toEqual(page('refreshed'));

    releaseLiveState();
  });

  it('resumes an explicit refresh when live-state ownership is released', async () => {
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stagedResponse.promise)
      .mockResolvedValueOnce(page('legacy-refresh'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    const refresh = store.refresh(target);
    const stagedPromise = store.stageWorkspaceRefresh('/work');
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();

    releaseLiveState();
    stagedResponse.resolve(page('staged'));
    await stagedPromise;
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    await expect(refresh).resolves.toEqual(page('legacy-refresh'));
  });

  it('does not publish an older request or a staged page before commit', async () => {
    const initial = deferred<DaemonSessionListPage>();
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(stagedResponse.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    const stagedPromise = store.stageWorkspaceRefresh('/work');
    initial.resolve(page('superseded'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.getSnapshot(target).page).toBeUndefined();

    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;
    expect(store.getSnapshot(target).page).toBeUndefined();
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(target).page).toEqual(page('staged'));
    unsubscribe();
  });

  it('queues an explicit refresh behind staging and rejects the stale commit', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn());
    const stagedResponse = deferred<DaemonSessionListPage>();
    const refreshedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(stagedResponse.promise)
      .mockReturnValueOnce(refreshedResponse.promise);

    const stagedPromise = store.stageWorkspaceRefresh('/work');
    const refreshPromise = store.refresh(target);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;

    expect(store.commitWorkspaceRefresh(staged)).toBe(false);
    expect(store.getSnapshot(target).page).toEqual(page('cached'));
    expect(legacy).toHaveBeenCalledTimes(3);
    refreshedResponse.resolve(page('refreshed'));
    await expect(refreshPromise).resolves.toEqual(page('refreshed'));
    unsubscribe();
  });

  it('does not supersede an explicit request that started before staging', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValueOnce(response.promise);
    const target = query('/work');
    const request = store.loadOnce(target, { fresh: true });

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(staged.complete).toBe(false);
    expect(qualified).not.toHaveBeenCalled();
    response.resolve(page('explicit'));
    await expect(request).resolves.toEqual(page('explicit'));
  });

  it('resolves a non-coordinated waiter after a live-mode invalidation', async () => {
    const initial = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce(page('rescued'));
    const target = query('/work');
    const request = store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    store.invalidateWorkspace('/work');

    initial.resolve(page('stale'));
    await flushMicrotasks();
    // The invalidation bumped the revision past the in-flight job; a real
    // follow-up job must settle the pre-live waiter.
    await expect(request).resolves.toEqual(page('rescued'));
    expect(legacy).toHaveBeenCalledTimes(2);
    releaseLiveState();
  });

  it('scopes a staged failure to the failing entry', async () => {
    legacy.mockResolvedValue(page('cached'));
    const active = query('/work');
    const pinned = {
      ...query('/work'),
      options: { ...query('/work').options, view: 'organized' as const },
    };
    await store.loadOnce(active, { fresh: true });
    await store.loadOnce(pinned, { fresh: true });
    const unsubscribeActive = store.subscribe(active, vi.fn());
    const unsubscribePinned = store.subscribe(pinned, vi.fn());
    let calls = 0;
    legacy.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error('pinned blip');
      return page('fresh');
    });

    await expect(store.stageWorkspaceRefresh('/work')).rejects.toThrow(
      'pinned blip',
    );

    expect(store.getSnapshot(active).error).toBeUndefined();
    expect(store.getSnapshot(active).loading).toBe(false);
    expect(store.getSnapshot(pinned).error?.message).toBe('pinned blip');
    expect(store.getSnapshot(pinned).loading).toBe(false);
    unsubscribeActive();
    unsubscribePinned();
  });

  it('flags an interactive refresh when a live-mode subscriber maxAge expires', async () => {
    legacy.mockResolvedValue(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    vi.advanceTimersByTime(2_000);
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });

    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );
    unsubscribe();
    releaseLiveState();
  });

  it('wakes live-state listeners for interactive refreshes only', () => {
    const wake = vi.fn();
    const stopWake = store.onLiveStateWake(wake);
    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    legacy.mockResolvedValue(page('cached'));

    store.invalidateWorkspace('/work');
    expect(wake).not.toHaveBeenCalled();

    // The waiter settles via a later staged commit (not exercised here), so
    // drop the promise; the wake fires synchronously inside refresh().
    void store.refresh(query('/work')).catch(() => undefined);
    expect(wake).toHaveBeenCalledWith('/work', false);

    void store
      .refresh(query('/work'), { interactive: true })
      .catch(() => undefined);
    expect(wake).toHaveBeenLastCalledWith('/work', true);

    stopWake();
    releaseLiveState();
  });

  it('does not let a trailing non-staged job settle staged-revision waiters', async () => {
    const initial = deferred<DaemonSessionListPage>();
    const trailing = deferred<DaemonSessionListPage>();
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(trailing.promise)
      .mockReturnValueOnce(stagedResponse.promise);
    const target = query('/work');
    // A legacy background job is in flight when live-state takes over.
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    // Staging begins while the legacy job runs; the follower loadOnce arms
    // a trailing non-staged job at the staging-target revision.
    const stagedPromise = store.stageWorkspaceRefresh('/work');
    const followUp = store.loadOnce(target);
    initial.resolve(page('initial'));
    await flushMicrotasks();

    // The trailing job fails at the staged revision: it must not reject
    // the waiters the staged commit is about to resolve.
    trailing.reject(new Error('trailing blip'));
    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;
    expect(staged.complete).toBe(true);
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    await expect(followUp).resolves.toEqual(page('staged'));
    expect(store.getSnapshot(target).error).toBeUndefined();

    unsubscribe();
    releaseLiveState();
  });

  it('uses the qualified client only for qualified queries', async () => {
    qualified.mockResolvedValue({
      sessions: [{ sessionId: 'qualified' }],
    } satisfies DaemonSessionListPage);
    await store.loadOnce(query('/work', 'qualified'), { fresh: true });
    expect(qualified).toHaveBeenCalledWith(
      expect.objectContaining({ archiveState: 'active' }),
    );
    expect(legacy).not.toHaveBeenCalled();
    expect(
      store.getSnapshot(query('/work', 'qualified')).page?.sessions[0]
        ?.workspaceCwd,
    ).toBe('/work');
  });

  it('defers background loads while hidden and refreshes when visible', async () => {
    legacy.mockResolvedValue(page('visible'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    expect(legacy).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(legacy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    unsubscribe();
  });

  it('does not start queued background work after the page becomes hidden', async () => {
    const first = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(page('visible'));
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    first.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribeA();
    unsubscribeB();
  });

  it('does not invent a tail refresh for a hidden background invalidation', async () => {
    const first = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(page('new'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    first.resolve(page('old'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target)).toMatchObject({
      loading: false,
      stale: true,
    });
    expect(store.getSnapshot(target).page).toBeUndefined();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('does not carry automatic backoff across a hidden mutation invalidation', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('recovered'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('recovered'));
    unsubscribe();
  });

  it('restores an overdue hidden invalidation for a poll-only subscriber', async () => {
    legacy.mockResolvedValue(page('visible'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 10_000,
    });
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('restores a hidden tail invalidation for a snapshot-only subscriber', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn());

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  it('preserves a hidden invalidation after an older request finishes', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  it('defers a visible trailing background refresh when the page becomes hidden', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    store.invalidateWorkspace('/work', { background: true });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  it('drops a trailing background refresh after the last subscriber leaves', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('resubscribed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    store.invalidateWorkspace('/work', { background: true });
    unsubscribe();
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });

    const unsubscribeAgain = store.subscribe(target, vi.fn());
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('resubscribed'));
    unsubscribeAgain();
  });

  it('restores snapshot-only background work removed from the visible queue', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();

    const blocker = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(blocker.promise)
      .mockResolvedValueOnce(page('visible'));
    const unsubscribeBlocker = store.subscribe(query('/blocker'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeTarget = store.subscribe(target, vi.fn());
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).loading).toBe(true);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.getSnapshot(target).loading).toBe(false);
    blocker.resolve(page('blocker'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.getSnapshot(target).loading).toBe(true);
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribeTarget();
    unsubscribeBlocker();
  });

  it('refreshes an invalidated retained entry on its next subscription', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();

    store.invalidateWorkspace('/work');
    expect(store.getSnapshot(target).stale).toBe(true);
    expect(legacy).toHaveBeenCalledTimes(1);

    const unsubscribe = store.subscribe(target, vi.fn());
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('refreshed'));
    unsubscribe();
  });

  it('retains an unused snapshot for thirty seconds and then releases it', async () => {
    legacy.mockResolvedValue(page('retained'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    unsubscribe();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(store.getSnapshot(target).page).toEqual(page('retained'));
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getSnapshot(target).page).toBeUndefined();
  });

  it('releases entries created by an uncommitted snapshot read', async () => {
    const target = query('/work');
    store.getSnapshot(target);
    store.invalidateWorkspace('/work');

    await vi.advanceTimersByTimeAsync(SESSION_CATALOG_RETENTION_MS);
    const unsubscribe = store.subscribe(target, vi.fn());

    expect(legacy).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe('SessionCatalogStore live-session snapshots (#9487)', () => {
  let store: SessionCatalogStore;

  function live(sessionId: string, hasActivePrompt: boolean) {
    return {
      sessionId,
      clientCount: 1,
      hasActivePrompt,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it('publishes background execution changes while the session remains busy', () => {
    const first = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    store.applyLiveState('/work', [
      { ...live('session', true), backgroundTurn: first },
    ]);
    const observer = vi.fn();
    const unsubscribe = store.subscribeLiveSessionObservations(
      '/work',
      observer,
    );
    const second = {
      ...first,
      turnId: 'auto-2',
      taskId: 'task-2',
      startedAt: 200,
    };
    store.applyLiveState('/work', [
      { ...live('session', true), backgroundTurn: second },
    ]);
    expect(store.getLiveSession('/work', 'session')?.backgroundTurn).toEqual(
      second,
    );
    expect(observer).toHaveBeenCalled();
    store.applyLiveState('/work', [live('session', false)]);
    expect(
      store.getLiveSession('/work', 'session')?.backgroundTurn,
    ).toBeUndefined();
    unsubscribe();
  });

  it('answers per-session lookups independently of any loaded page', () => {
    expect(store.hasLiveSessions('/work')).toBe(false);
    expect(store.getLiveSession('/work', 'off-page')).toBeUndefined();

    // One live-state response is enough: no catalog page was ever loaded,
    // yet a session that no page contains resolves from the snapshot.
    store.applyLiveState('/work', [live('off-page', true)]);

    expect(store.hasLiveSessions('/work')).toBe(true);
    expect(store.getLiveSession('/work', 'off-page')?.hasActivePrompt).toBe(
      true,
    );
    expect(store.getLiveSession('/work', 'unknown')).toBeUndefined();
  });

  it('separates content changes from fresh live-state observations', () => {
    const listener = vi.fn();
    const observationListener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);
    const unsubscribeObservations = store.subscribeLiveSessionObservations(
      '/work',
      observationListener,
    );

    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observationListener).toHaveBeenCalledTimes(1);

    // Identical polls do not churn content readers, but still advance the
    // freshness signal used by session ownership handoffs.
    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observationListener).toHaveBeenCalledTimes(2);

    store.applyLiveState('/work', [live('s1', false)]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(observationListener).toHaveBeenCalledTimes(3);

    unsubscribe();
    unsubscribeObservations();
    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(observationListener).toHaveBeenCalledTimes(3);
  });

  it('publishes background activity changes while the main prompt remains idle', () => {
    store.applyLiveState('/work', [
      { ...live('s1', false), hasRunningBackgroundTasks: true },
    ]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);
    store.applyLiveState('/work', [
      { ...live('s1', false), hasRunningBackgroundTasks: false },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getLiveSession('/work', 's1')).toMatchObject({
      hasActivePrompt: false,
      hasRunningBackgroundTasks: false,
    });
    unsubscribe();
  });

  it('drops the snapshot when the last live-state retainer releases', async () => {
    const release = store.retainWorkspaceLiveState('/work');
    store.applyLiveState('/work', [live('s1', true)]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);

    release();

    expect(store.hasLiveSessions('/work')).toBe(true);
    await Promise.resolve();
    expect(store.hasLiveSessions('/work')).toBe(false);
    expect(store.getLiveSession('/work', 's1')).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('keeps the snapshot during a same-tick live-state owner handoff', async () => {
    const releaseFirst = store.retainWorkspaceLiveState('/work');
    store.applyLiveState('/work', [live('s1', true)]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);

    releaseFirst();
    const releaseSecond = store.retainWorkspaceLiveState('/work');
    await Promise.resolve();

    expect(store.getLiveSession('/work', 's1')).toEqual(live('s1', true));
    expect(listener).not.toHaveBeenCalled();

    releaseSecond();
    await Promise.resolve();
    unsubscribe();
  });

  it('tracks live-state user counts, idempotent releases, and coverage subscriptions', async () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribeWorkspaceLiveState(listener);
    const initialVersion = store.getWorkspaceLiveStateVersion();

    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(0);

    const releaseFirst = store.retainWorkspaceLiveState('/work');
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(1);
    expect(store.getWorkspaceLiveStateVersion()).toBe(initialVersion + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    const releaseSecond = store.retainWorkspaceLiveState('/work');
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);

    // Calling release twice must be a no-op and must not under-count the other owner.
    releaseFirst();
    releaseFirst();
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(1);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(3);

    releaseSecond();
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(0);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(4);

    // Same-tick handoff should not emit a bogus 0-owner transition.
    const releaseHandoff = store.retainWorkspaceLiveState('/work');
    const callsBeforeHandoff = listener.mock.calls.length;
    releaseHandoff();
    const releaseReplacement = store.retainWorkspaceLiveState('/work');
    await Promise.resolve();
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(1);
    expect(listener).toHaveBeenCalledTimes(callsBeforeHandoff + 1);

    // dispose() notifies active subscribers when clearing retained workspaces,
    // and stale pre-dispose release callbacks must not decrement later retainers.
    const callsBeforeDispose = listener.mock.calls.length;
    store.dispose();
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(0);
    expect(listener).toHaveBeenCalledTimes(callsBeforeDispose + 1);
    const releasePostDispose = store.retainWorkspaceLiveState('/work');
    releaseReplacement();
    expect(store.getWorkspaceLiveStateUserCount('/work')).toBe(1);
    releasePostDispose();
    unsubscribe();
  });

  it('clears armed catalog poll timers only for the retained workspace and avoids scheduling idle timers while retained', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockImplementation(async (cwd: string) => page(`s-${cwd}`));
    const localStore = new SessionCatalogStore({
      listWorkspaceSessionsPage,
    } as unknown as DaemonClient);
    try {
      const targetQuery: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/work',
        options: {},
      };
      const otherQuery: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/other',
        options: {},
      };
      const unsubscribe = localStore.subscribe(targetQuery, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });
      const unsubscribeOther = localStore.subscribe(otherQuery, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });
      await flushMicrotasks();
      expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);

      // Retaining /work clears only /work's timer; /other keeps polling.
      const release = localStore.retainWorkspaceLiveState('/work');
      expect(vi.getTimerCount()).toBe(1);

      // Subscribing an additional polled reader on /work while retained must not arm a timer.
      const unsubscribeSecond = localStore.subscribe(targetQuery, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });
      expect(vi.getTimerCount()).toBe(1);
      listWorkspaceSessionsPage.mockClear();
      await vi.advanceTimersByTimeAsync(9000);
      expect(
        listWorkspaceSessionsPage.mock.calls.map((call) => call[0]),
      ).toEqual(['/other', '/other', '/other']);

      // Releasing restores fallback polling for /work while /other continues.
      release();
      await flushMicrotasks();
      expect(vi.getTimerCount()).toBe(2);
      listWorkspaceSessionsPage.mockClear();
      await vi.advanceTimersByTimeAsync(3000);
      expect(
        new Set(listWorkspaceSessionsPage.mock.calls.map((call) => call[0])),
      ).toEqual(new Set(['/work', '/other']));

      unsubscribeSecond();
      unsubscribeOther();
      unsubscribe();
    } finally {
      localStore.dispose();
    }
  });

  it('drops queued background poll jobs on retain while preserving queued initial loads', async () => {
    let resolvePollA!: (value: ReturnType<typeof page>) => void;
    let pollCycle = 0;
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockImplementation(
        async (_cwd: string, options?: { pageSize?: number }) => {
          // First two calls are initial loads for queryA (100) and queryB (1000).
          if (pollCycle < 2) {
            pollCycle += 1;
            return page(`init-${options?.pageSize ?? 0}`);
          }
          // Third call is queryA's 3s background poll, held open so queryB's
          // background poll sits in this.queue.
          if (pollCycle === 2) {
            pollCycle += 1;
            return new Promise<ReturnType<typeof page>>((resolve) => {
              resolvePollA = resolve;
            });
          }
          pollCycle += 1;
          return page(`later-${options?.pageSize ?? 0}`);
        },
      );
    const localStore = new SessionCatalogStore({
      listWorkspaceSessionsPage,
    } as unknown as DaemonClient);
    try {
      const queryA: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/work',
        options: { pageSize: 100 },
      };
      const queryB: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/work',
        options: { pageSize: 1000 },
      };
      const unsubscribeA = localStore.subscribe(queryA, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });
      const unsubscribeB = localStore.subscribe(queryB, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });
      await flushMicrotasks();
      expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);

      // Fire the 3s poll tick: queryA occupies the background slot, queryB's
      // PRIORITY.poll job queues behind it.
      listWorkspaceSessionsPage.mockClear();
      await vi.advanceTimersByTimeAsync(3000);
      expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
      expect(localStore.getSnapshot(queryB).loading).toBe(true);

      // Also subscribe a brand-new queryC whose PRIORITY.initial load queues
      // behind queryA before live-state takes over: retain must drop queryB's
      // queued poll without stranding queryC's initial load.
      const queryC: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/work',
        options: { pageSize: 50 },
      };
      const unsubscribeC = localStore.subscribe(queryC, vi.fn(), {
        autoLoad: true,
        pollIntervalMs: 3000,
      });

      const release = localStore.retainWorkspaceLiveState('/work');
      expect(localStore.getSnapshot(queryB).loading).toBe(false);
      expect(localStore.getSnapshot(queryC).loading).toBe(true);

      resolvePollA(page('poll-a'));
      await flushMicrotasks();
      // Only queryA's in-flight poll + queryC's initial load ran; queryB's
      // queued background poll (pageSize 1000) was dropped and never dispatched.
      expect(
        listWorkspaceSessionsPage.mock.calls.map(
          (call) => (call[1] as { pageSize?: number } | undefined)?.pageSize,
        ),
      ).toEqual([100, 50]);
      expect(
        localStore.getSnapshot(queryC).page?.sessions.map((s) => s.sessionId),
      ).toEqual(['later-50']);

      release();
      unsubscribeC();
      unsubscribeB();
      unsubscribeA();
    } finally {
      localStore.dispose();
    }
  });
});
