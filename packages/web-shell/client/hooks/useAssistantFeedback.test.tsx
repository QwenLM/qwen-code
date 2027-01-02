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
  renderTurn(sessionId, turnId, onHostRate);
}

function renderTurn(
  sessionId: string,
  turnId: string,
  onHostRate?: (call: HostCall) => void,
): void {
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
  act(() => {
    root.render(
      <I18nProvider language="en">
        <section data-pane="first">
          <Transcript sessionId={firstSession} turnId="turn-a" />
        </section>
        <section data-pane="second">
          <Transcript sessionId={secondSession} turnId="turn-b" />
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
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota exceeded');
  });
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
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('useAssistantFeedback through the answer footer', () => {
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

  it('only writes on a click and never retries a failed rating from another pane', () => {
    const setItem = failNextWrite();
    const add = vi.spyOn(window, 'addEventListener');
    mountPair('shared-session', 'shared-session');
    try {
      expect(setItem).not.toHaveBeenCalled();
      expect(add.mock.calls.some(([type]) => type === 'storage')).toBe(false);
      rateInPane('first', 'Satisfied');
      expect(isLitInPane('first', 'Satisfied')).toBe(true);
      expect(readAssistantFeedbackStore()).toEqual({});
      rateInPane('second', 'Not satisfied');
      expect(setItem).toHaveBeenCalledTimes(2);
      expect(readAssistantFeedbackStore()).toEqual({
        'shared-session': { 'turn-b': 'down' },
      });
    } finally {
      unmount();
    }
  });

  it('notifies the host about a failed click without replaying it on another turn', () => {
    const calls: HostCall[] = [];
    writeAssistantFeedbackStore({ 'session-1': { 'turn-1': 'up' } });
    mount('session-1', (call) => calls.push(call));
    try {
      failNextWrite();
      act(() => button('Not satisfied')?.click());
      expect(isLit('Not satisfied')).toBe(true);
      expect(calls).toEqual([{ rating: 'down', previousRating: 'up' }]);

      writeAssistantFeedbackStore({});
      writeAssistantFeedbackStore({ 'session-1': { 'turn-1': 'up' } });
      renderTurn('session-1', 'turn-2');
      act(() => button('Satisfied')?.click());
      expect(readAssistantFeedbackStore()).toEqual({
        'session-1': { 'turn-1': 'up', 'turn-2': 'up' },
      });
    } finally {
      unmount();
    }
  });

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

  it('keeps both marks in the pane when storage cannot be read', () => {
    writeAssistantFeedbackStore({ 'session-0': { 'turn-a': 'up' } });
    mount('session-0', undefined, 'turn-b');
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const set = vi.spyOn(Storage.prototype, 'setItem');
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('unavailable');
      });
      act(() => button('Not satisfied')?.click());
      expect(isLit('Not satisfied')).toBe(true);
      renderTurn('session-0', 'turn-a');
      expect(isLit('Satisfied')).toBe(true);
      expect(set).not.toHaveBeenCalled();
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
      renderTurn('session-0', 'turn-b');
      act(() => button('Not satisfied')?.click());
      renderTurn('session-0', 'turn-a');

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
});
