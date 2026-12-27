/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { countUsageTotalTokens } from './subagent-sdk-events.js';

describe('countUsageTotalTokens', () => {
  it('sums input_tokens and output_tokens without double-counting cache subsets', () => {
    const usage = {
      input_tokens: 1000,
      output_tokens: 250,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 150,
    };
    expect(countUsageTotalTokens(usage)).toBe(1250);
  });

  it('returns 0 for missing or partial usage objects', () => {
    expect(countUsageTotalTokens(undefined)).toBe(0);
    expect(countUsageTotalTokens({})).toBe(0);
    expect(countUsageTotalTokens({ input_tokens: 42 })).toBe(42);
    expect(countUsageTotalTokens({ output_tokens: 7 })).toBe(7);
  });
});
