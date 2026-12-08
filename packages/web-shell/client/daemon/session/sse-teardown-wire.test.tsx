/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { Response as UndiciResponse } from 'undici';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
} from './DaemonSessionProvider.js';
import type { DaemonConnectionState, DaemonSessionActions } from './types.js';

interface WireServerOptions {
  token?: string;
  createdSessionId?: string;
  eventsStatus?: 200 | 503;
  createDelayMs?: number;
  loadDelayBySessionId?: Record<string, number>;
}

interface DetachRecord {
  sessionId: string;
  clientId: string | undefined;
  authorization: string | undefined;
}

interface WireServerHandle {
  baseUrl: string;
  token: string;
  workspaceCwd: string;
  openStreamCount: (sessionId?: string) => number;
  eventRequests: Array<{ sessionId: string; clientId: string | undefined }>;
  allRequests: Array<{ method: string; path: string }>;
  detaches: DetachRecord[];
  close: () => Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function startTeardownWireServer(
  opts: WireServerOptions = {},
): Promise<WireServerHandle> {
  const token = opts.token ?? 'wire-teardown-token';
  const workspaceCwd = '/tmp/wire-teardown-workspace';
  const createdSessionId = opts.createdSessionId ?? 'sess-created-1';
  const eventsStatus = opts.eventsStatus ?? 200;
  const openStreams = new Map<ServerResponse, string>();
  const eventRequests: Array<{
    sessionId: string;
    clientId: string | undefined;
  }> = [];
  const allRequests: Array<{ method: string; path: string }> = [];
  const detaches: DetachRecord[] = [];
  let clientCounter = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    allRequests.push({ method, path });
    const clientIdHeader =
      typeof req.headers['x-qwen-client-id'] === 'string'
        ? req.headers['x-qwen-client-id']
        : undefined;

    if (method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'http-bridge' }));
      return;
    }

    if (method === 'GET' && path === '/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          mode: 'http-bridge',
          features: [
            'session_events',
            'client_identity',
            'multi_workspace_sessions',
            'standalone_sessions',
          ],
          modelServices: [],
          workspaceCwd,
          transports: ['rest'],
          workspaces: [{ id: 'ws-wire', cwd: workspaceCwd, trusted: true }],
        }),
      );
      return;
    }

    if (method === 'POST' && (path === '/session' || path === '/sessions')) {
      await readJsonBody(req);
      if (opts.createDelayMs && opts.createDelayMs > 0) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, opts.createDelayMs),
        );
      }
      const clientId = clientIdHeader ?? `client-created-${++clientCounter}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionId: createdSessionId,
          clientId,
          workspaceCwd,
          eventEpoch: 'epoch-teardown-1',
          state: { sessionId: createdSessionId, title: 'Created session' },
        }),
      );
      return;
    }

    const loadMatch = /\/session\/([^/]+)\/load$/.exec(path);
    if (method === 'POST' && loadMatch) {
      await readJsonBody(req);
      const sessionId = decodeURIComponent(loadMatch[1]!);
      const loadDelay = opts.loadDelayBySessionId?.[sessionId] ?? 0;
      if (loadDelay > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, loadDelay));
      }
      const clientId = clientIdHeader ?? `client-loaded-${++clientCounter}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionId,
          clientId,
          workspaceCwd,
          eventEpoch: 'epoch-teardown-1',
          lastEventId: 0,
          compactedReplay: [],
          liveJournal: [],
          state: { sessionId, title: `Loaded ${sessionId}` },
        }),
      );
      return;
    }

    const contextMatch = /\/session\/([^/]+)\/context$/.exec(path);
    if (method === 'GET' && contextMatch) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          sessionId: decodeURIComponent(contextMatch[1]!),
          workspaceCwd,
          state: {},
        }),
      );
      return;
    }

    if (method === 'GET' && path.endsWith('/supported-commands')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ availableCommands: [], availableSkills: [] }));
      return;
    }

    if (method === 'GET' && path.endsWith('/providers')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 1, providers: [] }));
      return;
    }

    if (method === 'GET' && path.endsWith('/git')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 1, isGitRepo: false }));
      return;
    }

    if (method === 'GET' && path.endsWith('/goal')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 2, goal: null, activity: 'idle' }));
      return;
    }

    if (method === 'GET' && path.endsWith('/skills')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ skills: [] }));
      return;
    }

    const detachMatch = /\/session\/([^/]+)\/detach$/.exec(path);
    if (method === 'POST' && detachMatch) {
      await readJsonBody(req);
      detaches.push({
        sessionId: decodeURIComponent(detachMatch[1]!),
        clientId: clientIdHeader,
        authorization:
          typeof req.headers['authorization'] === 'string'
            ? req.headers['authorization']
            : undefined,
      });
      // Intentionally do NOT close open SSE sockets on /detach here: the tests
      // verify that the client itself aborts its own HTTP stream even against a
      // pre-#19456 daemon or slow detach path.
      res.writeHead(204);
      res.end();
      return;
    }

    const eventsMatch = /\/session\/([^/]+)\/events$/.exec(path);
    if (method === 'GET' && eventsMatch) {
      const sessionId = decodeURIComponent(eventsMatch[1]!);
      eventRequests.push({ sessionId, clientId: clientIdHeader });
      if (eventsStatus === 503) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '5',
        });
        res.end(
          JSON.stringify({
            error: 'SSE connection limit reached',
            code: 'sse_connection_limit_exceeded',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Qwen-Event-Epoch': 'epoch-teardown-1',
      });
      res.flushHeaders();
      res.write(': heartbeat\n\n');
      openStreams.set(res, sessionId);
      res.once('close', () => {
        openStreams.delete(res);
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    workspaceCwd,
    openStreamCount(sessionId?: string) {
      if (sessionId === undefined) return openStreams.size;
      let count = 0;
      for (const sid of openStreams.values()) {
        if (sid === sessionId) count += 1;
      }
      return count;
    },
    eventRequests,
    allRequests,
    detaches,
    async close() {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      for (const stream of [...openStreams.keys()]) {
        stream.destroy();
      }
      openStreams.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createLoopbackFetch(
  onRequest?: (info: {
    method: string;
    pathname: string;
    keepalive: boolean | undefined;
  }) => void,
  onAbortEvent?: (pathname: string) => void,
) {
  return function loopbackFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url =
      typeof input === 'string' || input instanceof URL
        ? new URL(input.toString())
        : new URL(input.url);
    const method = init?.method ?? 'GET';
    onRequest?.({
      method,
      pathname: url.pathname,
      keepalive: init?.keepalive,
    });
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else if (typeof (init.headers as Headers).forEach === 'function') {
        (init.headers as Headers).forEach((v, k) => {
          headers[k] = v;
        });
      } else {
        Object.assign(headers, init.headers);
      }
    }
    return new Promise((resolve, reject) => {
      if (init?.signal?.aborted) {
        onAbortEvent?.(url.pathname);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      const req = httpRequest(url, { method, headers }, (res) => {
        const resHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') resHeaders[k] = v;
          else if (Array.isArray(v)) resHeaders[k] = v.join(', ');
        }
        const status = res.statusCode ?? 200;
        const body =
          status === 204 || status === 304 ? null : Readable.toWeb(res);
        resolve(
          new UndiciResponse(body as never, {
            status,
            headers: resHeaders,
          }) as unknown as Response,
        );
      });
      const onAbort = () => {
        onAbortEvent?.(url.pathname);
        req.destroy();
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => {
        init?.signal?.removeEventListener('abort', onAbort);
      });
      req.once('error', (err) => {
        init?.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      if (typeof init?.body === 'string' || init?.body instanceof Uint8Array) {
        req.end(init.body);
      } else {
        req.end();
      }
    });
  };
}

describe('SSE teardown on clearSession, session switch, and pagehide over loopback HTTP', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let wireServer: WireServerHandle | null = null;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    globalThis.fetch = origFetch;
    if (wireServer) {
      await wireServer.close();
      wireServer = null;
    }
  });

  async function mountProvider(
    server: WireServerHandle,
    opts: {
      sessionId?: string;
      reconnectDelayMs?: number;
      maxReconnectDelayMs?: number;
    } = {},
  ) {
    let latestActions: DaemonSessionActions | undefined;
    let latestConnection: DaemonConnectionState | undefined;

    function Probe() {
      latestActions = useDaemonActions();
      latestConnection = useDaemonConnection();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={server.baseUrl}
          token={server.token}
          workspaceCwd={server.workspaceCwd}
          sessionId={opts.sessionId}
          prefetchGitBranch={false}
          prefetchSkills={false}
          reconnectDelayMs={opts.reconnectDelayMs ?? 50}
          maxReconnectDelayMs={opts.maxReconnectDelayMs ?? 100}
          heartbeatIntervalMs={0}
        >
          <Probe />
        </DaemonSessionProvider>,
      );
    });

    return {
      getActions: () => latestActions!,
      getConnection: () => latestConnection!,
    };
  }

  it('aborts the open SSE socket on clearSession for a newly created session (restoreSessionId undefined)', async () => {
    wireServer = await startTeardownWireServer({
      createdSessionId: 'sess-new-clear',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    const harness = await mountProvider(wireServer);

    await vi.waitFor(() => {
      expect(harness.getActions()).toBeDefined();
      expect(harness.getConnection().status).toBe('connected');
    });

    // Trigger newSession() so the provider creates a session with restoreSessionId === undefined.
    await act(async () => {
      await harness.getActions().newSession();
    });

    await vi.waitFor(
      () => {
        expect(harness.getConnection().sessionId).toBe('sess-new-clear');
        expect(wireServer!.openStreamCount('sess-new-clear')).toBe(1);
      },
      { timeout: 5_000 },
    );

    const attemptsBeforeClear = wireServer.eventRequests.length;
    await act(async () => {
      await harness.getActions().clearSession();
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-new-clear')).toBe(0);
        expect(
          wireServer!.detaches.some((d) => d.sessionId === 'sess-new-clear'),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    // Must not reconnect to the cleared session.
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(wireServer.eventRequests.length).toBe(attemptsBeforeClear);
    expect(wireServer.openStreamCount()).toBe(0);
  });

  it('cancels 503 SSE reconnect backoff on clearSession for a newly created session without re-opening /events', async () => {
    wireServer = await startTeardownWireServer({
      createdSessionId: 'sess-backoff-clear',
      eventsStatus: 503,
    });
    globalThis.fetch = createLoopbackFetch();

    const harness = await mountProvider(wireServer, {
      reconnectDelayMs: 60,
      maxReconnectDelayMs: 60,
    });

    await vi.waitFor(() => {
      expect(harness.getActions()).toBeDefined();
      expect(harness.getConnection().status).toBe('connected');
    });

    await act(async () => {
      await harness.getActions().newSession();
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.eventRequests.length).toBeGreaterThanOrEqual(1);
        expect(harness.getConnection().status).toBe('disconnected');
      },
      { timeout: 5_000 },
    );

    await act(async () => {
      await harness.getActions().clearSession();
    });

    const attemptsAfterClear = wireServer.eventRequests.length;
    const nonDetachCountAfterClear = wireServer.allRequests.filter(
      (r) => !r.path.endsWith('/detach'),
    ).length;
    await new Promise<void>((resolve) => setTimeout(resolve, 220));
    expect(harness.getConnection().sessionId).toBeUndefined();
    expect(wireServer.eventRequests.length).toBe(attemptsAfterClear);
    expect(
      wireServer.allRequests.filter((r) => !r.path.endsWith('/detach')).length,
    ).toBe(nonDetachCountAfterClear);
  });

  it('ignores bfcache persisted pagehide, then aborts SSE and sends one keepalive detach on terminal pagehide', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    const harness = await mountProvider(wireServer, {
      sessionId: 'sess-pagehide-1',
    });

    await vi.waitFor(
      () => {
        expect(harness.getConnection().sessionId).toBe('sess-pagehide-1');
        expect(wireServer!.openStreamCount('sess-pagehide-1')).toBe(1);
      },
      { timeout: 5_000 },
    );

    // Persisted bfcache freeze must keep the stream open without detaching.
    await act(async () => {
      window.dispatchEvent(
        Object.assign(new Event('pagehide'), { persisted: true }),
      );
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(wireServer.openStreamCount('sess-pagehide-1')).toBe(1);
    expect(wireServer.detaches).toHaveLength(0);

    // Terminal pagehide immediately closes the HTTP SSE stream and sends keepalive detach.
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-pagehide-1')).toBe(0);
        expect(wireServer!.detaches).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    expect(wireServer.detaches[0]).toEqual({
      sessionId: 'sess-pagehide-1',
      clientId: expect.any(String),
      authorization: `Bearer ${wireServer.token}`,
    });
    const detachCall = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-pagehide-1/detach',
    );
    expect(detachCall?.keepalive).toBe(true);

    // Subsequent React unmount must not send a second duplicate detach.
    await act(async () => {
      root!.unmount();
    });
    root = null;
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(wireServer.detaches).toHaveLength(1);
  });

  it('immediately aborts session A SSE stream on switch to session B even if server /detach leaves SSE open', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const timeline: string[] = [];
    globalThis.fetch = createLoopbackFetch(
      (info) => {
        if (info.pathname.includes('sess-switch-a')) {
          timeline.push(`request:${info.method}:${info.pathname}`);
        }
      },
      (pathname) => {
        if (pathname.includes('sess-switch-a')) {
          timeline.push(`abort:${pathname}`);
        }
      },
    );

    const harness = await mountProvider(wireServer, {
      sessionId: 'sess-switch-a',
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-switch-a')).toBe(1);
      },
      { timeout: 5_000 },
    );

    let switchPromise!: Promise<void>;
    await act(async () => {
      switchPromise = harness.getActions().loadSession('sess-switch-b');
    });
    await switchPromise;

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-switch-a')).toBe(0);
        expect(wireServer!.openStreamCount('sess-switch-b')).toBe(1);
        expect(
          wireServer!.detaches.some((d) => d.sessionId === 'sess-switch-a'),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    const abortIdx = timeline.indexOf('abort:/session/sess-switch-a/events');
    const detachIdx = timeline.indexOf(
      'request:POST:/session/sess-switch-a/detach',
    );
    expect(abortIdx).toBeGreaterThanOrEqual(0);
    expect(detachIdx).toBeGreaterThan(abortIdx);
  });

  it('detaches a session created in flight once with keepalive and opens no SSE stream when pagehide lands during createOrAttach', async () => {
    wireServer = await startTeardownWireServer({
      createdSessionId: 'sess-inflight-create',
      eventsStatus: 200,
      createDelayMs: 140,
    });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    const harness = await mountProvider(wireServer);
    await vi.waitFor(() => {
      expect(harness.getActions()).toBeDefined();
      expect(harness.getConnection().status).toBe('connected');
    });

    await act(async () => {
      void harness.getActions().newSession();
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.allRequests.some(
            (r) =>
              r.method === 'POST' &&
              (r.path === '/session' || r.path === '/sessions'),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    // Trigger terminal pagehide while POST /session is still in flight on the wire.
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-inflight-create',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    expect(wireServer.openStreamCount()).toBe(0);
    expect(wireServer.eventRequests).toHaveLength(0);
    expect(
      wireServer.detaches.filter((d) => d.sessionId === 'sess-inflight-create'),
    ).toHaveLength(1);
    const detachCall = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-inflight-create/detach',
    );
    expect(detachCall?.keepalive).toBe(true);

    await act(async () => {
      root!.unmount();
    });
    root = null;
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(
      wireServer.detaches.filter((d) => d.sessionId === 'sess-inflight-create'),
    ).toHaveLength(1);
  });

  it('settles loadSession() with AbortError and detaches each session at most once when pagehide interrupts an in-flight switch', async () => {
    wireServer = await startTeardownWireServer({
      eventsStatus: 200,
      loadDelayBySessionId: { 'sess-switch-slow-b': 180 },
    });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    const harness = await mountProvider(wireServer, {
      sessionId: 'sess-switch-slow-a',
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-switch-slow-a')).toBe(1);
      },
      { timeout: 5_000 },
    );

    let switchPromise!: Promise<void>;
    await act(async () => {
      switchPromise = harness.getActions().loadSession('sess-switch-slow-b');
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.allRequests.some(
            (r) =>
              r.method === 'POST' &&
              r.path.endsWith('/session/sess-switch-slow-b/load'),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    let settledError: unknown;
    const settled = switchPromise.catch((err) => {
      settledError = err;
    });

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    await settled;
    expect((settledError as Error | undefined)?.name).toBe('AbortError');

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-switch-slow-b',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(wireServer.openStreamCount()).toBe(0);
    expect(
      wireServer.detaches.filter((d) => d.sessionId === 'sess-switch-slow-a'),
    ).toHaveLength(1);
    expect(
      wireServer.detaches.filter((d) => d.sessionId === 'sess-switch-slow-b'),
    ).toHaveLength(1);
    const detachB = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-switch-slow-b/detach',
    );
    expect(detachB?.keepalive).toBe(true);
  });

  it('detaches a session created via actions.createSession() with keepalive when pagehide fires while creation is in flight', async () => {
    wireServer = await startTeardownWireServer({
      createdSessionId: 'sess-action-create',
      eventsStatus: 200,
      createDelayMs: 140,
    });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    const harness = await mountProvider(wireServer);
    await vi.waitFor(() => {
      expect(harness.getActions()).toBeDefined();
      expect(harness.getConnection().status).toBe('connected');
    });

    let createError: unknown;
    const createPromise = harness
      .getActions()
      .createSession({ keepOnNavigation: true })
      .catch((err) => {
        createError = err;
      });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.allRequests.some(
            (r) =>
              r.method === 'POST' &&
              (r.path === '/session' || r.path === '/sessions'),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    await createPromise;
    expect((createError as Error | undefined)?.name).toBe('AbortError');

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-action-create',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    expect(wireServer.openStreamCount()).toBe(0);
    const detachCall = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-action-create/detach',
    );
    expect(detachCall?.keepalive).toBe(true);
  });

  it('skips creating a session or opening SSE when terminal pagehide fires in the same tick as newSession()', async () => {
    wireServer = await startTeardownWireServer({
      createdSessionId: 'sess-same-tick-hide',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    const harness = await mountProvider(wireServer);
    await vi.waitFor(() => {
      expect(harness.getActions()).toBeDefined();
      expect(harness.getConnection().status).toBe('connected');
    });

    await act(async () => {
      void harness.getActions().newSession();
      window.dispatchEvent(new Event('pagehide'));
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(
      wireServer.allRequests.filter(
        (r) =>
          r.method === 'POST' &&
          (r.path === '/session' || r.path === '/sessions'),
      ),
    ).toHaveLength(0);
    expect(wireServer.eventRequests).toHaveLength(0);
    expect(wireServer.openStreamCount()).toBe(0);
  });

  it('detaches the outgoing session against its own endpoint and token when baseUrl/token props change', async () => {
    wireServer = await startTeardownWireServer({
      token: 'tok-endpoint-1',
      eventsStatus: 200,
    });
    const server2 = await startTeardownWireServer({
      token: 'tok-endpoint-2',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    try {
      const harness = await mountProvider(wireServer, {
        sessionId: 'sess-endpoint-1',
      });

      await vi.waitFor(
        () => {
          expect(harness.getConnection().sessionId).toBe('sess-endpoint-1');
          expect(wireServer!.openStreamCount('sess-endpoint-1')).toBe(1);
        },
        { timeout: 5_000 },
      );

      // Re-render the same provider onto a new daemon endpoint + token.
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={server2.baseUrl}
            token={server2.token}
            workspaceCwd={server2.workspaceCwd}
            sessionId="sess-endpoint-2"
            prefetchGitBranch={false}
            prefetchSkills={false}
            reconnectDelayMs={50}
            maxReconnectDelayMs={100}
            heartbeatIntervalMs={0}
          >
            {null}
          </DaemonSessionProvider>,
        );
      });

      await vi.waitFor(
        () => {
          expect(wireServer!.openStreamCount('sess-endpoint-1')).toBe(0);
          expect(
            wireServer!.detaches.filter(
              (d) => d.sessionId === 'sess-endpoint-1',
            ),
          ).toHaveLength(1);
          expect(server2.openStreamCount('sess-endpoint-2')).toBe(1);
        },
        { timeout: 5_000 },
      );

      // Detach for sess-endpoint-1 MUST hit server1 with server1's token, never server2.
      expect(wireServer.detaches[0]).toEqual({
        sessionId: 'sess-endpoint-1',
        clientId: expect.any(String),
        authorization: 'Bearer tok-endpoint-1',
      });
      expect(
        server2.detaches.filter((d) => d.sessionId === 'sess-endpoint-1'),
      ).toHaveLength(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await server2.close();
    }
  });

  it('releases an in-flight session in catch when pre-adoption replay fails, without keepalive on live page or duplicate detach on later pagehide', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    const adapterDetachCalls: Array<unknown[]> = [];
    let loadCalls = 0;
    const throwingAdapter = {
      createClient(
        opts: { baseUrl: string; token?: string },
        ClientCtor: new (o: { baseUrl: string; token?: string }) => unknown,
      ) {
        return new ClientCtor(opts);
      },
      async create() {
        throw new Error('unexpected create');
      },
      async load(
        client: Parameters<typeof DaemonSessionClient.load>[0],
        sessionId: string,
        opts: Parameters<typeof DaemonSessionClient.load>[2],
        clientId: string | undefined,
        SessionCtor: typeof DaemonSessionClient,
      ) {
        loadCalls += 1;
        const real = await SessionCtor.load(client, sessionId, opts, clientId);
        const origDetach = real.detach.bind(real);
        real.detach = ((...args: unknown[]) => {
          adapterDetachCalls.push(args);
          return (origDetach as (...a: unknown[]) => Promise<void>)(...args);
        }) as typeof real.detach;
        // Let hydrateReplaySnapshot succeed, then throw on replaySnapshot access
        // between inFlight.set (2827) and inFlight.take (3027) so execution enters
        // the catch block at inFlight.release().
        if (loadCalls === 1) {
          real.hydrateReplaySnapshot = async () => {};
          Object.defineProperty(real, 'replaySnapshot', {
            configurable: true,
            get() {
              throw new Error('corrupt replay snapshot before adoption');
            },
          });
        }
        return real;
      },
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={wireServer!.baseUrl}
          token={wireServer!.token}
          sessionContext={{ kind: 'standalone' }}
          sessionId="sess-catch-release"
          sessionAdapter={throwingAdapter as never}
          autoReconnect={false}
          prefetchGitBranch={false}
          prefetchSkills={false}
          heartbeatIntervalMs={0}
        >
          {null}
        </DaemonSessionProvider>,
      );
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-catch-release',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    // Live-page catch release must NOT pass keepalive to adapter-owned session.detach().
    expect(adapterDetachCalls).toEqual([[]]);
    const detachCall = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-catch-release/detach',
    );
    expect(detachCall?.keepalive).toBeUndefined();

    // A later terminal pagehide must NOT double-detach the already-released session.
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(
      wireServer.detaches.filter((d) => d.sessionId === 'sess-catch-release'),
    ).toHaveLength(1);
  });

  it('detaches a standalone adapter session once with keepalive when pagehide fires during hydrateReplaySnapshot', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const fetchLog: Array<{
      method: string;
      pathname: string;
      keepalive: boolean | undefined;
    }> = [];
    globalThis.fetch = createLoopbackFetch((info) => fetchLog.push(info));

    let hydrateStarted!: () => void;
    const hydrateReady = new Promise<void>((resolve) => {
      hydrateStarted = resolve;
    });
    const slowHydrateAdapter = {
      createClient(
        opts: { baseUrl: string; token?: string },
        ClientCtor: new (o: { baseUrl: string; token?: string }) => unknown,
      ) {
        return new ClientCtor(opts);
      },
      async create() {
        throw new Error('unexpected create');
      },
      async load(
        client: Parameters<typeof DaemonSessionClient.load>[0],
        sessionId: string,
        opts: Parameters<typeof DaemonSessionClient.load>[2],
        clientId: string | undefined,
        SessionCtor: typeof DaemonSessionClient,
      ) {
        const real = await SessionCtor.load(client, sessionId, opts, clientId);
        real.hydrateReplaySnapshot = (signal?: AbortSignal) =>
          new Promise<void>((resolve, reject) => {
            hydrateStarted();
            if (signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        return real;
      },
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={wireServer!.baseUrl}
          token={wireServer!.token}
          sessionContext={{ kind: 'standalone' }}
          sessionId="sess-hydrate-hide"
          sessionAdapter={slowHydrateAdapter as never}
          autoReconnect={false}
          prefetchGitBranch={false}
          prefetchSkills={false}
          heartbeatIntervalMs={0}
        >
          {null}
        </DaemonSessionProvider>,
      );
    });

    await hydrateReady;

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-hydrate-hide',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    const detachCall = fetchLog.find(
      (entry) =>
        entry.method === 'POST' &&
        entry.pathname === '/session/sess-hydrate-hide/detach',
    );
    expect(detachCall?.keepalive).toBe(true);
    expect(wireServer.openStreamCount()).toBe(0);
    expect(wireServer.eventRequests).toHaveLength(0);
  });
});
