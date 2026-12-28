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
  getRestoredFollowupSuggestion,
  getSidechannelFollowupSuggestion,
  ignoreSidechannelFollowupSuggestion,
  invalidateFollowupOnPrompt,
  publishRestoredFollowupSuggestion,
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
const store = {
  subscribe: () => () => {},
  getSnapshot: () => ({}),
  clearFollowupSuggestion: vi.fn(),
};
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
let touch = false;
function Host({ messages }: { messages: DaemonMessage[] }) {
  result = useDaemonFollowupSuggestion({ messages, isTouch: touch });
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
  touch = false;
  store.clearFollowupSuggestion.mockClear();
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

it('dismisses a server-restored chip group without reviving or republishing it', () => {
  const restored = {
    sessionId: 's',
    promptId: 'history',
    daemonPromptId: 'p',
    suggestion: '',
    suggestions,
  };
  render();
  act(() => publishRestoredFollowupSuggestion(restored, owner));
  expect(result.followupSuggestions).toEqual(suggestions);

  act(() => result.onDismissFollowup());
  expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
  expect(result.followupSuggestions).toEqual([]);

  act(() => publishRestoredFollowupSuggestion(restored, owner));
  expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
  expect(result.followupSuggestions).toEqual([]);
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

it('surfaces the first multi option as a desktop ghost and keeps touch list-only', () => {
  vi.useFakeTimers();
  live();
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState).toMatchObject({
    suggestion: 'One',
    isVisible: true,
  });
  expect(result.followupSuggestions).toEqual(suggestions);
  touch = true;
  render();
  expect(result.followupSuggestions).toEqual(suggestions);
  expect(result.followupState.isVisible).toBe(false);
});

it('removes only the dismissed option and replaces its pending ghost', () => {
  vi.useFakeTimers();
  live();
  act(() => result.onDismissFollowupItem('One'));
  expect(result.followupSuggestions).toEqual(['Two']);
  expect(followupGroup(owner)?.suggestions).toEqual(['Two']);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState.suggestion).toBe('Two');

  connection.followupScope = followupOwner('host', 'credential', 'other', 's');
  render();
  connection.followupScope = owner;
  render();
  expect(result.followupSuggestions).toEqual(['Two']);
  act(() => result.onDismissFollowupItem('Two'));
  expect(result.followupSuggestions).toEqual([]);
  expect(followupGroup(owner)).toBeUndefined();
  expect(result.followupState.isVisible).toBe(false);
});

it('keeps store and sidechannel state when accepting a group ghost', () => {
  vi.useFakeTimers();
  live();
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState).toMatchObject({
    suggestion: 'One',
    isVisible: true,
  });
  expect(getSidechannelFollowupSuggestion(owner)).toMatchObject({
    daemonPromptId: 'p',
    suggestions,
  });

  act(() => result.onAcceptFollowup('tab', { skipOnAccept: true }));
  expect(store.clearFollowupSuggestion).not.toHaveBeenCalled();
  expect(getSidechannelFollowupSuggestion(owner)).toMatchObject({
    daemonPromptId: 'p',
    suggestions,
  });
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState).toMatchObject({
    suggestion: 'One',
    isVisible: true,
  });
});

it('explicitly ignoring a group clears its cache and blocks same-tab restore', () => {
  live();
  expect(followupGroup(owner)?.suggestions).toEqual(suggestions);
  act(() => result.onDismissFollowup());
  expect(result.followupSuggestions).toEqual([]);
  expect(result.followupState.isVisible).toBe(false);
  expect(followupGroup(owner)).toBeUndefined();

  connection.followupScope = followupOwner('host', 'credential', 'other', 's');
  render();
  connection.followupScope = owner;
  render();
  expect(result.followupSuggestions).toEqual([]);
  push();
  act(() => settle({ ...completed, replay: true }));
  render();
  expect(result.followupSuggestions).toEqual([]);
  expect(followupGroup(owner)).toBeUndefined();

  const nextUser = { ...user, id: 'u2', promptId: 'q', content: 'Next' };
  const nextAnswer = {
    ...answer,
    id: 'a2',
    promptId: 'q',
    content: 'Next answer',
  };
  render([user, answer, nextUser, nextAnswer]);
  act(() => settle({ ...completed, promptId: 'q' }));
  act(() =>
    publishSidechannelFollowupSuggestion(
      {
        sessionId: 's',
        promptId: 'history-2',
        daemonPromptId: 'q',
        suggestion: '',
        suggestions: ['Fresh'],
      },
      false,
      owner,
    ),
  );
  expect(result.followupSuggestions).toEqual(['Fresh']);
});

