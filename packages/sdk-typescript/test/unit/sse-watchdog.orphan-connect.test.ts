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
        init?.signal?.addEventListener('abort', () =>
          orphan.reject(
            init.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
          ),
        );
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
});
