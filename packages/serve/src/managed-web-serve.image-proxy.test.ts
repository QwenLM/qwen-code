/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STREAM_TEST_PNG,
  startStreamingImageProxyStack,
} from './__tests__/image-proxy-stream-stack.js';
import { runManagedWebServe } from './managed-web-serve.js';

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

const browserToken = 'browser-token';
const signingKey = 'operator-signing-key-with-thirty-two-bytes\n ';

describe('dedicated Managed Web gateway image proxy lifecycle', () => {
  let directory: string;
  let configFile: string;
  let keyFile: string;
  let peer: ReturnType<typeof createServer>;
  let gateway: Awaited<ReturnType<typeof runManagedWebServe>> | undefined;

  beforeEach(async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    directory = await mkdtemp(join(tmpdir(), 'qwen-managed-gateway-image-'));
    await mkdir(join(directory, 'assets'));
    await writeFile(
      join(directory, 'index.html'),
      '<html><head></head><body>WebShell</body></html>',
    );
    await writeFile(join(directory, 'assets', 'app-12345678.js'), 'app;');
    keyFile = join(directory, 'operator-signing-key');
    await writeFile(keyFile, signingKey, { mode: 0o600 });
    peer = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    const address = peer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing peer port');
    }
    configFile = join(directory, 'gateway.json');
    await writeFile(
      configFile,
      JSON.stringify({
        apiUrl: `http://127.0.0.1:${address.port}`,
        tenantId: 'tenant-a',
        actorId: 'operator-a',
        signingKeyFile: keyFile,
      }),
    );
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    peer.closeAllConnections();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function start() {
    gateway = await runManagedWebServe(
      {
        configFile,
        hostname: '127.0.0.1',
        port: 0,
        token: browserToken,
      },
      { webShellDir: directory, installSignalHandlers: false },
    );
    return gateway;
  }

  it('disposes image-proxy agents when a first request races close during lazy registration', async () => {
    imageProxyImportGate.arm();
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
        return new Response(STREAM_TEST_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return realFetch(input, init);
    });
    await start();
    const requestUrl = new URL(
      `/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
      gateway!.url,
    );
    const req = request(
      {
        hostname: requestUrl.hostname,
        port: requestUrl.port,
        path: `${requestUrl.pathname}${requestUrl.search}`,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${browserToken}`,
          Connection: 'close',
        },
      },
      (res) => {
        res.resume();
      },
    );
    const requestSent = new Promise<void>((resolve) => {
      req.on('socket', (socket: Socket) => {
        if (socket.connecting) socket.once('connect', () => resolve());
        else resolve();
      });
      req.on('error', () => resolve());
    });
    req.end();
    try {
      await requestSent;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const closePromise = gateway!.close();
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
      await vi.waitFor(() => expect(destroyCalls.length).toBe(1));
      await vi.waitFor(() => expect(destroyCalls[0]!()).toBeGreaterThan(0));
      gateway = undefined;
    } finally {
      imageProxyImportGate.release();
    }
  });

  it('closes promptly and aborts a streaming proxied image response', async () => {
    const stack = await startStreamingImageProxyStack();
    vi.stubEnv('http_proxy', `http://127.0.0.1:${stack.proxyPort}`);
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');
    const stream = stack.armStream();
    try {
      await start();
      const responsePromise = fetch(
        `${gateway!.url}/image-proxy?url=${encodeURIComponent('http://93.184.216.34/stream.png')}`,
        {
          headers: {
            Authorization: `Bearer ${browserToken}`,
            Connection: 'close',
          },
        },
      );
      await stream.started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(STREAM_TEST_PNG.subarray(0, 4));
      expect(stack.openSockets()).toBe(1);

      const closeStart = Date.now();
      const closePromise = gateway!.close();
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
      expect(Date.now() - closeStart).toBeLessThan(2000);
      const readOutcome = await Promise.race([
        reader.read().then(
          () => 'value',
          () => 'rejected',
        ),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 1000),
        ),
      ]);
      expect(readOutcome).toBe('rejected');
      await vi.waitFor(() => expect(stack.openSockets()).toBe(0));
      gateway = undefined;
    } finally {
      stream.release();
      await gateway?.close().catch(() => {});
      gateway = undefined;
      await stack.close();
    }
  });
});
