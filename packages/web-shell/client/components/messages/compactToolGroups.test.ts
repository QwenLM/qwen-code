/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { mergeCompactToolGroups } from './compactToolGroups';
import { chatTarget } from '../../trajectory/trajectory-links';
import type { Message } from '../../adapters/types';
import type { TrajectoryRow } from '../../trajectory/types';

const thought = {
  id: 'think-1',
  role: 'thinking',
  content: 'pondering',
  sourceRecordIds: ['rec-think'],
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
  });

  it('resolves a folded thought row back to the summary group id', () => {
    const [merged] = mergeCompactToolGroups([thought, group], null);
    const row = {
      kind: 'message',
      thought: true,
      block: { sourceRecordIds: ['rec-think'] },
    } as unknown as TrajectoryRow;
    // The standalone thinking row is gone in compact mode; only the summary
    // exists, and it must be the resolve target.
    const hit = chatTarget([merged!], row);
    expect(hit?.id).toBe(merged!.id);
  });
});
