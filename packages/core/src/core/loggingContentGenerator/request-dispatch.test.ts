/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  markRequestDispatched,
  observeRequestDispatch,
  wrapFetchForRequestDispatch,
} from './request-dispatch.js';

describe('wrapFetchForRequestDispatch', () => {
  it('notifies the active observer on every outbound HTTP attempt', async () => {
    const timestamps: number[] = [];
    let now = 100;
    const baseFetch = vi
      .fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const wrapped = wrapFetchForRequestDispatch(baseFetch);

    await observeRequestDispatch(
      () => {
        timestamps.push(now);
      },
      async () => {
        const first = await wrapped('https://example.test/v1/chat');
        expect(first.status).toBe(429);
        now = 15_100;
        const second = await wrapped('https://example.test/v1/chat', {
          method: 'POST',
        });
        expect(second.status).toBe(200);
      },
    );

    expect(timestamps).toEqual([100, 15_100]);
    expect(baseFetch).toHaveBeenNthCalledWith(
      1,
      'https://example.test/v1/chat',
    );
    expect(baseFetch).toHaveBeenNthCalledWith(
      2,
      'https://example.test/v1/chat',
      { method: 'POST' },
    );
  });

  it('forwards calls cleanly when no observer is active', async () => {
    const baseFetch = vi.fn(async () => new Response('ok'));
    const wrapped = wrapFetchForRequestDispatch(baseFetch);
    const res = await wrapped();
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('chains nested observers and resets isolation when undefined is passed', async () => {
    const calls: string[] = [];
    await observeRequestDispatch(
      () => calls.push('outer'),
      async () => {
        await observeRequestDispatch(
          () => calls.push('inner'),
          async () => {
            markRequestDispatched();
          },
        );
        await observeRequestDispatch(undefined, async () => {
          markRequestDispatched();
        });
        markRequestDispatched();
      },
    );
    expect(calls).toEqual(['outer', 'inner', 'outer']);
  });
});
