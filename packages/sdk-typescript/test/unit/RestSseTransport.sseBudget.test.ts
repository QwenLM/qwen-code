/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Behavioral tests for the per-context live-stream budget
 * (QwenLM/qwen-code#13908): with 4-5 split-view panes the browser's
 * per-origin HTTP/1.1 pool (6 connections in WebKit) must not be
 * saturated by persistent SSE streams. At most 4 live streams stay
 * open; the excess subscriptions do serialized catch-up cycles
 * (replay with Last-Event-ID until `replay_complete`) and the focused
 * pane may evict the least-recently active background holder.
 *
 * NEGATIVE CONTROL: against the pre-fix transport (no budget
 * integration) the cap tests in this file fail — every pane opens its
 * own persistent live connection (5 open for 5 panes, no catch-up
 * cycle, no eviction).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';
import {
  SSE_CATCH_UP_RETRY_DELAY_MS,
  getSseBudgetRegistry,
  resetSseBudgetRegistry,
  setSseBudgetFocus,
} from '../../src/daemon/SseBudget.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// ---------------------------------------------------------------------------
// Fake daemon
// ---------------------------------------------------------------------------

interface FakeConn {
  sessionId: string;
  lastEventId: number | undefined;
  closed: boolean;
  lateTimer?: ReturnType<typeof setTimeout>;
}

/**
 * A minimal `GET /session/:id/events` fake:
 *   - cursor-based connections (Last-Event-ID) replay the events above
 *     the cursor and emit the `replay_complete` boundary — the daemon's
 *     EventBus behavior for a resuming consumer;
 *   - cursorless connections are live-only (no boundary), like a fresh
 *     subscription;
 *   - every stream stays OPEN after its initial frames until the client
 *     cancels the body (a live SSE connection);
 *   - a late live frame arrives LATE_FRAME_DELAY_MS after connect: an
 *     active session keeps producing, so a parked reader eventually gets
 *     a frame — pre-fix code (every pane on its own silent live stream)
 *     then fails the assertions instead of hanging the runner.
 */

/** Delay of the late live frame (see makeFakeDaemon). */
const LATE_FRAME_DELAY_MS = 500;

function makeFakeDaemon(
  opts: {
    notFound?: Set<string>;
    override?: (
      sessionId: string,
      lastEventId: number | undefined,
    ) => Response | undefined;
  } = {},
) {
  const connections: FakeConn[] = [];
  const encoder = new TextEncoder();
  const fetchImpl = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const match = url.match(/\/session\/([^/]+)\/events/);
    const sessionId = match ? decodeURIComponent(match[1]) : 'unknown';
    const leRaw = new Headers(init?.headers).get('last-event-id');
    const lastEventId = leRaw === null ? undefined : Number(leRaw);
    const conn: FakeConn = { sessionId, lastEventId, closed: false };
    connections.push(conn);
    const overridden = opts.override?.(sessionId, lastEventId);
    if (overridden) return overridden;
    if (opts.notFound?.has(sessionId)) {
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const total = 12;
    const frames: string[] = [];
    for (let id = (lastEventId ?? 0) + 1; id <= total; id++) {
      frames.push(
        `data: ${JSON.stringify({ v: 1, type: 'session_update', data: {}, id })}\n\n`,
      );
    }
    if (lastEventId !== undefined) {
      frames.push(
        `data: ${JSON.stringify({ v: 1, type: 'replay_complete', data: { replayedCount: total - (lastEventId ?? 0) } })}\n\n`,
      );
    }
    const lateFrame = `data: ${JSON.stringify({ v: 1, type: 'session_update', data: {}, id: total + 1 })}\n\n`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame));
        }
        const lateTimer = setTimeout(() => {
          if (conn.closed) return;
          try {
            controller.enqueue(encoder.encode(lateFrame));
          } catch {
            /* body cancelled between timer setup and fire */
          }
        }, LATE_FRAME_DELAY_MS);
        (lateTimer as { unref?: () => void }).unref?.();
        conn.lateTimer = lateTimer;
        // Live streams stay open until the client cancels the body.
      },
      cancel() {
        conn.closed = true;
        if (conn.lateTimer !== undefined) clearTimeout(conn.lateTimer);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  return {
    fetch: fetchImpl as typeof globalThis.fetch,
    connections,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const connsFor = (conns: FakeConn[], sessionId: string) =>
  conns.filter((c) => c.sessionId === sessionId);

const openConns = (conns: FakeConn[]) => conns.filter((c) => !c.closed);

async function pump(
  gen: AsyncGenerator<DaemonEvent>,
  count: number,
): Promise<DaemonEvent[]> {
  const out: DaemonEvent[] = [];
  for (let i = 0; i < count; i++) {
    const r = await gen.next();
    expect(r.done).toBe(false);
    out.push(r.value as DaemonEvent);
  }
  return out;
}

/** Let pending microtasks (e.g. a body cancel) settle. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetSseBudgetRegistry();
});

// ---------------------------------------------------------------------------
// Cap + catch-up
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget', () => {
  it('keeps 4 live streams open; the 5th pane catches up via Last-Event-ID and closes its temporary connection', async () => {
    // Activate the (dormant) module registry: the web shell's first
    // focus hook does this; tests without a focus hook must do it
    // explicitly, otherwise no cap is enforced at all.
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    // Pane E reconnects with a cursor: 4 slots are held, so it must not
    // open a 5th persistent stream. Instead it does a catch-up cycle
    // (replay from id 5) and the temporary connection is closed after
    // the replay boundary. The demotion period's FIRST boundary reaches
    // the consumer (it leaves the consumer in replay mode); pulling it
    // through ends the cycle, which then parks on the retry wait.
    const itE = transport.subscribeEvents('E', { lastEventId: 5 });
    const got = await pump(itE, 7); // ids 6..12
    expect(got.map((e) => e.id)).toEqual([6, 7, 8, 9, 10, 11, 12]);
    const rBoundary = await itE.next();
    expect(rBoundary.done).toBe(false);
    expect(rBoundary.value?.type).toBe('replay_complete');
    void itE.next();
    await drain();

    const eConns = connsFor(connections, 'E');
    expect(eConns).toHaveLength(1);
    expect(eConns[0].lastEventId).toBe(5);
    expect(eConns[0].closed).toBe(true);
    for (const id of ['A', 'B', 'C', 'D']) {
      const c = connsFor(connections, id);
      expect(c).toHaveLength(1);
      expect(c[0].lastEventId).toBeUndefined();
      expect(c[0].closed).toBe(false);
    }
    // 4 live connections — the 5th pane adds no persistent stream.
    expect(openConns(connections)).toHaveLength(4);
    transport.dispose();
  });

  it('holds at most 4 live streams for 6 panes (at, never above, the 6-connection pool)', async () => {
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    // E (no cursor): catch-up cycle — a cursorless catch-up sends
    // Last-Event-ID 0, so the fake daemon replays the whole ring
    // (ids 1..12). The cycle lock is held until E's replay body
    // closes: the consumer pulls the (forwarded first) boundary
    // through, and E parks on the retry wait.
    const itE = transport.subscribeEvents('E');
    await pump(itE, 12);
    void itE.next();
    await drain();

    // F can start its own cycle only after E's body closed, so the
    // open set is the 4 live panes plus F's temporary catch-up — the
    // pre-fix shape (6 live streams) is impossible.
    const itF = transport.subscribeEvents('F');
    const rF = await itF.next();
    expect(rF.done).toBe(false);
    expect(rF.value?.id).toBe(1);
    await drain();

    for (const id of ['A', 'B', 'C', 'D', 'F']) {
      expect(connsFor(connections, id).some((c) => !c.closed)).toBe(true);
    }
    // E parked in catch-up: its temporaries close between cycles.
    const open = openConns(connections)
      .map((c) => c.sessionId)
      .sort();
    expect(open).toEqual(['A', 'B', 'C', 'D', 'F']);
    // Live (cursorless) streams never exceed the cap.
    const live = openConns(connections).filter(
      (c) => c.lastEventId === undefined,
    );
    expect(live).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// Focus eviction
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget focus eviction', () => {
  it('the focused pane evicts the least-recently active background holder', async () => {
    setSseBudgetFocus('E');
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    const itA = transport.subscribeEvents('A');
    const itB = transport.subscribeEvents('B');
    const itC = transport.subscribeEvents('C');
    const itD = transport.subscribeEvents('D');
    // Pumped in order, so A is the least-recently active holder.
    await pump(itA, 1);
    await pump(itB, 1);
    await pump(itC, 1);
    await pump(itD, 1);

    const itE = transport.subscribeEvents('E');
    const rE = await itE.next();
    expect(rE.done).toBe(false);

    // A's live request was aborted ("preempted"): its generator
    // completes cleanly, and the connection is closed.
    const rA = await itA.next();
    expect(rA.done).toBe(true);
    expect(connsFor(connections, 'A')[0].closed).toBe(true);

    const eConns = connsFor(connections, 'E');
    expect(eConns).toHaveLength(1);
    expect(eConns[0].lastEventId).toBeUndefined();
    expect(eConns[0].closed).toBe(false);
    // Still exactly 4 live streams — now B, C, D and E.
    const open = openConns(connections)
      .map((c) => c.sessionId)
      .sort();
    expect(open).toEqual(['B', 'C', 'D', 'E']);
  });

  it('a pane that is not the focused session never evicts (background acquires are denied)', async () => {
    // Focus belongs to an unrelated session: E !== 'Z' and focus is not
    // null, so E must take the background path (catch-up) and no
    // existing holder may be preempted.
    setSseBudgetFocus('Z');
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    const itE = transport.subscribeEvents('E', { lastEventId: 5 });
    const rE = await itE.next();
    expect(rE.done).toBe(false);
    // E took the catch-up path (replay from id 5)...
    expect(rE.value?.id).toBe(6);
    expect(connsFor(connections, 'E')[0].lastEventId).toBe(5);
    // ...and nobody was evicted: all 4 background holders stay live.
    for (const id of ['A', 'B', 'C', 'D']) {
      expect(connsFor(connections, id)[0].closed).toBe(false);
    }
  });

  it('live frames refresh LRU order, so a recently active pane survives focus eviction', async () => {
    vi.useFakeTimers();
    try {
      setSseBudgetFocus('E');
      const { fetch, connections } = makeFakeDaemon();
      const transport = new RestSseTransport('http://daemon', undefined, fetch);

      // A acquires first, so by acquire-time it is the LRU holder.
      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // A keeps delivering frames, so the frame-level touch makes A the
      // MOST recently active holder (B is the LRU one now).
      await vi.advanceTimersByTimeAsync(1_000);
      await pump(itA, 2);

      const itE = transport.subscribeEvents('E');
      const rE = await itE.next();
      expect(rE.done).toBe(false);

      // B (least recently active) is evicted, A survives the eviction.
      const rB = await itB.next();
      expect(rB.done).toBe(true);
      expect(connsFor(connections, 'B')[0].closed).toBe(true);
      for (const id of ['A', 'C', 'D', 'E']) {
        expect(connsFor(connections, id)[0].closed).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('the idle pane is the eviction victim, and teardown releases every slot', async () => {
    // Frames, not acquire order, decide the victim: a pane that keeps
    // delivering survives, an idle one does not even when it was
    // acquired later. And a completed subscription must not leave its
    // slot behind, or the registry latches full after four streams.
    vi.useFakeTimers();
    try {
      setSseBudgetFocus('E');
      const { fetch, connections } = makeFakeDaemon();
      const transport = new RestSseTransport('http://daemon', undefined, fetch);
      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // A keeps delivering frames (B does not): B is the idle pane.
      await vi.advanceTimersByTimeAsync(1_000);
      await pump(itA, 2);

      const itE = transport.subscribeEvents('E');
      const rE = await itE.next();
      expect(rE.done).toBe(false);

      // B's live request is aborted and its connection closed; A's
      // stays open.
      const rB = await itB.next();
      expect(rB.done).toBe(true);
      expect(connsFor(connections, 'B')[0].closed).toBe(true);
      expect(connsFor(connections, 'A')[0].closed).toBe(false);

      // Every subscription completes: the registry holds no live
      // holders afterwards.
      for (const it of [itA, itC, itD, itE]) {
        await it.return();
      }
      expect(getSseBudgetRegistry().holderCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Promotion from the advanced cursor
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget promotion', () => {
  it('a background pane promoted after a slot frees connects live from the catch-up cursor', async () => {
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      const { fetch, connections } = makeFakeDaemon();
      const transport = new RestSseTransport('http://daemon', undefined, fetch);

      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // E reconnects with a cursor and catches up (6..12). The
      // demotion period forwards its FIRST replay boundary: the pane
      // leaves replay mode as soon as it has caught up once.
      const itE = transport.subscribeEvents('E', { lastEventId: 5 });
      await pump(itE, 7);
      const rBoundary = await itE.next();
      expect(rBoundary.value?.type).toBe('replay_complete');
      // The consumer loop pulls through the boundary: the cycle ends
      // (body cancelled, lock freed) and E parks on the retry wait.
      void itE.next();

      // A pane closes: its slot is released.
      await itA.return();
      expect(connsFor(connections, 'A')[0].closed).toBe(true);

      // E resumes: the catch-up body is cancelled, the retry wait
      // (2.5 s) elapses, and E takes the freed slot LIVE — resuming
      // from the furthest id its catch-up delivered (12). Bounded: if
      // the freed slot is never observed (e.g. teardown does not
      // release it, or the catch-up cycle lock is never ended) E must
      // fail the deadline instead of hanging the runner.
      const nextE = itE.next();
      const rE = await Promise.race([
        nextE,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rE).not.toBe('TIMEOUT');
      expect((rE as IteratorResult<DaemonEvent>).done).toBe(false);

      const eConns = connsFor(connections, 'E');
      expect(eConns).toHaveLength(2);
      expect(eConns[0].lastEventId).toBe(5);
      expect(eConns[0].closed).toBe(true);
      expect(eConns[1].lastEventId).toBe(12);
      expect(eConns[1].closed).toBe(false);

      // The promoted connection must be LIVE, not a catch-up cycle:
      // drive one more step — a catch-up would have broken at the
      // replay boundary and cancelled its body by now.
      void itE.next();
      await vi.advanceTimersByTimeAsync(0);
      expect(eConns[1].closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cursorless promotion resumes live with Last-Event-ID 0 (not a missing header)', async () => {
    // A pane with no cursor over an EMPTY ring: the catch-up replays
    // nothing, the cursor never advances, and the promoted live
    // request must still send Last-Event-ID 0 — a missing header makes
    // the daemon open a live-only stream, dropping every event emitted
    // between the last catch-up cycle and the live handshake.
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      let released = false;
      // The overridden bodies are not the fake daemon's tracked
      // connections, so their closes are counted here instead of via
      // the `closed` flag.
      let ringCancels = 0;
      const emptyRing = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ v: 1, type: 'replay_complete', data: { replayedCount: 0 } })}\n\n`,
                ),
              );
            },
            cancel() {
              ringCancels += 1;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      const { fetch, connections } = makeFakeDaemon({
        override: (sessionId) =>
          sessionId === 'E' && !released ? emptyRing() : undefined,
      });
      const transport = new RestSseTransport('http://daemon', undefined, fetch);
      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // E's catch-up against the empty ring yields only the boundary
      // (the demotion period's first — forwarded); the request still
      // carried Last-Event-ID 0 (a missing header would replay
      // nothing even when the ring is full). Later cycles swallow
      // their boundaries.
      const itE = transport.subscribeEvents('E');
      const rBoundary = await itE.next();
      expect(rBoundary.value?.type).toBe('replay_complete');
      // The consumer's next pull stays pending across the remaining
      // catch-up cycles (their boundaries are swallowed — nothing is
      // yielded per cycle) and resolves with the first frame of the
      // resumed live stream once a slot frees.
      const pNext = itE.next();
      await vi.advanceTimersByTimeAsync(2 * SSE_CATCH_UP_RETRY_DELAY_MS);
      expect(connsFor(connections, 'E')[0].lastEventId).toBe(0);
      // Every catch-up body opened so far was closed at its cycle end.
      expect(ringCancels).toBeGreaterThanOrEqual(2);
      expect(ringCancels).toBe(connsFor(connections, 'E').length);

      // A slot frees: the promoted LIVE request carries the same
      // cursor-0 header, and delivery resumes from the ring start —
      // the pending pull resolves with the first replayed frame.
      released = true;
      await itA.return();
      const rE = await Promise.race([
        pNext,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rE).not.toBe('TIMEOUT');
      expect((rE as IteratorResult<DaemonEvent>).done).toBe(false);
      expect((rE as IteratorResult<DaemonEvent>).value?.id).toBe(1);

      const eConns = connsFor(connections, 'E');
      for (const c of eConns) {
        expect(c.lastEventId).toBe(0);
      }
      // Exactly one promoted LIVE connection (the fake daemon marks its
      // live bodies with the late-frame timer); it stays open...
      const live = eConns.filter((c) => c.lateTimer !== undefined);
      expect(live).toHaveLength(1);
      expect(live[0].closed).toBe(false);
      // ...and every catch-up body was closed at its cycle end.
      expect(ringCancels).toBe(eConns.length - 1);
      expect(ringCancels).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Catch-up error parity with the live path
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget catch-up errors', () => {
  it('a failed catch-up fails the subscription (DaemonHttpError) and frees the cycle', async () => {
    // Nobody is focused: no pane may evict, so both E and F must go
    // through catch-up cycles.
    setSseBudgetFocus('Z');
    const { fetch, connections } = makeFakeDaemon({ notFound: new Set(['E']) });
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    const itE = transport.subscribeEvents('E', { lastEventId: 5 });
    let error: unknown;
    try {
      await itE.next();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DaemonHttpError);
    expect((error as DaemonHttpError).status).toBe(404);

    // The failed cycle was released: F's catch-up works. Bounded: if
    // the cycle lock were never ended, F would sit in the retry wait
    // forever — the deadline turns that hang into a deterministic fail.
    vi.useFakeTimers();
    try {
      const itF = transport.subscribeEvents('F', { lastEventId: 5 });
      const rF = await Promise.race([
        itF.next(),
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rF).not.toBe('TIMEOUT');
      expect((rF as IteratorResult<DaemonEvent>).done).toBe(false);
      expect((rF as IteratorResult<DaemonEvent>).value?.id).toBe(6);
      expect(connsFor(connections, 'F')[0].lastEventId).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// R3 round: retryable failures, boundary handling, slow consumers
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget retries and boundaries', () => {
  it('does not release another pane’s replay when a previous boundary resumes', async () => {
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    try {
      for (const id of ['A', 'B', 'C', 'D']) {
        await pump(transport.subscribeEvents(id), 1);
      }
      const e = transport.subscribeEvents('E', { lastEventId: 12 });
      expect((await e.next()).value?.type).toBe('replay_complete');
      const f = transport.subscribeEvents('F');
      await pump(f, 1);
      await e.return(undefined);
      const g = transport.subscribeEvents('G');
      const pending = g.next();
      await drain();
      expect(connsFor(connections, 'G')).toHaveLength(0);
      expect(openConns(connections)).toHaveLength(5);
      transport.dispose();
      expect((await pending).done).toBe(true);
    } finally {
      transport.dispose();
    }
  });

  it('frees the replay slot when a consumer pauses past the frame window', async () => {
    vi.useFakeTimers();
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    try {
      for (const id of ['A', 'B', 'C', 'D', 'E']) {
        await pump(transport.subscribeEvents(id), 1);
      }
      await vi.advanceTimersByTimeAsync(5001);
      expect(connsFor(connections, 'E')[0].closed).toBe(true);
      const pending = transport.subscribeEvents('F').next();
      expect(connsFor(connections, 'F')).toHaveLength(1);
      expect((await pending).value?.id).toBe(1);
    } finally {
      transport.dispose();
      vi.useRealTimers();
    }
  });

  it('allows another pane to catch up during a 429 retry delay', async () => {
    vi.useFakeTimers();
    setSseBudgetFocus(null);
    let attempts = 0;
    const { fetch, connections } = makeFakeDaemon({
      override: (id) =>
        id === 'E' && ++attempts === 1
          ? new Response(null, { status: 429 })
          : undefined,
    });
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    try {
      for (const id of ['A', 'B', 'C', 'D']) {
        await pump(transport.subscribeEvents(id), 1);
      }
      const pending = transport.subscribeEvents('E').next();
      await vi.advanceTimersByTimeAsync(1);
      const f = transport.subscribeEvents('F', { lastEventId: 12 });
      const boundary = f.next();
      expect(connsFor(connections, 'F')).toHaveLength(1);
      expect((await boundary).value?.type).toBe('replay_complete');
      await vi.advanceTimersByTimeAsync(SSE_CATCH_UP_RETRY_DELAY_MS);
      expect((await pending).value?.id).toBe(1);
    } finally {
      transport.dispose();
      vi.useRealTimers();
    }
  });

  it('a 5xx catch-up fails the cycle and retries, keeping the subscription alive', async () => {
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      let attempts = 0;
      const { fetch } = makeFakeDaemon({
        override: (sessionId) => {
          if (sessionId === 'E' && ++attempts === 1) {
            return new Response(JSON.stringify({ error: 'bad gateway' }), {
              status: 502,
              headers: { 'content-type': 'application/json' },
            });
          }
          return undefined;
        },
      });
      const transport = new RestSseTransport('http://daemon', undefined, fetch);
      const gens = ['A', 'B', 'C', 'D'].map((id) =>
        transport.subscribeEvents(id),
      );
      for (const gen of gens) await pump(gen, 1);

      // The first cycle dies with a 502 (retryable: transient proxy
      // failure). The retry wait elapses and the second cycle replays
      // from the same cursor — the subscription itself never fails.
      const itE = transport.subscribeEvents('E', { lastEventId: 5 });
      const nextE = itE.next();
      const rE = await Promise.race([
        nextE,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rE).not.toBe('TIMEOUT');
      expect((rE as IteratorResult<DaemonEvent>).value?.id).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the demotion period forwards its first replay boundary; the promoted live stream forwards its own', async () => {
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      const { fetch } = makeFakeDaemon();
      const transport = new RestSseTransport('http://daemon', undefined, fetch);
      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // Replay ids 6..12, then the demotion period's FIRST boundary
      // (after id 12) must reach the consumer: it is what leaves the
      // consumer in replay mode (initial config read, turn
      // settlements). Later catch-up boundaries stay swallowed —
      // forwarding them would make every catch-up cycle look like a
      // live reconnect (turn-index polling, assistant-block splits).
      const itE = transport.subscribeEvents('E', { lastEventId: 5 });
      const got = await pump(itE, 7);
      expect(got.map((e) => e.id)).toEqual([6, 7, 8, 9, 10, 11, 12]);
      const rFirst = await itE.next();
      expect(rFirst.done).toBe(false);
      expect(rFirst.value?.type).toBe('replay_complete');
      expect(rFirst.value?.id).toBeUndefined();

      // A slot frees: E is promoted LIVE from cursor 12 — that
      // connection's `replay_complete` is the live-path reconnect
      // marker and must be forwarded.
      await itA.return();
      const nextE = itE.next();
      const rE = await Promise.race([
        nextE,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rE).not.toBe('TIMEOUT');
      expect((rE as IteratorResult<DaemonEvent>).value?.type).toBe(
        'replay_complete',
      );
      expect((rE as IteratorResult<DaemonEvent>).value?.id).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second catch-up cannot open while the first replay body is still open', async () => {
    // The cycle slot is occupied until the replay response CLOSES, not
    // until the first frame flows: with four live streams already open,
    // two overlapping replay requests would fill the 6-connection pool.
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      const { fetch, connections } = makeFakeDaemon();
      const transport = new RestSseTransport('http://daemon', undefined, fetch);
      const gens = ['A', 'B', 'C', 'D'].map((id) =>
        transport.subscribeEvents(id),
      );
      for (const gen of gens) await pump(gen, 1);

      // E catches up, but its consumer pauses after the first frame:
      // the replay body stays open and the cycle lock is held with it.
      const itE = transport.subscribeEvents('E', { lastEventId: 5 });
      const rE = await itE.next();
      expect(rE.value?.id).toBe(6);

      // F probes on its first retry delay; while E's body is open it
      // must never open its own replay connection. One probe: the
      // catch-up frame window (5 s) ends a cycle whose consumer parks
      // that long, so a longer pause would close E's body instead.
      const rF = transport.subscribeEvents('F', { lastEventId: 5 }).next();
      await vi.advanceTimersByTimeAsync(SSE_CATCH_UP_RETRY_DELAY_MS);
      expect(connsFor(connections, 'F')).toHaveLength(0);

      // E's consumer resumes and drains the replay through its
      // (swallowed) boundary: the body closes and the lock frees...
      await pump(itE, 6); // ids 7..12
      // ...the boundary pull closes E's body and parks E on the wait.
      void itE.next();
      // ...and F's next probe opens its own cycle.
      const fRes = await Promise.race([
        rF,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(fRes).not.toBe('TIMEOUT');
      expect((fRes as IteratorResult<DaemonEvent>).value?.id).toBe(6);
      expect(connsFor(connections, 'F')[0].lastEventId).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Same-session takeover (transport level)
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget same-session takeover', () => {
  it('a pane showing the main session takes over its stream; all panes stay live', async () => {
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);

    // Main view holds session S; the other three panes hold their own
    // sessions. The budget is full: S + P1 + P2 + P3.
    const itMain = transport.subscribeEvents('S');
    await pump(itMain, 1);
    const gens = ['P1', 'P2', 'P3'].map((id) => transport.subscribeEvents(id));
    for (const gen of gens) await pump(gen, 1);
    expect(openConns(connections)).toHaveLength(4);

    // Pane 0 renders the same session S: it takes the slot over — main
    // is demoted (clean end), and all four panes end up live on the
    // same four slots (the duplicate view needs no catch-up cycle).
    const itPane0 = transport.subscribeEvents('S');
    const rPane0 = await itPane0.next();
    expect(rPane0.done).toBe(false);
    expect(rPane0.value?.id).toBe(1);
    await drain();

    const rMain = await itMain.next();
    expect(rMain.done).toBe(true);
    expect(connsFor(connections, 'S')[0].closed).toBe(true);

    const open = openConns(connections)
      .map((c) => c.sessionId)
      .sort();
    expect(open).toEqual(['P1', 'P2', 'P3', 'S']);
  });
});

// ---------------------------------------------------------------------------
// Activation adoption + replay opt-out
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget activation and opt-out', () => {
  it('streams opened before the first focus hook are adopted when the cap activates', async () => {
    // No focus hook yet: the module registry is dormant, so every
    // stream is granted. Five panes boot (a restored split layout) and
    // saturate the very pool the cap exists to protect...
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    const gens = ['A', 'B', 'C', 'D', 'E'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);
    expect(openConns(connections)).toHaveLength(5);

    // ...until the first in-pane click activates the cap. A is the
    // least-recently active holder, so its stream is demoted: the
    // generator ends cleanly (the provider reconnects), and the
    // reconnect lands in catch-up, not in a 5th live stream.
    setSseBudgetFocus(null);
    const rA = await gens[0].next();
    expect(rA.done).toBe(true);
    await drain();

    const itA2 = transport.subscribeEvents('A');
    const rA2 = await itA2.next();
    expect(rA2.done).toBe(false);
    expect(rA2.value?.id).toBe(1);
    await drain();

    // Four live streams stay open; A's temporary catch-up rides the
    // pool with them (5 open connections, 4 live).
    const open = openConns(connections)
      .map((c) => c.sessionId)
      .sort();
    expect(open).toEqual(['A', 'B', 'C', 'D', 'E']);
    const live = openConns(connections).filter(
      (c) => c.lastEventId === undefined,
    );
    expect(live).toHaveLength(4);
  });

  it('a host without end-to-end replay stays on a continuous live stream (opt-out)', async () => {
    // A cross-origin proxy that cannot carry Last-Event-ID: the daemon
    // would read a cursorless catch-up as a fresh live-only
    // subscription, so an over-budget pane parked in catch-up would
    // lose every event emitted between cycles. Such a host opts out
    // with replayAvailable: false and keeps one continuous stream.
    setSseBudgetFocus(null);
    const { fetch: daemonFetch, connections } = makeFakeDaemon();
    const proxyFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.delete('last-event-id');
      return daemonFetch(input, { ...init, headers });
    }) as typeof globalThis.fetch;
    const transport = new RestSseTransport(
      'http://daemon',
      undefined,
      proxyFetch,
    );

    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    // The 5th pane over the cap breaks straight to a live connection
    // instead of catch-up cycles...
    const itE = transport.subscribeEvents('E', { replayAvailable: false });
    const rE = await itE.next();
    expect(rE.done).toBe(false);
    expect(rE.value?.id).toBe(1);
    const eConns = connsFor(connections, 'E');
    expect(eConns).toHaveLength(1);
    // ...the proxy stripped the cursor, so the daemon sees live-only,
    // and the pane is not tracked as a budget holder at all.
    expect(eConns[0].lastEventId).toBeUndefined();
    expect(eConns[0].closed).toBe(false);
    expect(getSseBudgetRegistry().holderCount).toBe(4);

    // The late live frame (id 13) is emitted while a catch-up-parked
    // pane would be in its retry gap — E is live, so it arrives.
    await pump(itE, 11); // ids 2..12
    const late = await Promise.race([
      itE.next(),
      new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 2_000),
      ),
    ]);
    expect(late).not.toBe('timeout');
    expect((late as IteratorResult<DaemonEvent>).value?.id).toBe(13);
  });
});

// ---------------------------------------------------------------------------
// R6 round: turn-await exemption, stream readiness, epoch write-back
// ---------------------------------------------------------------------------

describe('RestSseTransport SSE budget turn await, readiness, epoch', () => {
  it('an exempt subscription stays live when the budget is full (SDK turn await)', async () => {
    setSseBudgetFocus(null);
    const { fetch, connections } = makeFakeDaemon();
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    // The blocking prompt's turn-await subscription is budget-exempt:
    // it opens its (temporary) live stream from the admission cursor
    // even though all four slots are held — a demotion would end the
    // stream mid-turn and reject the prompt while the daemon is still
    // generating.
    const itP = transport.subscribeEvents('E', {
      lastEventId: 5,
      budgetExempt: true,
    });
    const rP = await itP.next();
    expect(rP.done).toBe(false);
    expect(rP.value?.id).toBe(6);
    const pConns = connsFor(connections, 'E');
    expect(pConns).toHaveLength(1);
    expect(pConns[0].lastEventId).toBe(5);
    expect(pConns[0].closed).toBe(false);
    // ...occupies no budget slot of its own...
    expect(getSseBudgetRegistry().holderCount).toBe(4);
    // ...and its teardown leaves every pane holder untouched.
    await itP.return();
    expect(getSseBudgetRegistry().holderCount).toBe(4);
    for (const id of ['A', 'B', 'C', 'D']) {
      expect(connsFor(connections, id)[0].closed).toBe(false);
    }
  });

  it('a demoted pane with an empty replay signals stream readiness after its first catch-up cycle', async () => {
    // The pane's cursor is at the ring tail: the catch-up replays
    // nothing, so the subscription never delivers an event while
    // parked. Without readiness callbacks `waitForEventStream` would
    // outlive its 30 s timeout and the pane could not submit.
    setSseBudgetFocus(null);
    const boundaryFrame =
      'data: ' +
      JSON.stringify({
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: 0 },
      }) +
      '\n\n';
    const { fetch } = makeFakeDaemon({
      override: (sessionId) =>
        sessionId === 'E'
          ? new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(boundaryFrame));
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              },
            )
          : undefined,
    });
    const transport = new RestSseTransport('http://daemon', undefined, fetch);
    const gens = ['A', 'B', 'C', 'D'].map((id) =>
      transport.subscribeEvents(id),
    );
    for (const gen of gens) await pump(gen, 1);

    let readyFired = false;
    let acceptedFired = false;
    const itE = transport.subscribeEvents('E', {
      lastEventId: 5,
      onEventStreamReady: () => {
        readyFired = true;
      },
      onSseStreamAccepted: () => {
        acceptedFired = true;
      },
    });
    expect(readyFired).toBe(false);

    // The only frame is the (forwarded) first boundary; no session
    // event ever arrives for the parked pane.
    const rB = await itE.next();
    expect(rB.done).toBe(false);
    expect(rB.value?.type).toBe('replay_complete');
    // The boundary pull ends the cycle: readiness fires with it.
    expect(readyFired).toBe(true);
    expect(acceptedFired).toBe(true);
  });

  it('a catch-up-learned epoch rides on every later request (cycle and promotion)', async () => {
    vi.useFakeTimers();
    try {
      setSseBudgetFocus(null);
      const encoder = new TextEncoder();
      const requests: Array<{
        lastEventId: string | null;
        epoch: string | null;
      }> = [];
      // A fake daemon that always reports `epoch-7` in the response
      // (a daemon that was restarted after the caller's cursor was
      // minted) and records what every request carries.
      const fetchImpl = (async (
        _input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const h = new Headers(init?.headers);
        requests.push({
          lastEventId: h.get('last-event-id'),
          epoch: h.get('x-qwen-event-epoch'),
        });
        const leRaw = h.get('last-event-id');
        const lastEventId = leRaw === null ? undefined : Number(leRaw);
        const frames: string[] = [];
        for (let id = (lastEventId ?? 0) + 1; id <= 12; id++) {
          frames.push(
            `data: ${JSON.stringify({ v: 1, type: 'session_update', data: {}, id })}\n\n`,
          );
        }
        if (lastEventId !== undefined) {
          frames.push(
            `data: ${JSON.stringify({ v: 1, type: 'replay_complete', data: { replayedCount: 0 } })}\n\n`,
          );
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) {
              controller.enqueue(encoder.encode(frame));
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-qwen-event-epoch': 'epoch-7',
          },
        });
      }) as typeof globalThis.fetch;
      const transport = new RestSseTransport(
        'http://daemon',
        undefined,
        fetchImpl,
      );
      const itA = transport.subscribeEvents('A');
      const itB = transport.subscribeEvents('B');
      const itC = transport.subscribeEvents('C');
      const itD = transport.subscribeEvents('D');
      await pump(itA, 1);
      await pump(itB, 1);
      await pump(itC, 1);
      await pump(itD, 1);

      // Cycle 1: the caller knew no epoch, so the request carries
      // none…
      const itE = transport.subscribeEvents('E', { lastEventId: 5 });
      await pump(itE, 7); // ids 6..12
      // …but the response carries epoch-7, which must be written back
      // into the request headers. The next cycle (after the retry
      // wait) replays from cursor 12 WITH the learned epoch — without
      // the write-back the daemon would force a whole-ring replay and
      // a state_resync_required on every cycle. The demotion period
      // forwards its first boundary; the consumer's next pull stays
      // pending across the retry wait and the following cycle (whose
      // boundary is swallowed) and resolves with the first live-phase
      // frame once a slot frees.
      const rBoundary = await itE.next();
      expect(rBoundary.value?.type).toBe('replay_complete');
      const pNext = itE.next();
      await vi.advanceTimersByTimeAsync(SSE_CATCH_UP_RETRY_DELAY_MS + 1);
      expect(requests.at(-1)).toEqual({
        lastEventId: '12',
        epoch: 'epoch-7',
      });

      // A slot frees: the promoted LIVE request carries the same
      // pair (the headers object is reused for the live fetch). The
      // cursor is at the ring end, so the live stream's first frame
      // is the replay boundary itself.
      await itA.return();
      const rE = await Promise.race([
        pNext,
        vi
          .advanceTimersByTimeAsync(3 * SSE_CATCH_UP_RETRY_DELAY_MS)
          .then(() => 'TIMEOUT' as const),
      ]);
      expect(rE).not.toBe('TIMEOUT');
      expect((rE as IteratorResult<DaemonEvent>).done).toBe(false);
      expect((rE as IteratorResult<DaemonEvent>).value?.type).toBe(
        'replay_complete',
      );
      expect(requests.at(-1)).toEqual({
        lastEventId: '12',
        epoch: 'epoch-7',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
