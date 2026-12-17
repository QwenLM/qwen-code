/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
  SESSION_CATALOG_TRAILING_REFRESH_MS,
  type SessionCatalogQuery,
} from './session-catalog-store.js';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from './session-catalog-hooks.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeSummary(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/work',
    clientCount: 0,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

function createMockClient(initialPage: DaemonSessionListPage): {
  client: DaemonClient;
  listSessions: ReturnType<typeof vi.fn>;
} {
  const listSessions = vi.fn().mockResolvedValue(initialPage);
  const client = {
    listWorkspaceSessionsPage: listSessions,
    listWorkspaceSessions: listSessions,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessionsPage: listSessions,
      listSessions,
    })),
  } as unknown as DaemonClient;
  return { client, listSessions };
}

describe('sessionCatalogController.sessionCreated optimistic insertion and coalescing', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('optimistically inserts the new session after pinned rows and coalesces bursty post-create events into a single refresh', async () => {
    const initialPage: DaemonSessionListPage = {
      sessions: [
        makeSummary('s-pinned', {
          displayName: 'Pinned',
          pinnedAt: '2026-12-17T01:00:00.000Z',
        }),
        makeSummary('s-old', { displayName: 'Older' }),
      ],
    };
    const { client, listSessions } = createMockClient(initialPage);
    const query: SessionCatalogQuery = {
      routeKind: 'workspace',
      workspaceCwd: '/work',
      options: { pageSize: 20 },
    };

    let controller: ReturnType<typeof useSessionCatalogController> | undefined;
    let latestSessions: DaemonSessionSummary[] = [];

    function Harness() {
      controller = useSessionCatalogController(client);
      const snap = useSessionCatalogQuery(client, query, { autoLoad: true });
      latestSessions = snap.page?.sessions ?? [];
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(latestSessions.map((s) => s.sessionId)).toEqual([
      's-pinned',
      's-old',
    ]);
    listSessions.mockClear();

    // Update mock server response for the eventual coalesced background sync.
    listSessions.mockResolvedValue({
      sessions: [
        makeSummary('s-pinned', {
          displayName: 'Pinned',
          pinnedAt: '2026-12-17T01:00:00.000Z',
        }),
        makeSummary('s-new', {
          displayName: 'Fresh task',
          hasActivePrompt: true,
        }),
        makeSummary('s-old', { displayName: 'Older' }),
      ],
    });

    // 1. Optimistic insert appears synchronously with 0 immediate full rescans.
    act(() => {
      controller!.sessionCreated('/work', 's-new', {
        displayName: 'Initial title',
        worktree: {
          slug: 'wt-1',
          path: '/work/.wt/wt-1',
          branch: 'feat/wt-1',
        },
        createdAt: '2026-12-17T02:00:00.000Z',
      });
    });

    expect(latestSessions.map((s) => s.sessionId)).toEqual([
      's-pinned',
      's-new',
      's-old',
    ]);
    expect(latestSessions[1]).toMatchObject({
      sessionId: 's-new',
      displayName: 'Initial title',
      worktree: {
        slug: 'wt-1',
        path: '/work/.wt/wt-1',
        branch: 'feat/wt-1',
      },
    });
    expect(
      getSessionCatalogStore(client).peekSessionDisplayName('s-new', '/work'),
    ).toBe('Initial title');
    expect(listSessions).toHaveBeenCalledTimes(0);

    // 2. Subsequent promptAdmitted + renamed inside the debounce window patch
    // optimistically and coalesce into one single background refresh.
    act(() => {
      vi.advanceTimersByTime(100);
      controller!.promptAdmitted('/work', 's-new');
      controller!.renamed('/work', 's-new', 'Fresh task');
    });

    expect(latestSessions[1]).toMatchObject({
      sessionId: 's-new',
      displayName: 'Fresh task',
      hasActivePrompt: true,
    });
    expect(listSessions).toHaveBeenCalledTimes(0);

    // 3. After the short coalesce window elapses, exactly ONE refresh runs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS + 20,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(1);

    // 4. Waiting past the old 2s trailing refresh window triggers NO second scan.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_TRAILING_REFRESH_MS + 500,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(1);

    getSessionCatalogStore(client).dispose();
  });

  it('drops the stale nextCursor when optimistic insertion truncates a full first page', async () => {
    const { client } = createMockClient({
      sessions: [makeSummary('s-1'), makeSummary('s-2')],
      nextCursor: 'cursor-2',
    });
    const store = getSessionCatalogStore(client);
    const query: SessionCatalogQuery = {
      routeKind: 'workspace',
      workspaceCwd: '/work',
      options: { pageSize: 2 },
    };
    await store.loadOnce(query);
    store.insertCreatedSession('/work', 's-3', { displayName: 'Third' });
    const page = store.getSnapshot(query).page;
    expect(page?.sessions.map((session) => session.sessionId)).toEqual([
      's-3',
      's-1',
    ]);
    expect(page?.nextCursor).toBeUndefined();
    store.dispose();
  });

  it('respects archived/cursor/parent filters and merges in place when sessionId already exists', async () => {
    const { client } = createMockClient({
      sessions: [makeSummary('s-1', { displayName: 'One' })],
    });
    const store = getSessionCatalogStore(client);

    const activeQuery: SessionCatalogQuery = {
      routeKind: 'workspace',
      workspaceCwd: '/work',
      options: { pageSize: 2 },
    };
    const archivedQuery: SessionCatalogQuery = {
      routeKind: 'workspace',
      workspaceCwd: '/work',
      options: { archiveState: 'archived', pageSize: 20 },
    };
    const pagedQuery: SessionCatalogQuery = {
      routeKind: 'workspace',
      workspaceCwd: '/work',
      options: { cursor: 'cursor-2', pageSize: 20 },
    };

    await store.loadOnce(activeQuery);
    await store.loadOnce(archivedQuery);
    await store.loadOnce(pagedQuery);

    // Insert new session: should appear in active first page only.
    store.insertCreatedSession('/work', 's-2', { displayName: 'Second' });
    expect(
      store.getSnapshot(activeQuery).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['s-2', 's-1']);
    expect(
      store.getSnapshot(archivedQuery).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['s-1']);
    expect(
      store.getSnapshot(pagedQuery).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['s-1']);

    // Re-inserting same sessionId merges metadata in place without duplicating.
    store.insertCreatedSession('/work', 's-2', {
      displayName: 'Second updated',
    });
    expect(
      store.getSnapshot(activeQuery).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['s-2', 's-1']);
    expect(store.getSnapshot(activeQuery).page?.sessions[0]?.displayName).toBe(
      'Second updated',
    );

    store.dispose();
  });
});
