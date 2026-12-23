// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupReact,
  flushReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

function ev(
  sessionId: string,
  id: number,
  type: ManagedAgentSessionEvent['type'] = 'assistant_delta',
  data?: Record<string, unknown>,
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 10,
    type,
    sessionId,
    turnId: 'turn-1',
    data: data ?? { text: `chunk-${id}` },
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

async function settle(): Promise<void> {
  for (let index = 0; index < 24; index++) await Promise.resolve();
}

/**
 * A rig whose animation frames are recorded but NEVER really cancelled: the
 * registry keeps every callback so the test can fire a frame the browser had
 * already dequeued when the session switched. That is the only way to observe
 * whether the flush path itself is session-safe.
 */
function makeRig() {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const cancelCalls: number[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    cancelCalls.push(id);
  });

  const transcripts = new Map<string, ManagedAgentSessionTranscript>();
  const pages = new Map<string, ManagedAgentSessionTranscript>();
  const queues = new Map<string, ManagedAgentSessionEvent[]>();
  const wakes = new Map<string, (() => void) | undefined>();
  const deferredPages: Array<{
    sessionId: string;
    resolve: (page: ManagedAgentSessionTranscript) => void;
  }> = [];
  // Sessions whose SSE reader stays parked on a slow network read even after
  // abort: the stream loop's teardown flush therefore has NOT drained the
  // buffer when a stale frame fires. This is the only condition under which
  // the flush path's own session guard is observable.
  const hold = new Set<string>();

  const provider = {
    getSession: vi.fn(async (sessionId: string) => ({ sessionId })),
    getTranscript: vi.fn(
      async (sessionId: string, opts: { before?: string }) => {
        if (opts.before) {
          const deferred = deferredPages.shift();
          if (deferred) {
            return new Promise<ManagedAgentSessionTranscript>((resolve) => {
              deferred.resolve = resolve;
            });
          }
          return pages.get(sessionId)!;
        }
        return transcripts.get(sessionId)!;
      },
    ),
    async *subscribeEvents(
      sessionId: string,
      opts: { signal: AbortSignal },
    ): AsyncGenerator<ManagedAgentSessionEvent> {
      const queue = queues.get(sessionId) ?? [];
      queues.set(sessionId, queue);
      while (!opts.signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wakes.set(sessionId, resolve);
            if (!hold.has(sessionId)) {
              opts.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            }
          });
          wakes.set(sessionId, undefined);
          continue;
        }
        yield queue.shift()!;
      }
    },
  } as unknown as ManagedAgentProvider;

  const deliver = async (
    sessionId: string,
    ...events: ManagedAgentSessionEvent[]
  ) => {
    const queue = queues.get(sessionId) ?? [];
    queues.set(sessionId, queue);
    queue.push(...events);
    wakes.get(sessionId)?.();
    wakes.set(sessionId, undefined);
    await act(async () => {
      await settle();
    });
  };

  const fireAllFrames = async () => {
    const pending = [...frames.values()];
    frames.clear();
    await act(async () => {
      for (const cb of pending) cb(16);
      await settle();
    });
  };

  return {
    provider,
    transcripts,
    pages,
    deferredPages,
    frames,
    cancelCalls,
    hold,
    deliver,
    fireAllFrames,
  };
}

