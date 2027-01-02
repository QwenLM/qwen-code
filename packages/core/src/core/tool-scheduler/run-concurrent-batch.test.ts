/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runConcurrentBatch } from './run-concurrent-batch.js';

describe('runConcurrentBatch', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('starts calls in order when the batch is below the limit', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '8');
    const started: number[] = [];
    await runConcurrentBatch(
      [1, 2, 3],
      (call) => {
        started.push(call);
        return Promise.resolve();
      },
      () => undefined,
    );
    expect(started).toEqual([1, 2, 3]);
  });

  it('skips a call whose launch is refused and runs the remaining calls in order', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
    const started: number[] = [];
    await runConcurrentBatch(
      [1, 2, 3],
      async (call) => {
        started.push(call);
      },
      async (call) => call === 2,
    );
    expect(started).toEqual([1, 3]);
  });

  it('stops launching on failure, drains siblings and reports the first failure', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
    const first = new Error('first failure');
    let failSibling!: (error: Error) => void;
    const sibling = new Promise<void>((_, reject) => {
      failSibling = reject;
    });
    const started: number[] = [];
    const batch = runConcurrentBatch(
      [1, 2, 3],
      async (call) => {
        started.push(call);
        if (call === 1) throw first;
        await sibling;
      },
      () => undefined,
    );
    expect(started).toEqual([1, 2]);

    let settled = false;
    const outcome = batch.catch((error: unknown) => {
      settled = true;
      return error;
    });
    await setImmediate();
    expect(settled).toBe(false);
    failSibling(new Error('second failure'));
    expect(await outcome).toBe(first);
    expect(started).toEqual([1, 2]);
  });

  it('stops after a sibling fails during the next launch check', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '2');
    const failure = new Error('in-flight failure');
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      fail = reject;
    });
    const started: number[] = [];
    const batch = runConcurrentBatch(
      [1, 2, 3],
      (call) => {
        started.push(call);
        return call === 2 ? pending : Promise.resolve();
      },
      async (call) => {
        // Reject before admission resumes, while the sibling still holds a slot.
        if (call === 3) fail(failure);
        return false;
      },
    );
    await expect(batch).rejects.toBe(failure);
    expect(started).toEqual([1, 2]);
  });

  it('discards a call that passed its launch check before a sibling failed', async () => {
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', '3');
    const failure = new Error('in-flight failure');
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      fail = reject;
    });
    const started: number[] = [];
    await expect(
      runConcurrentBatch(
        [1, 2, 3, 4, 5],
        (call) => {
          started.push(call);
          return call === 3 ? pending : Promise.resolve();
        },
        async (call) => {
          // Call 4 has passed its check and is waiting to start.
          if (call === 5) fail(failure);
          return false;
        },
      ),
    ).rejects.toBe(failure);
    expect(started).toEqual([1, 2, 3]);
  });
});
