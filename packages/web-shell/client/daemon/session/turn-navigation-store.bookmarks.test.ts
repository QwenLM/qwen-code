/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnBookmarksResult,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationClient,
} from './turn-navigation-store.js';

function turnPage(
  start: number,
  ids: string[],
  options: Partial<DaemonSessionTurnIndexPage> = {},
): DaemonSessionTurnIndexPage {
  return {
    v: 1,
    sessionId: 'session-1',
    snapshot: 'snapshot-1',
    totalTurns: start + ids.length,
    start,
    turns: ids.map((turnId, index) => ({
      ordinal: start + index,
      turnId,
      kind: 'prompt',
      label: turnId,
      promptId: `prompt-${turnId}`,
    })),
    ...options,
  };
}

function createClient() {
  const getTurnIndexPage =
    vi.fn<DaemonTurnNavigationClient['getTurnIndexPage']>();
  const getTranscriptPage =
    vi.fn<DaemonTurnNavigationClient['getTranscriptPage']>();
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage,
    getTranscriptPage,
    materializeTranscriptEvents: () => {
      throw new Error('unexpected transcript materialization');
    },
  };
  return { client, getTurnIndexPage, getTranscriptPage };
}

async function flushInitialHead(
  store: ReturnType<typeof createDaemonTurnNavigationStore>,
) {
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
}

