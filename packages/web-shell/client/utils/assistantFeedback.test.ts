// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSISTANT_FEEDBACK_STORAGE_KEY,
  MAX_ASSISTANT_FEEDBACK_SESSIONS,
  describeFeedbackUserMessage,
  feedbackUserMessageOf,
  notifyAssistantFeedback,
  readAssistantFeedbackStore,
  resetAssistantFeedbackCacheForTests,
  saveAssistantFeedbackRating,
  setAssistantFeedbackRating,
  shouldOfferAssistantFeedback,
  watchAssistantFeedbackStorage,
  writeAssistantFeedbackStore,
  type AssistantFeedbackStore,
} from './assistantFeedback';

function storeOf(sessionIds: readonly string[]): AssistantFeedbackStore {
  const store: AssistantFeedbackStore = {};
  for (const sessionId of sessionIds) {
    store[sessionId] = { 'turn-1': 'up' };
  }
  return store;
}

function sessionIds(n: number): string[] {
  return Array.from({ length: n }, (_, index) => `session-${index}`);
}

function receiveWrite(
  oldValue: string | null,
  newValue = localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY),
) {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key: ASSISTANT_FEEDBACK_STORAGE_KEY,
      oldValue,
      newValue,
      storageArea: localStorage,
    }),
  );
}

function failNextWrite() {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota');
  });
}

