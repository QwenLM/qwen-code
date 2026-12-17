/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, type BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  DEFAULT_SSE_COALESCE_MAX_BYTES,
  DEFAULT_SSE_COALESCE_WINDOW_MS,
  QWEN_SERVE_SSE_COALESCE_MS_ENV,
  canCoalesceDeltaEvents,
  createSseDeltaCoalescer,
  mergeCoalescedDeltaEvents,
  resolveSseCoalesceWindowMs,
} from './sse-delta-coalescer.js';
import { registerSseEventsRoutes } from './sse-events.js';
import { MUX_STREAM_TOKEN_HEADER } from './sse-events-multiplex.js';

function makeDeltaEvent(opts: {
  id?: number;
  sessionId?: string;
  promptId?: string;
  originatorClientId?: string;
  sessionUpdate?: 'agent_message_chunk' | 'agent_thought_chunk';
  text: string;
  serverTimestamp?: number;
  extraEnvelopeMeta?: Record<string, unknown>;
  updateMeta?: Record<string, unknown>;
  extraContent?: Record<string, unknown>;
  extraData?: Record<string, unknown>;
}): BridgeEvent {
  const meta: Record<string, unknown> = {
    ...(opts.extraEnvelopeMeta ?? {}),
    ...(opts.serverTimestamp !== undefined
      ? { serverTimestamp: opts.serverTimestamp }
      : {}),
  };
  return {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    v: 1,
    type: 'session_update',
    ...(opts.promptId !== undefined ? { promptId: opts.promptId } : {}),
    ...(opts.originatorClientId !== undefined
      ? { originatorClientId: opts.originatorClientId }
      : {}),
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    data: {
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts.extraData ?? {}),
      update: {
        sessionUpdate: opts.sessionUpdate ?? 'agent_message_chunk',
        content: {
          type: 'text',
          text: opts.text,
          ...(opts.extraContent ?? {}),
        },
        ...(opts.updateMeta !== undefined ? { _meta: opts.updateMeta } : {}),
      },
    },
  };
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

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