describe('turn navigation store bookmarks', () => {
  it('hydrates bookmarks on head refresh, coalesces optimistic toggles, rolls back on error, and syncs deletions', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveAdd!: (value: DaemonSessionTurnBookmarksResult) => void;
    const addTurnBookmark = vi.fn(
      () =>
        new Promise<DaemonSessionTurnBookmarksResult>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    const removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    client.addTurnBookmark = addTurnBookmark;
    client.removeTurnBookmark = removeTurnBookmark;

    getTurnIndexPage.mockResolvedValueOnce({
      ...turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2 }),
      bookmarks: [
        {
          turnId: 'turn-0',
          ordinal: 0,
          label: 'Turn 1',
          createdAt: '2026-12-10T10:00:00.000Z',
        },
      ],
    });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    expect(getTurnIndexPage).toHaveBeenCalledWith(
      expect.objectContaining({ includeBookmarks: true }),
    );
    expect(store.getSnapshot().bookmarksSupported).toBe(true);
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
    ]);

    // Rapid double-toggle on turn-1: first adds optimistically, second toggles back before first finishes.
    const firstToggle = store.toggleBookmark('turn-1', {
      ordinal: 1,
      label: 'Turn 2',
    });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
      'turn-1',
    ]);
    const secondToggle = store.toggleBookmark('turn-1');
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
    ]);

    // Resolving the first PUT triggers the coalesced follow-up DELETE.
    removeTurnBookmark.mockResolvedValueOnce({
      bookmarks: [
        {
          turnId: 'turn-0',
          ordinal: 0,
          label: 'Turn 1',
          createdAt: '2026-12-10T10:00:00.000Z',
        },
      ],
    });
    resolveAdd({
      bookmarks: [
        {
          turnId: 'turn-0',
          ordinal: 0,
          label: 'Turn 1',
          createdAt: '2026-12-10T10:00:00.000Z',
        },
        {
          turnId: 'turn-1',
          ordinal: 1,
          label: 'Turn 2',
          createdAt: '2026-12-10T11:00:00.000Z',
        },
      ],
    });
    await Promise.all([firstToggle, secondToggle]);
    expect(addTurnBookmark).toHaveBeenCalledExactlyOnceWith('turn-1');
    expect(removeTurnBookmark).toHaveBeenCalledExactlyOnceWith('turn-1');
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
    ]);

    // Failure rolls back local optimistic state.
    addTurnBookmark.mockRejectedValueOnce(new Error('network error'));
    const failed = store.toggleBookmark('turn-1', {
      ordinal: 1,
      label: 'Turn 2',
    });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
      'turn-1',
    ]);
    await expect(failed).rejects.toThrow('network error');
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-0',
    ]);

    // Message deletion triggers head refresh and drops pruned bookmarks.
    getTurnIndexPage.mockResolvedValueOnce({
      ...turnPage(0, ['turn-1'], { totalTurns: 1, snapshot: 'snapshot-2' }),
      bookmarks: [],
    });
    store.handleSessionEvent('session_messages_deleted');
    await vi.waitFor(() => expect(store.getSnapshot().bookmarks).toEqual([]));
  });

  it('keeps bookmarksSupported false when an older daemon omits bookmarks from head responses', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    client.addTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    expect(store.getSnapshot().bookmarksSupported).toBe(false);
    expect(store.getSnapshot().bookmarks).toEqual([]);
  });

  it('ignores a stale head refresh that lands after a bookmark mutation commits', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    client.addTurnBookmark = vi.fn(async () => ({
      bookmarks: [
        {
          turnId: 'turn-1',
          ordinal: 1,
          label: 'Turn 2',
          createdAt: '2026-12-10T11:00:00.000Z',
        },
      ],
    }));
    client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2, bookmarks: [] }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    expect(store.getSnapshot().bookmarksSupported).toBe(true);

    let resolveStaleHead!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionTurnIndexPage>((resolve) => {
          resolveStaleHead = resolve;
        }),
    );
    const refresh = store.refreshHead();
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));

    await store.toggleBookmark('turn-1', { ordinal: 1, label: 'Turn 2' });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);

    resolveStaleHead(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2, bookmarks: [] }),
    );
    await refresh;
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);
  });

  it('ignores a stale fresh head read that lands after a bookmark mutation commits', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    client.addTurnBookmark = vi.fn(async () => ({
      bookmarks: [
        {
          turnId: 'turn-1',
          ordinal: 1,
          label: 'Turn 2',
          createdAt: '2026-12-10T11:00:00.000Z',
        },
      ],
    }));
    client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    getTranscriptPage.mockRejectedValue(new Error('transcript unavailable'));
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2, bookmarks: [] }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    let resolveStaleHead!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionTurnIndexPage>((resolve) => {
          resolveStaleHead = resolve;
        }),
    );
    const opened = store.openBeforeLive('record-1', {
      isCurrent: () => true,
    });
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));

    await store.toggleBookmark('turn-1', { ordinal: 1, label: 'Turn 2' });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);

    resolveStaleHead(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2, bookmarks: [] }),
    );
    await expect(opened).rejects.toThrow('transcript unavailable');
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);
  });

  it('drops an abandoned optimistic bookmark when the client disconnects and reconnects', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let rejectAdd!: (error: Error) => void;
    const addTurnBookmark = vi.fn(
      () =>
        new Promise<DaemonSessionTurnBookmarksResult>((_, reject) => {
          rejectAdd = reject;
        }),
    );
    client.addTurnBookmark = addTurnBookmark;
    client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-1'], { totalTurns: 1, bookmarks: [] }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    const toggle = store.toggleBookmark('turn-1', {
      ordinal: 0,
      label: 'Turn 1',
    });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);

    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: undefined,
    });
    expect(store.getSnapshot().bookmarks).toEqual([]);
    rejectAdd(new Error('network down'));
    await expect(toggle).resolves.toBe(false);

    const next = createClient();
    next.client.addTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    next.client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    next.getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-1'], { totalTurns: 1, bookmarks: [] }),
    );
    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: next.client,
    });
    await store.refreshHead();
    expect(store.getSnapshot().bookmarksSupported).toBe(true);
    expect(store.getSnapshot().bookmarks).toEqual([]);
  });

  it('drops an abandoned optimistic bookmark when the client owner changes', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveAdd!: (value: DaemonSessionTurnBookmarksResult) => void;
    const addTurnBookmark = vi.fn(
      () =>
        new Promise<DaemonSessionTurnBookmarksResult>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    client.addTurnBookmark = addTurnBookmark;
    client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-1'], { totalTurns: 1, bookmarks: [] }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    const toggle = store.toggleBookmark('turn-1', {
      ordinal: 0,
      label: 'Turn 1',
    });
    expect(store.getSnapshot().bookmarks.map((b) => b.turnId)).toEqual([
      'turn-1',
    ]);

    const next = createClient();
    next.client.addTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    next.client.removeTurnBookmark = vi.fn(async () => ({ bookmarks: [] }));
    next.getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-1'], { totalTurns: 1, bookmarks: [] }),
    );
    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: next.client,
    });
    expect(store.getSnapshot().bookmarks).toEqual([]);

    resolveAdd({
      bookmarks: [
        {
          turnId: 'turn-1',
          ordinal: 0,
          label: 'Turn 1',
          createdAt: '2026-12-10T11:00:00.000Z',
        },
      ],
    });
    await expect(toggle).resolves.toBe(false);
    await store.refreshHead();
    expect(store.getSnapshot().bookmarksSupported).toBe(true);
    expect(store.getSnapshot().bookmarks).toEqual([]);
  });
});
