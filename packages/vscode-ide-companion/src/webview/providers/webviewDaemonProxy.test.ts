/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  DAEMON_PROXY_BASE_URL,
  DAEMON_PROXY_MESSAGE_TYPES,
} from '../daemonProxyProtocol.js';
import { createWebviewDaemonProxyFetch } from '../utils/daemonProxyFetch.js';
import {
  WebviewDaemonProxy,
  type ProxyWebviewTarget,
} from './webviewDaemonProxy.js';

// A real VS Code webview content window has `window.parent === window` (the
// preload reassigns it) and shares its origin with the preload frame.
const WEBVIEW_ORIGIN = 'vscode-webview://test-webview';

interface TestWindow extends EventTarget {
  location: { origin: string };
}

function installTestWindow(): { window: TestWindow; restore(): void } {
  const target = new EventTarget();
  const testWindow = Object.assign(target, {
    location: { origin: WEBVIEW_ORIGIN },
  }) as TestWindow;
  const previous = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'window', {
    value: testWindow,
    configurable: true,
    writable: true,
  });
  return {
    window: testWindow,
    restore() {
      if (previous === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: previous,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}

interface TestServerHandle {
  baseUrl: string;
  close(): Promise<void>;
}

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<TestServerHandle> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

/**
 * Connect the webview proxy fetch to the host WebviewDaemonProxy through a
 * JSON round-trip channel — matching code-server's WebSocket serialization
 * where non-JSON types like Uint8Array do not survive structured clone.
 */
function createJsonRoundTripBridge(proxy: WebviewDaemonProxy) {
  const postedToHost: unknown[] = [];
  const webviewTarget: ProxyWebviewTarget = {
    postMessage(message: unknown) {
      const cloned = JSON.parse(JSON.stringify(message));
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: cloned,
            origin: WEBVIEW_ORIGIN,
          }),
        );
      });
      return Promise.resolve(true);
    },
  };
  const vscodePoster = {
    postMessage(message: unknown) {
      const cloned = JSON.parse(JSON.stringify(message)) as {
        type: string;
        data?: unknown;
      };
      postedToHost.push(cloned);
      proxy.handleMessage(cloned, webviewTarget);
    },
  };
  const client = createWebviewDaemonProxyFetch(vscodePoster);
  return { client, webviewTarget, postedToHost };
}

