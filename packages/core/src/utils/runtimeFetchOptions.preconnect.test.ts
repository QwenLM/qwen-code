/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRuntimeFetchOptions,
  preconnectRuntimeOrigin,
  preloadRuntimeFetchModule,
  resetDispatcherCache,
} from './runtimeFetchOptions.js';

const withEnv = async (k: string, v: string, fn: () => Promise<void>) => {
  const prev = process.env[k];
  process.env[k] = v;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
};

describe('preconnectRuntimeOrigin', () => {
  const pc = preconnectRuntimeOrigin;
  const servers: http.Server[] = [];

  afterEach(async () => {
    resetDispatcherCache();
    const close = (s: http.Server) =>
      new Promise<void>((r) => s.close(() => r()));
    await Promise.all(servers.splice(0).map(close));
  });

  const listen = async (srv: http.Server, host = '127.0.0.1') => {
    srv.keepAliveTimeout = 60_000;
    const ok = await new Promise<boolean>((r) => {
      srv.once('error', () => r(false));
      srv.listen(0, host, () => r(true));
    });
    if (!ok) return undefined;
    return (servers.push(srv), (srv.address() as AddressInfo).port);
  };
  const startHttp = async (handler: http.RequestListener) => {
    let conns = 0;
    const srv = http.createServer(handler).on('connection', () => (conns += 1));
    return {
      baseUrl: `http://127.0.0.1:${await listen(srv)}`,
      conns: () => conns,
    };
  };
  const postWithOpts = async (url: string, proxyUrl?: string) => {
    await preloadRuntimeFetchModule();
    const o = buildRuntimeFetchOptions('openai', proxyUrl);
    const fn = (o?.fetch ?? globalThis.fetch) as (
      u: string,
      i?: RequestInit & Record<string, unknown>,
    ) => Promise<Response>;
    return fn(url, { method: 'POST', body: '{}', ...(o?.fetchOptions ?? {}) });
  };
  const genCert = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-tls-test-'));
    const [k, c] = [path.join(dir, 'k.pem'), path.join(dir, 'c.pem')];
    try {
      const a = 'req -x509 -newkey rsa:2048 -days 1 -nodes -subj /CN=127.0.0.1';
      execFileSync('openssl', [...a.split(' '), '-keyout', k, '-out', c], {
        stdio: 'ignore',
      });
      return {
        key: fs.readFileSync(k, 'utf8'),
        cert: fs.readFileSync(c, 'utf8'),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it('returns false for invalid/failing/timed-out/broken-proxy URLs without dialing direct', async () => {
    for (const u of ['', 'not-a-url', 'file:///tmp/t', 'ftp://example.com'])
      expect(await pc(u)).toBe(false);
    const { baseUrl, conns } = await startHttp((_q, s) => s.end());
    expect(await pc(baseUrl, 'http://bad proxy')).toBe(false);
    expect(conns()).toBe(0);
    const { baseUrl: hang } = await startHttp(() => {});
    expect(await pc(hang, undefined, 50)).toBe(false);
    expect(await pc('http://127.0.0.1:1', undefined, 200)).toBe(false);
  });

  it('warms undici dispatcher on HEAD (405), reuses direct & NO_PROXY sockets, and supports IPv6', async () => {
    const seen: Array<{ method?: string; url?: string }> = [];
    const { baseUrl, conns } = await startHttp((req, res) => {
      seen.push({ method: req.method, url: req.url });
      res.statusCode = req.method === 'HEAD' ? 405 : 200;
      res.end(req.method === 'HEAD' ? undefined : '{"ok":true}');
    });
    expect(await pc(`${baseUrl}/v1/chat`)).toBe(true);
    const res = await postWithOpts(`${baseUrl}/v1/chat`);
    expect(seen[0]).toEqual({ method: 'HEAD', url: '/' });
    expect([res.status, await res.text(), conns()]).toEqual([
      200,
      '{"ok":true}',
      1,
    ]);

    resetDispatcherCache();
    await withEnv('NO_PROXY', '127.0.0.1', async () => {
      const [proxy, before] = ['http://127.0.0.1:1', conns()];
      expect(await pc(`${baseUrl}/v1`, proxy)).toBe(true);
      const pRes = await postWithOpts(`${baseUrl}/v1/chat`, proxy);
      expect([pRes.status, conns()]).toEqual([200, before + 1]);
    });

    const v6 = await listen(
      http.createServer(
        (q, s) => ((s.statusCode = q.method === 'HEAD' ? 204 : 200), s.end()),
      ),
      '::1',
    );
    if (v6) expect(await pc(`http://[::1]:${v6}/v1`)).toBe(true);
  });

  it('rejects self-signed HTTPS by default and reuses TLS session when insecure', async () => {
    let [conns, tlsCount] = [0, 0];
    const srv = https
      .createServer(genCert(), (q, s) => {
        s.statusCode = q.method === 'HEAD' ? 204 : 200;
        s.end('tls-ok');
      })
      .on('connection', () => (conns += 1))
      .on('secureConnection', () => (tlsCount += 1));
    const url = `https://127.0.0.1:${await listen(srv as unknown as http.Server)}`;
    expect(await pc(`${url}/v1`, undefined, 2_000)).toBe(false);
    [conns, tlsCount] = [0, 0];
    resetDispatcherCache();
    await withEnv('QWEN_TLS_INSECURE', '1', async () => {
      expect(await pc(`${url}/v1`, undefined, 2_000)).toBe(true);
      const res = await postWithOpts(`${url}/v1/chat`);
      expect([res.status, await res.text(), conns, tlsCount]).toEqual([
        200,
        'tls-ok',
        1,
        1,
      ]);
    });
  });
});
