/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { mapBounded, mapSettledBounded } from '../concurrency.js';
import { DEFAULT_SESSION_BATCH_CONCURRENCY } from './session-archive.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('bounded concurrency mappers', () => {
  it('exports a positive bounded default session batch concurrency', () => {
    expect(DEFAULT_SESSION_BATCH_CONCURRENCY).toBe(4);
  });

  it('returns an empty array without invoking fn for empty inputs', async () => {
    const fn = vi.fn(async (value: number) => value);

    await expect(mapSettledBounded([], 4, fn)).resolves.toEqual([]);
    await expect(mapBounded([], 4, fn)).resolves.toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs fewer items than concurrency synchronously without extra yields', async () => {
    const started: number[] = [];
    const immediateSpy = vi.spyOn(globalThis, 'setImmediate');

    try {
      const pending = mapSettledBounded([10, 20], 4, async (item) => {
        started.push(item);
        return item * 2;
      });

      expect(started).toEqual([10, 20]);
      await expect(pending).resolves.toEqual([
        { status: 'fulfilled', value: 20 },
        { status: 'fulfilled', value: 40 },
      ]);
      expect(immediateSpy).not.toHaveBeenCalled();
    } finally {
      immediateSpy.mockRestore();
    }
  });

  it('caps in-flight concurrency and preserves input order under variable latency', async () => {
    const items = Array.from({ length: 32 }, (_, index) => index);
    let inFlight = 0;
    let maxInFlight = 0;

    const settled = await mapSettledBounded(items, 4, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // Earlier indices intentionally finish slower than later indices.
        await delay((4 - (item % 4)) * 3);
        return `item-${item}`;
      } finally {
        inFlight -= 1;
      }
    });

    expect(maxInFlight).toBe(4);
    expect(inFlight).toBe(0);
    expect(settled).toEqual(
      items.map((item) => ({ status: 'fulfilled', value: `item-${item}` })),
    );
  });

  it.each([
    { label: 'zero', limit: 0, expectedMax: 1 },
    { label: 'negative', limit: -3, expectedMax: 1 },
    { label: 'NaN', limit: Number.NaN, expectedMax: 1 },
    { label: 'fractional', limit: 2.9, expectedMax: 2 },
    { label: 'Infinity', limit: Number.POSITIVE_INFINITY, expectedMax: 5 },
  ])(
    'normalizes $label concurrency limits safely',
    async ({ limit, expectedMax }) => {
      const items = [0, 1, 2, 3, 4];
      let inFlight = 0;
      let maxInFlight = 0;

      const values = await mapBounded(items, limit, async (item) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await delay(5);
          return item + 1;
        } finally {
          inFlight -= 1;
        }
      });

      expect(maxInFlight).toBe(expectedMax);
      expect(values).toEqual([1, 2, 3, 4, 5]);
    },
  );

  it('preserves settled semantics across async rejections and synchronous throws', async () => {
    const asyncError = new Error('async boom');
    const syncError = new Error('sync boom');

    const settled = await mapSettledBounded(
      [0, 1, 2, 3, 4, 5],
      3,
      (item): Promise<number> => {
        if (item === 0) {
          throw syncError;
        }
        if (item === 3) {
          return Promise.reject(asyncError);
        }
        return Promise.resolve(item * 10);
      },
    );

    expect(settled).toEqual([
      { status: 'rejected', reason: syncError },
      { status: 'fulfilled', value: 10 },
      { status: 'fulfilled', value: 20 },
      { status: 'rejected', reason: asyncError },
      { status: 'fulfilled', value: 40 },
      { status: 'fulfilled', value: 50 },
    ]);
  });

  it('starts only the first concurrency tasks on the synchronous prefix', async () => {
    const started: number[] = [];

    const pending = mapSettledBounded([0, 1, 2, 3, 4, 5], 3, async (item) => {
      started.push(item);
      await Promise.resolve();
      return item;
    });

    expect(started).toEqual([0, 1, 2]);
    const settled = await pending;
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(settled).toHaveLength(6);
  });

  it('yields back to the event loop between microtask waves so external callbacks are not starved', async () => {
    const items = Array.from({ length: 40 }, (_, index) => index);
    let completed = 0;
    let observedAtFirstExternalTick = -1;
    let externalTicksDuringBatch = 0;
    let batchDone = false;

    const tickLoop = () => {
      if (batchDone) return;
      externalTicksDuringBatch += 1;
      setImmediate(tickLoop);
    };

    const batchPromise = mapSettledBounded(items, 4, async (item) => {
      const result = await Promise.resolve(item * 2);
      completed += 1;
      return result;
    });

    setImmediate(() => {
      observedAtFirstExternalTick = completed;
    });
    setImmediate(tickLoop);

    let settled: Array<PromiseSettledResult<number>>;
    try {
      settled = await batchPromise;
    } finally {
      batchDone = true;
    }

    expect(settled).toHaveLength(40);
    expect(observedAtFirstExternalTick).toBe(4);
    expect(externalTicksDuringBatch).toBeGreaterThanOrEqual(5);
  });

  it('stops launching queued items when shouldStopOnError matches while settling in-flight work', async () => {
    const stopError = new Error('stop now');
    const nonStopError = new Error('keep going');
    const started: number[] = [];
    let releaseItem0!: () => void;
    const item0Gate = new Promise<void>((resolve) => {
      releaseItem0 = resolve;
    });
    let item0Finished = false;

    const pending = mapSettledBounded(
      Array.from({ length: 12 }, (_, index) => index),
      3,
      async (item) => {
        started.push(item);
        if (item === 0) {
          await item0Gate;
          item0Finished = true;
          return 'zero-done';
        }
        if (item === 1) {
          throw nonStopError;
        }
        if (item === 2) {
          throw stopError;
        }
        return `item-${item}`;
      },
      (reason) => reason === stopError,
    );

    // Wait a tick for item 2 to reject and trigger stopRequested; item 0 is still in flight.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(item0Finished).toBe(false);
    releaseItem0();

    const settled = await pending;
    expect(item0Finished).toBe(true);
    expect(started).toEqual([0, 1, 2]);
    expect(settled).toHaveLength(12);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: 'zero-done' });
    expect(settled[1]).toEqual({ status: 'rejected', reason: nonStopError });
    expect(settled[2]).toEqual({ status: 'rejected', reason: stopError });
    for (let i = 3; i < 12; i += 1) {
      expect(settled[i]).toEqual({ status: 'rejected', reason: stopError });
    }
  });

  it('stops starting further initial workers when a synchronous throw matches shouldStopOnError', async () => {
    const stopError = new Error('sync stop');
    const started: number[] = [];

    const settled = await mapSettledBounded(
      [0, 1, 2, 3, 4],
      4,
      (item): Promise<number> => {
        started.push(item);
        if (item === 0) {
          throw stopError;
        }
        return Promise.resolve(item);
      },
      (reason) => reason === stopError,
    );

    expect(started).toEqual([0]);
    expect(settled).toEqual(
      [0, 1, 2, 3, 4].map(() => ({ status: 'rejected', reason: stopError })),
    );
  });

  it('rejects in mapBounded without launching remaining items and waits for in-flight tasks', async () => {
    const started: number[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowSettled = false;
    const failure = new Error('batch failure');

    const pending = mapBounded(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async (item) => {
        started.push(item);
        if (item === 0) {
          await slowGate;
          slowSettled = true;
          return 'ok';
        }
        if (item === 1) {
          throw failure;
        }
        return `item-${item}`;
      },
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(slowSettled).toBe(false);
    releaseSlow();

    await expect(pending).rejects.toBe(failure);
    expect(slowSettled).toBe(true);
    expect(started).toEqual([0, 1, 2]);
  });

  it('handles falsy rejection reasons in mapBounded', async () => {
    const started: number[] = [];

    const outcome = await mapBounded([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 0) {
        return Promise.reject(undefined);
      }
      return item;
    }).then(
      () => ({ rejected: false as const, reason: null as unknown }),
      (reason: unknown) => ({ rejected: true as const, reason }),
    );

    expect(outcome).toEqual({ rejected: true, reason: undefined });
    expect(started).toEqual([0, 1]);
  });
});
