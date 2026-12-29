// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  renderHook,
  render,
  fireEvent,
} from '@testing-library/react';
import { I18nProvider } from '../../i18n';
import { afterEach, expect, it } from 'vitest';
import {
  deriveSessionPrSummary,
  type SessionCard,
} from '../overview/overview-model';
import {
  ACK_STORAGE_KEY,
  createInitialEventInboxEngineState,
  readInboxAckMap,
  reconcileEventInbox,
  writeInboxAckMap,
  type EventInboxAckMap,
} from './event-inbox-model';
import { matchesInboxBinding } from './InboxBindingFilter';
import { restorableIds, useInboxLocalActions } from './InboxLocalActions';

function card(sessionId: string, prs?: SessionCard['prs']): SessionCard {
  return {
    sessionId,
    label: sessionId,
    workspaceCwd: '/tmp/inbox',
    isCurrent: false,
    status: 'error',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    prs,
    ...deriveSessionPrSummary(sessionId, prs),
  };
}

function events(prs: SessionCard['prs']) {
  return reconcileEventInbox(createInitialEventInboxEngineState(), {
    cards: [card('multi', prs)],
    ackMap: {},
    now: 10,
  }).activeItems;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('restores a shared acknowledgement from the remaining session after the original binding disappears', () => {
  const session = {
    ...card('remaining'),
    hasPrNeedsAction: true,
    prSummary: {
      prNumber: 1,
      prUrl: 'https://github.com/test/a/pull/1',
      kind: 'failingCi' as const,
      needsAction: true,
      mergedPendingCleanup: false,
      attentionComplete: true,
      attentionKeys: ['ci:1'],
    },
  };
  const other = { fingerprint: 'untouched', ackedAt: 1 };
  const ackMap = {
    other,
    removed: {
      fingerprint: 'old',
      correlationKey: '["/tmp/inbox","pr","github.com/test/a#1"]',
      handledKeys: ['ci:1', 'review:prior'],
      ackedAt: 2,
    },
  };
  writeInboxAckMap(ackMap);
  const { result } = renderHook(() => useInboxLocalActions());
  const state = reconcileEventInbox(createInitialEventInboxEngineState(), {
    cards: [session],
    ackMap,
    now: 3,
  });
  act(() => result.current.setEngineState(state));
  const item = state.resolvedItems[0].item;
  expect(item.card?.sessionId).toBe('remaining');
  const view = render(
    <I18nProvider language="en">
      {result.current.restoreButton(item)}
    </I18nProvider>,
  );
  fireEvent.click(view.getByTestId('event-inbox-restore'));
  expect(readInboxAckMap()).toEqual({
    other,
    removed: {
      ...ackMap.removed,
      handledKeys: ['review:prior'],
      fingerprint: '',
    },
  });
});

it('filters the winning open PR rather than another binding with the same number, leaving errors alone', () => {
  const [error, pr] = events([
    {
      number: 1,
      url: 'https://github.com/test/a/pull/1',
      state: 'merged',
      source: 'create',
      role: 'fix',
    },
    {
      number: 1,
      url: 'https://github.com/test/b/pull/1',
      state: 'open',
      source: 'worktree',
      role: 'verify',
      activity: {
        observedAt: '2026-12-14T10:00:00Z',
        checks: 'failing',
        failingChecksTotal: 2,
      },
    },
    {
      number: 2,
      url: 'https://github.com/test/b/pull/2',
      state: 'open',
      source: 'review',
    },
  ]);
  expect(pr.kind).toBe('pr_attention');
  for (const filter of [
    'only',
    'only:role:verify',
    'only:source:worktree',
    'exclude:role:fix',
  ])
    expect(matchesInboxBinding(pr, filter)).toBe(true);
  for (const filter of [
    'exclude',
    'merged',
    'exclude:role:verify',
    'exclude:source:worktree',
    'only:source:review',
  ]) {
    expect(matchesInboxBinding(pr, filter)).toBe(false);
    expect(matchesInboxBinding(error, filter)).toBe(true);
  }
});

it('uses the last merged binding, with review provenance as a fallback only', () => {
  const first = {
    number: 1,
    url: 'https://github.com/test/a/pull/1',
    state: 'merged' as const,
    source: 'create' as const,
  };
  const last = {
    ...first,
    url: 'https://github.com/test/b/pull/1',
    source: 'review' as const,
  };
  expect(matchesInboxBinding(events([first, last])[1], 'merged')).toBe(true);
  expect(matchesInboxBinding(events([last, first])[1], 'merged')).toBe(false);
  expect(
    matchesInboxBinding(events([{ ...last, role: 'fix' }])[1], 'only'),
  ).toBe(false);
  expect(
    matchesInboxBinding(
      events([{ ...first, source: undefined }])[1],
      'exclude',
    ),
  ).toBe(true);
  expect(
    matchesInboxBinding(events([{ ...first, role: 'review' }])[1], 'only'),
  ).toBe(true);
  expect(matchesInboxBinding(events([last])[1], 'only')).toBe(true);
  expect(matchesInboxBinding(events([last])[1], 'only:role:review')).toBe(true);
  expect(matchesInboxBinding(events([last])[1], 'exclude:role:review')).toBe(
    false,
  );
  expect(matchesInboxBinding(events([last])[1], 'only:source:review')).toBe(
    true,
  );
});

it('rollbackAck only removes still-live members of the original patch, never a later ack or a disappeared event', () => {
  const { result } = renderHook(useInboxLocalActions);
  const update = (cards: SessionCard[]) =>
    act(() =>
      result.current.setEngineState((prev) =>
        reconcileEventInbox(prev, {
          cards,
          ackMap: result.current.ackMap,
          now: 15,
        }),
      ),
    );
  const original = [card('changed'), card('gone'), card('same')];
  update(original);
  const initial = result.current.engineState.activeItems;
  expect(initial).toHaveLength(3);
  let batchPatch: EventInboxAckMap = {};
  act(() => {
    batchPatch = result.current.mark(initial);
  });
  expect(Object.keys(batchPatch)).toHaveLength(3);
  const { engineState, ackMap } = result.current;
  const { id } = initial[0];
  // A second click can land within the same millisecond as the batch.
  const later = { ...ackMap, [id]: { ...ackMap[id] } };
  expect(restorableIds(engineState, later, batchPatch)).not.toContain(id);
  const latest = [
    { ...original[0], updatedAt: '2026-12-14T11:00:00Z' },
    original[2],
  ];
  update(latest);
  expect(
    restorableIds(
      result.current.engineState,
      result.current.ackMap,
      batchPatch,
    ),
  ).toHaveLength(1);
  const [fresh] = result.current.engineState.activeItems;
  expect(fresh.card?.sessionId).toBe('changed');
  act(() => {
    result.current.mark([fresh]);
  });
  const saved = readInboxAckMap();
  act(() => {
    result.current.rollbackAck(batchPatch);
  });
  update(latest);
  expect(
    result.current.engineState.activeItems.map((item) => item.card?.sessionId),
  ).toEqual(['same']);
  expect(readInboxAckMap()[fresh.id]).toEqual(saved[fresh.id]);
  expect(readInboxAckMap()[fresh.id].fingerprint).toBe(fresh.fingerprint);
  expect(Object.keys(readInboxAckMap())).toHaveLength(2);
  act(() => result.current.clear());
  update(latest);
  expect(result.current.engineState.activeItems).toHaveLength(2);
  expect(readInboxAckMap()).toEqual({});
});

it('syncs mounted useInboxLocalActions immediately when acks change externally or via storage event', () => {
  const { result } = renderHook(() => useInboxLocalActions());
  expect(result.current.ackMap).toEqual({});

  act(() => {
    writeInboxAckMap({
      '/repo\0s1\0pr_attention': {
        fingerprint: 'pr:github.com/o/r#42:failingCi:1',
        ackedAt: 100,
      },
    });
  });
  expect(result.current.ackMap['/repo\0s1\0pr_attention']).toEqual({
    fingerprint: 'pr:github.com/o/r#42:failingCi:1',
    ackedAt: 100,
  });

  // Simulate another browser tab updating ACK_STORAGE_KEY directly.
  window.localStorage.setItem(
    ACK_STORAGE_KEY,
    JSON.stringify({
      '/repo\0s2\0pr_attention': {
        fingerprint: 'pr:github.com/o/r#99:failingCi:2',
        ackedAt: 200,
      },
    }),
  );
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: ACK_STORAGE_KEY }));
  });
  expect(result.current.ackMap['/repo\0s2\0pr_attention']).toEqual({
    fingerprint: 'pr:github.com/o/r#99:failingCi:2',
    ackedAt: 200,
  });
});

