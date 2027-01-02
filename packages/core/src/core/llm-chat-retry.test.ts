/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveStreamRetryConfig,
  streamRetryDelayMs,
} from './llm-chat-retry.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const BUILT_IN = {
  maxRetries: 2,
  maxContinuationRetries: 3,
  maxToolArgumentStallRetries: 1,
  initialDelayMs: 1000,
  maxDelayMs: 30_000,
};

describe('resolveStreamRetryConfig', () => {
  it('gives a route that sets nothing the built-in budget', () => {
    expect(resolveStreamRetryConfig(undefined)).toEqual(BUILT_IN);
    expect(resolveStreamRetryConfig({} as ContentGeneratorConfig)).toEqual(
      BUILT_IN,
    );
  });

  it('takes what the route sets and leaves the rest at the built-in values', () => {
    expect(
      resolveStreamRetryConfig({
        streamReplayMaxRetries: 0,
        streamContinuationMaxRetries: 5,
        streamRetryInitialDelayMs: 250,
        streamRetryMaxDelayMs: 2_000,
      } as ContentGeneratorConfig),
    ).toEqual({
      maxRetries: 0,
      maxContinuationRetries: 5,
      maxToolArgumentStallRetries: 1,
      initialDelayMs: 250,
      maxDelayMs: 2_000,
    });
  });
});

describe('streamRetryDelayMs', () => {
  const delays = (attempts: number, random: number) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const config = resolveStreamRetryConfig(undefined);
    return Array.from({ length: attempts }, (_, index) =>
      streamRetryDelayMs(config, index + 1),
    );
  };

  it('doubles the delay per attempt up to the cap', () => {
    expect(delays(6, 0.5)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000]);
  });

  it('jitters each step by up to 30% either way, never past the cap', () => {
    expect(delays(6, 1)).toEqual([1300, 2600, 5200, 10_400, 20_800, 30_000]);
    expect(delays(6, 0)).toEqual([700, 1400, 2800, 5600, 11_200, 21_000]);
  });
});
