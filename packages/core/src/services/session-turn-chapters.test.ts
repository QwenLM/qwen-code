/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildTurnChapters } from './session-turn-chapters.js';

describe('buildTurnChapters', () => {
  it('uses the browser day and elapsed turn gap, retaining untimed turns', () => {
    const turns = [
      { turnId: 'a', timestamp: '2026-12-01T15:59:00Z' },
      { turnId: 'b', timestamp: '2026-12-01T16:01:00Z' },
      { turnId: 'c' },
      { turnId: 'd', timestamp: '2026-12-02T08:01:00Z' },
    ];
    expect(buildTurnChapters(turns, 'Asia/Shanghai')).toEqual([
      {
        start: 0,
        endExclusive: 1,
        firstTurnId: 'a',
        lastTurnId: 'a',
        startTime: turns[0]!.timestamp,
        endTime: turns[0]!.timestamp,
        closed: true,
      },
      {
        start: 1,
        endExclusive: 3,
        firstTurnId: 'b',
        lastTurnId: 'c',
        startTime: turns[1]!.timestamp,
        endTime: turns[1]!.timestamp,
        closed: true,
      },
      {
        start: 3,
        endExclusive: 4,
        firstTurnId: 'd',
        lastTurnId: 'd',
        startTime: turns[3]!.timestamp,
        endTime: turns[3]!.timestamp,
        closed: false,
      },
    ]);
    expect(buildTurnChapters(turns, 'UTC')).toHaveLength(2);
  });

  it('balances the chunks of a long segment and keeps them open together', () => {
    const turns = Array.from({ length: 25 }, (_, index) => ({
      turnId: String(index),
      timestamp: '2026-12-01T16:00:00Z',
    }));
    expect(buildTurnChapters(turns, 'UTC')).toMatchObject([
      { start: 0, endExclusive: 13, closed: false },
      { start: 13, endExclusive: 25, closed: false },
    ]);
  });
});
