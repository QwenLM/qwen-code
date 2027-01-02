/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import { makeTurnComplete } from './compactionEngine.test-helpers.js';

describe('TurnBoundaryCompactionEngine status-less tool updates', () => {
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