beforeEach(() => {
  window.localStorage.clear();
  resetAssistantFeedbackCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('readAssistantFeedbackStore', () => {
  it('round-trips what writeAssistantFeedbackStore persisted', () => {
    const store = setAssistantFeedbackRating({}, 'session-1', 'turn-1', 'down');
    expect(writeAssistantFeedbackStore(store)).toBe(true);
    expect(readAssistantFeedbackStore()).toEqual({
      'session-1': { 'turn-1': 'down' },
    });
  });

  it('degrades to nothing marked instead of guessing', () => {
    window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, 'not json');
    expect(readAssistantFeedbackStore()).toEqual({});

    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: 1, 'session-1': { 'turn-1': 'maybe' } }),
    );
    expect(readAssistantFeedbackStore()).toEqual({});

    window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, '"a string"');
    expect(readAssistantFeedbackStore()).toEqual({});
  });

  it('ignores a payload written by another version', () => {
    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: 99, 'session-1': { 'turn-1': 'up' } }),
    );
    expect(readAssistantFeedbackStore()).toEqual({});
  });

  it.each([
    ['invalid JSON', 'not json'],
    ['a non-object', '42'],
    ['a future version', JSON.stringify({ v: 2 })],
  ])('does not import old marks after reading %s', (_label, payload) => {
    writeAssistantFeedbackStore(
      storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS + 1)),
    );
    expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();
    window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, payload);

    expect(readAssistantFeedbackStore()).toEqual({});
    saveAssistantFeedbackRating('session-0', 'fresh', 'down');
    expect(readAssistantFeedbackStore()).toEqual({
      'session-0': { fresh: 'down' },
    });
  });

  it('does not restore evicted ratings after clearing the remaining sessions', () => {
    writeAssistantFeedbackStore(
      storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS + 1)),
    );
    for (const id of Object.keys(readAssistantFeedbackStore())) {
      saveAssistantFeedbackRating(id, 'turn-1', null);
    }
    expect(readAssistantFeedbackStore()).toEqual({});
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-2': 'down',
    });
  });

  it('ignores a clear in sessionStorage while a retry is pending', () => {
    failNextWrite();
    saveAssistantFeedbackRating('s', 'x', 'down');
    window.dispatchEvent(
      new StorageEvent('storage', { storageArea: sessionStorage }),
    );
    saveAssistantFeedbackRating('s', 'y', 'up');
    expect(readAssistantFeedbackStore()['s']).toEqual({ x: 'down', y: 'up' });
  });

  it('replays only failed edits if another tab removed the last stored turn', () => {
    writeAssistantFeedbackStore({ s: { x: 'up' } });
    failNextWrite();
    saveAssistantFeedbackRating('s', 'y', 'down');
    localStorage.clear();
    saveAssistantFeedbackRating('other', 'new', 'up');
    expect(readAssistantFeedbackStore()['s']).toEqual({ y: 'down' });
  });

  it('keeps a pending retry when a delayed event describes an already-read write', () => {
    writeAssistantFeedbackStore({ s: { t: 'up' } });
    const oldValue = localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY)!;
    // Another tab's write lands before the click reads storage, but its
    // storage event is still queued.
    const newValue = JSON.stringify({ v: 1, s: { t: 'down' } });
    localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, newValue);
    failNextWrite();
    saveAssistantFeedbackRating('s', 't', 'up');
    receiveWrite(oldValue, newValue);
    saveAssistantFeedbackRating('s', 'u', 'down');
    expect(readAssistantFeedbackStore()).toEqual({ s: { t: 'up', u: 'down' } });
  });

  it('keeps only the marks in a refilled session and the new click', () => {
    writeAssistantFeedbackStore({
      s: { x: 'up', y: 'down' },
      ...storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS)),
    });
    writeAssistantFeedbackStore({ s: { y: 'down' } });
    saveAssistantFeedbackRating('s', 'z', 'up');
    expect(readAssistantFeedbackStore()['s']).toEqual({ y: 'down', z: 'up' });
  });

  it('retries failed edits when the next click edits another session', () => {
    failNextWrite();
    expect(saveAssistantFeedbackRating('s', 'pending', 'up').persisted).toBe(
      false,
    );
    saveAssistantFeedbackRating('other', 'new', 'down');
    expect(readAssistantFeedbackStore()).toEqual({
      s: { pending: 'up' },
      other: { new: 'down' },
    });
  });

  it('counts a retried edit as recent when a new session fills the store', () => {
    writeAssistantFeedbackStore(
      storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS)),
    );
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    saveAssistantFeedbackRating('new-session', 'turn-1', 'up');

    const stored = readAssistantFeedbackStore();
    expect(stored['session-0']).toEqual({ 'turn-1': 'up', 'turn-2': 'down' });
    expect(stored['session-1']).toBeUndefined();
  });

  it.each([null, ASSISTANT_FEEDBACK_STORAGE_KEY])(
    'drops a pending first mark when another tab clears storage (key %s)',
    (key) => {
      writeAssistantFeedbackStore({ other: { turn: 'up' } });
      failNextWrite();
      saveAssistantFeedbackRating('s', 'uncommitted', 'up');
      const oldValue = localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY);
      if (key === null) localStorage.clear();
      else localStorage.removeItem(key);
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          oldValue: key === null ? null : oldValue,
          storageArea: localStorage,
        }),
      );
      saveAssistantFeedbackRating('s', 'new', 'down');
      expect(readAssistantFeedbackStore()).toEqual({ s: { new: 'down' } });
    },
  );

  it('never restores old marks beyond the ten-session limit', () => {
    for (const id of sessionIds(2 * MAX_ASSISTANT_FEEDBACK_SESSIONS + 1)) {
      saveAssistantFeedbackRating(id, 'turn', 'up');
    }
    expect(Object.keys(readAssistantFeedbackStore())).toHaveLength(
      MAX_ASSISTANT_FEEDBACK_SESSIONS,
    );
    const payload = JSON.parse(
      localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY)!,
    );
    expect(Object.keys(payload)).not.toContain('');
    saveAssistantFeedbackRating('session-0', 'new', 'down');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({ new: 'down' });
  });

  it('survives a localStorage that refuses to be read', () => {
    writeAssistantFeedbackStore(
      storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS + 1)),
    );
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const getItem = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('unavailable');
      });
    expect(readAssistantFeedbackStore()).toEqual({});
    // Positive control: without this the assertion above passes on an empty
    // localStorage even if the spy never intercepts.
    expect(getItem).toHaveBeenCalled();
    expect(saveAssistantFeedbackRating('s', 'fresh', 'down')).toEqual({
      persisted: false,
      store: { s: { fresh: 'down' } },
    });
    expect(setItem).not.toHaveBeenCalled();
    getItem.mockRestore();
    saveAssistantFeedbackRating('s', 'next', 'up');
    expect(readAssistantFeedbackStore()['session-9']).toEqual({
      'turn-1': 'up',
    });
    expect(readAssistantFeedbackStore()['s']).toEqual({
      fresh: 'down',
      next: 'up',
    });
  });
});

