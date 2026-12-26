/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import express from 'express';
import { Agent, ProxyAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerImageProxyRoutes } from './image-proxy.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    if (host === 'rebind.example') {
      return [{ address: '10.0.0.5', family: 4 }];
    }
    if (host === 'hop-two.example') {
      return [{ address: '93.184.216.35', family: 4 }];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const clientFetch = globalThis.fetch.bind(globalThis);
const openServers: Server[] = [];
const openDisposers: Array<() => Promise<void>> = [];

async function listen(server: Server): Promise<number> {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  openServers.push(server);
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openDisposers.length > 0) {
    const dispose = openDisposers.pop()!;
    await dispose();
  }
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((ok) => {
      server.closeAllConnections?.();
      server.close(() => ok());
    });
  }
});

async function startProxyApp(
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<string> {
  const app = express();
  const dispose = registerImageProxyRoutes(app, {
    maxBytes: 1024,
    timeoutMs: 2000,
    env,
  });
  openDisposers.push(dispose);
  const port = await listen(createServer(app));
  return `http://127.0.0.1:${port}`;
}

interface TunnelObservation {
  url: string | undefined;
  host: string | undefined;
  proxyAuth: string | undefined;
}

async function startTunnelingProxy(upstreamPort?: number): Promise<{
  port: number;
  connects: TunnelObservation[];
  openSockets: () => number;
}> {
  const connects: TunnelObservation[] = [];
  let openSockets = 0;
  const server = createServer((_req, res) => {
    res.statusCode = 502;
    res.end();
  });
  server.on('connect', (req, clientSocket: Socket, head: Buffer) => {
    connects.push({
      url: req.url,
      host: req.headers.host,
      proxyAuth: req.headers['proxy-authorization'],
    });
    openSockets += 1;
    clientSocket.once('close', () => {
      openSockets -= 1;
    });
    if (upstreamPort === undefined) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
      return;
    }
    const upstream = connect({ host: '127.0.0.1', port: upstreamPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.end();
      }
    });
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.once('close', () => upstream.destroy());
  });
  const port = await listen(server);
  return { port, connects, openSockets: () => openSockets };
}

