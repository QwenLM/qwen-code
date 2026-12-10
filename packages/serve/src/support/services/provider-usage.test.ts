/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseProviderUsage } from './provider-usage.js';

describe('parseProviderUsage', () => {
  it('reads the realtime shape', () => {
    expect(
      parseProviderUsage({
        duration: 2,
        total_tokens: 60,
        input_tokens: 44,
        output_tokens: 16,
        input_tokens_details: { text_tokens: 3, audio_tokens: 41 },
      }),
    ).toEqual({
      inputTokens: 44,
      outputTokens: 16,
      cachedTokens: 0,
      totalTokens: 60,
    });
  });

  it('reads the chat-completions shape with cached tokens', () => {
    expect(
      parseProviderUsage({
        prompt_tokens: 60,
        completion_tokens: 16,
        prompt_tokens_details: { audio_tokens: 60, cached_tokens: 12 },
        seconds: 2,
      }),
    ).toEqual({
      inputTokens: 60,
      outputTokens: 16,
      cachedTokens: 12,
      totalTokens: 76,
    });
  });

  it('never reports more cached tokens than input tokens', () => {
    expect(
      parseProviderUsage({
        input_tokens: 5,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: 9 },
      })?.cachedTokens,
    ).toBe(5);
  });

  it.each([
    undefined,
    null,
    [],
    { duration: 3 },
    { input_tokens: 10 },
    { input_tokens: -1, output_tokens: 2 },
    { prompt_tokens: 1.5, completion_tokens: 2 },
    { input_tokens: '10', output_tokens: 2 },
  ])('returns undefined for %j', (raw) => {
    expect(parseProviderUsage(raw)).toBeUndefined();
  });
});
