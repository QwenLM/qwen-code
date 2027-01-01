/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { recordedUsageTokens } from './usage-recording.js';

const coerced = {
  promptTokenCount: 1000,
  totalTokenCount: 1000,
  candidatesTokenCount: 0,
  cachedContentTokenCount: 0,
  thoughtsTokenCount: 0,
};

describe('recordedUsageTokens', () => {
  it('keeps an unreported side absent so replay can mark it missing', () => {
    const recorded = recordedUsageTokens(
      { promptTokenCount: 1000, totalTokenCount: 1000 },
      coerced,
    );
    expect(recorded).toEqual({ promptTokenCount: 1000, totalTokenCount: 1000 });
    expect(recorded?.candidatesTokenCount).toBeUndefined();
  });

  it('still coerces hostile reported values to a measured zero', () => {
    const recorded = recordedUsageTokens(
      {
        promptTokenCount: 1000,
        totalTokenCount: 1000,
        candidatesTokenCount: -5,
      },
      coerced,
    );
    expect(recorded?.candidatesTokenCount).toBe(0);
  });

  it('preserves a measured zero as reported', () => {
    const recorded = recordedUsageTokens(
      {
        promptTokenCount: 1000,
        totalTokenCount: 1000,
        candidatesTokenCount: 0,
      },
      coerced,
    );
    expect(recorded?.candidatesTokenCount).toBe(0);
  });

  it('passes raw usage through when nothing was coerced', () => {
    const raw = { promptTokenCount: 7, totalTokenCount: 7 };
    expect(recordedUsageTokens(raw, undefined)).toBe(raw);
    expect(recordedUsageTokens(undefined, coerced)).toBeUndefined();
  });
});
