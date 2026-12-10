/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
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
  mux404 = false;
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

      const u = new URL(url);
      if (method === 'GET' && u.pathname === '/events/multiplex') {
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
        req.signal?.addEventListener(
          'abort',
          () => {
            entry.aborted = true;
            this.closeStream(streamId);
          },
          { once: true },
        );
        this.push(streamId, {
          v: 1,
          type: 'mux_ready',
          data: { streamId, streamToken: token },
        });
        const respHeaders: Record<string, string> = {
          'content-type': 'text/event-stream; charset=utf-8',
        };
        if (!this.stripHeaders) {
          respHeaders['x-qwen-sse-stream-id'] = streamId;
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
          const custom = await this.onPostSubscribe(
            req,
            parsed,
            streamId,
            (frame) => this.push(streamId, frame),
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
            eventEpoch: `epoch-${String(parsed['sessionId'])}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const delMatch = u.pathname.match(
        /^\/events\/multiplex\/([^/]+)\/subscriptions\/([^/]+)$/,
      );
      if (method === 'DELETE' && delMatch) {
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

    // Subsequent subscriptions skip /events/multiplex once marked unavailable.
    for await (const _ of degradeClient.subscribeEvents('s-degrade-2')) {
      /* drain */
    }
    expect(
      degradeServer.requests.filter((r) => r.url.endsWith('/events/multiplex')),
    ).toHaveLength(1);
  });

  it('fans out disconnect to all subscribers and coalesces their reconnects onto 1 new stream', async () => {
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

    // Server closes the underlying physical stream -> both subscribers finish cleanly.
    server.closeStream('00000000-0000-4000-8000-000000000001');
    await Promise.all(run1);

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
  });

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
});