it('ignores a single suggestion ghost without reviving it on a duplicate frame', () => {
  vi.useFakeTimers();
  const frame = {
    sessionId: 's',
    promptId: 'history-single',
    daemonPromptId: 'p',
    suggestion: 'Only',
  };
  render();
  act(() =>
    publishSidechannelFollowupSuggestion(
      frame,
      false,
      connection.followupScope,
    ),
  );
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState).toMatchObject({
    suggestion: 'Only',
    isVisible: true,
  });
  act(() => result.onDismissFollowup());
  expect(result.followupState.isVisible).toBe(false);
  act(() =>
    publishSidechannelFollowupSuggestion(
      frame,
      false,
      connection.followupScope,
    ),
  );
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(result.followupState.isVisible).toBe(false);
});

it.each(['sidechannel', 'SDK'])(
  'withdraws the old ghost while the next %s suggestion is pending',
  (source) => {
    vi.useFakeTimers();
    const snapshot = vi.spyOn(store, 'getSnapshot');
    const show = (promptId: string, suggestion: string) => {
      const frame = { sessionId: 's', promptId, suggestion };
      if (source === 'SDK') {
        snapshot.mockReturnValue({ lastFollowupSuggestion: frame });
        render();
      } else {
        act(() => publishSidechannelFollowupSuggestion(frame, false, owner));
      }
    };
    try {
      render();
      show('p', 'Old');
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(result.followupState.suggestion).toBe('Old');
      show('q', 'Fresh');
      expect(result.followupState.isVisible).toBe(false);
      act(() => result.onDismissFollowup());
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(result.followupState.suggestion).toBe('Fresh');
      act(() => result.onDismissFollowup());
      show('q', 'Fresh');
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(result.followupState.isVisible).toBe(false);
    } finally {
      snapshot.mockRestore();
    }
  },
);

it('keeps a different ranked frame received before dismissal of the displayed group', () => {
  live();
  push(false, 'next');
  expect(result.followupSuggestions).toEqual(suggestions);
  act(() => result.onDismissFollowup());
  expect(result.followupSuggestions).toEqual([]);
  render([
    { ...user, promptId: 'next' },
    { ...answer, promptId: 'next' },
  ]);
  act(() => settle({ ...completed, promptId: 'next' }));
  expect(result.followupSuggestions).toEqual(suggestions);
  expect(followupGroup(owner)?.promptId).toBe('next');
});

it('filters ignored transcript replay without suppressing another turn', () => {
  vi.useFakeTimers();
  const frame = {
    promptId: 'history',
    daemonPromptId: 'p',
    suggestion: 'Only',
  };
  const snapshot = vi.spyOn(store, 'getSnapshot');
  try {
    snapshot.mockReturnValue({ lastFollowupSuggestion: frame });
    render();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.followupState.suggestion).toBe('Only');
    act(() => result.onDismissFollowup());
    snapshot.mockReturnValue({});
    render();
    snapshot.mockReturnValue({ lastFollowupSuggestion: { ...frame } });
    render();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.followupState.isVisible).toBe(false);
    snapshot.mockReturnValue({
      lastFollowupSuggestion: {
        ...frame,
        daemonPromptId: 'q',
        suggestion: 'Fresh',
      },
    });
    render();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.followupState.suggestion).toBe('Fresh');
  } finally {
    snapshot.mockRestore();
  }
});

