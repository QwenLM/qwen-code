/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { ServerResponse } from 'node:http';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  PromptDeadlineExceededError,
  resolvePromptDeadlineMs,
} from './server.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import { getActiveSseCount } from './routes/sse-events.js';
import {
  spyOnForcedSseStall,
  readSseUntilMarker,
} from './__tests__/server-sse-fixture.js';

// ===========================================================================
// Issue #4514 T2.9: prompt absolute deadline + SSE writer idle timeout
// ===========================================================================

describe('T2.9 prompt absolute deadline (issue #4514)', () => {
  describe('resolvePromptDeadlineMs', () => {
    it('returns undefined when the server flag is unset', () => {
      // Default off — preserves the legacy "client disconnect is the
      // only auto-cancel" behavior bit-for-bit. A request body
      // `deadlineMs` is ignored without the server opting in (we don't
      // want a client to be able to force a deadline on an operator
      // who hasn't asked for one).
      expect(resolvePromptDeadlineMs(undefined, undefined)).toBeUndefined();
      expect(resolvePromptDeadlineMs(undefined, 1_000)).toBeUndefined();
      expect(resolvePromptDeadlineMs(0, 1_000)).toBeUndefined();
    });

    it('uses the server flag when no request override is present', () => {
      expect(resolvePromptDeadlineMs(5_000, undefined)).toBe(5_000);
    });

    it('caps the request override at the server flag (request can shorten)', () => {
      // Operator is the upper bound: request can lower the deadline
      // but never raise it.
      expect(resolvePromptDeadlineMs(5_000, 1_000)).toBe(1_000);
    });

    it('rejects request overrides that exceed the server flag', () => {
      // The cap is `Math.min`, so an over-bound request never widens
      // the effective deadline. This is the test that locks down the
      // "cannot extend" contract called out in the issue.
      expect(resolvePromptDeadlineMs(5_000, 10_000)).toBe(5_000);
    });

    it('ignores invalid request overrides without dropping the server cap', () => {
      // Malformed request override should be caught at the route layer
      // (returns 400), but defense-in-depth: the resolver still falls
      // back to the server value rather than silently disabling.
      expect(resolvePromptDeadlineMs(5_000, 0)).toBe(5_000);
      expect(resolvePromptDeadlineMs(5_000, -100)).toBe(5_000);
      expect(resolvePromptDeadlineMs(5_000, Number.NaN)).toBe(5_000);
    });
  });

  describe('POST /session/:id/prompt', () => {
    it.each([
      ['negative', -5],
      ['zero', 0],
      ['float', 1.5],
      ['string', 'abc'],
      ['boolean', true],
      ['object', { ms: 500 }],
    ])(
      // Note: `NaN` / `Infinity` aren't reachable here — JSON.stringify
      // converts both to `null`, which the validator correctly treats
      // as "absent" (same as `undefined`). The remaining cases exercise
      // every reachable branch of the typeof / isFinite / isInteger /
      // positive validator.
      'rejects an invalid `deadlineMs` body field (%s) with 400',
      async (_label, value) => {
        // Symmetric with the `prompt` validator: malformed inputs fail
        // loudly so the client doesn't silently lose their deadline
        // request. Each branch of the validator (typeof / isFinite /
        // isInteger / positive) gets covered.
        const bridge = fakeBridge({
          promptImpl: () => {
            throw new Error('bridge must not be touched');
          },
        });
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            deadlineMs: value,
          });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_deadline_ms');
        expect(bridge.promptCalls).toHaveLength(0);
      },
    );

    it('returns cleanly when client disconnects right after admission (wenshao review #3)', async () => {
      // Historic regression from wenshao's CHANGES_REQUESTED on #4530:
      // the route-side deadline rejection used to race `res.writableEnded`
      // and write 500 to an already-ended response →
      // ERR_STREAM_WRITE_AFTER_END. The deadline timer has since moved
      // into the bridge (DAEMON-003), but the socket-destroy-after-202
      // scenario stays as a regression guard: the route MUST handle the
      // disconnect without throwing — assertion is implicit: a thrown
      // uncaughtException would fail the test.
      let promptStarted: (() => void) | undefined;
      const promptStartedPromise = new Promise<void>((r) => {
        promptStarted = r;
      });
      const bridge = fakeBridge({
        promptImpl: (_sid, _req, signal) =>
          new Promise((resolve) => {
            promptStarted!();
            const onAbort = () => resolve({ stopReason: 'cancelled' });
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          }),
      });
      const localHandle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          promptDeadlineMs: 50,
        },
        { bridge },
      );
      try {
        const port = (localHandle.server.address() as { port: number }).port;
        const http = await import('node:http');
        const reqBody = JSON.stringify({
          prompt: [{ type: 'text', text: 'slow' }],
        });
        const httpReq = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/session/sess-A/prompt',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(reqBody),
          },
        });
        httpReq.on('error', () => {});
        httpReq.write(reqBody);
        httpReq.end();
        await promptStartedPromise;
        // Destroy the client socket so `res.writableEnded` is true by
        // the time the 50ms deadline fires.
        httpReq.destroy();
        // Give the deadline timer time to fire + the route's catch
        // block to handle the race.
        await new Promise((r) => setTimeout(r, 200));
        expect(bridge.promptCalls).toHaveLength(1);
        // The deadline race now lives in the bridge: after admission the
        // route neither arms a timer nor aborts the signal, it only
        // forwards the effective deadline via `context.deadlineMs`.
        expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
        expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
      } finally {
        await localHandle.close();
      }
    });

    it('does not abort an accepted prompt when the response closes', async () => {
      const bridge = fakeBridge({
        promptImpl: () => new Promise<PromptResponse>(() => {}),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'queued' }] });

      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
    });

    it('forwards the server-side deadline to the bridge via context.deadlineMs', async () => {
      // The bridge owns the deadline race (DAEMON-003): the route only
      // resolves the effective deadline and passes it through the
      // sendPrompt context. With non-blocking prompt the HTTP response
      // is always 202; the deadline outcome (`turn_error` with code
      // `prompt_deadline_exceeded`) is published by the bridge and is
      // covered by bridge.test.ts.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'slow' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      expect(res.body).toHaveProperty('lastEventId');
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
    });

    it('strips route-only deadlineMs before forwarding the prompt body', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 5_000 },
        undefined,
        { bridge },
      );
      const prompt = [{ type: 'text', text: 'hi' }];
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt,
          deadlineMs: 1_000,
          _meta: { trace: 'kept' },
          extra: 'kept',
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('deadlineMs');
      expect(bridge.promptCalls[0]?.req).toMatchObject({
        sessionId: 'session-A',
        prompt,
        _meta: { trace: 'kept' },
        extra: 'kept',
      });
    });

    it('caps a per-prompt `deadlineMs` override at the server flag', async () => {
      // Server flag 50ms, request asks for 5000ms — the effective
      // deadline forwarded to the bridge must be min(server, request).
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'slow' }],
          deadlineMs: 5_000,
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
    });

    it('uses the per-prompt override when shorter than the server flag', async () => {
      // Server flag 10s, request 30ms — request wins as the tighter
      // bound; the bridge receives the request value.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 10_000 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'slow' }],
          deadlineMs: 30,
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(30);
    });

    it('never aborts the bridge signal from a route-side timer (deadline owned by the bridge)', async () => {
      // Regression guard for the DAEMON-003 timer migration: even well
      // past the configured deadline the route must NOT abort the
      // signal — deadline enforcement (terminal publication, FIFO
      // release, best-effort agent cancel) is the bridge's job.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'slow' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 200));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
    });

    it('returns 202 without deadline when the flag is unset', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      expect(res.body).toHaveProperty('lastEventId');
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBeUndefined();
    });

    it('forwards the deadline even when the prompt resolves promptly', async () => {
      // 5s deadline + immediate resolve: the route passes the deadline
      // through unconditionally; the bridge clears its own timer when
      // the prompt settles (covered by bridge.test.ts).
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 5_000 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      // Give enough time for a stray route-side timer to fire if one
      // still existed.
      await new Promise((r) => setTimeout(r, 100));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(5_000);
    });

    it('keeps re-exporting PromptDeadlineExceededError after the bridge migration', () => {
      // The class definition moved into acp-bridge (DAEMON-003); the
      // server module must keep exporting it so SDK consumers and
      // `instanceof` checks across the package boundary stay intact.
      const err = new PromptDeadlineExceededError(75);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('PromptDeadlineExceededError');
      expect(err.deadlineMs).toBe(75);
    });
  });

  describe('GET /capabilities', () => {
    it('omits `prompt_absolute_deadline` by default', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('prompt_absolute_deadline');
    });

    it('advertises `prompt_absolute_deadline` when the flag is set', async () => {
      const app = createServeApp({ ...baseOpts, promptDeadlineMs: 5_000 });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('prompt_absolute_deadline');
    });

    it('omits `writer_idle_timeout` by default', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('writer_idle_timeout');
    });

    it('advertises `writer_idle_timeout` when the flag is set', async () => {
      const app = createServeApp({
        ...baseOpts,
        writerIdleTimeoutMs: 60_000,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('writer_idle_timeout');
    });
  });
});

