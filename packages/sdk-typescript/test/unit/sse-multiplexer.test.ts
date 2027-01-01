/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { AutoReconnectTransport } from '../../src/daemon/AutoReconnectTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

interface RecordedReq {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal | null;
}

class ControlledMuxServer {
  readonly requests: RecordedReq[] = [];
  streamCounter = 0;
  readonly streams = new Map<
    string,
    {
      token: string;
      controller: ReadableStreamDefaultController<Uint8Array>;
      closed: boolean;
      aborted: boolean;
    }
  >();
  stripHeaders = false;
  /** If set, leaves the mux_ready frame pending after headers are returned. */
  readyBarrier?: Promise<void>;
  mux404 = false;
  /** When set, every request must carry this bearer token. */
  requireBearer: string | undefined;
  /** Override the advertised stream-id header (frame id stays valid). */
  streamIdHeader: string | undefined;
  /** Override the stream id carried by the mux_ready frame. */
  readyStreamId: string | undefined;
  /** Omit eventEpoch from the subscribe response. */
  omitEpoch = false;
  /** Never resolve the mux GET headers (connect-timeout arm). */
  hangMuxGet = false;
  onPostSubscribe?: (
    req: RecordedReq,
    parsed: Record<string, unknown>,
    streamId: string,
    pushFrame: (frame: Record<string, unknown>) => void,
  ) => Response | Promise<Response> | undefined;

  private readonly encoder = new TextEncoder();

  push(streamId: string, frame: Record<string, unknown>): void {
    const s = this.streams.get(streamId);
    if (!s || s.closed) return;
    s.controller.enqueue(
      this.encoder.encode(`data: ${JSON.stringify(frame)}\n\n`),
    );
  }

  closeStream(streamId: string): void {
    const s = this.streams.get(streamId);
    if (!s || s.closed) return;
    s.closed = true;
    try {
      s.controller.close();
    } catch {
      /* already closed */
    }
  }

  readonly fetch: typeof globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const req: RecordedReq = {
        url,
        method,
        headers,
        body,
        signal: init?.signal ?? null,
      };
      this.requests.push(req);

