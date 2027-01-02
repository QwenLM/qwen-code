/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  DaemonSessionClient,
  SseMultiplexUnavailableError,
  type DaemonEvent,
} from '../../src/daemon/index.js';
import { RestSseTransport } from '../../src/daemon/transports.js';

const encoder = new TextEncoder();

interface ControlledBody {
  body: ReadableStream<Uint8Array>;
  push(text: string): void;
  close(): void;
  readonly cancelled: boolean;
}

function createControlledBody(): ControlledBody {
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
  return {
    body,
    push(text: string) {
      controller.enqueue(encoder.encode(text));
    },
    close() {
      controller.close();
    },
    get cancelled() {
      return cancelled;
    },
  };
}

function sseResponse(
  body: ReadableStream<Uint8Array>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', ...extraHeaders },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('P1: per-timeout multiplex isolation preserves workspace selector semantics', () => {
  type OwnershipCase = 'primary-only' | 'both-workspaces' | 'secondary-only';

  it.each<[OwnershipCase, number | undefined]>([
    ['primary-only', undefined],
    ['primary-only', 0],
    ['primary-only', 60_000],
    ['both-workspaces', undefined],
    ['both-workspaces', 0],
    ['both-workspaces', 60_000],
    ['secondary-only', undefined],
    ['secondary-only', 0],
    ['secondary-only', 60_000],
  ])(
    'preserves workspace=/work/secondary ownership and error contract for %s with sseReadIdleTimeoutMs=%s',
    async (ownership, timeoutOverride) => {
      const ownersBySession = new Map<string, string[]>();
      if (ownership === 'primary-only') {
        ownersBySession.set('shared-id', ['/work/primary']);
      } else if (ownership === 'both-workspaces') {
        ownersBySession.set('shared-id', ['/work/primary', '/work/secondary']);
      } else {
        ownersBySession.set('shared-id', ['/work/secondary']);
      }

      const muxStreams = new Map<string, ControlledBody>();
      const subscribedWorkspaces: string[] = [];
      let legacySingleSessionCalls = 0;

      // Mirror real serve route semantics:
      // - POST /events/multiplex/:streamId/subscriptions resolves `workspace`
      //   strictly against the selected runtime (sse-events-multiplex.ts:828-853).
      // - GET /session/:id/events has NO workspace parameter and resolves by
      //   sessionId alone, returning 500 ambiguous_session_owner when two
      //   workspaces own the same ID (sse-events.ts:483-497).
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/events/multiplex')) {
          const id = `00000000-0000-4000-8000-0000000000${String(muxStreams.size + 1).padStart(2, '0')}`;
          const body = createControlledBody();
          muxStreams.set(id, body);
          return sseResponse(body.body, {
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${muxStreams.size}`,
          });
        }
        const postMatch = url.match(
          /\/events\/multiplex\/([^/]+)\/subscriptions$/,
        );
        if (postMatch && init?.method === 'POST') {
          const streamId = decodeURIComponent(postMatch[1]!);
          const payload = JSON.parse(String(init.body)) as {
            sessionId: string;
            subscriptionId: string;
            workspace?: string;
          };
          const owners = ownersBySession.get(payload.sessionId) ?? [];
          if (!payload.workspace) {
            if (owners.length === 0) {
              return Response.json({ error: 'not found' }, { status: 404 });
            }
            if (owners.length > 1) {
              return Response.json(
                { code: 'ambiguous_session_owner' },
                { status: 500 },
              );
            }
            subscribedWorkspaces.push(owners[0]!);
          } else {
            if (!owners.includes(payload.workspace)) {
              return Response.json(
                { code: 'session_not_found' },
                { status: 404 },
              );
            }
            subscribedWorkspaces.push(payload.workspace);
          }
          const stream = muxStreams.get(streamId)!;
          queueMicrotask(() => {
            stream.push(
              `event: mux_event\ndata: ${JSON.stringify({
                v: 1,
                type: 'mux_event',
                subscriptionId: payload.subscriptionId,
                event: {
                  v: 1,
                  id: 1,
                  type: 'session_ready',
                  ts: 1,
                  sessionId: payload.sessionId,
                  data: { workspace: payload.workspace },
                },
              })}\n\n`,
            );
          });
          return Response.json({ ok: true, eventEpoch: 'ep-1' });
        }
        if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        const legacyMatch = url.match(/\/session\/([^/]+)\/events/);
        if (legacyMatch) {
          legacySingleSessionCalls += 1;
          const sid = decodeURIComponent(legacyMatch[1]!);
          const owners = ownersBySession.get(sid) ?? [];
          if (owners.length === 0) {
            return Response.json(
              { code: 'session_not_found' },
              { status: 404 },
            );
          }
          if (owners.length > 1) {
            return Response.json(
              { code: 'ambiguous_session_owner' },
              { status: 500 },
            );
          }
          subscribedWorkspaces.push(owners[0]!);
          const body = createControlledBody();
          queueMicrotask(() => {
            body.push(
              `id: 1\ndata: ${JSON.stringify({
                v: 1,
                id: 1,
                type: 'session_ready',
                ts: 1,
                sessionId: sid,
                data: { workspace: owners[0] },
              })}\n\n`,
            );
          });
          return sseResponse(body.body);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const transport = new RestSseTransport(
        'http://daemon.local',
        'secret',
        fetchFn,
      );
      transport.setMultiplexEnabled(true);
      const client = new DaemonClient({
        baseUrl: 'http://daemon.local',
        token: 'secret',
        transport,
      });
      const session = new DaemonSessionClient({
        client,
        session: {
          sessionId: 'shared-id',
          workspaceCwd: '/work/secondary',
        },
      });

      const ctrl = new AbortController();
      const events: DaemonEvent[] = [];
      let caught: unknown;
      try {
        for await (const ev of session.events({
          signal: ctrl.signal,
          ...(timeoutOverride !== undefined
            ? { sseReadIdleTimeoutMs: timeoutOverride }
            : {}),
        })) {
          events.push(ev);
          ctrl.abort();
        }
      } catch (err) {
        caught = err;
      }

      expect(legacySingleSessionCalls).toBe(0);
      if (ownership === 'primary-only') {
        expect(caught).toBeInstanceOf(DaemonHttpError);
        expect((caught as DaemonHttpError).status).toBe(404);
        expect(subscribedWorkspaces).toEqual([]);
      } else {
        expect(caught).toBeUndefined();
        expect(subscribedWorkspaces).toEqual(['/work/secondary']);
        expect(events).toHaveLength(1);
      }
      client.dispose();
    },
  );
});

describe('P2: ordinary re-subscription on shared mux does not disrupt sibling sessions', () => {
  it.each([0, 45_000, 60_000])(
    'keeps sibling session A alive and receiving events when session B re-subscribes after 21s silence (transport timeout=%dms)',
    async (transportTimeoutMs) => {
      vi.useFakeTimers();

      const muxGets: Array<{
        id: string;
        body: ControlledBody;
        signal: AbortSignal | null | undefined;
      }> = [];
      const activeSubBySession = new Map<
        string,
        { streamId: string; subId: string }
      >();
      const seenConnectReasons: Array<{ sessionId: string; reason: unknown }> =
        [];

      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/events/multiplex')) {
          const id = `00000000-0000-4000-8000-00000000010${muxGets.length + 1}`;
          const body = createControlledBody();
          muxGets.push({ id, body, signal: init?.signal });
          return sseResponse(body.body, {
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${muxGets.length}`,
          });
        }
        const postMatch = url.match(
          /\/events\/multiplex\/([^/]+)\/subscriptions$/,
        );
        if (postMatch && init?.method === 'POST') {
          const streamId = decodeURIComponent(postMatch[1]!);
          const payload = JSON.parse(String(init.body)) as {
            sessionId: string;
            subscriptionId: string;
            connectReason?: unknown;
          };
          seenConnectReasons.push({
            sessionId: payload.sessionId,
            reason: payload.connectReason,
          });
          activeSubBySession.set(payload.sessionId, {
            streamId,
            subId: payload.subscriptionId,
          });
          return Response.json({ ok: true, eventEpoch: 'ep-1' });
        }
        if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const transport = new RestSseTransport(
        'http://daemon.local',
        'secret',
        fetchFn,
        { sseReadIdleTimeoutMs: transportTimeoutMs },
      );
      transport.setMultiplexEnabled(true);
      const client = new DaemonClient({
        baseUrl: 'http://daemon.local',
        token: 'secret',
        transport,
      });

      const sessionA = new DaemonSessionClient({
        client,
        session: { sessionId: 'sess-a', workspaceCwd: '/work/primary' },
      });
      const sessionB = new DaemonSessionClient({
        client,
        session: { sessionId: 'sess-b', workspaceCwd: '/work/primary' },
      });

      const ctrlA = new AbortController();
      const ctrlB1 = new AbortController();
      let readyA!: () => void;
      let readyB1!: () => void;
      const readyAP = new Promise<void>((r) => (readyA = r));
      const readyB1P = new Promise<void>((r) => (readyB1 = r));
      const eventsA: number[] = [];
      let errA: unknown;

      const runA = (async () => {
        for await (const ev of sessionA.events({
          signal: ctrlA.signal,
          onEventStreamReady: () => readyA(),
        })) {
          if (ev.id !== undefined) eventsA.push(ev.id);
        }
      })().catch((e) => {
        errA = e;
      });

      const runB1 = (async () => {
        for await (const _ of sessionB.events({
          signal: ctrlB1.signal,
          onEventStreamReady: () => readyB1(),
        })) {
          /* drain */
        }
      })();

      await Promise.all([readyAP, readyB1P]);
      expect(muxGets).toHaveLength(1);

      // Cancel B, stay silent 21s (< 45s / 60s / disabled), then re-subscribe B
      // normally (DaemonSessionClient automatically sets diagnostic connectReason='resume',
      // with NO minStreamActivityAt).
      ctrlB1.abort();
      await runB1;
      await vi.advanceTimersByTimeAsync(21_000);

      const ctrlB2 = new AbortController();
      let readyB2!: () => void;
      const readyB2P = new Promise<void>((r) => (readyB2 = r));
      const runB2 = (async () => {
        for await (const _ of sessionB.events({
          signal: ctrlB2.signal,
          onEventStreamReady: () => readyB2(),
        })) {
          /* drain */
        }
      })();
      await readyB2P;

      // Confirm B indeed sent diagnostic connectReason='resume', yet GET #1 stayed alive.
      expect(seenConnectReasons.at(-1)).toEqual({
        sessionId: 'sess-b',
        reason: 'resume',
      });
      expect(muxGets).toHaveLength(1);
      expect(muxGets[0]!.signal?.aborted).toBe(false);
      expect(errA).toBeUndefined();

      // Session A must still receive the next event on original GET #1.
      const subA = activeSubBySession.get('sess-a')!;
      muxGets[0]!.body.push(
        `event: mux_event\ndata: ${JSON.stringify({
          v: 1,
          type: 'mux_event',
          subscriptionId: subA.subId,
          event: {
            v: 1,
            id: 42,
            type: 'turn_complete',
            ts: 2,
            sessionId: 'sess-a',
            data: {},
          },
        })}\n\n`,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(eventsA).toEqual([42]);

      ctrlA.abort();
      ctrlB2.abort();
      await Promise.all([runA, runB2]);
      expect(errA).toBeUndefined();
      client.dispose();
    },
  );
});

