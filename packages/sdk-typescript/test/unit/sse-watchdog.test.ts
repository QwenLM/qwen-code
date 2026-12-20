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
