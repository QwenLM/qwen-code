/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  chatTarget,
  parallelGroup,
  trajectoryTarget,
} from './trajectory-links';
import type { TrajectoryMessageRow, TrajectoryToolRow } from './types';

function tool(
  key: string,
  startedAt?: number,
  durationMs = 10,
  parentToolCallId?: string,
): TrajectoryToolRow {
  return {
    kind: 'tool',
    key,
    turnIndex: 1,
    depth: 0,
    timing: { startedAt, durationMs },
    block: {
      kind: 'tool',
      toolCallId: key,
      parentToolCallId,
    } as TrajectoryToolRow['block'],
  };
}

it('groups only connected, measured overlaps within one turn and parent', () => {
  const a = tool('a', 10);
  const b = tool('b', 19);
  const c = tool('c', 27);
  const touching = tool('d', 37);
  const rows = [
    c,
    tool('x', 15, 80, 'parent'),
    touching,
    tool('zero', 13, 0),
    a,
    b,
    tool('unknown'),
    { ...tool('next', 15, 100), turnIndex: 2 },
  ];
  expect(parallelGroup(rows, b)).toEqual({
    members: [a, b, c],
    durationMs: 27,
  });
  expect(parallelGroup(rows, touching)).toBeUndefined();
  expect(trajectoryTarget(rows, { callId: 'b' })).toBe('b');
  expect(trajectoryTarget([b, b], { callId: 'b' })).toBeUndefined();
});

it('requires occurrence evidence for overview jumps but not legacy links', () => {
  const other = tool('reused');
  const target = { callId: 'reused', records: ['second'] };
  expect(trajectoryTarget([other], target)).toBe('reused');
  const strict = { ...target, requireRecords: true };
  expect(trajectoryTarget([other], strict)).toBeUndefined();
  other.block.sourceRecordIds = ['first'];
  expect(trajectoryTarget([other], strict)).toBeUndefined();
  const match = { ...tool('reused'), key: 'second-call', turnIndex: 2 };
  match.block.sourceRecordIds = ['second'];
  expect(trajectoryTarget([other, match], strict)).toBe('second-call');
  expect(trajectoryTarget([match, match], strict)).toBeUndefined();
});

it('rejects ordinal collisions, duplicate records and same-record thoughts', () => {
  const row: TrajectoryMessageRow = {
    kind: 'message',
    key: 'answer',
    depth: 0,
    turnIndex: 1,
    thought: false,
    block: { id: '1', sourceRecordIds: ['r'] } as TrajectoryMessageRow['block'],
  };
  const message = {
    role: 'assistant' as const,
    content: 'same',
    id: '1',
    sourceRecordIds: ['other'],
  };
  expect(chatTarget([message], row)).toBeUndefined();
  const hit = { ...message, id: '2', sourceRecordIds: ['r'] };
  expect(chatTarget([message, hit], row)?.id).toBe('2');
  expect(chatTarget([hit, hit], row)).toBeUndefined();
  expect(
    trajectoryTarget([row, { ...row, thought: true }], { records: ['r'] }),
  ).toBe('answer');
  expect(trajectoryTarget([row, row], { records: ['r'] })).toBeUndefined();
  expect(trajectoryTarget([row], { records: [] })).toBeUndefined();
});

it('matches Managed tools by toolCallId and returns the chat-side callId', () => {
  const row1: TrajectoryToolRow = {
    kind: 'tool',
    key: 'tool:call-1#1',
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'tool',
      toolCallId: 'call-1',
      sourceRecordIds: ['item_tool_1'],
    } as TrajectoryToolRow['block'],
  };
  const row2: TrajectoryToolRow = {
    kind: 'tool',
    key: 'tool:call-1#2',
    turnIndex: 2,
    depth: 0,
    block: {
      kind: 'tool',
      toolCallId: 'call-1',
      sourceRecordIds: ['item_tool_2'],
    } as TrajectoryToolRow['block'],
  };
  const group = {
    id: 'summary-run:g1',
    role: 'tool_group' as const,
    sourceRecordIds: ['item_tool_1', 'item_tool_2'],
    tools: [
      {
        callId: 'turn-1:item_tool_1',
        toolCallId: 'call-1',
        toolName: 'read_file',
        status: 'completed' as const,
        sourceRecordIds: ['item_tool_1'],
      },
      {
        callId: 'turn-2:item_tool_2',
        toolCallId: 'call-1',
        toolName: 'read_file',
        status: 'completed' as const,
        sourceRecordIds: ['item_tool_2'],
      },
    ],
  };

  expect(chatTarget([group], row1)).toEqual({
    id: 'summary-run:g1',
    callId: 'turn-1:item_tool_1',
    records: ['item_tool_1'],
  });
  expect(chatTarget([group], row2)).toEqual({
    id: 'summary-run:g1',
    callId: 'turn-2:item_tool_2',
    records: ['item_tool_2'],
  });
  expect(
    trajectoryTarget([row1, row2], {
      callId: 'call-1',
      records: ['item_tool_2'],
    }),
  ).toBe('tool:call-1#2');
});

