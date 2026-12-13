/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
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
      'http://127.0.0.1:9/x.png',
      'http://10.0.0.1/x.png',
      'http://192.168.1.1/x.png',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/x.png',
      // new URL() canonicalizes mapped literals to hex, so the guard must
      // expand them rather than match a dotted-decimal spelling.
      'http://[::ffff:7f00:1]/x.png',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://[::ffff:127.0.0.1]/x.png',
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
        headers: { location: 'http://127.0.0.1:9/internal.png' },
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
});
