/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { attachTurnOutputs, groupParallelAgents } from '../MessageList';
import { getArtifactsByTurn } from '../artifacts/turnOutputSelectors';
import {
  mergeCompactToolGroups,
  splitStandaloneToolGroups,
} from './compactToolGroups';
import { chatTarget } from '../../trajectory/trajectory-links';
import type { Message } from '../../adapters/types';
import type { TrajectoryRow } from '../../trajectory/types';

const thought = {
  id: 'think-1',
  role: 'thinking',
  content: 'pondering',
  sourceRecordIds: ['rec-think'],
  segmentId: 'seg-think-1',
  timestamp: 1,
} as unknown as Message;
const group = {
  id: 'tg-1',
  role: 'tool_group',
  tools: [{ callId: 'call_1', toolName: 'read_file', status: 'completed' }],
  sourceRecordIds: ['rec-tool'],
  timestamp: 2,
} as unknown as Message;

describe('compact fold keeps occurrence identity', () => {
  it('carries the run records and the thought records onto the summary', () => {
    const [merged] = mergeCompactToolGroups([thought, group], null);
    expect(merged!.role).toBe('tool_group');
    expect(merged!.sourceRecordIds).toEqual(
      expect.arrayContaining(['rec-think', 'rec-tool']),
    );
    expect(merged!.thoughts?.[0]?.sourceRecordIds).toEqual(['rec-think']);
    expect(merged!.thoughts?.[0]?.segmentId).toBe('seg-think-1');
  });

  it('resolves a folded thought row back to the summary group id', () => {
    const [merged] = mergeCompactToolGroups([thought, group], null);
    const row = {
      kind: 'message',
      thought: true,
      block: { sourceRecordIds: ['rec-think'], segmentId: 'seg-think-1' },
    } as unknown as TrajectoryRow;
    // The standalone thinking row is gone in compact mode; only the summary
    // exists, and it must be the resolve target.
    const hit = chatTarget([merged!], row);
    expect(hit?.id).toBe(merged!.id);
  });
});

it('keeps one artifact after the reply as compact history loads', () => {
  const page: Message[] = [
    thought,
    group,
    { role: 'assistant', id: 'a1', content: 'Done' },
  ];
  const user: Message = { role: 'user', id: 'u1', content: 'Run' };
  for (const messages of [page, [user, ...page]]) {
    const artifacts = getArtifactsByTurn(messages, [
      {
        id: 'art1',
        kind: 'file',
        title: 'Report.md',
        storage: 'managed',
        managedId: 'example:one',
        source: 'tool',
        status: 'available',
        toolCallId: 'call_1',
        retention: 'ephemeral',
        clientRetained: false,
        createdAt: '2026-10-22',
        updatedAt: '2026-10-22',
      },
    ]);
    const compact = mergeCompactToolGroups(
      splitStandaloneToolGroups(messages),
      null,
    );
    const items = attachTurnOutputs(
      groupParallelAgents(compact),
      false,
      undefined,
      artifacts,
    );

    expect(items.filter((item) => item.type === 'turn_outputs')).toHaveLength(
      1,
    );
    expect(items.slice(-2)).toMatchObject([
      { type: 'message', message: { id: 'a1' } },
      { type: 'turn_outputs', artifacts: [{ id: 'art1' }] },
    ]);
  }
});
