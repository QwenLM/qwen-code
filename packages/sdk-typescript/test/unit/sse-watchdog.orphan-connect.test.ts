/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonHttpError, type DaemonEvent } from '../../src/daemon/index.js';
import { RestSseTransport } from '../../src/daemon/transports.js';

const encoder = new TextEncoder();

interface ControlledBody {
  body: ReadableStream<Uint8Array>;
  push(text: string): void;
}

function createControlledBody(): ControlledBody {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    body,
    push(text: string) {
      controller.enqueue(encoder.encode(text));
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

type OrphanFailure = 'typeerror' | '404' | 'timeout';

function createOrphanHarness(failure: OrphanFailure) {
  const muxBodies = new Map<string, ControlledBody>();
  const postedWorkspaces: Array<string | undefined> = [];
  const legacyCalls: string[] = [];
  let muxGets = 0;
  let resolveOrphan!: (res: Response) => void;
  let rejectOrphan!: (err: unknown) => void;
  const orphanGate = new Promise<Response>((resolve, reject) => {
    resolveOrphan = resolve;
    rejectOrphan = reject;
  });
  let notifyFirstGet!: () => void;
  const firstGetStarted = new Promise<void>((r) => (notifyFirstGet = r));

  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/events/multiplex')) {
      muxGets += 1;
      if (muxGets === 1) {
        notifyFirstGet();
        if (failure === 'timeout') {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(
                init?.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              ),
            );
          });
        }
        return orphanGate;
      }
      const id = `00000000-0000-4000-8000-00000000000${muxGets}`;
      const body = createControlledBody();
      muxBodies.set(id, body);
      return Promise.resolve(
        sseResponse(body.body, {
          'X-Qwen-Sse-Stream-Id': id,
          'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
        }),
      );
    }
    const postMatch = url.match(/\/events\/multiplex\/([^/]+)\/subscriptions$/);
    if (postMatch && init?.method === 'POST') {
      const streamId = decodeURIComponent(postMatch[1]!);
      const payload = JSON.parse(String(init.body)) as {
        sessionId: string;
        subscriptionId: string;
        workspace?: string;
      };
      postedWorkspaces.push(payload.workspace);
      const body = muxBodies.get(streamId);
      queueMicrotask(() => {
        body?.push(
          `event: mux_event\ndata: ${JSON.stringify({
            v: 1,
            type: 'mux_event',
            subscriptionId: payload.subscriptionId,
            event: {
              v: 1,
              id: 42,
              type: 'session_ready',
              ts: 1,
              sessionId: payload.sessionId,
              data: { workspace: payload.workspace },
            },
          })}\n\n`,
        );
      });
      return Promise.resolve(Response.json({ ok: true, eventEpoch: 'ep-1' }));
    }
    if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const legacyMatch = url.match(/\/session\/([^/]+)\/events/);
    if (legacyMatch) {
      legacyCalls.push(decodeURIComponent(legacyMatch[1]!));
      return Promise.resolve(
        Response.json({ code: 'session_not_found' }, { status: 404 }),
      );
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
  }) as typeof fetch;

  return {
    fetchFn,
    firstGetStarted,
    postedWorkspaces,
    legacyCalls,
    resolveOrphan,
    rejectOrphan,
    getMuxGets: () => muxGets,
    abortErrorOf: (err: unknown) => (err as { name?: string }).name,
  };
}

async function collectFirstEvent(
  transport: RestSseTransport,
  sessionId: string,
  opts: {
    workspaceCwd?: string;
    sseReadIdleTimeoutMs?: number;
    connectTimeoutMs?: number;
  },
): Promise<{ events: DaemonEvent[]; error: unknown }> {
  const ctrl = new AbortController();
  const events: DaemonEvent[] = [];
  let error: unknown;
  try {
    for await (const ev of transport.subscribeEvents(sessionId, {
      ...opts,
      signal: ctrl.signal,
    })) {
      events.push(ev);
      ctrl.abort();
    }
  } catch (e) {
    error = e;
  }
  return { events, error };
}

