/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildModelSwitchedEventData } from './session-timeline-events.js';

describe('buildModelSwitchedEventData', () => {
  it('ignores non-array advertised models', () => {
    expect(
      buildModelSwitchedEventData({
        sessionId: 's',
        modelId: 'm',
        previousModelId: 'p',
        modelsState: { availableModels: {} },
      }),
    ).toEqual({
      sessionId: 's',
      modelId: 'm',
      previousModelId: 'p',
    });
  });
});
