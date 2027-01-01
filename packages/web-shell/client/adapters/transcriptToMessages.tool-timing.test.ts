/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
  type DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  daemonToolBlockToToolCall,
  transcriptBlocksToDaemonMessages,
} from './transcriptToMessages.js';

const block: DaemonToolTranscriptBlock = {
  kind: 'tool',
  id: 'read',
  toolName: 'Read',
  toolCallId: 'read-1',
  title: 'Read',
  preview: { kind: 'generic' },
  status: 'completed',
  clientReceivedAt: 90_000,
  createdAt: 90_000,
  updatedAt: 99_000,
};

it.each(['ask_user_question', 'ask_user_question_async'])(
  'keeps %s on the observation clock across a ten-minute wait',
  (toolName) => {
    const tool = daemonToolBlockToToolCall(
      { ...block, toolName, startedAt: 1000, completedAt: 601000 },
      false,
    );
    expect(tool.startTime).toBe(block.createdAt);
    expect(tool.endTime).toBe(block.updatedAt);
    expect(tool.durationMs).toBeUndefined();
  },
);

it('keeps the child observation time separate from an unknown duration', () => {
  const child = daemonToolBlockToToolCall(
    { ...block, parentToolCallId: 'agent' },
    false,
  );
  expect(child).toMatchObject({
    subToolTimestamp: block.createdAt,
    startTime: undefined,
    endTime: undefined,
  });
});

it('keeps grouped snapshot boundaries independent of tool execution', () => {
  const todo = { ...block, toolName: 'todo_write' };
  const messages = transcriptBlocksToDaemonMessages([
    { ...todo, status: 'in_progress', updatedAt: 900 },
    { ...todo, id: 'first', updatedAt: 1000 },
    {
      ...todo,
      id: 'second',
      toolCallId: 'second',
      serverTimestamp: 4900,
      completedAt: 5000,
      startedAt: 4800,
      durationMs: 50,
    },
  ]);
  expect(messages).toMatchObject([
    {
      tools: [
        { snapshotTime: 1000, startTime: undefined, endTime: undefined },
        { snapshotTime: 5000, startTime: 4800, endTime: 4850, durationMs: 50 },
      ],
    },
  ]);
});

it.each([
  ['live', 1010, 6020],
  ['replay', 90_000, 90_000],
] as const)('uses the same execution interval on %s', (_, first, last) => {
  const event = {
    type: 'tool.update',
    toolCallId: 'read-1',
    toolName: 'Read',
  } as const;
  const running = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    [
      {
        ...event,
        status: 'in_progress',
        serverTimestamp: 950,
        startedAt: 1000,
      },
    ],
    { now: first },
  );
  const done = reduceDaemonTranscriptEvents(
    running,
    [
      {
        ...event,
        status: 'completed',
        serverTimestamp: 6010,
        durationMs: 5000,
      },
    ],
    { now: last },
  );
  expect(done.blocks[0]).toMatchObject({
    createdAt: first,
    updatedAt: last,
    completedAt: 6010,
  });
  for (const safeToolProjection of [false, true]) {
    expect(
      transcriptBlocksToDaemonMessages(done.blocks, { safeToolProjection }),
    ).toMatchObject([
      {
        timestamp: 950,
        tools: [
          {
            status: 'completed',
            startTime: 1000,
            endTime: 6000,
            durationMs: 5000,
          },
        ],
      },
    ]);
  }
});

it.each([
  [{ startedAt: 0, durationMs: 0, completedAt: 42 }, 0, 0, 0],
  [{ startedAt: 3, completedAt: 3 }, 3, 3, 0],
  [{ startedAt: 3, completedAt: 9, durationMs: -1 }, 3, 9, 6],
  [{ durationMs: 4, completedAt: 9 }, 5, 9, 4],
  [{ durationMs: 4 }, undefined, undefined, 4],
  [{ startedAt: 10, completedAt: 9 }, undefined, 9, undefined],
  [{ startedAt: 10, durationMs: Infinity }, undefined, undefined, undefined],
  [{ serverTimestamp: 50, eventId: 2 }, undefined, undefined, undefined],
  [{}, undefined, undefined, undefined],
] as const)(
  'projects %j without using load time',
  (fields, start, end, duration) => {
    const tool = daemonToolBlockToToolCall({ ...block, ...fields }, false);
    expect(tool.startTime).toBe(start);
    expect(tool.endTime).toBe(end);
    expect(tool.durationMs).toBe(duration);
  },
);

it.each(['failed', 'cancelled', 'canceled'])(
  'retains timing and status for %s',
  (status) => {
    const tool = daemonToolBlockToToolCall(
      { ...block, status, startedAt: 2, durationMs: 8 },
      false,
    );
    expect(tool).toMatchObject({
      startTime: 2,
      endTime: 10,
      durationMs: 8,
      status: status === 'failed' ? 'failed' : 'completed',
    });
    expect(Boolean(tool.wasCancelled)).toBe(status !== 'failed');
  },
);

it('retains a server start across split updates and a later status-only block', () => {
  const frames = [
    { ...block, status: 'running', startedAt: 10, serverTimestamp: 5 },
    { ...block, id: 'done', durationMs: 0 },
    { ...block, id: 'status', completedAt: 45 },
    { ...block, id: 'duplicate' },
  ];
  expect(transcriptBlocksToDaemonMessages(frames)).toMatchObject([
    { tools: [{ startTime: 10, endTime: 10, durationMs: 0 }] },
  ]);
});

it.each([90000, 120000])(
  'clears safe permission load time %i on an untimed result',
  (now) => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          kind: 'permission',
          id: 'approval',
          requestId: 'req',
          sessionId: 'session',
          title: 'Read',
          toolName: 'Read',
          toolCallId: block.toolCallId,
          preview: { kind: 'generic' },
          options: [],
          resolved: 'resolved',
          createdAt: now,
          clientReceivedAt: now,
          updatedAt: now,
        },
        block,
      ],
      { safeToolProjection: true },
    );
    expect(messages).toMatchObject([
      {
        id: 'tg-approval',
        tools: [
          { status: 'completed', startTime: undefined, endTime: undefined },
        ],
      },
    ]);
  },
);

it('never pairs a permission start with a terminal server timestamp', () => {
  const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
    {
      type: 'permission.request',
      requestId: 'req',
      title: 'Read',
      options: [],
      toolCall: { toolCallId: block.toolCallId, toolName: 'Read' },
    },
    { type: 'permission.resolved', requestId: 'req', outcome: 'resolved' },
  ]);
  expect(
    transcriptBlocksToDaemonMessages([
      ...state.blocks,
      { ...block, completedAt: 33 },
    ]),
  ).toMatchObject([
    { tools: [{ status: 'completed', startTime: undefined, endTime: 33 }] },
  ]);
});

it('keeps live starts, replaces both endpoints on merge and preserves transcript order', () => {
  const active = { ...block, status: 'running', startedAt: 30 };
  expect(daemonToolBlockToToolCall(active, false)).toMatchObject({
    startTime: 30,
    endTime: undefined,
  });
  expect(
    transcriptBlocksToDaemonMessages([
      active,
      {
        ...block,
        id: 'other',
        toolCallId: 'other',
        startedAt: 1,
        durationMs: 5,
      },
      { ...block, id: 'done', startedAt: 31, completedAt: 34 },
    ]),
  ).toMatchObject([
    {
      timestamp: 90_000,
      tools: [
        { callId: 'read-1', startTime: 31, endTime: 34, durationMs: 3 },
        { callId: 'other', startTime: 1, endTime: 6 },
      ],
    },
  ]);
});
