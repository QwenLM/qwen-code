/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { EventsError } from '@modelcontextprotocol/client/ext/events';
import type {
  EventOccurrence,
  EventsClientExtension,
  EventSubscription,
} from '@modelcontextprotocol/client/ext/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitorRegistry } from '../../services/monitorRegistry.js';
import { MCPServerStatus } from '../../tools/mcp-status.js';
import {
  MAX_EVENT_SUBSCRIPTIONS,
  MAX_READ_EVENTS,
  MAX_SUBSCRIPTION_NOTICES,
  MAX_UNATTENDED_NOTICES,
  MAX_UNREAD_BYTES,
  MAX_UNREAD_EVENTS,
  McpEventSubscriptions,
  CONNECTION_ATTACH_WAIT_MS,
  UNREAD_NOTICE_INTERVAL_MS,
} from './event-subscriptions.js';

/** A scripted SDK subscription: the test pushes events or ends it. */
class FakeStream {
  cursor: string | null;
  readonly deliveryMode = 'push' as const;
  /** How many events the consumer has taken. */
  taken = 0;
  private readonly queue: Array<EventOccurrence | Error | 'done'> = [];
  private wake?: () => void;
  readonly cancel = vi.fn(async () => this.put('done'));

  constructor(cursor: string | null = 'c0') {
    this.cursor = cursor;
  }

  private put(item: EventOccurrence | Error | 'done') {
    this.queue.push(item);
    this.wake?.();
  }

  push(n: number, secret = 'payload from the server'): void {
    this.put({
      eventId: `e${n}`,
      name: 'issue.created',
      timestamp: '2026-12-20T00:00:00Z',
      data: { n, secret },
    } as EventOccurrence);
  }

  fail(error: Error): void {
    this.put(error);
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.queue.length === 0) {
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
      const item = this.queue.shift()!;
      if (item === 'done') return;
      if (item instanceof Error) throw item;
      this.taken++;
      this.cursor = `c${(item.data as { n: number }).n}`;
      yield item;
    }
  }
}

const closed = () =>
  new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');
