/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cache-write token reporting.
 *
 * The reported field used to read `cache_creation_input_tokens` only. Production
 * had it positive on 4 of 1,685,580 task_ended rows in a day, against cache reads
 * positive on 1,437,052 of them — a cache being read but never written, which
 * cannot happen. The writes were in the `cache_creation` breakdown all along.
 */

import { describe, expect, it } from 'vitest';
import { getCacheWriteTokens } from './task-statistics.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';

/** Minimal usage object; only the cache fields matter to this function. */
function usage(over: Partial<NonNullableUsage>): NonNullableUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    iterations: [],
    ...over,
  } as NonNullableUsage;
}

describe('getCacheWriteTokens', () => {
  it('uses the flat field when the provider fills it', () => {
    expect(
      getCacheWriteTokens(usage({ cache_creation_input_tokens: 1_234 })),
    ).toBe(1_234);
  });

  it('falls back to the ephemeral breakdown, which is where the writes actually were', () => {
    expect(
      getCacheWriteTokens(
        usage({
          cache_creation: {
            ephemeral_1h_input_tokens: 800,
            ephemeral_5m_input_tokens: 200,
          },
        }),
      ),
    ).toBe(1_000);
  });

  it('does not add the two when both are present', () => {
    // Double-counting is the failure mode of the obvious fix, so it is asserted
    // rather than left to the comment.
    expect(
      getCacheWriteTokens(
        usage({
          cache_creation_input_tokens: 500,
          cache_creation: {
            ephemeral_1h_input_tokens: 500,
            ephemeral_5m_input_tokens: 0,
          },
        }),
      ),
    ).toBe(500);
  });

  it('reports zero when nothing wrote cache', () => {
    expect(getCacheWriteTokens(usage({}))).toBe(0);
  });

  it('survives a missing breakdown object', () => {
    const u = usage({});
    delete (u as { cache_creation?: unknown }).cache_creation;
    expect(getCacheWriteTokens(u)).toBe(0);
  });

  it('ignores non-numeric values rather than producing NaN', () => {
    const u = usage({});
    (u as unknown as { cache_creation: Record<string, unknown> }).cache_creation =
      { ephemeral_1h_input_tokens: 'x', ephemeral_5m_input_tokens: 7 };
    expect(getCacheWriteTokens(u)).toBe(7);
  });
});
