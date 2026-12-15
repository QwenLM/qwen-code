/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { runWithConcurrency } from './concurrency.js';

describe('runWithConcurrency', () => {
  it('bounds peak concurrency and visits every item', async () => {
    const items = Array.from({ length: 25 }, (_, i) => i);
    const seen = new Set<number>();
    let active = 0;
    let peak = 0;
    await runWithConcurrency(items, 4, async (item, index) => {
      expect(item).toBe(index);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      seen.add(item);
      active -= 1;
    });
    expect(peak).toBe(4);
    expect(seen.size).toBe(25);
  });

  it('stops starting new items once shouldStop turns true', async () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    let started = 0;
    let stop = false;
    await runWithConcurrency(
      items,
      2,
      async () => {
        started += 1;
        if (started === 3) stop = true;
        await new Promise((resolve) => setTimeout(resolve, 2));
      },
      { shouldStop: () => stop },
    );
    expect(started).toBeLessThan(items.length);
  });

  it('rejects immediately on a pre-aborted signal and halts mid-flight on abort', async () => {
    const preAborted = new AbortController();
    const reason = new Error('pre-aborted');
    preAborted.abort(reason);
    let preCalls = 0;
    await expect(
      runWithConcurrency(
        [1, 2, 3],
        2,
        async () => {
          preCalls += 1;
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toBe(reason);
    expect(preCalls).toBe(0);

    const midController = new AbortController();
    const midReason = new Error('mid-abort');
    let midCalls = 0;
    await expect(
      runWithConcurrency(
        Array.from({ length: 20 }, (_, i) => i),
        2,
        async () => {
          midCalls += 1;
          if (midCalls === 3) {
            midController.abort(midReason);
          }
          await new Promise((resolve) => setTimeout(resolve, 2));
        },
        { signal: midController.signal },
      ),
    ).rejects.toBe(midReason);
    expect(midCalls).toBeLessThan(20);
  });
});
