/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  backgroundNoticePolicy,
  INTERIM_MONITOR_MIN_TURN_INTERVAL_MS,
  interimTurnWaitMs,
} from './background-notice-policy.js';

const events = { type: 'mcp_events' };

describe('backgroundNoticePolicy', () => {
  it.each([
    ['tui', { interim: false }, true, false, false],
    ['acp', { interim: false }, true, false, false],
    ['acp', { interim: false, source: events }, true, false, false],
    ['tui', { interim: true, source: events }, true, true, false],
    ['acp', { interim: true, source: events }, true, true, true],
    ['tui', { interim: true }, true, true, false],
    ['acp', { interim: true }, false, true, false],
  ] as const)(
    '%s %j: deliver %s, gated %s, coalesce %s',
    (surface, notice, deliver, gated, coalesce) => {
      expect(backgroundNoticePolicy(surface, notice)).toEqual({
        deliver,
        gated,
        coalesce,
      });
    },
  );
});

describe('interimTurnWaitMs', () => {
  it('waits out the rest of the interval since the last interim turn', () => {
    expect(interimTurnWaitMs(0, 50_000)).toBe(0);
    expect(interimTurnWaitMs(50_000, 53_000)).toBe(
      INTERIM_MONITOR_MIN_TURN_INTERVAL_MS - 3_000,
    );
    expect(
      interimTurnWaitMs(50_000, 50_000 + INTERIM_MONITOR_MIN_TURN_INTERVAL_MS),
    ).toBe(0);
  });
});
