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
});
