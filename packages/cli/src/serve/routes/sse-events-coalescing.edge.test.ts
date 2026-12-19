/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http, { type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, type BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { getActiveSseCount, registerSseEventsRoutes } from './sse-events.js';
import { MUX_STREAM_TOKEN_HEADER } from './sse-events-multiplex.js';

interface ParsedSseWireFrame {
  id?: string;
  event?: string;
  data: Record<string, unknown>;
}

function parseSseFramesFromText(rawText: string): ParsedSseWireFrame[] {
  const frames: ParsedSseWireFrame[] = [];
  for (const block of rawText.replace(/\r\n/g, '\n').split('\n\n')) {
    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:'))
        dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    frames.push({
      ...(id !== undefined ? { id } : {}),
      ...(event !== undefined ? { event } : {}),
      data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
    });
  }
  return frames;
}

function extractText(event: Record<string, unknown>): string {
  const data = (
    event as { data?: { update?: { content?: { text?: string } } } }
  ).data;
  return data?.update?.content?.text ?? '';
}

function extractSessionUpdate(
  event: Record<string, unknown>,
): string | undefined {
  const data = (event as { data?: { update?: { sessionUpdate?: string } } })
    .data;
  return data?.update?.sessionUpdate;
}

function makeFakeDaemonLog(): DaemonLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    close: vi.fn(),
  } as unknown as DaemonLogger;
}