describe('useManagedSession session-switch races with a pending delta flush', () => {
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

  it('never leaks session A deltas into B (or back into A) when a stale animation frame fires after a switch', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [ev('A', 1, 'assistant_delta', { text: 'A-base' })],
      lastEventId: 1,
    });
    rig.transcripts.set('B', {
      events: [ev('B', 1, 'assistant_delta', { text: 'B-base' })],
      lastEventId: 1,
    });

    // Both readers stay parked across the switch, so the stream loop's
    // teardown flush cannot be what drains A's buffer.
    rig.hold.add('A');
    rig.hold.add('B');

    const renders: Array<{ prop: string; ids: Array<[string, number]> }> = [];
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(rig.provider, 'client-1', sessionId);
      renders.push({
        prop: sessionId,
        ids: latest.events.map((event) => [event.sessionId, event.id]),
      });
      return null;
    }

    const container = mountReact(<Probe sessionId="A" />);
    await flushReact();
    expect(latest?.events.map((event) => event.id)).toEqual([1]);

    // Buffer a live delta for A: the frame is armed but has not fired.
    await rig.deliver('A', ev('A', 2, 'assistant_delta', { text: 'A-live' }));
    expect(rig.frames.size).toBe(1);
    expect(latest?.events.map((event) => event.id)).toEqual([1]);

    // Switch to B before the frame fires, then fire EVERY registered frame —
    // including the one the cleanup asked to cancel.
    rerenderReact(container, <Probe sessionId="B" />);
    await flushReact();
    await rig.fireAllFrames();

    expect(latest?.sessionId).toBe('B');
    expect(latest?.events.map((event) => [event.sessionId, event.id])).toEqual([
      ['B', 1],
    ]);

    // Back to A: a fresh bootstrap, no resurrection of B's rows.
    rerenderReact(container, <Probe sessionId="A" />);
    await flushReact();
    await rig.deliver('A', ev('A', 2, 'assistant_delta', { text: 'A-live' }));
    await rig.fireAllFrames();
    expect(latest?.sessionId).toBe('A');
    expect(latest?.events.map((event) => [event.sessionId, event.id])).toEqual([
      ['A', 1],
      ['A', 2],
    ]);

    // The switch also asked the browser to cancel A's pending frame.
    expect(rig.cancelCalls.length).toBeGreaterThanOrEqual(1);

    // No render ever exposed one session's rows under another session's prop.
    for (const render of renders) {
      for (const [eventSession] of render.ids) {
        expect(eventSession).toBe(render.prop);
      }
    }
  });

  it('drops a stale 16ms hidden-tab fallback timer callback fired after a session switch', async () => {
    setDocumentHidden(true);
    const rig = makeRig();
    rig.hold.add('A');
    rig.hold.add('B');
    const fallbackCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal(
      'setTimeout',
      (cb: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms === 16) fallbackCallbacks.push(cb);
        return realSetTimeout(cb, ms, ...rest);
      },
    );

    rig.transcripts.set('A', {
      events: [ev('A', 1, 'assistant_delta', { text: 'A-base' })],
      lastEventId: 1,
    });
    rig.transcripts.set('B', {
      events: [ev('B', 1, 'assistant_delta', { text: 'B-base' })],
      lastEventId: 1,
    });

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(rig.provider, 'client-1', sessionId);
      return null;
    }

    const container = mountReact(<Probe sessionId="A" />);
    await flushReact();
    await rig.deliver('A', ev('A', 2, 'assistant_delta', { text: 'A-hidden' }));
    // Hidden tab: the fallback timer path, not rAF.
    expect(rig.frames.size).toBe(0);
    expect(fallbackCallbacks.length).toBe(1);
    expect(latest?.events.map((event) => event.id)).toEqual([1]);

    rerenderReact(container, <Probe sessionId="B" />);
    await flushReact();

    // Fire the already-dequeued fallback callback belonging to A's effect.
    await act(async () => {
      for (const cb of fallbackCallbacks.splice(0)) cb();
      await settle();
    });

    expect(latest?.sessionId).toBe('B');
    expect(latest?.events.map((event) => [event.sessionId, event.id])).toEqual([
      ['B', 1],
    ]);
  });

  it('produces no further render or state write when a pending frame fires after unmount', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [ev('A', 1, 'assistant_delta', { text: 'A-base' })],
      lastEventId: 1,
    });

    let renders = 0;
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      renders += 1;
      latest = useManagedSession(rig.provider, 'client-1', 'A');
      return null;
    }

    mountReact(<Probe />);
    await flushReact();
    await rig.deliver('A', ev('A', 2, 'assistant_delta', { text: 'A-live' }));
    expect(rig.frames.size).toBe(1);
    const eventsBeforeUnmount = latest?.events;
    const rendersBeforeUnmount = renders;

    cleanupReact();
    await rig.fireAllFrames();

    expect(renders).toBe(rendersBeforeUnmount);
    expect(latest?.events).toBe(eventsBeforeUnmount);
    expect(latest?.events.map((event) => event.id)).toEqual([1]);
  });

  it('discards an in-flight loadOlder page when the session switches before it resolves', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [ev('A', 10, 'assistant_delta', { text: 'A-window' })],
      lastEventId: 10,
      olderCursor: 'a-cursor',
    });
    // B's window happens to expose the SAME opaque cursor string, so the
    // "cursor moved mid-flight" guard cannot be what rejects A's late page.
    rig.transcripts.set('B', {
      events: [ev('B', 1, 'assistant_delta', { text: 'B-base' })],
      lastEventId: 1,
      olderCursor: 'a-cursor',
    });
    const deferred: {
      sessionId: string;
      resolve: (page: ManagedAgentSessionTranscript) => void;
    } = { sessionId: 'A', resolve: () => {} };
    rig.deferredPages.push(deferred);

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      latest = useManagedSession(rig.provider, 'client-1', sessionId);
      return null;
    }

    const container = mountReact(<Probe sessionId="A" />);
    await flushReact();
    expect(latest?.olderCursor).toBe('a-cursor');

    let olderDone = false;
    await act(async () => {
      void latest!.loadOlder().then(() => {
        olderDone = true;
      });
      await settle();
    });
    expect(latest?.loadingOlder).toBe(true);

    rerenderReact(container, <Probe sessionId="B" />);
    await flushReact();
    expect(latest?.sessionId).toBe('B');
    expect(latest?.loadingOlder).toBe(false);

    // A's page resolves after the switch: it must not land in B's transcript.
    await act(async () => {
      deferred.resolve({
        events: [ev('A', 5, 'assistant_delta', { text: 'A-older' })],
        lastEventId: 5,
      });
      await settle();
    });
    expect(olderDone).toBe(true);
    expect(latest?.sessionId).toBe('B');
    expect(latest?.events.map((event) => [event.sessionId, event.id])).toEqual([
      ['B', 1],
    ]);
    expect(latest?.olderCursor).toBe('a-cursor');
  });
});

