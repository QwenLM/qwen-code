/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';

describe('DaemonClient.usageDashboardProgress', () => {
  it('fetches GET /usage/dashboard/progress and returns active progress payload', async () => {
    const fetch = vi.fn(async (url) => {
      expect(String(url)).toBe('http://daemon/usage/dashboard/progress');
      return Response.json({
        active: true,
        progress: {
          stage: 'scanning',
          scannedFiles: 12,
          totalFiles: 50,
          cachedFiles: 8,
          skippedFiles: 3,
          completedRoots: 1,
          totalRoots: 2,
          elapsedMs: 1450,
        },
      });
    });

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    const res = await client.usageDashboardProgress();
    expect(res).toEqual({
      active: true,
      progress: {
        stage: 'scanning',
        scannedFiles: 12,
        totalFiles: 50,
        cachedFiles: 8,
        skippedFiles: 3,
        completedRoots: 1,
        totalRoots: 2,
        elapsedMs: 1450,
      },
    });
  });

  it('surfaces DaemonHttpError with status 404 against older daemons', async () => {
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch: async () =>
        new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    await expect(client.usageDashboardProgress()).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
    );
  });

  it('aborts promptly when caller signal aborts', async () => {
    const ac = new AbortController();
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch: async (_url, init) => {
        const signal = init?.signal as AbortSignal | undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        });
      },
    });

    const pending = client.usageDashboardProgress({ signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
