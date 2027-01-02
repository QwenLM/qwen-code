/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('DaemonClient.usageDashboard', () => {
  it('encodes range, heatmapDays, and optional refresh query parameters', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ range: 'today' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    await client.usageDashboard({ range: 'today', heatmapDays: 365 });
    expect(fetch).toHaveBeenLastCalledWith(
      'http://daemon/usage/dashboard?range=today&heatmapDays=365',
      expect.any(Object),
    );

    await client.usageDashboard({
      range: 'week',
      heatmapDays: 183,
      refresh: true,
    });
    expect(fetch).toHaveBeenLastCalledWith(
      'http://daemon/usage/dashboard?range=week&heatmapDays=183&refresh=1',
      expect.any(Object),
    );
  });

  it.each(['yesterday', '2024-02-29'])(
    'rejects a daemon ignoring date=%s',
    async (date) => {
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch: async () => Response.json({ range: 'today' }),
      });
      await expect(client.usageDashboard({ date })).rejects.toThrow(
        'requested usage date',
      );
    },
  );

  it('checks yesterday against the penultimate daemon day, not today', async () => {
    const recentDaily = ['2024-02-29', '2024-03-01'].map((date) => ({
      date,
      tokens: 1,
      sessions: 1,
    }));
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ date: '2024-02-29', recentDaily }))
      .mockResolvedValueOnce(
        Response.json({ date: '2024-03-01', recentDaily }),
      );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    await expect(
      client.usageDashboard({ date: 'yesterday' }),
    ).resolves.toMatchObject({ date: '2024-02-29' });
    await expect(client.usageDashboard({ date: 'yesterday' })).rejects.toThrow(
      'requested usage date',
    );
  });

  it('passes a local date without adding a range and returns recent usage', async () => {
    const date = '2024-02-29';
    const recentDaily = [{ date, tokens: 42, sessions: 1 }];
    const fetch = vi.fn(async () => Response.json({ date, recentDaily }));
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    const result = await client.usageDashboard({ date });
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/usage/dashboard?date=2024-02-29',
      expect.any(Object),
    );
    expect(result.date).toBe(date);
    expect(result.recentDaily).toEqual(recentDaily);
  });

  it('uses a 60s default timeout that survives past the standard 30s fetch timeout', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });

      const pending = client.usageDashboard({ range: 'today' });
      const settled = pending.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );

      await vi.advanceTimersByTimeAsync(45_000);
      expect(aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(15_001);
      expect(aborted).toBe(true);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(String(outcome.err)).toMatch(/abort|timed out/i);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects explicit client fetchTimeoutMs (0 disables, shorter/longer preserved) over the 60s default', async () => {
    vi.useFakeTimers();
    try {
      const runWithClientTimeout = async (
        fetchTimeoutMs: number,
        advanceMs: number,
      ): Promise<boolean> => {
        let aborted = false;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                aborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            }),
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'secret',
          fetch,
          fetchTimeoutMs,
        });
        const pending = client.usageDashboard({ range: 'today' });
        pending.catch(() => {});
        await vi.advanceTimersByTimeAsync(advanceMs);
        return aborted;
      };

      // fetchTimeoutMs: 0 disables timeouts entirely — must not abort at 60s or 120s.
      expect(await runWithClientTimeout(0, 120_000)).toBe(false);
      // Explicit shorter client timeout (5s) must abort at 5s rather than stretching to 60s.
      expect(await runWithClientTimeout(5_000, 5_001)).toBe(true);
      // Explicit longer client timeout (300s) must not be cut short at 60s.
      expect(await runWithClientTimeout(300_000, 90_000)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers per-call timeoutMs over an explicit client fetchTimeoutMs', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        fetchTimeoutMs: 300_000,
      });
      const pending = client.usageDashboard({
        range: 'today',
        timeoutMs: 5_000,
      });
      pending.catch(() => {});

      await vi.advanceTimersByTimeAsync(4_999);
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
