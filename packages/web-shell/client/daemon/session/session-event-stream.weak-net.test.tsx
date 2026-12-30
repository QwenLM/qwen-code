/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonEvent,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { RestSseTransport } from '@qwen-code/sdk/daemon/transports';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  useDaemonTranscriptBlocks,
} from './DaemonSessionProvider.js';
import { DaemonWorkspaceProvider } from '../workspace/DaemonWorkspaceProvider.js';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from '../availability.js';
import { useDaemonAvailabilityController } from '../availability-context.js';
import type { DaemonConnectionState } from './types.js';

const encoder = new TextEncoder();

interface ControlledSseStream {
  readonly lastEventId: string | null;
  readonly connectReason: string | null;
  readonly signal: AbortSignal | null | undefined;
  readonly cancelled: boolean;
  pushRaw(text: string): void;
  pushEvent(event: DaemonEvent): void;
  close(): void;
}

function createFakeDaemonFetch(
  sessionId: string,
  streams: ControlledSseStream[],
) {
  let loadCount = 0;
  let healthCount = 0;
  const epoch = 'epoch-weak-net';
  const capabilities = {
    v: 1,
    mode: 'single',
    workspaceCwd: '/work/primary',
    features: [],
    modelServices: [],
  } as unknown as DaemonCapabilities;

  const fetchFn = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/health') {
      healthCount += 1;
      return Response.json({ status: 'ok' });
    }
    if (method === 'GET' && url.pathname === '/capabilities') {
      return Response.json(capabilities);
    }
    if (method === 'GET' && url.pathname === '/brand') {
      return new Response(null, { status: 404 });
    }
    if (
      method === 'POST' &&
      url.pathname === `/session/${encodeURIComponent(sessionId)}/load`
    ) {
      loadCount += 1;
      return Response.json({
        v: 1,
        sessionId,
        workspaceCwd: '/work/primary',
        compactedReplay: [],
        liveJournal: [],
        lastEventId: 0,
        eventEpoch: epoch,
        state: { sessionId, title: sessionId },
      });
    }
    if (
      method === 'GET' &&
      url.pathname === `/session/${encodeURIComponent(sessionId)}/events`
    ) {
      const headers = new Headers(init?.headers);
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          controller = ctrl;
        },
        cancel() {
          cancelled = true;
        },
      });
      const recorded: ControlledSseStream = {
        lastEventId: headers.get('last-event-id'),
        connectReason: url.searchParams.get('connectReason'),
        signal: init?.signal,
        get cancelled() {
          return cancelled;
        },
        pushRaw(text: string) {
          controller.enqueue(encoder.encode(text));
        },
        pushEvent(event: DaemonEvent) {
          const idPrefix = event.id !== undefined ? `id: ${event.id}\n` : '';
          controller.enqueue(
            encoder.encode(`${idPrefix}data: ${JSON.stringify(event)}\n\n`),
          );
        },
        close() {
          controller.close();
        },
      };
      streams.push(recorded);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'X-Qwen-Event-Epoch': epoch,
        },
      });
    }
    if (method === 'GET' && url.pathname.endsWith('/transcript')) {
      return Response.json({
        v: 1,
        sessionId,
        blocks: [],
        nextCursor: null,
        hasMore: false,
      });
    }
    if (method === 'GET' && url.pathname.endsWith('/context')) {
      return Response.json({
        v: 1,
        sessionId,
        workspaceCwd: '/work/primary',
        state: { configOptions: [] },
      });
    }
    if (method === 'GET' && url.pathname.endsWith('/supported-commands')) {
      return Response.json({ availableCommands: [], availableSkills: [] });
    }
    if (method === 'GET' && url.pathname.endsWith('/goal')) {
      return Response.json({ v: 2, goal: null, activity: 'idle' });
    }
    if (method === 'GET' && url.pathname === '/workspace/providers') {
      return Response.json({ v: 1, providers: [] });
    }
    return Response.json({});
  });

  return {
    fetchFn,
    capabilities,
    get loadCount() {
      return loadCount;
    },
    get healthCount() {
      return healthCount;
    },
  };
}

function collectText(blocks: readonly DaemonTranscriptBlock[]): string {
  return blocks
    .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
    .join('');
}

