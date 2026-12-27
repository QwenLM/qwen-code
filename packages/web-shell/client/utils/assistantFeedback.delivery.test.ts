// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ASSISTANT_FEEDBACK_STORAGE_KEY as key,
  MAX_ASSISTANT_FEEDBACK_SESSIONS,
  readAssistantFeedbackStore,
  resetAssistantFeedbackCacheForTests,
  saveAssistantFeedbackRating,
  watchAssistantFeedbackStorage,
} from './assistantFeedback';

const others = Object.fromEntries(
  Array.from({ length: MAX_ASSISTANT_FEEDBACK_SESSIONS - 1 }, (_, i) => [
    'other-' + i,
    { t: 'up' },
  ]),
);
const full = { v: 1, ...others, new: { t: 'up' } };
const eviction = JSON.stringify({ ...full, '': ['s'] });

beforeEach(() => watchAssistantFeedbackStorage());

afterEach(() => {
  vi.restoreAllMocks();
  resetAssistantFeedbackCacheForTests();
  localStorage.removeItem(key);
});

function deliver(oldValue: string, newValue: string) {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      oldValue,
      newValue,
      storageArea: localStorage,
    }),
  );
}

it.each([
  ['clear', 'full'],
  ['clear', 'legacy'],
  ['clear', 'one free slot'],
  ['failed clear', 'full'],
  ['failed clear', 'one free slot'],
  ['failed switch', 'full'],
  ['failed switch', 'one free slot'],
] as const)(
  'preserves a %s when a click precedes delayed eviction events (%s)',
  (action, store) => {
    const before = JSON.stringify({ v: 1, s: { a: 'up', b: 'up' }, ...others });
    localStorage.setItem(key, before);
    readAssistantFeedbackStore();
    const failed = action.startsWith('failed');
    const rating = action === 'failed switch' ? 'down' : null;
    if (failed) {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('quota');
      });
      expect(saveAssistantFeedbackRating('s', 'a', rating).persisted).toBe(
        false,
      );
    }

    // Only the first transition identifies the eviction. Another write
    // can replace its metadata before this tab receives either event.
    const legacy = store === 'legacy';
    const first = legacy ? JSON.stringify(full) : eviction;
    const second = JSON.stringify(
      store === 'full'
        ? { ...full, 'other-1': { t: 'down' }, '': [] }
        : { v: 1, ...others },
    );
    localStorage.setItem(key, first);
    if (!legacy) localStorage.setItem(key, second);
    if (failed) saveAssistantFeedbackRating('other-2', 'x', 'up');
    else saveAssistantFeedbackRating('s', 'a', null);
    deliver(before, first);
    if (!legacy) deliver(first, second);

    saveAssistantFeedbackRating('s', 'c', 'down');
    expect(readAssistantFeedbackStore()['s']).toEqual({
      ...(rating ? { a: rating } : {}),
      c: 'down',
    });
  },
);

it('does not apply an earlier clear to a later copy of the session', () => {
  localStorage.setItem(key, JSON.stringify({ v: 1, ...others }));
  saveAssistantFeedbackRating('s', 'a', null);
  const refill = JSON.stringify({ v: 1, s: { a: 'down' }, ...others });
  localStorage.setItem(key, refill);
  expect(readAssistantFeedbackStore()['s']).toEqual({ a: 'down' });
  localStorage.setItem(key, eviction);
  deliver(refill, eviction);
  saveAssistantFeedbackRating('s', 'b', 'up');
  expect(readAssistantFeedbackStore()['s']).toEqual({ b: 'up' });
});

function failOnce() {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota');
  });
}

it('keeps a failed switch made after a legacy eviction but before its event', () => {
  const before = JSON.stringify({ v: 1, s: { a: 'down' }, ...others });
  localStorage.setItem(key, before);
  readAssistantFeedbackStore();
  const legacy = JSON.stringify(full);
  localStorage.setItem(key, legacy);
  failOnce();
  expect(saveAssistantFeedbackRating('s', 'a', 'up').persisted).toBe(false);
  deliver(before, legacy);
  saveAssistantFeedbackRating('s', 'b', 'up');
  expect(readAssistantFeedbackStore()['s']).toEqual({ a: 'up', b: 'up' });
});

it('does not restore a mark cleared in the evicting tab while absent', async () => {
  const before = JSON.stringify({ v: 1, s: { a: 'up' }, ...others });
  localStorage.setItem(key, before);
  readAssistantFeedbackStore();
  vi.resetModules();
  const sibling = await import('./assistantFeedback');
  try {
    sibling.saveAssistantFeedbackRating('new', 't', 'up');
    const first = localStorage.getItem(key)!;
    deliver(before, first);
    sibling.saveAssistantFeedbackRating('s', 'a', null, 'up');
    const cleared = localStorage.getItem(key)!;
    if (first !== cleared) deliver(first, cleared);
    saveAssistantFeedbackRating('s', 'b', 'down');
    expect(readAssistantFeedbackStore()['s']).toEqual({ b: 'down' });
  } finally {
    sibling.resetAssistantFeedbackCacheForTests();
  }
});

it.each(['up', 'down'] as const)(
  'compares outstanding clears with a %s refill after an unrelated success',
  (replacement) => {
    const before = JSON.stringify({ v: 1, s: { a: 'up', b: 'up' }, ...others });
    localStorage.setItem(key, before);
    readAssistantFeedbackStore();
    localStorage.setItem(key, eviction);
    deliver(before, eviction);
    failOnce();
    expect(saveAssistantFeedbackRating('s', 'a', null, 'up').persisted).toBe(
      false,
    );
    expect(saveAssistantFeedbackRating('s', 'b', null, 'up').persisted).toBe(
      true,
    );
    const cleared = localStorage.getItem(key)!;
    expect(readAssistantFeedbackStore()['s']).toBeUndefined();
    const refill = JSON.stringify({
      v: 1,
      s: { a: replacement, b: 'up', c: 'down' },
      ...others,
    });
    localStorage.setItem(key, refill);
    deliver(cleared, refill);
    saveAssistantFeedbackRating('s', 'd', 'up');
    expect(readAssistantFeedbackStore()['s']).toEqual({
      ...(replacement === 'down' ? { a: 'down' } : {}),
      c: 'down',
      d: 'up',
    });
  },
);
