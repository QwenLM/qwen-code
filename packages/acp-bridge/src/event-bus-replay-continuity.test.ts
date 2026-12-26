/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { EventBus } from './eventBus.js';
import { TurnBoundaryCompactionEngine } from './replay/compactionEngine.js';

function publishChunk(bus: EventBus, text: string): void {
  bus.publish({
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
  });
}

describe('EventBus replay continuity', () => {
  it('rejects cursors whose missed frames were evicted or reset', () => {
    const bus = new EventBus(1, undefined, new TurnBoundaryCompactionEngine());
    expect(bus.canReplayFrom(0)).toBe(true);
    publishChunk(bus, 'first');
    expect(bus.canReplayFrom(0)).toBe(true);
    publishChunk(bus, 'second');
    expect(bus.canReplayFrom(0)).toBe(false);
    expect(bus.canReplayFrom(1)).toBe(true);

    bus.resetReplay();
    expect(bus.canReplayFrom(1)).toBe(false);
    bus.close();
    expect(bus.canReplayFrom(1)).toBe(false);
  });
});
