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
  detachDelayMs?: number;
}

interface DetachRecord {
  sessionId: string;
  clientId: string | undefined;
  authorization: string | undefined;
  keepalive: boolean;
}

interface WireServerHandle {
  baseUrl: string;
  token: string;
  workspaceCwd: string;
  openStreamCount: (sessionId?: string) => number;
  eventRequests: Array<{ sessionId: string; clientId: string | undefined }>;
  allRequests: Array<{
    method: string;
    path: string;
    authorization: string | undefined;
    clientId: string | undefined;
  }>;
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
  const allRequests: Array<{
    method: string;
    path: string;
    authorization: string | undefined;
    clientId: string | undefined;
  }> = [];
  const detaches: DetachRecord[] = [];
  let clientCounter = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const clientIdHeader =
      typeof req.headers['x-qwen-client-id'] === 'string'
        ? req.headers['x-qwen-client-id']
        : undefined;
    const authHeader =
      typeof req.headers['authorization'] === 'string'
        ? req.headers['authorization']
        : undefined;
    allRequests.push({
      method,
      path,
      authorization: authHeader,
      clientId: clientIdHeader,
    });

    // Production mounts bearerAuth for EVERY route (run-qwen-serve.ts), so the
    // fixture is default-deny with only the genuinely pre-auth routes exempt.
    const isPreAuthRoute = path === '/health' || path === '/__echo';
    if (!isPreAuthRoute && authHeader !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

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
        authorization: authHeader,
        // fetch's keepalive is not a wire header; the loopback transport echoes
        // it as X-Test-Keepalive purely so this fixture can observe it.
        keepalive: req.headers['x-test-keepalive'] === '1',
      });
      if (opts.detachDelayMs) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, opts.detachDelayMs),
        );
      }
      // Intentionally do NOT close open SSE sockets on /detach here: the tests
      // verify that the client itself aborts its own HTTP stream even against a
      // pre-#19456 daemon or slow detach path.
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'POST' && path === '/__echo') {
      const body = await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ method, body }));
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
  return async function loopbackFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const isRequestObj =
      typeof input === 'object' &&
      input !== null &&
      !(input instanceof URL) &&
      'url' in input;
    const reqInput = isRequestObj ? (input as Request) : undefined;
    const url = reqInput
      ? new URL(reqInput.url)
      : new URL((input as string | URL).toString());
    const method = init?.method ?? reqInput?.method ?? 'GET';
    const signal = init?.signal ?? reqInput?.signal;
    onRequest?.({
      method,
      pathname: url.pathname,
      keepalive: init?.keepalive ?? reqInput?.keepalive,
    });
    const headers: Record<string, string> = {};
    const mergeHeaders = (source: HeadersInit | undefined) => {
      if (!source) return;
      if (Array.isArray(source)) {
        for (const [k, v] of source) headers[k] = v;
      } else if (typeof (source as Headers).forEach === 'function') {
        (source as Headers).forEach((v, k) => {
          headers[k] = v;
        });
      } else {
        Object.assign(headers, source);
      }
    };
    mergeHeaders(reqInput?.headers);
    mergeHeaders(init?.headers);
    // Test-only observation channel: fetch's keepalive never reaches the wire,
    // so echo it as a header the fixture can record alongside the real ones.
    if (init?.keepalive ?? reqInput?.keepalive) {
      headers['X-Test-Keepalive'] = '1';
    }

    let payload: string | Uint8Array | undefined;
    const rawBody = init?.body;
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody === 'string' || rawBody instanceof Uint8Array) {
        payload = rawBody;
      } else if (rawBody instanceof URLSearchParams) {
        payload = rawBody.toString();
      } else if (rawBody instanceof ArrayBuffer) {
        payload = new Uint8Array(rawBody);
      } else {
        throw new Error(
          `loopbackFetch: unsupported request body type ${Object.prototype.toString.call(rawBody)}`,
        );
      }
    } else if (reqInput && method !== 'GET' && method !== 'HEAD') {
      const buf = new Uint8Array(await reqInput.clone().arrayBuffer());
      if (buf.byteLength > 0) payload = buf;
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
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
      signal?.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => {
        signal?.removeEventListener('abort', onAbort);
      });
      req.once('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      if (payload !== undefined) {
        req.end(payload);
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

    const expectedClientId = wireServer.eventRequests.find(
      (r) => r.sessionId === 'sess-pagehide-1',
    )?.clientId;
    expect(expectedClientId).toBeTruthy();
    expect(wireServer.detaches[0]).toEqual({
      sessionId: 'sess-pagehide-1',
      clientId: expectedClientId,
      authorization: `Bearer ${wireServer.token}`,
      keepalive: true,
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

      // Detach for sess-endpoint-1 MUST hit server1 with server1's token and exact clientId, never server2.
      const server1ClientId = wireServer.eventRequests.find(
        (r) => r.sessionId === 'sess-endpoint-1',
      )?.clientId;
      expect(server1ClientId).toBeTruthy();
      expect(wireServer.detaches[0]).toEqual({
        sessionId: 'sess-endpoint-1',
        clientId: server1ClientId,
        authorization: 'Bearer tok-endpoint-1',
        // Live-page endpoint change: the page is not unloading, so the release
        // is a normal fetch regardless of session ownership.
        keepalive: false,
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

  it('defers the outgoing detach while a same-session reload is in flight on the wire', async () => {
    wireServer = await startTeardownWireServer({
      eventsStatus: 200,
      loadDelayBySessionId: { 'sess-reload-1': 150 },
    });
    const timeline: string[] = [];
    globalThis.fetch = createLoopbackFetch(
      (info) => {
        if (info.pathname.includes('sess-reload-1')) {
          timeline.push(`request:${info.method}:${info.pathname}`);
        }
      },
      (pathname) => {
        if (pathname.includes('sess-reload-1')) {
          timeline.push(`abort:${pathname}`);
        }
      },
    );

    const harness = await mountProvider(wireServer, {
      sessionId: 'sess-reload-1',
    });

    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-reload-1')).toBe(1);
      },
      { timeout: 5_000 },
    );
    const liveClientId = wireServer.eventRequests[0]?.clientId;
    expect(liveClientId).toBeTruthy();

    let reloadPromise!: Promise<void>;
    await act(async () => {
      reloadPromise = harness.getActions().loadSession('sess-reload-1');
    });

    // Deterministic checkpoint: the RELOAD's own /load is on the wire (the
    // mount issued the first one), so the window below is the reload's.
    await vi.waitFor(
      () => {
        expect(
          timeline.filter(
            (e) => e === 'request:POST:/session/sess-reload-1/load',
          ).length,
        ).toBeGreaterThanOrEqual(2);
      },
      { timeout: 5_000 },
    );
    // Measured on the intact tree: the provider's effect cleanup DOES close and
    // re-open the socket during a same-session reload, so openStreamCount is 0
    // here. What the reload defers is the outgoing DETACH; the action layer's
    // abortEventStream skip is pinned by actions.test.ts against its spy.
    expect(
      wireServer.detaches.filter((d) => d.clientId === liveClientId),
    ).toHaveLength(0);
    expect(timeline.indexOf('request:POST:/session/sess-reload-1/detach')).toBe(
      -1,
    );

    await reloadPromise;
    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-reload-1')).toBe(1);
      },
      { timeout: 5_000 },
    );
  });

  it('forwards Request method, headers, and JSON body faithfully through createLoopbackFetch', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const loopback = createLoopbackFetch();
    const res = await loopback(
      new Request(`${wireServer.baseUrl}/__echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ k: 1 }),
      }),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      method: 'POST',
      body: { k: 1 },
    });
  });

  it('releases a session kept across a same-session reload at its creating daemon when pagehide lands mid-reload after an endpoint change', async () => {
    wireServer = await startTeardownWireServer({
      token: 'tok-peer1',
      eventsStatus: 200,
      loadDelayBySessionId: { 'sess-kept-1': 400 },
    });
    const peer2 = await startTeardownWireServer({
      token: 'tok-peer2',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    try {
      const harness = await mountProvider(wireServer, {
        sessionId: 'sess-kept-1',
      });
      await vi.waitFor(
        () => {
          expect(wireServer!.openStreamCount('sess-kept-1')).toBe(1);
        },
        { timeout: 5_000 },
      );
      const peer1ClientId = wireServer.eventRequests.find(
        (r) => r.sessionId === 'sess-kept-1',
      )?.clientId;
      expect(peer1ClientId).toBeTruthy();

      // Same-session reload keeps sessionRef pointing at peer1's session while
      // the endpoint props move to peer2. Baseline the mount's own /load so the
      // checkpoint waits for the RELOAD's, not the mount's.
      const mountLoads = wireServer.allRequests.filter(
        (r) => r.path === '/session/sess-kept-1/load',
      ).length;
      await act(async () => {
        void harness
          .getActions()
          .loadSession('sess-kept-1')
          .catch(() => undefined);
      });
      await vi.waitFor(
        () => {
          expect(
            wireServer!.allRequests.filter(
              (r) => r.path === '/session/sess-kept-1/load',
            ).length,
          ).toBeGreaterThan(mountLoads);
        },
        { timeout: 5_000 },
      );
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={peer2.baseUrl}
            token={peer2.token}
            workspaceCwd={peer2.workspaceCwd}
            sessionId="sess-kept-1"
            prefetchGitBranch={false}
            prefetchSkills={false}
            heartbeatIntervalMs={0}
          >
            {null}
          </DaemonSessionProvider>,
        );
      });

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
      });

      await vi.waitFor(
        () => {
          expect(
            wireServer!.detaches.filter((d) => d.sessionId === 'sess-kept-1'),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      expect(wireServer.detaches[0]).toEqual({
        sessionId: 'sess-kept-1',
        clientId: peer1ClientId,
        authorization: 'Bearer tok-peer1',
        keepalive: true,
      });
      expect(
        peer2.detaches.filter((d) => d.sessionId === 'sess-kept-1'),
      ).toHaveLength(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await peer2.close();
    }
  });

  it('releases an in-flight load at its creating daemon when the endpoint switches before adoption', async () => {
    wireServer = await startTeardownWireServer({
      token: 'tok-load-a',
      eventsStatus: 200,
      loadDelayBySessionId: { 'sess-inflight-ep': 400 },
    });
    const peerB = await startTeardownWireServer({
      token: 'tok-load-b',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    try {
      await mountProvider(wireServer, { sessionId: 'sess-inflight-ep' });
      await vi.waitFor(
        () => {
          expect(
            wireServer!.allRequests.some(
              (r) => r.path === '/session/sess-inflight-ep/load',
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Host re-renders onto daemon B while A's /load is still in flight.
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={peerB.baseUrl}
            token={peerB.token}
            workspaceCwd={peerB.workspaceCwd}
            sessionId="sess-inflight-ep"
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
              (d) => d.sessionId === 'sess-inflight-ep',
            ),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      expect(wireServer.detaches[0]?.authorization).toBe('Bearer tok-load-a');
      expect(
        peerB.detaches.filter((d) => d.sessionId === 'sess-inflight-ep'),
      ).toHaveLength(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await peerB.close();
    }
  });

  it('releases the retained outgoing session at its creating peer with its own client id, even after the endpoint props move', async () => {
    wireServer = await startTeardownWireServer({
      token: 'tok-out-a',
      eventsStatus: 200,
      detachDelayMs: 600,
      loadDelayBySessionId: { 'sess-switch-slow-b': 200 },
    });
    const peerB = await startTeardownWireServer({
      token: 'tok-out-b',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    try {
      const harness = await mountProvider(wireServer, {
        sessionId: 'sess-switch-slow-a',
      });
      await vi.waitFor(
        () => {
          expect(wireServer!.openStreamCount('sess-switch-slow-a')).toBe(1);
        },
        { timeout: 5_000 },
      );
      const outgoingClientId = wireServer.eventRequests.find(
        (r) => r.sessionId === 'sess-switch-slow-a',
      )?.clientId;
      expect(outgoingClientId).toBeTruthy();

      let switchPromise!: Promise<void>;
      await act(async () => {
        switchPromise = harness
          .getActions()
          .loadSession('sess-switch-slow-b')
          .catch(() => undefined);
      });
      // The outgoing detach is on the wire but has not settled.
      await vi.waitFor(
        () => {
          expect(
            wireServer!.detaches.filter(
              (d) => d.sessionId === 'sess-switch-slow-a',
            ),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );

      // Move the live endpoint away from the peer that owns the attachment.
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={peerB.baseUrl}
            token={peerB.token}
            workspaceCwd={peerB.workspaceCwd}
            sessionId="sess-switch-slow-b"
            prefetchGitBranch={false}
            prefetchSkills={false}
            heartbeatIntervalMs={0}
          >
            {null}
          </DaemonSessionProvider>,
        );
      });
      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
      });

      // The retained release must reach peer A with the identity minted there,
      // and at least one of those releases must carry keepalive.
      await vi.waitFor(
        () => {
          const releases = wireServer!.detaches.filter(
            (d) => d.sessionId === 'sess-switch-slow-a',
          );
          expect(releases.some((d) => d.keepalive)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const aReleases = wireServer.detaches.filter(
        (d) => d.sessionId === 'sess-switch-slow-a',
      );
      expect(new Set(aReleases.map((d) => d.clientId))).toEqual(
        new Set([outgoingClientId]),
      );
      expect(new Set(aReleases.map((d) => d.authorization))).toEqual(
        new Set(['Bearer tok-out-a']),
      );
      expect(
        peerB.detaches.filter((d) => d.sessionId === 'sess-switch-slow-a'),
      ).toHaveLength(0);

      // Settle the switch inside the test so its release cannot escape to a
      // closed port after afterEach restores the real fetch.
      await act(async () => {
        await switchPromise;
      });
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await peerB.close();
    }
  });

  it('rejects unauthenticated session routes the way a token-protected daemon does', async () => {
    wireServer = await startTeardownWireServer({ eventsStatus: 200 });
    const base = wireServer.baseUrl;
    for (const path of [
      '/session/sess-x/supported-commands',
      '/workspace/git',
      '/session/sess-x/load',
    ]) {
      const res = await fetch(`${base}${path}`);
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
      await res.body?.cancel();
    }
    // Only /health is mounted before bearerAuth on a loopback bind without
    // --require-auth; /capabilities sits behind it, so a tokenless probe 401s.
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const capUnauth = await fetch(`${base}/capabilities`);
    expect(capUnauth.status).toBe(401);
    await capUnauth.body?.cancel();
    const capAuth = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Bearer ${wireServer.token}` },
    });
    expect(capAuth.status).toBe(200);
    await capAuth.body?.cancel();
  });

  // Certifies the active-session branch only. The detached variant (no current
  // session at create time) races the provider's own auto-create on the wire,
  // so its creating-endpoint release is pinned deterministically at the shared
  // trackCreate seam in actions.test.ts instead of here.
  it('releases an action-created session (active branch) at its creating daemon when the endpoint moves mid-create', async () => {
    const createdId = 'sess-created-active';
    wireServer = await startTeardownWireServer({
      token: 'tok-create-a-active',
      createdSessionId: createdId,
      eventsStatus: 200,
      createDelayMs: 400,
    });
    const peerB = await startTeardownWireServer({
      token: 'tok-create-b-active',
      eventsStatus: 200,
    });
    globalThis.fetch = createLoopbackFetch();

    try {
      const harness = await mountProvider(wireServer, {
        sessionId: 'sess-active-1',
      });
      await vi.waitFor(
        () => {
          expect(harness.getConnection().sessionId).toBe('sess-active-1');
        },
        { timeout: 5_000 },
      );

      let createPromise!: Promise<unknown>;
      await act(async () => {
        createPromise = harness
          .getActions()
          .createSession({ keepOnNavigation: true })
          .catch(() => undefined);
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

      // Host moves to another daemon while the create POST is in flight.
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={peerB.baseUrl}
            token={peerB.token}
            workspaceCwd={peerB.workspaceCwd}
            sessionId="sess-peer-b"
            prefetchGitBranch={false}
            prefetchSkills={false}
            heartbeatIntervalMs={0}
          >
            {null}
          </DaemonSessionProvider>,
        );
      });
      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
      });
      await act(async () => {
        await createPromise;
      });

      await vi.waitFor(
        () => {
          expect(
            wireServer!.detaches.filter((d) => d.sessionId === createdId),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      // The endpoint move detaches the outgoing session first, so detaches[0]
      // is not the created one — scope the flags to the created session's record.
      const createdRelease = wireServer.detaches.find(
        (d) => d.sessionId === createdId,
      );
      expect(createdRelease?.authorization).toBe('Bearer tok-create-a-active');
      expect(createdRelease?.keepalive).toBe(true);
      expect(
        peerB.detaches.filter((d) => d.sessionId === createdId),
      ).toHaveLength(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await peerB.close();
    }
  });

  // Witnesses the commit-phase endpoint publish: the session here is born
  // AFTER the host move, so its creating endpoint must be the committed peer B,
  // not the mount-time peer A that `createSessionPageHideState` was seeded with.
  it('releases a session created after a committed host move at the new daemon, not the mount one', async () => {
    const createdId = 'sess-created-after-move';
    wireServer = await startTeardownWireServer({
      token: 'tok-move-a',
      eventsStatus: 200,
    });
    const peerB = await startTeardownWireServer({
      token: 'tok-move-b',
      createdSessionId: createdId,
      eventsStatus: 200,
      createDelayMs: 400,
    });
    globalThis.fetch = createLoopbackFetch();

    // Keep a live probe across the re-render; mountProvider's own probe is a
    // child and would be dropped by a bare re-render.
    let liveActions: DaemonSessionActions | undefined;
    let liveConnection: DaemonConnectionState | undefined;
    function LiveProbe() {
      liveActions = useDaemonActions();
      liveConnection = useDaemonConnection();
      return null;
    }

    try {
      const harness = await mountProvider(wireServer, {
        sessionId: 'sess-move-a',
      });
      await vi.waitFor(
        () => {
          expect(harness.getConnection().sessionId).toBe('sess-move-a');
        },
        { timeout: 5_000 },
      );

      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={peerB.baseUrl}
            token={peerB.token}
            workspaceCwd={peerB.workspaceCwd}
            sessionId="sess-move-b"
            prefetchGitBranch={false}
            prefetchSkills={false}
            heartbeatIntervalMs={0}
          >
            <LiveProbe />
          </DaemonSessionProvider>,
        );
      });
      // Let B's attach commit before creating, so the create is born at B.
      await vi.waitFor(
        () => {
          expect(liveConnection?.sessionId).toBe('sess-move-b');
        },
        { timeout: 5_000 },
      );

      let createPromise!: Promise<unknown>;
      await act(async () => {
        createPromise = liveActions!
          .createSession({ keepOnNavigation: true })
          .catch(() => undefined);
      });
      await vi.waitFor(
        () => {
          expect(
            peerB.allRequests.some(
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
      await act(async () => {
        await createPromise;
      });

      await vi.waitFor(
        () => {
          expect(
            peerB.detaches.filter((d) => d.sessionId === createdId),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      const createdRelease = peerB.detaches.find(
        (d) => d.sessionId === createdId,
      );
      expect(createdRelease?.authorization).toBe('Bearer tok-move-b');
      expect(createdRelease?.keepalive).toBe(true);
      expect(
        wireServer.detaches.filter((d) => d.sessionId === createdId),
      ).toHaveLength(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
        root = null;
      }
      await peerB.close();
    }
  });

  it('records the discarded switch load release before teardown instead of leaking it to a closed port', async () => {
    wireServer = await startTeardownWireServer({
      eventsStatus: 200,
      loadDelayBySessionId: { 'sess-settle-b': 250 },
    });
    globalThis.fetch = createLoopbackFetch();

    const harness = await mountProvider(wireServer, {
      sessionId: 'sess-settle-a',
    });
    await vi.waitFor(
      () => {
        expect(wireServer!.openStreamCount('sess-settle-a')).toBe(1);
      },
      { timeout: 5_000 },
    );

    let switchPromise!: Promise<void>;
    await act(async () => {
      switchPromise = harness
        .getActions()
        .loadSession('sess-settle-b')
        .catch(() => undefined);
    });
    // Deterministic checkpoint: b's /load must be on the wire before pagehide,
    // otherwise the pending-load rejection wins the race and b is never created
    // (observed on macOS / Node 24), leaving nothing to release.
    await vi.waitFor(
      () => {
        expect(
          wireServer!.allRequests.some(
            (r) =>
              r.method === 'POST' &&
              r.path.endsWith('/session/sess-settle-b/load'),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    // Await the delayed /load so the adoption-time release runs against the
    // live fixture rather than after afterEach closed it.
    await act(async () => {
      await switchPromise;
    });

    await vi.waitFor(
      () => {
        expect(
          wireServer!.detaches.filter((d) => d.sessionId === 'sess-settle-b'),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
  });
});
