// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { pushInputHistoryEntry, useInputHistory } from './useInputHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let current: ReturnType<typeof useInputHistory>;
function Harness({ storageKey }: { storageKey: string }) {
  current = useInputHistory(storageKey, undefined, true);
  return null;
}
function mount(storageKey: string) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Harness storageKey={storageKey} />));
}
afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  container?.remove();
  localStorage.clear();
});

it('pins an absent entry before meta-only pinned peers', () => {
  localStorage.setItem('probe', JSON.stringify([]));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({
      older: { count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 50 },
      old: { count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 100 },
    }),
  );
  mount('probe');
  act(() => expect(current.setPinned('fresh', true, 200)).toBe(true));
  expect(current.getItems().map((item) => item.text)).toEqual([
    'fresh',
    'older',
    'old',
  ]);
  expect(current.getLastEntry()).toBe('old');
  act(() => expect(current.setPinned('fresh', false, 300)).toBe(true));
  expect(current.getItems().map((item) => item.text)).toEqual([
    'fresh',
    'older',
    'old',
  ]);
  expect(current.getLastEntry()).toBe('old');
});

it('stops preserving a draft after another device actually reuses the prompt', () => {
  mount('probe');
  act(() => {
    current.applyRemoteEntries(['alpha', 'beta'], 0, 'r1', [
      { text: 'alpha', count: 2, lastUsedAt: 100 },
      { text: 'beta', count: 1, lastUsedAt: 200 },
    ]);
  });
  act(() => current.push('alpha', { recordUsage: false }));
  act(() => {
    current.applyRemoteEntries(['alpha', 'beta'], 1, 'r2', [
      { text: 'alpha', count: 3, lastUsedAt: 500 },
      { text: 'beta', count: 4, lastUsedAt: 600 },
    ]);
  });
  expect(current.getLastEntry()).toBe('beta');
  expect(JSON.parse(localStorage.getItem('probe:pending-remote')!)).toEqual([]);
});

it('allows a remotely deleted draft candidate to finish pending reconciliation', () => {
  mount('probe');
  act(() => {
    current.applyRemoteEntries(['alpha', 'beta'], 0, 'r1', [
      { text: 'alpha', count: 1, lastUsedAt: 0 },
      { text: 'beta', count: 1, lastUsedAt: 200 },
    ]);
  });
  act(() => current.push('alpha', { recordUsage: false }));
  for (const revision of ['r2', 'r3']) {
    act(() => {
      current.applyRemoteEntries(['beta'], 1, revision, [
        { text: 'beta', count: 1, lastUsedAt: 200 },
      ]);
    });
  }
  expect(current.getItems().map((item) => item.text)).toEqual(['beta']);
  expect(JSON.parse(localStorage.getItem('probe:pending-remote')!)).toEqual([]);
});

it('derives a legacy count from duplicate v1 entries without metadata', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'other', 'hot']));
  mount('probe');
  expect(current.getItems().find((item) => item.text === 'hot')).toMatchObject({
    count: 2,
    lastUsedAt: 0,
  });
  act(() => current.push('hot'));
  const meta = JSON.parse(localStorage.getItem('probe:meta')!);
  expect(meta.hot.count).toBe(3);
  expect(meta.hot.lastUsedAt).toBeGreaterThan(0);
});

it('continues a duplicate v1 count in the standalone browser-history writer', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'other', 'hot']));
  act(() => pushInputHistoryEntry('probe', 'hot', undefined, 500));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot).toEqual({
    count: 3,
    lastUsedAt: 500,
  });
});

it('settles a preserved draft when a newer snapshot carries it behind a real send', () => {
  mount('probe');
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  act(() => {
    current.applyRemoteEntries(['older'], 0, 'r1', [
      { text: 'older', count: 1, lastUsedAt: 10 },
    ]);
  });
  act(() => current.push('draft', { recordUsage: false }));
  act(() => current.push('sent'));
  act(() => {
    current.applyRemoteEntries(
      ['older', 'draft', 'sent'],
      current.getMutationVersion(),
      'r2',
      [
        { text: 'older', count: 1, lastUsedAt: 10 },
        { text: 'draft', count: 1, lastUsedAt: 0 },
        { text: 'sent', count: 1, lastUsedAt: 2000 },
      ],
    );
  });
  expect(current.getLastEntry()).toBe('sent');
  expect(current.getItems().map((item) => item.text)).toContain('draft');
  expect(JSON.parse(localStorage.getItem('probe:pending-remote')!)).toEqual([]);
});