it('disambiguates same-item assistant and folded thinking segments by segmentId', () => {
  const first: TrajectoryMessageRow = {
    kind: 'message',
    key: 'asst-1',
    depth: 0,
    turnIndex: 1,
    thought: false,
    block: {
      id: 'b1',
      segmentId: 'part_t1_output_text_10',
      sourceRecordIds: ['item_t1_assistant'],
    } as TrajectoryMessageRow['block'],
  };
  const second: TrajectoryMessageRow = {
    kind: 'message',
    key: 'asst-2',
    depth: 0,
    turnIndex: 1,
    thought: false,
    block: {
      id: 'b2',
      segmentId: 'part_t1_output_text_12',
      sourceRecordIds: ['item_t1_assistant'],
    } as TrajectoryMessageRow['block'],
  };
  const thought1: TrajectoryMessageRow = {
    kind: 'message',
    key: 'think-1',
    depth: 0,
    turnIndex: 1,
    thought: true,
    block: {
      id: 't1',
      segmentId: 'part_t1_reasoning_9',
      sourceRecordIds: ['item_t1_assistant'],
    } as TrajectoryMessageRow['block'],
  };
  const thought2: TrajectoryMessageRow = {
    kind: 'message',
    key: 'think-2',
    depth: 0,
    turnIndex: 1,
    thought: true,
    block: {
      id: 't2',
      segmentId: 'part_t1_reasoning_11',
      sourceRecordIds: ['item_t1_assistant'],
    } as TrajectoryMessageRow['block'],
  };

  expect(
    trajectoryTarget([first, second], { records: ['item_t1_assistant'] }),
  ).toBeUndefined();
  expect(
    trajectoryTarget([first, second], {
      records: ['item_t1_assistant'],
      segmentId: 'part_t1_output_text_12',
    }),
  ).toBe('asst-2');

  const messages = [
    {
      id: 'msg-asst-1',
      role: 'assistant' as const,
      content: 'first',
      sourceRecordIds: ['item_t1_assistant'],
      segmentId: 'part_t1_output_text_10',
    },
    {
      id: 'msg-asst-2',
      role: 'assistant' as const,
      content: 'second',
      sourceRecordIds: ['item_t1_assistant'],
      segmentId: 'part_t1_output_text_12',
    },
    {
      id: 'summary-run:g1',
      role: 'tool_group' as const,
      tools: [],
      thoughts: [
        {
          id: 'think-msg-1',
          content: 'first thought',
          sourceRecordIds: ['item_t1_assistant'],
          segmentId: 'part_t1_reasoning_9',
        },
      ],
    },
    {
      id: 'summary-run:g2',
      role: 'tool_group' as const,
      tools: [],
      thoughts: [
        {
          id: 'think-msg-2',
          content: 'second thought',
          sourceRecordIds: ['item_t1_assistant'],
          segmentId: 'part_t1_reasoning_11',
        },
      ],
    },
  ];
  expect(chatTarget(messages, first)?.id).toBe('msg-asst-1');
  expect(chatTarget(messages, second)?.id).toBe('msg-asst-2');
  expect(chatTarget(messages, thought1)?.id).toBe('summary-run:g1');
  expect(chatTarget(messages, thought2)?.id).toBe('summary-run:g2');
});

it('matches whitespace-padded tool call ids on both sides', () => {
  const row: TrajectoryToolRow = {
    kind: 'tool',
    key: 'tool:call-padded',
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'tool',
      toolCallId: '  call-padded  ',
      sourceRecordIds: ['item_tool_1'],
    } as TrajectoryToolRow['block'],
  };
  const messages = [
    {
      id: 'msg-1',
      role: 'tool_group' as const,
      sourceRecordIds: ['item_tool_1'],
      tools: [
        {
          callId: 'turn-1:item_tool_1',
          toolCallId: ' call-padded ',
          toolName: 'read_file',
          status: 'completed' as const,
          sourceRecordIds: ['item_tool_1'],
        },
      ],
    },
  ];

  expect(
    trajectoryTarget([row], {
      callId: ' call-padded ',
      records: ['item_tool_1'],
    }),
  ).toBe('tool:call-padded');
  expect(chatTarget(messages, row)).toEqual({
    id: 'msg-1',
    callId: 'turn-1:item_tool_1',
    records: ['item_tool_1'],
  });
});

it('drops the tool call id when one message holds two matching occurrences', () => {
  const row: TrajectoryToolRow = {
    kind: 'tool',
    key: 'tool:call-shared',
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'tool',
      toolCallId: 'call-shared',
      sourceRecordIds: ['item_tool_x'],
    } as TrajectoryToolRow['block'],
  };
  const messages = [
    {
      id: 'msg-one',
      role: 'tool_group' as const,
      timestamp: 1,
      sourceRecordIds: ['item_tool_x'],
      tools: [
        {
          callId: 'turn-1:item_tool_x',
          toolCallId: 'call-shared',
          toolName: 'read_file',
          status: 'completed' as const,
          sourceRecordIds: ['item_tool_x'],
        },
        {
          callId: 'turn-1:item_tool_x:retry',
          toolCallId: 'call-shared',
          toolName: 'read_file',
          status: 'completed' as const,
          sourceRecordIds: ['item_tool_x'],
        },
      ],
    },
  ];

  expect(chatTarget(messages, row)).toEqual({
    id: 'msg-one',
    callId: undefined,
    records: ['item_tool_x'],
  });
});