      if (
        this.requireBearer !== undefined &&
        headers['authorization'] !== `Bearer ${this.requireBearer}`
      ) {
        return new Response(
          JSON.stringify({ error: 'Unauthorized', code: 'unauthorized' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }

      const u = new URL(url);
      if (method === 'GET' && u.pathname === '/events/multiplex') {
        if (this.hangMuxGet) {
          await new Promise<void>((_resolve, reject) => {
            req.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  req.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                ),
              { once: true },
            );
          });
        }
        if (this.mux404) {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        const idx = ++this.streamCounter;
        const streamId = `00000000-0000-4000-8000-00000000000${idx}`;
        const token = `tok-${idx}`;
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const readable = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
          },
        });
        const entry = { token, controller, closed: false, aborted: false };
        this.streams.set(streamId, entry);
        const markAborted = () => {
          entry.aborted = true;
          this.closeStream(streamId);
        };
        if (req.signal?.aborted) {
          // Honor an already-aborted request signal (dispose raced the connect).
          markAborted();
        } else {
          req.signal?.addEventListener('abort', markAborted, { once: true });
        }
        const readyFrame = {
          v: 1,
          type: 'mux_ready',
          data: {
            streamId: this.readyStreamId ?? streamId,
            streamToken: token,
          },
        };
        if (this.readyBarrier) {
          void this.readyBarrier.then(() => this.push(streamId, readyFrame));
        } else {
          this.push(streamId, readyFrame);
        }
        const respHeaders: Record<string, string> = {
          'content-type': 'text/event-stream; charset=utf-8',
        };
        if (!this.stripHeaders) {
          respHeaders['x-qwen-sse-stream-id'] = this.streamIdHeader ?? streamId;
          respHeaders['x-qwen-mux-stream-token'] = token;
        }
        return new Response(readable, { status: 200, headers: respHeaders });
      }

      const subMatch = u.pathname.match(
        /^\/events\/multiplex\/([^/]+)\/subscriptions$/,
      );
      if (method === 'POST' && subMatch) {
        const streamId = decodeURIComponent(subMatch[1]!);
        const entry = this.streams.get(streamId);
        const parsed = body
          ? (JSON.parse(body) as Record<string, unknown>)
          : {};
        if (this.onPostSubscribe) {
          const signal = req.signal;
          signal?.throwIfAborted();
          const custom = await new Promise<Response | undefined>(
            (resolve, reject) => {
              const abort = () => reject(signal?.reason);
              signal?.addEventListener('abort', abort, { once: true });
              Promise.resolve(
                this.onPostSubscribe!(req, parsed, streamId, (frame) =>
                  this.push(streamId, frame),
                ),
              )
                .then(resolve, reject)
                .finally(() => signal?.removeEventListener('abort', abort));
            },
          );
          if (custom) return custom;
        }
        if (!entry || entry.closed) {
          return new Response(
            JSON.stringify({
              error: 'Stream closed',
              code: 'mux_stream_not_found',
            }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          );
        }
        if (headers['x-qwen-mux-stream-token'] !== entry.token) {
          return new Response(
            JSON.stringify({
              error: 'Bad token',
              code: 'invalid_mux_stream_token',
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            subscriptionId: parsed['subscriptionId'],
            sessionId: parsed['sessionId'],
            streamId,
            ...(this.omitEpoch
              ? {}
              : { eventEpoch: `epoch-${String(parsed['sessionId'])}` }),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const delMatch = u.pathname.match(
        /^\/events\/multiplex\/([^/]+)\/subscriptions\/([^/]+)$/,
      );
      if (method === 'DELETE' && delMatch) {
        const streamId = decodeURIComponent(delMatch[1]!);
        const entry = this.streams.get(streamId);
        if (!entry || entry.closed) {
          return new Response(
            JSON.stringify({
              error: 'Stream closed',
              code: 'mux_stream_not_found',
            }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          );
        }
        if (headers['x-qwen-mux-stream-token'] !== entry.token) {
          return new Response(
            JSON.stringify({
              error: 'Bad token',
              code: 'invalid_mux_stream_token',
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            removed: true,
            subscriptionId: decodeURIComponent(delMatch[2]!),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const legacyMatch = u.pathname.match(/^\/session\/([^/]+)\/events$/);
      if (method === 'GET' && legacyMatch) {
        const sid = decodeURIComponent(legacyMatch[1]!);
        const payload = `data: ${JSON.stringify({ v: 1, id: 1, type: 'message_chunk', data: { legacy: sid } })}\n\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (c) => {
              c.enqueue(this.encoder.encode(payload));
              c.close();
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'x-qwen-event-epoch': `legacy-epoch-${sid}`,
            },
          },
        );
      }

      return new Response(
        JSON.stringify({ error: `Unexpected ${method} ${url}` }),
        {
          status: 500,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  ) as unknown as typeof globalThis.fetch;
}

describe('RestSseMultiplexer & RestSseTransport multiplexing', () => {
  async function unsubscribeWith(
    onDelete: (signal?: AbortSignal | null) => Promise<Response>,
  ) {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      (input, init) =>
        init?.method === 'DELETE'
          ? onDelete(init.signal)
          : server.fetch(input, init),
    );
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    try {
      const events = transport.subscribeEvents('s', {
        signal: ctrl.signal,
        onEventStreamReady: () => ctrl.abort(),
      });
      await expect(events.next()).resolves.toMatchObject({ done: true });
    } finally {
      transport.dispose();
    }
  }

  it.each([200, 404])(
    'cancels the unsubscribe body on HTTP %i',
    async (status) => {
      const cancel = vi.fn();
      await unsubscribeWith(
        async () => new Response(new ReadableStream({ cancel }), { status }),
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it('finishes the iterator immediately and aborts a stalled DELETE after 5s', async () => {
    vi.useFakeTimers();
    try {
      const onAbort = vi.fn();
      await unsubscribeWith(
        (signal) =>
          new Promise<Response>((_, reject) => {
            signal?.addEventListener('abort', () => {
              onAbort(signal.reason);
              reject(signal.reason);
            });
          }),
      );
      await vi.advanceTimersByTimeAsync(4_999);
      expect(onAbort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onAbort).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'TimeoutError' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces 6 concurrent subscribeEvents calls onto a single GET /events/multiplex and forwards workspaceCwd', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      server.fetch,
      { idleCloseMs: 50 },
    );
    transport.setMultiplexEnabled(true);

    const subIds = new Map<string, string>();
    const streamIdRef = { current: '' };
    const seenWorkspaces = new Map<string, unknown>();
    server.onPostSubscribe = (_req, parsed, streamId) => {
      streamIdRef.current = streamId;
      subIds.set(String(parsed['sessionId']), String(parsed['subscriptionId']));
      seenWorkspaces.set(String(parsed['sessionId']), parsed['workspace']);
      return undefined;
    };

    const controllers: AbortController[] = [];
    const epochs = new Map<string, string>();
    const received = new Map<string, DaemonEvent[]>();

    const readyPromises: Array<Promise<void>> = [];
    const consumers: Array<Promise<void>> = [];

    for (let i = 1; i <= 6; i += 1) {
      const sid = `sess-${i}`;
      const ctrl = new AbortController();
      controllers.push(ctrl);
      received.set(sid, []);
      let resolveReady!: () => void;
      readyPromises.push(new Promise<void>((r) => (resolveReady = r)));
      consumers.push(
        (async () => {
          for await (const ev of transport.subscribeEvents(sid, {
            workspaceCwd: `/work/ws-${i}`,
            clientId: `client-${i}`,
            maxQueued: 32 + i,
            sseConnectReason: 'resume',
            previousSseStreamId: `00000000-0000-4000-8000-00000000000${i}`,
            signal: ctrl.signal,
            onEpoch: (ep) => epochs.set(sid, ep),
            onEventStreamReady: () => resolveReady(),
          })) {
            received.get(sid)!.push(ev);
          }
        })(),
      );
    }

    await Promise.all(readyPromises);

    const muxOpens = server.requests.filter(
      (r) => r.method === 'GET' && r.url.endsWith('/events/multiplex'),
    );
    const postSubs = server.requests.filter(
      (r) => r.method === 'POST' && r.url.includes('/subscriptions'),
    );
    expect(muxOpens).toHaveLength(1);
    expect(postSubs).toHaveLength(6);

    // Deliver events to all 6 sessions through the single physical stream.
    for (let i = 1; i <= 6; i += 1) {
      const sid = `sess-${i}`;
      expect(seenWorkspaces.get(sid)).toBe(`/work/ws-${i}`);
      expect(postSubs.map((req) => JSON.parse(req.body!))).toContainEqual(
        expect.objectContaining({
          sessionId: sid,
          clientId: `client-${i}`,
          maxQueued: 32 + i,
          connectReason: 'resume',
          previousStreamId: `00000000-0000-4000-8000-00000000000${i}`,
        }),
      );
      expect(epochs.get(sid)).toBe(`epoch-${sid}`);
      server.push(streamIdRef.current, {
        v: 1,
        type: 'mux_event',
        subscriptionId: subIds.get(sid),
        sessionId: sid,
        event: { v: 1, id: i, type: 'message_chunk', data: { idx: i } },
      });
    }

    await new Promise((r) => setTimeout(r, 20));
    for (let i = 1; i <= 6; i += 1) {
      const evs = received.get(`sess-${i}`)!;
      expect(evs).toHaveLength(1);
      expect((evs[0]!.data as Record<string, unknown>)['idx']).toBe(i);
    }

    // Abort pane 2: sends DELETE for pane 2 only; physical stream stays open.
    controllers[1]!.abort();
    await consumers[1];
    const deletes = server.requests.filter((r) => r.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toContain(
      encodeURIComponent(subIds.get('sess-2')!),
    );
    expect(server.streams.get(streamIdRef.current)!.aborted).toBe(false);

    // Abort remaining panes -> after idleCloseMs the physical stream closes.
    for (const c of controllers) c.abort();
    await Promise.all(consumers);
    await new Promise((r) => setTimeout(r, 80));
    expect(server.streams.get(streamIdRef.current)!.aborted).toBe(true);
    transport.dispose();
  });

  it('buffers early events arriving before POST resolves and calls onEpoch before yielding first event', async () => {
    const server = new ControlledMuxServer();
    server.stripHeaders = true; // Verify mux_ready fallback when headers are stripped.
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);

    server.onPostSubscribe = async (_req, parsed, streamId, pushFrame) => {
      // Push two events BEFORE the POST response resolves (classic server race).
      pushFrame({
        v: 1,
        type: 'mux_event',
        subscriptionId: parsed['subscriptionId'],
        sessionId: parsed['sessionId'],
        event: { v: 1, id: 10, type: 'message_chunk', data: { n: 1 } },
      });
      pushFrame({
        v: 1,
        type: 'mux_event',
        subscriptionId: parsed['subscriptionId'],
        sessionId: parsed['sessionId'],
        event: { v: 1, id: 11, type: 'message_chunk', data: { n: 2 } },
      });
      pushFrame({
        v: 1,
        type: 'mux_subscription_closed',
        subscriptionId: parsed['subscriptionId'],
        sessionId: parsed['sessionId'],
        reason: 'source_complete',
      });
      await new Promise((r) => setTimeout(r, 15));
      return undefined;
    };

    const order: string[] = [];
    for await (const ev of transport.subscribeEvents('s-race', {
      onSseStreamAccepted: () => order.push('accepted'),
      onEpoch: (ep) => order.push(`epoch:${ep}`),
      onEventStreamReady: () => order.push('ready'),
    })) {
      order.push(`event:${ev.id}`);
    }

    expect(order).toEqual([
      'accepted',
      'epoch:epoch-s-race',
      'ready',
      'event:10',
      'event:11',
    ]);
    transport.dispose();
  });

  it('drains buffered events before propagating an iterator error', async () => {
    const server = new ControlledMuxServer();
    server.onPostSubscribe = async (_req, parsed, _streamId, pushFrame) => {
      pushFrame({
        v: 1,
        type: 'mux_event',
        subscriptionId: parsed['subscriptionId'],
        event: { v: 1, id: 1, type: 'message_chunk', data: { n: 1 } },
      });
      pushFrame({
        v: 1,
        type: 'mux_subscription_closed',
        subscriptionId: parsed['subscriptionId'],
        reason: 'iterator_error',
        error: 'bridge iterator failed',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      return undefined;
    };
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
    );
    transport.setMultiplexEnabled(true);

    const events: DaemonEvent[] = [];
    await expect(async () => {
      for await (const event of transport.subscribeEvents('s-iterator-error')) {
        events.push(event);
      }
    }).rejects.toThrow('bridge iterator failed');
    expect(events.map((event) => event.id)).toEqual([1]);
    transport.dispose();
  });

  it('retries once on 404 mux_stream_not_found and preserves business HTTP errors without closing stream', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);

    let firstAttempt = true;
    server.onPostSubscribe = (_req, parsed) => {
      if (parsed['sessionId'] === 's-stale-stream' && firstAttempt) {
        firstAttempt = false;
        return new Response(
          JSON.stringify({
            error: 'Stream gone',
            code: 'mux_stream_not_found',
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed['sessionId'] === 's-missing') {
        return new Response(
          JSON.stringify({ error: 'Not found', code: 'session_not_found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      return undefined;
    };

    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const run = (async () => {
      for await (const _ of transport.subscribeEvents('s-stale-stream', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* empty */
      }
    })();
    await readyP;
    expect(server.streamCounter).toBe(2);

    // A business 404 (session_not_found) throws DaemonHttpError and keeps stream #2 alive.
    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-missing')) {
        /* empty */
      }
    }).rejects.toBeInstanceOf(DaemonHttpError);
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000002')!.aborted,
    ).toBe(false);

    ctrl.abort();
    await run;
    const before = server.requests.filter((r) => r.method === 'POST').length;
    server.onPostSubscribe = () =>
      Response.json({ code: 'mux_stream_not_found' }, { status: 404 });
    await expect(
      transport.subscribeEvents('stale-twice').next(),
    ).rejects.toMatchObject({
      status: 404,
      body: { code: 'mux_stream_not_found' },
    });
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(
      before + 2,
    );
    transport.dispose();
  });

  it('falls back transparently to legacy GET /session/:id/events when capability is absent or /events/multiplex returns 404', async () => {
    // Case 1: Old daemon without `session_events_multiplex` capability.
    const oldServer = new ControlledMuxServer();
    const oldClient = new DaemonClient({
      baseUrl: 'http://daemon.local',
      fetch: oldServer.fetch,
      initialCapabilities: {
        v: 1,
        features: ['session_events'],
      },
    });
    const oldEvents: DaemonEvent[] = [];
    for await (const ev of oldClient.subscribeEvents('s-old')) {
      oldEvents.push(ev);
    }
    expect(oldEvents).toHaveLength(1);
    expect(
      oldServer.requests.some((r) => r.url.includes('/events/multiplex')),
    ).toBe(false);
    expect(
      oldServer.requests.some((r) => r.url.endsWith('/session/s-old/events')),
    ).toBe(true);

    // Case 2: Capability advertised, but GET /events/multiplex returns 404.
    const degradeServer = new ControlledMuxServer();
    degradeServer.mux404 = true;
    const degradeClient = new DaemonClient({
      baseUrl: 'http://daemon.local',
      fetch: degradeServer.fetch,
      initialCapabilities: {
        v: 1,
        features: ['session_events', 'session_events_multiplex'],
      },
    });
    const degradedEvents: DaemonEvent[] = [];
    for await (const ev of degradeClient.subscribeEvents('s-degrade')) {
      degradedEvents.push(ev);
    }
    expect(degradedEvents).toHaveLength(1);
    expect(
      degradeServer.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);
    expect(
      degradeServer.requests.some((r) =>
        r.url.endsWith('/session/s-degrade/events'),
      ),
    ).toBe(true);

    // A successful legacy handshake permits a new mux probe without
    // interrupting the fallback stream that already delivered successful data.
    for await (const ev of degradeClient.subscribeEvents('s-degrade-2')) {
      degradedEvents.push(ev);
    }
    expect(degradedEvents).toHaveLength(2);
    expect(
      degradeServer.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(2);
  });

  it('recovers multiplexing before announcing a legacy handshake', async () => {
    const server = new ControlledMuxServer();
    let firstMux = true;
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      async (input, init) => {
        if (
          firstMux &&
          new URL(String(input)).pathname === '/events/multiplex'
        ) {
          firstMux = false;
          throw new TypeError('temporary transport blip');
        }
        return server.fetch(input, init);
      },
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);

    const ctrl = new AbortController();
    const nextCtrl = new AbortController();
    let nextSubscription: Promise<unknown> | undefined;
    for await (const _ of transport.subscribeEvents('s-ready-probe', {
      signal: ctrl.signal,
      onEventStreamReady: () => {
        const next = transport.subscribeEvents('s-after-ready-probe', {
          signal: nextCtrl.signal,
          onEventStreamReady: () => nextCtrl.abort(),
        });
        nextSubscription = next.next().then(() => next.return());
        ctrl.abort();
      },
    })) {
      /* drain */
    }
    await nextSubscription;

    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);
    expect(
      server.requests.some((r) =>
        r.url.endsWith('/session/s-after-ready-probe/events'),
      ),
    ).toBe(false);
    transport.dispose();
  });

  it.each(['EOF', 'error'])(
    'fans out disconnect (%s) to all subscribers and coalesces their reconnects onto 1 new stream',
    async (mode) => {
      const server = new ControlledMuxServer();
      const transport = new RestSseTransport(
        'http://daemon.local',
        undefined,
        server.fetch,
        { idleCloseMs: 1_000 },
      );
      transport.setMultiplexEnabled(true);

      const ready = [0, 1].map(() => {
        let r!: () => void;
        const p = new Promise<void>((res) => (r = res));
        return { p, r };
      });
      const run1 = [0, 1].map((i) =>
        (async () => {
          for await (const _ of transport.subscribeEvents(`s-${i}`, {
            onEventStreamReady: () => ready[i]!.r(),
          })) {
            /* drain */
          }
        })(),
      );
      await Promise.all(ready.map((x) => x.p));
      expect(server.streamCounter).toBe(1);

      if (mode === 'EOF') {
        server.closeStream('00000000-0000-4000-8000-000000000001');
        await Promise.all(run1);
      } else {
        const failure = new TypeError('socket disconnected');
        server.streams
          .get('00000000-0000-4000-8000-000000000001')!
          .controller.error(failure);
        for (const result of await Promise.allSettled(run1)) {
          expect(result.status).toBe('rejected');
          if (result.status === 'rejected') expect(result.reason).toBe(failure);
        }
      }
      // Both reconnect concurrently with their Last-Event-ID -> still only 1 new GET.
      const c2 = [new AbortController(), new AbortController()];
      const ready2 = [0, 1].map(() => {
        let r!: () => void;
        const p = new Promise<void>((res) => (r = res));
        return { p, r };
      });
      const run2 = [0, 1].map((i) =>
        (async () => {
          for await (const _ of transport.subscribeEvents(`s-${i}`, {
            lastEventId: 100 + i,
            epoch: `epoch-s-${i}`,
            signal: c2[i]!.signal,
            onEventStreamReady: () => ready2[i]!.r(),
          })) {
            /* drain */
          }
        })(),
      );
      await Promise.all(ready2.map((x) => x.p));
      expect(server.streamCounter).toBe(2);

      const secondStreamPosts = server.requests.filter(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('00000000-0000-4000-8000-000000000002'),
      );
      expect(secondStreamPosts).toHaveLength(2);
      const parsedBodies = secondStreamPosts.map((r) => JSON.parse(r.body!));
      expect(parsedBodies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: 's-0',
            lastEventId: 100,
            epoch: 'epoch-s-0',
          }),
          expect.objectContaining({
            sessionId: 's-1',
            lastEventId: 101,
            epoch: 'epoch-s-1',
          }),
        ]),
      );

      c2.forEach((c) => c.abort());
      await Promise.all(run2);
      transport.dispose();
    },
  );

  it('cleans up local subscription and issues best-effort DELETE when POST JSON body fails to parse', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);

    server.onPostSubscribe = () =>
      new Response('not-valid-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-bad-json')) {
        /* empty */
      }
    }).rejects.toThrow();

    // Stream must be closed immediately (idleCloseMs=0) once the failed
    // subscription is removed and pendingPosts drops back to 0.
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
    ).toBe(true);
    transport.dispose();
  });

  it('degrades to legacy GET /session/:id/events when GET /events/multiplex rejects with a CORS/network TypeError (R1-1)', async () => {
    const server = new ControlledMuxServer();
    const baseFetch = server.fetch;
    const corsBlockingFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(url).pathname === '/events/multiplex') {
          server.requests.push({
            url,
            method: (init?.method ?? 'GET').toUpperCase(),
            headers: {},
            body: null,
            signal: init?.signal ?? null,
          });
          throw new TypeError('Failed to fetch (CORS preflight rejected)');
        }
        return baseFetch(input, init);
      },
    ) as unknown as typeof globalThis.fetch;

    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      fetch: corsBlockingFetch,
      initialCapabilities: {
        v: 1,
        features: ['session_events', 'session_events_multiplex'],
      },
    });

    const events: DaemonEvent[] = [];
    for await (const ev of client.subscribeEvents('s-cors')) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);
    expect(
      server.requests.some((r) => r.url.endsWith('/session/s-cors/events')),
    ).toBe(true);
    client.dispose();
  });

  it('does not permanently disable multiplexing after a transient total outage where both mux and legacy throw TypeError', async () => {
    const server = new ControlledMuxServer();
    let offline = true;
    const baseFetch = server.fetch;
    const flakyFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (offline) throw new TypeError('fetch failed (ECONNREFUSED)');
        return baseFetch(input, init);
      },
    ) as unknown as typeof globalThis.fetch;

    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      fetch: flakyFetch,
      initialCapabilities: {
        v: 1,
        features: ['session_events', 'session_events_multiplex'],
      },
    });

    // While daemon is restarting, both mux and legacy fail with TypeError.
    await expect(async () => {
      for await (const _ of client.subscribeEvents('s-outage')) {
        /* empty */
      }
    }).rejects.toThrow(TypeError);

    // Once daemon returns, multiplexing must still be active.
    offline = false;
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const run = (async () => {
      for await (const _ of client.subscribeEvents('s-recovered', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await run;

    expect(
      server.requests.some((r) => r.url.endsWith('/events/multiplex')),
    ).toBe(true);
    expect(
      server.requests.some((r) =>
        r.url.endsWith('/session/s-recovered/events'),
      ),
    ).toBe(false);
    client.dispose();
  });

  it('caps per-subscription client buffer at maxQueued, evicting only the stalled pane while siblings keep streaming (R1-2)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);

    const subIds = new Map<string, string>();
    let streamId = '';
    server.onPostSubscribe = (_req, parsed, sid) => {
      streamId = sid;
      subIds.set(String(parsed['sessionId']), String(parsed['subscriptionId']));
      return undefined;
    };

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    let readyA!: () => void;
    let readyB!: () => void;
    const readyAP = new Promise<void>((r) => (readyA = r));
    const readyBP = new Promise<void>((r) => (readyB = r));

    const genA = transport.subscribeEvents('s-stalled', {
      maxQueued: 4,
      signal: ctrlA.signal,
      onEventStreamReady: () => readyA(),
    });
    const genB = transport.subscribeEvents('s-healthy', {
      maxQueued: 4,
      signal: ctrlB.signal,
      onEventStreamReady: () => readyB(),
    });

    // Advance both generators to wait for their first event (starts POST).
    const firstA = genA.next();
    const firstB = genB.next();
    await Promise.all([readyAP, readyBP]);

    // Deliver 1st event to A (resolves firstA, then A stops draining) and
    // push 5 more events so buffer exceeds cap=4 (4 buffered + 1 overflow).
    for (let i = 1; i <= 6; i += 1) {
      server.push(streamId, {
        v: 1,
        type: 'mux_event',
        subscriptionId: subIds.get('s-stalled'),
        sessionId: 's-stalled',
        event: { v: 1, id: i, type: 'message_chunk', data: { seq: i } },
      });
    }

    // Wait a tick for pump() to process all 6 frames and trip the overflow.
    await new Promise((r) => setTimeout(r, 25));

    // A drains its already-queued <=4 frames and terminates with overflow error.
    const seenA: number[] = [];
    const r1 = await firstA;
    if (!r1.done) seenA.push(r1.value.id!);
    let caughtA: unknown;
    try {
      while (true) {
        const next = await genA.next();
        if (next.done) break;
        seenA.push(next.value.id!);
      }
    } catch (err) {
      caughtA = err;
    }
    expect(seenA.length).toBeLessThanOrEqual(5);
    expect(caughtA).toBeInstanceOf(Error);
    expect((caughtA as Error).message).toMatch(/Session event queue overflow/);
    expect(
      server.requests.some(
        (r) =>
          r.method === 'DELETE' &&
          r.url.includes(encodeURIComponent(subIds.get('s-stalled')!)),
      ),
    ).toBe(true);

    // Sibling B continues receiving events on the same open stream.
    expect(server.streams.get(streamId)!.aborted).toBe(false);
    server.push(streamId, {
      v: 1,
      type: 'mux_event',
      subscriptionId: subIds.get('s-healthy'),
      sessionId: 's-healthy',
      event: { v: 1, id: 99, type: 'message_chunk', data: { ok: true } },
    });
    const rB = await firstB;
    expect(rB.done).toBe(false);
    expect(rB.value?.id).toBe(99);

    ctrlB.abort();
    await genB.return(undefined);
    transport.dispose();
  });

  it('tears down an orphaned mux stream when the sole waiter aborts mid-connect (R1-3)', async () => {
    const server = new ControlledMuxServer();
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((r) => (releaseConnect = r));
    const baseFetch = server.fetch;
    const deferredFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(url).pathname === '/events/multiplex') {
          await connectGate;
        }
        return baseFetch(input, init);
      },
    ) as unknown as typeof globalThis.fetch;

    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      deferredFetch,
      { idleCloseMs: 20 },
    );
    transport.setMultiplexEnabled(true);

    const ctrl = new AbortController();
    const subPromise = (async () => {
      for await (const _ of transport.subscribeEvents('s-abort-mid-open', {
        signal: ctrl.signal,
      })) {
        /* empty */
      }
    })();

    // Abort the sole waiter BEFORE GET /events/multiplex resolves.
    await new Promise((r) => setTimeout(r, 5));
    ctrl.abort();
    await expect(subPromise).rejects.toBe(ctrl.signal.reason);

    // Now let the in-flight GET /events/multiplex settle; it must be torn down
    // after idleCloseMs rather than leaking for the life of the page.
    releaseConnect();
    await new Promise((r) => setTimeout(r, 80));

    const opened = server.streams.get('00000000-0000-4000-8000-000000000001');
    expect(opened).toBeDefined();
    expect(opened!.aborted).toBe(true);
    expect(opened!.closed).toBe(true);
    transport.dispose();
  });

  it('detaches abort listeners from the shared stream signal when AbortSignal.any is unavailable (R1-14)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);

    const originalAny = (AbortSignal as unknown as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      const ctrl1 = new AbortController();
      let ready1!: () => void;
      const ready1P = new Promise<void>((r) => (ready1 = r));
      const run1 = (async () => {
        for await (const _ of transport.subscribeEvents('s-anchor', {
          signal: ctrl1.signal,
          onEventStreamReady: () => ready1(),
        })) {
          /* keep stream alive */
        }
      })();
      await ready1P;

      const streamReq = server.requests.find((r) =>
        r.url.endsWith('/events/multiplex'),
      );
      expect(streamReq?.signal).not.toBeNull();
      const baselineListeners = getEventListeners(
        streamReq!.signal!,
        'abort',
      ).length;

      // Subscribe and unsubscribe 5 more times on the same shared stream.
      for (let i = 0; i < 5; i += 1) {
        const c = new AbortController();
        let rdy!: () => void;
        const rdyP = new Promise<void>((r) => (rdy = r));
        const task = (async () => {
          for await (const _ of transport.subscribeEvents(`s-churn-${i}`, {
            signal: c.signal,
            onEventStreamReady: () => rdy(),
          })) {
            /* drain */
          }
        })();
        await rdyP;
        c.abort();
        await task;
      }

      const afterListeners = getEventListeners(
        streamReq!.signal!,
        'abort',
      ).length;
      expect(afterListeners).toBe(baselineListeners);

      ctrl1.abort();
      await run1;
      transport.dispose();
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }
  });

  it('propagates multiplex capability through AutoReconnectTransport including across reconnect replacement (R1-15)', async () => {
    const server = new ControlledMuxServer();
    let createdRestCount = 0;
    const makeRest = () => {
      createdRestCount += 1;
      return new RestSseTransport(
        'http://daemon.local',
        'secret',
        server.fetch,
        { idleCloseMs: 0 },
      );
    };
    const initialRest = makeRest();
    const wrapped = new AutoReconnectTransport({
      baseUrl: 'http://daemon.local',
      token: 'secret',
      fetch: server.fetch,
      initial: initialRest,
      factory: () => makeRest(),
    });
    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      token: 'secret',
      fetch: server.fetch,
      transport: wrapped,
      initialCapabilities: {
        v: 1,
        features: ['session_events', 'session_events_multiplex'],
      },
    });

    const ctrl1 = new AbortController();
    let ready1!: () => void;
    const ready1P = new Promise<void>((r) => (ready1 = r));
    const run1 = (async () => {
      for await (const _ of client.subscribeEvents('s-wrapped-1', {
        signal: ctrl1.signal,
        onEventStreamReady: () => ready1(),
      })) {
        /* drain */
      }
    })();
    await ready1P;
    ctrl1.abort();
    await run1;

    expect(
      server.requests.some((r) => r.url.endsWith('/events/multiplex')),
    ).toBe(true);
    expect(
      server.requests.some((r) =>
        r.url.includes('/session/s-wrapped-1/events'),
      ),
    ).toBe(false);

    // Dispose the inner transport to force AutoReconnectTransport._doReconnect
    // on the next call; the replacement transport must still use multiplex.
    initialRest.dispose();
    const ctrl2 = new AbortController();
    let ready2!: () => void;
    const ready2P = new Promise<void>((r) => (ready2 = r));
    const run2 = (async () => {
      for await (const _ of client.subscribeEvents('s-wrapped-2', {
        signal: ctrl2.signal,
        onEventStreamReady: () => ready2(),
      })) {
        /* drain */
      }
    })();
    await ready2P;
    ctrl2.abort();
    await run2;

    expect(createdRestCount).toBe(2);
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      server.requests.some((r) =>
        r.url.includes('/session/s-wrapped-2/events'),
      ),
    ).toBe(false);
    client.dispose();
  });

  it('closes the mux stream immediately when document.visibilityState is hidden on both abort and generator return (R1-18)', async () => {
    const originalDoc = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, 'document', {
      value: { visibilityState: 'hidden' },
      configurable: true,
      writable: true,
    });

    try {
      // (a) Abort path with a very long idleCloseMs (60s) must still close immediately.
      const serverA = new ControlledMuxServer();
      const transportA = new RestSseTransport(
        'http://daemon.local',
        undefined,
        serverA.fetch,
        { idleCloseMs: 60_000 },
      );
      transportA.setMultiplexEnabled(true);

      const ctrlA = new AbortController();
      let readyA!: () => void;
      const readyAP = new Promise<void>((r) => (readyA = r));
      const runA = (async () => {
        for await (const _ of transportA.subscribeEvents('s-hidden-abort', {
          signal: ctrlA.signal,
          onEventStreamReady: () => readyA(),
        })) {
          /* drain */
        }
      })();
      await readyAP;
      ctrlA.abort();
      await runA;
      expect(
        serverA.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
      ).toBe(true);
      transportA.dispose();

      // (b) Generator .return() path (break out of for-await without signal
      // abort) with 60s idleCloseMs must still close immediately when hidden.
      const serverB = new ControlledMuxServer();
      const transportB = new RestSseTransport(
        'http://daemon.local',
        undefined,
        serverB.fetch,
        { idleCloseMs: 60_000 },
      );
      transportB.setMultiplexEnabled(true);

      serverB.onPostSubscribe = (_req, parsed, streamId, pushFrame) => {
        pushFrame({
          v: 1,
          type: 'mux_event',
          subscriptionId: parsed['subscriptionId'],
          sessionId: parsed['sessionId'],
          event: { v: 1, id: 1, type: 'message_chunk', data: { ok: true } },
        });
        return undefined;
      };

      const seenB: DaemonEvent[] = [];
      for await (const ev of transportB.subscribeEvents('s-hidden-return')) {
        seenB.push(ev);
        break;
      }
      expect(seenB).toHaveLength(1);
      expect(
        serverB.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
      ).toBe(true);
      transportB.dispose();
    } finally {
      if (originalDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, 'document', {
          value: originalDoc,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it('sends best-effort DELETE and falls back to session SSE when the POST response is lost (R1-21)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);

    let postedSubId = '';
    server.onPostSubscribe = (_req, parsed) => {
      postedSubId = String(parsed['subscriptionId']);
      throw new TypeError('fetch failed (response lost on keep-alive reset)');
    };

    const events: DaemonEvent[] = [];
    for await (const event of transport.subscribeEvents('s-post-drop')) {
      events.push(event);
    }
    expect(events).toMatchObject([{ data: { legacy: 's-post-drop' } }]);

    expect(postedSubId).not.toBe('');
    expect(
      server.requests.some(
        (r) =>
          r.method === 'DELETE' &&
          r.url.includes(encodeURIComponent(postedSubId)),
      ),
    ).toBe(true);
    transport.dispose();
  });

  it('references DaemonTransportClosedError on disposed multiplexer', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
    );
    transport.setMultiplexEnabled(true);
    transport.dispose();
    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-disposed')) {
        /* empty */
      }
    }).rejects.toBeInstanceOf(DaemonTransportClosedError);
  });

  it('releases the subscription and idle-closes the stream when a caller callback throws (R2-2)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 20 },
    );
    transport.setMultiplexEnabled(true);

    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-callback-throws', {
        onEpoch: () => {
          throw new Error('BOOM');
        },
      })) {
        /* empty */
      }
    }).rejects.toThrow('BOOM');

    expect(server.requests.filter((r) => r.method === 'DELETE')).toHaveLength(
      1,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
    ).toBe(true);
    transport.dispose();
  });

  it('honors the default idle close through AutoReconnectTransport and its replacements (R2-19)', async () => {
    const server = new ControlledMuxServer();
    const initial = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 20 },
    );
    const wrapped = new AutoReconnectTransport({
      baseUrl: 'http://daemon.local',
      fetch: server.fetch,
      initial,
    });
    wrapped.setMultiplexEnabled(true);

    const runOnce = async (sid: string) => {
      const ctrl = new AbortController();
      let ready!: () => void;
      const readyP = new Promise<void>((r) => (ready = r));
      const task = (async () => {
        for await (const _ of wrapped.subscribeEvents(sid, {
          signal: ctrl.signal,
          onEventStreamReady: () => ready(),
        })) {
          /* drain */
        }
      })();
      await readyP;
      ctrl.abort();
      await task;
    };

    await runOnce('s-idle-1');
    await new Promise((r) => setTimeout(r, 80));
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
    ).toBe(true);

    // A wrapper-created replacement must not clone an external initial override.
    initial.dispose();
    await runOnce('s-idle-2');
    await new Promise((r) => setTimeout(r, 80));
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000002')!.aborted,
    ).toBe(false);
    await new Promise((r) => setTimeout(r, 1500));
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000002')!.aborted,
    ).toBe(true);
    wrapped.dispose();
  });

  it('re-opens the mux endpoint after re-enabling multiplexing following an unavailable mark (R2-20)', async () => {
    const server = new ControlledMuxServer();
    server.mux404 = true;
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    for await (const _ of transport.subscribeEvents('s-degrade-once')) {
      /* drain legacy */
    }
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);

    server.mux404 = false;
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-reenabled', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(2);
    transport.dispose();
  });

  it('times out while waiting for mux_ready and falls back to legacy SSE', async () => {
    const server = new ControlledMuxServer();
    server.stripHeaders = true;
    server.readyBarrier = new Promise<void>(() => {});
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
    );
    transport.setMultiplexEnabled(true);
    const events: DaemonEvent[] = [];
    for await (const event of transport.subscribeEvents('s-ready-stall', {
      connectTimeoutMs: 25,
    })) {
      events.push(event);
    }
    expect(events).toHaveLength(1);
    expect(
      server.requests.some((r) =>
        r.url.endsWith('/session/s-ready-stall/events'),
      ),
    ).toBe(true);
    expect(
      server.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
    ).toBe(true);
    transport.dispose();
  });

  it('honors a joining waiter deadline without cancelling the shared connect', async () => {
    vi.useFakeTimers();
    const server = new ControlledMuxServer();
    server.stripHeaders = true;
    let releaseReady!: () => void;
    server.readyBarrier = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    const ownerCtrl = new AbortController();
    let ownerReady!: () => void;
    const ownerReadyP = new Promise<void>((resolve) => {
      ownerReady = resolve;
    });
    try {
      const ownerTask = (async () => {
        for await (const _ of transport.subscribeEvents('s-owner', {
          signal: ownerCtrl.signal,
          connectTimeoutMs: 100,
          onEventStreamReady: () => ownerReady(),
        })) {
          /* hold */
        }
      })();
      await vi.advanceTimersByTimeAsync(0);

      const joinerReady = vi.fn();
      const joinerTask = (async () => {
        for await (const _ of transport.subscribeEvents('s-joiner', {
          connectTimeoutMs: 20,
          onEventStreamReady: joinerReady,
        })) {
          /* hold */
        }
      })().catch((error: unknown) => error as Error);
      await vi.advanceTimersByTimeAsync(25);
      expect(await joinerTask).toHaveProperty('name', 'TimeoutError');
      expect(joinerReady).not.toHaveBeenCalled();

      releaseReady();
      await ownerReadyP;
      expect(
        server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
      ).toHaveLength(1);
      expect(
        server.streams.get('00000000-0000-4000-8000-000000000001')!.aborted,
      ).toBe(false);
      ownerCtrl.abort();
      await ownerTask;
    } finally {
      transport.dispose();
      vi.useRealTimers();
    }
  });

  it('does not post a second subscription acquired just before withdrawal', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
    );
    transport.setMultiplexEnabled(true);
    const ready = vi.fn();
    let second!: Promise<IteratorResult<DaemonEvent>>;
    const first = transport.subscribeEvents('first', {
      onEventStreamReady() {
        second = transport
          .subscribeEvents('second', { onEventStreamReady: ready })
          .next();
        transport.setMultiplexEnabled(false);
      },
    });
    await expect(first.next()).resolves.toMatchObject({ done: true });
    await expect(second).resolves.toMatchObject({ done: true });
    expect(ready).not.toHaveBeenCalled();
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    transport.dispose();
  });

  it('skips accepted, epoch and ready callbacks after closing during a pending POST', async () => {
    const server = new ControlledMuxServer();
    let resolveSubscribe!: (res: Response) => void;
    let postStarted!: () => void;
    const postStartedP = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    server.onPostSubscribe = () => {
      postStarted();
      return new Promise<Response>((resolve) => {
        resolveSubscribe = resolve;
      });
    };
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    const accepted = vi.fn();
    const onEpoch = vi.fn();
    const ready = vi.fn();
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-close-post', {
        onSseStreamAccepted: accepted,
        onEpoch,
        onEventStreamReady: ready,
      })) {
        /* hold */
      }
    })();

    await postStartedP;
    transport.setMultiplexEnabled(false);
    expect(
      server.requests.find((r) => r.method === 'POST')?.signal?.aborted,
    ).toBe(true);
    resolveSubscribe(
      new Response(JSON.stringify({ eventEpoch: 'epoch-close' }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(server.streamCounter).toBe(1);
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    await task;
    expect(accepted).not.toHaveBeenCalled();
    expect(onEpoch).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    transport.dispose();
  });

  it('keeps the subscription deadline valid through a stream-not-found retry', async () => {
    const server = new ControlledMuxServer();
    let posts = 0;
    server.onPostSubscribe = async () => {
      posts++;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return Response.json({ code: 'mux_stream_not_found' }, { status: 404 });
    };
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
    );
    transport.setMultiplexEnabled(true);
    vi.useFakeTimers();
    try {
      const result = transport
        .subscribeEvents('s-retry-deadline', { connectTimeoutMs: 200 })
        .next()
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(199);
      expect(posts).toBe(2);
      const retry = server.requests.filter((r) => r.method === 'POST')[1]!;
      expect(retry.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(retry.signal?.reason).toMatchObject({ name: 'TimeoutError' });
      await expect(result).resolves.toBe(retry.signal?.reason);
    } finally {
      transport.dispose();
      vi.useRealTimers();
    }
  });

  it('degrades to legacy SSE when the mux connect phase times out, and retries a fresh GET later (R2-21)', async () => {
    const server = new ControlledMuxServer();
    server.hangMuxGet = true;
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);

    const events: DaemonEvent[] = [];
    for await (const ev of transport.subscribeEvents('s-connect-timeout', {
      connectTimeoutMs: 30,
    })) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(
      server.requests.some((r) =>
        r.url.endsWith('/session/s-connect-timeout/events'),
      ),
    ).toBe(true);

    server.hangMuxGet = false;
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-after-timeout', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')).length,
    ).toBeGreaterThanOrEqual(2);
    transport.dispose();
  });

  it('sends the bearer token on GET, POST and DELETE and fails closed without it (R2-22)', async () => {
    const server = new ControlledMuxServer();
    server.requireBearer = 'secret';
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-auth', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;

    for (const method of ['GET', 'POST', 'DELETE']) {
      const req = server.requests.find(
        (r) =>
          r.method === method &&
          (method === 'GET'
            ? r.url.endsWith('/events/multiplex')
            : r.url.includes('/subscriptions')),
      );
      expect(req?.headers['authorization']).toBe('Bearer secret');
    }

    const anonymous = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    anonymous.setMultiplexEnabled(true);
    await expect(async () => {
      for await (const _ of anonymous.subscribeEvents('s-anon')) {
        /* empty */
      }
    }).rejects.toBeInstanceOf(DaemonHttpError);
    anonymous.dispose();
    transport.dispose();
  });

  it('uses the mux_ready frame stream id when the header id is invalid, and rejects when neither is valid (R2-23)', async () => {
    const server = new ControlledMuxServer();
    server.stripHeaders = true;
    server.readyStreamId = 'not a valid id';
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    // Header stripped and frame id invalid -> no usable credentials.
    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-bad-ids')) {
        /* empty */
      }
    }).rejects.toThrow('mux_ready missing');
    expect(
      server.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);
    transport.dispose();

    // Invalid header but valid frame id: the frame id must drive the POST.
    const okServer = new ControlledMuxServer();
    okServer.streamIdHeader = 'bogus header id';
    const okTransport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      okServer.fetch,
      { idleCloseMs: 0 },
    );
    okTransport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of okTransport.subscribeEvents('s-frame-id', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    expect(
      okServer.requests.some(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('00000000-0000-4000-8000-000000000001'),
      ),
    ).toBe(true);
    okTransport.dispose();
  });

  it('subscribes successfully without invoking onEpoch when the response omits eventEpoch (R2-24)', async () => {
    const server = new ControlledMuxServer();
    server.omitEpoch = true;
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    const onEpoch = vi.fn();
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-no-epoch', {
        signal: ctrl.signal,
        onEpoch,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    expect(onEpoch).not.toHaveBeenCalled();
    transport.dispose();
  });

  it('carries the stream token on DELETE and rejects a wrong token (R2-25)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-del-token', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    const del = server.requests.find((r) => r.method === 'DELETE');
    expect(del?.headers['x-qwen-mux-stream-token']).toBe('tok-1');

    const wrong = await server.fetch(
      'http://daemon.local/events/multiplex/00000000-0000-4000-8000-000000000001/subscriptions/x',
      { method: 'DELETE', headers: { 'X-Qwen-Mux-Stream-Token': 'nope' } },
    );
    expect(wrong.status).toBe(403);
    transport.dispose();
  });

  it('keeps the shared stream open across the idle grace window and closes only after it elapses (R2-26)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 150 },
    );
    transport.setMultiplexEnabled(true);
    const ctrl = new AbortController();
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-grace', {
        signal: ctrl.signal,
        onEventStreamReady: () => ready(),
      })) {
        /* drain */
      }
    })();
    await readyP;
    ctrl.abort();
    await task;
    const entry = server.streams.get('00000000-0000-4000-8000-000000000001')!;
    expect(entry.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 260));
    expect(entry.aborted).toBe(true);
    transport.dispose();
  });

  it('sends DELETE for the subscription whose POST body failed to parse (R2-27)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 0 },
    );
    transport.setMultiplexEnabled(true);
    let postedId = '';
    server.onPostSubscribe = (_req, parsed) => {
      postedId = String(parsed['subscriptionId']);
      return new Response('not-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    await expect(async () => {
      for await (const _ of transport.subscribeEvents('s-bad-body')) {
        /* empty */
      }
    }).rejects.toThrow();
    expect(postedId).not.toBe('');
    expect(
      server.requests.some(
        (r) =>
          r.method === 'DELETE' && r.url.includes(encodeURIComponent(postedId)),
      ),
    ).toBe(true);
    transport.dispose();
  });

  it('adds exactly one in-flight abort listener on the shared stream signal and removes it on settle (R2-28)', async () => {
    const server = new ControlledMuxServer();
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      server.fetch,
      { idleCloseMs: 1_000 },
    );
    transport.setMultiplexEnabled(true);

    const anchorCtrl = new AbortController();
    let anchorReady!: () => void;
    const anchorReadyP = new Promise<void>((r) => (anchorReady = r));
    const anchorTask = (async () => {
      for await (const _ of transport.subscribeEvents('s-anchor', {
        signal: anchorCtrl.signal,
        onEventStreamReady: () => anchorReady(),
      })) {
        /* keep stream alive */
      }
    })();
    await anchorReadyP;
    const streamSignal = server.requests.find((r) =>
      r.url.endsWith('/events/multiplex'),
    )!.signal!;
    // Native AbortSignal.any wires dependencies internally and is not
    // observable via getEventListeners; force the manual composition arm so
    // the in-flight listener is countable (same approach as the R1-14 test).
    const originalAny = (AbortSignal as unknown as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const baseline = getEventListeners(streamSignal, 'abort').length;

      let releasePost!: () => void;
      const postGate = new Promise<void>((r) => (releasePost = r));
      server.onPostSubscribe = async () => {
        await postGate;
        return undefined;
      };
      const gatedCtrl = new AbortController();
      const gatedTask = (async () => {
        for await (const _ of transport.subscribeEvents('s-gated', {
          signal: gatedCtrl.signal,
        })) {
          /* drain */
        }
      })();
      await new Promise((r) => setTimeout(r, 20));
      expect(getEventListeners(streamSignal, 'abort').length).toBe(
        baseline + 1,
      );
      releasePost();
      await new Promise((r) => setTimeout(r, 20));
      gatedCtrl.abort();
      await gatedTask;
      expect(getEventListeners(streamSignal, 'abort').length).toBe(baseline);

      anchorCtrl.abort();
      await anchorTask;
      transport.dispose();
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }
  });

  it('rejects with DaemonTransportClosedError and aborts the physical stream when disposed mid-connect (R2-29)', async () => {
    const server = new ControlledMuxServer();
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((r) => (releaseConnect = r));
    const baseFetch = server.fetch;
    const gatedFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input);
        if (new URL(url).pathname === '/events/multiplex') await connectGate;
        return baseFetch(input, init);
      },
    ) as unknown as typeof globalThis.fetch;
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      gatedFetch,
      { idleCloseMs: 20 },
    );
    transport.setMultiplexEnabled(true);
    const task = (async () => {
      for await (const _ of transport.subscribeEvents('s-dispose-mid')) {
        /* empty */
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    transport.dispose();
    releaseConnect();
    await expect(task).rejects.toBeInstanceOf(DaemonTransportClosedError);
    await new Promise((r) => setTimeout(r, 60));
    const entry = server.streams.get('00000000-0000-4000-8000-000000000001');
    expect(entry?.aborted).toBe(true);
    expect(server.requests.some((req) => req.method === 'POST')).toBe(false);
  });
});