describe('GET /image-proxy proxy environment handling', () => {
  it('tunnels HTTP image fetches through http_proxy with the validated hostname and preserves proxy credentials', async () => {
    const receivedHosts: Array<string | undefined> = [];
    const upstreamPort = await listen(
      createServer((req, res) => {
        receivedHosts.push(req.headers.host);
        res.setHeader('content-type', 'image/png');
        res.end(PNG);
      }),
    );
    const { port: proxyPort, connects } =
      await startTunnelingProxy(upstreamPort);
    const base = await startProxyApp({
      http_proxy: `http://alice:secret@127.0.0.1:${proxyPort}`,
    });

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('http://img.example/shot.png')}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);

    expect(connects).toEqual([
      {
        url: 'img.example:80',
        host: 'img.example',
        proxyAuth: `Basic ${Buffer.from('alice:secret').toString('base64')}`,
      },
    ]);
    expect(receivedHosts).toEqual(['img.example']);
  });

  it('tunnels HTTPS targets through https_proxy preserving the hostname for domain-routing proxies', async () => {
    const { port: proxyPort, connects } = await startTunnelingProxy();
    const base = await startProxyApp({
      https_proxy: `127.0.0.1:${proxyPort}`,
    });

    const hostRes = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://img.example/a.png')}`,
    );
    expect(hostRes.status).toBe(502);

    const v6Res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://[2606:4700:4700::1111]/b.png')}`,
    );
    expect(v6Res.status).toBe(502);

    expect(connects).toEqual([
      {
        url: 'img.example:443',
        host: 'img.example',
        proxyAuth: undefined,
      },
      {
        url: '[2606:4700:4700::1111]:443',
        host: '[2606:4700:4700::1111]',
        proxyAuth: undefined,
      },
    ]);
  });

  it('falls back from HTTPS_PROXY to HTTP_PROXY for https targets', async () => {
    const { port: proxyPort, connects } = await startTunnelingProxy();
    const base = await startProxyApp({
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    });

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://img.example/fallback.png')}`,
    );
    expect(res.status).toBe(502);
    expect(connects).toHaveLength(1);
    expect(connects[0]?.url).toBe('img.example:443');
  });

  it('bypasses the proxy with a direct pinned Agent when NO_PROXY matches', async () => {
    const base = await startProxyApp({
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '.example.com, exact.example:443',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );

    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://sub.example.com/a.png')}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://exact.example/b.png')}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://other.example/c.png')}`,
        )
      ).status,
    ).toBe(200);

    const dispatchers = fetchSpy.mock.calls.map(
      ([, init]) => (init as RequestInit & { dispatcher?: unknown }).dispatcher,
    );
    expect(dispatchers[0]).toBeInstanceOf(Agent);
    expect(dispatchers[1]).toBeInstanceOf(Agent);
    expect(dispatchers[2]).toBeInstanceOf(ProxyAgent);
  });

  it('treats wildcard * inside a comma-separated NO_PROXY list as matching all hosts', async () => {
    const base = await startProxyApp({
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: 'localhost, *',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://img.example/wildcard.png')}`,
    );
    expect(res.status).toBe(200);
    const dispatcher = (
      fetchSpy.mock.calls[0]![1] as RequestInit & { dispatcher?: unknown }
    ).dispatcher;
    expect(dispatcher).toBeInstanceOf(Agent);
  });

  it('prefers lowercase https_proxy over uppercase HTTPS_PROXY', async () => {
    const { port: lowerPort, connects: lowerConnects } =
      await startTunnelingProxy();
    const { port: upperPort, connects: upperConnects } =
      await startTunnelingProxy();
    const base = await startProxyApp({
      https_proxy: `http://127.0.0.1:${lowerPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${upperPort}`,
    });

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://img.example/case.png')}`,
    );
    expect(res.status).toBe(502);
    expect(lowerConnects).toHaveLength(1);
    expect(upperConnects).toEqual([]);
  });

  it('still rejects private and rebinding targets before touching the configured proxy', async () => {
    const { port: proxyPort, connects } = await startTunnelingProxy();
    const base = await startProxyApp({
      https_proxy: `http://127.0.0.1:${proxyPort}`,
      http_proxy: `http://127.0.0.1:${proxyPort}`,
    });

    for (const url of [
      'http://127.0.0.1/internal.png',
      'https://169.254.169.254/latest/meta-data',
      'https://rebind.example/secret.png',
    ]) {
      const res = await clientFetch(
        `${base}/image-proxy?url=${encodeURIComponent(url)}`,
      );
      expect(res.status).toBe(400);
    }
    expect(connects).toEqual([]);
  });

  it('re-evaluates proxy routing and re-pins each redirect hop', async () => {
    const base = await startProxyApp({
      https_proxy: 'http://127.0.0.1:10809',
      no_proxy: 'hop-two.example',
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://hop-two.example/final.png' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://hop-one.example/start.png')}`,
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const hopOneDispatcher = (
      fetchSpy.mock.calls[0]![1] as RequestInit & { dispatcher?: unknown }
    ).dispatcher;
    const hopTwoDispatcher = (
      fetchSpy.mock.calls[1]![1] as RequestInit & { dispatcher?: unknown }
    ).dispatcher;
    expect(hopOneDispatcher).toBeInstanceOf(ProxyAgent);
    expect(hopTwoDispatcher).toBeInstanceOf(Agent);
  });

  it('returns 502 cleanly for unsupported SOCKS proxy URLs', async () => {
    const base = await startProxyApp({
      https_proxy: 'socks5h://127.0.0.1:1080',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const res = await clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://img.example/a.png')}`,
    );
    expect(res.status).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reuses one cached ProxyAgent per proxyUrl across requests and destroys it on dispose', async () => {
    const app = express();
    const dispose = registerImageProxyRoutes(app, {
      maxBytes: 1024,
      timeoutMs: 2000,
      env: {
        https_proxy: 'http://127.0.0.1:10809',
        no_proxy: 'direct.example',
      },
    });
    openDisposers.push(dispose);
    const port = await listen(createServer(app));
    const base = `http://127.0.0.1:${port}`;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );

    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://img.example/1.png')}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://img.example/2.png')}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://direct.example/3.png')}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://direct.example/4.png')}`,
        )
      ).status,
    ).toBe(200);

    const dispatchers = fetchSpy.mock.calls.map(
      ([, init]) => (init as RequestInit & { dispatcher?: unknown }).dispatcher,
    );
    const firstProxy = dispatchers[0] as ProxyAgent;
    const secondProxy = dispatchers[1] as ProxyAgent;
    const firstDirect = dispatchers[2] as Agent;
    const secondDirect = dispatchers[3] as Agent;

    expect(firstProxy).toBeInstanceOf(ProxyAgent);
    expect(secondProxy).toBe(firstProxy);

    expect(firstDirect).toBeInstanceOf(Agent);
    expect(secondDirect).toBeInstanceOf(Agent);
    expect(firstDirect).not.toBe(secondDirect);

    const destroySpy = vi.spyOn(firstProxy, 'destroy');
    expect(destroySpy).not.toHaveBeenCalled();
    await dispose();
    const callsAfterFirstDispose = destroySpy.mock.calls.length;
    expect(callsAfterFirstDispose).toBeGreaterThanOrEqual(1);

    // Second dispose is a safe idempotent no-op.
    await dispose();
    expect(destroySpy).toHaveBeenCalledTimes(callsAfterFirstDispose);

    // A request racing after dispose uses an owned one-off ProxyAgent instead of
    // reusing the destroyed one.
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://img.example/5.png')}`,
        )
      ).status,
    ).toBe(200);
    const postDisposeProxy = (
      fetchSpy.mock.calls[4]![1] as RequestInit & { dispatcher?: unknown }
    ).dispatcher;
    expect(postDisposeProxy).toBeInstanceOf(ProxyAgent);
    expect(postDisposeProxy).not.toBe(firstProxy);

    // Each post-dispose request gets its own one-off ProxyAgent, proving the
    // closed guard keeps them out of the cache map.
    expect(
      (
        await clientFetch(
          `${base}/image-proxy?url=${encodeURIComponent('https://img.example/6.png')}`,
        )
      ).status,
    ).toBe(200);
    const secondPostDisposeProxy = (
      fetchSpy.mock.calls[5]![1] as RequestInit & { dispatcher?: unknown }
    ).dispatcher;
    expect(secondPostDisposeProxy).toBeInstanceOf(ProxyAgent);
    expect(secondPostDisposeProxy).not.toBe(firstProxy);
    expect(secondPostDisposeProxy).not.toBe(postDisposeProxy);
  });

  it('keeps an active cached proxied response alive across dispose and destroys its tunnel after streaming', async () => {
    let releaseRest!: () => void;
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let upstreamStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    const upstreamPort = await listen(
      createServer(async (_req, res) => {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': PNG.length,
        });
        res.write(PNG.subarray(0, 4));
        upstreamStarted();
        await restGate;
        res.end(PNG.subarray(4));
      }),
    );
    const tunnel = await startTunnelingProxy(upstreamPort);
    const app = express();
    const dispose = registerImageProxyRoutes(app, {
      maxBytes: 1024,
      timeoutMs: 2000,
      env: { http_proxy: `http://127.0.0.1:${tunnel.port}` },
    });
    openDisposers.push(dispose);
    const port = await listen(createServer(app));
    const base = `http://127.0.0.1:${port}`;

    const responsePromise = clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('http://img.example/stream.png')}`,
    );
    try {
      await started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(PNG.subarray(0, 4));
      expect(tunnel.openSockets()).toBe(1);

      let disposed = false;
      const disposePromise = dispose().then(() => {
        disposed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(disposed).toBe(false);
      expect(tunnel.openSockets()).toBe(1);

      releaseRest();
      const chunks = [Buffer.from(first.value!)];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      expect(Buffer.concat(chunks)).toEqual(PNG);
      await disposePromise;
      await vi.waitFor(() => expect(tunnel.openSockets()).toBe(0));
    } finally {
      releaseRest();
    }
  });

  it('keeps concurrent cached responses alive across repeated dispose calls until the last stream finishes', async () => {
    const scheduled = new Map<
      string,
      { promise: Promise<void>; markStarted: () => void }
    >();
    const upstreamPort = await listen(
      createServer(async (req, res) => {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': PNG.length,
        });
        const gate = scheduled.get(req.url ?? '');
        if (!gate) {
          res.end(PNG);
          return;
        }
        scheduled.delete(req.url ?? '');
        res.write(PNG.subarray(0, 4));
        gate.markStarted();
        await gate.promise;
        res.end(PNG.subarray(4));
      }),
    );
    const arm = (path: string) => {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      scheduled.set(path, { promise, markStarted });
      return { started, release };
    };
    const gateA = arm('/first.png');
    const gateB = arm('/second.png');
    const tunnel = await startTunnelingProxy(upstreamPort);
    const app = express();
    const dispose = registerImageProxyRoutes(app, {
      maxBytes: 1024,
      timeoutMs: 5000,
      env: { http_proxy: `http://127.0.0.1:${tunnel.port}` },
    });
    openDisposers.push(dispose);
    const port = await listen(createServer(app));
    const base = `http://127.0.0.1:${port}`;
    const readAll = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      firstValue: Uint8Array,
    ) => {
      const chunks = [Buffer.from(firstValue)];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    };

    const responseA = clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('http://img.example/first.png')}`,
    );
    const responseB = clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('http://img.example/second.png')}`,
    );
    try {
      await Promise.all([gateA.started, gateB.started]);
      const [resA, resB] = await Promise.all([responseA, responseB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const readerA = resA.body!.getReader();
      const readerB = resB.body!.getReader();
      const [firstA, firstB] = await Promise.all([
        readerA.read(),
        readerB.read(),
      ]);
      expect(Buffer.from(firstA.value!)).toEqual(PNG.subarray(0, 4));
      expect(Buffer.from(firstB.value!)).toEqual(PNG.subarray(0, 4));
      expect(tunnel.openSockets()).toBeGreaterThanOrEqual(1);

      let firstDisposed = false;
      let secondDisposed = false;
      const disposeA = dispose().then(() => {
        firstDisposed = true;
      });
      const disposeB = dispose().then(() => {
        secondDisposed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(firstDisposed).toBe(false);
      expect(secondDisposed).toBe(false);

      gateA.release();
      expect(await readAll(readerA, firstA.value!)).toEqual(PNG);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(firstDisposed).toBe(false);
      expect(secondDisposed).toBe(false);

      gateB.release();
      expect(await readAll(readerB, firstB.value!)).toEqual(PNG);
      await Promise.all([disposeA, disposeB]);
      expect(firstDisposed).toBe(true);
      expect(secondDisposed).toBe(true);
      await vi.waitFor(() => expect(tunnel.openSockets()).toBe(0));
    } finally {
      gateA.release();
      gateB.release();
    }
  });

  it('force-destroys an active cached tunnel when dispose exceeds its grace period', async () => {
    let releaseRest!: () => void;
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let upstreamStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });
    const upstreamPort = await listen(
      createServer(async (_req, res) => {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': PNG.length,
        });
        res.write(PNG.subarray(0, 4));
        upstreamStarted();
        await restGate;
        res.end(PNG.subarray(4));
      }),
    );
    const tunnel = await startTunnelingProxy(upstreamPort);
    const app = express();
    const dispose = registerImageProxyRoutes(app, {
      maxBytes: 1024,
      timeoutMs: 5000,
      disposeTimeoutMs: 50,
      env: { http_proxy: `http://127.0.0.1:${tunnel.port}` },
    });
    openDisposers.push(dispose);
    const port = await listen(createServer(app));
    const base = `http://127.0.0.1:${port}`;
    const responsePromise = clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('http://img.example/stalled.png')}`,
    );
    try {
      await started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(PNG.subarray(0, 4));
      expect(tunnel.openSockets()).toBe(1);

      const outcome = await Promise.race([
        dispose().then(
          () => 'disposed',
          () => 'rejected',
        ),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 1000),
        ),
      ]);
      expect(outcome).toBe('disposed');
      await vi.waitFor(() => expect(tunnel.openSockets()).toBe(0));
      const readOutcome = await Promise.race([
        reader.read().then(
          ({ done }) => (done ? 'done' : 'value'),
          () => 'rejected',
        ),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 1000),
        ),
      ]);
      expect(readOutcome).toBe('rejected');
    } finally {
      releaseRest();
    }
  });
});
