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
});
