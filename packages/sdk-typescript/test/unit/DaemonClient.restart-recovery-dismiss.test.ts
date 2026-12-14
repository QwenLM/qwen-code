/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient.dismissRestartRecoveries', () => {
  it('posts dismiss requests over native REST without touching transport', async () => {
    const body = {
      results: [
        {
          workspace: 'workspace-a',
          sessionId: 'session-1',
          status: 'dismissed' as const,
        },
        {
          workspace: 'workspace-a',
          sessionId: 'session-2',
          status: 'already_settled' as const,
          code: 'already_moved',
        },
      ],
    };
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return jsonResponse(200, body);
      },
    ) as unknown as typeof globalThis.fetch;
    const transportFetch = vi.fn();
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      transport: { fetch: transportFetch } as unknown as DaemonTransport,
    });

    await expect(
      client.dismissRestartRecoveries({
        sessions: [
          { workspace: 'workspace-a', sessionId: 'session-1' },
          { workspace: 'workspace-a', sessionId: 'session-2' },
        ],
      }),
    ).resolves.toEqual(body);
    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'http://daemon/sessions/recovery/dismiss',
      method: 'POST',
    });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      sessions: [
        { workspace: 'workspace-a', sessionId: 'session-1' },
        { workspace: 'workspace-a', sessionId: 'session-2' },
      ],
    });
  });

  it('surfaces HTTP errors directly on older daemons without fallback', async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(404, { error: 'Not Found' }),
    ) as unknown as typeof globalThis.fetch;
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.dismissRestartRecoveries({
        sessions: [{ workspace: 'workspace-a', sessionId: 'session-1' }],
      }),
    ).rejects.toBeInstanceOf(DaemonHttpError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('forwards caller abort signals and honors per-call timeout overrides', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          });
        });
      }) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const pending = client.dismissRestartRecoveries(
        { sessions: [{ workspace: 'workspace-a', sessionId: 'session-1' }] },
        { signal: controller.signal, timeoutMs: 5_000 },
      );
      controller.abort(new Error('caller cancelled'));
      await expect(pending).rejects.toThrow('caller cancelled');
    } finally {
      vi.useRealTimers();
    }
  });
});
