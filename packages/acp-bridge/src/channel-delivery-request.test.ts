/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isScheduledDeliveryStage } from './channel-delivery-request.js';
import { scheduledDeliveryId } from './status.js';

describe('scheduled delivery stages', () => {
  it('gives only the final message an id of its own', () => {
    expect(scheduledDeliveryId('task-1', 2_000)).toBe('task-1:2000');
    expect(scheduledDeliveryId('task-1', 2_000, 'interim')).toBe('task-1:2000');
    expect(scheduledDeliveryId('task-1', 2_000, 'final')).toBe(
      'task-1:2000:final',
    );
  });

  it('accepts no other stage', () => {
    expect(['interim', 'final'].every(isScheduledDeliveryStage)).toBe(true);
    expect(
      ['', 'last', 1, null, undefined].some(isScheduledDeliveryStage),
    ).toBe(false);
  });
});
