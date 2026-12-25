/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRuntimeFetchOptions,
  preconnectRuntimeOrigin,
  preloadRuntimeFetchModule,
  resetDispatcherCache,
} from './runtimeFetchOptions.js';

describe('preconnectRuntimeOrigin', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    resetDispatcherCache();
    await Promise.all(
      servers
        .splice(0)
        .map((s) => new Promise<void>((r) => s.close(() => r()))),
    );
  });

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<{ baseUrl: string; getConnectionCount: () => number }> {
    let connectionCount = 0;
    const server = http.createServer(handler);
    server.keepAliveTimeout = 60_000;
    server.on('connection', () => {
      connectionCount += 1;
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return {
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      getConnectionCount: () => connectionCount,
    };
  }

  it('returns false without throwing for invalid or non-http URLs', async () => {
    for (const url of [
      '',
      'not-a-url',
      'file:///tmp/test',
      'ftp://example.com',
    ]) {
      expect(await preconnectRuntimeOrigin(url)).toBe(false);
    }
  });

  it('warms the cached undici dispatcher on origin HEAD even for 405 and reuses the socket', async () => {
    const seenRequests: Array<{ method?: string; url?: string }> = [];
    const { baseUrl, getConnectionCount } = await startServer((req, res) => {
      seenRequests.push({ method: req.method, url: req.url });
      if (req.method === 'HEAD') {
        res.statusCode = 405;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });

    expect(
      await preconnectRuntimeOrigin(`${baseUrl}/v1/chat/completions`),
    ).toBe(true);
    expect(seenRequests).toEqual([{ method: 'HEAD', url: '/' }]);
    expect(getConnectionCount()).toBe(1);

    await preloadRuntimeFetchModule();
    const runtimeOpts = buildRuntimeFetchOptions('openai');
    const fetchFn = (runtimeOpts?.fetch ?? globalThis.fetch) as (
      input: string,
      init?: RequestInit & Record<string, unknown>,
    ) => Promise<Response>;
    const postRes = await fetchFn(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      body: '{}',
      ...(runtimeOpts?.fetchOptions ?? {}),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.text()).toBe('{"ok":true}');
    expect(getConnectionCount()).toBe(1);
  });

  it('returns false without throwing on connection failure or timeout', async () => {
    const { baseUrl } = await startServer(() => {});
    expect(await preconnectRuntimeOrigin(baseUrl, undefined, 50)).toBe(false);
    expect(
      await preconnectRuntimeOrigin('http://127.0.0.1:1', undefined, 200),
    ).toBe(false);
  });

  it('returns false without throwing on TLS verification failure against self-signed HTTPS', async () => {
    let generated: string;
    try {
      generated = execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-keyout',
          '/dev/stdout',
          '-out',
          '/dev/stdout',
          '-days',
          '1',
          '-nodes',
          '-subj',
          '/CN=127.0.0.1',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch {
      return;
    }
    const key = generated.match(
      /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/,
    )?.[0];
    const cert = generated.match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
    )?.[0];
    if (!key || !cert) return;
    const tlsServer = https.createServer({ key, cert }, (_req, res) =>
      res.end(),
    );
    servers.push(tlsServer as unknown as http.Server);
    await new Promise<void>((r) => tlsServer.listen(0, '127.0.0.1', () => r()));
    const { port } = tlsServer.address() as AddressInfo;
    expect(
      await preconnectRuntimeOrigin(
        `https://127.0.0.1:${port}/v1`,
        undefined,
        2_000,
      ),
    ).toBe(false);
  });

  it('supports IPv6 literal origins', async () => {
    const ipv6Server = http.createServer((req, res) => {
      res.statusCode = req.method === 'HEAD' ? 204 : 200;
      res.end();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ipv6Server.once('error', reject);
        ipv6Server.listen(0, '::1', () => resolve());
      });
    } catch {
      return;
    }
    servers.push(ipv6Server);
    const port = (ipv6Server.address() as AddressInfo).port;
    expect(await preconnectRuntimeOrigin(`http://[::1]:${port}/v1`)).toBe(true);
  });
});
