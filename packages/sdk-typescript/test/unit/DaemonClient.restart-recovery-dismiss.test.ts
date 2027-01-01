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

  it('forwards caller abort signals', async () => {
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
      { signal: controller.signal },
    );
    controller.abort(new Error('caller cancelled'));
    await expect(pending).rejects.toThrow('caller cancelled');
  });

  it('applies the per-call timeout override rather than the derived batch deadline', async () => {
    vi.useFakeTimers();
    try {
      const hangingFetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              );
            });
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: hangingFetch,
      });
      const request = {
        sessions: [{ workspace: 'workspace-a', sessionId: 'session-1' }],
      };

      const settled = (p: Promise<unknown>) => {
        const state = { done: false };
        p.then(
          () => {
            state.done = true;
          },
          () => {
            state.done = true;
          },
        );
        return state;
      };

      // Short override must fire well before the derived batch deadline.
      const short = settled(
        client.dismissRestartRecoveries(request, { timeoutMs: 1_000 }),
      );
      // Control: without the override the derived deadline is far larger, so
      // the same elapsed time must leave the call pending.
      const derived = settled(client.dismissRestartRecoveries(request));

      await vi.advanceTimersByTimeAsync(1_500);
      expect(short.done).toBe(true);
      expect(derived.done).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('scales the derived dismissal deadline by the number of requested sessions', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return Promise.resolve(
            jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: [],
              modelServices: [],
              limits: { sessionRestoreTimeoutMs: 60_000 },
            }),
          );
        }
        signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal?.reason), {
            once: true,
          });
        });
      }) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.capabilities();

      const outcome = client
        .dismissRestartRecoveries({
          sessions: [
            { workspace: 'workspace-a', sessionId: 'session-1' },
            { workspace: 'workspace-a', sessionId: 'session-2' },
          ],
        })
        .catch((error: unknown) => error);
      // Two members derive two restore budgets (2 * 70s), so the request must
      // still be live past a single member's deadline.
      await vi.advanceTimersByTimeAsync(99_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });
});