describe('T2.9 SSE writer idle timeout (issue #4514)', () => {
  let handle: RunHandle | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  it('evicts a writer stalled on drain with a terminal client_evicted frame', async () => {
    // The consumer stopped reading: force `res.write` to return false on
    // the first event frame and swallow the chunk so no natural `drain`
    // can ever fire. The unresolved-stall stamp set in the backpressure
    // branch must trip the reaper after the budget. Expected terminal
    // frame: `client_evicted` with `reason: 'writer_idle_timeout'`.
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let forcedStall = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!forcedStall && text.includes('event: session_update')) {
        // Swallow the frame AND report backpressure: the kernel buffer
        // stays empty, so the reader below cannot provoke a natural
        // `drain` — the stall is permanent, exactly like a frozen peer.
        forcedStall = true;
        return false;
      }
      return typeof encodingOrCb === 'function'
        ? originalWrite.call(this, chunk, encodingOrCb)
        : originalWrite.call(this, chunk, encodingOrCb, cb);
    });
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;

      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);

      // Read until we see the eviction frame OR the stream closes. The
      // 1500ms budget is well below the 15s heartbeat so a regression
      // that disables the idle timer would still fail loudly here.
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let evictedData: unknown;
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!raw || raw.startsWith(':') || raw.startsWith('retry:')) continue;
          // Parse the frame; look for event: client_evicted.
          let eventName = '';
          let dataLine = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) eventName = line.slice(7);
            else if (line.startsWith('data: ')) dataLine = line.slice(6);
          }
          if (eventName === 'client_evicted') {
            evictedData = JSON.parse(dataLine);
            break;
          }
        }
        if (evictedData !== undefined) break;
      }
      await reader.cancel().catch(() => undefined);

      // Pin the precondition: the eviction must come from a REAL
      // backpressure stall, not from the healthy-idle path.
      expect(forcedStall).toBe(true);
      expect(evictedData).toBeDefined();
      expect(evictedData).toMatchObject({
        v: 1,
        type: 'client_evicted',
        data: {
          reason: 'writer_idle_timeout',
          errorKind: 'writer_idle_timeout',
          timeoutMs: 200,
        },
      });
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('RSTs the socket and frees the slot when the eviction frame write throws', async () => {
    // When the terminal frame cannot be queued at all (write THROWS —
    // e.g. the socket already errored), the eviction must RST the socket
    // via resetAndDestroy() so the slot is freed; a graceful end would
    // queue a FIN a stalled peer never ACKs (FIN-WAIT-1 linger). The
    // buffered-frame case (write returns false) is covered by the
    // paused-resume regression below.
    const net = await import('node:net');
    // The shared fixture's 'throw' mode is this test's stall model: the
    // terminal frame's write throws EPIPE, driving the immediate-RST
    // branch. Keep evicted: 'throw' — the resetSpy pin below depends on
    // the throw, not the helper's default 'pass' (review R1-1).
    const { writeSpy, isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
      evicted: 'throw',
    });
    const resetSpy = vi.spyOn(net.Socket.prototype, 'resetAndDestroy');
    try {
      const beforeActive = getActiveSseCount();
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);
      expect(getActiveSseCount()).toBe(beforeActive + 1);

      // Past the 200ms budget + the 250ms polling floor.
      await new Promise((r) => setTimeout(r, 800));

      expect(isStalled()).toBe(true);
      expect(resetSpy).toHaveBeenCalled();
      expect(getActiveSseCount()).toBe(beforeActive);
      await res.body!.cancel().catch(() => undefined);
    } finally {
      writeSpy.mockRestore();
      resetSpy.mockRestore();
    }
  });

  it('does NOT evict a healthy idle stream even with a small explicit budget', async () => {
    // Discriminating pin for the stall-based semantics: the reaper keys
    // on an unresolved `drain` stall, NOT on the last successful flush.
    // A healthy idle stream (event delivered, heartbeats flushing) must
    // survive a 200ms budget — the pre-fix "no successful write for n ms"
    // semantics evicted it here, which is exactly the footgun that made
    // operators leave the flag off and let stalled writers accumulate.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { ok: true } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 200,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      700,
    );
    // A complete frame, not a substring: a writer that drops the \n\n
    // terminator (EventSource dispatches nothing) or hides the event name
    // in a comment/data payload must red this pin (review R1-2).
    expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
    expect(sawMarker).toBe(false);
  });

  it('does not evict a healthy stream when the flag is unset (default reaper targets stalls only)', async () => {
    // With the default-on reaper (60s stall budget), a healthy stream
    // must be unaffected: we open a stream, read a real event, then wait
    // ~600ms — no client_evicted frame may appear in that window.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { ok: true } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      600,
    );
    // Frame-aware pin, same contract as the explicit-budget case above
    // (review R1-2).
    expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
    expect(sawMarker).toBe(false);
  });

  it('does NOT evict while real writes keep flushing without backpressure (#4514 T2.9 wenshao review)', async () => {
    // wenshao flagged that the "fires when stalled" + "doesn't fire
    // when unset" tests don't cover an ACTIVE stream. With a 300ms
    // stall budget and an event every 100ms, every write flushes
    // synchronously (no unresolved drain stall), so the reaper must
    // keep deferring — the connection stays alive even past several
    // budget cycles.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        // Yield 5 events at ~100ms intervals — well below the 300ms
        // idle budget — then park forever. We expect no eviction in
        // the read window.
        for (let i = 1; i <= 5; i++) {
          await new Promise<void>((r) => setTimeout(r, 100));
          yield {
            id: i,
            v: 1,
            type: 'session_update',
            data: { tick: i },
          };
        }
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 300,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);

    // Read for ~700ms — several 300ms budget cycles. Every per-100ms
    // event write flushes synchronously, so no unresolved drain stall
    // ever exists and the reaper must not fire.
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      700,
    );
    const sessionUpdates = (text.match(/(^|\n)event: session_update\n/g) ?? [])
      .length;
    expect(sessionUpdates).toBeGreaterThanOrEqual(3);
    expect(sawMarker).toBe(false);
  });

  it('does NOT evict when a back-pressured write drains within the idle budget', async () => {
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let forcedBackpressure = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const wrote =
        typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!forcedBackpressure && text.includes('event: session_update')) {
        forcedBackpressure = true;
        setTimeout(() => this.emit('drain'), 150);
        return false;
      }
      return wrote;
    });

    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: { tick: 1 },
          };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);

      const { sawMarker, text } = await readSseUntilMarker(
        res.body!,
        ['event: client_evicted'],
        350,
      );
      expect(forcedBackpressure).toBe(true);
      // Frame-complete, like its two siblings: this is the only one of the
      // three written through a real socket under backpressure, so a
      // dropped terminator must red it too (PR #17663 review R2-2).
      expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
      expect(sawMarker).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