describe('feedback across tabs at capacity', () => {
  const key = ASSISTANT_FEEDBACK_STORAGE_KEY;

  beforeEach(() => {
    writeAssistantFeedbackStore(
      storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS)),
    );
    return watchAssistantFeedbackStorage();
  });

  it.each([true, false])(
    'does not restore a last mark cleared while filling the store (clear first: %s)',
    (clearFirst) => {
      const before = localStorage.getItem(key);
      const clear = () =>
        saveAssistantFeedbackRating('session-0', 'turn-1', null);
      const add = () => saveAssistantFeedbackRating('new', 'turn', 'up');
      failNextWrite();
      expect((clearFirst ? clear() : add()).persisted).toBe(false);
      expect((clearFirst ? add() : clear()).persisted).toBe(true);
      expect(readAssistantFeedbackStore()['new']).toEqual({ turn: 'up' });

      // Deliver the actual write to a tab with no local history.
      resetAssistantFeedbackCacheForTests();
      receiveWrite(before);
      saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        'turn-2': 'down',
      });
    },
  );

  it('edits an evicted session without bringing back its old marks', () => {
    const before = localStorage.getItem(key);
    failNextWrite();
    saveAssistantFeedbackRating('new', 'turn', 'up');
    saveAssistantFeedbackRating('session-0', 'other', 'down');
    expect(readAssistantFeedbackStore()['session-1']).toBeUndefined();

    resetAssistantFeedbackCacheForTests();
    receiveWrite(before);
    expect(readAssistantFeedbackStore()['session-0']?.['other']).toBe('down');
    saveAssistantFeedbackRating('session-1', 'turn-2', 'down');
    expect(readAssistantFeedbackStore()['session-1']).toEqual({
      'turn-2': 'down',
    });
  });

  it('retries only local edits when another tab replaces an evicted session', () => {
    const before = localStorage.getItem(key);
    saveAssistantFeedbackRating('new', 'turn', 'up');
    resetAssistantFeedbackCacheForTests();
    receiveWrite(before);
    expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    const evicted = localStorage.getItem(key);
    localStorage.setItem(
      key,
      JSON.stringify({ v: 1, 'session-0': { replacement: 'up' } }),
    );
    receiveWrite(evicted);

    saveAssistantFeedbackRating('session-0', 'turn-3', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      replacement: 'up',
      'turn-2': 'down',
      'turn-3': 'up',
    });
  });

  it.each([
    ['turn-2', false],
    ['turn-1', false],
    ['turn-2', true],
    ['turn-1', true],
  ] as const)(
    'retries only uncontradicted edits to %s after eviction (refill: %s)',
    (turn, refill) => {
      const before = localStorage.getItem(key)!;
      saveAssistantFeedbackRating('new', 'turn', 'up');
      const evicted = localStorage.getItem(key)!;
      resetAssistantFeedbackCacheForTests();
      localStorage.setItem(key, before);

      failNextWrite();
      saveAssistantFeedbackRating('session-0', turn, 'down');
      localStorage.setItem(key, evicted);
      receiveWrite(before);
      if (refill) {
        localStorage.setItem(
          key,
          JSON.stringify({ v: 1, 'session-0': { replacement: 'up' } }),
        );
        receiveWrite(evicted);
      }

      saveAssistantFeedbackRating('session-8', 'other', 'up');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        ...(refill ? { replacement: 'up' } : {}),
        // A refill that omits an existing turn supersedes a failed switch.
        ...(!refill || turn !== 'turn-1' ? { [turn]: 'down' } : {}),
      });
    },
  );

  function evictFirstSession(): string {
    const eviction = JSON.stringify({
      v: 1,
      ...storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS).slice(1)),
      new: { turn: 'up' },
      '': ['session-0'],
    });
    localStorage.setItem(key, eviction);
    return eviction;
  }

  it.each(['remote', 'local'])(
    'does not replay evicted marks through another %s write before delivery',
    (writer) => {
      const session = { 'turn-1': 'up', 'turn-2': 'up' } as const;
      writeAssistantFeedbackStore({
        ...readAssistantFeedbackStore(),
        'session-0': session,
      });
      const before = localStorage.getItem(key);
      const eviction = evictFirstSession();
      if (writer === 'local') {
        saveAssistantFeedbackRating('session-8', 'other', 'down');
      } else {
        const next = JSON.parse(eviction);
        delete next['session-1'];
        localStorage.setItem(
          key,
          JSON.stringify({
            ...next,
            second: { turn: 'up' },
            '': ['session-1'],
          }),
        );
      }
      receiveWrite(before, eviction);
      if (writer === 'remote') receiveWrite(eviction);

      saveAssistantFeedbackRating('session-0', 'turn-3', 'down');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        'turn-3': 'down',
      });
    },
  );

  it('retires an eviction when a refill and a clear both precede delivery', () => {
    const before = localStorage.getItem(key);
    const eviction = evictFirstSession();
    receiveWrite(before);
    expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();
    const refill = JSON.stringify({ v: 1, 'session-0': { fresh: 'down' } });
    localStorage.setItem(key, refill);
    localStorage.setItem(key, JSON.stringify({ v: 1 }));
    receiveWrite(eviction, refill);
    receiveWrite(refill);

    saveAssistantFeedbackRating('session-0', 'other', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({ other: 'up' });
  });

  it.each(['before', 'after'] as const)(
    'retries a clear that failed %s eviction when the original mark returns',
    (when) => {
      const before = localStorage.getItem(key)!;
      const clear = () => {
        failNextWrite();
        expect(
          saveAssistantFeedbackRating('session-0', 'turn-1', null, 'up')
            .persisted,
        ).toBe(false);
      };
      if (when === 'before') clear();
      const eviction = evictFirstSession();
      receiveWrite(before);
      if (when === 'after') clear();
      localStorage.setItem(key, before);
      receiveWrite(eviction);
      saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        'turn-2': 'down',
      });
    },
  );

  it('does not retry a failed clear over a different mark after refill', () => {
    const before = localStorage.getItem(key);
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', null);
    const eviction = evictFirstSession();
    receiveWrite(before);
    localStorage.setItem(
      key,
      JSON.stringify({ v: 1, 'session-0': { 'turn-1': 'down' } }),
    );
    receiveWrite(eviction);
    saveAssistantFeedbackRating('session-0', 'turn-2', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'down',
      'turn-2': 'up',
    });
  });

  it('preserves a pending edit through a full cache of remote evictions', () => {
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', 'down');
    for (const id of sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS + 1)) {
      const before = localStorage.getItem(key);
      const current = readAssistantFeedbackStore();
      const [oldest] = Object.keys(current);
      delete current[oldest!];
      localStorage.setItem(
        key,
        JSON.stringify({
          v: 1,
          ...current,
          [`new-${id}`]: { n: 'down' },
          '': [oldest],
        }),
      );
      receiveWrite(before);
    }
    saveAssistantFeedbackRating('sibling', 'turn', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'down',
    });
  });

  it.each([{ metadata: 'session-0' }, { metadata: [null, 4, ['session-0']] }])(
    'ignores malformed eviction metadata %j',
    ({ metadata }) => {
      const before = localStorage.getItem(key);
      const eviction = JSON.parse(evictFirstSession());
      localStorage.setItem(key, JSON.stringify({ ...eviction, '': metadata }));
      receiveWrite(before);
      saveAssistantFeedbackRating('session-0', 'fresh', 'down');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        fresh: 'down',
      });
    },
  );

  it.each([true, false])(
    'keeps a clear made before the eviction event arrives (write failed: %s)',
    (failed) => {
      const session = 'session-0';
      writeAssistantFeedbackStore({
        ...readAssistantFeedbackStore(),
        [session]: { 'turn-1': 'up', keep: 'down' },
      });
      const before = localStorage.getItem(key);
      const eviction = evictFirstSession();
      if (failed) failNextWrite();
      saveAssistantFeedbackRating(session, 'turn-1', null);
      receiveWrite(before, eviction);
      saveAssistantFeedbackRating(session, 'fresh', 'up');
      expect(readAssistantFeedbackStore()[session]).toEqual({
        fresh: 'up',
      });
    },
  );

  it('does not consume an eviction twice after clearing the final mark', () => {
    const before = localStorage.getItem(key);
    readAssistantFeedbackStore();
    const eviction = evictFirstSession();
    saveAssistantFeedbackRating('session-0', 'turn-1', null);
    receiveWrite(before, eviction);
    saveAssistantFeedbackRating('session-0', 'fresh', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({ fresh: 'up' });
  });

  it.each(['down', null] as const)(
    'reconciles a failed %s edit before the eviction event arrives',
    (rating) => {
      const before = localStorage.getItem(key);
      failNextWrite();
      saveAssistantFeedbackRating('session-0', 'turn-1', rating);
      const eviction = evictFirstSession();
      saveAssistantFeedbackRating('session-8', 'other', 'up');
      const retry = rating ? { 'turn-1': rating } : undefined;
      expect(readAssistantFeedbackStore()['session-0']).toEqual(retry);

      receiveWrite(before, eviction);
      saveAssistantFeedbackRating('session-0', 'turn-2', 'up');
      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        ...retry,
        'turn-2': 'up',
      });
    },
  );

  it.each([null, key])(
    'honors a storage reset followed by an unrelated refill before delivery (key %s)',
    (removedKey) => {
      failNextWrite();
      saveAssistantFeedbackRating('new-session', 'pending', 'down');
      const oldValue = localStorage.getItem(key);
      if (removedKey === null) localStorage.clear();
      else localStorage.removeItem(key);
      localStorage.setItem(
        key,
        JSON.stringify({ v: 1, other: { keep: 'up' } }),
      );
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: removedKey,
          oldValue: removedKey === null ? null : oldValue,
          storageArea: localStorage,
        }),
      );
      receiveWrite(null);
      saveAssistantFeedbackRating('other', 'fresh', 'down');
      expect(readAssistantFeedbackStore()).toEqual({
        other: { keep: 'up', fresh: 'down' },
      });
    },
  );

  it('respects an omitted turn when a refill lands before the eviction event', () => {
    const before = localStorage.getItem(key);
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', 'down');
    const eviction = evictFirstSession();
    localStorage.setItem(
      key,
      JSON.stringify({ v: 1, 'session-0': { replacement: 'up' } }),
    );
    receiveWrite(before, eviction);
    receiveWrite(eviction);

    saveAssistantFeedbackRating('other', 'turn', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      replacement: 'up',
    });
  });

  it('retries an explicit edit across an unrelated remote write', () => {
    const before = localStorage.getItem(key);
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', 'down');
    const eviction = evictFirstSession();
    localStorage.setItem(
      key,
      JSON.stringify({
        ...JSON.parse(eviction),
        'session-5': { other: 'down' },
        '': [],
      }),
    );
    receiveWrite(before, eviction);
    receiveWrite(eviction);

    saveAssistantFeedbackRating('session-8', 'other', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'down',
    });
    expect(readAssistantFeedbackStore()['session-5']).toEqual({
      other: 'down',
    });
  });

  it('keeps a failed change if a refill restores its original value', () => {
    const before = localStorage.getItem(key)!;
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', 'down');
    const eviction = evictFirstSession();
    receiveWrite(before);
    localStorage.setItem(key, before);
    receiveWrite(eviction);

    saveAssistantFeedbackRating('session-8', 'other', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'down',
    });
  });

  it('ignores queued intermediate values that predate a failed edit', () => {
    const before = localStorage.getItem(key)!;
    const intermediate = JSON.stringify({
      v: 1,
      ...readAssistantFeedbackStore(),
      'session-0': { 'turn-1': 'down' },
    });
    localStorage.setItem(key, intermediate);
    localStorage.setItem(key, before);
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-1', 'down');

    receiveWrite(before, intermediate);
    receiveWrite(intermediate, before);
    saveAssistantFeedbackRating('session-0', 'other', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'down',
      other: 'up',
    });
  });

  it('keeps only explicit edits through repeated failures', () => {
    saveAssistantFeedbackRating('new', 'turn', 'up');
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-3', 'up');
    saveAssistantFeedbackRating('other', 'turn', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-2': 'down',
      'turn-3': 'up',
    });
  });

  it('keeps a pending retry through an unrelated-key removal event', () => {
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'unrelated-key',
        newValue: null,
        storageArea: localStorage,
      }),
    );
    saveAssistantFeedbackRating('other', 'new', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-1': 'up',
      'turn-2': 'down',
    });
  });

  it('drops inherited eviction marks when another tab writes an unreadable payload', () => {
    const before = localStorage.getItem(key)!;
    saveAssistantFeedbackRating('new', 'turn', 'up');
    const evicted = localStorage.getItem(key)!;
    resetAssistantFeedbackCacheForTests();
    receiveWrite(before);
    failNextWrite();
    saveAssistantFeedbackRating('session-0', 'turn-2', 'down');
    localStorage.setItem(key, JSON.stringify({ v: 2 }));
    receiveWrite(evicted);
    localStorage.setItem(
      key,
      JSON.stringify({ v: 1, other: { keep: 'down' } }),
    );
    receiveWrite(JSON.stringify({ v: 2 }));
    saveAssistantFeedbackRating('session-0', 'turn-3', 'up');
    expect(readAssistantFeedbackStore()['session-0']).toEqual({
      'turn-2': 'down',
      'turn-3': 'up',
    });
  });
});

