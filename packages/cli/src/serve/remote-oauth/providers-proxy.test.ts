/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRemoteOAuthConfig } from './config.js';
import {
  RemoteOAuthFlowError,
  RemoteOAuthProviderClient,
} from './providers.js';
import { createRemoteOAuthRuntime } from './routes.js';
import type {
  ResolvedGitHubOAuthProvider,
  ResolvedOidcOAuthProvider,
} from './types.js';

const activeServers: http.Server[] = [];

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
});

function resolveProvider(
  type: 'github' | 'oidc',
  origin: string,
): ResolvedGitHubOAuthProvider | ResolvedOidcOAuthProvider {
  const resolved = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin: 'https://daemon.example.com',
    allowBearer: false,
    persistSessions: false,
    providers: [
      type === 'github'
        ? {
            id: 'github',
            type: 'github',
            clientId: 'client-id',
            clientSecret: 'client-secret',
            webBaseUrl: origin,
            apiBaseUrl: origin,
            allowedSubjects: ['424242'],
          }
        : {
            id: 'oidc',
            type: 'oidc',
            clientId: 'client-id',
            clientSecret: 'client-secret',
            issuer: origin,
            allowedSubjects: ['user-1'],
          },
    ],
  });
  return resolved!.providers[0]!;
}

function createGitHubIdp(): { server: http.Server; hits: () => number } {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (
      req.method === 'POST' &&
      req.url?.endsWith('/login/oauth/access_token')
    ) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ access_token: 'idp-token' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/user') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ id: 424242, login: 'alice', name: 'Alice Dev' }),
      );
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  return { server, hits: () => hits };
}

