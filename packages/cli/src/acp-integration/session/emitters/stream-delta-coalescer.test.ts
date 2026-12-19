/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { backgroundTurnContext } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import type { SessionContext, SubagentMeta } from '../types.js';
import { emitHookBlock } from '../pre-tool-use-ask.js';
import { MessageEmitter } from './MessageEmitter.js';
import {
  DEFAULT_STREAM_COALESCE_MAX_BYTES,
  DEFAULT_STREAM_COALESCE_WINDOW_MS,
  StreamDeltaCoalescer,
} from './stream-delta-coalescer.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: () => {},
    warn: warnSpy,
    error: () => {},
  }),
}));

function createDeferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textOf(update: SessionUpdate): string {
  return 'content' in update &&
    update.content &&
    typeof update.content === 'object' &&
    'text' in update.content &&
    typeof update.content.text === 'string'
    ? update.content.text
    : '';
}

function delta(text: string, _meta?: Record<string, unknown>): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(_meta !== undefined ? { _meta } : {}),
  } as SessionUpdate;
}

describe('StreamDeltaCoalescer & MessageEmitter coalescing', () => {
  let sendUpdateSpy: ReturnType<
    typeof vi.fn<(update: SessionUpdate) => Promise<void>>
  >;
  let ctx: SessionContext;
  let emitter: MessageEmitter;

  beforeEach(() => {
    vi.useFakeTimers();
    sendUpdateSpy = vi
      .fn<(update: SessionUpdate) => Promise<void>>()
      .mockResolvedValue(undefined);
    ctx = {
      sessionId: 'coalesce-test-session',
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue({
          contextWindowSize: 128_000,
        }),
      } as unknown as Config,
      sendUpdate: sendUpdateSpy,
    };
    emitter = new MessageEmitter(ctx);
  });

  afterEach(() => {
    emitter.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('0ms TTFT and bounded time-window batching', () => {
    it('emits the first message and thought chunks synchronously with 0ms delay', async () => {
      const firstMessage = emitter.emitAgentMessage('Hi');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(1, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hi' },
      });
      await firstMessage;

      // After prior delivery settles, switching to thought emits synchronously at 0ms.
      const firstThought = emitter.emitAgentThought('Hmm');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(2, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Hmm' },
      });
      await firstThought;
    });

    it('coalesces consecutive chunks within the 24ms window without resetting the timer', async () => {
      await emitter.emitAgentMessage('A');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);

      await emitter.emitAgentMessage('B');
      await vi.advanceTimersByTimeAsync(10);
      await emitter.emitAgentMessage('C');
      await vi.advanceTimersByTimeAsync(13);
      await emitter.emitAgentMessage('D');

      // 23ms since 'B' arrived: still buffered, proving the window is 24ms and not 0ms.
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);

      // 1ms later (24ms from 'B', NOT 24ms from 'D'): flushes as a single frame.
      await vi.advanceTimersByTimeAsync(1);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'BCD' },
      });
      expect(vi.getTimerCount()).toBe(0);

      // Subsequent steady-state chunks stay in coalescing mode instead of
      // paying an extra single-token frame after every window flush.
      await emitter.emitAgentMessage('E');
      await emitter.emitAgentMessage('F');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(3, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'EF' },
      });
    });

    it('re-arms 0ms first-chunk delivery after flush or a non-coalesced update', async () => {
      await emitter.emitAgentMessage('r1-first');
      await emitter.emitAgentMessage('r1-rest');
      await emitter.flush();
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);

      // Next reply's first chunk emits immediately without waiting for the timer.
      void emitter.emitAgentMessage('r2-first');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(textOf(sendUpdateSpy.mock.calls[2][0])).toBe('r2-first');

      await emitter.emitUserMessage('next prompt');
      void emitter.emitAgentMessage('r3-first');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(5);
      expect(textOf(sendUpdateSpy.mock.calls[4][0])).toBe('r3-first');
    });
  });

  describe('4 KiB UTF-8 byte threshold early flush', () => {
    it('buffers at 4095 bytes and flushes immediately on reaching 4096 bytes', async () => {
      await emitter.emitAgentMessage('0');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);

      const underCap = 'a'.repeat(DEFAULT_STREAM_COALESCE_MAX_BYTES - 1);
      await emitter.emitAgentMessage(underCap);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      // Crossing 4096 bytes flushes immediately and cancels the timer.
      await emitter.emitAgentMessage('b');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(textOf(sendUpdateSpy.mock.calls[1][0])).toBe(`${underCap}b`);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS * 2);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
    });

    it('measures threshold in UTF-8 bytes rather than UTF-16 code units', async () => {
      await emitter.emitAgentMessage('头');
      // 1365 * 3 = 4095 UTF-8 bytes (< 4096)
      const cjk = '中'.repeat(1365);
      await emitter.emitAgentMessage(cjk);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);

      // +1 ASCII byte reaches exactly 4096 UTF-8 bytes and triggers early flush.
      await emitter.emitAgentMessage('!');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(textOf(sendUpdateSpy.mock.calls[1][0])).toBe(`${cjk}!`);
    });
  });

  describe('stream-boundary isolation and strict FIFO ordering', () => {
    it('flushes buffered chunks in order on thought <-> text switches', async () => {
      await emitter.emitAgentThought('t1');
      await emitter.emitAgentThought('t2');
      await emitter.emitAgentThought('t3');
      await emitter.emitAgentMessage('m1');
      await emitter.emitAgentMessage('m2');
      await emitter.emitAgentMessage('m3');
      await emitter.emitAgentThought('t4');
      await emitter.flush();

      expect(
        sendUpdateSpy.mock.calls.map(([u]) => [u.sessionUpdate, textOf(u)]),
      ).toEqual([
        ['agent_thought_chunk', 't1'],
        ['agent_thought_chunk', 't2t3'],
        ['agent_message_chunk', 'm1'],
        ['agent_message_chunk', 'm2m3'],
        ['agent_thought_chunk', 't4'],
      ]);
    });

    it('preserves strict FIFO order across async slow deliveries during synchronous bursts', async () => {
      const gates: Array<ReturnType<typeof createDeferred>> = [];
      const delivered: Array<[string, string]> = [];
      const slowEmitter = new MessageEmitter({
        ...ctx,
        sendUpdate: vi.fn((update: SessionUpdate) => {
          delivered.push([update.sessionUpdate, textOf(update)]);
          const gate = createDeferred();
          gates.push(gate);
          return gate.promise;
        }),
      });

      // Synchronous burst without awaits: first thought is in-flight while
      // thought->message switch and subsequent message deltas arrive.
      void slowEmitter.emitAgentThought('t1');
      void slowEmitter.emitAgentThought('t2');
      void slowEmitter.emitAgentMessage('m1');
      void slowEmitter.emitAgentMessage('m2');
      void slowEmitter.emitAgentMessage('m3');
      const flushPromise = slowEmitter.flush();

      // Only the very first in-flight delivery has started.
      expect(delivered).toEqual([['agent_thought_chunk', 't1']]);

      gates[0].resolve();
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(delivered[1]).toEqual(['agent_thought_chunk', 't2']);

      gates[1].resolve();
      await vi.waitFor(() => expect(delivered).toHaveLength(3));
      expect(delivered[2]).toEqual(['agent_message_chunk', 'm1']);

      gates[2].resolve();
      await vi.waitFor(() => expect(delivered).toHaveLength(4));
      expect(delivered[3]).toEqual(['agent_message_chunk', 'm2m3']);

      gates[3].resolve();
      await flushPromise;
      slowEmitter.dispose();
    });

    it('isolates different subagentMeta and timestamps while coalescing matching metadata', async () => {
      const subA: SubagentMeta = {
        parentToolCallId: 'parent-1',
        subagentType: 'explore',
        agent: { agentName: '/root/explore', depth: 1, kind: 'subagent' },
      };
      const subASameKeysReordered: SubagentMeta = {
        agent: { kind: 'subagent', depth: 1, agentName: '/root/explore' },
        subagentType: 'explore',
        parentToolCallId: 'parent-1',
      };
      const subB: SubagentMeta = {
        parentToolCallId: 'parent-2',
        subagentType: 'explore',
        agent: { agentName: '/root/explore', depth: 1, kind: 'subagent' },
      };

      await emitter.emitAgentMessage('root-1');
      await emitter.emitAgentMessage('root-2');
      await emitter.emitAgentMessage('a-1', undefined, subA);
      await emitter.emitAgentMessage('a-2', undefined, subA);
      await emitter.emitAgentMessage('a-3', undefined, subASameKeysReordered);
      await emitter.emitAgentMessage('b-1', undefined, subB);
      await emitter.emitAgentMessage('ts-1', 1000);
      await emitter.emitAgentMessage('ts-2', 1000);
      await emitter.emitAgentMessage('ts-3', 2000);
      await emitter.flush();

      expect(
        sendUpdateSpy.mock.calls.map(([u]) => ({
          text: textOf(u),
          meta: u._meta,
        })),
      ).toEqual([
        { text: 'root-1', meta: undefined },
        { text: 'root-2', meta: undefined },
        { text: 'a-1', meta: subA },
        { text: 'a-2a-3', meta: subA },
        { text: 'b-1', meta: subB },
        { text: 'ts-1', meta: { timestamp: 1000 } },
        { text: 'ts-2', meta: { timestamp: 1000 } },
        { text: 'ts-3', meta: { timestamp: 2000 } },
      ]);
    });

    it('flushes buffered text before non-coalesced emitter methods and special _meta updates', async () => {
      await emitter.emitAgentMessage('p1');
      await emitter.emitAgentMessage('p2');
      await emitter.emitStopHookNotice('stopped');

      await emitter.emitAgentMessage('p3');
      await emitter.emitAgentMessage('p4');
      await emitter.emitUsageMetadata({ promptTokenCount: 10 }, '', 5);

      await emitter.emitAgentMessage('p5');
      await emitter.emitAgentMessage('p6');
      await emitter.emitUserMessage('u1');

      await emitter.emitAgentMessage('p7');
      await emitter.emitAgentMessage('p8');
      await emitter.emitSlashCommandOutput('/help output');

      expect(
        sendUpdateSpy.mock.calls.map(([u]) => [
          u.sessionUpdate,
          textOf(u),
          u._meta?.['source'] ??
            (u._meta?.['usage'] ? 'usage' : undefined) ??
            null,
        ]),
      ).toEqual([
        ['agent_message_chunk', 'p1', null],
        ['agent_message_chunk', 'p2', null],
        ['agent_message_chunk', '', 'stop_hook_notice'],
        ['agent_message_chunk', 'p3', null],
        ['agent_message_chunk', 'p4', null],
        ['agent_message_chunk', '', 'usage'],
        ['usage_update', '', null],
        ['agent_message_chunk', 'p5', null],
        ['agent_message_chunk', 'p6', null],
        ['user_message_chunk', 'u1', null],
        ['agent_message_chunk', 'p7', null],
        ['agent_message_chunk', 'p8', null],
        ['agent_message_chunk', '/help output', 'slash_command'],
      ]);
    });

    it('never coalesces updates with tool_call, plan, unknown _meta keys, non-plain _meta, or extra content fields', async () => {
      const updates: SessionUpdate[] = [];
      const coalescer = new StreamDeltaCoalescer(async (u) => {
        updates.push(u);
      });

      const msg = (text: string, _meta?: Record<string, unknown>) =>
        ({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          ...(_meta !== undefined ? { _meta } : {}),
        }) as SessionUpdate;

      await coalescer.enqueue(msg('a'));
      await coalescer.enqueue(msg('b'));
      // tool_call must flush 'b' before itself
      await coalescer.enqueue({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Read',
        status: 'in_progress',
      } as SessionUpdate);

      await coalescer.enqueue(msg('c'));
      await coalescer.enqueue(msg('d'));
      // plan must flush 'd' before itself
      await coalescer.enqueue({
        sessionUpdate: 'plan',
        entries: [],
      } as SessionUpdate);

      await coalescer.enqueue(msg('e'));
      await coalescer.enqueue(msg('f'));
      // discrete _meta must flush 'f' before itself and never merge with 'g'
      await coalescer.enqueue(msg('discrete', { qwenDiscreteMessage: true }));
      await coalescer.enqueue(msg('g'));

      // Non-plain _meta value (Date) and extra content field fail closed
      await coalescer.enqueue(msg('date-meta', { timestamp: new Date(1) }));
      await coalescer.enqueue({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'annotated',
          annotations: { audience: ['user'] },
        },
      } as unknown as SessionUpdate);

      await coalescer.flush();

      expect(updates.map((u) => [u.sessionUpdate, textOf(u)])).toEqual([
        ['agent_message_chunk', 'a'],
        ['agent_message_chunk', 'b'],
        ['tool_call', ''],
        ['agent_message_chunk', 'c'],
        ['agent_message_chunk', 'd'],
        ['plan', ''],
        ['agent_message_chunk', 'e'],
        ['agent_message_chunk', 'f'],
        ['agent_message_chunk', 'discrete'],
        ['agent_message_chunk', 'g'],
        ['agent_message_chunk', 'date-meta'],
        ['agent_message_chunk', 'annotated'],
      ]);
      expect(updates[2]).toEqual({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Read',
        status: 'in_progress',
      });
      expect(updates[5]).toEqual({ sessionUpdate: 'plan', entries: [] });
      coalescer.dispose();
    });
  });

  describe('timer unref, zero timer leaks, and disposal', () => {
    it('calls unref() on coalescing timers and clears them on flush and dispose', async () => {
      const unrefSpy = vi.fn();
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
      ) => {
        const handle = realSetTimeout(fn, ms);
        const origUnref = handle.unref?.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return origUnref ? origUnref() : handle;
        };
        return handle;
      }) as typeof setTimeout);

      await emitter.emitAgentMessage('first');
      await emitter.emitAgentMessage('buffered');
      expect(unrefSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      await emitter.flush();
      expect(vi.getTimerCount()).toBe(0);

      await emitter.emitAgentMessage('next-first');
      await emitter.emitAgentMessage('flush-on-dispose');
      expect(unrefSpy).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      emitter.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // Post-dispose timers and emissions are dropped cleanly.
      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS * 4);
      await emitter.emitAgentMessage('after-dispose');
      expect(vi.getTimerCount()).toBe(0);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(4);
      expect(textOf(sendUpdateSpy.mock.calls[3][0])).toBe('flush-on-dispose');
    });
  });

  describe('error propagation', () => {
    it('propagates synchronous throws and async rejections on immediate first-chunk sends', async () => {
      sendUpdateSpy.mockImplementationOnce(() => {
        throw new Error('sync boom');
      });
      await expect(emitter.emitAgentMessage('a')).rejects.toThrow('sync boom');

      // Reset boundary and verify async rejection also propagates.
      await emitter.flush();
      sendUpdateSpy.mockRejectedValueOnce(new Error('async boom'));
      await expect(emitter.emitAgentMessage('b')).rejects.toThrow('async boom');
    });

    it('propagates errors on maxBytes early flush, type-switch flush, and explicit flush', async () => {
      const small = new MessageEmitter(ctx);

      // 1. maxBytes early flush error
      await small.emitAgentMessage('1');
      sendUpdateSpy.mockRejectedValueOnce(new Error('cap-fail'));
      await expect(small.emitAgentMessage('x'.repeat(4096))).rejects.toThrow(
        'cap-fail',
      );

      // 2. type-switch flush error must propagate and must NOT deliver the new chunk out of order
      await small.flush();
      await small.emitAgentMessage('m1');
      await small.emitAgentMessage('m2');
      const callsBeforeSwitch = sendUpdateSpy.mock.calls.length;
      sendUpdateSpy.mockRejectedValueOnce(new Error('switch-fail'));
      await expect(small.emitAgentThought('t1')).rejects.toThrow('switch-fail');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(callsBeforeSwitch + 1);

      // 3. explicit flush error propagates once and does not poison subsequent flushes
      await small.emitAgentMessage('ok1');
      await small.emitAgentMessage('bad');
      sendUpdateSpy.mockRejectedValueOnce(new Error('flush-fail'));
      await expect(small.flush()).rejects.toThrow('flush-fail');
      await expect(small.flush()).resolves.toBeUndefined();
      small.dispose();
    });

    it('surfaces background timer flush errors on flush() without unhandled rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        await emitter.emitAgentMessage('head');
        await emitter.emitAgentMessage('tail');

        sendUpdateSpy.mockRejectedValueOnce(new Error('timer-fail'));
        await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS);
        // Allow microtasks from rejected timer delivery to settle.
        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);

        await expect(emitter.flush()).rejects.toThrow('timer-fail');
        // Consumed once; next flush succeeds cleanly.
        await expect(emitter.flush()).resolves.toBeUndefined();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('swallows flush errors in flushBestEffort() for cleanup boundaries', async () => {
      await emitter.emitAgentMessage('head');
      await emitter.emitAgentMessage('tail');
      sendUpdateSpy.mockRejectedValueOnce(new Error('best-effort-fail'));
      await expect(emitter.flushBestEffort()).resolves.toBeUndefined();
    });

    it('shares an in-flight flush rejection across concurrent flush() callers and in-flight timer flushes', async () => {
      // 1. Concurrent explicit flush() callers both observe the same batch failure.
      await emitter.emitAgentMessage('a');
      await emitter.emitAgentMessage('b');
      const gate = createDeferred();
      sendUpdateSpy.mockReturnValueOnce(gate.promise);

      const f1 = emitter.flush();
      const f2 = emitter.flush();
      gate.reject(new Error('shared-flush-fail'));

      await expect(f1).rejects.toThrow('shared-flush-fail');
      await expect(f2).rejects.toThrow('shared-flush-fail');
      await expect(emitter.flush()).resolves.toBeUndefined();

      // 2. Timer flush fails while a caller is already awaiting flush().
      await emitter.emitAgentMessage('c');
      await emitter.emitAgentMessage('d');
      const timerGate = createDeferred();
      sendUpdateSpy.mockReturnValueOnce(timerGate.promise);

      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS);
      const waitingFlush = emitter.flush();
      timerGate.reject(new Error('in-flight-timer-fail'));

      await expect(waitingFlush).rejects.toThrow('in-flight-timer-fail');
      await expect(emitter.flush()).resolves.toBeUndefined();
    });
  });

  describe('Session-style direct delivery and backgroundTurnContext snapshotting', () => {
    it('snapshots backgroundTurn at enqueue time and keeps non-coalesced sendUpdate ordered without re-entrancy', async () => {
      const sessionId = 'bg-session-1';
      const delivered: SessionUpdate[] = [];

      const sendUpdateDirect = async (update: SessionUpdate, raw = false) => {
        const execution = raw ? undefined : backgroundTurnContext.getStore();
        if (execution?.sessionId === sessionId && execution.active) {
          update = {
            ...update,
            _meta: { ...update._meta, backgroundTurn: { ...execution.turn } },
          };
        }
        delivered.push(update);
      };

      const sessionEmitter = new MessageEmitter(
        {
          sessionId,
          sendUpdate: (update) => sendUpdate(update),
        },
        (update) => sendUpdateDirect(update, true),
      );

      const sendUpdate = (update: SessionUpdate): Promise<void> =>
        sessionEmitter.runNonCoalesced(() => sendUpdateDirect(update));

      const turnA = {
        turnId: 'turn-a',
        taskId: 'task-a',
        kind: 'agent' as const,
        status: 'completed' as const,
        startedAt: 1_700_000_000_000,
      };
      const turnB = {
        turnId: 'turn-b',
        taskId: 'task-b',
        kind: 'shell' as const,
        status: 'completed' as const,
        startedAt: 1_700_000_001_000,
      };

      const storeA = { sessionId, turn: turnA, active: true };
      await backgroundTurnContext.run(storeA, async () => {
        await sessionEmitter.emitAgentThought('a1');
        await sessionEmitter.emitAgentThought('a2');
      });
      // Context A is now inactive; flushing inside context B must preserve turnA
      // on the buffered chunk rather than dropping or overwriting it with turnB.
      storeA.active = false;

      const storeB = { sessionId, turn: turnB, active: true };
      await backgroundTurnContext.run(storeB, async () => {
        await sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-b',
          title: 'Run',
          status: 'in_progress',
        } as SessionUpdate);
      });

      expect(delivered).toEqual([
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'a1' },
          _meta: { backgroundTurn: turnA },
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'a2' },
          _meta: { backgroundTurn: turnA },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-b',
          title: 'Run',
          status: 'in_progress',
          _meta: { backgroundTurn: turnB },
        },
      ]);
      sessionEmitter.dispose();
    });

    it('queues subsequent stream chunks behind an in-flight non-coalesced delivery', async () => {
      const gates: Array<ReturnType<typeof createDeferred>> = [];
      const order: string[] = [];
      const orderedEmitter = new MessageEmitter(
        {
          sessionId: 'ordered-session',
          sendUpdate: vi.fn(),
        },
        (update) => {
          order.push(`chunk:${textOf(update)}`);
          const gate = createDeferred();
          gates.push(gate);
          return gate.promise;
        },
      );

      // Start an in-flight non-coalesced tool_call via runNonCoalesced, then
      // synchronously emit a stream chunk while the tool_call is still pending.
      const toolGate = createDeferred();
      const toolPromise = orderedEmitter.runNonCoalesced(() => {
        order.push('tool_call');
        return toolGate.promise;
      });
      const chunkPromise = orderedEmitter.emitAgentMessage('after-tool');

      // 'after-tool' must NOT start before tool_call settles.
      expect(order).toEqual(['tool_call']);

      toolGate.resolve();
      await toolPromise;
      await vi.waitFor(() =>
        expect(order).toEqual(['tool_call', 'chunk:after-tool']),
      );

      gates[0].resolve();
      await chunkPromise;
      orderedEmitter.dispose();
    });

    it('invokes consecutive idle non-coalesced updates synchronously without microtask chaining', async () => {
      const seen: number[] = [];
      const idleEmitter = new MessageEmitter(ctx);
      const promises: Array<Promise<void>> = [];
      for (let i = 0; i < 16; i++) {
        promises.push(
          idleEmitter.runNonCoalesced(() => {
            seen.push(i);
            return Promise.resolve();
          }),
        );
      }
      // Every non-coalesced update fired synchronously in the same turn.
      expect(seen).toHaveLength(16);
      await Promise.all(promises);
      idleEmitter.dispose();
    });
  });

  it.each([
    { qwenDiscreteMessage: true },
    { usage: {} },
    { goalStatus: {} },
    { timestamp: new Date(1) },
  ])('dispatches repeated %j independently without a timer', async (meta) => {
    const c = new StreamDeltaCoalescer(sendUpdateSpy);
    for (const text of ['a', 'b', 'c']) {
      await c.enqueue({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: meta,
      });
    }
    expect(sendUpdateSpy.mock.calls.map(([u]) => textOf(u))).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(sendUpdateSpy.mock.calls.map(([u]) => u._meta)).toEqual([
      meta,
      meta,
      meta,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps hook blocks separate from a pending answer and the next reply', async () => {
    await emitter.emitAgentMessage('first');
    await emitter.emitAgentMessage('tail');
    await emitHookBlock(emitter, 'read_file', 'denied');
    await emitter.emitAgentMessage('next');
    expect(sendUpdateSpy.mock.calls.map(([u]) => textOf(u))).toEqual([
      'first',
      'tail',
      '✗ **PreToolUse blocked**: read_file - denied',
      'next',
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait on a later discrete frame behind a stream', async () => {
    const gate = createDeferred();
    const order: string[] = [];
    const c = new StreamDeltaCoalescer(async (u) => {
      order.push(textOf(u));
    });
    const a = c.runAfterFlush(async () => {
      await gate.promise;
      order.push('A');
    });
    const chunk = c.enqueue({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'chunk' },
    });
    const b = c.runAfterFlush(async () => {
      order.push('B');
    });
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['A', 'chunk', 'B']);
    await Promise.all([a, chunk, b]);
  });

  it.each([0, 24])(
    'delivers the next card independently and reports an unowned failure once after %i ms',
    async (elapsed) => {
      await emitter.emitAgentMessage('first');
      await emitter.emitAgentMessage('tail');
      sendUpdateSpy.mockRejectedValueOnce(new Error('late'));
      await vi.advanceTimersByTimeAsync(elapsed);
      await emitter.emitUserMessage('next');
      expect(textOf(sendUpdateSpy.mock.calls[2][0])).toBe('next');
      await expect(emitter.flush()).rejects.toThrow('late');
      await emitter.flush();
    },
  );

  it('suppresses queued deliveries after forced disposal', async () => {
    const gate = createDeferred();
    const a = emitter.runNonCoalesced(() => gate.promise);
    const b = emitter.emitAgentMessage('queued');
    const c = emitter.emitUserMessage('queued card');
    emitter.dispose();
    gate.resolve();
    await Promise.all([a, b, c]);
    expect(sendUpdateSpy).not.toHaveBeenCalled();
  });

  it('dispose delivers the buffered batch even with a delivery in flight', async () => {
    const gate = createDeferred();
    const delivered: string[] = [];
    const c = new StreamDeltaCoalescer(async (u) => {
      delivered.push(textOf(u));
      if (delivered.length === 1) await gate.promise;
    });
    const first = c.enqueue(delta('FIRST'));
    await c.enqueue(delta('SECOND'));
    const flushed = c.dispose();
    gate.resolve();
    await Promise.all([first, flushed]);
    expect(delivered).toEqual(['FIRST', 'SECOND']);
  });

  it('dispose surfaces a latched background-flush failure', async () => {
    await emitter.emitAgentMessage('first');
    await emitter.emitAgentMessage('second');
    sendUpdateSpy.mockRejectedValueOnce(new Error('timer-drain'));
    await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_COALESCE_WINDOW_MS);
    warnSpy.mockClear();
    emitter.dispose();
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to flush buffered message chunks (latched before dispose):',
      expect.any(Error),
    );
  });

  it('does not merge an audience-scoped content field into adjacent same-_meta siblings', async () => {
    const updates: SessionUpdate[] = [];
    const c = new StreamDeltaCoalescer(async (u) => {
      updates.push(u);
    });
    await c.enqueue(delta('p1'));
    await c.enqueue({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'SECRET',
        annotations: { audience: ['user'] },
      },
    } as unknown as SessionUpdate);
    await c.enqueue(delta('p2'));
    await c.flush();
    expect(updates.map((u) => textOf(u))).toEqual(['p1', 'SECRET', 'p2']);
    expect((updates[1] as unknown as { content: unknown }).content).toEqual({
      type: 'text',
      text: 'SECRET',
      annotations: { audience: ['user'] },
    });
    c.dispose();
  });

  it('flushes a partial batch before a chunk that overshoots the remaining 4 KiB room', async () => {
    const updates: SessionUpdate[] = [];
    const c = new StreamDeltaCoalescer(async (u) => {
      updates.push(u);
    });
    await c.enqueue(delta('x'));
    await c.enqueue(delta('a'.repeat(4000)));
    await c.enqueue(delta('b'.repeat(200)));
    await c.flush();
    expect(updates.map((u) => textOf(u).length)).toEqual([1, 4000, 200]);
    expect(updates.map((u) => textOf(u)[0])).toEqual(['x', 'a', 'b']);
    expect(vi.getTimerCount()).toBe(0);
    c.dispose();
  });

  it('propagates a failure on the overshoot boundary without truncating the batch', async () => {
    const c = new StreamDeltaCoalescer(sendUpdateSpy);
    await c.enqueue(delta('x'));
    await c.enqueue(delta('a'.repeat(4000)));
    sendUpdateSpy.mockRejectedValueOnce(new Error('boundary'));
    await expect(c.enqueue(delta('b'.repeat(200)))).rejects.toThrow('boundary');
    expect(textOf(sendUpdateSpy.mock.calls[1][0]).length).toBe(4000);
    c.dispose();
  });

  it('reconstructs 1,000 deltas identically with batching off and on', async () => {
    const tokens = Array.from({ length: 1000 }, (_, i) =>
      i % 7 === 0 ? '字' : `t${i % 13},`,
    );
    const expected = tokens.join('');
    for (const coalesce of [false, true]) {
      const frames: string[] = [];
      const c = new StreamDeltaCoalescer(async (u) => {
        frames.push(textOf(u));
      });
      for (const t of tokens) {
        const p = c.enqueue(delta(t));
        if (coalesce) await p;
      }
      await c.flush();
      expect(frames.join('')).toBe(expected);
      c.dispose();
    }
  });

  describe('coalesce: false opt-out', () => {
    it('emits every chunk immediately without buffering when disabled', async () => {
      const direct = new MessageEmitter(ctx, undefined, { coalesce: false });
      await direct.emitAgentMessage('x');
      await direct.emitAgentMessage('y');
      await direct.emitAgentMessage('z');
      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
      direct.dispose();
    });
  });
});
