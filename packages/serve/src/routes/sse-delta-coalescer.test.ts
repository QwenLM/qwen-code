/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  DEFAULT_SSE_COALESCE_MAX_BYTES,
  DEFAULT_SSE_COALESCE_WINDOW_MS,
  MAX_SSE_COALESCE_WINDOW_MS,
  QWEN_SERVE_SSE_COALESCE_MS_ENV,
  canCoalesceDeltaEvents,
  createSseDeltaCoalescer,
  mergeCoalescedDeltaEvents,
  resolveSseCoalesceWindowMs,
  type SseCoalescerEmitMeta,
  type SseCoalescerEmitOutcome,
} from './sse-delta-coalescer.js';

function makeDeltaEvent(opts: {
  id?: number;
  sessionId?: string;
  promptId?: string;
  originatorClientId?: string;
  sessionUpdate?: 'agent_message_chunk' | 'agent_thought_chunk';
  text: string;
  serverTimestamp?: number | string;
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

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('sse-delta-coalescer unit contract', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves and clamps coalescing window across env and override edge values', () => {
    expect(resolveSseCoalesceWindowMs(undefined, {})).toBe(
      DEFAULT_SSE_COALESCE_WINDOW_MS,
    );
    expect(
      resolveSseCoalesceWindowMs(undefined, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '   ',
      }),
    ).toBe(DEFAULT_SSE_COALESCE_WINDOW_MS);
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
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: String(MAX_SSE_COALESCE_WINDOW_MS),
      }),
    ).toBe(MAX_SSE_COALESCE_WINDOW_MS);

    // Oversized env values (including > 308 digits overflowing Number) must clamp to MAX_SSE_COALESCE_WINDOW_MS (<= 1000ms)
    // so misconfiguration can never stall SSE streams indefinitely.
    for (const oversized of [
      '1001',
      '9999999',
      '999999999999999999999999',
      '9'.repeat(400),
    ]) {
      expect(
        resolveSseCoalesceWindowMs(undefined, {
          [QWEN_SERVE_SSE_COALESCE_MS_ENV]: oversized,
        }),
      ).toBe(MAX_SSE_COALESCE_WINDOW_MS);
    }

    // Invalid / negative / non-integer env values fall back to default.
    for (const invalid of [
      'invalid',
      '-5',
      '-0',
      'NaN',
      'Infinity',
      '-Infinity',
      '12.5',
      '12ms',
    ]) {
      expect(
        resolveSseCoalesceWindowMs(undefined, {
          [QWEN_SERVE_SSE_COALESCE_MS_ENV]: invalid,
        }),
      ).toBe(DEFAULT_SSE_COALESCE_WINDOW_MS);
    }

    // Explicit numeric overrides: <= 0 disables, non-finite falls back, > max clamps.
    expect(
      resolveSseCoalesceWindowMs(0, {
        [QWEN_SERVE_SSE_COALESCE_MS_ENV]: '25',
      }),
    ).toBe(0);
    expect(resolveSseCoalesceWindowMs(-10, {})).toBe(0);
    expect(resolveSseCoalesceWindowMs(0.5, {})).toBe(0);
    expect(resolveSseCoalesceWindowMs(Number.NaN, {})).toBe(
      DEFAULT_SSE_COALESCE_WINDOW_MS,
    );
    expect(resolveSseCoalesceWindowMs(Number.POSITIVE_INFINITY, {})).toBe(
      DEFAULT_SSE_COALESCE_WINDOW_MS,
    );
    expect(resolveSseCoalesceWindowMs(Number.NEGATIVE_INFINITY, {})).toBe(
      DEFAULT_SSE_COALESCE_WINDOW_MS,
    );
    expect(resolveSseCoalesceWindowMs(9_999_999, {})).toBe(
      MAX_SSE_COALESCE_WINDOW_MS,
    );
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

  it('preserves Last-Event-ID, latest wire serverTimestamp, and earliestServerTimestamp batch metadata', async () => {
    vi.useFakeTimers();
    const emitted: Array<{ event: BridgeEvent; meta: SseCoalescerEmitMeta }> =
      [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event, meta) => {
        emitted.push({ event, meta });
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
    expect(emitted[0]!.event.id).toBe(12);
    expect(emitted[0]!.event._meta?.['serverTimestamp']).toBe(1_011);
    expect(emitted[0]!.event._meta?.['firstEventId']).toBe(10);
    expect(emitted[0]!.event._meta?.['coalescedCount']).toBe(3);
    expect(emitted[0]!.meta).toEqual({
      earliestServerTimestamp: 1_000,
    });
    expect(extractText(emitted[0]!.event)).toBe('Hello world');
  });

  it('only coalesces contiguous event IDs and records firstEventId and coalescedCount provenance', async () => {
    vi.useFakeTimers();
    const contiguousEmitted: BridgeEvent[] = [];
    const contiguous = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        contiguousEmitted.push(event);
        return 'settled';
      },
    });

    await contiguous.push(
      makeDeltaEvent({ id: 2, sessionId: 's1', text: '甲' }),
    );
    await contiguous.push(
      makeDeltaEvent({ id: 3, sessionId: 's1', text: '乙' }),
    );
    await contiguous.push(
      makeDeltaEvent({ id: 4, sessionId: 's1', text: '丙' }),
    );
    await contiguous.push(
      makeDeltaEvent({ id: 5, sessionId: 's1', text: '丁' }),
    );
    await contiguous.flush();

    expect(contiguousEmitted).toHaveLength(1);
    expect(contiguousEmitted[0]!.id).toBe(5);
    expect(contiguousEmitted[0]!._meta?.['firstEventId']).toBe(2);
    expect(contiguousEmitted[0]!._meta?.['coalescedCount']).toBe(4);
    expect(extractText(contiguousEmitted[0]!)).toBe('甲乙丙丁');

    // A gap (missing id 3) must split the batch rather than labeling 2,4,5 as 2..5.
    const gappedEmitted: BridgeEvent[] = [];
    const gapped = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        gappedEmitted.push(event);
        return 'settled';
      },
    });

    await gapped.push(makeDeltaEvent({ id: 2, sessionId: 's1', text: '甲' }));
    await gapped.push(makeDeltaEvent({ id: 4, sessionId: 's1', text: '丙' }));
    await gapped.push(makeDeltaEvent({ id: 5, sessionId: 's1', text: '丁' }));
    await gapped.flush();

    expect(gappedEmitted).toHaveLength(2);
    expect(gappedEmitted[0]!.id).toBe(2);
    expect(gappedEmitted[0]!._meta?.['firstEventId']).toBeUndefined();
    expect(gappedEmitted[0]!._meta?.['coalescedCount']).toBeUndefined();
    expect(extractText(gappedEmitted[0]!)).toBe('甲');
    expect(gappedEmitted[1]!.id).toBe(5);
    expect(gappedEmitted[1]!._meta?.['firstEventId']).toBe(4);
    expect(gappedEmitted[1]!._meta?.['coalescedCount']).toBe(2);
    expect(extractText(gappedEmitted[1]!)).toBe('丙丁');

    // Id-less coalesced deltas omit firstEventId while still recording coalescedCount.
    const idlessEmitted: BridgeEvent[] = [];
    const idless = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        idlessEmitted.push(event);
        return 'settled';
      },
    });
    await idless.push(makeDeltaEvent({ sessionId: 's1', text: 'a' }));
    await idless.push(makeDeltaEvent({ sessionId: 's1', text: 'b' }));
    await idless.flush();

    expect(idlessEmitted).toHaveLength(1);
    expect(idlessEmitted[0]!.id).toBeUndefined();
    expect(idlessEmitted[0]!._meta?.['firstEventId']).toBeUndefined();
    expect(idlessEmitted[0]!._meta?.['coalescedCount']).toBe(2);
    expect(extractText(idlessEmitted[0]!)).toBe('ab');
  });

  it('preserves carried firstEventId and accumulates coalescedCount when folding already-coalesced frames', async () => {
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
        id: 5,
        sessionId: 's1',
        text: 'abcd',
        serverTimestamp: 100,
        extraEnvelopeMeta: { firstEventId: 2, coalescedCount: 4 },
      }),
    );
    await coalescer.push(
      makeDeltaEvent({
        id: 6,
        sessionId: 's1',
        text: 'e',
        serverTimestamp: 200,
      }),
    );
    await coalescer.flush();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.id).toBe(6);
    expect(emitted[0]!._meta?.['firstEventId']).toBe(2);
    expect(emitted[0]!._meta?.['coalescedCount']).toBe(5);
    expect(emitted[0]!._meta?.['serverTimestamp']).toBe(200);
    expect(extractText(emitted[0]!)).toBe('abcde');

    // Folding a raw delta followed by an already-coalesced delta also preserves total count.
    const secondEmitted: BridgeEvent[] = [];
    const secondCoalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        secondEmitted.push(event);
        return 'settled';
      },
    });

    await secondCoalescer.push(
      makeDeltaEvent({
        id: 1,
        sessionId: 's1',
        text: 'a',
        serverTimestamp: 100,
      }),
    );
    await secondCoalescer.push(
      makeDeltaEvent({
        id: 5,
        sessionId: 's1',
        text: 'bcde',
        serverTimestamp: 200,
        extraEnvelopeMeta: { firstEventId: 2, coalescedCount: 4 },
      }),
    );
    await secondCoalescer.flush();

    expect(secondEmitted).toHaveLength(1);
    expect(secondEmitted[0]!.id).toBe(5);
    expect(secondEmitted[0]!._meta?.['firstEventId']).toBe(1);
    expect(secondEmitted[0]!._meta?.['coalescedCount']).toBe(5);
    expect(extractText(secondEmitted[0]!)).toBe('abcde');
  });

  it.each<[string, Record<string, unknown>, number, Record<string, unknown>]>([
    [
      'next span longer than count',
      {},
      5,
      { firstEventId: 2, coalescedCount: 2 },
    ],
    [
      'both carry only a count',
      { coalescedCount: 4 },
      2,
      { coalescedCount: 4 },
    ],
    ['next lacks a count', {}, 2, { firstEventId: 2 }],
    ['next count of one', {}, 2, { firstEventId: 2, coalescedCount: 1 }],
    [
      'next string firstEventId',
      {},
      2,
      { firstEventId: '1', coalescedCount: 2 },
    ],
    [
      'prev span shorter than count',
      { firstEventId: 1, coalescedCount: 3 },
      2,
      {},
    ],
    ['prev zero firstEventId', { firstEventId: 0, coalescedCount: 2 }, 2, {}],
    [
      'next fractional provenance',
      {},
      3.5,
      { firstEventId: 2, coalescedCount: 2.5 },
    ],
  ])(
    'passes frames with an inconsistent source range through: %s',
    async (_name, prevMeta, nextId, nextMeta) => {
      const prev = makeDeltaEvent({
        id: 1,
        text: 'a',
        extraEnvelopeMeta: prevMeta,
      });
      const next = makeDeltaEvent({
        id: nextId,
        text: 'b',
        extraEnvelopeMeta: nextMeta,
      });
      expect(canCoalesceDeltaEvents(prev, next)).toBe(false);
      expect(() => mergeCoalescedDeltaEvents(prev, next)).toThrow(TypeError);

      const emitted: BridgeEvent[] = [];
      const coalescer = createSseDeltaCoalescer({
        windowMs: 12,
        emit: async (event) => {
          emitted.push(event);
          return 'settled';
        },
      });
      await coalescer.push(prev);
      await coalescer.push(next);
      await coalescer.flush();

      expect(emitted).toHaveLength(2);
      expect(emitted[0]).toBe(prev);
      expect(emitted[1]).toBe(next);
    },
  );

  it('passes an ID-less frame carrying firstEventId through', async () => {
    const prev = makeDeltaEvent({
      text: 'a',
      extraEnvelopeMeta: { firstEventId: 2, coalescedCount: 2 },
    });
    const next = makeDeltaEvent({ text: 'b' });
    expect(canCoalesceDeltaEvents(prev, next)).toBe(false);
    expect(() => mergeCoalescedDeltaEvents(prev, next)).toThrow(TypeError);

    const emitted: BridgeEvent[] = [];
    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitted.push(event);
        return 'settled';
      },
    });
    await coalescer.push(prev);
    await coalescer.push(next);
    await coalescer.flush();

    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toBe(prev);
    expect(emitted[1]).toBe(next);
  });

  it('folds consistent carried ranges with the combined totals', () => {
    const merged = mergeCoalescedDeltaEvents(
      makeDeltaEvent({
        id: 3,
        text: 'abc',
        extraEnvelopeMeta: { firstEventId: 1, coalescedCount: 3 },
      }),
      makeDeltaEvent({
        id: 5,
        text: 'de',
        extraEnvelopeMeta: { firstEventId: 4, coalescedCount: 2 },
      }),
    );

    expect(merged.id).toBe(5);
    expect(merged._meta).toEqual({ firstEventId: 1, coalescedCount: 5 });
    expect(extractText(merged)).toBe('abcde');

    // An ID-less batch carries only its count and stays foldable.
    const idless = mergeCoalescedDeltaEvents(
      mergeCoalescedDeltaEvents(
        makeDeltaEvent({ text: 'a' }),
        makeDeltaEvent({ text: 'b' }),
      ),
      makeDeltaEvent({ text: 'c' }),
    );
    expect(idless._meta).toEqual({ coalescedCount: 3 });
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
    expect(emitted).toHaveLength(0);

    await coalescer.push(boundaries[0]!);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.id).toBe(2);
    expect(extractText(emitted[0]!)).toBe('AB');
    expect(emitted[1]).toBe(boundaries[0]);
    expect(coalescer.hasPendingTimer()).toBe(false);

    await coalescer.push(makeDeltaEvent({ id: 4, sessionId: 's1', text: 'C' }));
    await coalescer.push(makeDeltaEvent({ id: 5, sessionId: 's1', text: 'D' }));
    await coalescer.push(boundaries[1]!);
    expect(emitted).toHaveLength(4);
    expect(emitted[2]!.id).toBe(5);
    expect(extractText(emitted[2]!)).toBe('CD');
    expect(emitted[3]).toBe(boundaries[1]);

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
    expect(merged._meta).toEqual({
      traceId: 'tr-1',
      serverTimestamp: 200,
      firstEventId: 1,
      coalescedCount: 2,
    });
    expect(extractText(merged)).toBe('foobar');
    expect(
      (merged.data as { update: { content: Record<string, unknown> } }).update
        .content['annotations'],
    ).toEqual([{ audience: ['user'] }]);

    expect(first).toEqual(firstSnapshot);
    expect(second).toEqual(secondSnapshot);

    const third = deepFreeze(
      makeDeltaEvent({
        id: 3,
        sessionId: 's1',
        promptId: 'p1',
        originatorClientId: 'c1',
        text: 'baz',
        serverTimestamp: 300,
        extraEnvelopeMeta: { traceId: 'tr-1' },
        extraContent: { annotations: [{ audience: ['user'] }] },
      }),
    );
    const thirdSnapshot = structuredClone(third);

    const foldedThree = mergeCoalescedDeltaEvents(merged, third);
    expect(foldedThree.id).toBe(3);
    expect(foldedThree._meta).toEqual({
      traceId: 'tr-1',
      serverTimestamp: 300,
      firstEventId: 1,
      coalescedCount: 3,
    });
    expect(extractText(foldedThree)).toBe('foobarbaz');
    expect(third).toEqual(thirdSnapshot);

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

  it('enforces attribution allowlist and rejects incompatible, non-monotonic, or discrete metadata frames', () => {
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

    // Matching allowlisted subagent attribution metadata IS coalescable.
    const subagentMeta = {
      parentToolCallId: 'sub-1',
      subagentType: 'Explore',
      agent: { id: 'agent-1', name: 'explorer' },
    };
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({ ...baseOpts, id: 1, updateMeta: subagentMeta }),
        makeDeltaEvent({
          ...baseOpts,
          id: 2,
          text: 'b',
          updateMeta: structuredClone(subagentMeta),
        }),
      ),
    ).toBe(true);

    // Per-record update timestamps may differ while attribution stays equal.
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({
          ...baseOpts,
          id: 1,
          updateMeta: { timestamp: 100, agent: 'main' },
        }),
        makeDeltaEvent({
          ...baseOpts,
          id: 2,
          text: 'b',
          updateMeta: { timestamp: 200, agent: 'main' },
        }),
      ),
    ).toBe(true);
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({
          ...baseOpts,
          id: 1,
          updateMeta: { timestamp: 100 },
        }),
        makeDeltaEvent({
          ...baseOpts,
          id: 2,
          text: 'b',
          updateMeta: { timestamp: 200 },
        }),
      ),
    ).toBe(true);
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({
          ...baseOpts,
          id: 1,
          updateMeta: { timestamp: 100, agent: 'a' },
        }),
        makeDeltaEvent({
          ...baseOpts,
          id: 2,
          text: 'b',
          updateMeta: { timestamp: 200, agent: 'b' },
        }),
      ),
    ).toBe(false);

    const incompatibleOverrides: Array<Parameters<typeof makeDeltaEvent>[0]> = [
      { ...baseOpts, id: 1, text: 'b' }, // equal id (not strictly monotonic)
      { ...baseOpts, id: 0, text: 'b' }, // regressing id
      { ...baseOpts, id: 3, text: 'b' }, // non-contiguous id gap (skips id 2)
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
      {
        ...baseOpts,
        id: 2,
        text: 'b',
        serverTimestamp: 'not-a-number',
      },
    ];
    for (const override of incompatibleOverrides) {
      expect(canCoalesceDeltaEvents(base, makeDeltaEvent(override))).toBe(
        false,
      );
    }

    // Empty text chunks (even without _meta) are never coalesced.
    expect(
      canCoalesceDeltaEvents(
        makeDeltaEvent({ id: 1, sessionId: 's1', text: '' }),
        makeDeltaEvent({ id: 2, sessionId: 's1', text: 'x' }),
      ),
    ).toBe(false);

    // Any non-allowlisted update._meta key must fail-closed even when identical across frames.
    const discreteMetas: Array<Record<string, unknown>> = [
      { usage: { inputTokens: 10, outputTokens: 5 } },
      { timing: { attributedMs: 42 } },
      { qwenDiscreteMessage: true },
      { goalStatus: { title: 'Ship' } },
      { goalState: { status: 'active' } },
      { source: 'stop_hook_notice', stopReason: 'blocked' },
      { source: 'background_task_completed', backgroundTask: { id: 'bg-1' } },
      { promptCancelled: { reason: 'user' } },
      { localCommandId: 'cmd-1' },
      { unknownFutureMetaKey: 'x' },
    ];
    for (const updateMeta of discreteMetas) {
      expect(
        canCoalesceDeltaEvents(
          makeDeltaEvent({ id: 1, sessionId: 's1', text: 'x', updateMeta }),
          makeDeltaEvent({ id: 2, sessionId: 's1', text: 'y', updateMeta }),
        ),
      ).toBe(false);
    }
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

    await coalescer.push(
      makeDeltaEvent({ id: 3, sessionId: 's1', text: '1234' }),
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.id).toBe(3);
    expect(extractText(emitted[1]!)).toBe('世界1234');
    expect(coalescer.hasPendingTimer()).toBe(false);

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

  it('serializes timer-triggered slow drain writes against concurrent boundary pushes without reordering or overlap', async () => {
    vi.useFakeTimers();
    const firstDrain = createDeferred<SseCoalescerEmitOutcome>();
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const label =
          event.type === 'session_update' && extractText(event)
            ? `delta:${extractText(event)}`
            : `boundary:${event.type}`;
        order.push(`start:${label}`);
        try {
          if (label === 'delta:first') {
            return await firstDrain.promise;
          }
          return 'settled';
        } finally {
          order.push(`end:${label}`);
          inFlight -= 1;
        }
      },
    });

    await coalescer.push(
      makeDeltaEvent({ id: 1, sessionId: 's1', text: 'first' }),
    );
    // Fire the 12ms timer so `delta:first` starts writing and blocks on pending drain.
    await vi.advanceTimersByTimeAsync(12);
    expect(order).toEqual(['start:delta:first']);
    expect(inFlight).toBe(1);

    // While `delta:first` is blocked on drain, enqueue a non-delta boundary and a later delta.
    let boundarySettled = false;
    const boundaryPush = coalescer
      .push({
        id: 2,
        v: 1,
        type: 'permission_request',
        data: { requestId: 'p1' },
      })
      .then((res) => {
        boundarySettled = true;
        return res;
      });
    const nextDeltaPush = coalescer.push(
      makeDeltaEvent({ id: 3, sessionId: 's1', text: 'after' }),
    );

    // Advance timers repeatedly while drain is stalled: neither boundary nor next delta may leapfrog.
    await vi.advanceTimersByTimeAsync(100);
    expect(boundarySettled).toBe(false);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['start:delta:first']);

    // Release drain -> boundary runs strictly after `delta:first` completes, then `after` buffers & flushes.
    firstDrain.resolve('settled');
    expect(await boundaryPush).toBe('settled');
    expect(await nextDeltaPush).toBe('settled');
    await vi.advanceTimersByTimeAsync(12);
    await coalescer.flush();

    expect(maxInFlight).toBe(1);
    expect(order).toEqual([
      'start:delta:first',
      'end:delta:first',
      'start:boundary:permission_request',
      'end:boundary:permission_request',
      'start:delta:after',
      'end:delta:after',
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates backpressure to push() during a slow timer drain instead of stacking unbounded emits', async () => {
    vi.useFakeTimers();
    const drain = createDeferred<SseCoalescerEmitOutcome>();
    const emitted: BridgeEvent[] = [];
    let emitStarts = 0;

    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        emitStarts += 1;
        if (emitStarts === 1) {
          const outcome = await drain.promise;
          emitted.push(event);
          return outcome;
        }
        emitted.push(event);
        return 'settled';
      },
    });

    await coalescer.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'a' }));
    await vi.advanceTimersByTimeAsync(12);
    expect(emitStarts).toBe(1);

    // Next push must wait for the in-flight drain before accepting & arming a new window.
    let secondPushResolved = false;
    const secondPush = coalescer
      .push(makeDeltaEvent({ id: 2, sessionId: 's1', text: 'b' }))
      .then((res) => {
        secondPushResolved = true;
        return res;
      });

    await vi.advanceTimersByTimeAsync(120);
    expect(secondPushResolved).toBe(false);
    expect(emitStarts).toBe(1);
    expect(coalescer.hasPendingTimer()).toBe(false);

    drain.resolve('settled');
    expect(await secondPush).toBe('settled');
    await coalescer.push(makeDeltaEvent({ id: 3, sessionId: 's1', text: 'c' }));
    await vi.advanceTimersByTimeAsync(12);
    await coalescer.flush();

    expect(emitted.map(extractText)).toEqual(['a', 'bc']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not arm the next batch timer prematurely while an incompatible prior batch is blocked on drain', async () => {
    vi.useFakeTimers();
    const priorDrain = createDeferred<SseCoalescerEmitOutcome>();
    const emitted: BridgeEvent[] = [];
    let calls = 0;

    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        calls += 1;
        if (calls === 1) {
          const outcome = await priorDrain.promise;
          emitted.push(event);
          return outcome;
        }
        emitted.push(event);
        return 'settled';
      },
    });

    await coalescer.push(
      makeDeltaEvent({
        id: 1,
        sessionId: 's1',
        sessionUpdate: 'agent_thought_chunk',
        text: 'think',
      }),
    );

    const incompatiblePush = coalescer.push(
      makeDeltaEvent({
        id: 2,
        sessionId: 's1',
        sessionUpdate: 'agent_message_chunk',
        text: 'hello ',
      }),
    );

    // Wait 60ms (> 5x windowMs) while prior thought chunk is still blocked on drain.
    await vi.advanceTimersByTimeAsync(60);
    expect(coalescer.hasPendingTimer()).toBe(false);
    expect(calls).toBe(1);

    // Release drain -> message batch starts its fresh 12ms window and merges 'world'.
    priorDrain.resolve('settled');
    expect(await incompatiblePush).toBe('settled');
    expect(coalescer.hasPendingTimer()).toBe(true);

    await coalescer.push(
      makeDeltaEvent({
        id: 3,
        sessionId: 's1',
        sessionUpdate: 'agent_message_chunk',
        text: 'world',
      }),
    );
    await vi.advanceTimersByTimeAsync(12);
    await coalescer.flush();

    expect(emitted.map(extractText)).toEqual(['think', 'hello world']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps concurrent unawaited push/flush calls single-flight, FIFO-ordered, and duplicate-free', async () => {
    vi.useFakeTimers();
    const emitted: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const coalescer = createSseDeltaCoalescer({
      windowMs: 12,
      emit: async (event) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        emitted.push(extractText(event) || event.type);
        inFlight -= 1;
        return 'settled';
      },
    });

    const ops = [
      coalescer.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'A' })),
      coalescer.push(makeDeltaEvent({ id: 2, sessionId: 's1', text: 'B' })),
      coalescer.flush(),
      coalescer.push(makeDeltaEvent({ id: 3, sessionId: 's1', text: 'C' })),
      coalescer.push({ id: 4, v: 1, type: 'turn_complete', data: {} }),
    ];

    const outcomes = await Promise.all(ops);
    expect(outcomes).toEqual([
      'settled',
      'settled',
      'settled',
      'settled',
      'settled',
    ]);
    expect(maxInFlight).toBe(1);
    expect(emitted).toEqual(['AB', 'C', 'turn_complete']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles background rejections, dispose-during-reject, sync throws, and throwing hooks with zero unhandled rejections', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Background timer flush rejects -> surfaces via onBackgroundError AND next push/flush once.
      const onBackgroundError = vi.fn(() => {
        throw new Error('hook boom');
      });
      const c1 = createSseDeltaCoalescer({
        windowMs: 12,
        emit: async () => {
          throw new Error('socket EPIPE');
        },
        onBackgroundError,
      });

      await c1.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'x' }));
      await vi.advanceTimersByTimeAsync(12);
      expect(onBackgroundError).toHaveBeenCalledTimes(1);

      // Next boundary push must reject with the latched background error rather than swallowing it as 'closed'.
      await expect(
        c1.push({ id: 2, v: 1, type: 'turn_complete', data: {} }),
      ).rejects.toThrow('socket EPIPE');
      // Subsequent flush returns 'closed' without re-throwing or writing again.
      await expect(c1.flush()).resolves.toBe('closed');

      // 2. Background flush rejects AFTER dispose() -> silent teardown, no hook, no unhandled rejection.
      const slowReject = createDeferred<SseCoalescerEmitOutcome>();
      const onLateError = vi.fn();
      const c2 = createSseDeltaCoalescer({
        windowMs: 12,
        emit: () => slowReject.promise,
        onBackgroundError: onLateError,
      });
      await c2.push(makeDeltaEvent({ id: 1, sessionId: 's1', text: 'y' }));
      await vi.advanceTimersByTimeAsync(12);
      c2.dispose();
      slowReject.reject(new Error('late EPIPE after dispose'));
      await vi.advanceTimersByTimeAsync(20);
      expect(onLateError).not.toHaveBeenCalled();
      await expect(c2.flush()).resolves.toBe('closed');

      // 3. Synchronous throw inside emit() closes cleanly without leaving dangling timers.
      let syncCalls = 0;
      const c3 = createSseDeltaCoalescer({
        windowMs: 12,
        emit: () => {
          syncCalls += 1;
          throw new Error('sync write boom');
        },
      });
      await c3.push(
        makeDeltaEvent({
          id: 1,
          sessionId: 'sess-1',
          sessionUpdate: 'agent_message_chunk',
          text: 'a',
        }),
      );
      await expect(
        c3.push(
          makeDeltaEvent({
            id: 2,
            sessionId: 'sess-2',
            sessionUpdate: 'agent_message_chunk',
            text: 'b',
          }),
        ),
      ).rejects.toThrow('sync write boom');
      expect(c3.hasPendingTimer()).toBe(false);
      expect(await c3.flush()).toBe('closed');
      expect(syncCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      // Flush pending microtasks to ensure no unhandledRejection fires late.
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
