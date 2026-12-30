/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatTurnReceipt } from './use-turn-receipt.js';

describe('formatTurnReceipt', () => {
  it('suppresses trivial instant local commands', () => {
    expect(formatTurnReceipt({ durationMs: 120, toolCalls: 0 })).toBeNull();
    expect(formatTurnReceipt({ durationMs: 0, toolCalls: 0 })).toBeNull();
  });

  it('formats duration, tool count, and generation speed cleanly', () => {
    expect(
      formatTurnReceipt({
        durationMs: 4200,
        toolCalls: 3,
        tokensPerSecond: 21.86,
      }),
    ).toBe('4.2s · 3 tools · 21.9 tok/s');

    expect(
      formatTurnReceipt({
        durationMs: 1200,
        toolCalls: 1,
      }),
    ).toBe('1.2s · 1 tool');

    expect(
      formatTurnReceipt({
        durationMs: 2400,
        toolCalls: 0,
        tokensPerSecond: 18.5,
      }),
    ).toBe('2.4s · 18.5 tok/s');
  });
});
