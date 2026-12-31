// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  type DaemonTranscriptBlock,
  type DaemonTranscriptBlockChangeSummary,
  type DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { getTranslator } from '../i18n';
import { getMessageProjectionDelta } from '../utils/modelSwitchMessages';
import {
  computeTodoDetails,
  computeTodoTimeline,
  type TodoDetail,
  type TodoSnapshotDiff,
} from '../utils/todos';
import {
  buildDisplayMessages,
  LiveMessageList,
  resolveDisplayMessages,
  type DisplayMessagesCache,
  type LocalAnchoredMessage,
} from './LiveTranscriptSections';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const harness = vi.hoisted(() => ({
  connection: {
    sessionId: 'session-1',
    status: 'connected',
    loadingTranscript: false,
    catchingUp: false,
  },
  resolveSubagentSession: vi.fn(),
  viewportMessages: [] as Message[],
  todoTimeline: undefined as Map<string, TodoSnapshotDiff> | undefined,
  todoDetails: undefined as Map<string, TodoDetail> | undefined,
  listeners: new Set<() => void>(),
  snapshot: {
    blocks: [] as readonly DaemonTranscriptBlock[],
    blockChangeSummary: undefined as
      | DaemonTranscriptBlockChangeSummary
      | undefined,
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => harness.connection,
  useTranscriptBlocks: () => harness.snapshot.blocks,
  useWorkspace: () => ({
    client: { resolveSubagentSession: harness.resolveSubagentSession },
  }),
}));

vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => {
  const subscribe = (listener: () => void) => {
    harness.listeners.add(listener);
    return () => harness.listeners.delete(listener);
  };
  return {
    useAnimationFrameTranscriptSnapshot: () =>
      useSyncExternalStore(
        subscribe,
        () => harness.snapshot,
        () => harness.snapshot,
      ),
  };
});

vi.mock('../WebShellContexts', () => ({
  TodoContextsProvider: ({
    timeline,
    details,
    children,
  }: {
    timeline: Map<string, TodoSnapshotDiff>;
    details: Map<string, TodoDetail>;
    children: ReactNode;
  }) => {
    harness.todoTimeline = timeline;
    harness.todoDetails = details;
    return children;
  },
}));

vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: (props: { messages: Message[] }) => {
    harness.viewportMessages = props.messages;
    return null;
  },
}));

vi.mock('./DaemonTranscriptViewport', () => ({
  DaemonTranscriptViewport: () => null,
}));

const t = getTranslator('en');

function modelSwitchSummary(id: string, modelId = 'qwen-max'): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `AuthType: openai\nUsing model: ${modelId}`,
    source: 'model_switch_summary',
    data: { modelId },
    timestamp: 1,
  };
}

function modelSwitchStatus(id: string, modelId = 'qwen-max'): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `Model switched: ${modelId}(openai)`,
    timestamp: 2,
  };
}

function userMsg(id: string, content = 'hi'): Message {
  return { id, role: 'user', content, timestamp: 3 };
}

function assistantMsg(
  id: string,
  content = 'hello',
  isStreaming = false,
): Message {
  return { id, role: 'assistant', content, isStreaming, timestamp: 4 };
}

function modLogMsg(id: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    source: 'mod_log',
    content: '[Mod] ok',
    timestamp: 5,
  };
}

function recap(
  anchorIndex: number,
  anchorAfterId?: string,
  message: Message = {
    id: 'recap-1',
    role: 'system',
    variant: 'info',
    content: 'Recap summary',
    timestamp: 6,
  },
): LocalAnchoredMessage {
  return { anchorAfterId, anchorIndex, message };
}

