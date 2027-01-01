/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '../../src/daemon/index.js';
import { RestSseTransport } from '../../src/daemon/transports.js';

interface TrackedStream {
  id: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  signal: AbortSignal | null | undefined;
  cancelled: boolean;
}

function createMultiBucketHarness() {
  const streams: TrackedStream[] = [];
  const byId = new Map<string, TrackedStream>();

  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/events/multiplex')) {
      const id = `00000000-0000-4000-8000-0000000003${String(streams.length + 1).padStart(2, '0')}`;
      const record: TrackedStream = {
        id,
        controller:
          undefined as unknown as ReadableStreamDefaultController<Uint8Array>,
        signal: init?.signal,
        cancelled: false,
      };
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          record.controller = c;
        },
        cancel() {
          record.cancelled = true;
        },
      });
      streams.push(record);
      byId.set(id, record);
      return Promise.resolve(
        new Response(body, {
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${streams.length}`,
          },
        }),
      );
    }
    const post = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
    if (post && init?.method === 'POST') {
      const p = JSON.parse(String(init.body)) as { subscriptionId: string };
      const record = byId.get(decodeURIComponent(post[1]!));
      queueMicrotask(() =>
        record?.controller.enqueue(
          new TextEncoder().encode(
            `event: mux_event\ndata: {"v":1,"type":"mux_event","subscriptionId":${JSON.stringify(p.subscriptionId)},"event":{"v":1,"id":7,"type":"session_ready"}}\n\n`,
          ),
        ),
      );
      return Promise.resolve(Response.json({ ok: true }));
    }
    if (init?.method === 'DELETE') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
  }) as typeof fetch;

  return { fetchFn, streams };
}

async function openUntilFirstEvent(
  transport: RestSseTransport,
  sessionId: string,
  sseReadIdleTimeoutMs: number,
  signal: AbortSignal,
): Promise<{ first: DaemonEvent; done: Promise<void> }> {
  let resolveFirst!: (ev: DaemonEvent) => void;
  const firstPromise = new Promise<DaemonEvent>((r) => {
    resolveFirst = r;
  });
  const done = (async () => {
    try {
      for await (const ev of transport.subscribeEvents(sessionId, {
        sseReadIdleTimeoutMs,
        signal,
      })) {
        resolveFirst(ev);
      }
    } catch {
      // ignore teardown errors
    }
  })();
  const first = await firstPromise;
  return { first, done };
}

describe('RestSseTransport multi-bucket mux lifecycle', () => {
  it('evicts idle-closed timeout buckets so varying sseReadIdleTimeoutMs does not retain unbounded multiplexers', async () => {
    const h = createMultiBucketHarness();
    let idleCloses = 0;
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      h.fetchFn,
      {
        idleCloseMs: 5,
        onIdleClose: () => {
          idleCloses += 1;
        },
      },
    );
    transport.setMultiplexEnabled(true);

    const buckets = (
      transport as unknown as { multiplexers: Map<number, unknown> }
    ).multiplexers;

    for (const timeoutMs of [10_000, 20_000, 30_000]) {
      const ctrl = new AbortController();
      const { first, done } = await openUntilFirstEvent(
        transport,
        `sess-${timeoutMs}`,
        timeoutMs,
        ctrl.signal,
      );
      expect(first.id).toBe(7);
      ctrl.abort();
      await done;
      await new Promise((r) => setTimeout(r, 25));
      expect(buckets.size).toBe(0);
    }

    expect(idleCloses).toBe(3);

    // Re-subscribing after eviction cleanly allocates a fresh bucket.
    const ctrl = new AbortController();
    const { first, done } = await openUntilFirstEvent(
      transport,
      'sess-reuse',
      10_000,
      ctrl.signal,
    );
    expect(first.id).toBe(7);
    expect(buckets.size).toBe(1);
    ctrl.abort();
    await done;
    transport.dispose();
  });

  it('evicts idle-closed timeout buckets synchronously when document.visibilityState is hidden without double-firing', async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: { visibilityState: 'hidden' },
    });
    try {
      const h = createMultiBucketHarness();
      let idleCloses = 0;
      const transport = new RestSseTransport(
        'http://daemon.local',
        'secret',
        h.fetchFn,
        {
          idleCloseMs: 60_000,
          onIdleClose: () => {
            idleCloses += 1;
          },
        },
      );
      transport.setMultiplexEnabled(true);

      const buckets = (
        transport as unknown as { multiplexers: Map<number, unknown> }
      ).multiplexers;

      // Active co-subscriber must prevent premature eviction while hidden.
      const c1 = new AbortController();
      const c2 = new AbortController();
      const s1 = await openUntilFirstEvent(
        transport,
        'hidden-a',
        15_000,
        c1.signal,
      );
      const s2 = await openUntilFirstEvent(
        transport,
        'hidden-b',
        15_000,
        c2.signal,
      );
      c1.abort();
      await s1.done;
      expect(buckets.size).toBe(1);
      expect(idleCloses).toBe(0);
      c2.abort();
      await s2.done;
      expect(buckets.size).toBe(0);
      expect(idleCloses).toBe(1);
      await new Promise((r) => setTimeout(r, 15));
      expect(idleCloses).toBe(1);

      // Distinct timeout buckets all evict on hidden-page cancel,
      // and pump() teardown does not double-fire onIdleClose.
      for (const [idx, timeoutMs] of [10_000, 20_000, 30_000].entries()) {
        const ctrl = new AbortController();
        const { first, done } = await openUntilFirstEvent(
          transport,
          `hidden-${timeoutMs}`,
          timeoutMs,
          ctrl.signal,
        );
        expect(first.id).toBe(7);
        ctrl.abort();
        await done;
        expect(buckets.size).toBe(0);
        expect(idleCloses).toBe(idx + 2);
        await new Promise((r) => setTimeout(r, 15));
        expect(idleCloses).toBe(idx + 2);
      }

      transport.dispose();
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          writable: true,
          value: originalDocument,
        });
      }
    }
  });

  it('evicts timeout buckets when the server ends the stream normally without double-firing', async () => {
    const h = createMultiBucketHarness();
    let idleCloses = 0;
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      h.fetchFn,
      {
        idleCloseMs: 60_000,
        onIdleClose: () => {
          idleCloses += 1;
        },
      },
    );
    transport.setMultiplexEnabled(true);

    const buckets = (
      transport as unknown as { multiplexers: Map<number, unknown> }
    ).multiplexers;

    for (const [idx, timeoutMs] of [12_000, 24_000].entries()) {
      const ctrl = new AbortController();
      const { first, done } = await openUntilFirstEvent(
        transport,
        `eof-${timeoutMs}`,
        timeoutMs,
        ctrl.signal,
      );
      expect(first.id).toBe(7);
      // Server ends the SSE stream cleanly (EOF).
      h.streams[idx]!.controller.close();
      await done;
      await new Promise((r) => setTimeout(r, 15));
      expect(buckets.size).toBe(0);
      expect(idleCloses).toBe(idx + 1);
    }

    // Re-subscribing after server EOF cleanly allocates a fresh bucket.
    const reuseCtrl = new AbortController();
    const reuse = await openUntilFirstEvent(
      transport,
      'eof-reuse',
      12_000,
      reuseCtrl.signal,
    );
    expect(reuse.first.id).toBe(7);
    expect(buckets.size).toBe(1);
    reuseCtrl.abort();
    await reuse.done;
    transport.dispose();
  });

  it('keeps the timeout bucket when a mux_stream_not_found 404 retries on the same multiplexer', async () => {
    const h = createMultiBucketHarness();
    let posts = 0;
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(input).match(/\/events\/multiplex\/[^/]+\/subscriptions$/) &&
        init?.method === 'POST'
      ) {
        posts += 1;
        if (posts === 1) {
          return Promise.resolve(
            Response.json({ code: 'mux_stream_not_found' }, { status: 404 }),
          );
        }
      }
      return h.fetchFn(input, init);
    }) as typeof fetch;

    let idleCloses = 0;
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
      {
        idleCloseMs: 60_000,
        onIdleClose: () => {
          idleCloses += 1;
        },
      },
    );
    transport.setMultiplexEnabled(true);
    const buckets = (
      transport as unknown as { multiplexers: Map<number, unknown> }
    ).multiplexers;

    const ctrl = new AbortController();
    const { first, done } = await openUntilFirstEvent(
      transport,
      'stale-404-retry',
      19_000,
      ctrl.signal,
    );
    expect(first.id).toBe(7);
    expect(h.streams.length).toBe(2);
    expect(posts).toBe(2);
    // The 404 retry reuses the same multiplexer; its bucket must stay registered.
    expect(buckets.size).toBe(1);
    expect(idleCloses).toBe(0);
    ctrl.abort();
    await done;
    transport.dispose();
  });

  it('fires onIdleClose when the server ends the stream while a subscription POST is in flight', async () => {
    const h = createMultiBucketHarness();
    let releasePost!: (res: Response) => void;
    const postHeld = new Promise<Response>((resolve) => {
      releasePost = resolve;
    });
    let postStarted!: () => void;
    const postStartedPromise = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(input).match(/\/events\/multiplex\/[^/]+\/subscriptions$/) &&
        init?.method === 'POST'
      ) {
        postStarted();
        return postHeld;
      }
      return h.fetchFn(input, init);
    }) as typeof fetch;

    let idleCloses = 0;
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
      {
        idleCloseMs: 60_000,
        onIdleClose: () => {
          idleCloses += 1;
        },
      },
    );
    transport.setMultiplexEnabled(true);
    const buckets = (
      transport as unknown as { multiplexers: Map<number, unknown> }
    ).multiplexers;

    const ctrl = new AbortController();
    const nextP = transport
      .subscribeEvents('eof-in-flight', {
        sseReadIdleTimeoutMs: 18_000,
        signal: ctrl.signal,
      })
      .next();
    await postStartedPromise;

    // Server ends the SSE stream while the subscription POST is still in flight.
    h.streams[0]!.controller.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(buckets.size).toBe(1);
    expect(idleCloses).toBe(0);

    // When the in-flight POST settles, subscribe()'s finally must latch the
    // deferred idle-close notification and evict the dead bucket exactly once.
    releasePost(Response.json({ ok: true }));
    await nextP;
    await new Promise((r) => setTimeout(r, 10));
    expect(buckets.size).toBe(0);
    expect(idleCloses).toBe(1);

    transport.dispose();
  });

  it('keeps the timeout bucket when stream EOF aborts an in-flight POST and the retry succeeds', async () => {
    const h = createMultiBucketHarness();
    let posts = 0;
    let postStarted!: () => void;
    const postStartedPromise = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(input).match(/\/events\/multiplex\/[^/]+\/subscriptions$/) &&
        init?.method === 'POST'
      ) {
        posts += 1;
        if (posts === 1) {
          postStarted();
          return new Promise<Response>((_resolve, reject) => {
            const abort = () =>
              reject(new DOMException('Aborted', 'AbortError'));
            if (init.signal?.aborted) abort();
            else init.signal?.addEventListener('abort', abort, { once: true });
          });
        }
      }
      return h.fetchFn(input, init);
    }) as typeof fetch;

    let idleCloses = 0;
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
      {
        idleCloseMs: 60_000,
        onIdleClose: () => {
          idleCloses += 1;
        },
      },
    );
    transport.setMultiplexEnabled(true);
    const buckets = (
      transport as unknown as { multiplexers: Map<number, unknown> }
    ).multiplexers;

    const ctrl = new AbortController();
    let resolveFirst!: (ev: DaemonEvent) => void;
    const firstPromise = new Promise<DaemonEvent>((r) => {
      resolveFirst = r;
    });
    const done = (async () => {
      try {
        for await (const ev of transport.subscribeEvents(
          'eof-in-flight-abort',
          { sseReadIdleTimeoutMs: 19_000, signal: ctrl.signal },
        )) {
          resolveFirst(ev);
        }
      } catch {
        // ignore teardown errors
      }
    })();
    await postStartedPromise;
    expect(posts).toBe(1);
    expect(h.streams.length).toBe(1);

    // EOF aborts the in-flight POST (AbortError); the retry must reuse the bucket.
    h.streams[0]!.controller.close();
    const first = await firstPromise;
    expect(first.id).toBe(7);
    expect(posts).toBe(2);
    expect(h.streams.length).toBe(2);
    expect(buckets.size).toBe(1);
    expect(idleCloses).toBe(0);
    ctrl.abort();
    await done;
    transport.dispose();
  });

  it('closes every timeout bucket on setMultiplexEnabled(false) and dispose()', async () => {
    const h = createMultiBucketHarness();
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      h.fetchFn,
      { idleCloseMs: 60_000 },
    );
    transport.setMultiplexEnabled(true);

    // Put 0ms (no watchdog) in a non-first slot so a single-bucket teardown
    // mutant cannot rely on a read-idle watchdog to eventually close it.
    const timeouts = [60_000, 0, 120_000];
    const ctrls1 = timeouts.map(() => new AbortController());
    const ctrls2 = timeouts.map(() => new AbortController());
    try {
      const opened1 = await Promise.all(
        timeouts.map((ms, i) =>
          openUntilFirstEvent(transport, `a-${ms}`, ms, ctrls1[i]!.signal),
        ),
      );
      expect(h.streams).toHaveLength(3);

      // setMultiplexEnabled(false) must abort every bucket synchronously.
      transport.setMultiplexEnabled(false);
      for (const s of h.streams.slice(0, 3)) {
        expect(s.signal?.aborted).toBe(true);
      }
      await Promise.all(opened1.map((o) => o.done));
      await new Promise((r) => setTimeout(r, 10));
      for (const s of h.streams.slice(0, 3)) {
        expect(s.cancelled).toBe(true);
      }

      // Re-enable, open three fresh timeout buckets, then verify dispose() tears down all three.
      transport.setMultiplexEnabled(true);
      const opened2 = await Promise.all(
        timeouts.map((ms, i) =>
          openUntilFirstEvent(transport, `b-${ms}`, ms, ctrls2[i]!.signal),
        ),
      );
      expect(h.streams).toHaveLength(6);

      transport.dispose();
      for (const s of h.streams.slice(3, 6)) {
        expect(s.signal?.aborted).toBe(true);
      }
      await Promise.all(opened2.map((o) => o.done));
      await new Promise((r) => setTimeout(r, 10));
      for (const s of h.streams.slice(3, 6)) {
        expect(s.cancelled).toBe(true);
      }
    } finally {
      for (const c of [...ctrls1, ...ctrls2]) c.abort();
      transport.dispose();
    }
  });
});
