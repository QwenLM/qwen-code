// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import {
  SessionCatalogStore,
  loadSessionCatalogOnce,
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

describe('SessionCatalogStore PR summary ranking', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let qualified: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    // A real default page: without it the background refresh hits an
    // un-stubbed mock, throws inside fetchPage and takes the error path, so
    // listener counts would pin the failed request instead of the publication.
    legacy.mockImplementation(() => Promise.resolve(page('s1')));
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
    // either (otherwise unrelated active sessions would re-render App on every
    // live-state poll tick).
    store.applyLiveState('/work', [
      {
        sessionId: 's1',
        clientCount: 2,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-12-10T06:05:00.000Z',
      },
    ]);
    expect(pageListener).toHaveBeenCalledTimes(1);

    // Commit-sequence ranking: this later-committed pageSize-20 page carries a
    // higher commit sequence than the earlier pageSize-1000 page, so it wins
    // regardless of the older page's stale state.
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
    // Three publications: the first page (PR 42), the background refresh the
    // invalidate above scheduled (default page), and this fresh pageSize-20
    // page (PR 99). Stale marks and live-state ticks publish nothing.
    expect(pageListener).toHaveBeenCalledTimes(3);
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
    // Fourth publication: this newer pageSize-50 page (PR 88).
    expect(pageListener).toHaveBeenCalledTimes(4);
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

  it('keeps the fresher retained-error page ahead of an older healthy one when one patch touches both', async () => {
    const pr = (number: number) => ({
      number,
      url: `https://github.com/example/repo/pull/${number}`,
      state: 'open' as const,
    });
    const withPr = (number: number) => ({
      ...page('s1'),
      sessions: [{ sessionId: 's1', workspaceCwd: '/work', prs: [pr(number)] }],
    });
    const older = query('/work');
    legacy.mockResolvedValueOnce(withPr(42));
    const unsubOlder = store.subscribe(older, vi.fn(), { autoLoad: true });
    await flushMicrotasks();

    const newer: SessionCatalogQuery = {
      ...query('/work'),
      options: { ...query('/work').options, pageSize: 20 },
    };
    legacy.mockResolvedValueOnce(withPr(99));
    const unsubNewer = store.subscribe(newer, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(99);

    // The fresher page's refresh fails and is retained as last-known-good.
    legacy.mockRejectedValueOnce(new Error('HTTP 503'));
    await expect(store.refresh(newer)).rejects.toThrow('HTTP 503');
    expect(store.getSnapshot(newer).error).toBeDefined();
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(99);

    // A rename touches both pages. One shared stamp would tie them and let the
    // health tiebreak demote the fresher errored page to the older healthy one.
    store.patchSession('/work', 's1', { displayName: 'Renamed' });
    expect(store.peekSessionSummary('s1', '/work')?.prs?.[0]?.number).toBe(99);
    expect(store.peekSessionSummary('s1', '/work')?.displayName).toBe(
      'Renamed',
    );

    unsubNewer();
    unsubOlder();
  });
});
