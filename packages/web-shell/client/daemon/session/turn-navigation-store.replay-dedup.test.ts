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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function turnPage(
  ids: string[],
  options: Partial<DaemonSessionTurnIndexPage> = {},
): DaemonSessionTurnIndexPage {
  return {
    v: 1,
    sessionId: 'session-1',
    snapshot: `snap-${ids.length}`,
    totalTurns: ids.length,
    start: 0,
    turns: ids.map((turnId, ordinal) => ({
      ordinal,
      turnId,
      kind: 'prompt',
      label: turnId,
      promptId: `prompt-${turnId}`,
    })),
    ...options,
  };
}

function createClient(withBookmarks = false) {
  const getTurnIndexPage =
    vi.fn<DaemonTurnNavigationClient['getTurnIndexPage']>();
  const getTranscriptPage =
    vi.fn<DaemonTurnNavigationClient['getTranscriptPage']>();
  const addTurnBookmark = vi.fn<
    NonNullable<DaemonTurnNavigationClient['addTurnBookmark']>
  >(
    async (): Promise<DaemonSessionTurnBookmarksResult> => ({
      v: 1,
      sessionId: 'session-1',
      bookmarks: [
        { turnId: 'turn-0', ordinal: 0, label: 'turn-0', timestamp: 1 },
      ],
    }),
  );
  const removeTurnBookmark = vi.fn<
    NonNullable<DaemonTurnNavigationClient['removeTurnBookmark']>
  >(
    async (): Promise<DaemonSessionTurnBookmarksResult> => ({
      v: 1,
      sessionId: 'session-1',
      bookmarks: [],
    }),
  );
  const owner = {};
  const client: DaemonTurnNavigationClient = {
    owner,
    getTurnIndexPage,
    getTranscriptPage,
    materializeTranscriptEvents: () => ({
      blocks: [],
      nextBlockOrdinal: 0,
      bytes: 0,
    }),
    ...(withBookmarks ? { addTurnBookmark, removeTurnBookmark } : {}),
  };
  return { client, owner, getTurnIndexPage, addTurnBookmark };
}

