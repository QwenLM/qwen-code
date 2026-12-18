/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createSseDeltaCoalescer,
  type SseCoalescerEmitMeta,
} from './sse-delta-coalescer.js';

function makeTimestampedDelta(opts: {
  id: number;
  text: string;
  timestamp: number;
}): BridgeEvent {
  return {
    id: opts.id,
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 's1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: opts.text },
        _meta: { timestamp: opts.timestamp },
      },
    },
  };
}

function extractText(event: BridgeEvent): string {
  const data = (
    event as { data?: { update?: { content?: { text?: string } } } }
  ).data;
  return data?.update?.content?.text ?? '';
}

describe('sse-delta-coalescer per-record metadata', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('folds adjacent deltas carrying distinct per-record update timestamps', async () => {
    vi.useFakeTimers();
    const emitted: Array<{ event: BridgeEvent; meta: SseCoalescerEmitMeta }> =
      [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event, meta) => {
        emitted.push({ event, meta });
        return 'settled';
      },
    });

    await coalescer.push(
      makeTimestampedDelta({ id: 1, text: 'a', timestamp: 100 }),
    );
    await coalescer.push(
      makeTimestampedDelta({ id: 2, text: 'b', timestamp: 200 }),
    );
    await vi.advanceTimersByTimeAsync(12);
    await coalescer.flush();

    expect(emitted).toHaveLength(1);
    expect(extractText(emitted[0]!.event)).toBe('ab');
    expect(emitted[0]!.event.id).toBe(2);
    expect(
      (
        emitted[0]!.event as unknown as {
          data: { update: { _meta: unknown } };
        }
      ).data.update._meta,
    ).toEqual({ timestamp: 100 });
  });

  it('flushes idle low-cadence batches at 0ms while coalescing rapid active bursts for windowMs', async () => {
    vi.useFakeTimers();
    const emitted: Array<{ text: string; atMs: number; id?: number }> = [];
    const t0 = Date.now();
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push({
          text: extractText(event),
          atMs: Date.now() - t0,
          id: event.id,
        });
        return 'settled';
      },
    });

    // ACP-like 24ms cadence: each idle batch flushes at 0ms (no +12ms hold).
    await coalescer.push(
      makeTimestampedDelta({ id: 1, text: 'batch1', timestamp: 10 }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(emitted).toEqual([{ text: 'batch1', atMs: 0, id: 1 }]);

    await vi.advanceTimersByTimeAsync(24);
    await coalescer.push(
      makeTimestampedDelta({ id: 2, text: 'batch2', timestamp: 34 }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(emitted).toEqual([
      { text: 'batch1', atMs: 0, id: 1 },
      { text: 'batch2', atMs: 24, id: 2 },
    ]);

    // Rapid follow-up within `< windowMs` enters the active 12ms window and folds.
    await vi.advanceTimersByTimeAsync(2);
    await coalescer.push(
      makeTimestampedDelta({ id: 3, text: 'r1', timestamp: 36 }),
    );
    await vi.advanceTimersByTimeAsync(2);
    await coalescer.push(
      makeTimestampedDelta({ id: 4, text: 'r2', timestamp: 38 }),
    );
    await vi.advanceTimersByTimeAsync(2);
    await coalescer.push(
      makeTimestampedDelta({ id: 5, text: 'r3', timestamp: 40 }),
    );
    // Still buffered at elapsed 4ms (< 12ms).
    expect(emitted).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(8);
    await coalescer.flush();
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toEqual({ text: 'r1r2r3', atMs: 38, id: 5 });
  });
});
