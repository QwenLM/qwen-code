// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellAssistantFeedbackRating } from '../customization';
import { AssistantMessage } from '../components/messages/AssistantMessage';
import { I18nProvider } from '../i18n';
import {
  ASSISTANT_FEEDBACK_STORAGE_KEY,
  MAX_ASSISTANT_FEEDBACK_SESSIONS,
  readAssistantFeedbackStore,
  resetAssistantFeedbackCacheForTests,
  writeAssistantFeedbackStore,
  type AssistantFeedbackStore,
} from '../utils/assistantFeedback';
import { useAssistantFeedback } from './useAssistantFeedback';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TURN_ID = 'turn-1';

let root: Root;
let container: HTMLDivElement;

interface HostCall {
  rating: WebShellAssistantFeedbackRating | null;
  previousRating?: WebShellAssistantFeedbackRating;
}

/**
 * Mirrors the wiring in MessageList + MessageItem: the hook owns the mark, the
 * message reports the click, and the host is told afterwards.
 */
function Transcript({
  sessionId,
  turnId = TURN_ID,
  onHostRate,
}: {
  sessionId: string;
  turnId?: string;
  onHostRate?: (call: HostCall) => void;
}) {
  const { ratings, rate, ratingForTurn } = useAssistantFeedback(sessionId);
  return (
    <AssistantMessage
      content="answer"
      showFooterActions
      showAssistantFeedback
      assistantFeedbackRating={ratings[turnId]}
      onAssistantFeedbackRate={(rating) => {
        const previousRating = ratingForTurn(turnId);
        rate(turnId, rating);
        onHostRate?.({ rating, previousRating });
      }}
    />
  );
}

function mount(
  sessionId = 'session-1',
  onHostRate?: (call: HostCall) => void,
  turnId = TURN_ID,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <Transcript
          sessionId={sessionId}
          turnId={turnId}
          onHostRate={onHostRate}
        />
      </I18nProvider>,
    );
  });
}

function unmount(): void {
  act(() => root.unmount());
  container.remove();
}

function atCapacity(
  first: AssistantFeedbackStore = {},
): AssistantFeedbackStore {
  const store = { ...first };
  for (
    let i = Object.keys(store).length;
    i < MAX_ASSISTANT_FEEDBACK_SESSIONS;
    i++
  ) {
    store[`session-${i}`] = { 'turn-1': 'up' };
  }
  return store;
}

function mountPair(firstSession: string, secondSession: string): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  renderPairTurns('turn-a', 'turn-b', firstSession, secondSession);
}

function renderPairTurns(
  firstTurn: string,
  secondTurn: string,
  firstSession = 'shared-session',
  secondSession = 'shared-session',
): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <section data-pane="first">
          <Transcript sessionId={firstSession} turnId={firstTurn} />
        </section>
        <section data-pane="second">
          <Transcript sessionId={secondSession} turnId={secondTurn} />
        </section>
      </I18nProvider>,
    );
  });
}

function rateInPane(pane: 'first' | 'second', label: string): void {
  const control = container.querySelector<HTMLButtonElement>(
    `[data-pane="${pane}"] button[aria-label="${label}"]`,
  );
  expect(control).not.toBeNull();
  act(() => control!.click());
}

function failNextWrite() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota exceeded');
  });
}

function writeFromAnotherTab(store: AssistantFeedbackStore | null) {
  const key = ASSISTANT_FEEDBACK_STORAGE_KEY;
  const oldValue = localStorage.getItem(key);
  if (store === null) localStorage.clear();
  else localStorage.setItem(key, JSON.stringify({ v: 1, ...store }));
  window.dispatchEvent(
    new StorageEvent('storage', {
      storageArea: localStorage,
      key: store === null ? null : key,
      oldValue: store === null ? null : oldValue,
      newValue: localStorage.getItem(key),
    }),
  );
}