describe('createDaemonTurnNavigationStore replay_complete deduplication', () => {
  it('skips duplicate GET /turn-index when replay_complete arrives while initial refreshHead is in flight', async () => {
    const first = deferred<DaemonSessionTurnIndexPage>();
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockReturnValueOnce(first.promise);

    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Passive frames + initial replay_complete arrive before initial GET resolves.
    store.handleSessionEvent('connected', owner);
    store.handleSessionEvent('session_snapshot', owner);
    store.handleSessionEvent('replay_complete', owner);

    first.resolve(turnPage(['turn-0', 'turn-1']));
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    await Promise.resolve();
    await Promise.resolve();

    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().totalTurns).toBe(2);
  });

  it('skips duplicate GET /turn-index when session.replay_complete arrives after initial refreshHead settled', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(['turn-0']));

    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));

    store.handleSessionEvent('heartbeat', owner);
    store.handleSessionEvent('ping', owner);
    store.handleSessionEvent('session.replay_complete', owner);
    await Promise.resolve();

    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
  });

  it('refreshes on a subsequent reconnect replay_complete after initial replay_complete was consumed', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']));

    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(1));

    // Initial connect sentinel is absorbed.
    store.handleSessionEvent('replay_complete', owner);
    await Promise.resolve();
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Later reconnect sentinel MUST refresh to catch turns missed while offline.
    store.handleSessionEvent('replay_complete', owner);
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(2));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(2);
  });

  it('does not swallow a reconnect replay_complete when the initial replay_complete arrived before configure()', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']));

    const store = createDaemonTurnNavigationStore();
    // Simulate fast SSE emitting replay_complete before the 2-rAF configure() runs.
    store.handleSessionEvent('replay_complete', owner);
    expect(getTurnIndexPage).not.toHaveBeenCalled();

    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(1));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // A later reconnect replay_complete on the same owner must NOT be treated
    // as the initial replay_complete and must refresh immediately.
    store.handleSessionEvent('replay_complete', owner);
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(2));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(2);
  });

  it('refreshes on replay_complete if a live turn, compaction, or bookmark mutation happened beforehand', async () => {
    // 1. Non-passive SSE event (e.g. session_update / compaction_complete)
    const c1 = createClient();
    c1.getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']));
    const store1 = createDaemonTurnNavigationStore();
    store1.configure({
      sessionId: 'session-1',
      supported: true,
      client: c1.client,
    });
    await vi.waitFor(() => expect(store1.getSnapshot().totalTurns).toBe(1));

    store1.handleSessionEvent('compaction_complete', c1.owner);
    store1.handleSessionEvent('replay_complete', c1.owner);
    await vi.waitFor(() => expect(store1.getSnapshot().totalTurns).toBe(2));
    expect(c1.getTurnIndexPage).toHaveBeenCalledTimes(2);

    // 2. Prompt admitted before replay_complete
    const c2 = createClient();
    c2.getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']));
    const store2 = createDaemonTurnNavigationStore();
    store2.configure({
      sessionId: 'session-1',
      supported: true,
      client: c2.client,
    });
    await vi.waitFor(() => expect(store2.getSnapshot().totalTurns).toBe(1));

    store2.recordPromptAdmitted({ promptId: 'p-new', label: 'new prompt' });
    store2.handleSessionEvent('replay_complete', c2.owner);
    await vi.waitFor(() => expect(store2.getSnapshot().totalTurns).toBe(2));
    expect(c2.getTurnIndexPage).toHaveBeenCalledTimes(2);

    // 3. Bookmark toggle before replay_complete
    const c3 = createClient(true);
    c3.getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0'], { bookmarks: [] }))
      .mockResolvedValueOnce(
        turnPage(['turn-0'], {
          bookmarks: [
            { turnId: 'turn-0', ordinal: 0, label: 'turn-0', timestamp: 1 },
          ],
        }),
      );
    const store3 = createDaemonTurnNavigationStore();
    store3.configure({
      sessionId: 'session-1',
      supported: true,
      client: c3.client,
    });
    await vi.waitFor(() => expect(store3.getSnapshot().mode).toBe('ready'));

    await store3.toggleBookmark('turn-0');
    store3.handleSessionEvent('replay_complete', c3.owner);
    await vi.waitFor(() =>
      expect(c3.getTurnIndexPage).toHaveBeenCalledTimes(2),
    );
  });

  it('refreshes on replay_complete when the initial refreshHead failed (retryable or non-retryable)', async () => {
    for (const error of [
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
      Object.assign(new Error('Bad Request'), { status: 400 }),
    ]) {
      const { client, owner, getTurnIndexPage } = createClient();
      getTurnIndexPage
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(turnPage(['turn-0']));

      const store = createDaemonTurnNavigationStore();
      store.configure({ sessionId: 'session-1', supported: true, client });
      await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('degraded'));

      store.handleSessionEvent('replay_complete', owner);
      await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
      expect(getTurnIndexPage).toHaveBeenCalledTimes(2);
    }
  });

  it('ignores events stamped with a foreign owner and resets coverage cleanly on session switch', async () => {
    const first = createClient();
    first.getTurnIndexPage.mockResolvedValue(turnPage(['turn-a']));
    const second = createClient();
    second.getTurnIndexPage.mockResolvedValue(
      turnPage(['turn-b'], { sessionId: 'session-2' }),
    );

    const store = createDaemonTurnNavigationStore();
    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: first.client,
    });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));

    // Event from a foreign owner must not trigger a refresh on session-1.
    store.handleSessionEvent('turn_complete', {});
    await Promise.resolve();
    expect(first.getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Switch to session-2: its initial replay_complete is also deduplicated.
    store.configure({
      sessionId: 'session-2',
      supported: true,
      client: second.client,
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().sessionId).toBe('session-2'),
    );
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));

    store.handleSessionEvent('replay_complete', second.owner);
    await Promise.resolve();
    expect(second.getTurnIndexPage).toHaveBeenCalledTimes(1);
  });

  it('keeps initial replay_complete deduplicated for passive/heartbeat frames and pre-configure replayed frames', async () => {
    const initial = deferred<DaemonSessionTurnIndexPage>();
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockReturnValueOnce(initial.promise);
    const store = createDaemonTurnNavigationStore();

    // Replayed frames arriving before configure() do not poison initial coverage.
    store.handleSessionEvent('session_update', owner, { replaying: true });
    store.handleSessionEvent('turn_complete', owner, { replaying: true });

    store.configure({ sessionId: 'session-1', supported: true, client });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Pure passive / heartbeat replay while initial refreshHead() is in flight.
    store.handleSessionEvent('connected', owner, { replaying: true });
    store.handleSessionEvent('heartbeat', owner, { replaying: true });
    store.handleSessionEvent('session_snapshot', owner, { replaying: true });
    store.handleSessionEvent('replay_complete', owner, { replaying: false });

    initial.resolve(turnPage(['turn-0', 'turn-1']));
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    await Promise.resolve();
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().totalTurns).toBe(2);
    expect(
      store
        .getSnapshot()
        .indexPages.get(0)
        ?.turns.map((item) => item.turnId),
    ).toEqual(['turn-0', 'turn-1']);
  });

  it('refreshes once on replay_complete when post-configure SSE replay delivers a newer turn_complete', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1', 'turn-2']));
    const store = createDaemonTurnNavigationStore();

    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    expect(store.getSnapshot().totalTurns).toBe(2);

    // Delayed SSE replays turn 3 after initial head read already read 2 turns.
    store.handleSessionEvent('session_update', owner, { replaying: true });
    store.handleSessionEvent('turn_complete', owner, { replaying: true });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    store.handleSessionEvent('replay_complete', owner, { replaying: false });
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(3));
    expect(
      store
        .getSnapshot()
        .indexPages.get(0)
        ?.turns.map((item) => item.turnId),
    ).toEqual(['turn-0', 'turn-1', 'turn-2']);
  });

  it('invalidates an in-flight initial head read when replay delivers session_rewound before any page is cached', async () => {
    const staleInitial = deferred<DaemonSessionTurnIndexPage>();
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockReturnValueOnce(staleInitial.promise)
      .mockResolvedValueOnce(turnPage([]));
    const store = createDaemonTurnNavigationStore();

    store.configure({ sessionId: 'session-1', supported: true, client });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().mode).toBe('loading');

    // Rewind arrives via SSE replay while initial request is still in flight.
    store.handleSessionEvent('session_rewound', owner, { replaying: true });
    store.handleSessionEvent('replay_complete', owner, { replaying: false });

    // Stale 2-turn response resolves afterward and must be discarded.
    staleInitial.resolve(turnPage(['turn-0', 'turn-1']));
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    expect(store.getSnapshot().totalTurns).toBe(0);
    expect(store.getSnapshot().indexPages.get(0)?.turns ?? []).toEqual([]);
  });

  it('coalesces reconnect replay turn events and destructive rewinds into a single refresh on replay_complete', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(['turn-0']))
      .mockResolvedValueOnce(turnPage(['turn-0', 'turn-1']));
    const store = createDaemonTurnNavigationStore();

    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    store.handleSessionEvent('replay_complete', owner, { replaying: false });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Reconnect replays multiple turns plus a rewind before replay_complete.
    store.handleSessionEvent('turn_complete', owner, { replaying: true });
    store.handleSessionEvent('turn_complete', owner, { replaying: true });
    store.handleSessionEvent('session_rewound', owner, { replaying: true });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().mode).toBe('loading');

    store.handleSessionEvent('replay_complete', owner, { replaying: false });
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    expect(store.getSnapshot().totalTurns).toBe(2);
    expect(
      store
        .getSnapshot()
        .indexPages.get(0)
        ?.turns.map((item) => item.turnId),
    ).toEqual(['turn-0', 'turn-1']);
  });

  it('treats non-turn-mutating auxiliary events as passive for initial replay_complete deduplication', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(['turn-0']));
    const store = createDaemonTurnNavigationStore();

    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    // Raw stream spellings — what DaemonSessionProvider actually forwards.
    store.handleSessionEvent('artifact_changed', owner);
    store.handleSessionEvent('source_changed', owner);
    store.handleSessionEvent('sub_session_task_changed', owner);
    store.handleSessionEvent('model_switched', owner);
    store.handleSessionEvent('model_pending_changed', owner);
    store.handleSessionEvent('replay_complete', owner);
    await Promise.resolve();
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
  });

  it('keeps auxiliary frames passive while they are replayed so replay_complete adds no request', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(['turn-0']));
    const store = createDaemonTurnNavigationStore();

    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);

    store.handleSessionEvent('artifact_changed', owner, { replaying: true });
    store.handleSessionEvent('source_changed', owner, { replaying: true });
    store.handleSessionEvent('sub_session_task_changed', owner, {
      replaying: true,
    });
    store.handleSessionEvent('model_pending_changed', owner, {
      replaying: true,
    });
    store.handleSessionEvent('replay_complete', owner, { replaying: false });
    await Promise.resolve();
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
  });

  it('resumes a skipped initial refresh once replay delivers a turn for a fresh session', async () => {
    const { client, owner, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(['turn-0']));
    const store = createDaemonTurnNavigationStore();

    store.configure({
      sessionId: 'session-1',
      supported: true,
      client,
      skipInitialRefresh: true,
    });
    expect(getTurnIndexPage).not.toHaveBeenCalled();

    store.handleSessionEvent('turn_complete', owner, { replaying: true });
    store.handleSessionEvent('replay_complete', owner, { replaying: false });

    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(1));
  });

  it('deduplicates concurrent turn-index fetches while isolating includeBookmarks options', async () => {
    const { fetchTurnIndexPageDeduped } = await import('./in-flight-dedup.js');
    const owner = {};
    const fetcher = vi.fn(async () => turnPage(['turn-0']));

    const [a, b, c] = await Promise.all([
      fetchTurnIndexPageDeduped(
        owner,
        'session-1',
        { limit: 200, includeBookmarks: true },
        fetcher,
      ),
      fetchTurnIndexPageDeduped(
        owner,
        'session-1',
        { limit: 200, includeBookmarks: true },
        fetcher,
      ),
      fetchTurnIndexPageDeduped(
        owner,
        'session-1',
        { limit: 200, includeBookmarks: false },
        fetcher,
      ),
    ]);

    expect(a).toBe(b);
    expect(c).not.toBe(a);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