describe('useManagedSession loadOlder racing an in-flight delta buffer', () => {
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

  it('replaces already-merged raw deltas with the assembled Item page without duplicating text', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [
        {
          ...ev('A', 10, 'assistant_delta', { itemId: 'win', text: 'WIN' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 10,
      olderCursor: 'c1',
      history: 'items',
    });
    rig.pages.set('A', {
      events: [
        {
          ...ev('A', 2, 'assistant_delta', { itemId: 'old', text: 'OLD-AB' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 12,
      history: 'items',
    });

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(rig.provider, 'client-1', 'A');
      return null;
    }
    mountReact(<Probe />);
    await flushReact();

    // Two live deltas for the SAME Item the older page has since assembled.
    // Both frames fire, so the raw rows are already merged into state.
    await rig.deliver(
      'A',
      ev('A', 11, 'assistant_delta', { itemId: 'old', text: 'A' }),
    );
    await rig.fireAllFrames();
    await rig.deliver(
      'A',
      ev('A', 12, 'assistant_delta', { itemId: 'old', text: 'B' }),
    );
    await rig.fireAllFrames();
    expect(latest?.events.map((event) => event.id)).toEqual([10, 11, 12]);

    await act(async () => {
      await latest!.loadOlder();
      await settle();
    });

    // The page's assembled Item is the sole authority for ids <= 12: the raw
    // 'A' and 'B' rows must be gone, not appended to 'OLD-AB'.
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10]);
    const texts = latest?.events.map(
      (event) => (event.data as { text?: string }).text,
    );
    expect(texts).toEqual(['OLD-AB', 'WIN']);
  });

  it('flushes uncovered buffered deltas synchronously inside loadOlder so no live text is lost', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [
        {
          ...ev('A', 10, 'assistant_delta', { itemId: 'win', text: 'WIN' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 10,
      olderCursor: 'c1',
      history: 'items',
    });
    rig.pages.set('A', {
      events: [
        {
          ...ev('A', 2, 'assistant_delta', { itemId: 'old', text: 'OLD' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 5,
      history: 'items',
    });

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(rig.provider, 'client-1', 'A');
      return null;
    }
    mountReact(<Probe />);
    await flushReact();

    // Buffered deltas for an Item the page does NOT cover: they must survive.
    await rig.deliver(
      'A',
      ev('A', 11, 'assistant_delta', { itemId: 'fresh', text: 'F1' }),
      ev('A', 12, 'assistant_delta', { itemId: 'fresh', text: 'F2' }),
    );
    expect(rig.frames.size).toBe(1);
    const armed = [...rig.frames.keys()];
    expect(latest?.events.map((event) => event.id)).toEqual([10]);

    await act(async () => {
      await latest!.loadOlder();
      await settle();
    });

    // Flushed inside loadOlder: the armed frame was cancelled and the live
    // text is already present without waiting for another frame.
    for (const id of armed) expect(rig.cancelCalls).toContain(id);
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10, 11, 12]);
    expect(
      latest?.events.map((event) => (event.data as { text?: string }).text),
    ).toEqual(['OLD', 'WIN', 'F1', 'F2']);

    // Firing the stale frame afterwards must not duplicate the live text.
    await rig.fireAllFrames();
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10, 11, 12]);
  });

  it('suppresses a below-head replay for a paged Item but still appends a delta above the page head', async () => {
    const rig = makeRig();
    rig.transcripts.set('A', {
      events: [
        {
          ...ev('A', 10, 'assistant_delta', { itemId: 'win', text: 'WIN' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 10,
      olderCursor: 'c1',
      history: 'items',
    });
    rig.pages.set('A', {
      events: [
        {
          ...ev('A', 2, 'assistant_delta', { itemId: 'old', text: 'OLD-A' }),
          assembledFromItem: true,
        },
      ],
      lastEventId: 12,
      history: 'items',
    });

    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe() {
      latest = useManagedSession(rig.provider, 'client-1', 'A');
      return null;
    }
    mountReact(<Probe />);
    await flushReact();

    await rig.deliver(
      'A',
      ev('A', 11, 'assistant_delta', { itemId: 'old', text: 'A' }),
    );
    expect(rig.frames.size).toBe(1);
    const armed = [...rig.frames.keys()];

    await act(async () => {
      await latest!.loadOlder();
      await settle();
    });
    for (const id of armed) expect(rig.cancelCalls).toContain(id);
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10]);

    // A covered raw delta arrives above the stream cursor (11) but at/below
    // the page head (12): the recorded coverage must suppress it even though
    // the cursor guard lets it through.
    await rig.deliver(
      'A',
      ev('A', 12, 'assistant_delta', { itemId: 'old', text: 'B' }),
    );
    await rig.fireAllFrames();
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10]);

    // Above the page head: a genuinely new continuation of the same Item.
    await rig.deliver(
      'A',
      ev('A', 13, 'assistant_delta', { itemId: 'old', text: 'B' }),
    );
    await rig.fireAllFrames();
    expect(latest?.events.map((event) => event.id)).toEqual([2, 10, 13]);
    expect(
      latest?.events.map((event) => (event.data as { text?: string }).text),
    ).toEqual(['OLD-A', 'WIN', 'B']);
  });
});
