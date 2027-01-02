// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

function makeEvent(
  id: number,
  type: ManagedAgentSessionEvent['type'] = 'assistant_delta',
  data?: Record<string, unknown>,
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 10,
    type,
    sessionId: 'session-1',
    turnId: 'turn-1',
    data: data ?? { text: `chunk-${id}` },
  };
}

function makeTranscript(lastEventId: number): ManagedAgentSessionTranscript {
  return {
    events: Array.from({ length: lastEventId }, (_, index) =>
      makeEvent(index + 1),
    ),
    lastEventId,
  };
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
}

describe('useManagedSession streaming batching and polling optimizations', () => {
  beforeEach(() => {
    setDocumentHidden(false);
  });

  afterEach(() => {
    cleanupReact();
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('coalesces rapid delta bursts into a single render per animation frame in exact order', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });

    const queue: ManagedAgentSessionEvent[] = [];
    let wake: (() => void) | undefined;
    const pushEvents = (...items: ManagedAgentSessionEvent[]) => {
      queue.push(...items);
      wake?.();
      wake = undefined;
    };

    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockResolvedValue(makeTranscript(1)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        while (!opts.signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              opts.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            continue;
          }
          yield queue.shift()!;
        }
      },
    } as unknown as ManagedAgentProvider;

    let renders = 0;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      renders += 1;
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();
    expect(latest?.events.map((e) => e.id)).toEqual([1]);

    const rendersBeforeBurst = renders;
    await act(async () => {
      pushEvents(
        ...Array.from({ length: 20 }, (_, i) =>
          makeEvent(
            i + 2,
            i % 2 === 0 ? 'assistant_delta' : 'assistant_thought',
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // All 20 deltas are buffered for the next animation frame: zero extra renders yet.
    expect(frames.size).toBe(1);
    expect(renders).toBe(rendersBeforeBurst);
    expect(latest?.events.map((e) => e.id)).toEqual([1]);

    // Firing the single animation frame applies all 20 deltas in one render.
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(16);
    });

    expect(renders).toBe(rendersBeforeBurst + 1);
    expect(latest?.events.map((e) => e.id)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
  });

  it('flushes buffered deltas synchronously ahead of any non-delta event preserving strict order', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const cancelSpy = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelSpy);

    const queue: ManagedAgentSessionEvent[] = [];
    let wake: (() => void) | undefined;
    const pushEvents = (...items: ManagedAgentSessionEvent[]) => {
      queue.push(...items);
      wake?.();
      wake = undefined;
    };

    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockResolvedValue(makeTranscript(1)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        while (!opts.signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              opts.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            continue;
          }
          yield queue.shift()!;
        }
      },
    } as unknown as ManagedAgentProvider;

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();

    await act(async () => {
      pushEvents(
        makeEvent(2, 'assistant_delta', { text: 'A' }),
        makeEvent(3, 'assistant_delta', { text: 'B' }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(frames.size).toBe(1);
    expect(latest?.events.map((e) => e.id)).toEqual([1]);

    // A non-delta tool_requested event cancels the pending frame and flushes [2, 3, 4] synchronously.
    await act(async () => {
      pushEvents(makeEvent(4, 'tool_requested', { itemId: 'tool-1' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    expect(latest?.events.map((e) => [e.id, e.type])).toEqual([
      [1, 'assistant_delta'],
      [2, 'assistant_delta'],
      [3, 'assistant_delta'],
      [4, 'tool_requested'],
    ]);
  });

  it('cancels pending delta animation frames on unmount and session switch without stale writes', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const cancelSpy = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelSpy);

    const provider = {
      getSession: vi.fn().mockImplementation(async (sessionId: string) => ({
        sessionId,
      })),
      getTranscript: vi.fn().mockImplementation(async (sessionId: string) => ({
        events: [{ ...makeEvent(1), sessionId }],
        lastEventId: 1,
      })),
      async *subscribeEvents(sessionId: string, opts: { signal: AbortSignal }) {
        if (sessionId === 'session-1') {
          yield { ...makeEvent(2), sessionId };
        }
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve, { once: true }),
        );
      },
    } as unknown as ManagedAgentProvider;

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(provider, 'client-1', sessionId);
      return null;
    }

    const container = mountReact(<Probe sessionId="session-1" />);
    await flushReact();
    expect(frames.size).toBe(1);

    // Switch session before the animation frame fires: frame must be cancelled and dropped.
    const { rerenderReact } = await import('../../test/reactHarness');
    rerenderReact(container, <Probe sessionId="session-2" />);
    await flushReact();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    expect(latest?.sessionId).toBe('session-2');
    expect(latest?.events.map((e) => [e.sessionId, e.id])).toEqual([
      ['session-2', 1],
    ]);

    // Unmount with a pending delta frame on session-1: cancels the frame cleanly.
    rerenderReact(container, <Probe sessionId="session-1" />);
    await flushReact();
    expect(frames.size).toBe(1);
    cleanupReact();
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(0);
  });

  it('prevents buffered deltas already covered by an older Item page from resurrecting after loadOlder', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });

    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockImplementation(async (_id, opts) =>
        opts.before
          ? {
              events: [
                {
                  ...makeEvent(1, 'assistant_delta', {
                    itemId: 'old',
                    text: 'complete AB',
                  }),
                  assembledFromItem: true,
                },
              ],
              lastEventId: 12,
              history: 'items',
            }
          : {
              events: [
                {
                  ...makeEvent(10, 'assistant_delta', {
                    itemId: 'new',
                    text: 'new',
                  }),
                  assembledFromItem: true,
                },
              ],
              lastEventId: 10,
              olderCursor: 'older',
              history: 'items',
            },
      ),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        yield makeEvent(11, 'assistant_delta', { itemId: 'old', text: 'A' });
        yield makeEvent(12, 'assistant_delta', { itemId: 'old', text: 'B' });
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve, { once: true }),
        );
      },
    } as unknown as ManagedAgentProvider;

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();
    // Deltas 11 and 12 are still buffered inside the pending animation frame.
    expect(frames.size).toBe(1);

    await act(async () => {
      await latest!.loadOlder();
    });
    // Covered buffered deltas were filtered/dropped and pending frame cancelled.
    expect(frames.size).toBe(0);
    expect(latest?.events.map((e) => e.id)).toEqual([1, 10]);
  });

  it('falls back to timer flush when tab is hidden and flushes buffered deltas on visibilitychange', async () => {
    vi.useFakeTimers();
    const rafSpy = vi.fn(() => 1);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    setDocumentHidden(true);

    const provider = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockResolvedValue(makeTranscript(1)),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        yield makeEvent(2, 'assistant_delta', { text: 'hidden-chunk' });
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve, { once: true }),
        );
      },
    } as unknown as ManagedAgentProvider;

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();

    // While hidden, rAF is not used; fallback timer flushes after 16ms.
    expect(rafSpy).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(latest?.events.map((e) => e.id)).toEqual([1, 2]);
  });

  it('backs off summary polling from 3s to 15s while SSE is connected, restores 3s on disconnect, and refreshes immediately on reconnect and lifecycle events', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    let dropStream: (() => void) | undefined;
    let emitLifecycle: ((event: ManagedAgentSessionEvent) => void) | undefined;

    const getSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue(makeTranscript(1)),
      async *subscribeEvents(
        _id: string,
        opts: { signal: AbortSignal; onEstablished?: () => void },
      ) {
        attempt += 1;
        opts.onEstablished?.();
        if (attempt === 1) {
          await new Promise<void>((resolve, reject) => {
            dropStream = () => reject(new TypeError('stream dropped'));
            opts.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          return;
        }
        // Attempt 2: connected and delivers a turn lifecycle event on demand.
        while (!opts.signal.aborted) {
          const next = await new Promise<ManagedAgentSessionEvent | undefined>(
            (resolve) => {
              emitLifecycle = (event) => resolve(event);
              opts.signal.addEventListener('abort', () => resolve(undefined), {
                once: true,
              });
            },
          );
          if (!next) return;
          yield next;
        }
      },
    } as unknown as ManagedAgentProvider;

    function Probe() {
      useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();
    expect(getSession).toHaveBeenCalledTimes(1);

    // Connected SSE backs off summary poll to 15s: no extra polls at 3s..12s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(getSession).toHaveBeenCalledTimes(1);

    // At 15s, the connected reconciliation poll fires.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(getSession).toHaveBeenCalledTimes(2);

    // Drop the SSE stream: fallback polling resumes at 3s, and when SSE reconnects at +3s
    // it refreshes summary immediately.
    await act(async () => {
      dropStream?.();
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(attempt).toBe(2);
    expect(getSession.mock.calls.length).toBeGreaterThanOrEqual(3);
    const countAfterReconnect = getSession.mock.calls.length;

    // A turn lifecycle event over the connected stream triggers an immediate summary refresh
    // without waiting 15s.
    await act(async () => {
      emitLifecycle?.(makeEvent(2, 'completed', {}));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getSession).toHaveBeenCalledTimes(countAfterReconnect + 1);
  });

  it('pauses summary polling while document.hidden is true and polls immediately on visibility restore', async () => {
    vi.useFakeTimers();
    const getSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue(makeTranscript(1)),
      async *subscribeEvents(
        _id: string,
        opts: { signal: AbortSignal; onEstablished?: () => void },
      ) {
        opts.onEstablished?.();
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve, { once: true }),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;

    function Probe() {
      useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();
    expect(getSession).toHaveBeenCalledTimes(1);

    // Hide tab: zero summary polls even across 60s.
    setDocumentHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(getSession).toHaveBeenCalledTimes(1);

    // Return to tab: immediate summary poll fires on visibilitychange.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getSession).toHaveBeenCalledTimes(2);
  });
});
