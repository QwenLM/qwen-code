/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { lookup } from 'node:dns/promises';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImageProxyRoutes } from './image-proxy.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string, _opts?: object) =>
    host === 'rebind.example'
      ? [{ address: '10.0.0.5', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
  ),
}));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Captured before any spy: the test client must reach the real server even
// when the route's upstream fetch is mocked.
const clientFetch = globalThis.fetch.bind(globalThis);

let server: Server;
let base: string;

beforeEach(async () => {
  const app = express();
  registerImageProxyRoutes(app, { maxBytes: 64, timeoutMs: 2000 });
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
      'http://127.0.0.1/x.png',
      'http://10.0.0.1/x.png',
      'http://192.168.1.1/x.png',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/x.png',
      // new URL() canonicalizes mapped literals to hex, so the guard must
      // expand them rather than match a dotted-decimal spelling.
      'http://[::ffff:7f00:1]/x.png',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://[::ffff:127.0.0.1]/x.png',
      'http://[0:0:0:0:0:ffff:7f00:1]/x.png',
      // Well-known NAT64 can synthesize routes to private IPv4.
      'http://[64:ff9b::7f00:1]/x.png',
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

  it('re-validates redirect hops and refuses private ones', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/internal.png' },
      }),
    );
    expect((await get('https://example.com/redir.png')).status).toBe(400);
  });

  it('refuses a redirect hop to a mapped loopback literal', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://[::ffff:7f00:1]/internal.png' },
      }),
    );
    expect((await get('https://example.com/redir.png')).status).toBe(400);
  });

  it('relays a public IPv4-mapped IPv6 target', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    const res = await get('https://[::ffff:808:808]/a.png');
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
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

  it('bounds a blackholing DNS resolver by the deadline', async () => {
    // Real dns.lookup rejects on abort; the stall must honor the signal too.
    vi.mocked(lookup).mockImplementationOnce(
      (_host: string, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const started = Date.now();
    const res = await get('https://stall.example/x.png');
    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('aborts a stalled upstream fetch at the deadline', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const started = Date.now();
    const res = await get('https://example.com/slow.png');
    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(4000);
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
    const cross = await clientFetch(url, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(cross.status).toBe(403);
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
});
