/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  SESSION_CATALOG_RETENTION_MS,
  SessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';

function query(
  workspaceCwd: string,
  options: DaemonSessionListPageOptions = {},
): SessionCatalogQuery {
  return {
    routeKind: 'legacy',
    workspaceCwd,
    options: { pageSize: 200, archiveState: 'active', ...options },
  };
}

function session(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/ws-a',
    displayName: sessionId,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * The Attention Queue reads this passive aggregation, so a stale continuation
 * slice must never resurrect a blocker the listing head already cleared.
 */
describe('SessionCatalogStore.peekAllLoadedActiveSessions', () => {
  it('lets the cursor-less listing head outrank a later-fetched cursored slice for the same session', async () => {
    const resolved = session('s-shared', {
      isWaitingForPermission: false,
      hasTurnError: false,
    });
    const staleBlocker = session('s-shared', {
      isWaitingForPermission: true,
      hasTurnError: true,
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (_cwd: string, options: DaemonSessionListPageOptions) => ({
          sessions: [options.cursor ? staleBlocker : resolved],
          hasMore: false,
          total: 1,
        }),
      ),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    // Head lands first; the continuation slice is fetched afterwards, so it
    // carries the higher commit sequence.
    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-a', { cursor: 'page-2' }), {
      fresh: true,
    });

    const aggregated = store.peekAllLoadedActiveSessions();
    const shared = aggregated.find((item) => item.sessionId === 's-shared');
    expect(shared?.isWaitingForPermission).toBe(false);
    expect(shared?.hasTurnError).toBe(false);
  });

  it('still surfaces sessions that only a cursored slice holds', async () => {
    const headOnly = session('s-head');
    const tailOnly = session('s-tail', { isWaitingForUserQuestion: true });
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (_cwd: string, options: DaemonSessionListPageOptions) => ({
          sessions: [options.cursor ? tailOnly : headOnly],
          hasMore: false,
          total: 1,
        }),
      ),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-a', { cursor: 'page-2' }), {
      fresh: true,
    });

    expect(
      store
        .peekAllLoadedActiveSessions()
        .map((item) => item.sessionId)
        .sort(),
    ).toEqual(['s-head', 's-tail']);
  });

  it('skips archived queries and archived rows, and attributes foreign rows to their own workspace', async () => {
    const active = session('s-active');
    const archivedRow = session('s-archived', { isArchived: true });
    const foreign = session('s-foreign', { workspaceCwd: '/ws-b' });
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (cwd: string, options: DaemonSessionListPageOptions) => ({
          sessions:
            options.archiveState === 'archived'
              ? [session('s-only-archived', { isArchived: true })]
              : cwd === '/ws-a'
                ? [active, archivedRow, foreign]
                : [],
          hasMore: false,
          total: 1,
        }),
      ),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-a', { archiveState: 'archived' }), {
      fresh: true,
    });

    const aggregated = store.peekAllLoadedActiveSessions();
    expect(aggregated.map((item) => item.sessionId).sort()).toEqual([
      's-active',
      's-foreign',
    ]);
    expect(
      aggregated.find((item) => item.sessionId === 's-foreign')?.workspaceCwd,
    ).toBe('/ws-b');
  });

  it('notifies any-page subscribers on a live-state patch and returns a stable snapshot between changes', async () => {
    const target = session('s-live');
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [target],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    await store.loadOnce(query('/ws-a'), { fresh: true });

    const listener = vi.fn();
    const unsubscribe = store.subscribeAnyWorkspacePages(listener);
    const first = store.peekAllLoadedActiveSessions();
    expect(store.peekAllLoadedActiveSessions()).toBe(first);

    store.applyLiveState('/ws-a', [
      {
        sessionId: 's-live',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);
    expect(listener).toHaveBeenCalled();
    const second = store.peekAllLoadedActiveSessions();
    expect(second).not.toBe(first);
    expect(
      second.find((item) => item.sessionId === 's-live')
        ?.isWaitingForPermission,
    ).toBe(true);

    unsubscribe();
    listener.mockClear();
    store.applyLiveState('/ws-a', [
      {
        sessionId: 's-live',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('wakes any-page subscribers when a staged reconcile commit brings a newly listed blocker', async () => {
    const idle = session('s-idle', {
      clientCount: 1,
      hasActivePrompt: false,
      hasTurnError: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    });
    // Fresh listing already agrees with live state: the live patch after the
    // commit flips nothing, so only the commit itself can wake the queue.
    const newlyBlocked = session('s-new', {
      clientCount: 1,
      hasActivePrompt: false,
      hasTurnError: false,
      isWaitingForPermission: true,
      isWaitingForUserQuestion: false,
    });
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [idle], hasMore: false, total: 1 })
      .mockResolvedValueOnce({
        sessions: [idle, newlyBlocked],
        hasMore: false,
        total: 2,
      });
    const client = {
      listWorkspaceSessionsPage,
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    const activeQuery = query('/ws-a');
    await store.loadOnce(activeQuery, { fresh: true });
    // Staging only refetches entries that hold a subscriber or a waiter.
    const unsubscribeList = store.subscribe(activeQuery, vi.fn());

    const listener = vi.fn();
    const unsubscribe = store.subscribeAnyWorkspacePages(listener);
    const before = store.peekAllLoadedActiveSessions();
    expect(before.map((item) => item.sessionId)).toEqual(['s-idle']);

    const staged = await store.stageWorkspaceRefresh('/ws-a');
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);

    expect(listener).toHaveBeenCalled();
    const after = store.peekAllLoadedActiveSessions();
    expect(after).not.toBe(before);
    expect(
      after.find((item) => item.sessionId === 's-new')?.isWaitingForPermission,
    ).toBe(true);

    // The post-commit live patch carries the same flags, so it must not be
    // what delivered the wake.
    listener.mockClear();
    store.applyLiveState('/ws-a', [
      {
        sessionId: 's-idle',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
      {
        sessionId: 's-new',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);
    expect(listener).not.toHaveBeenCalled();
    expect(
      store
        .peekAllLoadedActiveSessions()
        .find((item) => item.sessionId === 's-new')?.isWaitingForPermission,
    ).toBe(true);
    unsubscribeList();
    unsubscribe();
  });

  it('wakes any-page subscribers when a summary metadata patch lands', async () => {
    const target = session('s-patch');
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [target],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    await store.loadOnce(query('/ws-a'), { fresh: true });

    const listener = vi.fn();
    const unsubscribe = store.subscribeAnyWorkspacePages(listener);
    const before = store.peekAllLoadedActiveSessions();
    expect(before[0]?.prs).toBeUndefined();

    store.patchSession('/ws-a', 's-patch', {
      displayName: 'Renamed session',
      prs: [
        {
          number: 801,
          url: 'https://github.com/QwenLM/qwen-code/pull/801',
          state: 'open',
          activity: {
            observedAt: '2026-12-14T12:00:00.000Z',
            reviewDecision: 'changes_requested',
          },
        },
      ],
    });

    expect(listener).toHaveBeenCalled();
    const after = store.peekAllLoadedActiveSessions();
    expect(after).not.toBe(before);
    expect(after[0]?.displayName).toBe('Renamed session');
    expect(after[0]?.prs?.[0]?.number).toBe(801);
    unsubscribe();
  });

  it('lets a listing head merged row outrank the owner workspace continuation slice', async () => {
    const headCleared = session('s-shared', {
      workspaceCwd: '/ws-b',
      isWaitingForPermission: false,
    });
    const sliceStale = session('s-shared', {
      workspaceCwd: '/ws-b',
      isWaitingForPermission: true,
    });
    const client = {
      listWorkspaceSessionsPage: vi.fn(
        async (cwd: string, options: DaemonSessionListPageOptions) =>
          cwd === '/ws-a'
            ? { sessions: [headCleared], hasMore: false, total: 1 }
            : {
                sessions: [options.cursor ? sliceStale : headCleared],
                hasMore: false,
                total: 1,
              },
      ),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);

    // The head page of workspace A carries B's merged row with the blocker
    // already cleared; B's own continuation slice is fetched later.
    await store.loadOnce(query('/ws-a'), { fresh: true });
    await store.loadOnce(query('/ws-b', { cursor: 'page-2' }), {
      fresh: true,
    });

    const shared = store
      .peekAllLoadedActiveSessions()
      .filter((item) => item.sessionId === 's-shared');
    expect(shared).toHaveLength(1);
    expect(shared[0]?.isWaitingForPermission).toBe(false);
  });

  it('wakes any-page subscribers when an unused cached page is released after retention', async () => {
    vi.useFakeTimers();
    try {
      const client = {
        listWorkspaceSessionsPage: vi.fn(async () => ({
          sessions: [session('s-evict')],
          hasMore: false,
          total: 1,
        })),
      } as unknown as DaemonClient;
      const store = new SessionCatalogStore(client);
      const unsubscribePage = store.subscribe(query('/ws-a'), vi.fn(), {
        autoLoad: true,
      });
      for (let index = 0; index < 8; index += 1) {
        await Promise.resolve();
      }
      expect(
        store.peekAllLoadedActiveSessions().map((item) => item.sessionId),
      ).toEqual(['s-evict']);

      const listener = vi.fn();
      const unsubscribeAny = store.subscribeAnyWorkspacePages(listener);
      unsubscribePage();
      await vi.advanceTimersByTimeAsync(SESSION_CATALOG_RETENTION_MS);
      expect(listener).toHaveBeenCalled();
      expect(store.peekAllLoadedActiveSessions()).toEqual([]);
      unsubscribeAny();
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes any-page subscribers and drops cached sessions on dispose', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: [session('s-live')],
        hasMore: false,
        total: 1,
      })),
    } as unknown as DaemonClient;
    const store = new SessionCatalogStore(client);
    await store.loadOnce(query('/ws-a'), { fresh: true });
    expect(
      store.peekAllLoadedActiveSessions().map((item) => item.sessionId),
    ).toEqual(['s-live']);

    const listener = vi.fn();
    store.subscribeAnyWorkspacePages(listener);
    store.dispose();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.peekAllLoadedActiveSessions()).toEqual([]);
  });
});