const button = (title: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${title}"]`);
const isLit = (title: string) =>
  button(title)?.getAttribute('aria-pressed') === 'true';
const isLitInPane = (pane: 'first' | 'second', title: string) =>
  container
    .querySelector(`[data-pane="${pane}"] button[aria-label="${title}"]`)
    ?.getAttribute('aria-pressed') === 'true';

beforeEach(() => {
  window.localStorage.clear();
  resetAssistantFeedbackCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('useAssistantFeedback through the answer footer', () => {
  it('removes its storage listener when the last transcript unmounts', () => {
    function Pane() {
      useAssistantFeedback('session');
      return null;
    }
    const add = vi.spyOn(window, 'addEventListener');
    const pane = createRoot(document.createElement('div'));
    const sibling = createRoot(document.createElement('div'));
    act(() => {
      pane.render(<Pane />);
      sibling.render(<Pane />);
    });
    const registration = add.mock.calls.find(([type]) => type === 'storage');
    const remove = vi.spyOn(window, 'removeEventListener');
    act(() => pane.unmount());
    try {
      expect(registration).toBeDefined();
      expect(remove).not.toHaveBeenCalledWith('storage', registration?.[1]);
    } finally {
      act(() => sibling.unmount());
    }
    expect(remove).toHaveBeenCalledWith('storage', registration?.[1]);
  });

  it('marks the answer immediately, without a host handler', () => {
    mount();
    act(() => button('Satisfied')?.click());
    expect(isLit('Satisfied')).toBe(true);
    expect(isLit('Not satisfied')).toBe(false);
    unmount();
  });

  it('tells the host, and switches without clearing first', () => {
    const calls: HostCall[] = [];
    mount('session-1', (call) => calls.push(call));
    act(() => button('Satisfied')?.click());
    expect(calls).toEqual([{ rating: 'up', previousRating: undefined }]);
    act(() => button('Not satisfied')?.click());
    expect(calls).toEqual([
      { rating: 'up', previousRating: undefined },
      { rating: 'down', previousRating: 'up' },
    ]);
    expect(isLit('Not satisfied')).toBe(true);
    unmount();
  });

  it('clears the mark when the lit icon is clicked again', () => {
    const calls: HostCall[] = [];
    mount('session-1', (call) => calls.push(call));
    act(() => button('Satisfied')?.click());
    act(() => button('Satisfied')?.click());
    expect(isLit('Satisfied')).toBe(false);
    expect(calls[1]).toEqual({ rating: null, previousRating: 'up' });
    expect(
      window.localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY),
    ).not.toContain(TURN_ID);
    unmount();
  });

  it('restores the mark after a reload', () => {
    mount();
    act(() => button('Not satisfied')?.click());
    unmount();

    mount();
    expect(isLit('Not satisfied')).toBe(true);
    unmount();
  });

  it('keeps marks per session', () => {
    mount('session-1');
    act(() => button('Satisfied')?.click());
    unmount();

    mount('session-2');
    expect(isLit('Satisfied')).toBe(false);
    unmount();
  });

  it('preserves both sessions when two mounted transcripts save feedback', () => {
    mountPair('session-a', 'session-b');
    try {
      rateInPane('first', 'Satisfied');
      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'session-a': { 'turn-a': 'up' },
        'session-b': { 'turn-b': 'down' },
      });
    } finally {
      unmount();
    }
  });

  it('preserves distinct turns rated by two views of the same session', () => {
    mountPair('shared-session', 'shared-session');
    try {
      rateInPane('first', 'Satisfied');
      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-a': 'up', 'turn-b': 'down' },
      });
    } finally {
      unmount();
    }
  });

  it('does not restore a cleared rating when another mounted transcript saves', () => {
    writeAssistantFeedbackStore({
      'session-a': { 'turn-a': 'up' },
      'session-b': { 'turn-b': 'down' },
    });
    mountPair('session-a', 'session-b');
    try {
      rateInPane('first', 'Satisfied');
      rateInPane('second', 'Satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'session-b': { 'turn-b': 'up' },
      });
    } finally {
      unmount();
    }
  });

  it('does not restore the last cleared rating in a shared session', () => {
    writeAssistantFeedbackStore({
      'shared-session': { 'turn-a': 'up' },
    });
    mountPair('shared-session', 'shared-session');
    try {
      rateInPane('first', 'Satisfied');
      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-b': 'down' },
      });
    } finally {
      unmount();
    }
  });

  it('does not restore a clear after the session was pruned and refilled', () => {
    const stored = atCapacity({
      'shared-session': { 'turn-a': 'up' },
    });
    writeAssistantFeedbackStore(stored);
    mountPair('shared-session', 'shared-session');
    try {
      writeAssistantFeedbackStore({
        ...stored,
        [`session-${MAX_ASSISTANT_FEEDBACK_SESSIONS}`]: { 'turn-1': 'up' },
      });
      expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();
      rateInPane('first', 'Satisfied');
      writeAssistantFeedbackStore({
        ...readAssistantFeedbackStore(),
        'session-third': { 'turn-c': 'up' },
      });
      expect(Object.keys(readAssistantFeedbackStore())).toHaveLength(
        MAX_ASSISTANT_FEEDBACK_SESSIONS,
      );

      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-b': 'down',
      });
    } finally {
      unmount();
    }
  });

  it('does not overwrite a newer rating with a queued retry', () => {
    mountPair('shared-session', 'shared-session');
    try {
      failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(isLitInPane('first', 'Satisfied')).toBe(true);
      renderPairTurns('turn-a', 'turn-a');
      rateInPane('second', 'Not satisfied');
      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-a': 'down' },
      });

      renderPairTurns('turn-c', 'turn-b');
      rateInPane('first', 'Satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-a': 'down', 'turn-c': 'up' },
      });
    } finally {
      unmount();
    }
  });

  it('does not restore a pruned rating when clearing it fails to write', () => {
    const stored = atCapacity({
      'shared-session': { 'turn-a': 'up' },
    });
    writeAssistantFeedbackStore(stored);
    mountPair('shared-session', 'shared-session');
    try {
      writeAssistantFeedbackStore({
        ...stored,
        'session-10': { 'turn-1': 'up' },
      });
      const write = failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(write).toHaveBeenCalledOnce();

      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-b': 'down',
      });
    } finally {
      unmount();
    }
  });

  it('only retries a clear against the mark the pane displayed before eviction', () => {
    writeAssistantFeedbackStore(
      atCapacity({ 'shared-session': { 'turn-a': 'up', 'turn-b': 'up' } }),
    );
    mountPair('shared-session', 'shared-session');
    try {
      writeFromAnotherTab(atCapacity());
      failNextWrite();
      rateInPane('first', 'Satisfied');
      rateInPane('second', 'Satisfied');
      writeFromAnotherTab({
        'shared-session': { 'turn-a': 'down', 'turn-b': 'up', other: 'up' },
      });
      renderPairTurns('turn-c', 'turn-b');
      rateInPane('first', 'Satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-a': 'down',
        other: 'up',
        'turn-c': 'up',
      });
    } finally {
      unmount();
    }
  });

  it('keeps a failed clear cleared when another pane restores the session', () => {
    const stored = atCapacity({
      'shared-session': { 'turn-a': 'up', 'turn-b': 'down' },
    });
    writeAssistantFeedbackStore(stored);
    mountPair('shared-session', 'shared-session');
    try {
      writeAssistantFeedbackStore({
        ...stored,
        'session-10': { 'turn-1': 'up' },
      });
      expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();
      // Fail at the storage boundary so the retry path still runs.
      const setItem = failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(setItem).toHaveBeenCalledOnce();

      renderPairTurns('turn-a', 'turn-c');
      rateInPane('second', 'Satisfied');
      renderPairTurns('turn-d', 'turn-c');
      rateInPane('first', 'Not satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-c': 'up',
        'turn-d': 'down',
      });
    } finally {
      unmount();
    }
  });

  it.each([null, 'corrupt', '{"v":1}', '{"v":2}'])(
    'retries a first mark over storage %s from a sibling pane',
    (raw) => {
      mountPair('shared-session', 'shared-session');
      try {
        failNextWrite();
        rateInPane('first', 'Satisfied');
        if (raw !== null)
          window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, raw);
        rateInPane('second', 'Not satisfied');
        expect(readAssistantFeedbackStore()['shared-session']).toEqual({
          'turn-a': 'up',
          'turn-b': 'down',
        });
      } finally {
        unmount();
      }
    },
  );

  it.each([
    [
      { z: 'down', t: 'up' },
      { z: 'down', t: 'up', 'turn-a': 'up' },
    ],
    [{ t: 'up' }, { t: 'up', 'turn-a': 'up' }],
    [{ 'turn-a': 'down' }, { 'turn-a': 'down' }],
  ])(
    'merges a failed mark with later edits from another tab %j',
    (latest, expected) => {
      writeAssistantFeedbackStore({ 'shared-session': { z: 'up' } });
      mountPair('shared-session', 'shared-session');
      try {
        failNextWrite();
        rateInPane('first', 'Satisfied');
        window.localStorage.setItem(
          ASSISTANT_FEEDBACK_STORAGE_KEY,
          JSON.stringify({ v: 1, 'shared-session': latest }),
        );
        rateInPane('second', 'Not satisfied');
        expect(readAssistantFeedbackStore()['shared-session']).toEqual({
          ...expected,
          'turn-b': 'down',
        });
      } finally {
        unmount();
      }
    },
  );

  it('keeps the last choice when two panes both fail to save the same turn', () => {
    mountPair('shared-session', 'shared-session');
    try {
      renderPairTurns('shared', 'shared');
      rateInPane('first', 'Satisfied');
      failNextWrite();
      rateInPane('first', 'Not satisfied');
      failNextWrite();
      rateInPane('second', 'Satisfied');
      renderPairTurns('turn-c', 'shared');
      rateInPane('first', 'Satisfied');
      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        shared: 'up',
        'turn-c': 'up',
      });
    } finally {
      unmount();
    }
  });

  it.each([true, false])(
    'honors a remote clear even after eviction and an unrelated refill (failed write: %s)',
    (failed) => {
      const store = atCapacity({ 'shared-session': { old: 'up' } });
      writeAssistantFeedbackStore(store);
      mountPair('shared-session', 'shared-session');
      try {
        if (failed) {
          failNextWrite();
          rateInPane('first', 'Not satisfied');
        }
        writeAssistantFeedbackStore({ ...store, extra: { turn: 'up' } });
        expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();
        writeFromAnotherTab(null);
        writeFromAnotherTab({ unrelated: { turn: 'down' } });
        renderPairTurns('turn-c', 'turn-b');
        rateInPane('first', 'Satisfied');
        expect(readAssistantFeedbackStore()).toEqual({
          unrelated: { turn: 'down' },
          'shared-session': { 'turn-c': 'up' },
        });
      } finally {
        unmount();
      }
    },
  );

  it.each(['clear', 'remove'])(
    'does not replay a failed mark saved by a sibling after remote %s',
    (action) => {
      mountPair('shared-session', 'shared-session');
      try {
        failNextWrite();
        rateInPane('first', 'Not satisfied');
        rateInPane('second', 'Satisfied');
        expect(readAssistantFeedbackStore()['shared-session']).toEqual({
          'turn-a': 'down',
          'turn-b': 'up',
        });
        const remaining =
          action === 'clear' ? null : { 'turn-b': 'up' as const };
        writeFromAnotherTab(remaining && { 'shared-session': remaining });
        renderPairTurns('turn-c', 'turn-b');
        rateInPane('first', 'Satisfied');
        expect(readAssistantFeedbackStore()['shared-session']).toEqual({
          ...remaining,
          'turn-c': 'up',
        });
      } finally {
        unmount();
      }
    },
  );

  it('does not reinsert marks evicted by another tab while the pane is mounted', () => {
    writeAssistantFeedbackStore(atCapacity({ shared: { old: 'up' } }));
    mountPair('shared', 'other');
    try {
      writeFromAnotherTab(atCapacity());
      rateInPane('first', 'Not satisfied');
      expect(readAssistantFeedbackStore()['shared']).toEqual({
        'turn-a': 'down',
      });
    } finally {
      unmount();
    }
  });

  it('does not resurrect a remote refill removed before the next click', () => {
    writeAssistantFeedbackStore({
      'shared-session': { old: 'up' },
      ...atCapacity(),
    });
    mountPair('shared-session', 'shared-session');
    try {
      writeFromAnotherTab({ 'shared-session': { replacement: 'up' } });
      writeFromAnotherTab({ other: { keep: 'down' } });
      rateInPane('first', 'Satisfied');
      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-a': 'up',
      });
    } finally {
      unmount();
    }
  });

  it.each(['first', 'second'] as const)(
    'retires a failed mark after another tab clears and restores it before the %s pane writes',
    (pane) => {
      writeAssistantFeedbackStore({
        'shared-session': { 'turn-a': 'up', keep: 'down' },
      });
      mountPair('shared-session', 'shared-session');
      try {
        failNextWrite();
        rateInPane('first', 'Not satisfied');
        writeFromAnotherTab({ 'shared-session': { keep: 'down' } });
        writeFromAnotherTab({
          'shared-session': { keep: 'down', 'turn-a': 'up' },
        });
        renderPairTurns('turn-c', 'turn-b');
        rateInPane(pane, 'Satisfied');
        expect(readAssistantFeedbackStore()['shared-session']?.['turn-a']).toBe(
          'up',
        );
      } finally {
        unmount();
      }
    },
  );

  it('adopts the merged store on a failed write instead of the stale pane copy', () => {
    const calls: HostCall[] = [];
    const renderPanes = (secondTurn: string) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <section data-pane="first">
              <Transcript sessionId="shared-session" turnId="turn-a" />
            </section>
            <section data-pane="second">
              <Transcript
                sessionId="shared-session"
                turnId={secondTurn}
                onHostRate={(call) => calls.push(call)}
              />
            </section>
          </I18nProvider>,
        );
      });
    writeAssistantFeedbackStore({ 'shared-session': { 'turn-a': 'up' } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderPanes('turn-b');
    try {
      rateInPane('first', 'Satisfied');
      expect(readAssistantFeedbackStore()).toEqual({});
      failNextWrite();
      rateInPane('second', 'Not satisfied');
      renderPanes('turn-a');
      expect(isLitInPane('second', 'Satisfied')).toBe(false);
      rateInPane('second', 'Satisfied');
      expect(calls[calls.length - 1]).toEqual({
        rating: 'up',
        previousRating: undefined,
      });
    } finally {
      unmount();
    }
  });

  it('keeps a failed clear of an on-disk session cleared when a sibling writes', () => {
    writeAssistantFeedbackStore({
      'shared-session': { 'turn-a': 'up' },
    });
    mountPair('shared-session', 'shared-session');
    try {
      // No cap pressure: the session stays on disk through the failed clear.
      const setItem = failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(setItem).toHaveBeenCalledOnce();

      rateInPane('second', 'Not satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-b': 'down',
      });
    } finally {
      unmount();
    }
  });

  it('retires a failed edit when a sibling clears the last rating', () => {
    writeAssistantFeedbackStore({ other: { turn: 'up' } });
    mountPair('shared-session', 'shared-session');
    try {
      failNextWrite();
      rateInPane('first', 'Not satisfied');
      rateInPane('second', 'Not satisfied');
      renderPairTurns('turn-a', 'turn-a');
      rateInPane('second', 'Not satisfied');
      renderPairTurns('turn-c', 'turn-b');
      rateInPane('second', 'Not satisfied');
      expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();
      rateInPane('first', 'Satisfied');
      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-c': 'up',
      });
    } finally {
      unmount();
    }
  });

  it('keeps a failed clear when an unrelated write evicts the session', () => {
    const stored = atCapacity({
      'shared-session': { 'turn-a': 'up' },
    });
    writeAssistantFeedbackStore(stored);
    mountPair('shared-session', 'shared-session');
    try {
      failNextWrite();
      rateInPane('first', 'Satisfied');
      writeAssistantFeedbackStore({
        ...readAssistantFeedbackStore(),
        other: { turn: 'up' },
      });
      expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();
      rateInPane('second', 'Satisfied');
      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-b': 'up',
      });
    } finally {
      unmount();
    }
  });

  it('does not retire a queued edit when a sibling restores an evicted session', () => {
    const stored = atCapacity({
      'shared-session': { 'turn-a': 'up' },
    });
    writeAssistantFeedbackStore(stored);
    mountPair('shared-session', 'shared-session');
    try {
      const setItem = failNextWrite();
      rateInPane('first', 'Not satisfied');
      expect(setItem).toHaveBeenCalledOnce();
      writeAssistantFeedbackStore({
        ...readAssistantFeedbackStore(),
        'session-10': { 'turn-1': 'up' },
      });
      expect(readAssistantFeedbackStore()['shared-session']).toBeUndefined();

      rateInPane('second', 'Satisfied');
      renderPairTurns('turn-c', 'turn-b');
      rateInPane('first', 'Satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-a': 'down',
        'turn-b': 'up',
        'turn-c': 'up',
      });
    } finally {
      unmount();
    }
  });

  it('retries a queued edit after its session ages out', () => {
    writeAssistantFeedbackStore({
      'shared-session': { 'turn-a': 'up' },
    });
    mountPair('shared-session', 'shared-session');
    try {
      const write = failNextWrite();
      rateInPane('first', 'Not satisfied');
      expect(write).toHaveBeenCalledOnce();
      const evicting = { ...readAssistantFeedbackStore(), ...atCapacity() };
      writeAssistantFeedbackStore(evicting);
      renderPairTurns('turn-c', 'turn-b');

      rateInPane('first', 'Satisfied');

      expect(readAssistantFeedbackStore()['shared-session']).toEqual({
        'turn-a': 'down',
        'turn-c': 'up',
      });
    } finally {
      unmount();
    }
  });

  it('retires a queued edit superseded by a rating round trip', () => {
    mountPair('shared-session', 'shared-session');
    try {
      const write = failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(write).toHaveBeenCalledOnce();
      renderPairTurns('turn-a', 'turn-a');
      rateInPane('second', 'Satisfied');
      rateInPane('second', 'Satisfied');
      expect(readAssistantFeedbackStore()).toEqual({});
      renderPairTurns('turn-c', 'turn-b');

      rateInPane('first', 'Satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-c': 'up' },
      });
    } finally {
      unmount();
    }
  });

  it("retries local edits after storage becomes writable without losing another pane's changes", () => {
    mountPair('session-a', 'session-a');
    try {
      const write = failNextWrite();
      rateInPane('first', 'Satisfied');
      expect(write).toHaveBeenCalledOnce();
      rateInPane('second', 'Not satisfied');

      renderPairTurns('turn-c', 'turn-b', 'session-a', 'session-a');
      rateInPane('first', 'Not satisfied');

      expect(readAssistantFeedbackStore()).toEqual({
        'session-a': {
          'turn-a': 'up',
          'turn-b': 'down',
          'turn-c': 'down',
        },
      });
    } finally {
      unmount();
    }
  });

  it('adopts the persisted store after a successful write', () => {
    writeAssistantFeedbackStore({ 'session-0': { 'turn-a': 'up' } });
    mount('session-0', undefined, 'turn-a');
    try {
      expect(isLit('Satisfied')).toBe(true);
      writeAssistantFeedbackStore({});
      act(() => {
        root.render(
          <I18nProvider language="en">
            <Transcript sessionId="session-0" turnId="turn-b" />
          </I18nProvider>,
        );
      });
      act(() => button('Not satisfied')?.click());
      act(() => {
        root.render(
          <I18nProvider language="en">
            <Transcript sessionId="session-0" turnId="turn-a" />
          </I18nProvider>,
        );
      });

      expect(isLit('Satisfied')).toBe(false);
      expect(readAssistantFeedbackStore()).toEqual({
        'session-0': { 'turn-b': 'down' },
      });
    } finally {
      unmount();
    }
  });

  it('starts fresh after storage ages a mounted session out', () => {
    const stored = atCapacity();
    stored['session-0'] = {
      'turn-1': 'up',
      'turn-2': 'up',
      'turn-3': 'up',
    };
    writeAssistantFeedbackStore(stored);
    mount('session-0', undefined, 'turn-4');
    try {
      writeAssistantFeedbackStore({
        ...stored,
        'session-10': { 'turn-1': 'up' },
        'session-11': { 'turn-1': 'up' },
      });
      expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();

      act(() => button('Satisfied')?.click());

      const persisted = readAssistantFeedbackStore();
      expect(persisted['session-0']).toEqual({
        'turn-4': 'up',
      });
      expect(Object.keys(persisted)).toHaveLength(
        MAX_ASSISTANT_FEEDBACK_SESSIONS,
      );
    } finally {
      unmount();
    }
  });

  it('discards both the mount snapshot and subsequent evicted marks', () => {
    const stored = atCapacity({
      'session-0': { 'turn-1': 'up', 'turn-2': 'up' },
    });
    writeAssistantFeedbackStore(stored);
    mount('session-0', undefined, 'turn-4');
    try {
      writeAssistantFeedbackStore({
        ...stored,
        'session-0': { 'turn-1': 'down', 'turn-3': 'up' },
        'session-10': { 'turn-1': 'up' },
      });
      expect(readAssistantFeedbackStore()['session-0']).toBeUndefined();

      act(() => button('Satisfied')?.click());

      expect(readAssistantFeedbackStore()['session-0']).toEqual({
        'turn-4': 'up',
      });
    } finally {
      unmount();
    }
  });
});