describe('WebviewDaemonProxy + createWebviewDaemonProxyFetch', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  let restoreWindow: (() => void) | undefined;

  beforeEach(() => {
    restoreWindow = installTestWindow().restore;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    restoreWindow?.();
    restoreWindow = undefined;
  });

  it('proxies DaemonClient REST JSON, 304/204, binary bodies, and multi-chunk SSE over postMessage without exposing the bearer token', async () => {
    const SECRET_TOKEN = 'host-only-daemon-secret-token';
    const seenAuthHeaders: Array<string | undefined> = [];
    const seenStrippedHeaders: Array<Record<string, string | undefined>> = [];
    let sseConnectionClosed!: () => void;
    const sseClosedPromise = new Promise<void>((resolve) => {
      sseConnectionClosed = resolve;
    });

    const server = await startLoopbackServer(async (req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      seenStrippedHeaders.push({
        cookie: req.headers.cookie,
        origin: req.headers.origin,
      });

      if (req.headers.authorization !== `Bearer ${SECRET_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (req.url === '/capabilities') {
        if (req.headers['if-none-match'] === '"etag-1"') {
          res.writeHead(304, { ETag: '"etag-1"' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: '"etag-1"',
        });
        res.end(
          JSON.stringify({
            v: 1,
            mode: 'native',
            workspaceCwd: '/remote/project',
            features: ['health'],
            modelServices: [],
          }),
        );
        return;
      }

      if (req.url === '/empty' && req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.url === '/binary' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk));
        }
        const received = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.concat([Buffer.from([0xde, 0xad]), received]));
        return;
      }

      if (req.url?.startsWith('/session/sess-1/events')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Qwen-Event-Epoch': 'epoch-42',
          'X-Qwen-SSE-Stream-Id': '11111111-1111-4111-8111-111111111111',
        });
        // Split a 3-byte UTF-8 Chinese character ("你" = E4 BD A0) across two
        // raw chunks to verify byte-exact base64 framing never corrupts UTF-8.
        const event1 = Buffer.from(
          `id: 1\ndata: ${JSON.stringify({
            v: 1,
            id: 1,
            type: 'content_chunk',
            sessionId: 'sess-1',
            data: { text: '你好世界' },
          })}\n\n`,
          'utf8',
        );
        const splitAt = event1.indexOf(0xe4) + 1;
        res.write(event1.subarray(0, splitAt));
        setTimeout(() => {
          res.write(event1.subarray(splitAt));
        }, 10);
        setTimeout(() => {
          res.write(
            `id: 2\ndata: ${JSON.stringify({
              v: 1,
              id: 2,
              type: 'turn_complete',
              sessionId: 'sess-1',
              data: { status: 'completed' },
            })}\n\n`,
          );
        }, 25);
        req.on('close', () => {
          sseConnectionClosed();
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    cleanups.push(() => server.close());

    const proxy = new WebviewDaemonProxy();
    const { client, webviewTarget, postedToHost } =
      createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });

    proxy.bind(webviewTarget, {
      baseUrl: server.baseUrl,
      token: SECRET_TOKEN,
    });

    // Real DaemonClient configured with sentinel origin, NO token, and proxy fetch.
    const daemonClient = new DaemonClient({
      baseUrl: DAEMON_PROXY_BASE_URL,
      fetch: client.fetch,
    });

    await expect(daemonClient.health()).resolves.toEqual({ status: 'ok' });
    const capabilities = await daemonClient.capabilities();
    expect(capabilities.workspaceCwd).toBe('/remote/project');

    // 304 Not Modified and 204 No Content must construct valid null-body Responses.
    const notModified = await client.fetch(
      `${DAEMON_PROXY_BASE_URL}/capabilities`,
      {
        headers: {
          'If-None-Match': '"etag-1"',
          Authorization: 'Bearer attacker-spoofed-token',
          Cookie: 'session=should-be-stripped',
          Origin: 'https://evil.example',
        },
      },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe('"etag-1"');
    expect(notModified.body).toBeNull();

    const noContent = await client.fetch(`${DAEMON_PROXY_BASE_URL}/empty`, {
      method: 'DELETE',
    });
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();

    // Binary upload & download round-trip.
    const uploadBytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
    const binaryRes = await client.fetch(`${DAEMON_PROXY_BASE_URL}/binary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: uploadBytes,
    });
    expect(binaryRes.status).toBe(200);
    expect(new Uint8Array(await binaryRes.arrayBuffer())).toEqual(
      new Uint8Array([0xde, 0xad, 0x00, 0x01, 0xfe, 0xff]),
    );

    // Live SSE streaming + custom headers + abort propagation to server socket.
    let learnedEpoch: string | undefined;
    let learnedStreamId: string | undefined;
    const sseAbort = new AbortController();
    const receivedEvents: Array<{ id?: number; type: string; data?: unknown }> =
      [];

    for await (const event of daemonClient.subscribeEvents('sess-1', {
      signal: sseAbort.signal,
      onEpoch: (epoch) => {
        learnedEpoch = epoch;
      },
      onSseStreamAccepted: (streamId) => {
        learnedStreamId = streamId;
      },
    })) {
      receivedEvents.push(
        event as { id?: number; type: string; data?: unknown },
      );
      if (receivedEvents.length === 2) {
        sseAbort.abort();
        break;
      }
    }

    await sseClosedPromise;
    expect(learnedEpoch).toBe('epoch-42');
    expect(learnedStreamId).toBe('11111111-1111-4111-8111-111111111111');
    expect(receivedEvents).toEqual([
      expect.objectContaining({
        id: 1,
        type: 'content_chunk',
        data: { text: '你好世界' },
      }),
      expect.objectContaining({
        id: 2,
        type: 'turn_complete',
        data: { status: 'completed' },
      }),
    ]);

    // Every upstream request received the host-injected secret token, never
    // leaked it in webview messages, and stripped Cookie/Origin/spoofed Auth.
    expect(seenAuthHeaders.every((h) => h === `Bearer ${SECRET_TOKEN}`)).toBe(
      true,
    );
    expect(
      seenStrippedHeaders.every(
        (h) => h.cookie === undefined && h.origin === undefined,
      ),
    ).toBe(true);
    expect(JSON.stringify(postedToHost)).not.toContain(SECRET_TOKEN);
  });

  it('rejects non-sentinel origins, protocol-relative paths, and non-loopback proxy bindings', async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>();
    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });

    expect(() =>
      proxy.bind(webviewTarget, {
        baseUrl: 'https://relay.example.com:4101',
        token: 'secret',
      }),
    ).toThrow(/loopback/i);

    proxy.bind(webviewTarget, {
      baseUrl: 'http://127.0.0.1:4101',
      token: 'secret',
    });

    await expect(client.fetch('http://127.0.0.1:9999/steal')).rejects.toThrow(
      TypeError,
    );
    await expect(client.fetch('https://evil.example/steal')).rejects.toThrow(
      TypeError,
    );
    await expect(
      client.fetch(`${DAEMON_PROXY_BASE_URL}//evil.example/steal`),
    ).rejects.toThrow(TypeError);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('ignores spoofed proxy responses from sandboxed child iframes', async () => {
    const posted: Array<{ type: string; data?: { requestId?: string } }> = [];
    const client = createWebviewDaemonProxyFetch({
      postMessage(msg) {
        posted.push(msg as { type: string; data?: { requestId?: string } });
      },
    });
    cleanups.push(() => client.dispose());

    const pendingPromise = client.fetch(`${DAEMON_PROXY_BASE_URL}/health`);
    await Promise.resolve();
    const requestId = posted[0]?.data?.requestId;
    expect(requestId).toBeTruthy();

    const responseFrom = (origin: string, status: number) =>
      new MessageEvent('message', {
        data: {
          type: DAEMON_PROXY_MESSAGE_TYPES.response,
          data: {
            requestId,
            status,
            statusText: 'OK',
            headers: [['content-type', 'application/json']],
            hasBody: false,
          },
        },
        origin,
      });

    // Artifact previews post from an opaque origin and MCP Apps from the
    // daemon's loopback origin; neither matches the webview's own origin.
    window.dispatchEvent(responseFrom('null', 200));
    window.dispatchEvent(responseFrom('http://127.0.0.1:9999', 200));

    let settled = false;
    void pendingPromise.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);

    // The preload frame posts with the webview's own origin.
    window.dispatchEvent(responseFrom(WEBVIEW_ORIGIN, 204));

    const response = await pendingPromise;
    expect(response.status).toBe(204);
  });

  it('aborts in-flight requests and errors open streams when the host unbinds the webview', async () => {
    let upstreamSignal: AbortSignal | undefined;
    const upstreamFetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });

    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });

    proxy.bind(webviewTarget, {
      baseUrl: 'http://127.0.0.1:4101',
      token: 'secret',
    });

    const requestPromise = client.fetch(`${DAEMON_PROXY_BASE_URL}/slow`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(upstreamFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4101/slow',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(upstreamSignal?.aborted).toBe(false);

    proxy.unbind(webviewTarget);
    expect(upstreamSignal?.aborted).toBe(true);
    await expect(requestPromise).rejects.toThrow(TypeError);
  });

  it('delivers a keepalive session detach across an actual host unbind while cancelling ordinary requests', async () => {
    let releaseResponses!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponses = resolve;
    });
    const detachHits: Array<{ url: string; auth: string | undefined }> = [];
    const server = await startLoopbackServer(async (req, res) => {
      if (req.url?.endsWith('/detach')) {
        detachHits.push({ url: req.url, auth: req.headers.authorization });
      }
      await responseGate;
      if (!res.destroyed) {
        res.writeHead(204).end();
      }
    });
    cleanups.push(async () => {
      releaseResponses();
      await server.close();
    });

    const upstreamSignals: Record<string, AbortSignal | undefined> = {};
    const upstreamFetch = vi.fn<typeof globalThis.fetch>((url, init) => {
      upstreamSignals[new URL(String(url)).pathname] =
        init?.signal ?? undefined;
      return globalThis.fetch(url, init);
    });

    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });
    proxy.bind(webviewTarget, {
      baseUrl: server.baseUrl,
      token: 'host-only-token',
    });

    const detach = client.fetch(
      `${DAEMON_PROXY_BASE_URL}/session/sess-1/detach`,
      { method: 'POST', keepalive: true },
    );
    const events = client.fetch(
      `${DAEMON_PROXY_BASE_URL}/session/sess-1/events`,
    );
    await vi.waitFor(() => {
      expect(detachHits).toHaveLength(1);
      expect(upstreamSignals['/session/sess-1/events']).toBeDefined();
    });

    // The webview reloads or its panel is disposed while both are in flight.
    proxy.unbind(webviewTarget);

    expect(upstreamSignals['/session/sess-1/events']?.aborted).toBe(true);
    expect(upstreamSignals['/session/sess-1/detach']?.aborted).toBe(false);
    await expect(events).rejects.toThrow(TypeError);

    releaseResponses();
    // The webview is gone, so the caller still sees a failure — but the daemon
    // received the teardown POST with the host-injected bearer token.
    await expect(detach).rejects.toThrow(TypeError);
    expect(detachHits).toEqual([
      { url: '/session/sess-1/detach', auth: 'Bearer host-only-token' },
    ]);
  });

  it('bounds a keepalive teardown request whose upstream never responds', async () => {
    vi.useFakeTimers();
    try {
      let detachSignal: AbortSignal | undefined;
      const upstreamFetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
        detachSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        });
      });
      const proxy = new WebviewDaemonProxy(upstreamFetch);
      const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
      cleanups.push(() => {
        client.dispose();
        proxy.unbindAll();
      });
      proxy.bind(webviewTarget, { baseUrl: 'http://127.0.0.1:4101' });

      const detach = client.fetch(
        `${DAEMON_PROXY_BASE_URL}/session/sess-1/detach`,
        { method: 'POST', keepalive: true },
      );
      // Attach a handler before advancing timers: the grace-period abort
      // rejects this promise from inside the awaited timer run.
      const detachOutcome = detach.catch((error: unknown) => error);
      await vi.waitFor(() => expect(upstreamFetch).toHaveBeenCalledTimes(1));

      proxy.unbind(webviewTarget);
      expect(detachSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(detachSignal?.aborted).toBe(true);
      expect(await detachOutcome).toBeInstanceOf(TypeError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps forwarding a keepalive teardown request when the webview transport is disposed', async () => {
    const upstreamSignals: Record<string, AbortSignal | undefined> = {};
    const upstreamFetch = vi.fn<typeof globalThis.fetch>((url, init) => {
      upstreamSignals[new URL(String(url)).pathname] =
        init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });
    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });
    proxy.bind(webviewTarget, { baseUrl: 'http://127.0.0.1:4101' });

    const detach = client.fetch(
      `${DAEMON_PROXY_BASE_URL}/session/sess-1/detach`,
      { method: 'POST', keepalive: true },
    );
    const health = client.fetch(`${DAEMON_PROXY_BASE_URL}/health`);
    await vi.waitFor(() => expect(upstreamFetch).toHaveBeenCalledTimes(2));

    client.dispose();

    expect(upstreamSignals['/health']?.aborted).toBe(true);
    expect(upstreamSignals['/session/sess-1/detach']?.aborted).toBe(false);
    await expect(health).rejects.toThrow(TypeError);
    await expect(detach).rejects.toThrow(TypeError);
  });

  it('forwards a keepalive teardown request when the transport is disposed in the same tick', async () => {
    const upstreamSignals: Record<string, AbortSignal | undefined> = {};
    const upstreamFetch = vi.fn<typeof globalThis.fetch>((url, init) => {
      upstreamSignals[new URL(String(url)).pathname] =
        init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });
    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });
    proxy.bind(webviewTarget, { baseUrl: 'http://127.0.0.1:4101' });

    const detach = client.fetch(
      `${DAEMON_PROXY_BASE_URL}/session/sess-1/detach`,
      { method: 'POST', keepalive: true },
    );
    const health = client.fetch(`${DAEMON_PROXY_BASE_URL}/health`);
    // The pagehide teardown races disposal: neither request has yielded yet.
    client.dispose();

    expect(upstreamFetch).toHaveBeenCalledTimes(2);
    expect(upstreamSignals['/health']?.aborted).toBe(true);
    expect(upstreamSignals['/session/sess-1/detach']?.aborted).toBe(false);
    await expect(health).rejects.toThrow(TypeError);
    await expect(detach).rejects.toThrow(TypeError);
  });

  it('recovers cleanly across dispose -> attach cycles and rejects malformed headers without leaking slots', async () => {
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(null, { status: 204 }),
    );
    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      client.dispose();
      proxy.unbindAll();
    });

    proxy.bind(webviewTarget, {
      baseUrl: 'http://127.0.0.1:4101',
      token: 'secret',
    });

    // React StrictMode unmounts then remounts effects on the same memoized handle.
    client.dispose();
    await expect(
      client.fetch(`${DAEMON_PROXY_BASE_URL}/health`),
    ).rejects.toThrow(TypeError);
    client.attach();

    const recovered = await client.fetch(`${DAEMON_PROXY_BASE_URL}/health`);
    expect(recovered.status).toBe(204);

    // Malformed header names passed directly over postMessage must return an
    // error frame instead of throwing an unhandled rejection or leaking a slot.
    const hostMessages: Array<{
      type?: string;
      data?: { requestId?: string; name?: string };
    }> = [];
    const capturingTarget: ProxyWebviewTarget = {
      postMessage(message: unknown) {
        hostMessages.push(
          message as {
            type?: string;
            data?: { requestId?: string; name?: string };
          },
        );
        return Promise.resolve(true);
      },
    };
    proxy.bind(capturingTarget, {
      baseUrl: 'http://127.0.0.1:4101',
      token: 'secret',
    });
    proxy.handleMessage(
      {
        type: DAEMON_PROXY_MESSAGE_TYPES.request,
        data: {
          requestId: 'bad-header-req',
          method: 'GET',
          url: `${DAEMON_PROXY_BASE_URL}/health`,
          headers: [['Invalid Header\r\n', 'value']],
        },
      },
      capturingTarget,
    );
    await vi.waitFor(() => {
      expect(hostMessages).toContainEqual(
        expect.objectContaining({
          type: DAEMON_PROXY_MESSAGE_TYPES.error,
          data: expect.objectContaining({
            requestId: 'bad-header-req',
            name: 'TypeError',
          }),
        }),
      );
    });
  });

  it('rejects a request past the concurrency cap while every slot is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstreamFetch = vi.fn<typeof globalThis.fetch>(async () => {
      await gate;
      return new Response(null, { status: 204 });
    });
    const proxy = new WebviewDaemonProxy(upstreamFetch);
    const { client, webviewTarget } = createJsonRoundTripBridge(proxy);
    cleanups.push(() => {
      release();
      client.dispose();
      proxy.unbindAll();
    });
    proxy.bind(webviewTarget, {
      baseUrl: 'http://127.0.0.1:4101',
      token: 'secret',
    });

    const inFlight = Array.from({ length: 128 }, (_, index) =>
      client.fetch(`${DAEMON_PROXY_BASE_URL}/slow/${index}`),
    );
    await vi.waitFor(() => {
      expect(upstreamFetch).toHaveBeenCalledTimes(128);
    });

    await expect(
      client.fetch(`${DAEMON_PROXY_BASE_URL}/over-cap`),
    ).rejects.toThrow(/concurrent/i);
    expect(upstreamFetch).toHaveBeenCalledTimes(128);

    release();
    await Promise.all(inFlight);
  });
});