const request = (overrides = {}) => ({
  server: 'tracker',
  connectionId: 'original',
  event: 'issue.created',
  description: 'new issues',
  ...overrides,
});
/** Lets the subscription loops run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('McpEventSubscriptions', () => {
  let monitors: MonitorRegistry;
  let subscriptions: McpEventSubscriptions;
  let streams: FakeStream[];
  let events: {
    supported: boolean;
    subscribe: ReturnType<typeof vi.fn>;
  };
  let serverStatus: (
    server: string,
    status: MCPServerStatus | undefined,
  ) => void;
  let configured: boolean;
  let connectionId: string;
  let attached: boolean;
  let connected: boolean;
  const stopListening = vi.fn();
  const notified = vi.fn();
  const never = new AbortController().signal;

  beforeEach(() => {
    vi.useFakeTimers();
    notified.mockReset();
    stopListening.mockReset();
    streams = [];
    configured = true;
    connectionId = 'original';
    attached = true;
    connected = true;
    events = {
      supported: true,
      subscribe: vi.fn(async (options: { cursor?: string | null }) => {
        const stream = new FakeStream(options.cursor ?? 'c0');
        streams.push(stream);
        return stream as unknown as EventSubscription;
      }),
    };
    monitors = new MonitorRegistry();
    monitors.setNotificationCallback(notified);
    subscriptions = new McpEventSubscriptions({
      monitors,
      outputFile: (id) => `/tmp/${id}.log`,
      hasServer: () => configured,
      serverConfigId: () => (configured ? 'tracker-config' : undefined),
      eventsClient: (server) =>
        server === 'tracker' && attached
          ? {
              client: events as unknown as EventsClientExtension,
              connectionId,
              connected,
            }
          : undefined,
      onServerStatus: (listener) => {
        serverStatus = listener;
        return stopListening;
      },
    });
  });

  afterEach(() => {
    monitors.abortAll({ notify: false });
    vi.useRealTimers();
  });

  it('registers a task without an idle timeout that names its source', async () => {
    const id = await subscriptions.subscribe(
      request({ arguments: { label: 'bug' } }),
      never,
    );

    expect(events.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'issue.created',
        arguments: { label: 'bug' },
        cursor: null,
      }),
    );
    expect(monitors.get(id)).toMatchObject({
      status: 'running',
      command: 'MCP events: tracker / issue.created',
      description: 'new issues',
      idleTimeoutMs: 0,
      maxEvents: MAX_SUBSCRIPTION_NOTICES,
      source: { type: 'mcp_events', server: 'tracker', event: 'issue.created' },
    });
  });

  it('notifies once with a count and no server data, and hands the events to read()', async () => {
    const id = await subscriptions.subscribe(request(), never);
    streams[0].push(1);
    streams[0].push(2);
    await settle();

    expect(notified).toHaveBeenCalledTimes(1);
    const [display, model] = notified.mock.calls[0];
    expect(display).toBe(
      'MCP events "new issues": 1 unread. Get them with mcp_events, action "read".',
    );
    expect(model).not.toContain('payload from the server');

    expect(subscriptions.read()).toEqual({
      groups: [
        {
          id,
          server: 'tracker',
          event: 'issue.created',
          description: 'new issues',
          gap: false,
          events: [
            expect.objectContaining({ eventId: 'e1' }),
            expect.objectContaining({ eventId: 'e2' }),
          ],
        },
      ],
      remaining: 0,
    });
    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
  });

  it('repeats the notice every minute while events stay unread, and not after a read', async () => {
    await subscriptions.subscribe(request(), never);
    streams[0].push(1);
    await settle();
    streams[0].push(2);
    await vi.advanceTimersByTimeAsync(UNREAD_NOTICE_INTERVAL_MS);

    expect(notified).toHaveBeenCalledTimes(2);
    expect(notified.mock.calls[1][0]).toContain('2 unread');

    subscriptions.read();
    await vi.advanceTimersByTimeAsync(3 * UNREAD_NOTICE_INTERVAL_MS);
    expect(notified).toHaveBeenCalledTimes(2);

    streams[0].push(3);
    await settle();
    expect(notified).toHaveBeenCalledTimes(3);
  });

  it('stops taking events when the unread buffer is full and goes on after a read', async () => {
    await subscriptions.subscribe(request(), never);
    for (let n = 1; n <= MAX_UNREAD_EVENTS + 20; n++) streams[0].push(n);
    await settle();

    expect(streams[0].taken).toBe(MAX_UNREAD_EVENTS);

    const first = subscriptions.read();
    expect(first.groups[0].events).toHaveLength(MAX_READ_EVENTS);
    await settle();
    expect(streams[0].taken).toBe(MAX_UNREAD_EVENTS + 20);
    expect(subscriptions.read().remaining).toBe(
      MAX_UNREAD_EVENTS + 20 - 2 * MAX_READ_EVENTS,
    );
  });

  it('stops taking events when the unread bytes reach the cap and goes on after a read', async () => {
    await subscriptions.subscribe(request(), never);
    const large = 'x'.repeat(10 * 1024);
    for (let n = 1; n <= 40; n++) streams[0].push(n, large);
    await settle();

    const before = streams[0].taken;
    expect(before).toBeLessThan(40);
    expect(before * large.length).toBeGreaterThanOrEqual(
      MAX_UNREAD_BYTES - large.length,
    );

    const { groups } = subscriptions.read();
    expect(groups[0].events.length).toBeGreaterThan(1);
    await settle();
    expect(streams[0].taken).toBe(before + groups[0].events.length);
  });

  it('starts each read at the next subscription, so a busy one cannot starve another', async () => {
    const busy = await subscriptions.subscribe(request(), never);
    const quiet = await subscriptions.subscribe(
      request({ description: 'quiet' }),
      never,
    );
    for (let n = 1; n <= 2 * MAX_READ_EVENTS; n++) streams[0].push(n);
    streams[1].push(1);
    await settle();

    expect(subscriptions.read().groups.map((g) => g.id)).toEqual([busy]);
    expect(subscriptions.read().groups.map((g) => g.id)).toEqual([quiet, busy]);
  });

  it('reports a gap once, with the next read', async () => {
    await subscriptions.subscribe(request(), never);
    const { onGap } = events.subscribe.mock.calls[0][0];
    onGap('c9');

    streams[0].push(1);
    await settle();
    expect(notified.mock.calls[0][0]).toContain(
      '1 unread, and some may have been missed.',
    );

    expect(subscriptions.read().groups).toEqual([
      expect.objectContaining({ gap: true, events: [expect.anything()] }),
    ]);
    expect(subscriptions.read().groups).toEqual([]);
  });

  it.each([true, false])(
    'ends even with a full buffer when the server becomes unavailable (configured=%s)',
    async (stillConfigured) => {
      const id = await subscriptions.subscribe(request(), never);
      for (let n = 1; n <= MAX_UNREAD_EVENTS; n++) streams[0].push(n);
      await settle();
      expect(streams[0].taken).toBe(MAX_UNREAD_EVENTS);
      events.supported = false;
      streams[0].fail(closed());
      configured = stillConfigured;
      serverStatus(
        'tracker',
        configured ? MCPServerStatus.CONNECTED : undefined,
      );
      await settle();

      expect(monitors.get(id)).toMatchObject({
        status: 'failed',
        error: configured
          ? 'MCP server "tracker" reconnected without events.'
          : 'MCP server "tracker" was removed or disabled.',
      });
      expect(streams[0].cancel).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(UNREAD_NOTICE_INTERVAL_MS);
      expect(notified).toHaveBeenCalledTimes(2);

      if (stillConfigured) {
        const ids: string[] = [];
        while (ids.length < MAX_UNREAD_EVENTS) {
          const { groups, remaining } = subscriptions.read();
          expect(groups[0]?.events).toHaveLength(MAX_READ_EVENTS);
          ids.push(...groups[0].events.map((event) => event.eventId));
          expect(remaining).toBe(MAX_UNREAD_EVENTS - ids.length);
        }
        expect(ids).toEqual(
          Array.from({ length: MAX_UNREAD_EVENTS }, (_, i) => `e${i + 1}`),
        );
      }
      expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
    },
  );

  it('subscribes again from the cursor when the server reconnects after its connection closed', async () => {
    const id = await subscriptions.subscribe(request(), never);
    streams[0].push(1);
    streams[0].push(2);
    await settle();
    events.supported = false;
    streams[0].fail(closed());
    await settle();

    expect(monitors.get(id)?.status).toBe('running');
    expect(events.subscribe).toHaveBeenCalledTimes(1);

    serverStatus('other', MCPServerStatus.CONNECTED);
    serverStatus('tracker', MCPServerStatus.CONNECTING);
    await settle();
    expect(events.subscribe).toHaveBeenCalledTimes(1);

    events.supported = true;
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    await settle();

    expect(events.subscribe).toHaveBeenCalledTimes(2);
    expect(events.subscribe.mock.calls[1][0]).toMatchObject({
      name: 'issue.created',
      cursor: 'c2',
    });
    expect(stopListening).not.toHaveBeenCalled();
    streams[1].push(3);
    await settle();
    expect(subscriptions.read().groups[0].events).toHaveLength(3);
    expect(monitors.get(id)?.status).toBe('running');
  });

  it.each(['with Events', 'without Events', 'never attached'] as const)(
    'waits for the session to take up a connection the server reports first (%s)',
    async (replacement) => {
      const id = await subscriptions.subscribe(request(), never);
      streams[0].push(1);
      await settle();
      attached = false;
      streams[0].fail(closed());
      serverStatus('tracker', MCPServerStatus.CONNECTED);
      await settle();
      await vi.advanceTimersByTimeAsync(CONNECTION_ATTACH_WAIT_MS / 2);
      expect(monitors.get(id)?.status).toBe('running');
      expect(events.subscribe).toHaveBeenCalledTimes(1);

      attached = replacement !== 'never attached';
      events.supported = replacement === 'with Events';
      await vi.advanceTimersByTimeAsync(CONNECTION_ATTACH_WAIT_MS / 2);

      if (events.supported) {
        expect(monitors.get(id)?.status).toBe('running');
        expect(events.subscribe).toHaveBeenCalledTimes(2);
        expect(events.subscribe.mock.calls[1][0]).toMatchObject({
          cursor: 'c1',
        });
      } else {
        expect(monitors.get(id)).toMatchObject({
          status: 'failed',
          error: 'MCP server "tracker" reconnected without events.',
        });
        expect(notified).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.stringContaining('reconnected without events.'),
          expect.objectContaining({ monitorId: id, status: 'failed' }),
        );
        expect(events.subscribe).toHaveBeenCalledTimes(1);
        expect(subscriptions.read().groups[0]?.events).toEqual([
          expect.objectContaining({ eventId: 'e1' }),
        ]);
      }
    },
  );

  it.each([false, true])(
    'keeps waiting when the server disconnects again (attached=%s)',
    async (hasConnection) => {
      const id = await subscriptions.subscribe(request(), never);
      attached = false;
      streams[0].fail(closed());
      serverStatus('tracker', MCPServerStatus.CONNECTED);
      attached = hasConnection;
      events.supported = false;
      serverStatus('tracker', MCPServerStatus.DISCONNECTED);
      await vi.advanceTimersByTimeAsync(CONNECTION_ATTACH_WAIT_MS * 2);

      expect(monitors.get(id)?.status).toBe('running');
      expect(events.subscribe).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    "waits for its own connection when another session's reconnects first (with Events: %s)",
    async (withEvents) => {
      const id = await subscriptions.subscribe(request(), never);
      streams[0].push(1);
      await settle();
      events.supported = false;
      connected = false;
      streams[0].fail(closed());
      serverStatus('tracker', MCPServerStatus.CONNECTING);
      serverStatus('tracker', MCPServerStatus.CONNECTED);
      await vi.advanceTimersByTimeAsync(CONNECTION_ATTACH_WAIT_MS / 2);
      expect(monitors.get(id)?.status).toBe('running');
      expect(events.subscribe).toHaveBeenCalledTimes(1);

      events.supported = withEvents;
      connected = true;
      serverStatus('tracker', MCPServerStatus.CONNECTED);
      await settle();

      expect(monitors.get(id)?.status).toBe(withEvents ? 'running' : 'failed');
      expect(events.subscribe).toHaveBeenCalledTimes(withEvents ? 2 : 1);
      expect(events.subscribe.mock.calls[1]?.[0].cursor).toBe(
        withEvents ? 'c1' : undefined,
      );
    },
  );

  it('marks a gap when a subscription without a cursor is made again', async () => {
    events.subscribe.mockImplementationOnce(async () => {
      const stream = new FakeStream(null);
      streams.push(stream);
      return stream as unknown as EventSubscription;
    });
    await subscriptions.subscribe(request(), never);
    Object.defineProperty(streams[0], 'cursor', { value: null });
    streams[0].fail(closed());
    await settle();

    expect(events.subscribe).toHaveBeenCalledTimes(2);
    expect(subscriptions.read().groups[0]).toMatchObject({ gap: true });
  });

  it('does not forward arguments or a cursor to a replacement server', async () => {
    const id = await subscriptions.subscribe(
      request({ arguments: { label: 'bug' } }),
      never,
    );
    streams[0].push(1);
    await settle();
    events.supported = false;
    streams[0].fail(closed());
    await settle();
    connectionId = 'replacement';
    events.supported = true;
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    await settle();

    expect(events.subscribe).toHaveBeenCalledTimes(1);
    expect(monitors.get(id)?.status).toBe('failed');
    expect(monitors.get(id)?.error).toContain('changed');
  });

  it('ends when its server leaves the session while it waits', async () => {
    const id = await subscriptions.subscribe(request(), never);
    events.supported = false;
    streams[0].fail(closed());
    await settle();
    configured = false;
    serverStatus('tracker', undefined);
    await settle();

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'MCP server "tracker" was removed or disabled.',
    });
    expect(stopListening).toHaveBeenCalledTimes(1);
  });

  it('ends when its server was removed while the stream was still open', async () => {
    const id = await subscriptions.subscribe(request(), never);
    configured = false;
    streams[0].fail(closed());
    await settle();

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'MCP server "tracker" was removed or disabled.',
    });
    expect(events.subscribe).toHaveBeenCalledTimes(1);
  });

  it('tries again when the server reconnected while a subscribe request was pending', async () => {
    const id = await subscriptions.subscribe(request(), never);
    let fail!: (error: Error) => void;
    events.subscribe.mockImplementationOnce(
      () => new Promise<EventSubscription>((_, reject) => (fail = reject)),
    );
    streams[0].fail(closed());
    await settle();
    expect(events.subscribe).toHaveBeenCalledTimes(2);

    // The only status change arrives before the pending request fails.
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    fail(closed());
    await settle();

    expect(events.subscribe).toHaveBeenCalledTimes(3);
    expect(events.subscribe.mock.calls[2][0]).toMatchObject({ cursor: 'c0' });
    expect(monitors.get(id)?.status).toBe('running');
    expect(stopListening).not.toHaveBeenCalled();
  });

  it('ends when its server reconnects without events', async () => {
    const id = await subscriptions.subscribe(request(), never);
    events.supported = false;
    streams[0].fail(closed());
    await settle();
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    await settle();

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'MCP server "tracker" reconnected without events.',
    });
  });

  it('waits for the next connection when the client is not connected yet', async () => {
    const id = await subscriptions.subscribe(request(), never);
    events.subscribe.mockRejectedValueOnce(
      new SdkError(SdkErrorCode.NotConnected, 'Not connected'),
    );
    streams[0].fail(closed());
    await settle();

    expect(events.subscribe).toHaveBeenCalledTimes(2);
    expect(monitors.get(id)?.status).toBe('running');
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    await settle();
    expect(events.subscribe).toHaveBeenCalledTimes(3);
    expect(monitors.get(id)?.status).toBe('running');
  });

  it('keeps waiting when the client stops offering events while it subscribes again', async () => {
    const id = await subscriptions.subscribe(request(), never);
    events.subscribe.mockImplementationOnce(async () => {
      events.supported = false;
      throw new Error('Server does not support the events extension');
    });
    streams[0].fail(closed());
    await settle();

    expect(monitors.get(id)?.status).toBe('running');
    events.supported = true;
    serverStatus('tracker', MCPServerStatus.CONNECTED);
    await settle();
    expect(events.subscribe).toHaveBeenCalledTimes(3);
    expect(monitors.get(id)?.status).toBe('running');
  });

  it('ends when the server ends the subscription', async () => {
    const id = await subscriptions.subscribe(request(), never);
    await streams[0].cancel();
    await settle();

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'The server ended the subscription.',
    });
  });

  it('keeps remote failure text out of automatic turns', async () => {
    const id = await subscriptions.subscribe(request(), never);
    streams[0].fail(new EventsError('forbidden', 'remote failure details'));
    await settle();

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'MCP event subscription failed (forbidden).',
    });
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified.mock.calls[0][1]).toContain('forbidden');
    expect(notified.mock.calls[0][1]).not.toContain('remote failure details');
    expect(notified.mock.calls[0][2]).toMatchObject({ status: 'failed' });
  });

  it.each([
    ['the server ends it', () => streams[0].cancel()],
    ['it fails', () => streams[0].fail(new EventsError('notFound', 'gone'))],
    ['its deadline passes', () => vi.advanceTimersByTimeAsync(5000)],
  ])('keeps its unread events readable when %s', async (_name, finish) => {
    const id = await subscriptions.subscribe(
      request({ timeoutMs: 5000 }),
      never,
    );
    streams[0].push(1);
    streams[0].push(2);
    await settle();
    await finish();
    await settle();

    expect(monitors.get(id)?.status).toBe('failed');
    const [group] = subscriptions.read().groups;
    expect(group).toMatchObject({ id, server: 'tracker' });
    expect(group.events.map((event) => event.eventId)).toEqual(['e1', 'e2']);
    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
  });

  it('ends at its deadline', async () => {
    const id = await subscriptions.subscribe(
      request({ timeoutMs: 5000 }),
      never,
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(monitors.get(id)?.status).toBe('running');
    await vi.advanceTimersByTimeAsync(1);

    expect(monitors.get(id)).toMatchObject({
      status: 'failed',
      error: 'The subscription reached its deadline.',
    });
    expect(streams[0].cancel).toHaveBeenCalled();
  });

  it('clears unread events from finished subscriptions on stopAll()', async () => {
    const id = await subscriptions.subscribe(
      request({ timeoutMs: 5000 }),
      never,
    );
    streams[0].push(1);
    await vi.advanceTimersByTimeAsync(5000);

    subscriptions.stopAll('The session switched to YOLO mode.');

    expect(monitors.get(id)?.error).toBe(
      'The subscription reached its deadline.',
    );
    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
  });

  it('keeps unread events after the finished subscription loses its connection', async () => {
    await subscriptions.subscribe(request({ timeoutMs: 5000 }), never);
    streams[0].push(1);
    await vi.advanceTimersByTimeAsync(5000);

    attached = false;
    subscriptions.discardInvalidCompleted();

    expect(subscriptions.read().groups[0]?.events[0]?.eventId).toBe('e1');
  });

  it('stops at the notice limit and delivers the last event exactly once', async () => {
    const id = await subscriptions.subscribe(request(), never);
    for (let n = 1; n <= MAX_SUBSCRIPTION_NOTICES; n++) {
      subscriptions.attended();
      streams[0].push(n);
      await settle();
      expect(subscriptions.read().groups[0]?.events).toEqual([
        expect.objectContaining({ eventId: `e${n}` }),
      ]);
    }

    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
    expect(monitors.get(id)).toMatchObject({
      status: 'completed',
      error: 'Max events reached',
    });
    expect(streams[0].cancel).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('while nobody sends a message', () => {
    const texts = () => notified.mock.calls.map(([text]) => String(text));
    const PAUSE = 'now pause until the user sends a message';

    /** Sends events that are read at once, each with a notice of its own. */
    async function notices(count: number, stream = streams[0]) {
      for (let n = 1; n <= count; n++) {
        stream.push(n);
        await settle();
        subscriptions.read();
      }
    }

    it('pauses the notices of all subscriptions together, and says so in the last one', async () => {
      await subscriptions.subscribe(request(), never);
      await subscriptions.subscribe(request({ description: 'other' }), never);
      await notices(MAX_UNATTENDED_NOTICES - 1);
      expect(texts().join()).not.toContain(PAUSE);

      await notices(3, streams[1]);
      await notices(3);

      expect(texts()).toHaveLength(MAX_UNATTENDED_NOTICES);
      expect(texts().at(-1)).toContain('"other": 1 unread.');
      expect(texts().at(-1)).toContain(PAUSE);
    });

    it('counts the reminders of events that stay unread', async () => {
      await subscriptions.subscribe(request(), never);
      streams[0].push(1);
      await vi.advanceTimersByTimeAsync(60 * UNREAD_NOTICE_INTERVAL_MS);

      expect(texts()).toHaveLength(MAX_UNATTENDED_NOTICES);
    });

    it('keeps collecting events, and tells of them once a person is there', async () => {
      await subscriptions.subscribe(request(), never);
      await subscriptions.subscribe(request({ description: 'quiet' }), never);
      await notices(MAX_UNATTENDED_NOTICES);
      notified.mockClear();
      for (let n = 1; n <= MAX_UNREAD_EVENTS + 20; n++) streams[0].push(n);
      await vi.advanceTimersByTimeAsync(10 * UNREAD_NOTICE_INTERVAL_MS);
      expect(notified).not.toHaveBeenCalled();
      expect(streams[0].taken).toBe(MAX_UNATTENDED_NOTICES + MAX_UNREAD_EVENTS);

      subscriptions.attended();

      expect(texts()).toEqual([
        expect.stringContaining(`"new issues": ${MAX_UNREAD_EVENTS} unread.`),
      ]);
      expect(texts()[0]).not.toContain(PAUSE);
      await vi.advanceTimersByTimeAsync(UNREAD_NOTICE_INTERVAL_MS);
      expect(texts()).toHaveLength(2);
      const read = [];
      for (let page; (page = subscriptions.read().groups[0]); await settle()) {
        read.push(...page.events.map(({ eventId }) => eventId));
      }
      expect(read).toEqual(
        Array.from({ length: MAX_UNREAD_EVENTS + 20 }, (_, n) => `e${n + 1}`),
      );
    });

    it('starts counting again with each message, without a notice of its own', async () => {
      await subscriptions.subscribe(request(), never);
      await notices(MAX_UNATTENDED_NOTICES - 2);
      streams[0].push(1);
      await settle();
      subscriptions.attended();
      expect(texts()).toHaveLength(MAX_UNATTENDED_NOTICES - 1);
      subscriptions.read();

      await notices(MAX_UNATTENDED_NOTICES + 5);

      expect(texts()).toHaveLength(2 * MAX_UNATTENDED_NOTICES - 1);
    });

    it('starts again when a person approves another subscription', async () => {
      await subscriptions.subscribe(request(), never);
      await notices(MAX_UNATTENDED_NOTICES);
      streams[0].push(1);
      await settle();
      notified.mockClear();

      await subscriptions.subscribe(request({ description: 'other' }), never);
      await notices(1, streams[1]);

      expect(texts()).toEqual([
        expect.stringContaining('"new issues": 1 unread.'),
        expect.stringContaining('"other": 1 unread.'),
      ]);
    });

    it('still reports the end of a subscription', async () => {
      const id = await subscriptions.subscribe(request(), never);
      await notices(MAX_UNATTENDED_NOTICES);
      notified.mockClear();
      streams[0].push(1);
      await settle();
      await streams[0].cancel();
      await settle();

      expect(notified).toHaveBeenCalledTimes(1);
      expect(notified.mock.calls[0]?.[1]).toContain(
        'The server ended the subscription.',
      );
      expect(monitors.get(id)?.status).toBe('failed');
      expect(subscriptions.read().groups[0]?.events).toHaveLength(1);
    });
  });

  it('cancels the SDK subscription when the task is stopped', async () => {
    const id = await subscriptions.subscribe(request(), never);
    streams[0].push(1);
    await settle();

    monitors.cancel(id, { notify: false });
    await settle();

    expect(streams[0].cancel).toHaveBeenCalledTimes(1);
    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
    await vi.advanceTimersByTimeAsync(UNREAD_NOTICE_INTERVAL_MS);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it('ends every subscription with the reason on stopAll()', async () => {
    const a = await subscriptions.subscribe(request(), never);
    const b = await subscriptions.subscribe(request(), never);
    streams[0].push(1);
    await settle();

    subscriptions.stopAll('The session switched to YOLO mode.');

    for (const id of [a, b]) {
      expect(monitors.get(id)).toMatchObject({
        status: 'failed',
        error: 'The session switched to YOLO mode.',
      });
    }
    expect(streams.every((s) => s.cancel.mock.calls.length === 1)).toBe(true);
    expect(subscriptions.read()).toEqual({ groups: [], remaining: 0 });
  });

  it(`refuses more than ${MAX_EVENT_SUBSCRIPTIONS} subscriptions, and frees the slot of an ended one`, async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_EVENT_SUBSCRIPTIONS; i++) {
      ids.push(await subscriptions.subscribe(request(), never));
    }
    await expect(subscriptions.subscribe(request(), never)).rejects.toThrow(
      'already has 8 event subscriptions',
    );

    monitors.cancel(ids[0], { notify: false });
    await expect(subscriptions.subscribe(request(), never)).resolves.toBeTypeOf(
      'string',
    );
  });

  it('refuses a server that offers no events on its connection', async () => {
    events.supported = false;
    await expect(subscriptions.subscribe(request(), never)).rejects.toThrow(
      'MCP server "tracker" does not offer events on its current connection.',
    );
    await expect(
      subscriptions.subscribe(request({ server: 'unknown' }), never),
    ).rejects.toThrow('does not offer events');
    expect(monitors.getAll()).toEqual([]);
  });

  it('passes on a refusal of the server and registers no task', async () => {
    events.subscribe.mockRejectedValueOnce(
      new Error('Invalid arguments for event issue.created'),
    );
    await expect(subscriptions.subscribe(request(), never)).rejects.toThrow(
      'Invalid arguments for event issue.created',
    );
    expect(monitors.getAll()).toEqual([]);
  });

  it('stops waiting when the call is cancelled and cancels a subscription that arrives later', async () => {
    let arrive!: (stream: EventSubscription) => void;
    const late = new FakeStream();
    events.subscribe.mockImplementationOnce(
      () => new Promise<EventSubscription>((resolve) => (arrive = resolve)),
    );
    const call = new AbortController();
    const subscribing = subscriptions.subscribe(request(), call.signal);
    subscribing.catch(() => {});
    await settle();

    call.abort(new Error('cancelled by the user'));
    await expect(subscribing).rejects.toThrow('cancelled by the user');
    expect(monitors.getAll()).toEqual([]);

    arrive(late as unknown as EventSubscription);
    await settle();
    expect(late.cancel).toHaveBeenCalledTimes(1);
  });
});