async function waitForCondition(
  check: () => boolean,
  maxTicks = 200,
): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error('Timed out waiting for weak-net session recovery condition');
}

const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  'visibilityState',
);

describe('DaemonSessionProvider weak-network SSE watchdog & foreground recovery', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let transport: RestSseTransport | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(
        document,
        'visibilityState',
        originalVisibilityDescriptor,
      );
    }
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    transport?.dispose();
    transport = null;
  });

  it('reconnects smoothly with Last-Event-ID on DaemonSseIdleTimeoutError without tripping global DaemonAvailability', async () => {
    const sessionId = 'sess-idle-watchdog';
    const streams: ControlledSseStream[] = [];
    const daemon = createFakeDaemonFetch(sessionId, streams);
    const baseUrl = 'http://daemon.weak-net.test';

    transport = new RestSseTransport(baseUrl, undefined, daemon.fetchFn, {
      sseReadIdleTimeoutMs: 120,
    });

    let latestConnection: DaemonConnectionState | undefined;
    let latestBlocks: readonly DaemonTranscriptBlock[] = [];
    let availability: DaemonAvailability | undefined;
    const observedAvailabilityStates: DaemonAvailabilityState[] = [];
    let subscribedAvailability = false;
    const Probe = () => {
      latestConnection = useDaemonConnection();
      latestBlocks = useDaemonTranscriptBlocks();
      const ctrl = useDaemonAvailabilityController();
      if (ctrl && !subscribedAvailability) {
        subscribedAvailability = true;
        availability = ctrl;
        ctrl.subscribe(() => {
          observedAvailabilityStates.push(ctrl.getSnapshot());
        });
      }
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl={baseUrl}
          fetch={daemon.fetchFn}
          transport={transport!}
          initialCapabilities={daemon.capabilities}
        >
          <DaemonSessionProvider
            sessionId={sessionId}
            workspaceCwd="/work/primary"
            autoConnect
            autoReconnect
            reconnectDelayMs={25}
            maxReconnectDelayMs={50}
            prefetchGitBranch={false}
            prefetchSkills={false}
          >
            <Probe />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });

    await waitForCondition(() => streams.length >= 1);
    streams[0]!.pushEvent({
      v: 1,
      id: 1,
      type: 'session_update',
      ts: 1,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'first-' },
      },
    } as DaemonEvent);

    await waitForCondition(() => collectText(latestBlocks).includes('first-'));

    // Stay silent beyond 120ms so RestSseTransport raises DaemonSseIdleTimeoutError.
    await waitForCondition(() => streams.length >= 2);

    expect(streams[0]!.cancelled).toBe(true);
    expect(streams[1]!.lastEventId).toBe('1');
    expect(availability?.getSnapshot()).toBe('available');
    expect(observedAvailabilityStates.every((s) => s === 'available')).toBe(
      true,
    );
    expect(daemon.loadCount).toBe(1);
    expect(daemon.healthCount).toBeGreaterThanOrEqual(1);

    streams[1]!.pushEvent({
      v: 1,
      id: 2,
      type: 'session_update',
      ts: 2,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'second' },
      },
    } as DaemonEvent);

    await waitForCondition(
      () =>
        latestConnection?.status === 'connected' &&
        collectText(latestBlocks).includes('first-second'),
    );
    expect(daemon.loadCount).toBe(1);
  });

  it('tracks heartbeat onActivity and smoothly rebuilds a stale SSE stream on foreground return', async () => {
    const sessionId = 'sess-foreground-stale';
    const streams: ControlledSseStream[] = [];
    const daemon = createFakeDaemonFetch(sessionId, streams);
    const baseUrl = 'http://daemon.foreground.test';

    transport = new RestSseTransport(baseUrl, undefined, daemon.fetchFn, {
      sseReadIdleTimeoutMs: 60_000,
    });

    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    let latestBlocks: readonly DaemonTranscriptBlock[] = [];
    const Probe = () => {
      latestBlocks = useDaemonTranscriptBlocks();
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl={baseUrl}
          fetch={daemon.fetchFn}
          transport={transport!}
          initialCapabilities={daemon.capabilities}
        >
          <DaemonSessionProvider
            sessionId={sessionId}
            workspaceCwd="/work/primary"
            autoConnect
            autoReconnect
            reconnectDelayMs={25}
            maxReconnectDelayMs={50}
            prefetchGitBranch={false}
            prefetchSkills={false}
          >
            <Probe />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });

    await waitForCondition(() => streams.length >= 1);
    streams[0]!.pushEvent({
      v: 1,
      id: 10,
      type: 'session_update',
      ts: 1,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'before-' },
      },
    } as DaemonEvent);
    await waitForCondition(() => collectText(latestBlocks).includes('before-'));

    // Advance 15s and push `: heartbeat\n\n` — onActivity refreshes lastActivityAt.
    clock += 15_000;
    streams[0]!.pushRaw(': heartbeat\n\n');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Advance another 10s (25s since event #10, but only 10s since heartbeat).
    // Returning to foreground must keep the healthy stream open.
    clock += 10_000;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(streams).toHaveLength(1);
    expect(streams[0]!.cancelled).toBe(false);

    // Advance past 20s since the heartbeat, then return to foreground ->
    // DaemonSessionProvider must smoothly rebuild with connectReason=resume + Last-Event-ID.
    clock += 15_000;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitForCondition(() => streams.length >= 2);
    expect(streams[0]!.cancelled).toBe(true);
    expect(streams[1]!.connectReason).toBe('resume');
    expect(streams[1]!.lastEventId).toBe('10');
    expect(daemon.loadCount).toBe(1);

    streams[1]!.pushEvent({
      v: 1,
      id: 11,
      type: 'session_update',
      ts: 2,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'after' },
      },
    } as DaemonEvent);
    await waitForCondition(() =>
      collectText(latestBlocks).includes('before-after'),
    );
  });

  it('replaces a stale multiplexed physical SSE stream on foreground return so resume opens a second GET with Last-Event-ID and delivers new events', async () => {
    const sessionId = 'sess-mux-foreground-stale';
    const epoch = 'epoch-mux-stale';
    const baseUrl = 'http://daemon.mux-foreground.test';
    const capabilities = {
      v: 1,
      mode: 'single',
      workspaceCwd: '/work/primary',
      features: ['session_events_multiplex'],
      modelServices: [],
    } as unknown as DaemonCapabilities;

    interface RecordedMuxGet {
      streamId: string;
      token: string;
      signal: AbortSignal | null | undefined;
      cancelled: boolean;
      pushRaw(text: string): void;
      pushMuxEvent(subId: string, event: DaemonEvent): void;
    }

    const muxGets: RecordedMuxGet[] = [];
    const muxPosts: Array<{
      streamId: string;
      subscriptionId: string;
      lastEventId: unknown;
      connectReason: unknown;
    }> = [];
    const muxDeletes: string[] = [];

    const fetchFn = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'GET' && url.pathname === '/health') {
        return Response.json({ status: 'ok' });
      }
      if (method === 'GET' && url.pathname === '/capabilities') {
        return Response.json(capabilities);
      }
      if (method === 'GET' && url.pathname === '/brand') {
        return new Response(null, { status: 404 });
      }
      if (method === 'POST' && url.pathname.endsWith('/load')) {
        return Response.json({
          v: 1,
          sessionId,
          workspaceCwd: '/work/primary',
          compactedReplay: [],
          liveJournal: [],
          lastEventId: 0,
          eventEpoch: epoch,
          state: { sessionId, title: sessionId },
        });
      }
      if (method === 'GET' && url.pathname === '/events/multiplex') {
        const idx = muxGets.length + 1;
        const streamId = `00000000-0000-4000-8000-00000000000${idx}`;
        const token = `mux-tok-${idx}`;
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            controller = ctrl;
          },
          cancel() {
            cancelled = true;
          },
        });
        const rec: RecordedMuxGet = {
          streamId,
          token,
          signal: init?.signal,
          get cancelled() {
            return cancelled;
          },
          pushRaw(text: string) {
            controller.enqueue(encoder.encode(text));
          },
          pushMuxEvent(subId: string, event: DaemonEvent) {
            controller.enqueue(
              encoder.encode(
                `event: mux_event\ndata: ${JSON.stringify({
                  v: 1,
                  type: 'mux_event',
                  subscriptionId: subId,
                  event,
                })}\n\n`,
              ),
            );
          },
        };
        muxGets.push(rec);
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Qwen-Sse-Stream-Id': streamId,
            'X-Qwen-Mux-Stream-Token': token,
          },
        });
      }
      const postMatch = url.pathname.match(
        /^\/events\/multiplex\/([^/]+)\/subscriptions$/,
      );
      if (method === 'POST' && postMatch) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        muxPosts.push({
          streamId: decodeURIComponent(postMatch[1]!),
          subscriptionId: String(parsed['subscriptionId']),
          lastEventId: parsed['lastEventId'],
          connectReason: parsed['connectReason'],
        });
        return Response.json({ ok: true, eventEpoch: epoch });
      }
      if (
        method === 'DELETE' &&
        url.pathname.startsWith('/events/multiplex/') &&
        url.pathname.includes('/subscriptions/')
      ) {
        muxDeletes.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname.endsWith('/transcript')) {
        return Response.json({
          v: 1,
          sessionId,
          blocks: [],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (method === 'GET' && url.pathname.endsWith('/context')) {
        return Response.json({
          v: 1,
          sessionId,
          workspaceCwd: '/work/primary',
          state: { configOptions: [] },
        });
      }
      if (method === 'GET' && url.pathname.endsWith('/supported-commands')) {
        return Response.json({ availableCommands: [], availableSkills: [] });
      }
      if (method === 'GET' && url.pathname.endsWith('/goal')) {
        return Response.json({ v: 2, goal: null, activity: 'idle' });
      }
      if (method === 'GET' && url.pathname === '/workspace/providers') {
        return Response.json({ v: 1, providers: [] });
      }
      return Response.json({});
    });

    let clock = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    transport = new RestSseTransport(baseUrl, undefined, fetchFn, {
      sseReadIdleTimeoutMs: 60_000,
    });
    transport.setMultiplexEnabled(true);

    let latestBlocks: readonly DaemonTranscriptBlock[] = [];
    const Probe = () => {
      latestBlocks = useDaemonTranscriptBlocks();
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl={baseUrl}
          fetch={fetchFn}
          transport={transport!}
          initialCapabilities={capabilities}
        >
          <DaemonSessionProvider
            sessionId={sessionId}
            workspaceCwd="/work/primary"
            autoConnect
            autoReconnect
            reconnectDelayMs={25}
            maxReconnectDelayMs={50}
            prefetchGitBranch={false}
            prefetchSkills={false}
          >
            <Probe />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });

    await waitForCondition(() => muxGets.length >= 1 && muxPosts.length >= 1);
    const firstSubId = muxPosts[0]!.subscriptionId;
    muxGets[0]!.pushMuxEvent(firstSubId, {
      v: 1,
      id: 10,
      type: 'session_update',
      ts: 1,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'mux-before-' },
      },
    } as DaemonEvent);
    muxGets[0]!.pushRaw(': heartbeat\n\n');
    await waitForCondition(() =>
      collectText(latestBlocks).includes('mux-before-'),
    );

    // Simulate 25s of silent half-open stall while backgrounded, then return to foreground.
    clock += 25_000;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitForCondition(() => muxGets.length >= 2 && muxPosts.length >= 2);
    expect(muxGets[0]!.signal?.aborted).toBe(true);
    expect(muxGets[1]!.streamId).not.toBe(muxGets[0]!.streamId);
    expect(muxPosts[1]!.streamId).toBe(muxGets[1]!.streamId);
    expect(muxPosts[1]!.lastEventId).toBe(10);
    expect(muxPosts[1]!.connectReason).toBe('resume');

    // Deliver event 11 on the fresh second multiplexed GET and confirm it renders.
    muxGets[1]!.pushMuxEvent(muxPosts[1]!.subscriptionId, {
      v: 1,
      id: 11,
      type: 'session_update',
      ts: 2,
      sessionId,
      data: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'mux-after' },
      },
    } as DaemonEvent);
    await waitForCondition(() =>
      collectText(latestBlocks).includes('mux-before-mux-after'),
    );
  });
});