function trackIndexedReads(messages: Message[]) {
  let reads = 0;
  const proxy = new Proxy(messages, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) {
        reads += 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { proxy, getReads: () => reads };
}

function trackPropertyRead<K extends keyof Message>(
  target: Message,
  key: K,
): { reads: () => number; restore: () => void } {
  const originalDescriptor = Object.getOwnPropertyDescriptor(target, key);
  const value = target[key];
  let reads = 0;
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: originalDescriptor?.enumerable ?? true,
    get() {
      reads += 1;
      return value;
    },
  });
  return {
    reads: () => reads,
    restore: () => {
      if (originalDescriptor) {
        Object.defineProperty(target, key, originalDescriptor);
      } else {
        delete (target as Partial<Message>)[key];
      }
    },
  };
}

function syncFromStore(store: DaemonTranscriptStore) {
  harness.snapshot = {
    blocks: store.getSnapshot().blocks,
    blockChangeSummary: store.getBlockChangeSummary?.(),
  };
  act(() => {
    for (const listener of harness.listeners) listener();
  });
}

describe('resolveDisplayMessages and buildDisplayMessages', () => {
  it('reuses sourceMessages with zero allocation and O(1) reads when there are no model-switch or recap messages', () => {
    const base: Message[] = [
      ...Array.from({ length: 200 }, (_, i) =>
        i % 2 === 0 ? userMsg(`u-${i}`) : assistantMsg(`a-${i}`),
      ),
      assistantMsg('tail', 'hello', true),
    ];
    const initial = resolveDisplayMessages(null, base, null);
    expect(initial.displayMessages).toBe(base);

    const next = base.slice();
    next[next.length - 1] = assistantMsg('tail', 'hello world', true);
    const tracked = trackIndexedReads(next);

    const updated = resolveDisplayMessages(initial, tracked.proxy, null, {
      kind: 'replace-one',
      previous: base,
      index: next.length - 1,
    });
    expect(tracked.getReads()).toBeLessThanOrEqual(2);
    expect(updated.displayMessages).toBe(tracked.proxy);
    expect(updated.displayMessages).toEqual(buildDisplayMessages(next, null));

    const appended = [...next, userMsg('u-new', 'follow up')];
    const appendedTracked = trackIndexedReads(appended);
    const afterAppend = resolveDisplayMessages(
      updated,
      appendedTracked.proxy,
      null,
      {
        kind: 'append-tail',
        previous: tracked.proxy,
        appendedStartIndex: next.length,
      },
    );
    expect(appendedTracked.getReads()).toBeLessThanOrEqual(2);
    expect(afterAppend.displayMessages).toBe(appendedTracked.proxy);
    expect(afterAppend.displayMessages).toEqual(
      buildDisplayMessages(appended, null),
    );
  });

  it('updates incrementally without scanning history when model-switch messages and recapMessage are present, without mutating source messages', () => {
    const history: Message[] = [
      modelSwitchSummary('ms-1'),
      userMsg('u-0'),
      modelSwitchStatus('ms-2'),
      ...Array.from({ length: 150 }, (_, i) => assistantMsg(`a-${i}`)),
    ];
    const base: Message[] = [
      ...history,
      assistantMsg('tail', 'part 1', true),
      modLogMsg('mod-1'),
    ];
    const frozenSnapshot = base.map((m) => m);
    const anchoredRecap = recap(10, 'ms-2');

    const initial = resolveDisplayMessages(null, base, anchoredRecap);
    expect(initial.displayMessages).toEqual(
      buildDisplayMessages(base, anchoredRecap),
    );
    // Anchor on hidden model-switch message places recap right after it (before a-0).
    expect(initial.displayMessages[0]!.id).toBe('u-0');
    expect(initial.displayMessages[1]!.id).toBe('recap-1');
    expect(initial.displayMessages[2]!.id).toBe('a-0');
    // Original source array remains untouched and keeps hidden messages.
    expect(base).toEqual(frozenSnapshot);
    expect(base[0]!.id).toBe('ms-1');

    const tailIndex = base.length - 2;
    const next = base.slice();
    next[tailIndex] = assistantMsg('tail', 'part 1 + part 2', true);
    const tracked = trackIndexedReads(next);

    const updated = resolveDisplayMessages(
      initial,
      tracked.proxy,
      anchoredRecap,
      {
        kind: 'replace-one',
        previous: base,
        index: tailIndex,
      },
    );
    expect(tracked.getReads()).toBeLessThanOrEqual(2);
    expect(updated.displayMessages).toEqual(
      buildDisplayMessages(next, anchoredRecap),
    );
    expect(next[0]!.id).toBe('ms-1');
    expect(next[2]!.id).toBe('ms-2');
  });

  it('handles recap anchored directly on the streaming tail ahead of mod_log', () => {
    const base: Message[] = [
      modelSwitchSummary('ms-1'),
      userMsg('u-1'),
      assistantMsg('tail', 'chunk 1', true),
      modLogMsg('mod-1'),
    ];
    const tailRecap = recap(0, 'tail');
    const initial = resolveDisplayMessages(null, base, tailRecap);
    expect(initial.displayMessages.map((m) => m.id)).toEqual([
      'u-1',
      'tail',
      'recap-1',
      'mod-1',
    ]);

    const next = base.slice();
    next[2] = assistantMsg('tail', 'chunk 1 + 2', true);
    const updated = resolveDisplayMessages(initial, next, tailRecap, {
      kind: 'replace-one',
      previous: base,
      index: 2,
    });
    expect(updated.displayMessages).toEqual(
      buildDisplayMessages(next, tailRecap),
    );
    expect(updated.displayMessages[1]).toBe(next[2]);
  });

  it('matches full buildDisplayMessages for every recapMessage edge case and unsafe delta fallback', () => {
    const base: Message[] = [
      modelSwitchSummary('ms-1'),
      userMsg('u-1'),
      assistantMsg('a-1'),
      modelSwitchStatus('ms-2'),
      assistantMsg('a-2'),
    ];

    const recapCases: Array<LocalAnchoredMessage | null> = [
      null,
      recap(0),
      recap(2), // raw index after hidden ms-1
      recap(99), // clamped past end
      recap(-1), // negative splice semantics
      recap(-99), // clamped below 0
      recap(1, 'missing-id'), // fallback to anchorIndex
      recap(0, 'ms-1'), // anchorAfterId on hidden message
      recap(0, 'ms-2'), // anchorAfterId on mid hidden message
      recap(1, 'a-1', modelSwitchStatus('ms-recap')), // recap itself is hidden
    ];

    for (const candidateRecap of recapCases) {
      const actual = buildDisplayMessages(base, candidateRecap);
      const expected = (() => {
        if (!candidateRecap) {
          return base.filter(
            (m) =>
              !(
                m.role === 'system' &&
                m.variant === 'info' &&
                (m.source === 'model_switch_summary' ||
                  (m.source === undefined &&
                    m.content.startsWith('Model switched: ')))
              ),
          );
        }
        const copy = [...base];
        const idx = candidateRecap.anchorAfterId
          ? copy.findIndex((m) => m.id === candidateRecap.anchorAfterId)
          : -1;
        copy.splice(
          idx >= 0
            ? idx + 1
            : Math.min(candidateRecap.anchorIndex, copy.length),
          0,
          candidateRecap.message,
        );
        return copy.filter(
          (m) =>
            !(
              m.role === 'system' &&
              m.variant === 'info' &&
              (m.source === 'model_switch_summary' ||
                (m.source === undefined &&
                  m.content.startsWith('Model switched: ')))
            ),
        );
      })();
      expect(actual).toEqual(expected);
    }

    // Cache metadata preserves hiddenCount and lastHiddenIndex across recap split.
    const splitAfterHidden = resolveDisplayMessages(
      null,
      base,
      recap(0, 'ms-1'),
    );
    expect(splitAfterHidden.hiddenCount).toBe(2);
    expect(splitAfterHidden.lastHiddenIndex).toBe(3);
    const splitBeforeHidden = resolveDisplayMessages(
      null,
      base,
      recap(0, 'ms-2'),
    );
    expect(splitBeforeHidden.hiddenCount).toBe(2);
    expect(splitBeforeHidden.lastHiddenIndex).toBe(3);

    // replace-one before lastHiddenIndex falls back cleanly.
    let cache: DisplayMessagesCache = resolveDisplayMessages(null, base, null);
    const editedBeforeHidden = base.slice();
    editedBeforeHidden[2] = assistantMsg('a-1', 'edited');
    cache = resolveDisplayMessages(cache, editedBeforeHidden, null, {
      kind: 'replace-one',
      previous: base,
      index: 2,
    });
    expect(cache.displayMessages).toEqual(
      buildDisplayMessages(editedBeforeHidden, null),
    );

    // append-tail containing a hidden model-switch message updates hiddenCount & lastHiddenIndex.
    const appendedHidden = [
      ...editedBeforeHidden,
      modelSwitchStatus('ms-3'),
      assistantMsg('a-3', 'after switch', true),
    ];
    cache = resolveDisplayMessages(cache, appendedHidden, null, {
      kind: 'append-tail',
      previous: editedBeforeHidden,
      appendedStartIndex: editedBeforeHidden.length,
    });
    expect(cache.displayMessages).toEqual(
      buildDisplayMessages(appendedHidden, null),
    );
    expect(cache.hiddenCount).toBe(3);
    expect(cache.lastHiddenIndex).toBe(5);

    // Follow-up streaming update after the newly appended hidden message stays exact.
    const streamedAfterSwitch = appendedHidden.slice();
    streamedAfterSwitch[streamedAfterSwitch.length - 1] = assistantMsg(
      'a-3',
      'after switch + more',
      true,
    );
    cache = resolveDisplayMessages(cache, streamedAfterSwitch, null, {
      kind: 'replace-one',
      previous: appendedHidden,
      index: streamedAfterSwitch.length - 1,
    });
    expect(cache.displayMessages).toEqual(
      buildDisplayMessages(streamedAfterSwitch, null),
    );

    // Visible-only append-tail preserves cached lastHiddenIndex.
    const appendedVisibleOnly = [
      ...streamedAfterSwitch,
      userMsg('u-3', 'visible tail'),
    ];
    cache = resolveDisplayMessages(cache, appendedVisibleOnly, null, {
      kind: 'append-tail',
      previous: streamedAfterSwitch,
      appendedStartIndex: streamedAfterSwitch.length,
    });
    expect(cache.displayMessages).toEqual(
      buildDisplayMessages(appendedVisibleOnly, null),
    );
    expect(cache.hiddenCount).toBe(3);
    expect(cache.lastHiddenIndex).toBe(5);

    // append-tail when recapMessage is active falls back cleanly to recompute anchorIndex clamping.
    const smallBase = [userMsg('u-1')];
    const clampedRecap = recap(5);
    const recapCache = resolveDisplayMessages(null, smallBase, clampedRecap);
    const grown = [...smallBase, userMsg('u-2')];
    const grownCache = resolveDisplayMessages(recapCache, grown, clampedRecap, {
      kind: 'append-tail',
      previous: smallBase,
      appendedStartIndex: smallBase.length,
    });
    expect(grownCache.displayMessages).toEqual(
      buildDisplayMessages(grown, clampedRecap),
    );
  });
});

