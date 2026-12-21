/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSseIdleTimeoutError,
  DaemonTransportClosedError,
  DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  parseNamedSseStream,
  parseSseStream,
  type DaemonEvent,
} from '../../src/daemon/index.js';
import {
  AutoReconnectTransport,
  RestSseTransport,
} from '../../src/daemon/transports.js';

const encoder = new TextEncoder();

interface ControlledBody {
  body: ReadableStream<Uint8Array>;
  push(text: string): void;
  pushBytes(bytes: Uint8Array): void;
  close(): void;
  readonly cancelled: boolean;
  readonly cancelCount: number;
}

function createControlledBody(): ControlledBody {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelCount = 0;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelCount += 1;
    },
  });
  return {
    body,
    push(text: string) {
      controller.enqueue(encoder.encode(text));
    },
    pushBytes(bytes: Uint8Array) {
      controller.enqueue(bytes);
    },
    close() {
      controller.close();
    },
    get cancelled() {
      return cancelCount > 0;
    },
    get cancelCount() {
      return cancelCount;
    },
  };
}

function sseResponse(
  body: ReadableStream<Uint8Array>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      ...extraHeaders,
    },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SSE read-idle watchdog (sse.ts)', () => {
  it('resets the idle timer on `: heartbeat` comments and fires onActivity for both parsers', async () => {
    vi.useFakeTimers();

    for (const mode of ['events', 'named'] as const) {
      const stream = createControlledBody();
      const onActivity = vi.fn();
      const received: unknown[] = [];

      const consume = (async () => {
        if (mode === 'events') {
          for await (const ev of parseSseStream(stream.body, undefined, {
            readIdleTimeoutMs: 1_000,
            onActivity,
          })) {
            received.push(ev);
          }
        } else {
          for await (const frame of parseNamedSseStream(
            stream.body,
            undefined,
            {
              readIdleTimeoutMs: 1_000,
              onActivity,
            },
          )) {
            received.push(frame);
          }
        }
      })();

      // Advance past multiple 1,000ms windows with `: heartbeat\n\n` every 700ms.
      for (let i = 0; i < 4; i += 1) {
        await vi.advanceTimersByTimeAsync(700);
        stream.push(': heartbeat\n\n');
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(onActivity).toHaveBeenCalledTimes(4);
      expect(stream.cancelled).toBe(false);

      if (mode === 'events') {
        stream.push(
          'id: 7\ndata: {"v":1,"id":7,"type":"session_ready","ts":1,"sessionId":"s1","data":{}}\n\n',
        );
      } else {
        stream.push('event: ping\ndata: {"v":1,"ok":true}\n\n');
      }
      stream.close();
      await consume;

      expect(onActivity).toHaveBeenCalledTimes(5);
      expect(received).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('cancels the stalled reader once and throws DaemonSseIdleTimeoutError with zero leaked timers', async () => {
    vi.useFakeTimers();
    const stream = createControlledBody();
    const onActivity = vi.fn();

    const iter = parseSseStream(stream.body, undefined, {
      readIdleTimeoutMs: 1_500,
      onActivity,
    });

    const caught = iter.next().then(
      () => undefined,
      (err: unknown) => err,
    );

    await vi.advanceTimersByTimeAsync(1_499);
    expect(stream.cancelled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;

    expect(err).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(err).not.toBeInstanceOf(DaemonTransportClosedError);
    expect((err as DaemonSseIdleTimeoutError).timeoutMs).toBe(1_500);
    expect((err as DaemonSseIdleTimeoutError).retryable).toBe(true);
    expect(stream.cancelCount).toBe(1);
    expect(onActivity).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reset the idle watchdog or invoke onActivity on zero-byte chunks', async () => {
    vi.useFakeTimers();
    const stream = createControlledBody();
    const onActivity = vi.fn();

    const iter = parseSseStream(stream.body, undefined, {
      readIdleTimeoutMs: 1_000,
      onActivity,
    });
    const caught = iter.next().then(
      () => undefined,
      (err: unknown) => err,
    );

    await vi.advanceTimersByTimeAsync(600);
    stream.pushBytes(new Uint8Array(0));
    await Promise.resolve();
    expect(onActivity).not.toHaveBeenCalled();

    // Only 400ms remain, not a fresh 1,000ms window.
    await vi.advanceTimersByTimeAsync(400);
    const err = await caught;

    expect(err).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(onActivity).not.toHaveBeenCalled();
    expect(stream.cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('spends budget on zero-byte chunks but resets it on a later non-empty heartbeat', async () => {
    vi.useFakeTimers();
    const stream = createControlledBody();
    const onActivity = vi.fn();
    const received: DaemonEvent[] = [];

    const consume = (async () => {
      for await (const ev of parseSseStream(stream.body, undefined, {
        readIdleTimeoutMs: 1_000,
        onActivity,
      })) {
        received.push(ev);
      }
    })();

    await vi.advanceTimersByTimeAsync(400);
    stream.pushBytes(new Uint8Array(0));
    await vi.advanceTimersByTimeAsync(300);
    stream.push(': heartbeat\n\n');
    await vi.advanceTimersByTimeAsync(700);
    stream.push(
      'id: 1\ndata: {"v":1,"id":1,"type":"session_ready","ts":1,"sessionId":"s1","data":{}}\n\n',
    );
    await vi.advanceTimersByTimeAsync(0);
    stream.close();
    await consume;

    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disables the watchdog when readIdleTimeoutMs is 0 while still reporting onActivity', async () => {
    vi.useFakeTimers();
    const stream = createControlledBody();
    const onActivity = vi.fn();
    const events: DaemonEvent[] = [];

    const consume = (async () => {
      for await (const ev of parseSseStream(stream.body, undefined, {
        readIdleTimeoutMs: 0,
        onActivity,
      })) {
        events.push(ev);
      }
    })();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(stream.cancelled).toBe(false);
    stream.push(': heartbeat\n\n');
    stream.push(
      'id: 1\ndata: {"v":1,"id":1,"type":"session_ready","ts":1,"sessionId":"s1","data":{}}\n\n',
    );
    stream.close();
    await consume;

    expect(events).toHaveLength(1);
    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the watchdog timer cleanly when AbortSignal fires before timeout', async () => {
    vi.useFakeTimers();
    const stream = createControlledBody();
    const ctrl = new AbortController();

    const iter = parseSseStream(stream.body, ctrl.signal, {
      readIdleTimeoutMs: 2_000,
    });
    const pending = iter.next();

    await vi.advanceTimersByTimeAsync(500);
    ctrl.abort();
    const result = await pending;
    expect(result.done).toBe(true);
    expect(stream.cancelCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Advancing well beyond the original timeout must not raise any error.
    await vi.advanceTimersByTimeAsync(10_000);
  });
});

describe('RestSseTransport read-idle watchdog & reconnect', () => {
  it('enables the 45s default watchdog, tears down cleanly on timeout, and allows Last-Event-ID reconnect', async () => {
    vi.useFakeTimers();
    expect(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS).toBe(45_000);

    const streams: ControlledBody[] = [];
    const seenLastEventIds: Array<string | null> = [];
    const fetchSignals: Array<AbortSignal | null | undefined> = [];

    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenLastEventIds.push(headers.get('last-event-id'));
      fetchSignals.push(init?.signal);
      const s = createControlledBody();
      streams.push(s);
      return sseResponse(s.body);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'tok',
      fetchFn,
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      token: 'tok',
      transport,
    });

    const activities: number[] = [];
    const received: DaemonEvent[] = [];

    const firstAttempt = (async () => {
      for await (const ev of client.subscribeEvents('sess-1', {
        onActivity: () => activities.push(Date.now()),
      })) {
        received.push(ev);
      }
    })().then(
      () => undefined,
      (err: unknown) => err,
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(streams).toHaveLength(1);

    // Deliver event #1, then keep alive with 15s heartbeats across 60s.
    streams[0]!.push(
      'id: 1\ndata: {"v":1,"id":1,"type":"session_ready","ts":1,"sessionId":"sess-1","data":{}}\n\n',
    );
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      streams[0]!.push(': heartbeat\n\n');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(received).toHaveLength(1);
    expect(activities).toHaveLength(5);

    // Now simulate a silent half-open TCP drop for 45s.
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetchSignals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await firstAttempt;
    expect(err).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect((err as DaemonSseIdleTimeoutError).timeoutMs).toBe(45_000);
    expect(streams[0]!.cancelled).toBe(true);
    expect(fetchSignals[0]?.aborted).toBe(true);
    expect(transport.connected).toBe(true);

    // Reconnect with Last-Event-ID: 1 on the same transport.
    const secondAttempt = (async () => {
      for await (const ev of client.subscribeEvents('sess-1', {
        lastEventId: 1,
        onActivity: () => activities.push(Date.now()),
      })) {
        received.push(ev);
      }
    })();

    await Promise.resolve();
    await Promise.resolve();
    expect(streams).toHaveLength(2);
    expect(seenLastEventIds).toEqual([null, '1']);

    streams[1]!.push(
      'id: 2\ndata: {"v":1,"id":2,"type":"turn_complete","ts":2,"sessionId":"sess-1","data":{}}\n\n',
    );
    streams[1]!.close();
    await secondAttempt;

    expect(received.map((e) => e.id)).toEqual([1, 2]);
    client.dispose();
  });

  it('supports disabling the watchdog with sseReadIdleTimeoutMs: 0', async () => {
    vi.useFakeTimers();
    const s = createControlledBody();
    const fetchFn = vi.fn<typeof fetch>(async () => sseResponse(s.body));
    const transport = new RestSseTransport(
      'http://daemon.local',
      undefined,
      fetchFn,
      { sseReadIdleTimeoutMs: 0 },
    );

    const events: DaemonEvent[] = [];
    const run = (async () => {
      for await (const ev of transport.subscribeEvents('sess-zero', {})) {
        events.push(ev);
      }
    })();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(s.cancelled).toBe(false);
    s.push(
      'id: 1\ndata: {"v":1,"id":1,"type":"session_ready","ts":1,"sessionId":"sess-zero","data":{}}\n\n',
    );
    s.close();
    await run;

    expect(events).toHaveLength(1);
    transport.dispose();
  });
});

describe('sse-multiplexer read-idle watchdog & recovery', () => {
  it('propagates heartbeat onActivity to all subscribers, tears down cleanly on idle timeout without disabling mux, and reconnects cleanly', async () => {
    vi.useFakeTimers();
    const muxStreams: ControlledBody[] = [];
    const muxSignals: Array<AbortSignal | null | undefined> = [];
    const subPayloads: Array<Record<string, unknown>> = [];
    let streamSeq = 0;

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        streamSeq += 1;
        const streamId = `00000000-0000-4000-8000-00000000000${streamSeq}`;
        const body = createControlledBody();
        muxStreams.push(body);
        muxSignals.push(init?.signal);
        return sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': streamId,
          'X-Qwen-Mux-Stream-Token': `tok-${streamSeq}`,
        });
      }
      if (url.includes('/subscriptions') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        subPayloads.push(parsed);
        return Response.json({ ok: true, eventEpoch: 'epoch-1' });
      }
      if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
      { sseReadIdleTimeoutMs: 2_000, idleCloseMs: 5_000 },
    );
    transport.setMultiplexEnabled(true);

    const onActivityA = vi.fn(() => {
      throw new Error('noisy subscriber callback');
    });
    const onActivityB = vi.fn();
    let readyA!: () => void;
    let readyB!: () => void;
    const readyAP = new Promise<void>((r) => (readyA = r));
    const readyBP = new Promise<void>((r) => (readyB = r));

    const runA = (async () => {
      for await (const _ of transport.subscribeEvents('s-a', {
        onEventStreamReady: () => readyA(),
        onActivity: onActivityA,
      })) {
        /* drain */
      }
    })().then(
      () => undefined,
      (err: unknown) => err,
    );

    const runB = (async () => {
      for await (const _ of transport.subscribeEvents('s-b', {
        onEventStreamReady: () => readyB(),
        onActivity: onActivityB,
      })) {
        /* drain */
      }
    })().then(
      () => undefined,
      (err: unknown) => err,
    );

    await Promise.all([readyAP, readyBP]);
    expect(muxStreams).toHaveLength(1);

    // Heartbeats keep the shared stream alive and reach both subscribers even
    // though subscriber A's callback throws.
    await vi.advanceTimersByTimeAsync(1_500);
    muxStreams[0]!.push(': heartbeat\n\n');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);
    muxStreams[0]!.push(': heartbeat\n\n');
    await vi.advanceTimersByTimeAsync(0);

    expect(onActivityA).toHaveBeenCalledTimes(2);
    expect(onActivityB).toHaveBeenCalledTimes(2);
    expect(muxStreams[0]!.cancelled).toBe(false);

    // Go completely silent past 2,000ms.
    await vi.advanceTimersByTimeAsync(2_000);
    const [errA, errB] = await Promise.all([runA, runB]);

    expect(errA).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(errB).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(muxStreams[0]!.cancelled).toBe(true);
    expect(muxSignals[0]?.aborted).toBe(true);

    // Reconnect must open a fresh multiplexed stream (mux NOT disabled) and
    // forward Last-Event-ID + epoch.
    const reconnected: DaemonEvent[] = [];
    let readyReconnect!: () => void;
    const readyReconnectP = new Promise<void>((r) => (readyReconnect = r));
    const reconnectCtrl = new AbortController();
    const runReconnect = (async () => {
      for await (const ev of transport.subscribeEvents('s-a', {
        lastEventId: 42,
        epoch: 'epoch-1',
        signal: reconnectCtrl.signal,
        onEventStreamReady: () => readyReconnect(),
      })) {
        reconnected.push(ev);
      }
    })();

    await readyReconnectP;
    expect(muxStreams).toHaveLength(2);
    const latestSub = subPayloads.at(-1)!;
    expect(latestSub['lastEventId']).toBe(42);
    expect(latestSub['epoch']).toBe('epoch-1');
    const subId = String(latestSub['subscriptionId']);

    muxStreams[1]!.push(
      `event: mux_event\ndata: ${JSON.stringify({
        v: 1,
        type: 'mux_event',
        subscriptionId: subId,
        event: {
          v: 1,
          id: 43,
          type: 'turn_complete',
          ts: 10,
          sessionId: 's-a',
          data: {},
        },
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(0);
    reconnectCtrl.abort();
    await runReconnect;

    expect(reconnected.map((e) => e.id)).toEqual([43]);
    transport.dispose();
  });
});

describe('AutoReconnectTransport bubbles DaemonSseIdleTimeoutError to caller', () => {
  it('does not replace the transport or replay a stale cursor on SSE idle timeout', async () => {
    vi.useFakeTimers();
    const s = createControlledBody();
    const fetchFn = vi.fn<typeof fetch>(async () => sseResponse(s.body));
    const initial = new RestSseTransport(
      'http://daemon.local',
      undefined,
      fetchFn,
      { sseReadIdleTimeoutMs: 1_000 },
    );
    const factory = vi.fn(async () => initial);
    const transport = new AutoReconnectTransport({
      baseUrl: 'http://daemon.local',
      initial,
      factory,
    });

    const caught = (async () => {
      for await (const _ of transport.subscribeEvents('s1', {
        lastEventId: 5,
      })) {
        /* drain */
      }
    })().then(
      () => undefined,
      (err: unknown) => err,
    );

    await vi.advanceTimersByTimeAsync(1_000);
    const err = await caught;

    expect(err).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(factory).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    transport.dispose();
  });
});

describe('Review regression: non-blocking cancel with Response.clone() and per-sub timeout isolation', () => {
  it('exits immediately on watchdog timeout and caller abort even when an unconsumed Response.clone() pins reader.cancel()', async () => {
    const heldClones: Response[] = [];
    const fetchSignals: Array<AbortSignal | null | undefined> = [];

    const makeFetch = () =>
      vi.fn<typeof fetch>(async (_input, init) => {
        fetchSignals.push(init?.signal);
        const s = createControlledBody();
        const res = sseResponse(s.body);
        // Unconsumed tee clone keeps branch1.cancel() pending per Streams spec.
        heldClones.push(res.clone());
        return res;
      });

    // Case A: 25ms watchdog timeout must settle promptly and abort fetch signal.
    const transportA = new RestSseTransport(
      'http://daemon.local',
      undefined,
      makeFetch(),
      { sseReadIdleTimeoutMs: 25 },
    );
    const iterA = transportA.subscribeEvents('sess-clone-timeout', {});
    const outcomeA = await Promise.race([
      iterA.next().then(
        () => 'resolved',
        (err: unknown) => err,
      ),
      new Promise<string>((r) => setTimeout(() => r('HUNG'), 150)),
    ]);
    expect(outcomeA).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(fetchSignals[0]?.aborted).toBe(true);
    transportA.dispose();

    // Case B: explicit caller abort must also exit promptly without waiting on clone.
    const transportB = new RestSseTransport(
      'http://daemon.local',
      undefined,
      makeFetch(),
      { sseReadIdleTimeoutMs: 5_000 },
    );
    const abortCtrl = new AbortController();
    const iterB = transportB.subscribeEvents('sess-clone-abort', {
      signal: abortCtrl.signal,
    });
    const nextB = iterB.next();
    await new Promise((r) => setTimeout(r, 15));
    abortCtrl.abort();
    const outcomeB = await Promise.race([
      nextB.then((r) => (r.done ? 'done' : 'value')),
      new Promise<string>((r) => setTimeout(() => r('HUNG'), 150)),
    ]);
    expect(outcomeB).toBe('done');
    expect(fetchSignals[1]?.aborted).toBe(true);
    transportB.dispose();

    for (const clone of heldClones) {
      void clone.body?.cancel().catch(() => {});
    }
  });

  it.each(['zero-then-30', '30-then-zero'] as const)(
    'isolates conflicting per-subscription sseReadIdleTimeoutMs on a multiplexed RestSseTransport (%s)',
    async (order) => {
      vi.useFakeTimers();
      const singleStreams = new Map<string, ControlledBody>();
      const muxStreams = new Map<string, ControlledBody>();
      const subBySession = new Map<
        string,
        { streamId: string; subId: string }
      >();

      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/events/multiplex')) {
          const id = `00000000-0000-4000-8000-00000000000${muxStreams.size + 1}`;
          const body = createControlledBody();
          muxStreams.set(id, body);
          return sseResponse(body.body, {
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${muxStreams.size}`,
          });
        }
        const postMatch = url.match(
          /\/events\/multiplex\/([^/]+)\/subscriptions$/,
        );
        if (postMatch && init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as {
            sessionId: string;
            subscriptionId: string;
          };
          subBySession.set(payload.sessionId, {
            streamId: decodeURIComponent(postMatch[1]!),
            subId: payload.subscriptionId,
          });
          return Response.json({ ok: true, eventEpoch: 'epoch-1' });
        }
        if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        const match = url.match(/\/session\/([^/]+)\/events/);
        if (match) {
          const sid = decodeURIComponent(match[1]!);
          const body = createControlledBody();
          singleStreams.set(sid, body);
          return sseResponse(body.body);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const transport = new RestSseTransport(
        'http://daemon.local',
        'secret',
        fetchFn,
      );
      transport.setMultiplexEnabled(true);

      const ctrlZero = new AbortController();
      const ctrlShort = new AbortController();
      const zeroEvents: DaemonEvent[] = [];
      let zeroErr: unknown;
      let shortErr: unknown;
      let shortSettled = false;

      const startZero = () =>
        (async () => {
          for await (const ev of transport.subscribeEvents('sess-zero', {
            sseReadIdleTimeoutMs: 0,
            signal: ctrlZero.signal,
          })) {
            zeroEvents.push(ev);
          }
        })().catch((e) => {
          zeroErr = e;
        });

      const startShort = () =>
        (async () => {
          for await (const _ of transport.subscribeEvents('sess-short', {
            sseReadIdleTimeoutMs: 30,
            signal: ctrlShort.signal,
          })) {
            /* drain */
          }
        })()
          .catch((e) => {
            shortErr = e;
          })
          .finally(() => {
            shortSettled = true;
          });

      const p1 = order === 'zero-then-30' ? startZero() : startShort();
      await vi.advanceTimersByTimeAsync(0);
      const p2 = order === 'zero-then-30' ? startShort() : startZero();
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(125);
      expect(shortSettled).toBe(true);
      expect(shortErr).toBeInstanceOf(DaemonSseIdleTimeoutError);
      expect(zeroErr).toBeUndefined();

      // Each timeout policy runs on its own multiplexed stream (no legacy fallback).
      expect(singleStreams.size).toBe(0);
      expect(muxStreams.size).toBe(2);
      const zeroSub = subBySession.get('sess-zero')!;
      const zeroStream = muxStreams.get(zeroSub.streamId)!;
      expect(zeroStream.cancelled).toBe(false);
      zeroStream.push(
        `event: mux_event\ndata: ${JSON.stringify({
          v: 1,
          type: 'mux_event',
          subscriptionId: zeroSub.subId,
          event: {
            v: 1,
            id: 9,
            type: 'turn_complete',
            ts: 1,
            sessionId: 'sess-zero',
            data: {},
          },
        })}\n\n`,
      );
      await vi.advanceTimersByTimeAsync(0);
      ctrlZero.abort();
      await Promise.all([p1, p2]);

      expect(zeroErr).toBeUndefined();
      expect(zeroEvents.map((e) => e.id)).toEqual([9]);
      transport.dispose();
    },
  );

  it('replaces a stale shared mux stream once and lets multiple resuming subscribers share the single new GET', async () => {
    vi.useFakeTimers();
    const muxStreams: Array<{
      id: string;
      body: ControlledBody;
      signal: AbortSignal | null | undefined;
    }> = [];
    const postStreamIds: Array<{
      sessionId: string;
      streamId: string;
      subId: string;
    }> = [];

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        const idx = muxStreams.length + 1;
        const id = `00000000-0000-4000-8000-00000000001${idx}`;
        const body = createControlledBody();
        muxStreams.push({ id, body, signal: init?.signal });
        return sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': id,
          'X-Qwen-Mux-Stream-Token': `tok-${idx}`,
        });
      }
      const postMatch = url.match(
        /\/events\/multiplex\/([^/]+)\/subscriptions$/,
      );
      if (postMatch && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        postStreamIds.push({
          sessionId: String(parsed['sessionId']),
          streamId: decodeURIComponent(postMatch[1]!),
          subId: String(parsed['subscriptionId']),
        });
        return Response.json({ ok: true, eventEpoch: 'epoch-1' });
      }
      if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
      { sseReadIdleTimeoutMs: 60_000 },
    );
    transport.setMultiplexEnabled(true);

    const ctrlA1 = new AbortController();
    const ctrlB1 = new AbortController();
    let readyA1!: () => void;
    let readyB1!: () => void;
    const readyA1P = new Promise<void>((r) => (readyA1 = r));
    const readyB1P = new Promise<void>((r) => (readyB1 = r));

    const runA1 = (async () => {
      for await (const _ of transport.subscribeEvents('s-a', {
        signal: ctrlA1.signal,
        onEventStreamReady: () => readyA1(),
      })) {
        /* drain */
      }
    })();
    const runB1 = (async () => {
      for await (const _ of transport.subscribeEvents('s-b', {
        signal: ctrlB1.signal,
        onEventStreamReady: () => readyB1(),
      })) {
        /* drain */
      }
    })().then(
      () => undefined,
      (err: unknown) => err,
    );

    await Promise.all([readyA1P, readyB1P]);
    expect(muxStreams).toHaveLength(1);

    // Advance 25s with zero bytes; subscriber A resumes with minStreamActivityAt.
    await vi.advanceTimersByTimeAsync(25_000);
    const resumeAt = Date.now();
    ctrlA1.abort();
    await runA1;

    const ctrlA2 = new AbortController();
    const ctrlB2 = new AbortController();
    let readyA2!: () => void;
    let readyB2!: () => void;
    const readyA2P = new Promise<void>((r) => (readyA2 = r));
    const readyB2P = new Promise<void>((r) => (readyB2 = r));
    const recvA: number[] = [];
    const recvB: number[] = [];

    const runA2 = (async () => {
      for await (const ev of transport.subscribeEvents('s-a', {
        signal: ctrlA2.signal,
        lastEventId: 10,
        sseConnectReason: 'resume',
        minStreamActivityAt: resumeAt,
        onEventStreamReady: () => readyA2(),
      })) {
        if (ev.id !== undefined) recvA.push(ev.id);
      }
    })();

    // Sibling subscriber B on the replaced stream receives DaemonSseIdleTimeoutError
    // and reconnects onto the exact same second GET stream.
    const errB1 = await runB1;
    expect(errB1).toBeInstanceOf(DaemonSseIdleTimeoutError);
    expect(muxStreams[0]!.signal?.aborted).toBe(true);

    const runB2 = (async () => {
      for await (const ev of transport.subscribeEvents('s-b', {
        signal: ctrlB2.signal,
        lastEventId: 20,
        sseConnectReason: 'resume',
        minStreamActivityAt: resumeAt,
        onEventStreamReady: () => readyB2(),
      })) {
        if (ev.id !== undefined) recvB.push(ev.id);
      }
    })();

    await Promise.all([readyA2P, readyB2P]);
    // Exactly 2 GETs total: both resumed subscriptions share stream #2.
    expect(muxStreams).toHaveLength(2);
    const subA2 = postStreamIds.find(
      (p) => p.sessionId === 's-a' && p.streamId === muxStreams[1]!.id,
    )!;
    const subB2 = postStreamIds.find(
      (p) => p.sessionId === 's-b' && p.streamId === muxStreams[1]!.id,
    )!;
    expect(subA2).toBeDefined();
    expect(subB2).toBeDefined();

    muxStreams[1]!.body.push(
      `event: mux_event\ndata: ${JSON.stringify({
        v: 1,
        type: 'mux_event',
        subscriptionId: subA2.subId,
        event: {
          v: 1,
          id: 11,
          type: 'turn_complete',
          ts: 1,
          sessionId: 's-a',
          data: {},
        },
      })}\n\n`,
    );
    muxStreams[1]!.body.push(
      `event: mux_event\ndata: ${JSON.stringify({
        v: 1,
        type: 'mux_event',
        subscriptionId: subB2.subId,
        event: {
          v: 1,
          id: 21,
          type: 'turn_complete',
          ts: 1,
          sessionId: 's-b',
          data: {},
        },
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(0);
    ctrlA2.abort();
    ctrlB2.abort();
    await Promise.all([runA2, runB2]);

    expect(recvA).toEqual([11]);
    expect(recvB).toEqual([21]);
    transport.dispose();
  });
});
