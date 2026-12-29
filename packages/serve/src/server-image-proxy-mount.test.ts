/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { BridgeOptions } from './acp-session-bridge.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';

vi.mock('./idle-acp-reclamation.js', () => ({
  createIdleAcpReclaimer: () => vi.fn(),
  createIdleAcpReclamation: () => ({
    reclaim: vi.fn(),
    sweep: vi.fn(async () => 0),
  }),
}));

vi.mock('./acp-session-bridge.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./acp-session-bridge.js')>();
  return {
    ...actual,
    createAcpSessionBridge: (_options: BridgeOptions) =>
      new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (prop === 'then') return undefined;
            return vi.fn();
          },
        },
      ),
  };
});

const imageProxyImportGate = vi.hoisted(() => {
  let release: (() => void) | undefined;
  let promise: Promise<void> | undefined;
  return {
    arm: () => {
      promise = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release: () => {
      release?.();
      release = undefined;
      promise = undefined;
    },
    wait: () => promise,
  };
});

vi.mock('./routes/image-proxy.js', async (importOriginal) => {
  await imageProxyImportGate.wait();
  return importOriginal<typeof import('./routes/image-proxy.js')>();
});

import { createServeApp } from './server.js';

function listenServer(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

describe('createServeApp /image-proxy mount placement', () => {
  const openApps: Array<{
    app: ReturnType<typeof createServeApp>;
    server: Server;
  }> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (openApps.length > 0) {
      const { app, server } = openApps.pop()!;
      await new Promise<void>((ok) => server.close(() => ok()));
      await getServeAppLifecycle(app)?.close();
    }
  });

  it('disposes image-proxy agents when a first request races drain during lazy registration', async () => {
    imageProxyImportGate.arm();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.stubEnv('https_proxy', 'http://127.0.0.1:10809');
    vi.stubEnv('http_proxy', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');
    const realFetch = globalThis.fetch.bind(globalThis);
    const destroyCalls: Array<() => number> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith('https://93.184.216.34/')) {
        const dispatcher = (
          init as RequestInit & {
            dispatcher?: { destroy: () => Promise<void> };
          }
        ).dispatcher!;
        const destroySpy = vi.spyOn(dispatcher, 'destroy');
        destroyCalls.push(() => destroySpy.mock.calls.length);
        return new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return realFetch(input, init);
    });
    const probe = createServer();
    const port = await listenServer(probe);
    await new Promise<void>((ok) => probe.close(() => ok()));
    const app = createServeApp({
      hostname: '127.0.0.1',
      port,
      mode: 'http-bridge',
      token: 'mount-secret-token',
    });
    const server = createServer(app);
    getServeAppLifecycle(app).bindServer(server);
    await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
    openApps.push({ app, server });
    const requestReceived = new Promise<void>((resolve) => {
      server.once('request', () => resolve());
    });
    const requestPromise = fetch(
      `http://127.0.0.1:${port}/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
      {
        headers: {
          Authorization: 'Bearer mount-secret-token',
          Connection: 'close',
        },
      },
    ).catch(() => undefined);
    try {
      await requestReceived;
      const closePromise = getServeAppLifecycle(app).close({
        timeoutMs: 5000,
      });
      imageProxyImportGate.release();
      const outcome = await Promise.race([
        closePromise.then(
          () => 'closed',
          () => 'rejected',
        ),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 2000),
        ),
      ]);
      expect(outcome).toBe('closed');
      await requestPromise;
      await vi.waitFor(() => expect(destroyCalls.length).toBe(1));
      await vi.waitFor(() => expect(destroyCalls[0]!()).toBeGreaterThan(0));
    } finally {
      imageProxyImportGate.release();
    }
  });

  it('mounts /image-proxy behind bearerAuth and outside the pre-auth allowlist', async () => {
    const app = createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      token: 'mount-secret-token',
    });
    const server = createServer(app);
    getServeAppLifecycle(app).bindServer(server);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    openApps.push({ app, server });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const unauth = await request(server)
      .get(
        `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      )
      .set('Host', '127.0.0.1:4170');
    expect(unauth.status).toBe(401);

    const wrongBearer = await request(server)
      .get(
        `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      )
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer wrong-token');
    expect(wrongBearer.status).toBe(401);

    // Valid bearer passes bearerAuth and reaches the lazy-mounted route's SSRF guard.
    const authedPrivate = await request(server)
      .get(`/image-proxy?url=${encodeURIComponent('http://127.0.0.1/x.png')}`)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer mount-secret-token');
    expect(authedPrivate.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('disposes a cached image-proxy agent during app drain', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.stubEnv('https_proxy', 'http://127.0.0.1:10809');
    vi.stubEnv('http_proxy', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');
    const realFetch = globalThis.fetch.bind(globalThis);
    let upstreamDispatcher: { destroy: () => Promise<void> } | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith('https://93.184.216.34/')) {
        upstreamDispatcher = (
          init as RequestInit & {
            dispatcher?: { destroy: () => Promise<void> };
          }
        ).dispatcher;
        return new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return realFetch(input, init);
    });
    const app = createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      token: 'mount-secret-token',
    });
    const server = createServer(app);
    getServeAppLifecycle(app).bindServer(server);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    openApps.push({ app, server });

    const response = await request(server)
      .get(
        `/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
      )
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer mount-secret-token');
    expect(response.status).toBe(200);
    expect(Buffer.from(response.body as Buffer)).toEqual(png);
    expect(upstreamDispatcher).toBeDefined();
    const destroySpy = vi.spyOn(upstreamDispatcher!, 'destroy');
    await getServeAppLifecycle(app).close();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('completes an in-flight proxied image response during app drain and disposes the tunnel', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let releaseRest!: () => void;
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let upstreamStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    const upstream = createServer(async (_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': png.length,
      });
      res.write(png.subarray(0, 4));
      upstreamStarted();
      await restGate;
      res.end(png.subarray(4));
    });
    const upstreamPort = await listenServer(upstream);
    let openProxySockets = 0;
    const proxy = createServer((_req, res) => {
      res.statusCode = 502;
      res.end();
    });
    proxy.on('connect', (_req, clientSocket: Socket, head: Buffer) => {
      openProxySockets += 1;
      clientSocket.once('close', () => {
        openProxySockets -= 1;
      });
      const upstreamSocket = connect(
        { host: '127.0.0.1', port: upstreamPort },
        () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
        },
      );
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.once('close', () => clientSocket.destroy());
    });
    const proxyPort = await listenServer(proxy);
    vi.stubEnv('http_proxy', `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('HTTP_PROXY', '');
    vi.stubEnv('HTTPS_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');

    const probe = createServer();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address() as AddressInfo;
        probe.close(() => resolve(address.port));
      });
    });
    try {
      const app = createServeApp({
        hostname: '127.0.0.1',
        port,
        mode: 'http-bridge',
        token: 'inflight-token',
      });
      const server = createServer(app);
      getServeAppLifecycle(app).bindServer(server);
      await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
      openApps.push({ app, server });

      const responsePromise = fetch(
        `http://127.0.0.1:${port}/image-proxy?url=${encodeURIComponent('http://93.184.216.34/stream.png')}`,
        {
          headers: {
            Authorization: 'Bearer inflight-token',
            Connection: 'close',
          },
        },
      );
      await started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(png.subarray(0, 4));
      expect(openProxySockets).toBe(1);

      const closePromise = getServeAppLifecycle(app).close({
        timeoutMs: 5000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(openProxySockets).toBe(1);

      releaseRest();
      const chunks = [Buffer.from(first.value!)];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      expect(Buffer.concat(chunks)).toEqual(png);
      await closePromise;
      await vi.waitFor(() => expect(openProxySockets).toBe(0));
    } finally {
      releaseRest();
      proxy.closeAllConnections();
      upstream.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => proxy.close(() => resolve())),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    }
  });
});