describe('storage listener lifecycle', () => {
  const key = ASSISTANT_FEEDBACK_STORAGE_KEY;

  it('detaches when a failed write only reordered identical ratings', () => {
    const stop = watchAssistantFeedbackStorage();
    writeAssistantFeedbackStore({ s: { first: 'up', second: 'down' } });
    failNextWrite();
    writeAssistantFeedbackStore({ s: { second: 'down', first: 'up' } });
    const remove = vi.spyOn(window, 'removeEventListener');
    stop();
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function));
  });

  it('detaches after the last pending turn is retired by a storage event', () => {
    const stop = watchAssistantFeedbackStorage();
    writeAssistantFeedbackStore({ s: { t1: 'up' } });
    const oldValue = localStorage.getItem(key)!;
    failNextWrite();
    saveAssistantFeedbackRating('s', 't1', null);
    localStorage.setItem(key, JSON.stringify({ v: 1, s: { other: 'up' } }));
    receiveWrite(oldValue);
    const remove = vi.spyOn(window, 'removeEventListener');
    stop();
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function));
  });

  it('detaches when only unchanged turns remain after a conflicting write', () => {
    const stop = watchAssistantFeedbackStorage();
    writeAssistantFeedbackStore({ s: { first: 'up', second: 'up' } });
    const oldValue = localStorage.getItem(key);
    failNextWrite();
    saveAssistantFeedbackRating('s', 'first', 'down');
    const newValue = JSON.stringify({
      v: 1,
      s: { first: 'down', second: 'up' },
    });
    localStorage.setItem(key, newValue);
    receiveWrite(oldValue, newValue);
    const remove = vi.spyOn(window, 'removeEventListener');
    stop();
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function));
  });

  it.each(['local', 'remote'])(
    'keeps a failed clear through %s eviction until the retry is settled',
    (writer) => {
      const stop = watchAssistantFeedbackStorage();
      const before = storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS));
      writeAssistantFeedbackStore(before);
      const oldValue = localStorage.getItem(key)!;
      failNextWrite();
      saveAssistantFeedbackRating('session-0', 'turn-1', null);

      function deliver(raw: string) {
        const previous = localStorage.getItem(key);
        localStorage.setItem(key, raw);
        receiveWrite(previous);
      }
      if (writer === 'local') {
        writeAssistantFeedbackStore({ ...before, new: { turn: 'up' } });
      } else {
        const remaining = { ...before };
        delete remaining['session-0'];
        deliver(
          JSON.stringify({
            v: 1,
            ...remaining,
            new: { turn: 'up' },
            '': ['session-0'],
          }),
        );
      }

      const remove = vi.spyOn(window, 'removeEventListener');
      stop();
      expect(remove).not.toHaveBeenCalledWith('storage', expect.any(Function));
      if (writer === 'local') {
        // The retry must also work before the refill event arrives.
        localStorage.setItem(key, oldValue);
        saveAssistantFeedbackRating('session-3', 'another', 'up');
        expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();
      } else {
        deliver(JSON.stringify({ v: 1, 'session-0': { 'turn-1': 'down' } }));
      }
      expect(remove).toHaveBeenCalledWith('storage', expect.any(Function));
    },
  );
});