describe('sse-delta-coalescer unit contract', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves coalescing window from explicit override or QWEN_SERVE_SSE_COALESCE_MS', () => {
    expect(resolveSseCoalesceWindowMs(undefined, {})).toBe(
      DEFAULT_SSE_COALESCE_WINDOW_MS,
    );
    expect(
      resolveSseCoalesceWindowMs(undefined, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '0',
      }),
    ).toBe(0);
    expect(
      resolveSseCoalesceWindowMs(undefined, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '25',
      }),
    ).toBe(25);
    expect(
      resolveSseCoalesceWindowMs(undefined, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: 'invalid',
      }),
    ).toBe(DEFAULT_SSE_COALESCE_WINDOW_MS);
    expect(
      resolveSseCoalesceWindowMs(undefined, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '-5',
      }),
    ).toBe(DEFAULT_SSE_COALESCE_WINDOW_MS);
    expect(
      resolveSseCoalesceWindowMs(0, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '25',
      }),
    ).toBe(0);
    expect(
      resolveSseCoalesceWindowMs(15, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '0',
      }),
    ).toBe(15);
  });

  it('coalesces 1,000 consecutive single-token deltas within a short window with >= 70% frame reduction and byte-exact text', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: DEFAULT_SSE_COALESCE_WINDOW_MS,
      maxCoalescedBytes: DEFAULT_SSE_COALESCE_MAX_BYTES,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    const tokens: string[] = [];
    for (let i = 1; i <= 1_000; i += 1) {
      const token = i % 10 === 0 ? `词${i}` : `t${i % 10}`;
      tokens.push(token);
      await coalescer.push(
        makeDeltaEvent({
          id: i,
          sessionId: 'sess-burst',
          promptId: 'prompt-1',
          originatorClientId: 'client-1',
          text: token,
          serverTimestamp: 1_700_000_000_000 + i,
        }),
      );
    }

    await vi.advanceTimersByTimeAsync(DEFAULT_SSE_COALESCE_WINDOW_MS);
    await coalescer.flush();

    const reductionRatio = 1 - emitted.length / 1_000;
    expect(reductionRatio).toBeGreaterThanOrEqual(0.7);
    expect(emitted.length).toBeLessThanOrEqual(2);
    expect(emitted.map(extractText).join('')).toBe(tokens.join(''));
    expect(emitted[emitted.length - 1]!.id).toBe(1_000);
    expect(emitted[emitted.length - 1]!._meta?.['serverTimestamp']).toBe(
      1_700_000_001_000,
    );
    expect(coalescer.hasPendingTimer()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves Last-Event-ID equal to the final event id and latest serverTimestamp in a batch', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    await coalescer.push(
      makeDeltaEvent({
        id: 10,
        sessionId: 's1',
        text: 'Hel',
        serverTimestamp: 1_000,
      }),
    );
    await coalescer.push(
      makeDeltaEvent({
        id: 11,
        sessionId: 's1',
        text: 'lo ',
        serverTimestamp: 1_005,
      }),
    );
    await coalescer.push(
      makeDeltaEvent({
        id: 12,
        sessionId: 's1',
        text: 'world',
        serverTimestamp: 1_011,
      }),
    );

    expect(emitted).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(12);
    await coalescer.flush();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.id).toBe(12);
    expect(emitted[0]!._meta?.['serverTimestamp']).toBe(1_011);
    expect(extractText(emitted[0]!)).toBe('Hello world');
  });

  it('flushes immediately (0ms) on non-delta boundary events and preserves strict ordering', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    const boundaries: BridgeEvent[] = [
      {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Read file',
          },
        },
      },
      {
        id: 6,
        v: 1,
        type: 'permission_request',
        data: { requestId: 'perm-1' },
      },
      {
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow' },
      },
    ];

    await coalescer.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'A' }));
    await coalescer.push(makeDeltaEvent({ id: 2, sessionId: 's1', text: 'B' }));
    // Still buffered before boundary event.
    expect(emitted).toHaveLength(0);

    // Boundary 1: tool_call flushes A+B then emits tool_call at 0ms.
    await coalescer.push(boundaries[0]!);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.id).toBe(2);
    expect(extractText(emitted[0]!)).toBe('AB');
    expect(emitted[1]).toBe(boundaries[0]);
    expect(coalescer.hasPendingTimer()).toBe(false);

    // Next delta segment followed by permission_request.
    await coalescer.push(makeDeltaEvent({ id: 4, sessionId: 's1', text: 'C' }));
    await coalescer.push(makeDeltaEvent({ id: 5, sessionId: 's1', text: 'D' }));
    await coalescer.push(boundaries[1]!);
    expect(emitted).toHaveLength(4);
    expect(emitted[2]!.id).toBe(5);
    expect(extractText(emitted[2]!)).toBe('CD');
    expect(emitted[3]).toBe(boundaries[1]);

    // Next delta followed by synthetic terminal client_evicted (no id).
    await coalescer.push(makeDeltaEvent({ id: 7, sessionId: 's1', text: 'E' }));
    await coalescer.push(boundaries[2]!);
    expect(emitted).toHaveLength(6);
    expect(emitted[4]!.id).toBe(7);
    expect(extractText(emitted[4]!)).toBe('E');
    expect(emitted[5]).toBe(boundaries[2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never mutates source BridgeEvent objects shared by EventBus or replay ring', async () => {
    const first = deepFreeze(
      makeDeltaEvent({
        id: 1,
        sessionId: 's1',
        promptId: 'p1',
        originatorClientId: 'c1',
        text: 'foo',
        serverTimestamp: 100,
        extraEnvelopeMeta: { traceId: 'tr-1' },
        extraContent: { annotations: [{ audience: ['user'] }] },
      }),
    );
    const second = deepFreeze(
      makeDeltaEvent({
        id: 2,
        sessionId: 's1',
        promptId: 'p1',
        originatorClientId: 'c1',
        text: 'bar',
        serverTimestamp: 200,
        extraEnvelopeMeta: { traceId: 'tr-1' },
        extraContent: { annotations: [{ audience: ['user'] }] },
      }),
    );

    const firstSnapshot = structuredClone(first);
    const secondSnapshot = structuredClone(second);

    const merged = mergeCoalescedDeltaEvents(first, second);
    expect(merged).not.toBe(first);
    expect(merged).not.toBe(second);
    expect(merged.id).toBe(2);
    expect(merged._meta).toEqual({ traceId: 'tr-1', serverTimestamp: 200 });
    expect(extractText(merged)).toBe('foobar');
    expect(
      (merged.data as { update: { content: Record<string, unknown> } }).update
        .content['annotations'],
    ).toEqual([{ audience: ['user'] }]);

    // Source frozen objects remain untouched.
    expect(first).toEqual(firstSnapshot);
    expect(second).toEqual(secondSnapshot);

    // Same guarantee through createSseDeltaCoalescer.
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });
    await coalescer.push(first);
    await coalescer.push(second);
    await coalescer.flush();

    expect(emitted).toHaveLength(1);
    expect(extractText(emitted[0]!)).toBe('foobar');
    expect(first).toEqual(firstSnapshot);
    expect(second).toEqual(secondSnapshot);
  });

  it('never coalesces across different sessionId, promptId, originatorClientId, chunk type, content extras, or metadata', () => {
    const baseOpts = {
      id: 1,
      sessionId: 'sess-1',
      promptId: 'prompt-1',
      originatorClientId: 'client-1',
      sessionUpdate: 'agent_message_chunk' as const,
      text: 'a',
      serverTimestamp: 100,
    };
    const base = makeDeltaEvent(baseOpts);

    expect(
      canCoalesceDeltaEvents(
        base,
        makeDeltaEvent({ ...baseOpts, id: 2, text: 'b', serverTimestamp: 200 }),
      ),
    ).toBe(true);

    const incompatibleOverrides: Array<Parameters<typeof makeDeltaEvent>[0]> = [
      { ...baseOpts, id: 2, sessionId: 'sess-2', text: 'b' },
      { ...baseOpts, id: 2, promptId: 'prompt-2', text: 'b' },
      { ...baseOpts, id: 2, originatorClientId: 'client-2', text: 'b' },
      { ...baseOpts, id: 2, sessionUpdate: 'agent_thought_chunk', text: 'b' },
      {
        ...baseOpts,
        id: 2,
        text: 'b',
        extraContent: { annotations: [{ priority: 1 }] },
      },
      { ...baseOpts, id: 2, text: 'b', extraEnvelopeMeta: { source: 'other' } },
      {
        ...baseOpts,
        id: 2,
        text: 'b',
        updateMeta: { parentToolCallId: 'sub-1' },
      },
    ];
    for (const override of incompatibleOverrides) {
      expect(canCoalesceDeltaEvents(base, makeDeltaEvent(override))).toBe(
        false,
      );
    }

    // Discrete / usage-bearing frames must never be coalesced even if identical.
    const usageOpts = {
      sessionId: 'sess-1',
      text: '',
      updateMeta: { usage: { inputTokens: 10, outputTokens: 5 } },
    };
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({ ...usageOpts, id: 1 }),
        makeDeltaEvent({ ...usageOpts, id: 2 }),
      ),
    ).toBe(false);

    const discreteOpts = {
      sessionId: 'sess-1',
      text: 'notice',
      updateMeta: { qwenDiscreteMessage: true },
    };
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({ ...discreteOpts, id: 1 }),
        makeDeltaEvent({ ...discreteOpts, id: 2 }),
      ),
    ).toBe(false);
  });

  it('flushes immediately when maxCoalescedBytes is reached and respects UTF-8 byte lengths', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 50,
      maxCoalescedBytes: 10,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    // '你好' is 6 UTF-8 bytes; pushing twice exceeds 10 bytes, so first flushes at 0ms.
    await coalescer.push(
      makeDeltaEvent({ id: 1, sessionId: 's1', text: '你好' }),
    );
    expect(emitted).toHaveLength(0);

    await coalescer.push(
      makeDeltaEvent({ id: 2, sessionId: 's1', text: '世界' }),
    );
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.id).toBe(1);
    expect(extractText(emitted[0]!)).toBe('你好');

    // Adding '1234' (4 bytes) reaches 6 + 4 = 10 bytes exact cap -> immediate flush.
    await coalescer.push(
      makeDeltaEvent({ id: 3, sessionId: 's1', text: '1234' }),
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.id).toBe(3);
    expect(extractText(emitted[1]!)).toBe('世界1234');
    expect(coalescer.hasPendingTimer()).toBe(false);

    // A single event already >= maxCoalescedBytes passes through immediately without arming a timer.
    await coalescer.push(
      makeDeltaEvent({ id: 4, sessionId: 's1', text: '0123456789AB' }),
    );
    expect(emitted).toHaveLength(3);
    expect(emitted[2]!.id).toBe(4);
    expect(extractText(emitted[2]!)).toBe('0123456789AB');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes through every frame immediately when windowMs is 0', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 0,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    await coalescer.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'a' }));
    await coalescer.push(makeDeltaEvent({ id: 2, sessionId: 's1', text: 'b' }));
    expect(emitted).toHaveLength(2);
    expect(emitted.map(extractText)).toEqual(['a', 'b']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears armed timers on dispose without emitting stale buffered data', async () => {
    vi.useFakeTimers();
    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });

    await coalescer.push(
      makeDeltaEvent({ id: 1, sessionId: 's1', text: 'pending' }),
    );
    expect(coalescer.hasPendingTimer()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    coalescer.dispose();
    expect(coalescer.hasPendingTimer()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(emitted).toHaveLength(0);
    expect(
      await coalescer.push(
        makeDeltaEvent({ id: 2, sessionId: 's1', text: 'ignored' }),
      ),
    ).toBe('closed');
  });

  it('surfaces background timer flush errors via onBackgroundError and once on flush', async () => {
    vi.useFakeTimers();
    const onBackgroundError = vi.fn();
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async () => {
        throw new Error('socket EPIPE');
      },
      onBackgroundError,
    });

    await coalescer.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'x' }));
    await vi.advanceTimersByTimeAsync(12);

    expect(onBackgroundError).toHaveBeenCalledTimes(1);
    await expect(coalescer.flush()).rejects.toThrow('socket EPIPE');
    // Error is consumed once and does not re-throw on subsequent flush.
    await expect(coalescer.flush()).resolves.toBe('closed');
  });

  it('clears the newly armed timer immediately when a boundary-triggered prior flush rejects', async () => {
    vi.useFakeTimers();
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async () => {
        throw new Error('write failed');
      },
    });

    await coalescer.push(
      makeDeltaEvent({
        id: 1,
        sessionId: 'sess-1',
        sessionUpdate: 'agent_message_chunk',
        text: 'a',
      }),
    );
    await expect(
      coalescer.push(
        makeDeltaEvent({
          id: 2,
          sessionId: 'sess-2',
          sessionUpdate: 'agent_message_chunk',
          text: 'b',
        }),
      ),
    ).rejects.toThrow('write failed');

    expect(coalescer.hasPendingTimer()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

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

describe('SSE routes adjacent delta coalescing integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startRouteServer(opts: {
    sessions: Map<string, EventBus>;
    sseCoalesceWindowMs?: number;
    sseCoalesceMaxBytes?: number;
  }) {
    const runtime = {
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      sessionRuntimeBaseDir: '/work/primary',
      primary: true,
      trusted: true,
      bridge: {
        hasSession: (id: string) => opts.sessions.has(id),
        getSessionSummary: (id: string) => {
          if (!opts.sessions.has(id)) throw new SessionNotFoundError(id);
          return { sessionId: id };
        },
        getSessionEventEpoch: (id: string) => {
          const bus = opts.sessions.get(id);
          if (!bus) throw new SessionNotFoundError(id);
          return bus.epoch;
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
          const bus = opts.sessions.get(id);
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

    // Reconnect with Last-Event-ID = 101 and publish event 102 -> no duplicate or lost text.
    publishTextDelta(bus, 'sess-1', 'p-1', 'after-resume');

    const resumeRes = await fetch(`${baseUrl}/session/sess-1/events`, {
      headers: {
        Accept: 'text/event-stream',
        'Last-Event-ID': lastId,
        'X-Qwen-Event-Epoch': epoch,
      },
    });
    expect(resumeRes.status).toBe(200);
    // Close the bus after the resumed subscriber has attached so replay drains cleanly.
    bus.close();
    const resumeFrames = parseSseFramesFromText(await resumeRes.text());
    const resumedDeltas = resumeFrames.filter(
      (item) => extractSessionUpdate(item.data) === 'agent_message_chunk',
    );
    expect(resumedDeltas).toHaveLength(1);
    expect(resumedDeltas[0]!.id).toBe('102');
    expect(extractText(resumedDeltas[0]!.data)).toBe('after-resume');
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
        /* closed */
      }
    })();

    cleanups.push(async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    });

    for (const [subId, sessId] of [
      ['sub-A', 'sess-A'],
      ['sub-B', 'sess-B'],
    ]) {
      const subRes = await fetch(
        `${baseUrl}/events/multiplex/${streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: streamToken,
          },
          body: JSON.stringify({
            subscriptionId: subId,
            sessionId: sessId,
            workspace: '/work/primary',
          }),
        },
      );
      expect(subRes.status).toBe(200);
    }

    // Interleave 60 tokens across sess-A (thought then message) and sess-B (message).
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
      received.filter((f) => f['type'] === 'mux_subscription_closed').length <
        2 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const muxEvents = received.filter((f) => f['type'] === 'mux_event');
    const aEvents = muxEvents.filter((f) => f['sessionId'] === 'sess-A');
    const bEvents = muxEvents.filter((f) => f['sessionId'] === 'sess-B');

    // Significant frame reduction despite interleaved publishing.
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
  });
});
