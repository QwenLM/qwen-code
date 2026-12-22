/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { Agent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetDebugLoggingState,
  setDebugLogSession,
} from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { createPinnedLookup } from '../outbound-address-guard.js';
import { registerImageProxyRoutes } from './image-proxy.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string, _opts?: object) => {
    if (host === 'rebind.example') {
      return [{ address: '10.0.0.5', family: 4 }];
    }
    if (host === 'stall.example') {
      // Mimics Node 22 dns.promises.lookup: ignores AbortSignal and resolves late.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return [{ address: '93.184.216.34', family: 4 }];
    }
    if (host === 'hop-two.example') {
      return [{ address: '93.184.216.35', family: 4 }];
    }
    if (host === 'multi.example') {
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ];
    }
    if (host === 'mixed.example') {
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

type PinnedLookup = (
  hostname: string,
  options: { all?: boolean },
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

const pinnedLookups = vi.hoisted(() => [] as PinnedLookup[]);

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class CapturingAgent extends actual.Agent {
    constructor(options?: ConstructorParameters<typeof actual.Agent>[0]) {
      super(options);
      const lookup = (options as { connect?: { lookup?: unknown } } | undefined)
        ?.connect?.lookup;
      if (typeof lookup === 'function') {
        pinnedLookups.push(lookup as PinnedLookup);
      }
    }
  }
  return { ...actual, Agent: CapturingAgent };
});

function lookupAll(
  lookup: PinnedLookup,
  hostname: string,
): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) =>
    lookup(hostname, { all: true }, (error, addresses) =>
      error
        ? reject(error)
        : resolve(addresses as Array<{ address: string; family: number }>),
    ),
  );
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Captured before any spy: the test client must reach the real server even
// when the route's upstream fetch is mocked.
const clientFetch = globalThis.fetch.bind(globalThis);

let server: Server;
let base: string;

beforeEach(async () => {
  pinnedLookups.length = 0;
  const app = express();
  registerImageProxyRoutes(app, { maxBytes: 64, timeoutMs: 2000, env: {} });
  server = createServer(app);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((ok) => server.close(() => ok()));
});

function get(url: string) {
  return clientFetch(`${base}/image-proxy?url=${encodeURIComponent(url)}`);
}

