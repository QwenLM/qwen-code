/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from './session-catalog-store';

function makeSession(id: string, workspaceCwd = '/w'): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd,
    displayName: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeClient(
  qualifiedImpl: (
    cwd: string,
    options: DaemonSessionListPageOptions,
  ) => Promise<DaemonSessionListPage>,
  legacyImpl?: (
    options: DaemonSessionListPageOptions,
  ) => Promise<DaemonSessionListPage>,
): DaemonClient {
  return {
    listWorkspaceSessionsPage: vi.fn((options: DaemonSessionListPageOptions) =>
      legacyImpl ? legacyImpl(options) : Promise.resolve({ sessions: [] }),
    ),
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(
        (options: DaemonSessionListPageOptions) => qualifiedImpl(cwd, options),
      ),
    })),
  } as unknown as DaemonClient;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('subscribeQualifiedWorkspaceHead', () => {
  it('delivers earlier-enqueued snapshots that resolve after a later-enqueued sibling entry (R1-6)', async () => {
    const first = Promise.withResolvers<DaemonSessionListPage>();
    const second = Promise.withResolvers<DaemonSessionListPage>();
    const client = makeClient((_cwd, options) =>
      options.pageSize === 100 ? first.promise : second.promise,
    );
    const store = getSessionCatalogStore(client);
    const received: Array<{
      sequence: number;
      pageSize?: number;
      ids: string[];
    }> = [];
    const stop = store.subscribeQualifiedWorkspaceHead(
      '/w',
      (page, sequence, options) => {
        received.push({
          sequence,
          pageSize: options.pageSize,
          ids: page.sessions.map((s) => s.sessionId),
        });
      },
    );

    const p1 = store.loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/w',
      options: { archiveState: 'active', pageSize: 100 },
    });
    const p2 = store.loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/w',
      options: { archiveState: 'active', pageSize: 1000 },
    });

    second.resolve({ sessions: [makeSession('from-1000')] });
    await p2;
    first.resolve({ sessions: [makeSession('from-100')] });
    await p1;
    stop();

    expect(received).toEqual([
      { sequence: 2, pageSize: 1000, ids: ['from-1000'] },
      { sequence: 1, pageSize: 100, ids: ['from-100'] },
    ]);
  });

  it('ignores invalidated, stale, errored, legacy and cursor-bearing entries (R1-47)', async () => {
    let fail = false;
    const client = makeClient(
      async (_cwd, options) => {
        if (fail) throw new Error('boom');
        return {
          sessions: [
            makeSession(options.cursor ? `cursor-${options.cursor}` : 'head'),
          ],
        };
      },
      async () => ({ sessions: [makeSession('legacy')] }),
    );
    const store = getSessionCatalogStore(client);
    const listener = vi.fn();

    await store.loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/w',
      options: { archiveState: 'active', pageSize: 100 },
    });

    const stop = store.subscribeQualifiedWorkspaceHead('/w', listener);

    // Legacy route and cursor page must never notify.
    await store.loadOnce({
      routeKind: 'legacy',
      workspaceCwd: '/w',
      options: { archiveState: 'active', pageSize: 100 },
    });
    await store.loadOnce({
      routeKind: 'qualified',
      workspaceCwd: '/w',
      options: { archiveState: 'active', pageSize: 100, cursor: 'c2' },
    });
    expect(listener).not.toHaveBeenCalled();

    // Load a fresh qualified head so the entry has a newer loadedRequest, then
    // invalidate and fail a refresh so it carries stale/error flags while keeping
    // its previous page; a sibling workspace notification must not broadcast it.
    await store.loadOnce(
      {
        routeKind: 'qualified',
        workspaceCwd: '/w',
        options: { archiveState: 'active', pageSize: 100 },
      },
      { fresh: true },
    );
    expect(listener).toHaveBeenCalledTimes(1);
    listener.mockClear();

    store.invalidateWorkspace('/w');
    fail = true;
    await expect(
      store.loadOnce(
        {
          routeKind: 'qualified',
          workspaceCwd: '/w',
          options: { archiveState: 'active', pageSize: 100 },
        },
        { fresh: true },
      ),
    ).rejects.toThrow('boom');

    // Trigger workspace page notification via a cursor load on the same workspace.
    fail = false;
    await store.loadOnce(
      {
        routeKind: 'qualified',
        workspaceCwd: '/w',
        options: { archiveState: 'active', pageSize: 100, cursor: 'c3' },
      },
      { fresh: true },
    );
    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it('delivers staged workspace refreshes when committed with the staged sequence (R1-48)', async () => {
    let rev = 1;
    const client = makeClient(async () => ({
      sessions: [makeSession(`rev-${rev}`)],
    }));
    const store = getSessionCatalogStore(client);
    const query = {
      routeKind: 'qualified' as const,
      workspaceCwd: '/w',
      options: { archiveState: 'active' as const, pageSize: 100 },
    };

    await store.loadOnce(query, { fresh: true });
    const unsubEntry = store.subscribe(query, () => {});
    const releaseLive = store.retainWorkspaceLiveState('/w');
    const received: Array<{ sequence: number; ids: string[] }> = [];
    const stop = store.subscribeQualifiedWorkspaceHead(
      '/w',
      (page, sequence) => {
        received.push({
          sequence,
          ids: page.sessions.map((s) => s.sessionId),
        });
      },
    );

    rev = 2;
    const expectedSequence = store.getWorkspaceRequestSequence() + 1;
    const staged = await store.stageWorkspaceRefresh('/w');
    expect(staged.complete).toBe(true);
    expect(received).toHaveLength(0);
    const scope = new Set(['/w']);
    expect(store.getPendingHeadSequences(scope)).toEqual([expectedSequence]);
    expect(store.getPendingHeadSequences(new Set(['/other']))).toEqual([]);

    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getPendingHeadSequences(scope)).toEqual([]);
    expect(received).toEqual([{ sequence: expectedSequence, ids: ['rev-2'] }]);

    stop();
    unsubEntry();
    releaseLive();
  });
});
