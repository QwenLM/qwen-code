/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import { makeTurnComplete } from './compactionEngine.test-helpers.js';

describe('TurnBoundaryCompactionEngine status-less tool updates', () => {
  it('keeps approval snapshots in order while folding later tool output', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const first = '2f000000-0000-4000-8000-000000000003';
    const next = '2f000000-0000-4000-8000-000000000004';
    const meta = (id: string, result: string) => ({
      autoApproval: { id, result, source: 'classifier', stages: [] },
    });
    const updates = [
      { status: 'pending', _meta: meta(first, 'fallback') },
      { status: 'in_progress', _meta: meta(first, 'reviewing') },
      { _meta: meta(next, 'reviewing') },
      {
        sessionUpdate: 'tool_call',
        status: 'completed',
        _meta: meta(next, 'approved'),
      },
      { rawOutput: 'done' },
    ];
    updates.forEach((update, index) =>
      engine.ingest({
        id: index + 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc1',
            ...update,
          },
        },
      }),
    );
    engine.ingest(makeTurnComplete(6));

    const frames = engine.snapshot().compactedTurns;
    expect(frames.map((event) => event.id)).toEqual([1, 2, 3, 5, 6]);
    expect(frames[0]?.data).toMatchObject({
      update: { sessionUpdate: 'tool_call', ...updates[0] },
    });
    expect(frames[3]?.data).toMatchObject({
      update: {
        ...updates[3],
        sessionUpdate: 'tool_call_update',
        rawOutput: 'done',
      },
    });
  });

  it.each([
    ['title', 'Read config.yaml'],
    ['kind', 'fetch'],
    ['rawInput', { path: 'a' }],
    ['rawOutput', 'ok'],
    ['locations', [{ path: 'a.ts', line: 1 }]],
  ])('merges a single-field %s update', (field, value) => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          status: 'in_progress',
          kind: 'read',
          title: 'Initial',
        },
      },
    });
    engine.ingest({
      v: 1,
      id: 2,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          [field]: value,
        },
      },
    });
    engine.ingest(makeTurnComplete(3));

    const frames = engine.snapshot().compactedTurns;
    expect(frames).toHaveLength(2);
    const data = frames[0]!.data as { update: Record<string, unknown> };
    expect(data.update['sessionUpdate']).toBe('tool_call');
    expect(data.update[field]).toEqual(value);
  });
});
