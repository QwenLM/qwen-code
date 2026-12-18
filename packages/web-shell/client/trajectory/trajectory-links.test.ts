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
