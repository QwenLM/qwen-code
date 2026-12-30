/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { validateServeTuningBounds } from './serve-option-validation.js';

describe('validateServeTuningBounds idle ACP reclaim threshold', () => {
  it.each([0, 300_000])('accepts %p', (idleAcpReclaimAfterMs) => {
    expect(() =>
      validateServeTuningBounds({ idleAcpReclaimAfterMs }),
    ).not.toThrow();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects %p',
    (idleAcpReclaimAfterMs) => {
      expect(() =>
        validateServeTuningBounds({ idleAcpReclaimAfterMs }),
      ).toThrow(/Invalid idleAcpReclaimAfterMs/u);
    },
  );
});
