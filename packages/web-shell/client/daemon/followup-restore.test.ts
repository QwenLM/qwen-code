// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonMessage } from '../adapters/messageTypes';
import type { DaemonPromptSettledEvent } from './session/types';
import {
  clearSidechannelFollowupSuggestion,
  followupGroup,
  followupOwner,
  invalidateFollowupOnPrompt,
  publishSidechannelFollowupSuggestion,
  rememberGroup,
} from './followupSidechannel';
import { useDaemonFollowupSuggestion } from './useDaemonFollowupSuggestion';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const connection = {
  sessionId: 's',
  followupScope: '',
  catchingUp: false,
  loadingTranscript: false,
  status: 'connected',
};
const store = { subscribe: () => () => {}, getSnapshot: () => ({}) };
let settle: (event: DaemonPromptSettledEvent) => void;
vi.mock('./session/DaemonSessionProvider.js', () => ({
  useDaemonConnection: () => connection,
  useDaemonTranscriptStore: () => store,
  useDaemonPromptSettled: (listener: typeof settle) => {
    settle = listener;
  },
}));
const completed = {
  sessionId: 's',
  promptId: 'p',
  outcome: 'completed',
  stopReason: 'end_turn',
} as const;
const user = {
  role: 'user',
  id: 'u',
  promptId: 'p',
  content: 'Question',
} as const;
const answer = { role: 'assistant', id: 'a', content: 'Answer' } as const;
const owner = followupOwner('host', 'credential', 'workspace', 's');
const suggestions = ['One', 'Two'];
let root: Root;
let result: ReturnType<typeof useDaemonFollowupSuggestion>;
function Host({ messages }: { messages: DaemonMessage[] }) {
  result = useDaemonFollowupSuggestion({ messages });
  return null;
}
function render(messages: DaemonMessage[] = [user, answer]) {
  act(() => root.render(createElement(Host, { messages })));
}
function push(replay = false, promptId = 'p') {
  act(() =>
    publishSidechannelFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 'history',
        daemonPromptId: promptId,
        suggestion: '',
        suggestions,
      },
      replay,
      connection.followupScope,
    ),
  );
}
function live() {
  render([user, { ...answer, promptId: 'p' }]);
  act(() => settle(completed));
  push();
  expect(result.followupSuggestions).toEqual(suggestions);
}
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  Object.assign(connection, {
    followupScope: owner,
    catchingUp: false,
    loadingTranscript: false,
  });
});
afterEach(() => {
  act(() => root.unmount());
  clearSidechannelFollowupSuggestion();
  vi.useRealTimers();
});

it('requires live success, not replay or failure, even with a ranked frame', () => {
  render([user, { ...answer, promptId: 'p' }]);
  push(true);
  act(() => settle({ ...completed, replay: true }));
  push();
  expect(result.followupSuggestions).toEqual([]);
  act(() => settle({ ...completed, outcome: 'failed' }));
  push();
  expect(result.followupSuggestions).toEqual([]);
  expect(followupGroup(owner)).toBeUndefined();
});

it('isolates identical session and turn IDs and verifies history before display', () => {
  live();
  for (const other of [
    followupOwner('host', 'credential', 'other', 's'),
    followupOwner('remote', 'credential', 'workspace', 's'),
    followupOwner('host', 'other', 'workspace', 's'),
  ]) {
    connection.followupScope = other;
    render();
    expect(result.followupSuggestions).toEqual([]);
    act(() => result.clear());
  }
  connection.followupScope = owner;
  connection.loadingTranscript = true;
  render();
  expect(result.followupSuggestions).toEqual([]);
  connection.loadingTranscript = false;
  connection.catchingUp = true;
  render();
  expect(result.followupSuggestions).toEqual([]);
  connection.catchingUp = false;
  render();
  expect(result.followupSuggestions).toEqual(suggestions);
  render([answer]);
  expect(result.followupSuggestions).toEqual([]);
  render([user, { ...answer, content: 'Edited' }]);
  expect(result.followupSuggestions).toEqual([]);
  render([user, { ...answer, promptId: 'other' }]);
  expect(result.followupSuggestions).toEqual([]);
});

it('ignores background settlements and notifications; new foreground prevents late delivery', () => {
  live();
  act(() => settle({ ...completed, promptId: 'bg' }));
  render([
    user,
    answer,
    { ...user, source: 'background_notification', promptId: 'bg' },
  ]);
  expect(result.followupSuggestions).toEqual(suggestions);
  render([user, answer, { ...user, promptId: 'next' }]);
  push();
  act(() => settle(completed));
  expect(result.followupSuggestions).toEqual([]);
  render([{ ...user, promptId: 'next' }, answer]);
  expect(result.followupSuggestions).toEqual([]);
});

it('clears on matching failure and ignores delayed frames', () => {
  live();
  act(() => settle({ ...completed, outcome: 'failed', replay: true }));
  push();
  expect(result.followupSuggestions).toEqual([]);
  expect(followupGroup(owner)).toBeUndefined();
});

it.each(['ignored', 'used'])(
  'does not restore %s suggestions after replay',
  async (action) => {
    live();
    render();
    if (action === 'used') {
      await act(async () => result.onFireFollowup('One', () => false));
      expect(result.followupSuggestions).toEqual(suggestions);
      act(() => result.onFireFollowup('One', () => true));
    } else act(() => result.clear());
    push();
    act(() => settle({ ...completed, replay: true }));
    render();
    expect(result.followupSuggestions).toEqual([]);
    expect(followupGroup(owner)).toBeUndefined();
  },
);

it('invalidates on a new remote prompt but not its predecessor or background frames', () => {
  live();
  const frame = {
    type: 'user.text.delta',
    text: 'question',
    promptId: 'p',
  } as const;
  act(() =>
    invalidateFollowupOnPrompt(owner, [
      frame,
      { ...frame, promptId: 'bg', meta: { source: 'background_notification' } },
    ]),
  );
  expect(result.followupSuggestions).toEqual(suggestions);
  act(() =>
    invalidateFollowupOnPrompt(owner, [{ ...frame, promptId: 'next' }]),
  );
  expect(followupGroup(owner)).toBeUndefined();
  expect(result.followupSuggestions).toEqual([]);
});

it('bounds cache by count, text size and age', () => {
  vi.useFakeTimers();
  for (let i = 0; i < 65; i++)
    rememberGroup(String(i), 'p', 'digest', suggestions);
  expect(followupGroup('0')).toBeUndefined();
  expect(followupGroup('1')?.suggestions).toEqual(suggestions);
  rememberGroup(owner, 'p', 'digest', ['x'.repeat(4097)]);
  expect(followupGroup(owner)).toBeUndefined();
  vi.advanceTimersByTime(1800000);
  expect(followupGroup('64')).toBeUndefined();
});
