/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MODEL_ROUTE_HEALTH_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import { isModelRouteHealthRequested } from './model-route-health-capability.js';

describe('isModelRouteHealthRequested', () => {
  it('accepts only explicit capability values 1 or true', () => {
    expect(
      isModelRouteHealthRequested({
        [MODEL_ROUTE_HEALTH_META_KEY]: 1,
      }),
    ).toBe(true);
    expect(
      isModelRouteHealthRequested({
        [MODEL_ROUTE_HEALTH_META_KEY]: true,
      }),
    ).toBe(true);
  });

  it('rejects missing, falsy, and loosely matching values', () => {
    expect(isModelRouteHealthRequested(undefined)).toBe(false);
    expect(isModelRouteHealthRequested({})).toBe(false);
    expect(
      isModelRouteHealthRequested({
        [MODEL_ROUTE_HEALTH_META_KEY]: 0,
      }),
    ).toBe(false);
    expect(
      isModelRouteHealthRequested({
        [MODEL_ROUTE_HEALTH_META_KEY]: '1',
      }),
    ).toBe(false);
    expect(
      isModelRouteHealthRequested({
        [MODEL_ROUTE_HEALTH_META_KEY]: false,
      }),
    ).toBe(false);
  });
});
