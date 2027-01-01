/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '../../src/daemon/index.js';
import { RestSseTransport } from '../../src/daemon/transports.js';

type Failure = 'typeerror' | '404' | 'timeout' | 'same-turn';
type SubOpts = {
  workspaceCwd?: string;
  sseReadIdleTimeoutMs?: number;
  minStreamActivityAt?: number;
  connectTimeoutMs?: number;
};

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(opts: {
  firstMux: 'hold' | 'typeerror';
  secondGetDelayMs?: number;
  onFirstAbort?: (rejectOrphan: (err: unknown) => void) => void;
}) {
  const streams = new Map<
    string,
    ReadableStreamDefaultController<Uint8Array>
  >();
  const posted: Array<string | undefined> = [];
  const legacyCalls: string[] = [];
  const orphan = defer<Response>();
  const firstGetStarted = defer<void>();
  let muxGets = 0;
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/events/multiplex')) {
      muxGets += 1;
      if (muxGets === 1 && opts.firstMux === 'typeerror') {
        return Promise.reject(new TypeError('mux reset'));
      }
      if (muxGets === 1) {
        firstGetStarted.resolve();
        init?.signal?.addEventListener('abort', () => {
          const abortErr =
            init.signal?.reason ?? new DOMException('Aborted', 'AbortError');
          if (opts.onFirstAbort) {
            opts.onFirstAbort((err) => orphan.reject(err ?? abortErr));
          } else {
            orphan.reject(abortErr);
          }
        });
        return orphan.promise;
      }
      const build = () => {
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        const id = `00000000-0000-4000-8000-00000000000${muxGets}`;
        streams.set(id, ctrl);
        return new Response(body, {
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
          },
        });
      };
      const delay = muxGets === 2 ? opts.secondGetDelayMs : undefined;
      return delay
        ? new Promise<Response>((r) => setTimeout(() => r(build()), delay))
        : Promise.resolve(build());
    }
    const post = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
    if (post && init?.method === 'POST') {
      const p = JSON.parse(String(init.body)) as {
        sessionId: string;
        subscriptionId: string;
        workspace?: string;
      };
      posted.push(p.workspace);
      const ctrl = streams.get(decodeURIComponent(post[1]!));
      queueMicrotask(() =>
        ctrl?.enqueue(
          new TextEncoder().encode(
            `event: mux_event\ndata: {"v":1,"type":"mux_event","subscriptionId":${JSON.stringify(p.subscriptionId)},"event":{"v":1,"id":42,"type":"session_ready"}}\n\n`,
          ),
        ),
      );
      return Promise.resolve(Response.json({ ok: true }));
    }
    if (init?.method === 'DELETE') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const match = url.match(/\/session\/([^/]+)\/events/);
    if (!match) return Promise.reject(new Error(`Unexpected URL: ${url}`));
    legacyCalls.push(decodeURIComponent(match[1]!));
    return Promise.resolve(Response.json({}, { status: 404 }));
  }) as typeof fetch;

  return {
    orphan,
    firstGetStarted,
    posted,
    legacyCalls,
    muxGets: () => muxGets,
    transport() {
      const t = new RestSseTransport('http://daemon.local', 'secret', fetchFn);
      t.setMultiplexEnabled(true);
      return t;
    },
  };
}

async function collectFirstEvent(
  transport: RestSseTransport,
  sessionId: string,
  opts: SubOpts,
): Promise<{ events: DaemonEvent[]; error: unknown }> {
  const ctrl = new AbortController();
  const events: DaemonEvent[] = [];
  let error: unknown;
  try {
    for await (const ev of transport.subscribeEvents(sessionId, {
      ...opts,
      signal: ctrl.signal,
    })) {
      events.push(ev);
      ctrl.abort();
    }
  } catch (e) {
    error = e;
  }
  return { events, error };
}

async function runOrphan(failure: Failure, withWorkspace: boolean) {
  const h = createHarness({ firstMux: 'hold' });
  const transport = h.transport();
  const ws = withWorkspace ? { workspaceCwd: '/work/secondary' } : {};
  const ctrl = new AbortController();
  const first = transport
    .subscribeEvents('shared-id', {
      ...ws,
      sseReadIdleTimeoutMs: 60_000,
      ...(failure === 'timeout' ? { connectTimeoutMs: 30 } : {}),
      signal: ctrl.signal,
    })
    .next()
    .catch((e: unknown) => (e as { name?: string }).name);
  await h.firstGetStarted.promise;
  if (failure === 'same-turn')
    h.orphan.reject(new TypeError('same-turn reset'));
  ctrl.abort();
  expect(await first).toBe('AbortError');
  if (failure === 'typeerror') h.orphan.reject(new TypeError('socket reset'));
  else if (failure === '404')
    h.orphan.resolve(Response.json({}, { status: 404 }));
  await new Promise((r) => setTimeout(r, failure === 'timeout' ? 60 : 10));
  const retry = await collectFirstEvent(transport, 'shared-id', {
    ...ws,
    sseReadIdleTimeoutMs: 60_000,
  });
  transport.dispose();
  return { h, retry };
}

