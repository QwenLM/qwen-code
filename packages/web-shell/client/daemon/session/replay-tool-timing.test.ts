/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  createDaemonTranscriptStore,
  normalizeDaemonEvent,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages.js';
import { createReplayToolTiming } from './replay-tool-timing.js';

const toolName = 'run_shell_command';
const timing = {
  kind: 'tool',
  callId: 'stream',
  toolName,
  startedAt: 1798603792736,
  durationMs: 15434,
};
const start = {
  sessionUpdate: 'tool_call',
  toolCallId: 'stream',
  status: 'in_progress',
  _meta: { toolName },
};
const done = {
  ...start,
  sessionUpdate: 'tool_call_update',
  status: 'completed',
};
function chunk(value: unknown) {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: { timing: value },
  };
}
function replay(...updates: Record<string, unknown>[]) {
  const store = createDaemonTranscriptStore();
  const apply = createReplayToolTiming();
  for (const data of updates) {
    const event: DaemonEvent = {
      v: 1,
      type: 'session_update',
      sessionId: 'session',
      data,
    };
    const normalized = normalizeDaemonEvent(event);
    apply(event, normalized);
    store.dispatch(normalized);
  }
  return transcriptBlocksToDaemonMessages(store.getSnapshot().blocks);
}

it('does not replace an answer timestamp with a replay timing chunk', () => {
  const name = 'ask_user_question';
  const question = {
    ...start,
    _meta: { toolName: name, serverTimestamp: 1000 },
  };
  const result = { ...done, _meta: { toolName: name } };
  const expected = [{ tools: [{ answerTimestamp: 1000 }] }];
  expect(replay(question, result)).toMatchObject(expected);
  expect(
    replay(
      question,
      chunk({ ...timing, toolName: name, startedAt: 2000, durationMs: 5000 }),
      result,
    ),
  ).toMatchObject(expected);
});

it('joins recorded timing once by call ID without creating extra messages', () => {
  expect(
    replay(
      start,
      { ...start, toolCallId: 'other' },
      chunk(timing),
      chunk({ ...timing, durationMs: 1 }),
      { ...done, toolCallId: 'other' },
      done,
    ),
  ).toMatchObject([
    {
      tools: [
        {
          callId: 'stream',
          status: 'completed',
          startTime: timing.startedAt,
          endTime: timing.startedAt + 15434,
          durationMs: 15434,
        },
        {
          callId: 'other',
          status: 'completed',
          startTime: undefined,
          endTime: undefined,
        },
      ],
    },
  ]);
});

it.each([
  undefined,
  { kind: 'request' },
  { subagentId: 'child' },
  { promptId: 'session#child#2' },
  { toolName: 'read_file' },
  { durationMs: -1 },
  { callId: 'other' },
])('does not fabricate an interval for %j', (fields) => {
  expect(
    replay(start, ...(fields ? [chunk({ ...timing, ...fields })] : []), done),
  ).toMatchObject([
    {
      tools: [
        { status: 'completed', startTime: undefined, endTime: undefined },
      ],
    },
  ]);
});

it('keeps measured zero on wrapped frames and prefers direct result timing', () => {
  expect(
    replay(
      start,
      { update: chunk({ ...timing, durationMs: 0 }) },
      { ...done, status: 'failed' },
    ),
  ).toMatchObject([{ tools: [{ status: 'failed', durationMs: 0 }] }]);
  expect(
    replay(start, chunk(timing), {
      ...done,
      _meta: { toolName, startedAt: 10, durationMs: 8 },
    }),
  ).toMatchObject([{ tools: [{ startTime: 10, endTime: 18, durationMs: 8 }] }]);
});