describe('GET /image-proxy', () => {
  it('relays a public image same-origin with its content type', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    const res = await get('https://example.com/a.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
  });

  it('rejects loopback and private targets before fetching', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const url of [
      // Default ports so the port gate cannot mask the address partition.
      // Every IPv4 clause (0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12,
      // 192.0.0/24 metadata/NAT64, 192.0.2/24, 192.168/16, 198.18/15,
      // 198.51.100/24, 203.0.113/24, >=224) is pinned here.
      'http://0.0.0.0/x.png',
      'http://10.0.0.1/x.png',
      'http://10.255.255.254/x.png',
      'http://100.64.0.1/x.png',
      'http://100.127.255.255/x.png',
      'http://127.0.0.1/x.png',
      'http://169.254.169.254/latest/meta-data',
      'http://169.254.255.254/x.png',
      'http://172.16.0.1/x.png',
      'http://172.31.255.255/x.png',
      'http://192.0.0.192/opc/v2/instance/',
      'http://192.0.0.170/x.png',
      'http://192.0.2.1/x.png',
      'http://192.88.99.1/x.png',
      'http://192.168.1.1/x.png',
      'http://198.18.0.1/x.png',
      'http://198.19.255.255/x.png',
      'http://198.51.100.1/x.png',
      'http://203.0.113.1/x.png',
      'http://224.0.0.1/x.png',
      'http://[::1]/x.png',
      // new URL() canonicalizes mapped literals to hex, so the guard must
      // expand them rather than match a dotted-decimal spelling.
      'http://[::ffff:7f00:1]/x.png',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://[::ffff:127.0.0.1]/x.png',
      'http://[0:0:0:0:0:ffff:7f00:1]/x.png',
      // Non-public and IPv4-embedding IPv6 ranges: NAT64 (well-known & local),
      // 6to4, IPv4-compatible, Teredo (both canonicalized forms), site-local,
      // documentation.
      'http://[64:ff9b::7f00:1]/x.png',
      'http://[64:ff9b:1::7f00:1]/x.png',
      'http://[2002:7f00:1::]/x.png',
      'http://[::7f00:1]/x.png',
      'http://[2001::1]/x.png',
      'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/x.png',
      'http://[2001:1::1]/x.png',
      'http://[2001:3::1]/x.png',
      'http://[2001:100::1]/x.png',
      'http://[3fff::1]/x.png',
      'http://[fec0::1]/x.png',
      'http://[2001:db8::1]/x.png',
    ]) {
      const res = await get(url);
      expect(res.status).toBe(400);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects a public-looking hostname that resolves to a private address', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect((await get('https://rebind.example/x.png')).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects non-http protocols, credentials and odd ports', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const url of [
      'file:///etc/passwd',
      'https://user:pass@example.com/x.png',
      'https://example.com:8443/x.png',
      'http://127.0.0.1:9/x.png',
    ]) {
      expect((await get(url)).status).toBe(400);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects non-image content types', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    expect((await get('https://example.com/x')).status).toBe(415);
  });

  it('rejects oversized declared bodies', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '999' },
      }),
    );
    expect((await get('https://example.com/big.png')).status).toBe(413);
  });

  it('re-validates redirect hops manually and refuses private ones', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/internal.png' },
      }),
    );
    expect((await get('https://example.com/redir.png')).status).toBe(400);
    // Per-hop validation is only reachable when fetch does not auto-follow.
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('refuses a redirect hop to a mapped loopback literal', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://[::ffff:7f00:1]/internal.png' },
      }),
    );
    expect((await get('https://example.com/redir.png')).status).toBe(400);
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('relays public IPv4, public IPv6 and public IPv4-mapped IPv6 targets', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );
    for (const url of [
      'https://192.0.78.1/a.png',
      'https://[::ffff:808:808]/a.png',
      'https://[2606:4700:4700::1111]/a.png',
    ]) {
      const res = await get(url);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
    }
  });

  it('truncates a streamed body that exceeds the cap without content-length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(40));
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    await expect(
      get('https://example.com/chunked.png').then((r) => r.arrayBuffer()),
    ).rejects.toThrow();
  });

  it('bounds a slow DNS resolver that ignores AbortSignal by the deadline', async () => {
    // Node 22 dns.promises.lookup ignores AbortSignal; the mock mimics that
    // contract by resolving after 1200ms regardless of any signal.
    const shortApp = express();
    registerImageProxyRoutes(shortApp, {
      maxBytes: 64,
      timeoutMs: 200,
      env: {},
    });
    const shortServer = createServer(shortApp);
    await new Promise<void>((ok) => shortServer.listen(0, '127.0.0.1', ok));
    const addr = shortServer.address();
    const shortPort = typeof addr === 'object' && addr ? addr.port : 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const started = Date.now();
      const res = await clientFetch(
        `http://127.0.0.1:${shortPort}/image-proxy?url=${encodeURIComponent('https://stall.example/x.png')}`,
      );
      expect(res.status).toBe(502);
      expect(Date.now() - started).toBeLessThan(800);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((ok) => shortServer.close(() => ok()));
    }
  });

  it('aborts a stalled upstream fetch at the deadline', async () => {
    const shortApp = express();
    registerImageProxyRoutes(shortApp, {
      maxBytes: 64,
      timeoutMs: 200,
      env: {},
    });
    const shortServer = createServer(shortApp);
    await new Promise<void>((ok) => shortServer.listen(0, '127.0.0.1', ok));
    const addr = shortServer.address();
    const shortPort = typeof addr === 'object' && addr ? addr.port : 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    try {
      const started = Date.now();
      const res = await clientFetch(
        `http://127.0.0.1:${shortPort}/image-proxy?url=${encodeURIComponent('https://example.com/slow.png')}`,
      );
      expect(res.status).toBe(502);
      expect(Date.now() - started).toBeLessThan(800);
    } finally {
      await new Promise<void>((ok) => shortServer.close(() => ok()));
    }
  });

  it('redacts URL userinfo before writing debug rejection logs', async () => {
    const logged: string[] = [];
    const prevFlag = process.env['QWEN_DEBUG_LOG_FILE'];
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(fs, 'appendFile').mockImplementation(async (_p, data) => {
      logged.push(String(data));
    });
    setDebugLogSession({ getSessionId: () => 'image-proxy-redact-test' });
    try {
      const initialRes = await get(
        'https://alice:secret-initial-pw@example.com/a.png',
      );
      expect(initialRes.status).toBe(400);

      const spaceRes = await get(
        'https://carol:secret space pw@example.com/s.png',
      );
      expect(spaceRes.status).toBe(400);

      const malformedRes = await get(
        'https://dave:secret-malformed-pw@[::invalid/m.png',
      );
      expect(malformedRes.status).toBe(400);

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://bob:secret-redir-pw@example.com/b.png',
          },
        }),
      );
      const redirRes = await get('https://example.com/redir.png');
      expect(redirRes.status).toBe(400);

      await wait(50);
      const joined = logged.join('\n');
      expect(joined).toContain('credentials in url');
      expect(joined).not.toContain('secret-initial-pw');
      expect(joined).not.toContain('secret-redir-pw');
      expect(joined).not.toContain('secret space pw');
      expect(joined).not.toContain('secret%20space%20pw');
      expect(joined).not.toContain('secret-malformed-pw');
      expect(joined).not.toContain('alice');
      expect(joined).not.toContain('bob');
      expect(joined).not.toContain('carol');
      expect(joined).not.toContain('dave');
    } finally {
      setDebugLogSession(null);
      resetDebugLoggingState();
      if (prevFlag === undefined) delete process.env['QWEN_DEBUG_LOG_FILE'];
      else process.env['QWEN_DEBUG_LOG_FILE'] = prevFlag;
    }
  });

  it('honors socket backpressure without accumulating listeners and wakes on deadline', async () => {
    const chunkSize = 64 * 1024;
    const totalChunks = 96; // 6 MiB — exceeds loopback socket send+recv buffers
    const totalBytes = chunkSize * totalChunks;
    const bpApp = express();
    registerImageProxyRoutes(bpApp, {
      maxBytes: totalBytes,
      timeoutMs: 5000,
      env: {},
    });
    const bpServer = createServer(bpApp);
    await new Promise<void>((ok) => bpServer.listen(0, '127.0.0.1', ok));
    const addr = bpServer.address();
    const bpPort = typeof addr === 'object' && addr ? addr.port : 0;

    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    try {
      let pulled = 0;
      const chunk = new Uint8Array(chunkSize);
      chunk.set(PNG, 0);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= totalChunks) {
            controller.close();
            return;
          }
          pulled += 1;
          controller.enqueue(chunk);
        },
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

      const sock = connect({ host: '127.0.0.1', port: bpPort });
      const rawChunks: Buffer[] = [];
      let doneResolve!: () => void;
      const done = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });
      sock.on('data', (buf: Buffer) => rawChunks.push(buf));
      sock.on('end', () => doneResolve());
      sock.on('close', () => doneResolve());
      await new Promise<void>((ok) => sock.once('connect', ok));
      sock.pause();
      sock.write(
        `GET /image-proxy?url=${encodeURIComponent('https://example.com/big.png')} HTTP/1.1\r\nHost: 127.0.0.1:${bpPort}\r\nConnection: close\r\n\r\n`,
      );
      await wait(150);
      // While the client socket is paused, backpressure must stop the proxy
      // from draining the whole upstream body into memory.
      expect(pulled).toBeGreaterThan(0);
      expect(pulled).toBeLessThan(totalChunks);

      sock.resume();
      await done;
      const raw = Buffer.concat(rawChunks);
      const headerEnd = raw.indexOf('\r\n\r\n');
      expect(headerEnd).toBeGreaterThan(0);
      const headerText = raw.subarray(0, headerEnd).toString('latin1');
      expect(headerText).toContain('HTTP/1.1 200 OK');
      // Chunked transfer encoding delivers all 6 MiB intact.
      expect(pulled).toBe(totalChunks);
      expect(
        warnings.filter((w) => w.name === 'MaxListenersExceededWarning'),
      ).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      await new Promise<void>((ok) => bpServer.close(() => ok()));
    }

    // Deadline wake while stalled on drain: a paused client must not hang past timeoutMs.
    let serverClosedResolve!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      serverClosedResolve = resolve;
    });
    const stallApp = express();
    stallApp.use((_req, res, next) => {
      res.once('close', () => serverClosedResolve());
      next();
    });
    registerImageProxyRoutes(stallApp, {
      maxBytes: totalBytes,
      timeoutMs: 250,
      env: {},
    });
    const stallServer = createServer(stallApp);
    await new Promise<void>((ok) => stallServer.listen(0, '127.0.0.1', ok));
    const stallAddr = stallServer.address();
    const stallPort =
      typeof stallAddr === 'object' && stallAddr ? stallAddr.port : 0;
    let sock: ReturnType<typeof connect> | undefined;
    try {
      let stalledPulled = 0;
      const chunk = new Uint8Array(chunkSize);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (stalledPulled >= totalChunks) {
            controller.close();
            return;
          }
          stalledPulled += 1;
          controller.enqueue(chunk);
        },
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );
      const started = Date.now();
      sock = connect({ host: '127.0.0.1', port: stallPort });
      let receivedBytes = 0;
      sock.on('data', (buf: Buffer) => {
        receivedBytes += buf.byteLength;
      });
      const clientDone = new Promise<void>((resolve) =>
        sock!.once('close', resolve),
      );
      await new Promise<void>((ok) => sock!.once('connect', ok));
      sock.pause();
      sock.write(
        `GET /image-proxy?url=${encodeURIComponent('https://example.com/stall.png')} HTTP/1.1\r\nHost: 127.0.0.1:${stallPort}\r\nConnection: close\r\n\r\n`,
      );
      await serverClosed;
      expect(Date.now() - started).toBeLessThan(1500);
      expect(stalledPulled).toBeLessThan(totalChunks);
      // Draining the paused client socket reveals the truncated response.
      sock.resume();
      await clientDone;
      expect(receivedBytes).toBeLessThan(totalBytes);
    } finally {
      sock?.destroy();
      await new Promise<void>((ok) => stallServer.close(() => ok()));
    }
  });

  it('delivers a full body past timeoutMs when a slow client keeps making progress', async () => {
    const chunkSize = 64 * 1024;
    const totalChunks = 80; // 5 MiB — triggers backpressure across multiple reads
    const totalBytes = chunkSize * totalChunks;
    const slowApp = express();
    registerImageProxyRoutes(slowApp, {
      maxBytes: totalBytes,
      timeoutMs: 250,
      env: {},
    });
    const slowServer = createServer(slowApp);
    await new Promise<void>((ok) => slowServer.listen(0, '127.0.0.1', ok));
    const addr = slowServer.address();
    const slowPort = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      let sentChunks = 0;
      const chunk = new Uint8Array(chunkSize);
      chunk.set(PNG, 0);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sentChunks >= totalChunks) {
            controller.close();
            return;
          }
          sentChunks += 1;
          controller.enqueue(chunk);
        },
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

      // Paced reader: pauses 60ms every ~512 KiB so total delivery exceeds
      // timeoutMs (250ms) while every idle gap stays well below 250ms.
      const started = Date.now();
      const sock = connect({ host: '127.0.0.1', port: slowPort });
      let sincePause = 0;
      let rawBytes = 0;
      let headerText = '';
      let ended = false;
      const done = new Promise<void>((resolve) => {
        sock.on('end', () => {
          ended = true;
          resolve();
        });
        sock.on('close', () => resolve());
      });
      sock.on('data', (buf: Buffer) => {
        if (!headerText) headerText = buf.subarray(0, 128).toString('latin1');
        rawBytes += buf.byteLength;
        sincePause += buf.byteLength;
        if (sincePause >= 512 * 1024) {
          sincePause = 0;
          sock.pause();
          setTimeout(() => sock.resume(), 60);
        }
      });
      await new Promise<void>((ok) => sock.once('connect', ok));
      sock.write(
        `GET /image-proxy?url=${encodeURIComponent('https://example.com/slow-link.png')} HTTP/1.1\r\nHost: 127.0.0.1:${slowPort}\r\nConnection: close\r\n\r\n`,
      );
      await done;
      expect(Date.now() - started).toBeGreaterThan(250);
      expect(ended).toBe(true);
      expect(headerText).toContain('HTTP/1.1 200 OK');
      expect(sentChunks).toBe(totalChunks);
      expect(rawBytes).toBeGreaterThanOrEqual(totalBytes);
    } finally {
      await new Promise<void>((ok) => slowServer.close(() => ok()));
    }
  });

  it('stops pulling upstream when the client disconnects', async () => {
    let upstreamAborted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            upstreamAborted = true;
            reject(new Error('aborted'));
          });
        }),
    );
    const ac = new AbortController();
    const pending = clientFetch(
      `${base}/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      { signal: ac.signal },
    ).catch(() => null);
    await wait(50);
    ac.abort();
    await pending;
    await wait(50);
    expect(upstreamAborted).toBe(true);
    // The daemon must still serve after the disconnect (no write-after-destroy).
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    expect((await get('https://example.com/a.png')).status).toBe(200);
  });

  it('refuses cross-site fetch metadata but allows same-origin', async () => {
    const url = `${base}/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`;
    for (const value of ['cross-site', 'Cross-Site']) {
      const cross = await clientFetch(url, {
        headers: { 'Sec-Fetch-Site': value },
      });
      expect(cross.status).toBe(403);
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    const same = await clientFetch(url, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(same.status).toBe(200);
  });

  it('re-pins the redirect hop to its own validated address', async () => {
    const spy = vi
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
    expect((await get('https://hop-one.example/start.png')).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    const first = spy.mock.calls[0]![1] as RequestInit & {
      dispatcher?: unknown;
    };
    const second = spy.mock.calls[1]![1] as RequestInit & {
      dispatcher?: unknown;
    };
    expect(first.dispatcher).toBeInstanceOf(Agent);
    expect(second.dispatcher).toBeInstanceOf(Agent);
    expect(first.dispatcher).not.toBe(second.dispatcher);
    // Each hop re-validates and re-pins: hop two's lookup must yield hop
    // two's validated address and refuse hop one's hostname. Dropping the
    // redirect re-pin would leave hop one's pin in place (ENOTFOUND here).
    expect(pinnedLookups).toHaveLength(2);
    const [hopOne, hopTwo] = pinnedLookups as [PinnedLookup, PinnedLookup];
    expect(await lookupAll(hopOne, 'hop-one.example')).toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(await lookupAll(hopTwo, 'hop-two.example')).toEqual([
      { address: '93.184.216.35', family: 4 },
    ]);
    await expect(lookupAll(hopTwo, 'hop-one.example')).rejects.toMatchObject({
      code: 'ENOTFOUND',
    });
  });

  it('yields every validated address for a multi-address target', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    expect((await get('https://multi.example/a.png')).status).toBe(200);
    expect(pinnedLookups).toHaveLength(1);
    expect(await lookupAll(pinnedLookups[0]!, 'multi.example')).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    ]);
  });

  it('rejects a hostname when any resolved record is private', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    expect((await get('https://mixed.example/a.png')).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('createPinnedLookup', () => {
  const pin = {
    hostname: 'rebind.example',
    addresses: [{ address: '93.184.216.34', family: 4 }],
  };

  it('yields only the validated address for the validated hostname', async () => {
    const lookupFn = createPinnedLookup(pin);
    const one = await new Promise<{ address: string; family: number }>(
      (resolve, reject) =>
        lookupFn(pin.hostname, {}, (error, address, family) =>
          error
            ? reject(error)
            : resolve({ address: address as string, family: family as number }),
        ),
    );
    expect(one).toEqual({ address: '93.184.216.34', family: 4 });
    expect(
      await lookupAll(lookupFn as unknown as PinnedLookup, pin.hostname),
    ).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('honours the two-argument lookup overload', async () => {
    const lookupFn = createPinnedLookup(pin) as unknown as (
      hostname: string,
      callback: (
        error: NodeJS.ErrnoException | null,
        address: string,
        family: number,
      ) => void,
    ) => void;
    const answer = await new Promise<{ address: string; family: number }>(
      (resolve, reject) =>
        lookupFn(pin.hostname, (error, address, family) =>
          error ? reject(error) : resolve({ address, family }),
        ),
    );
    expect(answer).toEqual({ address: '93.184.216.34', family: 4 });
  });

  it('yields the full validated set in the multi-address branch', async () => {
    const lookupFn = createPinnedLookup({
      hostname: 'multi.example',
      addresses: [
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ],
    }) as unknown as PinnedLookup;
    expect(await lookupAll(lookupFn, 'multi.example')).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    ]);
    const first = await new Promise<{ address: string; family: number }>(
      (resolve, reject) =>
        lookupFn('multi.example', {}, (error, address, family) =>
          error
            ? reject(error)
            : resolve({ address: address as string, family: family as number }),
        ),
    );
    expect(first).toEqual({ address: '93.184.216.34', family: 4 });
  });

  it('refuses a hostname other than the validated one', async () => {
    const lookupFn = createPinnedLookup(pin);
    const error = await new Promise<NodeJS.ErrnoException>((resolve) =>
      lookupFn('other.example', {}, (err) =>
        resolve(err as NodeJS.ErrnoException),
      ),
    );
    expect(error.code).toBe('ENOTFOUND');
  });

  it('connects to the pinned address even when system DNS cannot resolve', async () => {
    // Real socket, no egress: the hostname does not exist in system DNS, so
    // only the pinned connect lookup can reach the local server.
    const pinServer = createServer((_req, res) => {
      res.setHeader('content-type', 'image/png');
      res.end(PNG);
    });
    await new Promise<void>((ok) => pinServer.listen(0, '127.0.0.1', ok));
    const addr = pinServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const dispatcher = new Agent({
      connect: {
        lookup: createPinnedLookup({
          hostname: 'nonexistent.invalid',
          addresses: [{ address: '127.0.0.1', family: 4 }],
        }),
      },
    });
    try {
      const init: RequestInit & { dispatcher: Agent } = { dispatcher };
      const res = await clientFetch(
        `http://nonexistent.invalid:${port}/a.png`,
        init,
      );
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);

      // Trailing-dot FQDN shares the same pinned hostname over a real socket.
      const fqdnRes = await clientFetch(
        `http://nonexistent.invalid.:${port}/a.png`,
        init,
      );
      expect(fqdnRes.status).toBe(200);
      expect(Buffer.from(await fqdnRes.arrayBuffer())).toEqual(PNG);
    } finally {
      await dispatcher.destroy();
      await new Promise<void>((ok) => pinServer.close(() => ok()));
    }
  });

  it('aborts a pinned upstream pull when the request signal fires', async () => {
    let upstreamClosed = false;
    const slowServer = createServer((_req, res) => {
      res.setHeader('content-type', 'image/png');
      res.write(PNG);
      res.once('close', () => {
        upstreamClosed = true;
      });
      // Body stays open so the abort, not completion, ends the pull.
    });
    await new Promise<void>((ok) => slowServer.listen(0, '127.0.0.1', ok));
    const addr = slowServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const dispatcher = new Agent({
      connect: {
        lookup: createPinnedLookup({
          hostname: 'nonexistent.invalid',
          addresses: [{ address: '127.0.0.1', family: 4 }],
        }),
      },
    });
    const controller = new AbortController();
    try {
      const init: RequestInit & { dispatcher: Agent; signal: AbortSignal } = {
        dispatcher,
        signal: controller.signal,
      };
      const pending = clientFetch(
        `http://nonexistent.invalid:${port}/slow.png`,
        init,
      ).catch(() => null);
      await wait(50);
      controller.abort();
      await pending;
      await vi.waitFor(() => expect(upstreamClosed).toBe(true));
    } finally {
      await dispatcher.destroy();
      await new Promise<void>((ok) => slowServer.close(() => ok()));
    }
  });
});