describe('P1: isolated per-timeout mux unavailability does not strip workspace selection from healthy buckets', () => {
  it('keeps workspace-scoped mux routing on the healthy default bucket (and resets the failed 60s bucket) after a 60s mux connect TypeError + legacy 404', async () => {
    const ownersBySession = new Map<string, string[]>([
      ['primary', ['/work/primary']],
      ['sec-live', ['/work/secondary']],
    ]);

    const muxStreams = new Map<string, ControlledBody>();
    let muxGetAttempts = 0;
    let dropSecondMuxGet = true;
    const legacyCalls: string[] = [];
    const muxPosts: Array<{
      streamId: string;
      sessionId: string;
      workspace?: string;
      subId: string;
    }> = [];

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGetAttempts += 1;
        // Simulate step 2: the second mux GET (for the 60_000ms bucket) drops with TypeError.
        if (dropSecondMuxGet && muxGetAttempts === 2) {
          dropSecondMuxGet = false;
          throw new TypeError('simulated second mux GET disconnect');
        }
        const id = `00000000-0000-4000-8000-00000000020${muxGetAttempts}`;
        const body = createControlledBody();
        muxStreams.set(id, body);
        return sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': id,
          'X-Qwen-Mux-Stream-Token': `tok-${muxGetAttempts}`,
        });
      }
      const postMatch = url.match(
        /\/events\/multiplex\/([^/]+)\/subscriptions$/,
      );
      if (postMatch && init?.method === 'POST') {
        const streamId = decodeURIComponent(postMatch[1]!);
        const payload = JSON.parse(String(init.body)) as {
          sessionId: string;
          subscriptionId: string;
          workspace?: string;
        };
        muxPosts.push({
          streamId,
          sessionId: payload.sessionId,
          workspace: payload.workspace,
          subId: payload.subscriptionId,
        });
        const owners = ownersBySession.get(payload.sessionId) ?? [];
        if (payload.workspace && !owners.includes(payload.workspace)) {
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        if (owners.length === 0) {
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        return Response.json({ ok: true, eventEpoch: 'ep-1' });
      }
      if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      const legacyMatch = url.match(/\/session\/([^/]+)\/events/);
      if (legacyMatch) {
        const sid = decodeURIComponent(legacyMatch[1]!);
        legacyCalls.push(sid);
        const owners = ownersBySession.get(sid) ?? [];
        if (owners.length === 0) {
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        const body = createControlledBody();
        queueMicrotask(() => {
          body.push(
            `id: 99\ndata: ${JSON.stringify({
              v: 1,
              id: 99,
              type: 'session_ready',
              ts: 1,
              sessionId: sid,
              data: { leakedFrom: owners[0] },
            })}\n\n`,
          );
        });
        return sseResponse(body.body);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      token: 'secret',
      transport,
    });

    // Step 1: Keep a default-timeout secondary subscription active, and confirm
    // subscribing to primary-only `primary` with workspace=/work/secondary returns 404.
    const liveCtrl = new AbortController();
    let liveReady!: () => void;
    const liveReadyP = new Promise<void>((r) => (liveReady = r));
    const liveEvents: number[] = [];
    const liveSession = new DaemonSessionClient({
      client,
      session: { sessionId: 'sec-live', workspaceCwd: '/work/secondary' },
    });
    const runLive = (async () => {
      for await (const ev of liveSession.events({
        signal: liveCtrl.signal,
        onEventStreamReady: () => liveReady(),
      })) {
        if (ev.id !== undefined) liveEvents.push(ev.id);
      }
    })();
    await liveReadyP;

    const primaryProbe1 = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    let err1: unknown;
    try {
      for await (const _ of primaryProbe1.events()) {
        /* empty */
      }
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(DaemonHttpError);
    expect((err1 as DaemonHttpError).status).toBe(404);
    expect(legacyCalls).toEqual([]);

    // Step 2: A non-workspace call on the 60_000ms bucket hits a mux GET TypeError
    // and falls back to legacy GET /session/missing/events -> 404.
    let err2: unknown;
    try {
      for await (const _ of client.subscribeEvents('missing', {
        sseReadIdleTimeoutMs: 60_000,
      })) {
        /* empty */
      }
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(DaemonHttpError);
    expect((err2 as DaemonHttpError).status).toBe(404);
    expect(legacyCalls).toEqual(['missing']);

    // Step 3: Retry `primary` on the default timeout — must STILL use the healthy
    // default mux with workspace=/work/secondary and return 404 (never hit legacy GET
    // or receive primary's events).
    const primaryProbe2 = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    const leakedEvents: DaemonEvent[] = [];
    let err3: unknown;
    const probe3Ctrl = new AbortController();
    try {
      for await (const ev of primaryProbe2.events({
        signal: probe3Ctrl.signal,
      })) {
        leakedEvents.push(ev);
        probe3Ctrl.abort();
      }
    } catch (e) {
      err3 = e;
    }
    expect(leakedEvents).toEqual([]);
    expect(err3).toBeInstanceOf(DaemonHttpError);
    expect((err3 as DaemonHttpError).status).toBe(404);
    expect(legacyCalls).toEqual(['missing']);
    expect(muxPosts.at(-1)).toMatchObject({
      sessionId: 'primary',
      workspace: '/work/secondary',
    });

    // Original healthy default mux still delivers secondary events.
    const livePost = muxPosts.find((p) => p.sessionId === 'sec-live')!;
    muxStreams.get(livePost.streamId)!.push(
      `event: mux_event\ndata: ${JSON.stringify({
        v: 1,
        type: 'mux_event',
        subscriptionId: livePost.subId,
        event: {
          v: 1,
          id: 7,
          type: 'turn_complete',
          ts: 2,
          sessionId: 'sec-live',
          data: {},
        },
      })}\n\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(liveEvents).toEqual([7]);

    // Step 4: Retrying `primary` on the previously degraded 60_000ms bucket also
    // recovers mux routing with workspace=/work/secondary -> 404 instead of leaking.
    const primaryProbe60k = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    let err4: unknown;
    const probe4Ctrl = new AbortController();
    try {
      for await (const _ of primaryProbe60k.events({
        signal: probe4Ctrl.signal,
        sseReadIdleTimeoutMs: 60_000,
      })) {
        probe4Ctrl.abort();
      }
    } catch (e) {
      err4 = e;
    }
    expect(err4).toBeInstanceOf(DaemonHttpError);
    expect((err4 as DaemonHttpError).status).toBe(404);
    expect(legacyCalls).toEqual(['missing']);

    liveCtrl.abort();
    await runLive;
    client.dispose();
  });

  it('releases temporary mux unavailability even when fallback throws SseFramingError (non-SSE proxy page)', async () => {
    let muxAttempts = 0;
    let legacyCalls = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxAttempts += 1;
        if (muxAttempts === 1) throw new TypeError('transient proxy reset');
        const body = createControlledBody();
        return sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': '00000000-0000-4000-8000-000000000301',
          'X-Qwen-Mux-Stream-Token': 'tok-ok',
        });
      }
      if (url.includes('/subscriptions') && init?.method === 'POST') {
        return Response.json({ code: 'session_not_found' }, { status: 404 });
      }
      if (url.includes('/session/')) {
        legacyCalls += 1;
        return new Response('<html>502 maintenance</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      token: 'secret',
      transport,
    });

    await expect(
      (async () => {
        for await (const _ of client.subscribeEvents('primary', {
          sseReadIdleTimeoutMs: 60_000,
        })) {
          /* empty */
        }
      })(),
    ).rejects.toThrow(/expected text\/event-stream/i);
    expect(legacyCalls).toBe(1);

    // Next attempt on the same 60_000ms bucket must retry mux (not stay stuck on legacy).
    let secondErr: unknown;
    try {
      for await (const _ of client.subscribeEvents('primary', {
        sseReadIdleTimeoutMs: 60_000,
      })) {
        /* empty */
      }
    } catch (e) {
      secondErr = e;
    }
    expect(secondErr).toBeInstanceOf(DaemonHttpError);
    expect((secondErr as DaemonHttpError).status).toBe(404);
    expect(muxAttempts).toBe(2);
    expect(legacyCalls).toBe(1);
    client.dispose();
  });

  it('refuses legacy fallback for workspace-scoped subscriptions on failing mux connect AND during an in-flight fallback window, then recovers to 404', async () => {
    const ownersBySession = new Map<string, string[]>([
      ['primary', ['/work/primary']],
      ['sec-live', ['/work/secondary']],
    ]);

    const muxStreams = new Map<string, ControlledBody>();
    let muxGetAttempts = 0;
    const dropOnAttempt = new Set<number>([2, 3]);
    const legacyCalls: string[] = [];
    const primarySubscriptions: string[] = [];
    let releaseMissingFallback!: () => void;
    const missingFallbackGate = new Promise<void>((r) => {
      releaseMissingFallback = r;
    });
    let missingFallbackStarted!: () => void;
    const missingFallbackStartedP = new Promise<void>((r) => {
      missingFallbackStarted = r;
    });
    const muxPosts: Array<{
      streamId: string;
      sessionId: string;
      workspace?: string;
      subId: string;
    }> = [];

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGetAttempts += 1;
        if (dropOnAttempt.has(muxGetAttempts)) {
          throw new TypeError(`mux GET #${muxGetAttempts} disconnected`);
        }
        const id = `00000000-0000-4000-8000-00000000040${muxGetAttempts}`;
        const body = createControlledBody();
        muxStreams.set(id, body);
        return sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': id,
          'X-Qwen-Mux-Stream-Token': `tok-${muxGetAttempts}`,
        });
      }
      const postMatch = url.match(
        /\/events\/multiplex\/([^/]+)\/subscriptions$/,
      );
      if (postMatch && init?.method === 'POST') {
        const streamId = decodeURIComponent(postMatch[1]!);
        const payload = JSON.parse(String(init.body)) as {
          sessionId: string;
          subscriptionId: string;
          workspace?: string;
        };
        muxPosts.push({
          streamId,
          sessionId: payload.sessionId,
          workspace: payload.workspace,
          subId: payload.subscriptionId,
        });
        const owners = ownersBySession.get(payload.sessionId) ?? [];
        if (payload.workspace && !owners.includes(payload.workspace)) {
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        if (owners.length === 0) {
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        if (owners.includes('/work/primary') && !payload.workspace) {
          primarySubscriptions.push('mux-no-ws');
        }
        return Response.json({ ok: true, eventEpoch: 'ep-1' });
      }
      if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      const legacyMatch = url.match(/\/session\/([^/]+)\/events/);
      if (legacyMatch) {
        const sid = decodeURIComponent(legacyMatch[1]!);
        legacyCalls.push(sid);
        if (sid === 'missing') {
          missingFallbackStarted();
          await missingFallbackGate;
          return Response.json({ code: 'session_not_found' }, { status: 404 });
        }
        const owners = ownersBySession.get(sid) ?? [];
        if (owners.includes('/work/primary')) {
          primarySubscriptions.push(`legacy:${sid}`);
        }
        const body = createControlledBody();
        queueMicrotask(() => {
          body.push(
            `id: 88\ndata: ${JSON.stringify({
              v: 1,
              id: 88,
              type: 'session_ready',
              ts: 1,
              sessionId: sid,
              data: { leakedFrom: owners[0] },
            })}\n\n`,
          );
        });
        return sseResponse(body.body);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);
    const client = new DaemonClient({
      baseUrl: 'http://daemon.local',
      token: 'secret',
      transport,
    });

    // Keep default-timeout secondary subscription active.
    const liveCtrl = new AbortController();
    let liveReady!: () => void;
    const liveReadyP = new Promise<void>((r) => (liveReady = r));
    const liveEvents: number[] = [];
    const liveSession = new DaemonSessionClient({
      client,
      session: { sessionId: 'sec-live', workspaceCwd: '/work/secondary' },
    });
    const runLive = (async () => {
      for await (const ev of liveSession.events({
        signal: liveCtrl.signal,
        onEventStreamReady: () => liveReady(),
      })) {
        if (ev.id !== undefined) liveEvents.push(ev.id);
      }
    })();
    await liveReadyP;

    // Scenario A: Direct connect failure on 60_000ms bucket for workspace-scoped
    // `primary` must throw retryable SseMultiplexUnavailableError, never call legacy GET.
    const primaryA = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    const leakedA: DaemonEvent[] = [];
    let errA: unknown;
    const ctrlA = new AbortController();
    try {
      for await (const ev of primaryA.events({
        signal: ctrlA.signal,
        sseReadIdleTimeoutMs: 60_000,
      })) {
        leakedA.push(ev);
        ctrlA.abort();
      }
    } catch (e) {
      errA = e;
    }
    expect(leakedA).toEqual([]);
    expect(errA).toBeInstanceOf(SseMultiplexUnavailableError);
    expect((errA as SseMultiplexUnavailableError).retryable).toBe(true);
    expect(legacyCalls).toEqual([]);
    expect(primarySubscriptions).toEqual([]);

    // Scenario B: A non-workspace call (`missing`) on the 60_000ms bucket fails mux
    // GET #3 and parks inside its legacy fallback window; a concurrent workspace-scoped
    // `primary` call on the same 60_000ms bucket must also refuse legacy fallback.
    let missingErr: unknown;
    const missingTask = (async () => {
      for await (const _ of client.subscribeEvents('missing', {
        sseReadIdleTimeoutMs: 60_000,
      })) {
        /* empty */
      }
    })().catch((e) => {
      missingErr = e;
    });
    await missingFallbackStartedP;

    const primaryB = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    const leakedB: DaemonEvent[] = [];
    let errB: unknown;
    const ctrlB = new AbortController();
    try {
      for await (const ev of primaryB.events({
        signal: ctrlB.signal,
        sseReadIdleTimeoutMs: 60_000,
      })) {
        leakedB.push(ev);
        ctrlB.abort();
      }
    } catch (e) {
      errB = e;
    }
    expect(leakedB).toEqual([]);
    expect(errB).toBeInstanceOf(SseMultiplexUnavailableError);
    expect((errB as SseMultiplexUnavailableError).retryable).toBe(true);
    expect(legacyCalls).toEqual(['missing']);
    expect(primarySubscriptions).toEqual([]);

    // Release `missing` 404 fallback.
    releaseMissingFallback();
    await missingTask;
    expect(missingErr).toBeInstanceOf(DaemonHttpError);
    expect((missingErr as DaemonHttpError).status).toBe(404);

    // Scenario C: Once mux recovers (GET #4), retrying `primary` with 60_000ms uses
    // mux with workspace=/work/secondary and returns 404, while default mux still streams.
    const primaryC = new DaemonSessionClient({
      client,
      session: { sessionId: 'primary', workspaceCwd: '/work/secondary' },
    });
    let errC: unknown;
    try {
      for await (const _ of primaryC.events({ sseReadIdleTimeoutMs: 60_000 })) {
        /* empty */
      }
    } catch (e) {
      errC = e;
    }
    expect(errC).toBeInstanceOf(DaemonHttpError);
    expect((errC as DaemonHttpError).status).toBe(404);
    expect(primarySubscriptions).toEqual([]);
    expect(legacyCalls).toEqual(['missing']);
    expect(muxPosts.at(-1)).toMatchObject({
      sessionId: 'primary',
      workspace: '/work/secondary',
    });

    const livePost = muxPosts.find((p) => p.sessionId === 'sec-live')!;
    muxStreams.get(livePost.streamId)!.push(
      `event: mux_event\ndata: ${JSON.stringify({
        v: 1,
        type: 'mux_event',
        subscriptionId: livePost.subId,
        event: {
          v: 1,
          id: 19,
          type: 'turn_complete',
          ts: 2,
          sessionId: 'sec-live',
          data: {},
        },
      })}\n\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(liveEvents).toEqual([19]);

    liveCtrl.abort();
    await runLive;
    client.dispose();
  });
});
