// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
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
  expect(meta.hot.count).toBeGreaterThan(2);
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