it('restores a demoted missing entry before equally unstamped peers', () => {
  localStorage.setItem('probe', JSON.stringify(['peer']));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({
      missing: { count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 100 },
      peer: { count: 1, lastUsedAt: 0 },
    }),
  );
  mount('probe');
  act(() => expect(current.setPinned('missing', false, 200)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual([
    'missing',
    'peer',
  ]);
  expect(current.getLastEntry()).toBe('peer');
});

it('records one raw entry after a pin-seeded prompt is really sent', () => {
  localStorage.setItem('probe', JSON.stringify(['older', 'newer']));
  mount('probe');
  act(() => expect(current.setPinned('never-sent', true, 100)).toBe(true));
  act(() => current.push('never-sent'));
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual([
    'older',
    'newer',
    'never-sent',
  ]);
  expect([
    current.navigateUp(),
    current.navigateUp(),
    current.navigateUp(),
  ]).toEqual(['never-sent', 'newer', 'older']);
  expect(
    current.getItems().find((item) => item.text === 'never-sent'),
  ).toMatchObject({ count: 1, pinned: true });
});

it('does not put an unanchored old remote pin after a newly sent prompt', () => {
  localStorage.setItem('probe', JSON.stringify(['local-only']));
  mount('probe');
  act(() => current.push('fresh-send'));
  const remote = [
    {
      text: 'old-pin',
      count: 3,
      lastUsedAt: 500,
      pinned: true,
      pinnedAt: 100,
    },
  ];
  act(() => {
    current.applyRemoteEntries(['old-pin'], 1, 'r1', remote);
  });
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual([
    'old-pin',
    'local-only',
    'fresh-send',
  ]);
  expect(current.getLastEntry()).toBe('fresh-send');
});

it('keeps legacy duplicate counts when pinning without sidecar metadata', () => {
  localStorage.setItem(
    'probe',
    JSON.stringify(['hot prompt', 'hot prompt', 'hot prompt']),
  );
  mount('probe');
  expect(
    current.getItems().find((item) => item.text === 'hot prompt')?.count,
  ).toBe(3);
  act(() => expect(current.setPinned('hot prompt', true, 200)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe:meta')!)['hot prompt']).toEqual(
    {
      count: 3,
      lastUsedAt: 0,
      pinned: true,
      pinnedAt: 200,
    },
  );
  expect(
    current.getItems().find((item) => item.text === 'hot prompt')?.count,
  ).toBe(3);
});

it('keeps a legacy duplicate count after first-sync metadata reconstruction', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'other', 'hot']));
  mount('probe');
  act(() => current.applyRemoteEntries(['other'], 0, 'r1'));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot).toMatchObject({
    count: 2,
    lastUsedAt: 0,
  });
  act(() => current.push('hot'));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot.count).toBe(3);
});

it('keeps an explicit v2 count ahead of raw duplicate rows when pinning', () => {
  localStorage.setItem(
    'probe',
    JSON.stringify(['hot prompt', 'hot prompt', 'hot prompt']),
  );
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({ 'hot prompt': { count: 7, lastUsedAt: 100 } }),
  );
  mount('probe');
  act(() => expect(current.setPinned('hot prompt', true, 200)).toBe(true));
  expect(
    JSON.parse(localStorage.getItem('probe:meta')!)['hot prompt'].count,
  ).toBe(7);
});

it('does not recall a demoted metadata-only entry twice in the standalone writer', () => {
  localStorage.setItem('probe', JSON.stringify(['peer']));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({
      older: { count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 300 },
    }),
  );
  mount('probe');
  act(() => expect(current.setPinned('older', false, 500)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual(['older', 'peer']);

  act(() => pushInputHistoryEntry('probe', 'older', undefined, 600));
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual(['peer', 'older']);
  expect(current.navigateUp()).toBe('older');
  expect(current.navigateUp()).toBe('peer');
});

it('keeps a preserved draft behind a newer genuine send', () => {
  localStorage.setItem('probe', JSON.stringify(['draft-kept']));
  mount('probe');
  act(() => current.push('draft-kept', { recordUsage: false }));
  act(() => {
    current.applyRemoteEntries(
      ['real-new'],
      current.getMutationVersion(),
      'r1',
      [
        { text: 'draft-kept', count: 1, lastUsedAt: 0 },
        { text: 'real-new', count: 1, lastUsedAt: Date.now() },
      ],
    );
  });
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual([
    'draft-kept',
    'real-new',
  ]);
  expect(current.getLastEntry()).toBe('real-new');
});

it('keeps adjacent legacy counts when pinning another text', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'other', 'hot']));
  mount('probe');
  act(() => expect(current.setPinned('other', true, 200)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot).toEqual({
    count: 2,
    lastUsedAt: 0,
  });
  act(() => expect(current.setPinned('fresh', true, 300)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot.count).toBe(2);
  act(() => expect(current.setPinned('other', false, 400)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot.count).toBe(2);
  expect(current.getItems().find((item) => item.text === 'hot')?.count).toBe(2);
});

it('keeps duplicated peer counts through pin-absent-first and unpin', () => {
  localStorage.setItem('probe', JSON.stringify(['dup', 'dup', 'oth', 'oth']));
  mount('probe');
  for (const text of ['dup', 'oth']) {
    expect(current.getItems().find((item) => item.text === text)).toMatchObject(
      { count: 2, lastUsedAt: 0 },
    );
  }
  act(() => expect(current.setPinned('fresh', true, 200)).toBe(true));
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual([
    'fresh',
    'dup',
    'oth',
  ]);
  const pinnedMeta = JSON.parse(localStorage.getItem('probe:meta')!);
  for (const text of ['dup', 'oth']) {
    expect(pinnedMeta[text]).toEqual({ count: 2, lastUsedAt: 0 });
  }
  act(() => expect(current.setPinned('fresh', false, 300)).toBe(true));
  const unpinnedMeta = JSON.parse(localStorage.getItem('probe:meta')!);
  for (const text of ['dup', 'oth']) {
    expect(unpinnedMeta[text]).toEqual({ count: 2, lastUsedAt: 0 });
  }
  expect(current.getLastEntry()).toBe('oth');
});

it('keeps explicit counts and omits singleton sidecars when pinning absent text', () => {
  localStorage.setItem('probe', JSON.stringify(['dup', 'dup', 'solo']));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({ dup: { count: 1, lastUsedAt: 42 } }),
  );
  mount('probe');
  act(() => expect(current.setPinned('fresh', true, 200)).toBe(true));
  const meta = JSON.parse(localStorage.getItem('probe:meta')!);
  expect(meta.dup).toEqual({ count: 1, lastUsedAt: 42 });
  expect(meta.solo).toBeUndefined();
});

