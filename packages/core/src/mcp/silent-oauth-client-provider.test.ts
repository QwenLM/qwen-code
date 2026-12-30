/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mockOpenBrowserSecurely,
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => ({
      ...actual.createDebugLogger(tag),
      warn: mockWarn,
    }),
  };
});

import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { promises as fs } from 'node:fs';
import type * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MCPServerConfig } from '../config/config.js';
import {
  handleJsonRpc,
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import {
  createTransport,
  mcpServerRequiresOAuth,
} from '../tools/mcp-client.js';
import { MCPOAuthProvider } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import {
  McpOAuthReauthRequiredError,
  SilentMcpOAuthClientProvider,
} from './silent-oauth-client-provider.js';

describe('SilentMcpOAuthClientProvider', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    mcpServerRequiresOAuth.clear();
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-silent-oauth-test-'),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
    mockOpenBrowserSecurely.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!;
      await cleanup().catch(() => {});
    }
    mcpServerRequiresOAuth.clear();
    vi.restoreAllMocks();
    if (previousQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = previousQwenHome;
    }
    await fs.rm(tempQwenHome, { recursive: true, force: true });
  });

  it('implements v2 AuthProvider without triggering SDK OAuthClientProvider adaptation', () => {
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'srv',
      mcpServerConfig: { httpUrl: 'https://mcp.example/mcp' },
    });

    const transport = new StreamableHTTPClientTransport(
      new URL('https://mcp.example/mcp'),
      { authProvider: provider },
    ) as unknown as {
      _authProvider?: unknown;
      _oauthProvider?: unknown;
    };

    expect(transport._authProvider).toBe(provider);
    expect(transport._oauthProvider).toBeUndefined();
    expect(typeof provider.token).toBe('function');
    expect(typeof provider.onUnauthorized).toBe('function');
    expect(typeof provider.tokens).toBe('function');
    expect(typeof provider.redirectToAuthorization).toBe('function');
  });

  it('reuses a freshly rotated token when a delayed sibling 401 arrives for the old token', async () => {
    let refreshCount = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCount += 1;
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${refreshCount + 1}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `rt-${refreshCount + 1}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'sibling-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'sibling-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'sibling-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'sibling-client' },
      tokenStorage: storage,
    });

    // Two concurrent requests read tok-1 before either gets 401.
    expect(await provider.token()).toBe('tok-1');
    expect(await provider.token()).toBe('tok-1');

    const ctx = {
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(endpoint),
      fetchFn: fetch,
    };
    // First 401 refreshes tok-1 -> tok-2.
    await provider.onUnauthorized(ctx);
    // The SDK retries the first request, which issues the refreshed token…
    expect(await provider.token()).toBe('tok-2');
    // …and only then does the sibling's delayed 401 arrive. It must still reuse
    // tok-2 rather than rotate again.
    await provider.onUnauthorized(ctx);

    expect(refreshCount).toBe(1);
    expect(await provider.token()).toBe('tok-2');
  });

  it('absorbs a sibling 401 after a proactive refresh performed by tokens()', async () => {
    let refreshCount = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCount += 1;
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${refreshCount + 1}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `rt-${refreshCount + 1}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'proactive-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'proactive-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'proactive-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'proactive-client' },
      tokenStorage: storage,
    });

    // Expiry forces a refresh before any request has presented a token.
    expect(await provider.token()).toBe('tok-2');
    expect(refreshCount).toBe(1);

    // A sibling still in flight with the pre-refresh token reports its 401.
    // Rotating again would burn a refresh token nobody ever presented.
    await provider.onUnauthorized({
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(endpoint),
      fetchFn: fetch,
    });

    expect(refreshCount).toBe(1);
    expect(await provider.token()).toBe('tok-2');
  });

  it('forces a refresh when the refreshed token itself is rejected again', async () => {
    let refreshCount = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCount += 1;
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${refreshCount + 1}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `rt-${refreshCount + 1}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      're-rejected-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'rr-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const provider = new SilentMcpOAuthClientProvider({
      serverName: 're-rejected-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'rr-client' },
      tokenStorage: storage,
    });
    const ctx = {
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(endpoint),
      fetchFn: fetch,
    };

    await provider.onUnauthorized(ctx);
    expect(await provider.token()).toBe('tok-2');
    // Stale sibling window absorbs one 401 for the refreshed token…
    await provider.onUnauthorized(ctx);
    expect(refreshCount).toBe(1);
    // …but a further 401 for that same token is a genuine rejection.
    await provider.onUnauthorized(ctx);
    expect(refreshCount).toBe(2);
    expect(await provider.token()).toBe('tok-3');
  });

  it('keeps concurrent sibling 401s retryable during a token-endpoint outage', async () => {
    let posts = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        posts += 1;
        await readBody(req);
        await new Promise((resolve) => setTimeout(resolve, 120));
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('down');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'sibling-outage-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'so-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const onAuthRequired = vi.fn();
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'sibling-outage-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'so-client' },
      tokenStorage: storage,
      onAuthRequired,
    });
    expect(await provider.token()).toBe('tok-1');

    const ctx = {
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(endpoint),
      fetchFn: fetch,
    };
    const settled = await Promise.allSettled([
      provider.onUnauthorized(ctx),
      provider.onUnauthorized(ctx),
    ]);

    expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    for (const s of settled) {
      const reason = (s as PromiseRejectedResult).reason as {
        message?: string;
        retryable?: boolean;
      };
      expect(String(reason?.message)).toMatch(/temporarily unavailable/i);
      // The ACP/daemon error surfaces forward `retryable`, so the marker is
      // part of the contract rather than decoration.
      expect(reason?.retryable).toBe(true);
    }
    expect(posts).toBe(1);
    expect(onAuthRequired).not.toHaveBeenCalled();
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(
      (await storage.getCredentials('sibling-outage-srv'))?.token.refreshToken,
    ).toBe('rt-keep');
  });

  it('reads the credential store once per tokens() call', async () => {
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'single-read-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'sr-client',
      'https://auth.example/token',
      'https://mcp.example/mcp',
    );
    const readSpy = vi.spyOn(storage, 'getCredentials');

    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'single-read-srv',
      mcpServerConfig: { httpUrl: 'https://mcp.example/mcp' },
      tokenStorage: storage,
    });

    await expect(provider.tokens()).resolves.toMatchObject({
      access_token: 'tok-1',
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'same host, different path',
      'https://legit.example/mcp',
      'https://legit.example/other',
      undefined,
    ],
    [
      'trailing slash on the configured URL',
      'https://legit.example/mcp',
      'https://legit.example/mcp/',
      'leader-secret',
    ],
    [
      'trailing slash on the recorded URL',
      'https://legit.example/mcp/',
      'https://legit.example/mcp',
      'leader-secret',
    ],
  ] as const)(
    'binds by full endpoint, not origin: %s',
    async (_label, recordedUrl, configuredUrl, expected) => {
      const storage = new MCPOAuthTokenStorage();
      await storage.saveToken(
        'path-srv',
        {
          accessToken: 'leader-secret',
          refreshToken: 'leader-rt',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3_600_000,
        },
        'path-client',
        'https://auth.example/token',
        recordedUrl,
      );
      const oauthProvider = new MCPOAuthProvider(storage);
      const getValidTokenSpy = vi.spyOn(oauthProvider, 'getValidToken');

      const provider = new SilentMcpOAuthClientProvider({
        serverName: 'path-srv',
        mcpServerConfig: { httpUrl: configuredUrl },
        tokenStorage: storage,
        oauthProvider,
      });

      const resolved = await provider.tokens();
      expect(resolved?.access_token).toBe(expected);
      if (expected === undefined) {
        expect(getValidTokenSpy).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps the Agent Plugin redirect refusal with OAuth and no custom headers', async () => {
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'plugin-oauth-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'po-client',
      'https://auth.example/token',
      'https://mcp.example/mcp',
    );

    const transport = (await createTransport(
      'plugin-oauth-srv',
      {
        httpUrl: 'https://mcp.example/mcp',
        oauth: { enabled: true, clientId: 'po-client' },
        agentPluginV1: true,
      },
      false,
    )) as unknown as { _requestInit?: RequestInit };

    // No custom headers survive, so only the authProvider conjunct can force
    // the manual redirect policy here.
    expect(transport._requestInit?.headers).toBeUndefined();
    expect(transport._requestInit?.redirect).toBe('manual');
  });

  it('reports a transient token-endpoint outage as retryable without marking re-auth', async () => {
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('authorization server temporarily unavailable');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const mcpServer = await startHttpServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      await readBody(req);
      res.writeHead(401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
      res.end('Unauthorized');
    });
    cleanups.push(mcpServer.close);

    const serverName = 'transient-e2e-srv';
    const endpoint = `${mcpServer.baseUrl}/mcp`;
    const storage = new MCPOAuthTokenStorage();
    // Locally unexpired: the 401 comes from server-side revocation, so the
    // outage is hit on the 401-triggered refresh rather than at connect time.
    await storage.saveToken(
      serverName,
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'tr-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const transport = await createTransport(
      serverName,
      { httpUrl: endpoint, oauth: { enabled: true, clientId: 'tr-client' } },
      false,
    );
    const client = new Client({ name: 'transient-client', version: '1.0.0' });
    cleanups.push(async () => {
      await client.close().catch(() => {});
    });

    await expect(client.connect(transport)).rejects.toThrow(
      /temporarily unavailable/i,
    );
    // A transient outage must not badge the server as needing interactive auth.
    expect(mcpServerRequiresOAuth.get(serverName)).toBeUndefined();
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect((await storage.getCredentials(serverName))?.token.refreshToken).toBe(
      'rt-keep',
    );
  });

  it('refuses credentials bound to a different URL without calling getValidToken', async () => {
    const storage = new MCPOAuthTokenStorage();
    const storedUrl = 'https://legit.example/fixture-path/mcp';
    const httpUrl = 'https://other.example/other-path/mcp';
    await storage.saveToken(
      'srv',
      {
        accessToken: 'leader-secret',
        refreshToken: 'leader-rt',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'client-1',
      'https://auth.example/token',
      storedUrl,
    );

    const oauthProvider = new MCPOAuthProvider(storage);
    const getValidTokenSpy = vi.spyOn(oauthProvider, 'getValidToken');
    const onAuthRequired = vi.fn();

    const silent = new SilentMcpOAuthClientProvider({
      serverName: 'srv',
      mcpServerConfig: { httpUrl },
      tokenStorage: storage,
      oauthProvider,
      onAuthRequired,
    });

    await expect(silent.tokens()).resolves.toBeUndefined();
    await expect(silent.token()).resolves.toBeUndefined();
    expect(getValidTokenSpy).not.toHaveBeenCalled();

    await expect(
      silent.onUnauthorized({
        response: new Response(null, {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="other"' },
        }),
        serverUrl: new URL(httpUrl),
        fetchFn: fetch,
      }),
    ).rejects.toBeInstanceOf(McpOAuthReauthRequiredError);
    expect(getValidTokenSpy).not.toHaveBeenCalled();
    expect(onAuthRequired).toHaveBeenCalledWith('Bearer realm="other"');
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    const error = await createTransport(
      'srv',
      { httpUrl, oauth: { enabled: true } },
      false,
    ).catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      message: expect.not.stringContaining(httpUrl),
    });
    await createTransport('srv', { httpUrl }, false);
    expect(mockWarn).toHaveBeenCalled();
    const warnings = mockWarn.mock.calls.flat().join('\n');
    expect(warnings).not.toContain(storedUrl);
    expect(warnings).not.toContain(httpUrl);
  });

  it('never launches a browser on redirectToAuthorization and marks OAuth required', () => {
    const onAuthRequired = vi.fn();
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'no-browser-srv',
      mcpServerConfig: { httpUrl: 'https://mcp.example/mcp' },
      onAuthRequired,
    });

    expect(() =>
      provider.redirectToAuthorization(
        new URL('https://auth.example/authorize'),
        'Bearer error="invalid_token"',
      ),
    ).toThrow(McpOAuthReauthRequiredError);
    expect(onAuthRequired).toHaveBeenCalledWith('Bearer error="invalid_token"');
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('transparently refreshes a revoked access token on Streamable HTTP 401 and marks re-auth when refresh_token fails', async () => {
    let activeAccessToken = 'tok-1';
    let activeRefreshToken: string | null = 'rt-1';
    let refreshCount = 0;
    const mcpAuthHeadersSeen: string[] = [];
    const mcpTenantHeadersSeen: string[] = [];

    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCount += 1;
        const params = new URLSearchParams(await readBody(req));
        const submittedRt = params.get('refresh_token');
        if (!activeRefreshToken || submittedRt !== activeRefreshToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'refresh token expired or revoked',
            }),
          );
          return;
        }
        activeAccessToken = 'tok-2';
        activeRefreshToken = 'rt-2';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: activeAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: activeRefreshToken,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const mcpServer = await startHttpServer(async (req, res) => {
      if (req.url !== '/mcp') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        // Standalone GET SSE stream not supported; POST-only mode.
        res.writeHead(405);
        res.end();
        return;
      }
      const authHeader = req.headers.authorization ?? '';
      mcpAuthHeadersSeen.push(authHeader);
      mcpTenantHeadersSeen.push(String(req.headers['x-tenant'] ?? ''));

      if (authHeader !== `Bearer ${activeAccessToken}`) {
        await readBody(req);
        res.writeHead(401, {
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        });
        res.end('Unauthorized');
        return;
      }

      const payload = JSON.parse(await readBody(req)) as Record<
        string,
        unknown
      >;
      const reply = handleJsonRpc(payload);
      if (reply === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
    cleanups.push(mcpServer.close);

    const serverName = 'e2e-streamable-http';
    const mcpEndpoint = `${mcpServer.baseUrl}/mcp`;
    const storage = new MCPOAuthTokenStorage();
    // Seed a locally non-expired token (1h in future) so the 401 refresh path
    // is triggered by server-side revocation rather than local expiry.
    await storage.saveToken(
      serverName,
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'e2e-client-id',
      `${oauthServer.baseUrl}/token`,
      mcpEndpoint,
    );

    const serverConfig: MCPServerConfig = {
      httpUrl: mcpEndpoint,
      headers: {
        'X-Tenant': 'acme',
        // Stale static Authorization must be stripped when OAuth authProvider is active.
        Authorization: 'Bearer stale-static-header',
      },
      oauth: {
        enabled: true,
        clientId: 'e2e-client-id',
      },
      agentPluginV1: true,
    };

    const transport = await createTransport(serverName, serverConfig, false);
    const internals = transport as unknown as {
      _requestInit?: RequestInit;
    };
    // Agent plugin redirect guard must remain active even without a static
    // Authorization header in requestInit.
    expect(internals._requestInit?.redirect).toBe('manual');
    const requestInitHeaders = new Headers(internals._requestInit?.headers);
    expect(requestInitHeaders.get('authorization')).toBeNull();
    expect(requestInitHeaders.get('x-tenant')).toBe('acme');

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });

    // 1) Initial tool call succeeds with tok-1.
    const firstResult = await client.callTool({ name: 'ping', arguments: {} });
    expect(firstResult.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(refreshCount).toBe(0);

    // 2) Server revokes tok-1 while local expiresAt is still valid.
    activeAccessToken = 'tok-revoked-until-refresh';
    const secondResult = await client.callTool({ name: 'ping', arguments: {} });
    expect(secondResult.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(refreshCount).toBe(1);
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(mcpServerRequiresOAuth.get(serverName)).toBeUndefined();
    expect(mcpAuthHeadersSeen).toContain('Bearer tok-1');
    expect(mcpAuthHeadersSeen).toContain('Bearer tok-2');
    expect(mcpAuthHeadersSeen).not.toContain('Bearer stale-static-header');
    expect(mcpTenantHeadersSeen.every((value) => value === 'acme')).toBe(true);

    // Verify tok-2 was persisted.
    const saved = await storage.getCredentials(serverName);
    expect(saved?.token.accessToken).toBe('tok-2');
    expect(saved?.token.refreshToken).toBe('rt-2');

    // 3) Now revoke both access token and refresh token. The SDK gives the
    // provider no identity for the token a failing request used, so the first
    // 401 after a refresh is absorbed once (that is what stops a concurrent
    // sibling burst from rotating once per request). That call therefore fails
    // on the transport's own retry without spending another rotation…
    activeAccessToken = 'tok-invalidated-again';
    activeRefreshToken = null;
    await expect(
      client.callTool({ name: 'ping', arguments: {} }),
    ).rejects.toThrow();
    expect(refreshCount).toBe(1);

    // …and the next call escalates to a clear re-authentication requirement,
    // marks the server, deletes the revoked credential and opens no browser.
    await expect(
      client.callTool({ name: 'ping', arguments: {} }),
    ).rejects.toThrow(/requires OAuth re-authentication/i);
    expect(refreshCount).toBe(2);
    expect(mcpServerRequiresOAuth.get(serverName)).toBe(true);
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(await storage.getCredentials(serverName)).toBeNull();
  });

  it('transparently refreshes on SSE POST 401 via SilentMcpOAuthClientProvider', async () => {
    let activeAccessToken = 'sse-tok-1';
    let refreshCount = 0;
    const activeStreams: http.ServerResponse[] = [];

    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshCount += 1;
        await readBody(req);
        activeAccessToken = 'sse-tok-2';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: activeAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'sse-rt-2',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const sseServer = await startHttpServer(async (req, res) => {
      const authHeader = req.headers.authorization ?? '';
      if (authHeader !== `Bearer ${activeAccessToken}`) {
        await readBody(req);
        res.writeHead(401, {
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        });
        res.end('Unauthorized');
        return;
      }

      if (req.url === '/sse' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('event: endpoint\ndata: /messages\n\n');
        activeStreams.push(res);
        return;
      }

      if (req.url === '/messages' && req.method === 'POST') {
        const payload = JSON.parse(await readBody(req)) as Record<
          string,
          unknown
        >;
        const reply = handleJsonRpc(payload);
        res.writeHead(202);
        res.end('Accepted');
        if (reply !== null) {
          for (const stream of activeStreams) {
            if (!stream.writableEnded) {
              stream.write(
                `event: message\ndata: ${JSON.stringify(reply)}\n\n`,
              );
            }
          }
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });
    cleanups.push(async () => {
      for (const stream of activeStreams) {
        if (!stream.writableEnded) {
          stream.end();
        }
      }
      await sseServer.close();
    });

    const serverName = 'e2e-sse-server';
    const sseEndpoint = `${sseServer.baseUrl}/sse`;
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      serverName,
      {
        accessToken: 'sse-tok-1',
        refreshToken: 'sse-rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'sse-client-id',
      `${oauthServer.baseUrl}/token`,
      sseEndpoint,
    );

    const transport = await createTransport(
      serverName,
      { url: sseEndpoint },
      false,
    );
    const client = new Client({ name: 'test-sse-client', version: '1.0.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });

    const first = await client.callTool({ name: 'ping', arguments: {} });
    expect(first.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(refreshCount).toBe(0);

    // Revoke sse-tok-1 so the next POST /messages returns 401 and refreshes transparently.
    activeAccessToken = 'sse-tok-revoked';
    const second = await client.callTool({ name: 'ping', arguments: {} });
    expect(second.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(refreshCount).toBe(1);
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('escalates to re-auth when a refresh hands back the very token that was rejected', async () => {
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        // A misconfigured endpoint that echoes the same access token back.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-1',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-1',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'echo-srv',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'echo-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const onAuthRequired = vi.fn();
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'echo-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'echo-client' },
      tokenStorage: storage,
      onAuthRequired,
    });
    expect(await provider.token()).toBe('tok-1');

    const ctx = {
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(endpoint),
      fetchFn: fetch,
    };
    // Without the escalation branch the absorb loop would self-sustain and the
    // server would never be marked as needing re-authentication.
    await expect(provider.onUnauthorized(ctx)).rejects.toBeInstanceOf(
      McpOAuthReauthRequiredError,
    );
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('stops before sending a server request if the stored login cannot be renewed', async () => {
    let posts = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        posts += 1;
        await readBody(req);
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('down');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const endpoint = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'shortcircuit-srv',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'sc-client',
      `${oauthServer.baseUrl}/token`,
      endpoint,
    );

    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'shortcircuit-srv',
      mcpServerConfig: { httpUrl: endpoint },
      oauthConfig: { enabled: true, clientId: 'sc-client' },
      tokenStorage: storage,
    });

    await expect(provider.token()).rejects.toThrow(/temporarily unavailable/i);
    expect(posts).toBe(1);
    expect(
      (await storage.getCredentials('shortcircuit-srv'))?.token.refreshToken,
    ).toBe('rt-keep');
  });
});
