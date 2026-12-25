// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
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