describe('P1: orphaned mux connect failure after sole waiter cancels', () => {
  it.each<[Failure, boolean]>([
    ['typeerror', true],
    ['404', true],
    ['timeout', true],
    ['404', false],
    ['same-turn', true],
  ])(
    'does not latch the bucket unavailable after an orphaned %s failure (workspace=%s)',
    async (failure, withWorkspace) => {
      const { h, retry } = await runOrphan(failure, withWorkspace);
      expect(retry.error).toBeUndefined();
      expect(retry.events.map((ev) => ev.id)).toEqual([42]);
      expect(h.muxGets()).toBe(2);
      expect(h.posted).toEqual([withWorkspace ? '/work/secondary' : undefined]);
      expect(h.legacyCalls).toEqual([]);
    },
  );

  it('ignores a superseded 404 body when foreground recovery replaces the connect', async () => {
    const h = createHarness({ firstMux: 'hold', secondGetDelayMs: 50 });
    const transport = h.transport();
    const ctrl = new AbortController();
    const ws = { workspaceCwd: '/work/secondary' };
    const base = { ...ws, sseReadIdleTimeoutMs: 60_000 };
    const first = transport
      .subscribeEvents('shared-id', { ...base, signal: ctrl.signal })
      .next()
      .catch((e: unknown) => e);
    await h.firstGetStarted.promise;
    let bodyCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const partial = new ReadableStream<Uint8Array>({
      start(c) {
        bodyCtrl = c;
        c.enqueue(new TextEncoder().encode('{'));
      },
    });
    h.orphan.resolve(new Response(partial, { status: 404 }));
    await new Promise((r) => setTimeout(r, 5));
    ctrl.abort();
    const recovered = collectFirstEvent(transport, 'shared-id', {
      ...base,
      minStreamActivityAt: Date.now() + 1,
    });
    await new Promise((r) => setTimeout(r, 5));
    bodyCtrl.close();
    const res = await recovered;
    expect(res.error).toBeUndefined();
    expect(res.events.map((ev) => ev.id)).toEqual([42]);
    await first;
    for (let i = 0; i < 3; i += 1) {
      const next = await collectFirstEvent(transport, 'shared-id', base);
      expect(next.error).toBeUndefined();
      expect(next.events.map((ev) => ev.id)).toEqual([42]);
    }
    expect(h.muxGets()).toBe(2);
    transport.dispose();
  });

  it('ignores a superseded connect-timeout failure when foreground recovery replaces the connect', async () => {
    const ws = { workspaceCwd: '/work/secondary' };
    const base = { ...ws, sseReadIdleTimeoutMs: 60_000 };
    let recovered:
      | Promise<{ events: DaemonEvent[]; error: unknown }>
      | undefined;
    const holder: { transport?: RestSseTransport } = {};
    const h = createHarness({
      firstMux: 'hold',
      secondGetDelayMs: 50,
      onFirstAbort: (rejectOrphan) => {
        recovered = collectFirstEvent(holder.transport!, 'shared-id', {
          ...base,
          minStreamActivityAt: Date.now() + 1,
        });
        setTimeout(() => rejectOrphan(undefined), 5);
      },
    });
    const transport = h.transport();
    holder.transport = transport;
    const ctrl = new AbortController();
    const first = transport
      .subscribeEvents('shared-id', {
        ...base,
        connectTimeoutMs: 30,
        signal: ctrl.signal,
      })
      .next()
      .catch((e: unknown) => e);
    await h.firstGetStarted.promise;
    // Sole waiter cancels before the 30ms connect deadline expires; when the
    // deadline aborts GET#1, foreground recovery starts GET#2 (delayed 50ms)
    // before GET#1's catch runs.
    ctrl.abort();
    await first;
    await new Promise((r) => setTimeout(r, 45));
    expect(recovered).toBeDefined();
    const res = await recovered!;
    expect(res.error).toBeUndefined();
    expect(res.events.map((ev) => ev.id)).toEqual([42]);
    for (let i = 0; i < 3; i += 1) {
      const next = await collectFirstEvent(transport, 'shared-id', base);
      expect(next.error).toBeUndefined();
      expect(next.events.map((ev) => ev.id)).toEqual([42]);
    }
    expect(h.muxGets()).toBe(2);
    expect(h.legacyCalls).toEqual([]);
    transport.dispose();
  });

  it('re-awaits the replacement connect instead of rejecting co-waiters with AbortError', async () => {
    const h = createHarness({ firstMux: 'hold', secondGetDelayMs: 30 });
    const transport = h.transport();
    const base = {
      workspaceCwd: '/work/secondary',
      sseReadIdleTimeoutMs: 60_000,
    };

    // Pane B starts the initial slow connect.
    const paneB = collectFirstEvent(transport, 'pane-b', base);
    await h.firstGetStarted.promise;

    // Pane A triggers foreground recovery with minStreamActivityAt > openStartedAt,
    // superseding the in-flight connect while Pane B is still waiting.
    const paneA = collectFirstEvent(transport, 'pane-a', {
      ...base,
      minStreamActivityAt: Date.now() + 1,
    });

    const [resA, resB] = await Promise.all([paneA, paneB]);
    expect(resA.error).toBeUndefined();
    expect(resA.events.map((ev) => ev.id)).toEqual([42]);
    expect(resB.error).toBeUndefined();
    expect(resB.events.map((ev) => ev.id)).toEqual([42]);
    expect(h.muxGets()).toBe(2);
    expect(h.posted).toEqual(['/work/secondary', '/work/secondary']);
    expect(h.legacyCalls).toEqual([]);
    transport.dispose();
  });

  it('retries POST on a replaced stream even after a prior mux_stream_not_found retry', async () => {
    const streams = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    let muxGets = 0;
    let paneBPosts = 0;
    const secondPostStarted = defer<void>();
    const secondPostRelease = defer<Response>();

    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGets += 1;
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        const id = `00000000-0000-4000-8000-00000000020${muxGets}`;
        streams.set(id, ctrl);
        return Promise.resolve(
          new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Qwen-Sse-Stream-Id': id,
              'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
            },
          }),
        );
      }
      const post = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
      if (post && init?.method === 'POST') {
        const p = JSON.parse(String(init.body)) as {
          sessionId: string;
          subscriptionId: string;
        };
        if (p.sessionId === 'pane-b') {
          paneBPosts += 1;
          if (paneBPosts === 1) {
            // Attempt 0: stale server stream -> triggers mux_stream_not_found retry (attempt=1).
            return Promise.resolve(
              Response.json({ code: 'mux_stream_not_found' }, { status: 404 }),
            );
          }
          if (paneBPosts === 2) {
            // Attempt 1: hold POST until Pane A calls replaceStaleStream, aborting stream 2.
            secondPostStarted.resolve();
            init.signal?.addEventListener('abort', () =>
              secondPostRelease.reject(
                init.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              ),
            );
            return secondPostRelease.promise;
          }
        }
        const ctrl = streams.get(decodeURIComponent(post[1]!));
        queueMicrotask(() =>
          ctrl?.enqueue(
            new TextEncoder().encode(
              `event: mux_event\ndata: {"v":1,"type":"mux_event","subscriptionId":${JSON.stringify(p.subscriptionId)},"event":{"v":1,"id":42,"type":"session_ready"}}\n\n`,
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

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const base = {
      workspaceCwd: '/work/secondary',
      sseReadIdleTimeoutMs: 60_000,
    };

    const paneB = collectFirstEvent(transport, 'pane-b', base);
    await secondPostStarted.promise;

    // Pane A triggers foreground recovery, replacing stream 2 while Pane B's
    // attempt=1 POST is in flight.
    const paneA = collectFirstEvent(transport, 'pane-a', {
      ...base,
      minStreamActivityAt: Date.now() + 10,
    });

    const [resA, resB] = await Promise.all([paneA, paneB]);
    expect(resA.error).toBeUndefined();
    expect(resA.events.map((ev) => ev.id)).toEqual([42]);
    expect(resB.error).toBeUndefined();
    expect(resB.events.map((ev) => ev.id)).toEqual([42]);
    expect(paneBPosts).toBe(3);
    expect(muxGets).toBe(3);
    transport.dispose();
  });

  it('retries POST when a stale-stream replacement interrupts res.json() body reading', async () => {
    const streams = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    let muxGets = 0;
    let paneBPosts = 0;
    const jsonReadStarted = defer<void>();

    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGets += 1;
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        const id = `00000000-0000-4000-8000-00000000040${muxGets}`;
        streams.set(id, ctrl);
        return Promise.resolve(
          new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Qwen-Sse-Stream-Id': id,
              'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
            },
          }),
        );
      }
      const post = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
      if (post && init?.method === 'POST') {
        const p = JSON.parse(String(init.body)) as {
          sessionId: string;
          subscriptionId: string;
        };
        if (p.sessionId === 'pane-b') {
          paneBPosts += 1;
          if (paneBPosts === 1) {
            const partialBody = new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"ok":'));
                init.signal?.addEventListener('abort', () =>
                  c.error(
                    init.signal?.reason ??
                      new DOMException('Aborted', 'AbortError'),
                  ),
                );
                jsonReadStarted.resolve();
              },
            });
            return Promise.resolve(
              new Response(partialBody, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            );
          }
        }
        const ctrl = streams.get(decodeURIComponent(post[1]!));
        queueMicrotask(() =>
          ctrl?.enqueue(
            new TextEncoder().encode(
              `event: mux_event\ndata: {"v":1,"type":"mux_event","subscriptionId":${JSON.stringify(p.subscriptionId)},"event":{"v":1,"id":42,"type":"session_ready"}}\n\n`,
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

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const base = {
      workspaceCwd: '/work/secondary',
      sseReadIdleTimeoutMs: 60_000,
    };

    const paneB = collectFirstEvent(transport, 'pane-b', base);
    await jsonReadStarted.promise;

    const paneA = collectFirstEvent(transport, 'pane-a', {
      ...base,
      minStreamActivityAt: Date.now() + 10,
    });

    const [resA, resB] = await Promise.all([paneA, paneB]);
    expect(resA.error).toBeUndefined();
    expect(resA.events.map((ev) => ev.id)).toEqual([42]);
    expect(resB.error).toBeUndefined();
    expect(resB.events.map((ev) => ev.id)).toEqual([42]);
    expect(paneBPosts).toBe(2);
    expect(muxGets).toBe(2);
    transport.dispose();
  });

  it('bounds stale-stream POST replacement retries to at most 2', async () => {
    const streams = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    let muxGets = 0;
    let paneBPosts = 0;
    const postStarted: Array<ReturnType<typeof defer<void>>> = [
      defer<void>(),
      defer<void>(),
      defer<void>(),
    ];

    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGets += 1;
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        const id = `00000000-0000-4000-8000-00000000050${muxGets}`;
        streams.set(id, ctrl);
        return Promise.resolve(
          new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Qwen-Sse-Stream-Id': id,
              'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
            },
          }),
        );
      }
      const post = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
      if (post && init?.method === 'POST') {
        const p = JSON.parse(String(init.body)) as {
          sessionId: string;
          subscriptionId: string;
        };
        if (p.sessionId === 'pane-b') {
          const idx = paneBPosts;
          paneBPosts += 1;
          if (idx < 3) {
            const held = defer<Response>();
            init.signal?.addEventListener('abort', () =>
              held.reject(
                init.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              ),
            );
            postStarted[idx]!.resolve();
            return held.promise;
          }
        }
        const ctrl = streams.get(decodeURIComponent(post[1]!));
        queueMicrotask(() =>
          ctrl?.enqueue(
            new TextEncoder().encode(
              `event: mux_event\ndata: {"v":1,"type":"mux_event","subscriptionId":${JSON.stringify(p.subscriptionId)},"event":{"v":1,"id":42,"type":"session_ready"}}\n\n`,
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

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const base = {
      workspaceCwd: '/work/secondary',
      sseReadIdleTimeoutMs: 60_000,
    };

    const paneB = collectFirstEvent(transport, 'pane-b', base);
    for (let i = 0; i < 3; i += 1) {
      await postStarted[i]!.promise;
      const kicker = await collectFirstEvent(transport, `kicker-${i}`, {
        ...base,
        minStreamActivityAt: Date.now() + 10 * (i + 1),
      });
      expect(kicker.error).toBeUndefined();
    }

    const resB = await paneB;
    expect((resB.error as { name?: string } | undefined)?.name).toBe(
      'AbortError',
    );
    expect(paneBPosts).toBe(3);
    expect(muxGets).toBe(4);
    transport.dispose();
  });
});
