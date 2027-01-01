/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message, TodoItem } from '../adapters/types.js';
import type { MessageProjectionDelta } from './modelSwitchMessages.js';
import {
  computeTodoDetails,
  computeTodoTimeline,
  isTodoRelevantMessage,
  resolveTodoProjection,
  type TodoProjectionCache,
} from './todos.js';

function todo(
  id: string,
  status: TodoItem['status'],
  content = `Task ${id}`,
): TodoItem {
  return { id, content, status, priority: 'medium' };
}

function userMessage(id: string, content = 'hi'): Message {
  return { id, role: 'user', content, timestamp: 1_000 };
}

function assistantMessage(
  id: string,
  content = 'reply',
  isStreaming = false,
): Message {
  return { id, role: 'assistant', content, isStreaming, timestamp: 1_000 };
}

function thinkingMessage(
  id: string,
  content = 'thought',
  isStreaming = false,
): Message {
  return { id, role: 'thinking', content, isStreaming, timestamp: 1_000 };
}

function modLogMessage(id: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    source: 'mod_log',
    content: '[Mod] ok',
    timestamp: 1_000,
  };
}

function planMessage(
  id: string,
  todos: TodoItem[],
  timestamp = 1_000,
): Message {
  return { id, role: 'plan', todos, timestamp };
}

function todoWriteMessage(
  id: string,
  callId: string,
  todos: TodoItem[],
  options?: {
    toolName?: string;
    startTime?: number;
    endTime?: number;
    stats?: {
      promptTokens: number;
      cachedTokens: number;
      candidateTokens: number;
      apiTimeMs: number;
    };
  },
): Message {
  const tool: ACPToolCall = {
    callId,
    toolName: options?.toolName ?? 'todo_write',
    kind: 'think',
    status: 'completed',
    startTime: options?.startTime,
    endTime: options?.endTime,
    args: { todos },
    rawOutput: {
      todos,
      ...(options?.stats ? { stats: options.stats } : {}),
    },
  };
  return {
    id,
    role: 'tool_group',
    tools: [tool],
    timestamp: options?.endTime ?? options?.startTime ?? 1_000,
  };
}

function toolMessage(
  id: string,
  callId: string,
  startTime?: number,
  endTime?: number,
): Message {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId,
        toolName: 'read_file',
        kind: 'read',
        status: endTime !== undefined ? 'completed' : 'in_progress',
        startTime,
        endTime,
      },
    ],
    timestamp: startTime ?? 1_000,
  };
}