describe('P1: orphaned mux connect failure after sole waiter cancels', () => {
  it.each<OrphanFailure>(['typeerror', '404', 'timeout'])(
    'does not latch the timeout bucket unavailable after an orphaned %s failure',
    async (failure) => {
      const h = createOrphanHarness(failure);
      const transport = new RestSseTransport(
        'http://daemon.local',
        'secret',
        h.fetchFn,
      );
      transport.setMultiplexEnabled(true);

      const firstCtrl = new AbortController();
      const firstNext = transport
        .subscribeEvents('shared-id', {
          workspaceCwd: '/work/secondary',
          sseReadIdleTimeoutMs: 60_000,
          connectTimeoutMs: failure === 'timeout' ? 30 : undefined,
          signal: firstCtrl.signal,
        })
        .next()
        .catch((e: unknown) => e);
      await h.firstGetStarted;
      firstCtrl.abort();
      expect(h.abortErrorOf(await firstNext)).toBe('AbortError');

      if (failure === 'typeerror') {
        h.rejectOrphan(new TypeError('socket reset'));
      } else if (failure === '404') {
        h.resolveOrphan(Response.json({}, { status: 404 }));
      }
      await new Promise((r) => setTimeout(r, failure === 'timeout' ? 60 : 10));

      const retry = await collectFirstEvent(transport, 'shared-id', {
        workspaceCwd: '/work/secondary',
        sseReadIdleTimeoutMs: 60_000,
      });

      expect(retry.error).toBeUndefined();
      expect(h.getMuxGets()).toBe(2);
      expect(h.postedWorkspaces).toEqual(['/work/secondary']);
      expect(retry.events.map((ev) => ev.id)).toEqual([42]);
      expect(h.legacyCalls).toEqual([]);
      transport.dispose();
    },
  );

  it('keeps multiplexing (no permanent legacy degradation) after an orphaned 404 without a workspace selector', async () => {
    const h = createOrphanHarness('404');
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      h.fetchFn,
    );
    transport.setMultiplexEnabled(true);

    const firstCtrl = new AbortController();
    const firstNext = transport
      .subscribeEvents('sess-nowork', {
        sseReadIdleTimeoutMs: 60_000,
        signal: firstCtrl.signal,
      })
      .next()
      .catch((e: unknown) => e);
    await h.firstGetStarted;
    firstCtrl.abort();
    expect(h.abortErrorOf(await firstNext)).toBe('AbortError');
    h.resolveOrphan(Response.json({}, { status: 404 }));
    await new Promise((r) => setTimeout(r, 10));

    const retry = await collectFirstEvent(transport, 'sess-nowork', {
      sseReadIdleTimeoutMs: 60_000,
    });

    expect(retry.error).toBeUndefined();
    expect(h.getMuxGets()).toBe(2);
    expect(h.legacyCalls).toEqual([]);
    expect(retry.events.map((ev) => ev.id)).toEqual([42]);
    transport.dispose();
  });

  it('does not latch when the connect failure and waiter abort land in the same turn', async () => {
    const h = createOrphanHarness('typeerror');
    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      h.fetchFn,
    );
    transport.setMultiplexEnabled(true);

    const firstCtrl = new AbortController();
    const firstNext = transport
      .subscribeEvents('shared-id', {
        workspaceCwd: '/work/secondary',
        sseReadIdleTimeoutMs: 60_000,
        signal: firstCtrl.signal,
      })
      .next()
      .catch((e: unknown) => e);
    await h.firstGetStarted;
    h.rejectOrphan(new TypeError('same-turn reset'));
    firstCtrl.abort();
    expect(h.abortErrorOf(await firstNext)).toBe('AbortError');
    await new Promise((r) => setTimeout(r, 10));

    const retry = await collectFirstEvent(transport, 'shared-id', {
      workspaceCwd: '/work/secondary',
      sseReadIdleTimeoutMs: 60_000,
    });

    expect(retry.error).toBeUndefined();
    expect(h.getMuxGets()).toBe(2);
    expect(h.postedWorkspaces).toEqual(['/work/secondary']);
    expect(retry.events.map((ev) => ev.id)).toEqual([42]);
    transport.dispose();
  });
});