describe('LiveMessageList end-to-end incremental pipeline with real store and useMessagesFromBlocks', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    harness.connection = {
      sessionId: 'session-1',
      status: 'connected',
      loadingTranscript: false,
      catchingUp: false,
    };
    harness.resolveSubagentSession.mockReset();
    harness.viewportMessages = [];
    harness.todoTimeline = undefined;
    harness.todoDetails = undefined;
    harness.listeners.clear();
    harness.snapshot = { blocks: [], blockChangeSummary: undefined };
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    harness.listeners.clear();
    vi.restoreAllMocks();
  });

  function mount(node: ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(node));
  }

  function rerender(node: ReactNode) {
    act(() => root!.render(node));
  }

  it('keeps todoTimeline and todoDetails references stable across streaming deltas (including StrictMode) and preserves full messagesRef while hiding model switches', () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const store = createDaemonTranscriptStore();
    store.dispatch([
      {
        type: 'status',
        source: 'model_switch_summary',
        text: 'AuthType: openai\nUsing model: qwen-max',
      },
      {
        type: 'tool.update',
        toolCallId: 'todo-1',
        toolName: 'todo_write',
        toolKind: 'think',
        status: 'completed',
        rawInput: {
          todos: [{ id: '1', content: 'Ship fix', status: 'in_progress' }],
        },
        rawOutput: {
          todos: [{ id: '1', content: 'Ship fix', status: 'in_progress' }],
        },
      },
      { type: 'assistant.text.delta', text: 'Working' },
    ]);
    harness.snapshot = {
      blocks: store.getSnapshot().blocks,
      blockChangeSummary: store.getBlockChangeSummary?.(),
    };

    const messagesRef = { current: [] as Message[] };
    const anchoredRecap = recap(1);

    mount(
      <StrictMode>
        <LiveMessageList
          sessionKey="session-1"
          pendingApproval={null}
          recapMessage={anchoredRecap}
          messagesRef={messagesRef}
          t={t}
        />
      </StrictMode>,
    );

    const initialTimeline = harness.todoTimeline;
    const initialDetails = harness.todoDetails;
    expect(initialTimeline).toEqual(computeTodoTimeline(messagesRef.current));
    expect(initialDetails).toEqual(computeTodoDetails(messagesRef.current));
    // messagesRef retains unfiltered model-switch message; viewport hides it.
    expect(
      messagesRef.current.some(
        (m) => m.role === 'system' && m.source === 'model_switch_summary',
      ),
    ).toBe(true);
    expect(
      harness.viewportMessages.some(
        (m) => m.role === 'system' && m.source === 'model_switch_summary',
      ),
    ).toBe(false);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, anchoredRecap),
    );

    // Pure streaming tail updates must use the recorded delta and avoid reading
    // historical message roles (guards against silent fallback to full scans).
    const priorStreamingMessages = messagesRef.current;
    const firstRoleReads = trackPropertyRead(
      priorStreamingMessages[0]!,
      'role',
    );
    try {
      store.dispatch({ type: 'assistant.text.delta', text: ' on R4' });
      syncFromStore(store);
      expect(firstRoleReads.reads()).toBe(0);
    } finally {
      firstRoleReads.restore();
    }
    expect(messagesRef.current).not.toBe(priorStreamingMessages);
    const streamingDelta = getMessageProjectionDelta(messagesRef.current);
    expect(streamingDelta?.kind).toBe('replace-one');
    expect(streamingDelta?.previous).toBe(priorStreamingMessages);
    if (streamingDelta?.kind === 'replace-one') {
      expect(streamingDelta.index).toBe(priorStreamingMessages.length - 1);
    }
    expect(harness.todoTimeline).toBe(initialTimeline);
    expect(harness.todoDetails).toBe(initialDetails);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, anchoredRecap),
    );
    expect(
      harness.viewportMessages.find((m) => m.role === 'assistant'),
    ).toMatchObject({ content: 'Working on R4' });

    // Trailing mod_log followed by streaming update to the assistant behind it.
    store.dispatch({
      type: 'status',
      source: 'mod_log',
      text: '[Mod] note',
      clearActiveText: false,
    });
    syncFromStore(store);
    const timelineAfterMod = harness.todoTimeline;
    const detailsAfterMod = harness.todoDetails;
    expect(timelineAfterMod).toBe(initialTimeline);
    expect(detailsAfterMod).toBe(initialDetails);

    store.dispatch({ type: 'assistant.text.delta', text: ' + R5' });
    syncFromStore(store);
    expect(harness.todoTimeline).toBe(timelineAfterMod);
    expect(harness.todoDetails).toBe(detailsAfterMod);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, anchoredRecap),
    );

    // Client observation times alone must not add a span or invalidate either cache.
    now = 1_050;
    const untimed = {
      type: 'tool.update',
      toolCallId: 'untimed',
      toolName: 'read_file',
      toolKind: 'read',
    } as const;
    store.dispatch({ ...untimed, status: 'in_progress' });
    now = 1_150;
    store.dispatch({ ...untimed, status: 'completed' });
    syncFromStore(store);
    expect(harness.todoTimeline).toBe(timelineAfterMod);
    expect(harness.todoDetails).toBe(detailsAfterMod);
    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );

    // A non-todo tool starting and completing updates todoDetails while leaving todoTimeline stable.
    now = 1_200;
    store.dispatch({
      type: 'tool.update',
      toolCallId: 'read-1',
      toolName: 'read_file',
      toolKind: 'read',
      status: 'in_progress',
    });
    now = 1_500;
    store.dispatch({
      type: 'tool.update',
      toolCallId: 'read-1',
      toolName: 'read_file',
      toolKind: 'read',
      status: 'completed',
      startedAt: 1_180,
      durationMs: 300,
    });
    syncFromStore(store);
    expect(harness.todoTimeline).toBe(timelineAfterMod);
    expect(harness.todoDetails).not.toBe(detailsAfterMod);
    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );

    // Completing the todo updates both timeline and details (including toolTimeMs = 300ms).
    now = 1_650;
    store.dispatch({
      type: 'tool.update',
      serverTimestamp: 1_600,
      toolCallId: 'todo-2',
      toolName: 'todo_write',
      toolKind: 'think',
      status: 'completed',
      rawInput: {
        todos: [{ id: '1', content: 'Ship fix', status: 'completed' }],
      },
      rawOutput: {
        todos: [{ id: '1', content: 'Ship fix', status: 'completed' }],
      },
    });
    syncFromStore(store);
    expect(harness.todoTimeline).not.toBe(timelineAfterMod);
    expect(harness.todoTimeline).toEqual(
      computeTodoTimeline(messagesRef.current),
    );
    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );
    expect(
      harness.todoDetails?.get(JSON.stringify(['1', 'Ship fix']))?.resources
        ?.toolTimeMs,
    ).toBe(300);

    // Replay / rewind via store.reset() recomputes both caches and restores pendingWelcomeMessage when empty.
    const welcome = userMsg('pending-welcome', 'Draft prompt');
    store.reset();
    syncFromStore(store);
    rerender(
      <StrictMode>
        <LiveMessageList
          sessionKey="session-2"
          pendingApproval={null}
          pendingWelcomeMessage={welcome}
          recapMessage={null}
          messagesRef={messagesRef}
          t={t}
        />
      </StrictMode>,
    );
    expect(messagesRef.current).toEqual([]);
    expect(harness.viewportMessages).toEqual([welcome]);
    expect(harness.todoTimeline?.size).toBe(0);
    expect(harness.todoDetails?.size).toBe(0);
  });

  it('emits an append-tail delta for standalone user messages and preserves todo references and viewport output', () => {
    const now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const store = createDaemonTranscriptStore();
    store.dispatch([
      {
        type: 'status',
        source: 'model_switch_summary',
        text: 'AuthType: openai\nUsing model: qwen-max',
      },
      {
        type: 'tool.update',
        toolCallId: 'todo-1',
        toolName: 'todo_write',
        toolKind: 'think',
        status: 'completed',
        rawInput: {
          todos: [{ id: '1', content: 'Ship fix', status: 'in_progress' }],
        },
        rawOutput: {
          todos: [{ id: '1', content: 'Ship fix', status: 'in_progress' }],
        },
      },
      { type: 'assistant.text.delta', text: 'Working' },
      { type: 'assistant.done' },
    ]);
    harness.snapshot = {
      blocks: store.getSnapshot().blocks,
      blockChangeSummary: store.getBlockChangeSummary?.(),
    };
    const messagesRef = { current: [] as Message[] };

    mount(
      <StrictMode>
        <LiveMessageList
          sessionKey="session-1"
          pendingApproval={null}
          recapMessage={null}
          messagesRef={messagesRef}
          t={t}
        />
      </StrictMode>,
    );

    const initialTimeline = harness.todoTimeline;
    const initialDetails = harness.todoDetails;
    const priorMessages = messagesRef.current;

    store.appendLocalUserMessage('follow-up question');
    syncFromStore(store);

    expect(messagesRef.current).not.toBe(priorMessages);
    const appendDelta = getMessageProjectionDelta(messagesRef.current);
    expect(appendDelta?.kind).toBe('append-tail');
    expect(appendDelta?.previous).toBe(priorMessages);
    if (appendDelta?.kind === 'append-tail') {
      expect(appendDelta.appendedStartIndex).toBe(priorMessages.length);
    }
    expect(harness.todoTimeline).toBe(initialTimeline);
    expect(harness.todoDetails).toBe(initialDetails);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, null),
    );
    expect(harness.viewportMessages.at(-1)).toMatchObject({
      role: 'user',
      content: 'follow-up question',
    });
  });

  it('recomputes when streaming text splits on insight marker or when background-agent resolution arrives alongside streaming', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let resolveAgent!: (value: { status: string; durationMs: number }) => void;
    harness.resolveSubagentSession.mockReturnValueOnce(
      new Promise<{ status: string; durationMs: number }>((resolve) => {
        resolveAgent = resolve;
      }),
    );

    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'tool.update',
      toolCallId: 'todo-start',
      toolName: 'todo_write',
      toolKind: 'think',
      status: 'completed',
      rawInput: {
        todos: [{ id: '1', content: 'Explore', status: 'in_progress' }],
      },
      rawOutput: {
        todos: [{ id: '1', content: 'Explore', status: 'in_progress' }],
      },
    });
    now = 1_100;
    store.dispatch({
      type: 'tool.update',
      toolCallId: 'bg-agent-1',
      toolName: 'Agent',
      title: 'Explore',
      status: 'in_progress',
      rawInput: { run_in_background: true },
      rawOutput: { status: 'async_launched', agentId: 'sub-1' },
    });
    now = 2_000;
    store.dispatch([
      {
        type: 'tool.update',
        toolCallId: 'todo-end',
        toolName: 'todo_write',
        toolKind: 'think',
        status: 'completed',
        rawInput: {
          todos: [{ id: '1', content: 'Explore', status: 'completed' }],
        },
        rawOutput: {
          todos: [{ id: '1', content: 'Explore', status: 'completed' }],
        },
      },
      { type: 'assistant.text.delta', text: 'Generating ' },
    ]);
    harness.snapshot = {
      blocks: store.getSnapshot().blocks,
      blockChangeSummary: store.getBlockChangeSummary?.(),
    };

    const messagesRef = { current: [] as Message[] };
    mount(
      <LiveMessageList
        sessionKey="session-1"
        pendingApproval={null}
        recapMessage={null}
        messagesRef={messagesRef}
        t={t}
      />,
    );

    expect(
      harness.todoDetails?.get(JSON.stringify(['1', 'Explore']))?.resources
        ?.toolTimeMs,
    ).toBeUndefined();

    // Deliver background-agent resolution (which stamps endTime = 1100 + 450)
    // in the same turn as a streaming assistant delta.
    await act(async () => {
      resolveAgent({ status: 'completed', durationMs: 450 });
      store.dispatch({ type: 'assistant.text.delta', text: 'report ' });
      harness.snapshot = {
        blocks: store.getSnapshot().blocks,
        blockChangeSummary: store.getBlockChangeSummary?.(),
      };
      for (const listener of harness.listeners) listener();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );
    expect(
      harness.todoDetails?.get(JSON.stringify(['1', 'Explore']))?.resources
        ?.toolTimeMs,
    ).toBe(450);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, null),
    );

    // Insight JSON marker inside a streaming delta splits into multiple messages;
    // displayMessages must include the projected insight_progress message.
    store.dispatch({
      type: 'assistant.text.delta',
      text: '{"insight_progress":{"stage":"scan","progress":0.5,"detail":"reading"}}',
    });
    syncFromStore(store);

    expect(
      harness.viewportMessages.some((m) => m.role === 'insight_progress'),
    ).toBe(true);
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, null),
    );
  });

  it('recomputes accurately on plan updates, translator changes, and session switches', () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const storeA = createDaemonTranscriptStore();
    storeA.dispatch([
      {
        type: 'status',
        text: `plan: ${JSON.stringify({
          sessionUpdate: 'plan',
          entries: [{ content: 'Plan step 1', status: 'in_progress' }],
        })}`,
      },
      { type: 'assistant.text.delta', text: 'First ' },
    ]);
    harness.snapshot = {
      blocks: storeA.getSnapshot().blocks,
      blockChangeSummary: storeA.getBlockChangeSummary?.(),
    };
    const messagesRef = { current: [] as Message[] };

    mount(
      <LiveMessageList
        sessionKey="session-1"
        pendingApproval={null}
        recapMessage={null}
        messagesRef={messagesRef}
        t={t}
      />,
    );
    const firstTimeline = harness.todoTimeline;
    const firstDetails = harness.todoDetails;
    expect(firstTimeline?.size).toBe(1);
    expect(firstTimeline).toEqual(computeTodoTimeline(messagesRef.current));
    expect(firstDetails).toEqual(computeTodoDetails(messagesRef.current));

    // Streaming delta keeps plan-derived todo references stable.
    storeA.dispatch({ type: 'assistant.text.delta', text: 'reply' });
    syncFromStore(storeA);
    expect(harness.todoTimeline).toBe(firstTimeline);
    expect(harness.todoDetails).toBe(firstDetails);

    // Updating the plan recomputes todo timeline and details.
    now = 1_500;
    storeA.dispatch({
      type: 'status',
      text: `plan: ${JSON.stringify({
        sessionUpdate: 'plan',
        entries: [{ content: 'Plan step 1', status: 'completed' }],
      })}`,
    });
    syncFromStore(storeA);
    expect(harness.todoTimeline).not.toBe(firstTimeline);
    expect(harness.todoTimeline?.size).toBe(2);
    expect(harness.todoTimeline).toEqual(
      computeTodoTimeline(messagesRef.current),
    );
    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );

    // Translator change falls back cleanly without breaking displayMessages or todos.
    const tZh = getTranslator('zh-CN');
    rerender(
      <LiveMessageList
        sessionKey="session-1"
        pendingApproval={null}
        recapMessage={null}
        messagesRef={messagesRef}
        t={tZh}
      />,
    );
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, null),
    );
    expect(harness.todoTimeline).toEqual(
      computeTodoTimeline(messagesRef.current),
    );

    // Switching to another session store recomputes completely.
    now = 2_000;
    const storeB = createDaemonTranscriptStore();
    storeB.dispatch([
      {
        type: 'status',
        text: `plan: ${JSON.stringify({
          sessionUpdate: 'plan',
          entries: [{ content: 'Session B task', status: 'in_progress' }],
        })}`,
      },
    ]);
    harness.connection = { ...harness.connection, sessionId: 'session-2' };
    harness.snapshot = {
      blocks: storeB.getSnapshot().blocks,
      blockChangeSummary: storeB.getBlockChangeSummary?.(),
    };
    rerender(
      <LiveMessageList
        sessionKey="session-2"
        pendingApproval={null}
        recapMessage={null}
        messagesRef={messagesRef}
        t={t}
      />,
    );
    expect(harness.todoTimeline).toEqual(
      computeTodoTimeline(messagesRef.current),
    );
    expect(harness.todoDetails).toEqual(
      computeTodoDetails(messagesRef.current),
    );
    expect(harness.viewportMessages).toEqual(
      buildDisplayMessages(messagesRef.current, null),
    );
  });
});
