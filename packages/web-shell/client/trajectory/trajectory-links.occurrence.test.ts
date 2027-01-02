/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { chatTarget, trajectoryTarget } from './trajectory-links';
import type { TrajectoryRow } from './types';
import type { DaemonMessage } from '../adapters/messageTypes';
import { mergeCompactToolGroups } from '../components/messages/compactToolGroups';
import { summaryRunId } from '../components/summaryRunId';

const T = 1_000;

function toolRow(
  key: string,
  callId: string,
  records: string[],
): TrajectoryRow {
  return {
    key,
    kind: 'tool',
    depth: 0,
    turnIndex: 1,
    timing: { durationMs: 10, startedAt: T },
    block: {
      id: key,
      kind: 'tool',
      toolCallId: callId,
      toolName: 'read_file',
      title: 'ReadFile: note.txt',
      status: 'completed',
      sourceRecordIds: records,
    },
  } as unknown as TrajectoryRow;
}

function toolMessage(
  id: string,
  callId: string,
  records: string[],
): DaemonMessage {
  return {
    id,
    role: 'tool_group',
    sourceRecordIds: records,
    tools: [
      { callId, name: 'read_file', toolName: 'read_file', status: 'completed' },
    ],
  } as unknown as DaemonMessage;
}

describe('repeated call ids across windows', () => {
  it('rejects a same-id tool whose persisted records differ, both ways', () => {
    const older = toolRow('older', 'call_1', ['rec-old']);
    const newer = toolRow('newer', 'call_1', ['rec-new']);
    // Each window holds one occurrence, so the id alone looks unambiguous.
    expect(
      trajectoryTarget([newer], { callId: 'call_1', records: ['rec-old'] }),
    ).toBeUndefined();
    expect(
      chatTarget([toolMessage('m-new', 'call_1', ['rec-new'])], older),
    ).toBeUndefined();
  });

  it('still jumps when both sides name the same persisted record', () => {
    const row = toolRow('same', 'call_1', ['rec-1']);
    expect(
      trajectoryTarget([row], { callId: 'call_1', records: ['rec-1'] }),
    ).toBe('same');
    expect(chatTarget([toolMessage('m-1', 'call_1', ['rec-1'])], row)).toEqual({
      id: 'm-1',
      callId: 'call_1',
      records: ['rec-1'],
    });
  });

  it('falls back to the id when a side recorded no source records', () => {
    const row = toolRow('legacy', 'call_1', []);
    expect(trajectoryTarget([row], { callId: 'call_1' })).toBe('legacy');
    expect(chatTarget([toolMessage('m-legacy', 'call_1', [])], row)).toEqual({
      id: 'm-legacy',
      callId: 'call_1',
      records: [],
    });
  });

  it('refuses an id that two rows in one window both carry', () => {
    const rows = [
      toolRow('a', 'call_1', ['rec-a']),
      toolRow('b', 'call_1', ['rec-b']),
    ];
    expect(trajectoryTarget(rows, { callId: 'call_1' })).toBeUndefined();
  });

  it('narrows a folded repeated call id to the clicked tool occurrence', () => {
    const g1 = toolMessage('g-1', 'call_1', ['rec-a']);
    const g2 = toolMessage('g-2', 'call_1', ['rec-b']);
    g1.tools[0]!.sourceRecordIds = ['rec-a'];
    g2.tools[0]!.sourceRecordIds = ['rec-b'];
    const merged = mergeCompactToolGroups([g1, g2], null);
    const rows = [
      toolRow('occ-a', 'call_1', ['rec-a']),
      toolRow('occ-b', 'call_1', ['rec-b']),
    ];
    expect(
      trajectoryTarget(rows, {
        callId: 'call_1',
        records: merged[0]!.tools[0]!.sourceRecordIds,
      }),
    ).toBe('occ-a');
    expect(
      trajectoryTarget(rows, {
        callId: 'call_1',
        records: merged[0]!.tools[1]!.sourceRecordIds,
      }),
    ).toBe('occ-b');
  });

  it('resolves a repeated call id folded into one compact group to that group', () => {
    const merged = mergeCompactToolGroups(
      [
        toolMessage('g-1', 'call_1', ['rec-a']),
        toolMessage('g-2', 'call_1', ['rec-b']),
      ],
      null,
    );
    expect(merged).toHaveLength(1);
    expect(chatTarget(merged, toolRow('occ-a', 'call_1', ['rec-a']))).toEqual({
      id: summaryRunId('g-1'),
      callId: 'call_1',
      records: ['rec-a'],
    });
  });
});