describe('writeAssistantFeedbackStore', () => {
  it('never throws when localStorage refuses to be written', () => {
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota exceeded');
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(writeAssistantFeedbackStore(storeOf(['session-1']))).toBe(false);
    expect(setItem).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('keeps only the most recent sessions', () => {
    writeAssistantFeedbackStore(storeOf(sessionIds(12)));
    const stored = readAssistantFeedbackStore();
    expect(Object.keys(stored)).toHaveLength(MAX_ASSISTANT_FEEDBACK_SESSIONS);
    expect(Object.keys(stored)).toEqual(sessionIds(12).slice(2));
  });
});

describe('setAssistantFeedbackRating', () => {
  it('marks, switches, and clears a turn', () => {
    const marked = setAssistantFeedbackRating({}, 'session-1', 'turn-1', 'up');
    expect(marked).toEqual({ 'session-1': { 'turn-1': 'up' } });
    const switched = setAssistantFeedbackRating(
      marked,
      'session-1',
      'turn-1',
      'down',
    );
    expect(switched).toEqual({ 'session-1': { 'turn-1': 'down' } });
    expect(
      setAssistantFeedbackRating(switched, 'session-1', 'turn-1', null),
    ).toEqual({});
  });

  it('keeps a session that is still being rated out of the prune order', () => {
    const atLimit = storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS));
    const edited = setAssistantFeedbackRating(
      atLimit,
      'session-0',
      'turn-1',
      'down',
    );
    // Adding one more session must drop the stalest one, not the just-edited.
    writeAssistantFeedbackStore({
      ...edited,
      'session-10': { 'turn-1': 'up' },
    });
    const stored = readAssistantFeedbackStore();
    expect(Object.keys(stored)).toContain('session-0');
    expect(Object.keys(stored)).not.toContain('session-1');
  });

  it('ignores an empty session or turn id', () => {
    const store = storeOf(['session-1']);
    expect(setAssistantFeedbackRating(store, '', 'turn-1', 'up')).toBe(store);
    expect(setAssistantFeedbackRating(store, 'session-1', '', 'up')).toBe(
      store,
    );
  });
});

