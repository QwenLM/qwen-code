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
    const lines = block.split('\n');
    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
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

function extractText(event: BridgeEvent | Record<string, unknown>): string {
  const data = (
    event as { data?: { update?: { content?: { text?: string } } } }
  ).data;
  return data?.update?.content?.text ?? '';
}

function extractSessionUpdate(
  event: BridgeEvent | Record<string, unknown>,
): string | undefined {
  const data = (event as { data?: { update?: { sessionUpdate?: string } } })
    .data;
  return data?.update?.sessionUpdate;
}

function publishTextDelta(
  bus: EventBus,
  sessionId: string,
  promptId: string,
  text: string,
  sessionUpdate:
    | 'agent_message_chunk'
    | 'agent_thought_chunk' = 'agent_message_chunk',
): void {
  bus.publish({
    type: 'session_update',
    promptId,
    data: {
      sessionId,
      update: { sessionUpdate, content: { type: 'text', text } },
    },
  });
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

describe('SSE routes adjacent delta coalescing integration & adversarial suite', () => {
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
    sseCoalesceMaxBytes?: number;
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
          if (opts.customSubscribe) return 'epoch-custom';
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
      sseCoalesceMaxBytes: opts.sseCoalesceMaxBytes,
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

  async function openMuxStream(baseUrl: string) {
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
    const received: Array<Record<string, unknown>> = [];
    let buf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let idx = buf.indexOf('\n\n');
          while (idx !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = block
              .split('\n')
              .find((l) => l.startsWith('data:'));
            if (dataLine) {
              received.push(
                JSON.parse(dataLine.slice(5).trimStart()) as Record<
                  string,
                  unknown
                >,
              );
            }
            idx = buf.indexOf('\n\n');
          }
        }
      } catch {
        /* stream closed */
      }
    })();

    cleanups.push(async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    });

    const subscribe = async (
      subscriptionId: string,
      sessionId: string,
      opts?: { lastEventId?: number },
    ) => {
      const res = await fetch(
        `${baseUrl}/events/multiplex/${streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: streamToken,
          },
          body: JSON.stringify({
            subscriptionId,
            sessionId,
            workspace: '/work/primary',
            ...(opts?.lastEventId !== undefined
              ? { lastEventId: opts.lastEventId }
              : {}),
          }),
        },
      );
      expect(res.status).toBe(200);
    };

    const unsubscribe = async (subscriptionId: string) => {
      const res = await fetch(
        `${baseUrl}/events/multiplex/${streamId}/subscriptions/${subscriptionId}`,
        {
          method: 'DELETE',
          headers: { [MUX_STREAM_TOKEN_HEADER]: streamToken },
        },
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { removed: boolean; subscriptionId: string };
    };

    return {
      streamId,
      streamToken,
      received,
      controller,
      reader,
      pump,
      subscribe,
      unsubscribe,
    };
  }

  it('coalesces burst deltas on GET /session/:id/events, preserves Last-Event-ID for resume, and flushes on boundaries', async () => {
    const bus = new EventBus(2_000, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([['sess-1', bus]]),
      sseCoalesceWindowMs: 12,
    });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/session/sess-1/events`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const epoch = res.headers.get('x-qwen-event-epoch') ?? '';

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let rawBuffer = '';
    const waitForFrames = async (
      predicate: (frames: ParsedSseWireFrame[]) => boolean,
    ) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const parsed = parseSseFramesFromText(rawBuffer);
        if (predicate(parsed)) return parsed;
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 50),
          ),
        ]);
        if (value) rawBuffer += decoder.decode(value, { stream: true });
        if (done && !value) continue;
      }
      throw new Error(`Timed out waiting for SSE frames; buffer=${rawBuffer}`);
    };

    const expectedTokens: string[] = [];
    for (let i = 1; i <= 100; i += 1) {
      const token = `tok${i}-`;
      expectedTokens.push(token);
      publishTextDelta(bus, 'sess-1', 'p-1', token);
    }
    bus.publish({
      type: 'session_update',
      promptId: 'p-1',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'bash',
        },
      },
    });

    const frames = await waitForFrames((f) =>
      f.some((item) => extractSessionUpdate(item.data) === 'tool_call'),
    );

    const deltaFrames = frames.filter(
      (item) => extractSessionUpdate(item.data) === 'agent_message_chunk',
    );
    expect(deltaFrames.length).toBeLessThanOrEqual(5);
    expect(deltaFrames.map((item) => extractText(item.data)).join('')).toBe(
      expectedTokens.join(''),
    );
    expect(deltaFrames[deltaFrames.length - 1]!.id).toBe('100');

    const toolFrame = frames[frames.length - 1]!;
    expect(toolFrame.id).toBe('101');
    const lastId = toolFrame.id!;

    controller.abort();
    await reader.cancel().catch(() => {});

    publishTextDelta(bus, 'sess-1', 'p-1', 'after-resume');

    const resumeRes = await fetch(`${baseUrl}/session/sess-1/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': lastId,
        'X-Qwen-Event-Epoch': epoch,
      },
    });
    expect(resumeRes.status).toBe(200);
    bus.close();
    const resumeFrames = parseSseFramesFromText(await resumeRes.text());
    const resumedDeltas = resumeFrames.filter(
      (item) => extractSessionUpdate(item.data) === 'agent_message_chunk',
    );
    expect(resumedDeltas).toHaveLength(1);
    expect(resumedDeltas[0]!.id).toBe('102');
    expect(extractText(resumedDeltas[0]!.data)).toBe('after-resume');
  });

  it('keeps telemetry counters, lastEventIdWritten, and replay->live lag accurate across coalesced batches', async () => {
    const daemonLog = makeFakeDaemonLog();
    const liveBatchStartMs = Date.now() - 80;
    const { baseUrl } = await startRouteServer({
      daemonLog,
      sseCoalesceWindowMs: 25,
      customSubscribe: () => ({
        async *[Symbol.asyncIterator]() {
          // 4 historical replay deltas with epoch-1 timestamps must NOT taint live lag.
          for (let i = 2; i <= 5; i += 1) {
            yield {
              id: i,
              v: 1,
              type: 'session_update',
              _meta: { serverTimestamp: 1 },
              data: {
                sessionId: 'sess-tel',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `r${i}` },
                },
              },
            };
          }
          yield {
            v: 1,
            type: 'replay_complete',
            _meta: { serverTimestamp: 1 },
            data: {},
          };
          // 2 live deltas whose earliest timestamp is 80ms ago and latest is now.
          yield {
            id: 6,
            v: 1,
            type: 'session_update',
            _meta: { serverTimestamp: liveBatchStartMs },
            data: {
              sessionId: 'sess-tel',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'live-' },
              },
            },
          };
          yield {
            id: 7,
            v: 1,
            type: 'session_update',
            _meta: { serverTimestamp: Date.now() },
            data: {
              sessionId: 'sess-tel',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'batch' },
              },
            },
          };
        },
      }),
    });

    const res = await fetch(`${baseUrl}/session/sess-tel/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': '1',
      },
    });
    expect(res.status).toBe(200);
    const wireFrames = parseSseFramesFromText(await res.text());
    // 1 coalesced replay frame + 1 replay_complete + 1 coalesced live frame = 3 frames.
    expect(wireFrames).toHaveLength(3);
    expect(wireFrames[0]!.id).toBe('5');
    expect(extractText(wireFrames[0]!.data)).toBe('r2r3r4r5');
    expect(wireFrames[1]!.event).toBe('replay_complete');
    expect(wireFrames[2]!.id).toBe('7');
    expect(extractText(wireFrames[2]!.data)).toBe('live-batch');

    const closedCall = vi
      .mocked(daemonLog.info)
      .mock.calls.find(([message]) => message === 'SSE stream closed');
    expect(closedCall).toBeDefined();
    const closedMeta = closedCall![1] as {
      closeReason: string;
      eventFramesWriteSettled: number;
      lastEventIdWritten: number;
      maxLivePublishToWriteSettledMs: number;
    };
    expect(closedMeta.closeReason).toBe('source_complete');
    expect(closedMeta.eventFramesWriteSettled).toBe(3);
    expect(closedMeta.lastEventIdWritten).toBe(7);
    // Replay timestamps (1) did not pollute lag (< 10_000ms), yet earliest live
    // delta lag (~80ms) was preserved instead of masked by the batch tail timestamp.
    expect(closedMeta.maxLivePublishToWriteSettledMs).toBeGreaterThanOrEqual(
      70,
    );
    expect(closedMeta.maxLivePublishToWriteSettledMs).toBeLessThan(10_000);
  });

  it('attributes socket_error cleanly when a background timer flush throws on res.write', async () => {
    const daemonLog = makeFakeDaemonLog();
    const bus = new EventBus(256, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([['sess-err', bus]]),
      daemonLog,
      sseCoalesceWindowMs: 15,
    });

    const beforeActive = getActiveSseCount();
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => boolean;
    let threw = false;
    vi.spyOn(http.ServerResponse.prototype, 'write').mockImplementation(
      function (
        this: ServerResponse,
        chunk: string | Uint8Array,
        encodingOrCb?: unknown,
        cb?: unknown,
      ): boolean {
        const text = typeof chunk === 'string' ? chunk : chunk.toString();
        if (!threw && text.includes('boom-delta')) {
          threw = true;
          throw new Error('EPIPE on background timer flush');
        }
        return typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      },
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const res = await fetch(`${baseUrl}/session/sess-err/events`, {
        headers: { Accept: 'text/event-stream' },
      });
      expect(res.status).toBe(200);
      expect(getActiveSseCount()).toBe(beforeActive + 1);
      publishTextDelta(bus, 'sess-err', 'p-err', 'boom-delta');

      // Drain response to completion after the background timer throws and closes.
      await res.text().catch(() => '');
      await vi.waitFor(() => {
        expect(threw).toBe(true);
        expect(getActiveSseCount()).toBe(beforeActive);
      });

      const closedCall = vi
        .mocked(daemonLog.info)
        .mock.calls.find(([message]) => message === 'SSE stream closed');
      expect(closedCall?.[1]).toEqual(
        expect.objectContaining({ closeReason: 'socket_error' }),
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      bus.close();
    }
  });

  it('coalesces interleaved multi-session bursts on /events/multiplex without cross-session or thought/text contamination', async () => {
    const busA = new EventBus(2_000, 16);
    const busB = new EventBus(2_000, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([
        ['sess-A', busA],
        ['sess-B', busB],
      ]),
      sseCoalesceWindowMs: 15,
    });

    const mux = await openMuxStream(baseUrl);
    await mux.subscribe('sub-A', 'sess-A');
    await mux.subscribe('sub-B', 'sess-B');

    const expectedAThought: string[] = [];
    const expectedAMessage: string[] = [];
    const expectedBMessage: string[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const th = `thA${i}.`;
      expectedAThought.push(th);
      publishTextDelta(busA, 'sess-A', 'pA', th, 'agent_thought_chunk');
      const mb = `mB${i}.`;
      expectedBMessage.push(mb);
      publishTextDelta(busB, 'sess-B', 'pB', mb, 'agent_message_chunk');
    }
    for (let i = 1; i <= 30; i += 1) {
      const ma = `mA${i}.`;
      expectedAMessage.push(ma);
      publishTextDelta(busA, 'sess-A', 'pA', ma, 'agent_message_chunk');
    }
    busA.close();
    busB.close();

    const deadline = Date.now() + 3_000;
    while (
      mux.received.filter((f) => f['type'] === 'mux_subscription_closed')
        .length < 2 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const muxEvents = mux.received.filter((f) => f['type'] === 'mux_event');
    const aEvents = muxEvents.filter((f) => f['sessionId'] === 'sess-A');
    const bEvents = muxEvents.filter((f) => f['sessionId'] === 'sess-B');

    expect(aEvents.length).toBeLessThanOrEqual(6);
    expect(bEvents.length).toBeLessThanOrEqual(4);

    const joinKind = (
      frames: Array<Record<string, unknown>>,
      kind: 'agent_thought_chunk' | 'agent_message_chunk',
    ) =>
      frames
        .filter(
          (f) =>
            extractSessionUpdate(f['event'] as Record<string, unknown>) ===
            kind,
        )
        .map((f) => extractText(f['event'] as Record<string, unknown>))
        .join('');

    expect(joinKind(aEvents, 'agent_thought_chunk')).toBe(
      expectedAThought.join(''),
    );
    expect(joinKind(aEvents, 'agent_message_chunk')).toBe(
      expectedAMessage.join(''),
    );
    expect(joinKind(bEvents, 'agent_message_chunk')).toBe(
      expectedBMessage.join(''),
    );
    expect((aEvents[aEvents.length - 1]!['event'] as { id?: number }).id).toBe(
      60,
    );
    expect((bEvents[bEvents.length - 1]!['event'] as { id?: number }).id).toBe(
      30,
    );

    const sumCoalescedCounts = (frames: Array<Record<string, unknown>>) =>
      frames.reduce((sum, frame) => {
        const meta = (
          frame['event'] as {
            _meta?: { firstEventId?: number; coalescedCount?: number };
            id?: number;
          }
        )._meta;
        if (meta?.coalescedCount !== undefined) {
          const id = (frame['event'] as { id?: number }).id!;
          expect(meta.coalescedCount).toBeGreaterThanOrEqual(2);
          expect(meta.firstEventId).toBe(id - meta.coalescedCount + 1);
          return sum + meta.coalescedCount;
        }
        return sum + 1;
      }, 0);

    expect(
      bEvents.some(
        (f) =>
          (f['event'] as { _meta?: { coalescedCount?: number } })._meta
            ?.coalescedCount !== undefined,
      ),
    ).toBe(true);
    expect(sumCoalescedCounts(aEvents)).toBe(60);
    expect(sumCoalescedCounts(bEvents)).toBe(30);
  });

  it('preserves _meta.firstEventId/coalescedCount and reconciles replay_complete.replayedCount on /events/multiplex replay', async () => {
    const bus = new EventBus(128, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([['sess-mux-replay', bus]]),
      sseCoalesceWindowMs: 15,
    });

    for (const chunk of ['one-', 'two-', 'three-', 'four-', 'five']) {
      publishTextDelta(bus, 'sess-mux-replay', 'p-replay', chunk);
    }

    const mux = await openMuxStream(baseUrl);
    await mux.subscribe('sub-replay', 'sess-mux-replay', { lastEventId: 1 });
    bus.close();

    await vi.waitFor(() => {
      expect(
        mux.received.some((f) => f['type'] === 'mux_subscription_closed'),
      ).toBe(true);
    });

    const muxEvents = mux.received.filter(
      (f) => f['type'] === 'mux_event' && f['subscriptionId'] === 'sub-replay',
    );
    const replayComplete = muxEvents.find(
      (f) => (f['event'] as { type?: string }).type === 'replay_complete',
    );
    expect(replayComplete).toBeDefined();
    const replayedCount = (
      replayComplete!['event'] as { data?: { replayedCount?: number } }
    ).data?.replayedCount;
    expect(replayedCount).toBe(4);

    const deltaEvents = muxEvents.filter(
      (f) => (f['event'] as { type?: string }).type === 'session_update',
    );
    expect(deltaEvents).toHaveLength(1);
    const coalesced = deltaEvents[0]!['event'] as {
      id?: number;
      _meta?: { firstEventId?: number; coalescedCount?: number };
    };
    expect(coalesced.id).toBe(5);
    expect(coalesced._meta?.firstEventId).toBe(2);
    expect(coalesced._meta?.coalescedCount).toBe(4);
    expect(extractText(coalesced)).toBe('two-three-four-five');

    const accountedReplayedEvents = deltaEvents.reduce((sum, f) => {
      const count =
        (f['event'] as { _meta?: { coalescedCount?: number } })._meta
          ?.coalescedCount ?? 1;
      return sum + count;
    }, 0);
    expect(accountedReplayedEvents).toBe(replayedCount);
  });

  it('drops pending deltas on multiplex DELETE and suppresses queued ghost frames under shared drain backpressure', async () => {
    const busA = new EventBus(512, 16);
    const busB = new EventBus(512, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([
        ['sess-A', busA],
        ['sess-B', busB],
      ]),
      sseCoalesceWindowMs: 60,
    });

    const mux = await openMuxStream(baseUrl);
    await mux.subscribe('sub-A', 'sess-A');
    await mux.subscribe('sub-B', 'sess-B');

    // Part 1: Emit one leading-edge delta on sub-A so subsequent deltas enter the
    // active 60ms coalescing window, then DELETE before the window expires -> zero ghost frames.
    publishTextDelta(busA, 'sess-A', 'pA', 'warmup-A');
    await vi.waitFor(() => {
      expect(
        mux.received.some(
          (f) => f['type'] === 'mux_event' && f['subscriptionId'] === 'sub-A',
        ),
      ).toBe(true);
    });
    for (let i = 1; i <= 5; i += 1) {
      publishTextDelta(busA, 'sess-A', 'pA', `ghost-${i}-`);
    }
    await new Promise((r) => setTimeout(r, 10));
    const delA = await mux.unsubscribe('sub-A');
    expect(delA.removed).toBe(true);

    // Wait past the 60ms coalescing window while verifying sub-B still delivers normally.
    publishTextDelta(busB, 'sess-B', 'pB', 'alive-B-1');
    publishTextDelta(busB, 'sess-B', 'pB', '+2');
    await new Promise((r) => setTimeout(r, 120));

    const ghostFrames = mux.received.filter(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-A' &&
        extractText(f['event'] as Record<string, unknown>).includes('ghost-'),
    );
    expect(ghostFrames).toHaveLength(0);

    const bFrames = mux.received.filter(
      (f) => f['type'] === 'mux_event' && f['subscriptionId'] === 'sub-B',
    );
    expect(
      bFrames
        .map((f) => extractText(f['event'] as Record<string, unknown>))
        .join(''),
    ).toBe('alive-B-1+2');

    // Part 2: Re-subscribe sub-A2 and simulate drain backpressure held by sub-B while
    // sub-A2's coalescer timer fires and queues a merged delta onto writeChain;
    // DELETE sub-A2 before drain releases must suppress that queued ghost frame.
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => boolean;
    let releaseDrain: (() => void) | undefined;
    const writtenSubA2Chunks: string[] = [];
    vi.spyOn(http.ServerResponse.prototype, 'write').mockImplementation(
      function (
        this: ServerResponse,
        chunk: string | Uint8Array,
        encodingOrCb?: unknown,
        cb?: unknown,
      ): boolean {
        const text = typeof chunk === 'string' ? chunk : chunk.toString();
        if (text.includes('"subscriptionId":"sub-A2"')) {
          writtenSubA2Chunks.push(text);
        }
        const ok =
          typeof encodingOrCb === 'function'
            ? originalWrite.call(this, chunk, encodingOrCb)
            : originalWrite.call(this, chunk, encodingOrCb, cb);
        if (!releaseDrain && text.includes('stall-trigger-B')) {
          releaseDrain = () => {
            this.emit('drain');
          };
          return false;
        }
        return ok;
      },
    );

    await mux.subscribe('sub-A2', 'sess-A');
    // Trigger immediate boundary flush on sub-B to hold the shared writeChain in pending drain.
    busB.publish({
      type: 'session_update',
      promptId: 'pB',
      data: {
        sessionId: 'sess-B',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-stall',
          title: 'stall-trigger-B',
        },
      },
    });
    await vi.waitFor(() => {
      expect(releaseDrain).toBeDefined();
    });

    // Publish coalesced text deltas on sub-A2 and wait past the 60ms window so its
    // background timer fires and queues the coalesced mux_event behind writeChain.
    publishTextDelta(busA, 'sess-A', 'pA', 'queued-delta-1-');
    publishTextDelta(busA, 'sess-A', 'pA', 'queued-delta-2');
    await new Promise((r) => setTimeout(r, 95));

    // DELETE sub-A2 before drain releases -> queued writeChain entry must be aborted.
    const delA2 = await mux.unsubscribe('sub-A2');
    expect(delA2.removed).toBe(true);

    // Release the physical stream drain and send a follow-up frame on sub-B to prove
    // writeChain resumes cleanly while sub-A2 wrote zero ghost frames.
    releaseDrain!();
    publishTextDelta(busB, 'sess-B', 'pB', '-post-drain');
    await vi.waitFor(
      () => {
        const textB = mux.received
          .filter(
            (f) =>
              f['type'] === 'mux_event' &&
              f['subscriptionId'] === 'sub-B' &&
              extractSessionUpdate(f['event'] as Record<string, unknown>) ===
                'agent_message_chunk',
          )
          .map((f) => extractText(f['event'] as Record<string, unknown>))
          .join('');
        expect(textB).toBe('alive-B-1+2-post-drain');
      },
      { timeout: 2_000 },
    );
    expect(writtenSubA2Chunks).toEqual([]);

    busA.close();
    busB.close();
  });

  it('serializes physical stream writes across two active sessions under backpressure and cleans occupancy on disconnect', async () => {
    const busA = new EventBus(1_000, 16);
    const busB = new EventBus(1_000, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([
        ['sess-A', busA],
        ['sess-B', busB],
      ]),
      sseCoalesceWindowMs: 12,
    });

    const beforeActive = getActiveSseCount();
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => boolean;
    let activeWriteCount = 0;
    let maxOverlappingDrains = 0;
    let backpressureInjected = 0;
    const writtenMuxChunks: string[] = [];

    vi.spyOn(http.ServerResponse.prototype, 'write').mockImplementation(
      function (
        this: ServerResponse,
        chunk: string | Uint8Array,
        encodingOrCb?: unknown,
        cb?: unknown,
      ): boolean {
        const text = typeof chunk === 'string' ? chunk : chunk.toString();
        const isMuxEvent = text.includes('"type":"mux_event"');
        const ok =
          typeof encodingOrCb === 'function'
            ? originalWrite.call(this, chunk, encodingOrCb)
            : originalWrite.call(this, chunk, encodingOrCb, cb);
        if (isMuxEvent) {
          writtenMuxChunks.push(text);
          activeWriteCount += 1;
          maxOverlappingDrains = Math.max(
            maxOverlappingDrains,
            activeWriteCount,
          );
          if (backpressureInjected < 3) {
            backpressureInjected += 1;
            setTimeout(() => {
              activeWriteCount -= 1;
              this.emit('drain');
            }, 15);
            return false;
          }
          activeWriteCount -= 1;
        }
        return ok;
      },
    );

    const mux = await openMuxStream(baseUrl);
    expect(getActiveSseCount()).toBe(beforeActive + 1);
    await mux.subscribe('sub-A', 'sess-A');
    await mux.subscribe('sub-B', 'sess-B');

    const expectedA: string[] = [];
    const expectedB: string[] = [];
    for (let i = 1; i <= 40; i += 1) {
      expectedA.push(`a${i},`);
      expectedB.push(`b${i},`);
      publishTextDelta(busA, 'sess-A', 'pA', `a${i},`);
      publishTextDelta(busB, 'sess-B', 'pB', `b${i},`);
    }
    // Emit boundary frames so both sessions flush through the shared backpressured writeChain.
    busA.publish({
      type: 'session_update',
      promptId: 'pA',
      data: {
        sessionId: 'sess-A',
        update: { sessionUpdate: 'tool_call', toolCallId: 'a-end', title: 'A' },
      },
    });
    busB.publish({
      type: 'session_update',
      promptId: 'pB',
      data: {
        sessionId: 'sess-B',
        update: { sessionUpdate: 'tool_call', toolCallId: 'b-end', title: 'B' },
      },
    });

    await vi.waitFor(
      () => {
        const events = mux.received.filter((f) => f['type'] === 'mux_event');
        expect(
          events.some(
            (f) =>
              extractSessionUpdate(f['event'] as Record<string, unknown>) ===
                'tool_call' && f['sessionId'] === 'sess-A',
          ),
        ).toBe(true);
        expect(
          events.some(
            (f) =>
              extractSessionUpdate(f['event'] as Record<string, unknown>) ===
                'tool_call' && f['sessionId'] === 'sess-B',
          ),
        ).toBe(true);
      },
      { timeout: 3_000 },
    );

    expect(backpressureInjected).toBeGreaterThanOrEqual(2);
    // Shared physical writeChain must keep every drained write strictly single-flight.
    expect(maxOverlappingDrains).toBe(1);
    for (const chunk of writtenMuxChunks) {
      expect(chunk.startsWith('data: ')).toBe(true);
      expect(chunk.endsWith('\n\n')).toBe(true);
      expect(() => JSON.parse(chunk.slice(6).trim())).not.toThrow();
    }

    const events = mux.received.filter((f) => f['type'] === 'mux_event');
    const textA = events
      .filter(
        (f) =>
          f['sessionId'] === 'sess-A' &&
          extractSessionUpdate(f['event'] as Record<string, unknown>) ===
            'agent_message_chunk',
      )
      .map((f) => extractText(f['event'] as Record<string, unknown>))
      .join('');
    const textB = events
      .filter(
        (f) =>
          f['sessionId'] === 'sess-B' &&
          extractSessionUpdate(f['event'] as Record<string, unknown>) ===
            'agent_message_chunk',
      )
      .map((f) => extractText(f['event'] as Record<string, unknown>))
      .join('');
    expect(textA).toBe(expectedA.join(''));
    expect(textB).toBe(expectedB.join(''));

    // Disconnect client while new deltas are buffered -> occupancy drops cleanly without lingering writes.
    publishTextDelta(busA, 'sess-A', 'pA', 'tail-before-disconnect');
    mux.controller.abort();
    await mux.reader.cancel().catch(() => {});
    await mux.pump.catch(() => {});
    await vi.waitFor(() => {
      expect(getActiveSseCount()).toBe(beforeActive);
    });
    busA.close();
    busB.close();
  });

  it('reconciles coalesced replay range and count against replay_complete.replayedCount and splits non-contiguous gaps', async () => {
    const bus = new EventBus(256, 16);
    const { baseUrl } = await startRouteServer({
      sessions: new Map([['sess-replay', bus]]),
      sseCoalesceWindowMs: 25,
    });

    publishTextDelta(bus, 'sess-replay', 'p-1', '首'); // id 1
    publishTextDelta(bus, 'sess-replay', 'p-1', '甲'); // id 2
    publishTextDelta(bus, 'sess-replay', 'p-1', '乙'); // id 3
    publishTextDelta(bus, 'sess-replay', 'p-1', '丙'); // id 4
    publishTextDelta(bus, 'sess-replay', 'p-1', '丁'); // id 5

    const res = await fetch(`${baseUrl}/session/sess-replay/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': '1',
        'X-Qwen-Event-Epoch': bus.epoch,
      },
    });
    expect(res.status).toBe(200);
    bus.close();
    const wireFrames = parseSseFramesFromText(await res.text());
    const deltaFrames = wireFrames.filter(
      (item) => extractSessionUpdate(item.data) === 'agent_message_chunk',
    );
    const replayComplete = wireFrames.find(
      (item) => item.event === 'replay_complete',
    );
    expect(deltaFrames).toHaveLength(1);
    expect(deltaFrames[0]!.id).toBe('5');
    expect(extractText(deltaFrames[0]!.data)).toBe('甲乙丙丁');
    const meta = deltaFrames[0]!.data['_meta'] as Record<string, unknown>;
    expect(meta['firstEventId']).toBe(2);
    expect(meta['coalescedCount']).toBe(4);
    expect(replayComplete).toBeDefined();
    const replayData = replayComplete!.data['data'] as {
      replayedCount: number;
      lastReplayedEventId: number;
    };
    expect(replayData.lastReplayedEventId).toBe(5);
    expect(replayData.replayedCount).toBe(4);
    const accountedSourceEvents = deltaFrames.reduce((sum, frame) => {
      const frameMeta = frame.data['_meta'] as
        | Record<string, unknown>
        | undefined;
      const count =
        typeof frameMeta?.['coalescedCount'] === 'number'
          ? frameMeta['coalescedCount']
          : 1;
      return sum + count;
    }, 0);
    expect(accountedSourceEvents).toBe(replayData.replayedCount);

    // Non-contiguous source IDs (2, 4, 5) must NOT coalesce across the gap at 3.
    const { baseUrl: gapBaseUrl } = await startRouteServer({
      sseCoalesceWindowMs: 25,
      customSubscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const [id, text] of [
            [2, '甲'],
            [4, '丙'],
            [5, '丁'],
          ] as const) {
            yield {
              id,
              v: 1,
              type: 'session_update',
              _meta: { serverTimestamp: 1 },
              data: {
                sessionId: 'sess-gap',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text },
                },
              },
            };
          }
          yield {
            v: 1,
            type: 'replay_complete',
            _meta: { serverTimestamp: 1 },
            data: { replayedCount: 3, lastReplayedEventId: 5 },
          };
        },
      }),
    });

    const gapRes = await fetch(`${gapBaseUrl}/session/sess-gap/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': '1',
      },
    });
    expect(gapRes.status).toBe(200);
    const gapFrames = parseSseFramesFromText(await gapRes.text()).filter(
      (item) => extractSessionUpdate(item.data) === 'agent_message_chunk',
    );
    expect(gapFrames).toHaveLength(2);
    expect(gapFrames[0]!.id).toBe('2');
    expect(extractText(gapFrames[0]!.data)).toBe('甲');
    expect(
      (gapFrames[0]!.data['_meta'] as Record<string, unknown>)['firstEventId'],
    ).toBeUndefined();
    expect(
      (gapFrames[0]!.data['_meta'] as Record<string, unknown>)[
        'coalescedCount'
      ],
    ).toBeUndefined();
    expect(gapFrames[1]!.id).toBe('5');
    expect(extractText(gapFrames[1]!.data)).toBe('丙丁');
    expect(
      (gapFrames[1]!.data['_meta'] as Record<string, unknown>)['firstEventId'],
    ).toBe(4);
    expect(
      (gapFrames[1]!.data['_meta'] as Record<string, unknown>)[
        'coalescedCount'
      ],
    ).toBe(2);
  });
});