it('restores A alone via rollbackAck after an unrelated B write while protecting a newer ack of A', () => {
  const { result } = renderHook(useInboxLocalActions);
  act(() => {
    result.current.setEngineState((prev) =>
      reconcileEventInbox(prev, {
        cards: [card('sess-a'), card('sess-b')],
        ackMap: result.current.ackMap,
        now: 10,
      }),
    );
  });
  const [itemA, itemB] = result.current.engineState.activeItems;
  let patch: EventInboxAckMap = {};
  act(() => {
    patch = result.current.mark([itemA!]);
  });
  expect(Object.keys(patch)).toEqual([itemA!.id]);

  // Another component/tab rewrites localStorage with A (new object identity) plus B.
  act(() => {
    const current = readInboxAckMap();
    writeInboxAckMap({
      [itemA!.id]: { ...current[itemA!.id]! },
      [itemB!.id]: { fingerprint: itemB!.fingerprint, ackedAt: 500 },
    });
  });

  let restored: string[] = [];
  act(() => {
    restored = result.current.rollbackAck(patch);
  });
  expect(restored).toEqual([itemA!.id]);
  expect(readInboxAckMap()[itemA!.id]).toBeUndefined();
  expect(readInboxAckMap()[itemB!.id]?.fingerprint).toBe(itemB!.fingerprint);
  expect(result.current.ackMap[itemA!.id]).toBeUndefined();
  expect(result.current.ackMap[itemB!.id]?.fingerprint).toBe(
    itemB!.fingerprint,
  );

  // Now a newer acknowledgement of A (new ackedAt) must not be removed by rollbackAck.
  let patch2: EventInboxAckMap = {};
  act(() => {
    patch2 = result.current.mark([itemA!]);
  });
  expect(Object.keys(patch2)).toEqual([itemA!.id]);
  const previousAt = readInboxAckMap()[itemA!.id]!.ackedAt;
  act(() => {
    writeInboxAckMap({
      ...readInboxAckMap(),
      [itemA!.id]: {
        fingerprint: itemA!.fingerprint,
        ackedAt: previousAt + 100,
      },
    });
  });
  let restored2: string[] = ['sentinel'];
  act(() => {
    restored2 = result.current.rollbackAck(patch2);
  });
  expect(restored2).toEqual([]);
  expect(readInboxAckMap()[itemA!.id]?.ackedAt).toBe(previousAt + 100);
  expect(result.current.ackMap[itemA!.id]?.ackedAt).toBe(previousAt + 100);
});

it('mark preserves unrelated acks already written to the shared store', () => {
  const { result } = renderHook(useInboxLocalActions);
  act(() => {
    result.current.setEngineState((prev) =>
      reconcileEventInbox(prev, {
        cards: [card('sess-a')],
        ackMap: result.current.ackMap,
        now: 10,
      }),
    );
  });
  const [itemA] = result.current.engineState.activeItems;
  const externalId = '/tmp/inbox\0other\0pr_attention';
  const external = {
    fingerprint: 'pr:github.com/o/r#7:failingCi:1',
    ackedAt: Date.now(),
  };
  // Another tab wrote an unrelated ack straight to storage (no in-memory sync).
  act(() => {
    window.localStorage.setItem(
      ACK_STORAGE_KEY,
      JSON.stringify({ [externalId]: external }),
    );
  });
  let patch: EventInboxAckMap = {};
  act(() => {
    patch = result.current.mark([itemA!]);
  });
  expect(Object.keys(patch)).toEqual([itemA!.id]);
  expect(readInboxAckMap()[externalId]).toEqual(external);
  expect(readInboxAckMap()[itemA!.id]?.fingerprint).toBe(itemA!.fingerprint);
});