describe('SSE coalescing edge guards, ACP cadence, and queue-overflow relief', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.restoreAllMocks();
  });

  async function startRouteServer(opts: {
    sessions?: Map<string, EventBus>;
    customSubscribe?: (
      id: string,
      subOpts?: {
        signal?: AbortSignal;
        lastEventId?: number;
        epoch?: string;
        maxQueued?: number;
      },
    ) => AsyncIterable<BridgeEvent>;
    sseCoalesceWindowMs?: number;
    daemonLog?: DaemonLogger;
  }) {
    const sessions = opts.sessions ?? new Map<string, EventBus>();
    const runtime = {
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      sessionRuntimeBaseDir: '/work/primary',
      primary: true,
      trusted: true,
      bridge: {
        hasSession: (id: string) =>
          opts.customSubscribe ? true : sessions.has(id),
        getSessionSummary: (id: string) => {
          if (!opts.customSubscribe && !sessions.has(id)) {
            throw new SessionNotFoundError(id);
          }
          return { sessionId: id };
        },
        getSessionEventEpoch: (id: string) => {
          const bus = sessions.get(id);
          if (bus) return bus.epoch;
          if (opts.customSubscribe) return 'epoch-edge';
          throw new SessionNotFoundError(id);
        },
        subscribeEvents: (
          id: string,
          subOpts?: {
            signal?: AbortSignal;
            lastEventId?: number;
            epoch?: string;
            maxQueued?: number;
          },
        ) => {
          if (opts.customSubscribe) {
            return opts.customSubscribe(id, subOpts);
          }
          const bus = sessions.get(id);
          if (!bus) throw new SessionNotFoundError(id);
          return bus.subscribe({
            signal: subOpts?.signal,
            lastEventId: subOpts?.lastEventId,
            epoch: subOpts?.epoch,
            maxQueued: subOpts?.maxQueued,
          });
        },
      },
    } as unknown as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([runtime]);
    registerSseEventsRoutes(app, {
      bridge: registry.primary.bridge,
      workspaceRegistry: registry,
      daemonLog: opts.daemonLog,
      sseCoalesceWindowMs: opts.sseCoalesceWindowMs,
      sendBridgeError: (res, err) => {
        res.status(500).json({ error: String(err) });
      },
      resolveSubagentSessionRuntime: async () => undefined,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { baseUrl: `http://127.0.0.1:${port}` };
  }

  it('attributes iterator_error in onBackgroundError when background frame formatting throws before res.write (M11)', async () => {
    const daemonLog = makeFakeDaemonLog();
    const beforeActive = getActiveSseCount();
    const { baseUrl } = await startRouteServer({
      daemonLog,
      sseCoalesceWindowMs: 12,
      customSubscribe: (_id, subOpts) => ({
        async *[Symbol.asyncIterator]() {
          // A coalescable text delta carrying an unserializable BigInt in extra
          // data passes the coalescer predicate, arms the background timer, and
          // throws inside `formatSseFrame` (JSON.stringify) before `doWrite` runs.
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              sessionId: 'sess-m11',
              unserializable: 1n,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'bad-json' },
              },
            },
          };
          // Keep iterator open until `onBackgroundError` triggers `cleanup()`.
          await new Promise<void>((resolve) => {
            if (subOpts?.signal?.aborted) {
              resolve();
              return;
            }
            subOpts?.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      }),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const res = await fetch(`${baseUrl}/session/sess-m11/events`, {
        headers: { Accept: 'text/event-stream' },
      });
      expect(res.status).toBe(200);
      await res.text().catch(() => '');

      await vi.waitFor(() => {
        expect(getActiveSseCount()).toBe(beforeActive);
      });

      const closedCall = vi
        .mocked(daemonLog.info)
        .mock.calls.find(([message]) => message === 'SSE stream closed');
      expect(closedCall?.[1]).toEqual(
        expect.objectContaining({ closeReason: 'iterator_error' }),
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cancels the armed coalescing timer synchronously on multiplex DELETE unsubscribe even while iterator stalls (M13)', async () => {
    let releaseSecondDelta!: () => void;
    let releaseIteratorExit!: () => void;
    const secondDeltaReady = new Promise<void>((resolve) => {
      releaseSecondDelta = resolve;
    });
    const iteratorExitReady = new Promise<void>((resolve) => {
      releaseIteratorExit = resolve;
    });

    const { baseUrl } = await startRouteServer({
      sseCoalesceWindowMs: 500,
      customSubscribe: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            promptId: 'p1',
            data: {
              sessionId: 'sess-m13',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'first-frame' },
              },
            },
          };
          await secondDeltaReady;
          yield {
            id: 2,
            v: 1,
            type: 'session_update',
            promptId: 'p1',
            data: {
              sessionId: 'sess-m13',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'pending-during-500ms' },
              },
            },
          };
          // Deliberately stay blocked past DELETE so `finally` has not run yet;
          // only `subAbort`'s `onSubAbort` listener can cancel the armed timer synchronously.
          await iteratorExitReady;
        },
      }),
    });

    const controller = new AbortController();
    const muxRes = await fetch(`${baseUrl}/events/multiplex`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(muxRes.status).toBe(200);
    const streamId = muxRes.headers.get('x-qwen-sse-stream-id')!;
    const streamToken = muxRes.headers.get(
      MUX_STREAM_TOKEN_HEADER.toLowerCase(),
    )!;
    const reader = muxRes.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
      } catch {
        /* closed */
      }
    })();
    cleanups.push(async () => {
      releaseSecondDelta();
      releaseIteratorExit();
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    });

    const subRes = await fetch(
      `${baseUrl}/events/multiplex/${streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-m13',
          sessionId: 'sess-m13',
          workspace: '/work/primary',
        }),
      },
    );
    expect(subRes.status).toBe(200);

    // First delta flushes immediately (idle leading-edge) so the next delta enters
    // the active 500ms coalescing window.
    await vi.waitFor(() => {
      expect(raw).toContain('first-frame');
    });

    const armed500Timers = new Set<ReturnType<typeof setTimeout>>();
    const cleared500Timers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(fn, delay, ...args);
      if (delay === 500) {
        armed500Timers.add(handle);
      }
      return handle;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle?: ReturnType<typeof setTimeout>,
    ) => {
      if (handle !== undefined && armed500Timers.has(handle)) {
        cleared500Timers.add(handle);
      }
      return origClearTimeout(handle);
    }) as typeof clearTimeout);

    releaseSecondDelta();
    await vi.waitFor(() => {
      expect(armed500Timers.size).toBe(1);
    });
    expect(cleared500Timers.size).toBe(0);

    const delRes = await fetch(
      `${baseUrl}/events/multiplex/${streamId}/subscriptions/sub-m13`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: streamToken },
      },
    );
    expect(delRes.status).toBe(200);
    // DELETE must cancel the 500ms coalescer timer synchronously via `onSubAbort`
    // before the stalled iterator reaches `finally`.
    expect(cleared500Timers.size).toBe(1);
  });

  it('flushes the pending coalesced delta before stream_error when the session iterator throws (M23)', async () => {
    const daemonLog = makeFakeDaemonLog();
    const beforeActive = getActiveSseCount();
    const { baseUrl } = await startRouteServer({
      daemonLog,
      sseCoalesceWindowMs: 12,
      customSubscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const [id, text] of [
            [1, 'e1-'],
            [2, 'e2-'],
            [3, 'e3-'],
          ] as const) {
            yield {
              id,
              v: 1,
              type: 'session_update',
              promptId: 'p-m23',
              data: {
                sessionId: 'sess-m23',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text },
                },
              },
            };
          }
          throw new Error('boom-iterator');
        },
      }),
    });

    const res = await fetch(`${baseUrl}/session/sess-m23/events`, {
      headers: { Accept: 'text/event-stream' },
    });
    expect(res.status).toBe(200);
    const frames = parseSseFramesFromText(await res.text());
    const deltaFrames = frames.filter(
      (frame) => extractSessionUpdate(frame.data) === 'agent_message_chunk',
    );
    expect(deltaFrames).toHaveLength(1);
    expect(extractText(deltaFrames[0]!.data)).toBe('e1-e2-e3-');
    const errorIndex = frames.findIndex(
      (frame) => frame.data['type'] === 'stream_error',
    );
    expect(errorIndex).toBe(frames.length - 1);
    expect(frames[errorIndex]!.data).toMatchObject({
      type: 'stream_error',
      data: { error: 'boom-iterator' },
    });

    await vi.waitFor(() => {
      expect(getActiveSseCount()).toBe(beforeActive);
    });
    const closedCall = vi
      .mocked(daemonLog.info)
      .mock.calls.find(([message]) => message === 'SSE stream closed');
    expect(closedCall?.[1]).toEqual(
      expect.objectContaining({ closeReason: 'iterator_error' }),
    );
  });

  it('flushes the pending coalesced mux delta before stream_error and mux_subscription_closed (M26)', async () => {
    const { baseUrl } = await startRouteServer({
      sseCoalesceWindowMs: 12,
      customSubscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const [id, text] of [
            [1, 'm1-'],
            [2, 'm2-'],
            [3, 'm3-'],
          ] as const) {
            yield {
              id,
              v: 1,
              type: 'session_update',
              promptId: 'p-m26',
              data: {
                sessionId: 'sess-m26',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text },
                },
              },
            };
          }
          throw new Error('mux-boom');
        },
      }),
    });

    const controller = new AbortController();
    const muxRes = await fetch(`${baseUrl}/events/multiplex`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(muxRes.status).toBe(200);
    const streamId = muxRes.headers.get('x-qwen-sse-stream-id')!;
    const streamToken = muxRes.headers.get(
      MUX_STREAM_TOKEN_HEADER.toLowerCase(),
    )!;

    const reader = muxRes.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
      } catch {
        /* closed */
      }
    })();
    cleanups.push(async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    });

    const subRes = await fetch(
      `${baseUrl}/events/multiplex/${streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-m26',
          sessionId: 'sess-m26',
          workspace: '/work/primary',
        }),
      },
    );
    expect(subRes.status).toBe(200);

    await vi.waitFor(
      () => {
        const frames = parseSseFramesFromText(raw).map((f) => f.data);
        expect(
          frames.some(
            (f) =>
              f['type'] === 'mux_subscription_closed' &&
              f['subscriptionId'] === 'sub-m26',
          ),
        ).toBe(true);
      },
      { timeout: 3000 },
    );
    controller.abort();
    await pump.catch(() => {});

    const frames = parseSseFramesFromText(raw).map((f) => f.data);
    const deltaFrames = frames.filter(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-m26' &&
        extractSessionUpdate(f['event'] as Record<string, unknown>) ===
          'agent_message_chunk',
    );
    expect(deltaFrames).toHaveLength(1);
    expect(
      extractText(deltaFrames[0]!['event'] as Record<string, unknown>),
    ).toBe('m1-m2-m3-');

    const deltaIndex = frames.indexOf(deltaFrames[0]!);
    const errorIndex = frames.findIndex(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-m26' &&
        (f['event'] as Record<string, unknown>)['type'] === 'stream_error',
    );
    const closedIndex = frames.findIndex(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'sub-m26',
    );
    expect(deltaIndex).toBeLessThan(errorIndex);
    expect(errorIndex).toBeLessThan(closedIndex);
    expect(frames[errorIndex]!['event']).toMatchObject({
      type: 'stream_error',
      data: { error: 'mux-boom' },
    });
    expect(frames[closedIndex]).toMatchObject({
      reason: 'iterator_error',
      error: 'mux-boom',
    });
  });

  it('delivers pre-batched 24ms ACP-cadence chunks without adding an egress window hold penalty (F1)', async () => {
    const bus = new EventBus(512, 16);
    // Use an 80ms window so a fixed-delay implementation would hold the first
    // pre-batched chunk for ~80ms, while idle leading-edge microtask flush delivers
    // it immediately (< 40ms even on loaded CI runners).
    const { baseUrl } = await startRouteServer({
      sessions: new Map([['sess-acp', bus]]),
      sseCoalesceWindowMs: 80,
    });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/session/sess-acp/events`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    const publishUpdate = (text: string) => {
      bus.publish({
        type: 'session_update',
        promptId: 'p-acp',
        data: {
          sessionId: 'sess-acp',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      });
    };

    // Mirror the upstream ACP emitter cadence for these tiny tokens (first delta
    // immediate, subsequent deltas batched over a 24ms window) without importing
    // acp-integration from serve tests (enforced by scripts/check-serve-boundary.mjs).
    let firstSent = false;
    let pendingText = '';
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    const flushBatch = () => {
      if (batchTimer !== undefined) {
        clearTimeout(batchTimer);
        batchTimer = undefined;
      }
      if (pendingText.length === 0) return;
      const text = pendingText;
      pendingText = '';
      publishUpdate(text);
    };
    const enqueuePreBatcher = (text: string) => {
      if (!firstSent) {
        firstSent = true;
        publishUpdate(text);
        return;
      }
      pendingText += text;
      if (batchTimer === undefined) {
        batchTimer = setTimeout(() => {
          batchTimer = undefined;
          flushBatch();
        }, 24);
        batchTimer.unref?.();
      }
    };

    const t0 = Date.now();
    let firstDeltaMs: number | undefined;
    const expected: string[] = [];
    const produce = (async () => {
      for (let i = 1; i <= 25; i += 1) {
        const tok = `tok${i}-`;
        expected.push(tok);
        enqueuePreBatcher(tok);
        await new Promise((r) => setTimeout(r, 5));
      }
      flushBatch();
      bus.close();
    })();

    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: true });
        if (firstDeltaMs === undefined && buf.includes('tok1-')) {
          firstDeltaMs = Date.now() - t0;
        }
      }
      if (done) break;
    }
    await produce;
    controller.abort();

    const frames = parseSseFramesFromText(buf).filter(
      (f) => extractSessionUpdate(f.data) === 'agent_message_chunk',
    );
    expect(firstDeltaMs).toBeDefined();
    expect(firstDeltaMs!).toBeLessThan(40);
    expect(frames.map((f) => extractText(f.data)).join('')).toBe(
      expected.join(''),
    );
  });

  it('prevents queue_overflow client_evicted under slow-drain backpressure when coalescing is enabled vs windowMs=0', async () => {
    const runWithWindow = async (windowMs: number) => {
      const bus = new EventBus(512, 16);
      const { baseUrl } = await startRouteServer({
        sessions: new Map([['sess-q', bus]]),
        sseCoalesceWindowMs: windowMs,
      });

      const originalWrite = http.ServerResponse.prototype.write as unknown as (
        this: ServerResponse,
        chunk: string | Uint8Array,
        encodingOrCb?: unknown,
        cb?: unknown,
      ) => boolean;
      vi.spyOn(http.ServerResponse.prototype, 'write').mockImplementation(
        function (
          this: ServerResponse,
          chunk: string | Uint8Array,
          encodingOrCb?: unknown,
          cb?: unknown,
        ): boolean {
          const text = typeof chunk === 'string' ? chunk : chunk.toString();
          const ok =
            typeof encodingOrCb === 'function'
              ? originalWrite.call(this, chunk, encodingOrCb)
              : originalWrite.call(this, chunk, encodingOrCb, cb);
          if (text.includes('event: session_update')) {
            setTimeout(() => {
              if (!this.destroyed && !this.writableEnded) {
                this.emit('drain');
              }
            }, 10);
            return false;
          }
          return ok;
        },
      );

      const res = await fetch(`${baseUrl}/session/sess-q/events?maxQueued=16`, {
        headers: { Accept: 'text/event-stream' },
      });
      expect(res.status).toBe(200);

      const expected: string[] = [];
      const publishDone = (async () => {
        for (let i = 1; i <= 48; i += 1) {
          const tok = `q${i},`;
          expected.push(tok);
          bus.publish({
            type: 'session_update',
            promptId: 'p-q',
            data: {
              sessionId: 'sess-q',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: tok },
              },
            },
          });
          await new Promise((r) => setTimeout(r, 1));
        }
        bus.close();
      })();

      let raw = '';
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let streamAborted = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (value) raw += decoder.decode(value, { stream: true });
          if (done) break;
        }
      } catch {
        streamAborted = true;
      }
      await publishDone;
      vi.restoreAllMocks();
      const frames = parseSseFramesFromText(raw);
      const evicted =
        streamAborted || frames.some((f) => f.event === 'client_evicted');
      const deltaFrames = frames.filter(
        (f) => extractSessionUpdate(f.data) === 'agent_message_chunk',
      );
      const text = deltaFrames.map((f) => extractText(f.data)).join('');
      return {
        evicted,
        deltaFrameCount: deltaFrames.length,
        text,
        expected: expected.join(''),
        lastId: deltaFrames[deltaFrames.length - 1]?.id,
      };
    };

    const unbatched = await runWithWindow(0);
    const coalesced = await runWithWindow(12);

    expect(unbatched.evicted).toBe(true);
    expect(coalesced.evicted).toBe(false);
    expect(coalesced.text).toBe(coalesced.expected);
    expect(coalesced.lastId).toBe('48');
    expect(coalesced.deltaFrameCount).toBeLessThan(15);
  });
});