function createTunnelingProxy(): { server: http.Server; connects: string[] } {
  const connects: string[] = [];
  const server = http.createServer((_req, res) => {
    res.statusCode = 502;
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? '';
    connects.push(authority);
    const lastColon = authority.lastIndexOf(':');
    const host = authority.slice(0, lastColon);
    const port = Number(authority.slice(lastColon + 1));
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return { server, connects };
}

async function exchangeGitHub(
  client: RemoteOAuthProviderClient,
  provider: ResolvedGitHubOAuthProvider,
) {
  return client.exchangeCodeAndVerify({
    provider,
    code: 'auth-code',
    redirectUri: 'https://daemon.example.com/auth/oauth/callback/github',
    codeVerifier: 'verifier',
    expectedNonce: 'nonce',
  });
}

describe('RemoteOAuthProviderClient outbound proxy support', () => {
  it('routes outbound requests through an injected HTTP_PROXY', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const proxy = createTunnelingProxy();
    const proxyPort = await listen(proxy.server);
    // Ambient proxy env must not override the injected snapshot.
    vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');

    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient({
      env: {
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: '',
      },
    });

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
    expect(proxy.connects).toContain(`127.0.0.1:${targetPort}`);
  });

  it('bypasses the proxy through injected NO_PROXY', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const proxy = createTunnelingProxy();
    const proxyPort = await listen(proxy.server);

    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient({
      env: {
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: '127.0.0.1',
      },
    });

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
    expect(proxy.connects).toHaveLength(0);
  });

  it('defers SOCKS proxy error to request time instead of failing construction', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;

    for (const env of [
      { HTTP_PROXY: 'socks5h://127.0.0.1:1080' },
      { http_proxy: 'socks5://127.0.0.1:1080' },
    ]) {
      let client: RemoteOAuthProviderClient | undefined;
      expect(() => {
        client = new RemoteOAuthProviderClient({ env });
      }).not.toThrow();
      await expect(exchangeGitHub(client!, provider)).rejects.toMatchObject({
        code: 'provider_error',
      });
    }
    expect(target.hits()).toBe(0);
  });

  it('keeps NO_PROXY exclusions direct even when a configured proxy URL is unsupported', async () => {
    for (const env of [
      {
        HTTP_PROXY: 'socks5h://127.0.0.1:1080',
        NO_PROXY: '127.0.0.1',
      },
      {
        http_proxy: 'socks5://127.0.0.1:1080',
        NO_PROXY: '*',
      },
      {
        HTTPS_PROXY: 'socks5h://127.0.0.1:1080',
        NO_PROXY: '127.0.0.1',
      },
    ]) {
      const target = createGitHubIdp();
      const targetPort = await listen(target.server);
      const provider = resolveProvider(
        'github',
        `http://127.0.0.1:${targetPort}`,
      ) as ResolvedGitHubOAuthProvider;
      const client = new RemoteOAuthProviderClient({ env });

      const identity = await exchangeGitHub(client, provider);

      expect(identity.subject).toBe('424242');
      expect(target.hits()).toBe(2);
    }
  });

  it('ignores an unsupported HTTPS proxy for an http target', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient({
      env: { HTTPS_PROXY: 'socks5h://127.0.0.1:1080' },
    });

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
  });

  it('uses an injected HTTPS_PROXY for https OIDC discovery even when HTTP_PROXY is unsupported', async () => {
    const connects: string[] = [];
    const proxyServer = http.createServer((_req, res) => {
      res.statusCode = 502;
      res.end();
    });
    proxyServer.on('connect', (req, socket) => {
      connects.push(req.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    const proxyPort = await listen(proxyServer);

    const provider = resolveProvider(
      'oidc',
      'https://idp.example.test',
    ) as ResolvedOidcOAuthProvider;
    const client = new RemoteOAuthProviderClient({
      env: {
        HTTP_PROXY: 'socks5h://127.0.0.1:1080',
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: '',
      },
    });

    await expect(
      client.exchangeCodeAndVerify({
        provider,
        code: 'auth-code',
        redirectUri: 'https://daemon.example.com/auth/oauth/callback/oidc',
        codeVerifier: 'verifier',
        expectedNonce: 'nonce',
      }),
    ).rejects.toBeInstanceOf(RemoteOAuthFlowError);
    expect(connects).toContain('idp.example.test:443');
  });

  it('connects directly when the injected env has no proxy', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
    vi.stubEnv('https_proxy', 'http://127.0.0.1:1');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1');

    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient({ env: {} });

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
  });

  it('does not consult process.env when env is not provided', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const proxy = createTunnelingProxy();
    const proxyPort = await listen(proxy.server);
    vi.stubEnv('http_proxy', undefined);
    vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv('https_proxy', undefined);
    vi.stubEnv('HTTPS_PROXY', undefined);
    vi.stubEnv('no_proxy', undefined);
    vi.stubEnv('NO_PROXY', '');

    const provider = resolveProvider(
      'github',
      `http://127.0.0.1:${targetPort}`,
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient();

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
    expect(proxy.connects).toHaveLength(0);
  });

  it('prefers a custom fetchImpl over configured proxies', async () => {
    const proxy = createTunnelingProxy();
    const proxyPort = await listen(proxy.server);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'custom-token' }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ id: 424242, login: 'alice', name: 'Alice Dev' }),
        { status: 200 },
      );
    });

    const provider = resolveProvider(
      'github',
      'http://127.0.0.1:9',
    ) as ResolvedGitHubOAuthProvider;
    const client = new RemoteOAuthProviderClient({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });

    const identity = await exchangeGitHub(client, provider);

    expect(identity.subject).toBe('424242');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(proxy.connects).toHaveLength(0);
  });

  it('threads env through createRemoteOAuthRuntime to the provider client', async () => {
    const target = createGitHubIdp();
    const targetPort = await listen(target.server);
    const proxy = createTunnelingProxy();
    const proxyPort = await listen(proxy.server);

    const config = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'https://daemon.example.com',
      allowBearer: false,
      persistSessions: false,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'client-id',
          clientSecret: 'client-secret',
          webBaseUrl: `http://127.0.0.1:${targetPort}`,
          apiBaseUrl: `http://127.0.0.1:${targetPort}`,
          allowedSubjects: ['424242'],
        },
      ],
    })!;
    const runtime = createRemoteOAuthRuntime({
      config,
      env: {
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: '',
      },
    });
    const provider = config.providers[0] as ResolvedGitHubOAuthProvider;

    const identity = await exchangeGitHub(runtime.providerClient, provider);

    expect(identity.subject).toBe('424242');
    expect(target.hits()).toBe(2);
    expect(proxy.connects).toContain(`127.0.0.1:${targetPort}`);
  });
});
