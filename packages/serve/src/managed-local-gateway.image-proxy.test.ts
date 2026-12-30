/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer as createHttpServer,
  request as httpRequest,
  type Server as HttpServer,
} from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STREAM_TEST_PNG,
  startStreamingImageProxyStack,
} from './__tests__/image-proxy-stream-stack.js';
import {
  startManagedLocalGateway,
  type ManagedLocalGatewayHandle,
} from './managed-local-gateway.js';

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

const BROWSER_TOKEN = 'managed-only-browser-token-123456';
const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

describe('managed-local gateway image proxy lifecycle', () => {
  let rootDir: string;
  let webShellDir: string;
  let dataDir: string;
  let discoveryDir: string;
  let javaServer: HttpServer;
  let javaUrl: string;
  let gateway: ManagedLocalGatewayHandle | undefined;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'qwen-managed-local-img-'));
    webShellDir = path.join(rootDir, 'web-shell');
    dataDir = path.join(rootDir, 'managed-local');
    discoveryDir = path.join(rootDir, 'daemon-discovery');
    await mkdir(path.join(webShellDir, 'assets'), { recursive: true });
    await mkdir(path.join(dataDir, 'logs'), { recursive: true });
    await mkdir(path.join(dataDir, 'database'), { recursive: true });
    await mkdir(path.join(dataDir, 'harness'), { recursive: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
    await writeFile(
      path.join(webShellDir, 'index.html'),
      '<html><head><title>Qwen</title></head><body>WebShell</body></html>',
    );
    await writeFile(
      path.join(webShellDir, 'assets', 'app-12345678.js'),
      'console.log("app");',
    );
    javaServer = createHttpServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = javaServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Missing java port');
    }
    javaUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    javaServer.closeAllConnections();
    await new Promise<void>((resolve) => javaServer.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function startGateway() {
    return startManagedLocalGateway({
      port: 0,
      hostname: '127.0.0.1',
      token: BROWSER_TOKEN,
      dataDirectory: dataDir,
      webShellDir,
      discoveryDir,
      qwenCodeVersion: '0.31.0-test',
      managedLocalWeb: {
        javaUrl,
        signingKey: SIGNING_KEY,
        tenantId: 'tenant-local',
        actorId: 'owner',
        productScope: 'local:test-install',
        agentId: 'qwen-code',
        approvalMode: 'auto-edit',
        dataDirectory: dataDir,
      },
    });
  }

  function authedFetch(targetPath: string, init: RequestInit = {}) {
    return fetch(`${gateway!.url}${targetPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${BROWSER_TOKEN}`,
        ...init.headers,
      },
    });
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
    gateway = await startGateway();
    const requestUrl = new URL(
      `/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
      gateway.url,
    );
    const req = httpRequest(
      {
        hostname: requestUrl.hostname,
        port: requestUrl.port,
        path: `${requestUrl.pathname}${requestUrl.search}`,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${BROWSER_TOKEN}`,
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
      const closePromise = gateway.close();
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
      gateway = await startGateway();
      const responsePromise = authedFetch(
        `/image-proxy?url=${encodeURIComponent('http://93.184.216.34/stream.png')}`,
        { headers: { Connection: 'close' } },
      );
      await stream.started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value!)).toEqual(STREAM_TEST_PNG.subarray(0, 4));
      expect(stack.openSockets()).toBe(1);

      const closeStart = Date.now();
      const closePromise = gateway.close();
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
