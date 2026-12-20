/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../eventBus.js';

describe('EventBus status observers', () => {
  it('keeps publish() non-throwing and still accepts the event when onPublish throws', () => {
    const onPublish = vi.fn(() => {
      throw new Error('observer boom');
    });
    const bus = new EventBus(10, undefined, undefined, { onPublish });
    try {
      // The never-throws contract is what protects BridgeClient's
      // daemon-wide pending-map mutation, which runs before publish().
      const first = bus.publish({ type: 'foo', data: 1 });
      const second = bus.publish({ type: 'foo', data: 2 });
      expect(first?.type).toBe('foo');
      expect(second?.id).toBe((first?.id ?? 0) + 1);
      expect(onPublish).toHaveBeenCalledTimes(2);
    } finally {
      bus.close();
    }
  });

  it('fires onClose exactly once and keeps close() non-throwing when it throws', () => {
    const onClose = vi.fn(() => {
      throw new Error('close boom');
    });
    const bus = new EventBus(10, undefined, undefined, { onClose });
    expect(() => bus.close()).not.toThrow();
    expect(() => bus.close()).not.toThrow();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stops observing publishes once the bus is closed', () => {
    const onPublish = vi.fn();
    const bus = new EventBus(10, undefined, undefined, { onPublish });
    bus.publish({ type: 'foo', data: 1 });
    expect(onPublish).toHaveBeenCalledTimes(1);
    bus.close();
    expect(bus.publish({ type: 'foo', data: 2 })).toBeUndefined();
    expect(onPublish).toHaveBeenCalledTimes(1);
  });
});
