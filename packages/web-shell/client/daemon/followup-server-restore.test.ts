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
  followupOwner,
  getRestoredFollowupSuggestion,
  invalidateFollowupOnPrompt,
  publishRestoredFollowupSuggestion,
  rememberGroup,
} from './followupSidechannel';
import { useDaemonFollowupSuggestion } from './useDaemonFollowupSuggestion';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const connection = {
  sessionId: 's',
  followupScope: '',
  catchingUp: false,
  loadingTranscript: false,
  localPrompt: false,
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

const owner = followupOwner('host', 'token', 'workspace', 's');
const userTurn1: DaemonMessage = {
  role: 'user',
  id: 'u1',
  promptId: 'p1',
  content: 'First question',
};
const answerTurn1: DaemonMessage = {
  role: 'assistant',
  id: 'a1',
  promptId: 'p1',
  content: 'First answer',
};
const userTurn2: DaemonMessage = {
  role: 'user',
  id: 'u2',
  promptId: 'p2',
  content: 'Second question',
};
const answerTurn2: DaemonMessage = {
  role: 'assistant',
  id: 'a2',
  promptId: 'p2',
  content: 'Second answer',
};

let root: Root;
let result: ReturnType<typeof useDaemonFollowupSuggestion>;

function Host({ messages }: { messages: DaemonMessage[] }) {
  result = useDaemonFollowupSuggestion({ messages });
  return null;
}

function render(messages: DaemonMessage[]) {
  act(() => root.render(createElement(Host, { messages })));
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
  Object.assign(connection, {
    sessionId: 's',
    followupScope: owner,
    catchingUp: false,
    loadingTranscript: false,
    localPrompt: false,
    status: 'connected',
  });
});

afterEach(() => {
  act(() => root.unmount());
  clearSidechannelFollowupSuggestion();
  vi.useRealTimers();
});

it('restores server-persisted multi-chip suggestions on cold load without a live turn event', () => {
  render([userTurn1, answerTurn1]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'p1',
        suggestion: '',
        suggestions: ['Run unit tests', 'Push branch'],
      },
      owner,
    );
  });

  expect(result.followupSuggestions).toEqual(['Run unit tests', 'Push branch']);

  const submitted: string[] = [];
  act(() => {
    result.onFireFollowup('Run unit tests', (text) => {
      submitted.push(text);
    });
  });
  expect(submitted).toEqual(['Run unit tests']);
  expect(result.followupSuggestions).toEqual([]);
  expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
});

it('clears server-restored chips together with ghost state on a newer foreground prompt', () => {
  render([userTurn1, answerTurn1]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'p1',
        suggestion: '',
        suggestions: ['Run unit tests', 'Push branch'],
      },
      owner,
    );
  });
  expect(result.followupSuggestions).toEqual(['Run unit tests', 'Push branch']);

  act(() => {
    invalidateFollowupOnPrompt(owner, [
      {
        type: 'user.text.delta',
        promptId: 'p2',
        delta: 'New foreground prompt',
        meta: { source: 'user' },
      } as never,
    ]);
  });
  expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
  expect(result.followupSuggestions).toEqual([]);
});

it('hides server-restored chips when the loaded transcript has advanced past daemonPromptId', () => {
  render([userTurn1, answerTurn1, userTurn2, answerTurn2]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'p1',
        suggestion: '',
        suggestions: ['Stale suggestion'],
      },
      owner,
    );
  });

  expect(result.followupSuggestions).toEqual([]);
});

it('restores single inline ghost text on cold load and clears on newer foreground prompt', () => {
  vi.useFakeTimers();
  render([userTurn1, answerTurn1]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'p1',
        suggestion: 'Run the build',
        suggestions: [],
      },
      owner,
    );
  });
  act(() => {
    vi.advanceTimersByTime(400);
  });

  expect(result.followupState.isVisible).toBe(true);
  expect(result.followupState.suggestion).toBe('Run the build');

  act(() => {
    invalidateFollowupOnPrompt(owner, [
      {
        type: 'user.text.delta',
        promptId: 'p2',
        delta: 'New foreground prompt',
        meta: { source: 'user' },
      } as never,
    ]);
  });
  expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
  expect(result.followupState.isVisible).toBe(false);
});

it('clears a restored ghost without daemonPromptId on a newer foreground prompt', () => {
  vi.useFakeTimers();
  render([userTurn1, answerTurn1]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        suggestion: 'Run the build',
      },
      owner,
    );
  });
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(result.followupState.isVisible).toBe(true);

  act(() => {
    invalidateFollowupOnPrompt(owner, [
      {
        type: 'user.text.delta',
        promptId: 'p2',
        delta: 'New foreground prompt',
        meta: { source: 'user' },
      } as never,
    ]);
  });
  expect(result.followupState.isVisible).toBe(false);
});

it('lets a newer authoritative server-restored turn override a stale sessionStorage group', () => {
  rememberGroup(owner, 'p1', 'old-digest', ['Old chip']);
  render([userTurn1, answerTurn1, userTurn2, answerTurn2]);
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########2',
        daemonPromptId: 'p2',
        suggestion: '',
        suggestions: ['Fresh chip for turn 2'],
      },
      owner,
    );
  });

  expect(result.followupSuggestions).toEqual(['Fresh chip for turn 2']);
});

function publishRestoredChips(): void {
  act(() => {
    publishRestoredFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 's########1',
        daemonPromptId: 'p1',
        suggestion: '',
        suggestions: ['Run unit tests', 'Push branch'],
      },
      owner,
    );
  });
  expect(result.followupSuggestions).toEqual(['Run unit tests', 'Push branch']);
}

it.each([
  { outcome: 'cancelled', stopReason: 'cancelled' },
  { outcome: 'completed', stopReason: 'max_tokens' },
] as const)(
  'clears server-restored chips when their own turn settles as $outcome/$stopReason',
  ({ outcome, stopReason }) => {
    render([userTurn1, answerTurn1]);
    publishRestoredChips();

    act(() => settle({ sessionId: 's', promptId: 'p0', outcome, stopReason }));
    expect(result.followupSuggestions).toEqual([
      'Run unit tests',
      'Push branch',
    ]);

    act(() => settle({ sessionId: 's', promptId: 'p1', outcome, stopReason }));
    expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
    expect(result.followupSuggestions).toEqual([]);
  },
);

it('keeps server-restored chips when a newer completed turn has no settled answer yet', () => {
  render([userTurn1, answerTurn1]);
  publishRestoredChips();

  act(() =>
    settle({
      sessionId: 's',
      promptId: 'p2',
      outcome: 'completed',
      stopReason: 'end_turn',
    }),
  );
  expect(result.followupSuggestions).toEqual(['Run unit tests', 'Push branch']);
});