describe('shouldOfferAssistantFeedback', () => {
  const offer = (overrides: {
    renderMode?: 'interactive' | 'readonly' | 'document';
    sessionId?: string;
    options?: { enabled?: boolean };
  }) =>
    shouldOfferAssistantFeedback({
      renderMode: overrides.renderMode ?? 'interactive',
      sessionId: 'sessionId' in overrides ? overrides.sessionId : 'session-1',
      options: 'options' in overrides ? overrides.options : {},
    });

  it('offers the marks to a live session the host opted in', () => {
    expect(offer({})).toBe(true);
  });

  it('stays off when the host did not opt in', () => {
    expect(offer({ options: undefined })).toBe(false);
  });

  it('stays off when the host switched it back off', () => {
    expect(offer({ options: { enabled: false } })).toBe(false);
  });

  it('stays off without a session to store the mark against', () => {
    expect(offer({ sessionId: undefined })).toBe(false);
  });

  it('stays off in a read-only or embedded transcript', () => {
    expect(offer({ renderMode: 'readonly' })).toBe(false);
    expect(offer({ renderMode: 'document' })).toBe(false);
  });
});

describe('describeFeedbackUserMessage', () => {
  it('keeps the tail of a long prompt', () => {
    const prompt = `${'a'.repeat(150)}TAIL`;
    const described = describeFeedbackUserMessage({ content: prompt });
    expect(described.text).toHaveLength(100);
    expect(described.text.endsWith('TAIL')).toBe(true);
  });

  it('trims and forwards a short prompt whole', () => {
    expect(
      describeFeedbackUserMessage({ content: '  hello  ', timestamp: 42 }),
    ).toEqual({ text: 'hello', timestamp: 42 });
  });

  it('names what a text-less prompt carried', () => {
    expect(
      describeFeedbackUserMessage({ content: '', images: [{}] }).text,
    ).toBe('[图片]');
    expect(
      describeFeedbackUserMessage({ content: '   ', files: [{}] }).text,
    ).toBe('[附件]');
    expect(
      describeFeedbackUserMessage({
        content: '',
        images: [{}, {}],
        files: [{}],
      }).text,
    ).toBe('[图片] [附件]');
  });

  it('leaves the timestamp out when the transcript has none', () => {
    expect(describeFeedbackUserMessage({ content: 'hi' })).toEqual({
      text: 'hi',
    });
  });
});