function trackIndexedReads(messages: readonly Message[]) {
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

function expectMatchesFull(
  cache: TodoProjectionCache,
  messages: readonly Message[],
) {
  expect(cache.timeline).toEqual(computeTodoTimeline(messages));
  expect(cache.details).toEqual(computeTodoDetails(messages));
}

describe('resolveTodoProjection incremental cache', () => {
  it('classifies only plan and tool_group messages as todo-relevant', () => {
    expect(isTodoRelevantMessage(planMessage('p1', []))).toBe(true);
    expect(isTodoRelevantMessage(toolMessage('tg1', 'c1', 1, 2))).toBe(true);
    expect(isTodoRelevantMessage(userMessage('u1'))).toBe(false);
    expect(isTodoRelevantMessage(assistantMessage('a1'))).toBe(false);
    expect(isTodoRelevantMessage(thinkingMessage('t1'))).toBe(false);
    expect(isTodoRelevantMessage(modLogMessage('m1'))).toBe(false);
  });

  it('skips full history scan and preserves Map references on streaming assistant and thinking tail updates', () => {
    const history: Message[] = [
      todoWriteMessage('tw-1', 'call-tw-1', [todo('1', 'in_progress')], {
        startTime: 1_000,
        endTime: 1_010,
        stats: {
          promptTokens: 100,
          cachedTokens: 20,
          candidateTokens: 30,
          apiTimeMs: 50,
        },
      }),
      toolMessage('tg-1', 'call-read-1', 1_100, 1_350),
      todoWriteMessage('tw-2', 'call-tw-2', [todo('1', 'completed')], {
        startTime: 1_500,
        endTime: 1_510,
        stats: {
          promptTokens: 260,
          cachedTokens: 40,
          candidateTokens: 80,
          apiTimeMs: 170,
        },
      }),
    ];
    for (let i = 0; i < 400; i += 1) {
      history.push(userMessage(`u-${i}`), assistantMessage(`a-${i}`));
    }
    const base = [...history, assistantMessage('stream-1', 'hello', true)];

    const initial = resolveTodoProjection(null, base);
    expectMatchesFull(initial, base);

    const next = base.slice();
    next[next.length - 1] = assistantMessage('stream-1', 'hello world', true);
    const tracked = trackIndexedReads(next);
    const delta: MessageProjectionDelta = {
      kind: 'replace-one',
      previous: base,
      index: next.length - 1,
    };

    const updated = resolveTodoProjection(initial, tracked.proxy, delta);
    expect(tracked.getReads()).toBeLessThanOrEqual(2);
    expect(updated.timeline).toBe(initial.timeline);
    expect(updated.details).toBe(initial.details);
    expectMatchesFull(updated, next);

    // Works when a streaming thinking block sits behind trailing mod_log entries.
    const withModLog = [
      ...history,
      thinkingMessage('think-1', 'step 1', true),
      modLogMessage('mod-1'),
      modLogMessage('mod-2'),
    ];
    const modInitial = resolveTodoProjection(null, withModLog);
    const modNext = withModLog.slice();
    const thinkingIndex = modNext.length - 3;
    modNext[thinkingIndex] = thinkingMessage('think-1', 'step 1 + 2', true);
    const modTracked = trackIndexedReads(modNext);
    const modUpdated = resolveTodoProjection(modInitial, modTracked.proxy, {
      kind: 'replace-one',
      previous: withModLog,
      index: thinkingIndex,
    });
    expect(modTracked.getReads()).toBeLessThanOrEqual(2);
    expect(modUpdated.timeline).toBe(modInitial.timeline);
    expect(modUpdated.details).toBe(modInitial.details);
    expectMatchesFull(modUpdated, modNext);
  });

  it('reuses references without scanning history when appending standalone user messages', () => {
    const base: Message[] = [
      planMessage('p-1', [todo('1', 'in_progress')], 1_000),
      ...Array.from({ length: 200 }, (_, i) => assistantMessage(`a-${i}`)),
    ];
    const initial = resolveTodoProjection(null, base);
    const next = [...base, userMessage('u-tail', 'follow up')];
    const tracked = trackIndexedReads(next);

    const updated = resolveTodoProjection(initial, tracked.proxy, {
      kind: 'append-tail',
      previous: base,
      appendedStartIndex: base.length,
    });

    expect(tracked.getReads()).toBeLessThanOrEqual(2);
    expect(updated.timeline).toBe(initial.timeline);
    expect(updated.details).toBe(initial.details);
    expectMatchesFull(updated, next);
  });

  it('recomputes accurately for plan edits, todowrite updates, non-todo tool spans, replay, rewind, and fallback deltas', () => {
    const startMsgs: Message[] = [
      planMessage('p-1', [todo('1', 'in_progress')], 1_000),
      toolMessage('tg-1', 'call-read', 1_100, undefined),
    ];
    let cache = resolveTodoProjection(null, startMsgs);
    expectMatchesFull(cache, startMsgs);

    // 1. Non-todo tool gains endTime (e.g. tool completion or background agent resolution):
    // timeline stays referentially stable while details update.
    const toolFinished = [
      startMsgs[0]!,
      toolMessage('tg-1', 'call-read', 1_100, 1_400),
    ];
    const prevTimeline = cache.timeline;
    const prevDetails = cache.details;
    cache = resolveTodoProjection(cache, toolFinished, {
      kind: 'replace-one',
      previous: startMsgs,
      index: 1,
    });
    expect(cache.timeline).toBe(prevTimeline);
    expect(cache.details).not.toBe(prevDetails);
    expectMatchesFull(cache, toolFinished);

    // 2. Append legacy `todowrite` completion snapshot with stats -> both timeline and details update.
    const completedMsgs = [
      ...toolFinished,
      todoWriteMessage('tw-done', 'call-tw-done', [todo('1', 'completed')], {
        toolName: 'TodoWrite',
        startTime: 1_500,
        endTime: 1_600,
        stats: {
          promptTokens: 500,
          cachedTokens: 100,
          candidateTokens: 90,
          apiTimeMs: 200,
        },
      }),
    ];
    const beforeComplete = cache;
    cache = resolveTodoProjection(cache, completedMsgs, {
      kind: 'append-tail',
      previous: toolFinished,
      appendedStartIndex: toolFinished.length,
    });
    expect(cache.timeline).not.toBe(beforeComplete.timeline);
    expect(cache.details).not.toBe(beforeComplete.details);
    expect(
      cache.details.get(JSON.stringify(['1', 'Task 1']))?.resources?.toolTimeMs,
    ).toBe(300);
    expectMatchesFull(cache, completedMsgs);

    // 3. Editing an existing plan message timestamp forces recomputation.
    const editedPlan = [
      planMessage('p-1', [todo('1', 'in_progress')], 1_050),
      completedMsgs[1]!,
      completedMsgs[2]!,
    ];
    cache = resolveTodoProjection(cache, editedPlan, {
      kind: 'replace-one',
      previous: completedMsgs,
      index: 0,
    });
    expectMatchesFull(cache, editedPlan);
    expect(cache.details.get(JSON.stringify(['1', 'Task 1']))?.startTs).toBe(
      1_050,
    );

    // 4. Rewind / truncation (missing delta) recomputes accurately.
    const rewound = [startMsgs[0]!];
    cache = resolveTodoProjection(cache, rewound, undefined);
    expectMatchesFull(cache, rewound);

    // 5. Session switch / replay replacement (stale delta.previous) falls back to full recomputation.
    const replayed: Message[] = [
      todoWriteMessage('tw-new', 'call-new', [todo('a', 'in_progress')], {
        startTime: 2_000,
      }),
      assistantMessage('a-new', 'new session'),
    ];
    cache = resolveTodoProjection(cache, replayed, {
      kind: 'replace-one',
      previous: completedMsgs, // stale previous reference
      index: 1,
    });
    expectMatchesFull(cache, replayed);

    // 6. Out-of-bounds delta index falls back safely.
    const replaced = [
      todoWriteMessage('tw-new', 'call-new', [todo('a', 'completed')], {
        startTime: 2_000,
        endTime: 2_500,
      }),
      assistantMessage('a-new', 'new session'),
    ];
    cache = resolveTodoProjection(cache, replaced, {
      kind: 'replace-one',
      previous: replayed,
      index: 99,
    });
    expectMatchesFull(cache, replaced);
  });
});