it('restores only scoped ignore digests on reload before the first replay frame', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('performance', {
    getEntriesByType: () => [{ type: 'reload' }],
  });
  try {
    const frame = {
      sessionId: 's',
      promptId: 'history-single',
      daemonPromptId: 'admitted-single',
      suggestion: 'Secret suggestion',
    };
    publishSidechannelFollowupSuggestion(frame, false, owner);
    ignoreSidechannelFollowupSuggestion(owner, [
      frame.daemonPromptId,
      frame.promptId,
    ]);
    const stored = JSON.stringify(sessionStorage);
    expect(stored).not.toContain(frame.daemonPromptId);
    expect(stored).not.toContain(frame.promptId);
    expect(stored).not.toContain(frame.suggestion);
    vi.resetModules();
    const cache = await import('./followupSidechannel');
    cache.publishSidechannelFollowupSuggestion(frame, true, owner);
    expect(cache.getSidechannelFollowupSuggestion(owner)).toBeUndefined();
    cache.rememberGroup(owner, frame.daemonPromptId, 'digest', suggestions);
    expect(cache.followupGroup(owner)).toBeUndefined();
    cache.publishSidechannelFollowupSuggestion(frame, true, 'other');
    expect(cache.getSidechannelFollowupSuggestion('other')).toEqual(frame);
    vi.advanceTimersByTime(1800000);
    cache.publishSidechannelFollowupSuggestion(frame, true, owner);
    expect(cache.getSidechannelFollowupSuggestion(owner)).toEqual(frame);
  } finally {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  }
});

it('clears inherited ignore digests on non-reload navigation so a later reload does not restore them', async () => {
  vi.useFakeTimers();
  try {
    const frame = {
      sessionId: 's',
      promptId: 'history-nav',
      daemonPromptId: 'admitted-nav',
      suggestion: 'Inherited suggestion',
    };
    ignoreSidechannelFollowupSuggestion(owner, [
      frame.daemonPromptId,
      frame.promptId,
    ]);
    expect(sessionStorage.getItem('qwen:followup:ignored:v1')).not.toBeNull();

    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ type: 'navigate' }],
    });
    vi.resetModules();
    const freshTab = await import('./followupSidechannel');
    freshTab.publishSidechannelFollowupSuggestion(frame, true, owner);
    expect(sessionStorage.getItem('qwen:followup:ignored:v1')).toBeNull();
    expect(freshTab.isIgnoredFollowupTurn(owner, frame.daemonPromptId)).toBe(
      false,
    );
    expect(freshTab.getSidechannelFollowupSuggestion(owner)).toEqual(frame);
    freshTab.rememberGroup(owner, frame.daemonPromptId, 'digest', suggestions);
    expect(freshTab.followupGroup(owner)?.suggestions).toEqual(suggestions);

    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ type: 'reload' }],
    });
    vi.resetModules();
    const reloadedTab = await import('./followupSidechannel');
    expect(reloadedTab.isIgnoredFollowupTurn(owner, frame.daemonPromptId)).toBe(
      false,
    );
  } finally {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  }
});

it('evicts oldest ignored turn digests beyond the 128-entry bound', async () => {
  vi.useFakeTimers();
  sessionStorage.clear();
  try {
    vi.resetModules();
    const cache = await import('./followupSidechannel');
    for (let i = 0; i < 130; i++) {
      cache.ignoreSidechannelFollowupSuggestion('s-evict', [`turn-${i}`]);
    }
    expect(cache.isIgnoredFollowupTurn('s-evict', 'turn-0')).toBe(false);
    expect(cache.isIgnoredFollowupTurn('s-evict', 'turn-1')).toBe(false);
    expect(cache.isIgnoredFollowupTurn('s-evict', 'turn-2')).toBe(true);
    expect(cache.isIgnoredFollowupTurn('s-evict', 'turn-129')).toBe(true);
    const persisted = JSON.parse(
      sessionStorage.getItem('qwen:followup:ignored:v1') ?? '[]',
    ) as unknown[];
    expect(persisted).toHaveLength(128);
  } finally {
    sessionStorage.clear();
  }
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
