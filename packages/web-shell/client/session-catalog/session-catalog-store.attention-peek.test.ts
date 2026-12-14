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
});