describe('P1: per-timeout unavailability isolation across concurrent buckets', () => {
  it('keeps a healthy default bucket on multiplex while another bucket awaits its legacy fallback', async () => {
    const muxBodies = new Map<string, ControlledBody>();
    const postedWorkspaces: Array<string | undefined> = [];
    const legacyCalls: string[] = [];
    let muxGets = 0;
    let resolveLegacy!: (res: Response) => void;
    const legacyGate = new Promise<Response>((r) => (resolveLegacy = r));
    let notifyLegacy!: () => void;
    const legacyStarted = new Promise<void>((r) => (notifyLegacy = r));

    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/events/multiplex')) {
        muxGets += 1;
        if (muxGets === 1) {
          return Promise.reject(new TypeError('60s bucket mux reset'));
        }
        const id = `00000000-0000-4000-8000-00000000010${muxGets}`;
        const body = createControlledBody();
        muxBodies.set(id, body);
        return Promise.resolve(
          sseResponse(body.body, {
            'X-Qwen-Sse-Stream-Id': id,
            'X-Qwen-Mux-Stream-Token': `tok-${muxGets}`,
          }),
        );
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
        postedWorkspaces.push(payload.workspace);
        const body = muxBodies.get(streamId);
        queueMicrotask(() => {
          body?.push(
            `event: mux_event\ndata: ${JSON.stringify({
              v: 1,
              type: 'mux_event',
              subscriptionId: payload.subscriptionId,
              event: {
                v: 1,
                id: 31,
                type: 'session_ready',
                ts: 1,
                sessionId: payload.sessionId,
                data: { workspace: payload.workspace },
              },
            })}\n\n`,
          );
        });
        return Promise.resolve(Response.json({ ok: true, eventEpoch: 'ep-1' }));
      }
      if (url.includes('/subscriptions/') && init?.method === 'DELETE') {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      const legacyMatch = url.match(/\/session\/([^/]+)\/events/);
      if (legacyMatch) {
        legacyCalls.push(decodeURIComponent(legacyMatch[1]!));
        notifyLegacy();
        return legacyGate;
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    }) as typeof fetch;

    const transport = new RestSseTransport(
      'http://daemon.local',
      'secret',
      fetchFn,
    );
    transport.setMultiplexEnabled(true);

    const fallbackCtrl = new AbortController();
    const fallbackNext = transport
      .subscribeEvents('missing', {
        sseReadIdleTimeoutMs: 60_000,
        signal: fallbackCtrl.signal,
      })
      .next()
      .catch((e: unknown) => e);
    await legacyStarted;

    const live = await collectFirstEvent(transport, 'sec-live', {
      workspaceCwd: '/work/secondary',
    });

    expect(live.error).toBeUndefined();
    expect(live.events.map((ev) => ev.id)).toEqual([31]);
    expect(muxGets).toBe(2);
    expect(postedWorkspaces).toEqual(['/work/secondary']);

    resolveLegacy(
      Response.json({ code: 'session_not_found' }, { status: 404 }),
    );
    const fallbackErr = await fallbackNext;
    expect(fallbackErr).toBeInstanceOf(DaemonHttpError);
    expect((fallbackErr as DaemonHttpError).status).toBe(404);
    expect(legacyCalls).toEqual(['missing']);

    const recovered = await collectFirstEvent(transport, 'sec-live', {
      sseReadIdleTimeoutMs: 60_000,
    });
    expect(recovered.error).toBeUndefined();
    expect(muxGets).toBe(3);
    expect(recovered.events.map((ev) => ev.id)).toEqual([31]);

    transport.dispose();
  });
});