it('keeps explicit counts and omits singleton sidecars for non-counting drafts', () => {
  localStorage.setItem('probe', JSON.stringify(['dup', 'dup', 'solo']));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({ dup: { count: 7, lastUsedAt: 100 } }),
  );
  mount('probe');
  act(() => current.push('dup', { recordUsage: false }));
  act(() => current.push('solo', { recordUsage: false }));
  const meta = JSON.parse(localStorage.getItem('probe:meta')!);
  expect(meta.dup).toEqual({ count: 7, lastUsedAt: 100 });
  expect(meta.solo).toBeUndefined();
});

it('does not override an explicit unstamped count with raw legacy rows', () => {
  localStorage.setItem('probe', JSON.stringify(['dup', 'dup', 'other']));
  localStorage.setItem(
    'probe:meta',
    JSON.stringify({ dup: { count: 1, lastUsedAt: 0 } }),
  );
  mount('probe');
  act(() => current.push('dup'));
  expect(JSON.parse(localStorage.getItem('probe:meta')!).dup.count).toBe(1);
});

it('retries a failed history write independently of a metadata write', () => {
  const originalSetItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(
    function (key, value) {
      if (key === 'probe') throw new Error('quota history only');
      return originalSetItem.call(this, key, value);
    },
  );
  mount('probe');
  act(() => current.push('retry-history'));
  expect(localStorage.getItem('probe')).toBeNull();
  vi.restoreAllMocks();

  const save = vi.spyOn(Storage.prototype, 'setItem');
  act(() => current.retryPendingPersistence());
  expect(save.mock.calls.map(([key]) => key)).toEqual(['probe']);
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual(['retry-history']);
});

it('preserves duplicate legacy counts in a non-counting draft push', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'hot', 'other']));
  mount('probe');
  act(() =>
    current.push('hot', { keepLocalOnRemoteMiss: true, recordUsage: false }),
  );
  expect(JSON.parse(localStorage.getItem('probe')!)).toEqual(['other', 'hot']);
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot).toEqual({
    count: 2,
    lastUsedAt: 0,
  });
  expect(current.getItems().find((item) => item.text === 'hot')).toMatchObject({
    count: 2,
    lastUsedAt: 0,
  });
});

it('preserves a retained duplicate count through standalone cap pruning', () => {
  localStorage.setItem(
    'probe',
    JSON.stringify([
      'hot',
      ...Array.from({ length: 98 }, (_, i) => `other-${i}`),
      'hot',
    ]),
  );
  pushInputHistoryEntry('probe', 'newest', undefined, 1000);
  const retained = JSON.parse(localStorage.getItem('probe')!);
  const meta = JSON.parse(localStorage.getItem('probe:meta')!);
  expect(retained).toHaveLength(100);
  expect(retained.filter((entry: string) => entry === 'hot')).toHaveLength(1);
  expect(retained).toContain('newest');
  expect(meta.hot).toEqual({ count: 2, lastUsedAt: 0 });
  expect(meta.newest).toEqual({ count: 1, lastUsedAt: 1000 });
  expect(Object.keys(meta).sort()).toEqual(['hot', 'newest']);
});

it('keeps a pending legacy count when remote metadata contains another text', () => {
  localStorage.setItem('probe', JSON.stringify(['hot', 'other', 'hot']));
  localStorage.setItem(
    'probe:pending-remote',
    JSON.stringify([
      {
        text: 'hot',
        hadLocalBefore: true,
        recordUsage: false,
        seenRemoteRevision: 'r0',
        missedRemoteSnapshots: 0,
      },
    ]),
  );
  mount('probe');
  act(() => {
    current.applyRemoteEntries(['other'], 0, 'r1', [
      { text: 'other', count: 1, lastUsedAt: 1 },
    ]);
  });
  expect(JSON.parse(localStorage.getItem('probe:meta')!).hot).toEqual({
    count: 2,
    lastUsedAt: 0,
  });
  expect(current.getItems().find((item) => item.text === 'hot')?.count).toBe(2);
});
