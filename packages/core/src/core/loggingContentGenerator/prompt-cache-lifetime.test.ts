/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../../utils/auth-type.js';
import { requestedCacheLifetimeMs } from './prompt-cache-lifetime.js';

const MINUTE = 60_000;

describe('requestedCacheLifetimeMs', () => {
  it.each([
    [{}, 5 * MINUTE],
    [{ cacheRetention: 'ephemeral' as const }, 5 * MINUTE],
    [{ cacheRetention: '1h' as const }, 60 * MINUTE],
    [
      {
        cacheRetention: '1h' as const,
        cacheRetentionByBlock: { 'user.last': 'ephemeral' as const },
      },
      5 * MINUTE,
    ],
    [{ cacheRetentionByBlock: { 'user.last': '1h' as const } }, 60 * MINUTE],
    [{ cacheRetention: '1h' as const, enableCacheControl: false }, undefined],
  ])('reads the Anthropic trailing-message lifetime from %j', (config, ms) => {
    expect(
      requestedCacheLifetimeMs({ authType: AuthType.USE_ANTHROPIC, ...config }),
    ).toBe(ms);
  });

  it('leaves other providers unknown', () => {
    expect(
      requestedCacheLifetimeMs({
        authType: AuthType.USE_OPENAI,
        cacheRetention: '1h',
      }),
    ).toBeUndefined();
  });
});
