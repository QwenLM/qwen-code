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
  type SessionCatalogQuery,
} from './session-catalog-store';

function makeQuery(workspaceCwd: string): SessionCatalogQuery {
  return {
    routeKind: 'legacy',
    workspaceCwd,
    options: { pageSize: 100, archiveState: 'active' },
  };
}

function makePage(id: string): DaemonSessionListPage {
  return {
    sessions: [
      {
        sessionId: id,
        workspaceCwd: '/work',
        displayName: id,
        clientCount: 0,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
}

describe('SessionCatalogStore non-live-state refresh backoff', () => {
  let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  beforeEach(() => {
    vi.useFakeTimers();
    listWorkspaceSessionsPage = vi.fn();
    const client = {
      listWorkspaceSessionsPage,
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

  it('defers interactive: false refresh until error backoff elapses', async () => {
    const target = makeQuery('/work');
    listWorkspaceSessionsPage.mockResolvedValueOnce(makePage('cached'));
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    listWorkspaceSessionsPage.mockRejectedValueOnce(new Error('offline'));
    await expect(store.refresh(target)).rejects.toThrow('offline');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);

    listWorkspaceSessionsPage.mockResolvedValueOnce(makePage('after-backoff'));
    let settled: DaemonSessionListPage | undefined;
    const deferred = store
      .refresh(target, { interactive: false })
      .then((page) => {
        settled = page;
        return page;
      });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await expect(deferred).resolves.toEqual(makePage('after-backoff'));
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('lets interactive: true bypass backoff and settle deferred non-interactive waiters', async () => {
    const target = makeQuery('/work');
    listWorkspaceSessionsPage.mockResolvedValueOnce(makePage('cached'));
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    listWorkspaceSessionsPage.mockRejectedValueOnce(new Error('offline'));
    await expect(store.refresh(target)).rejects.toThrow('offline');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);

    const deferred = store.refresh(target, { interactive: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);

    listWorkspaceSessionsPage.mockResolvedValueOnce(makePage('manual'));
    await expect(store.refresh(target, { interactive: true })).resolves.toEqual(
      makePage('manual'),
    );
    await expect(deferred).resolves.toEqual(makePage('manual'));
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(3);
    unsubscribe();
  });
});