describe('feedbackUserMessageOf', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'first prompt', timestamp: 10 },
    { id: 'a1', role: 'assistant', content: 'answer' },
    { id: 's1', role: 'user_shell', command: 'ls -la', timestamp: 20 },
  ];

  it('reports the prompt of the turn it is asked about', () => {
    expect(feedbackUserMessageOf(messages, 'u1')).toEqual({
      text: 'first prompt',
      timestamp: 10,
    });
  });

  it('uses a shell turn\u2019s command as its prompt', () => {
    expect(feedbackUserMessageOf(messages, 's1')).toEqual({
      text: 'ls -la',
      timestamp: 20,
    });
  });

  it('reports an unknown prompt rather than guessing one', () => {
    expect(feedbackUserMessageOf(messages, 'missing')).toEqual({ text: '' });
    expect(feedbackUserMessageOf(messages, 'a1')).toEqual({ text: '' });
  });
});

describe('notifyAssistantFeedback', () => {
  const info = {
    rating: 'up' as const,
    promptId: 'prompt-1',
    sessionId: 'session-1',
    userMessage: { text: 'hello', timestamp: 42 },
  };

  it('hands the mark to the host', () => {
    const handler = vi.fn();
    notifyAssistantFeedback(handler, info);
    expect(handler).toHaveBeenCalledWith(info);
  });

  it('does nothing without a handler', () => {
    expect(() => notifyAssistantFeedback(undefined, info)).not.toThrow();
  });

  it('swallows a throwing handler: the mark is already made', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() =>
      notifyAssistantFeedback(() => {
        throw new Error('host blew up');
      }, info),
    ).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});
