/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
  withStreamGuards,
} from './stream-guards.js';

/**
 * Yields `count` numbers, each `everyMs` after the request for it (0 for
 * immediately), then never settles again. `return()` resolves at once, as an
 * aborted request's stream does.
 */
function source(count: number, everyMs: number): AsyncIterable<number> {
  let sent = 0;
  const iterator: AsyncIterableIterator<number> = {
    [Symbol.asyncIterator]: () => iterator,
    next: () =>
      sent < count
        ? new Promise((resolve) => {
            const value = sent++;
            if (everyMs === 0) resolve({ value, done: false });
            else setTimeout(() => resolve({ value, done: false }), everyMs);
          })
        : new Promise(() => {}),
    return: async () => ({ value: undefined, done: true }),
  };
  return iterator;
}

/** Drains `stream` in the background; `outcome()` is how it ended so far. */
function drain(stream: AsyncIterable<number>) {
  const values: number[] = [];
  let outcome: unknown = 'pending';
  void (async () => {
    for await (const value of stream) values.push(value);
  })().then(
    () => (outcome = 'done'),
    (err: unknown) => (outcome = err),
  );
  return { values, outcome: () => outcome };
}

describe('withStreamGuards timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('arms one timer per stream, not one per chunk', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let count = 0;
    async function* fiftyThenDone() {
      for (let i = 0; i < 50; i++) yield i;
    }
    for await (const _ of withStreamGuards(
      fiftyThenDone(),
      1000,
      60_000,
      () => {},
      undefined,
    )) {
      count += 1;
    }
    expect(count).toBe(50);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  });

  it('times out idleMs after the last chunk when chunks keep the deadline moving', async () => {
    const abortRequest = vi.fn();
    const run = drain(
      withStreamGuards(source(5, 600), 1000, 0, abortRequest, undefined),
    );
    // Chunks 600ms apart: the timer fires early several times and re-arms.
    await vi.advanceTimersByTimeAsync(3000);
    expect(run.values).toEqual([0, 1, 2, 3, 4]);
    await vi.advanceTimersByTimeAsync(999);
    expect(run.outcome()).toBe('pending');
    expect(abortRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.outcome()).toBeInstanceOf(StreamInactivityTimeoutError);
    expect(run.outcome()).toMatchObject({ chunksReceived: 5 });
    expect(abortRequest).toHaveBeenCalled();
  });

  it('hands the deadline to the lifetime cap once less of it remains than the idle timeout', async () => {
    const run = drain(
      withStreamGuards(source(10, 600), 1000, 2500, () => {}, undefined),
    );
    await vi.advanceTimersByTimeAsync(2499);
    expect(run.values).toEqual([0, 1, 2, 3]);
    expect(run.outcome()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(run.outcome()).toBeInstanceOf(StreamLifetimeExceededError);
    expect(run.outcome()).toMatchObject({ chunksReceived: 4 });
  });

  it('ignores a timer that fires while the consumer holds a chunk', async () => {
    const abortRequest = vi.fn();
    const guarded = withStreamGuards(
      source(1, 0),
      1000,
      0,
      abortRequest,
      undefined,
    );
    expect(await guarded.next()).toEqual({ value: 0, done: false });
    // The consumer holds the chunk past the idle timeout; the timer armed for
    // the first wait fires meanwhile and must not count against the next one.
    await vi.advanceTimersByTimeAsync(1500);
    let outcome: unknown = 'pending';
    void guarded.next().then(
      () => (outcome = 'resolved'),
      (err: unknown) => (outcome = err),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome).toBe('pending');
    expect(abortRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeInstanceOf(StreamInactivityTimeoutError);
    expect(outcome).toMatchObject({ chunksReceived: 1 });
  });
});
