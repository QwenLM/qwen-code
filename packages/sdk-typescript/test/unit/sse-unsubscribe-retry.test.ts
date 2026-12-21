/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';

async function setup(onDelete: (req: Request) => Promise<Response>) {
  vi.useFakeTimers();
  const deletes: Request[] = [];
  const subscriptions = new Map<string, string>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const transport = new RestSseTransport(
    'http://daemon.local',
    'secret',
    async (input, init) => {
      const req = new Request(input, init);
      if (req.method === 'DELETE') {
        deletes.push(req);
        return onDelete(req);
      }
      if (req.method === 'POST') {
        const { sessionId, subscriptionId } = await req.json();
        subscriptions.set(sessionId, subscriptionId);
        return Response.json({ sessionId, subscriptionId });
      }
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c;
          },
        }),
        {
          headers: {
            'content-type': 'text/event-stream',
            'x-qwen-sse-stream-id': 'shared',
            'x-qwen-mux-stream-token': 'stream-token',
          },
        },
      );
    },
  );
  transport.setMultiplexEnabled(true);
  onTestFinished(() => {
    transport.dispose();
    vi.useRealTimers();
  });

  // Keep a sibling subscribed so idle close cannot hide a missing DELETE.
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const sibling = transport.subscribeEvents('keep', {
    onEventStreamReady: markReady,
  });
  const event = sibling.next();
  await ready;

  async function drop(sessionId = 'drop') {
    const ctrl = new AbortController();
    const events = transport.subscribeEvents(sessionId, {
      signal: ctrl.signal,
      onEventStreamReady: () => ctrl.abort(),
    });
    await expect(events.next()).resolves.toMatchObject({ done: true });
  }

  function publish() {
    const frame = {
      v: 1,
      type: 'mux_event',
      subscriptionId: subscriptions.get('keep'),
      event: { v: 1, type: 'message_chunk', id: 1 },
    };
    stream.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`),
    );
  }
  return { deletes, subscriptions, drop, publish, event, transport };
}

describe('multiplexed SSE unsubscribe retries', () => {
  it('recovers a rejected DELETE with the same identity and keeps the sibling live', async () => {
    const cancel = vi.fn();
    let busy = true;
    const { drop, deletes, subscriptions, event, publish } = await setup(
      async () => {
        if (busy) throw new Error('request limit reached');
        return new Response(new ReadableStream({ cancel }));
      },
    );
    await drop();
    expect(deletes).toHaveLength(1);
    busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes).toHaveLength(2);
    for (const req of deletes) {
      expect(req.url).toBe(
        `http://daemon.local/events/multiplex/shared/subscriptions/${subscriptions.get('drop')}`,
      );
      expect(req.headers.get('authorization')).toBe('Bearer secret');
      expect(req.headers.get('x-qwen-mux-stream-token')).toBe('stream-token');
    }
    expect(cancel).toHaveBeenCalledTimes(1);
    publish();
    await expect(event).resolves.toMatchObject({ value: { id: 1 } });
  });

  it('drains all 63 failed unsubscribes on a full stream once capacity returns', async () => {
    const outstanding = new Set<string>();
    let busy = true;
    const { drop, deletes } = await setup(async ({ url }) => {
      if (busy) {
        outstanding.add(url);
        return new Response(null, { status: 429 });
      }
      outstanding.delete(url);
      return new Response(null, { status: 204 });
    });
    for (let i = 0; i < 63; i++) await drop(String(i));
    expect(outstanding.size).toBe(63);
    busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outstanding.size).toBe(0);
    expect(deletes).toHaveLength(126);
  });

  it('uses a fresh deadline after a timeout and stops after two retries', async () => {
    const { drop, deletes } = await setup(
      ({ signal }) =>
        new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    await drop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deletes).toHaveLength(2);
    expect(deletes[1]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deletes).toHaveLength(3);
    expect(deletes.every((req) => req.signal.aborted)).toBe(true);
  });

  it.each([403, 404])(
    'honors Retry-After and stops on HTTP %i',
    async (status) => {
      const cancel = vi.fn();
      let first = true;
      const { drop, deletes } = await setup(async () => {
        const response = new Response(new ReadableStream({ cancel }), {
          status: first ? 503 : status,
          headers: { 'retry-after': '2' },
        });
        first = false;
        return response;
      });
      await drop();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(deletes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(deletes).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(deletes).toHaveLength(2);
      expect(cancel).toHaveBeenCalledTimes(2);
    },
  );

  it('limits concurrent retries and cancels queued and active retries on close', async () => {
    const seen = new Set<string>();
    const { drop, deletes, transport } = await setup(
      async ({ url, signal }) => {
        if (!seen.has(url)) {
          seen.add(url);
          throw new TypeError('offline');
        }
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
    );
    for (let i = 0; i < 6; i++) await drop(String(i));
    await vi.advanceTimersByTimeAsync(500);
    expect(deletes).toHaveLength(10);
    await drop('pending');
    transport.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deletes).toHaveLength(11);
    expect(deletes.slice(6, 10).every((req) => req.signal.aborted)).toBe(true);
  });
});
