/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpClient, MCPServerStatus } from '../client/mcpClient.js';
import { mcpServerRequiresOAuth } from '../oauthState.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import { runLogger } from '../../utils/runLogger.js';
import { McpClientContext } from '../mcpClientContext.js';
import { MCPOAuthTokenStorage } from '../oauth-token-storage.js';
import { mcpServerKey } from '../server-key.js';
import { HttpMcpConnector } from './httpConnector.js';
import { MCPOAuthProvider } from './oauth/provider.js';
import { registerMcpTransportFetchDecorator } from './transport/support.js';

const dirs = vi.hoisted(() => ({ root: '' }));
vi.mock('../../config/storage.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/storage.js')>();
  return {
    ...actual,
    Storage: Object.assign(Object.create(actual.Storage), {
      getMcpOAuthTokensPath: () => join(dirs.root, 'mcp-oauth-tokens.json'),
      getGlobalConfigDir: () => dirs.root,
    }),
  };
});

// Real SDK, loopback HTTP peer, and credentials stored in a temporary directory.
describe('MCP OAuth progressive migration', () => {
  let origin: string;
  let issuer: string;
  let requests: Array<{
    path: string;
    body: string;
  }>;
  let closeServer: (() => Promise<void>) | undefined;
  let closeClient: (() => Promise<void>) | undefined;
  let requiredAccessToken: string | undefined;
  let streamStatus: number;
  let refreshError: { status: number; code: string } | undefined;
  let beforeRefreshReply: ((grant: URLSearchParams) => Promise<void>) | undefined;

  beforeEach(async () => {
    dirs.root = await mkdtemp(join(tmpdir(), 'mcp-oauth-migration-'));
    requests = [];
    requiredAccessToken = undefined;
    streamStatus = 404;
    refreshError = undefined;
    beforeRefreshReply = undefined;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      const path = request.url!;
      requests.push({ path, body });
      const json = (value: unknown, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (path.includes('.well-known/oauth-protected-resource')) {
        json({ resource: `${origin}/mcp`, authorization_servers: [issuer] });
      } else if (path.includes('.well-known/')) {
        json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      } else if (path.endsWith('/token')) {
        await beforeRefreshReply?.(new URLSearchParams(body));
        if (refreshError) {
          json(
            { error: refreshError.code, error_description: 'sensitive-detail' },
            refreshError.status,
          );
          return;
        }
        json({
          access_token: 'access-new',
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
          expires_in: 3600,
        });
      } else if (path === '/mcp' && request.method === 'GET') {
        response.writeHead(streamStatus).end();
      } else if (path === '/mcp' && request.method === 'POST') {
        if (
          requiredAccessToken &&
          request.headers.authorization !== `Bearer ${requiredAccessToken}`
        ) {
          response.setHeader(
            'www-authenticate',
            `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          );
          json({}, 401);
          return;
        }
        const message = JSON.parse(body);
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (message.method === 'initialize') {
          response.setHeader('mcp-session-id', 'session-current');
          result = {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'oauth-migration-peer', version: '1' },
          };
        } else if (message.method === 'tools/list') {
          result = {
            tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
          };
        } else if (message.method === 'tools/call') {
          result = { content: [{ type: 'text', text: 'ok' }] };
        } else {
          result = {};
        }
        json({ jsonrpc: '2.0', id: message.id, result });
      } else {
        response.writeHead(404).end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    origin = `http://127.0.0.1:${address.port}`;
    issuer = `${origin}/a`;
    closeServer = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    };
  });

  afterEach(async () => {
    try {
      await closeClient?.();
    } finally {
      closeClient = undefined;
      await closeServer?.();
      closeServer = undefined;
      await rm(dirs.root, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  async function storeLegacy(inRefreshWindow = false) {
    const config = { url: `${origin}/mcp` };
    await MCPOAuthTokenStorage.forServer('acceptance', config).saveToken(
      'acceptance',
      {
        accessToken: 'access-old',
        refreshToken: 'refresh-old',
        tokenType: 'Bearer',
        expiresAt: Date.now() + (inRefreshWindow ? 5 * 60_000 : 3_600_000),
      },
      'client-a',
      `${origin}/a/token`,
      config.url,
    );
  }

  async function connectStored() {
    const config = { url: `${origin}/mcp` };
    const client = await connectAppClient(config);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    return MCPOAuthTokenStorage.forServer('acceptance', config);
  }

  async function storeDiscovered(expiresAt: number) {
    const config = { url: `${origin}/mcp` };
    const storage = MCPOAuthTokenStorage.forServer('acceptance', config);
    await storage.saveToken(
      'acceptance',
      {
        accessToken: 'access-old',
        refreshToken: 'refresh-old',
        tokenType: 'Bearer',
        issuer,
        expiresAt,
      },
      'client-a',
      `${issuer}/token`,
      config.url,
      config.url,
    );
    return { config, storage };
  }

  it('refreshes a URL-only server before sending a tool call on an idle connection', async () => {
    const expiresAt = Date.now() + 3_600_000;
    const { config, storage } = await storeDiscovered(expiresAt);
    requiredAccessToken = 'access-old';
    const client = await connectAppClient(config);
    requests.length = 0;
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    requiredAccessToken = 'access-new';

    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    // Ignore the background SSE GET opened by the transport.
    const posts = requests.filter((r) => r.body);
    expect(posts.map((r) => r.path)).toEqual(['/a/token', '/mcp']);
    expect(
      Object.fromEntries(new URLSearchParams(posts[0].body)),
    ).toMatchObject({
      client_id: 'client-a',
      grant_type: 'refresh_token',
      refresh_token: 'refresh-old',
      resource: config.url,
    });
    expect((await storage.getCredentials('acceptance'))?.token).toMatchObject({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      issuer,
    });
  });

  it.each([
    [400, 'invalid_grant', 'expired'],
    [401, 'invalid_client', 'unauthorized'],
  ] as const)(
    'after early refresh fails with HTTP %i %s, requires sign-in only when access is %s',
    async (status, code, trigger) => {
      const expiresAt = Date.now() + 3_600_000;
      const { config, storage } = await storeDiscovered(expiresAt);
      requiredAccessToken = 'access-old';
      const client = await connectAppClient(config);
      const call = () => client.callMcpTool({ name: 'echo', arguments: {} });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 10_000);
      refreshError = { status, code };

      await expect(call()).resolves.toMatchObject({
        content: [{ text: 'ok' }],
      });
      expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(1);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

      requests.length = 0;
      if (trigger === 'expired') clock.mockReturnValue(expiresAt);
      else requiredAccessToken = 'access-new';
      await expect(call()).rejects.toThrow('Use /mcp -> Authenticate');
      expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
      expect(mcpServerRequiresOAuth.has('acceptance')).toBe(true);
      expect(requests.some((r) => r.body.includes('"tools/call"'))).toBe(
        trigger === 'unauthorized',
      );
      const count = requests.length;
      await expect(call()).rejects.toThrow();
      expect(requests).toHaveLength(count);

      await client.disconnect();
      refreshError = undefined;
      requiredAccessToken = 'access-new';
      await storage.saveToken('acceptance', {
        accessToken: 'access-new',
        tokenType: 'Bearer',
        issuer,
        expiresAt: expiresAt + 3_600_000,
      });
      await client.connect(new HttpMcpConnector());
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mcpServerRequiresOAuth.has('acceptance')).toBe(false);
      await expect(call()).resolves.toMatchObject({
        content: [{ text: 'ok' }],
      });
    },
  );

  it.each([
    [200, 'sensitive-detail'],
    [400, 'invalid_grant'],
    [503, 'invalid_grant'],
  ] as const)(
    'keeps both tokens after HTTP %i %s and retries proactive renewal on a later call',
    async (status, code) => {
      const expiresAt = Date.now() + 3_600_000;
      const { config, storage } = await storeDiscovered(expiresAt);
      requiredAccessToken = 'access-old';
      const client = await connectAppClient(config);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 180_000);
      refreshError = { status, code };
      const warn = vi.spyOn(runLogger, 'warn');
      const call = () => client.callMcpTool({ name: 'echo', arguments: {} });
      await expect(call()).resolves.toMatchObject({
        content: [{ text: 'ok' }],
      });
      const expected = code === 'sensitive-detail' ? 'unknown' : code;
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`(HTTP ${status}): ${expected}`),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive-detail');
      expect((await storage.getCredentials('acceptance'))?.token).toMatchObject(
        {
          accessToken: 'access-old',
          refreshToken: 'refresh-old',
        },
      );
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      clock.mockReturnValue(expiresAt - 60_000);
      refreshError = undefined;
      requiredAccessToken = 'access-new';
      await expect(call()).resolves.toMatchObject({
        content: [{ text: 'ok' }],
      });
      expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(2);
      expect(
        (await storage.getCredentials('acceptance'))?.token.accessToken,
      ).toBe('access-new');
    },
  );

  it.each([
    [400, 'invalid_grant', 'invalid_grant'],
    [401, 'invalid_client', 'invalid_client'],
    [400, 'invalid_request', 'invalid_request'],
    [429, 'sensitive-detail', 'unknown'],
    [503, 'invalid_grant', 'invalid_grant'],
  ] as const)(
    'logs HTTP %i and parks only for invalid SDK credentials without deleting them',
    async (status, code, expected) => {
      const { config, storage } = await storeDiscovered(Date.now() + 3_600_000);
      requiredAccessToken = 'access-old';
      const client = await connectAppClient(config);
      requiredAccessToken = 'access-new';
      refreshError = { status, code };
      const warn = vi.spyOn(runLogger, 'warn');

      await expect(
        client.callMcpTool({ name: 'echo', arguments: {} }),
      ).rejects.toThrow();
      expect(client.getStatus()).toBe(
        (status === 400 && code === 'invalid_grant') || status === 401
          ? MCPServerStatus.AUTH_REQUIRED
          : MCPServerStatus.CONNECTED,
      );
      expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(1);
      expect((await storage.getCredentials('acceptance'))?.token).toMatchObject(
        {
          accessToken: 'access-old',
          refreshToken: 'refresh-old',
        },
      );
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `[mcp] SDK OAuth refresh failed status=${status} error=${expected}`,
        ),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive-detail');
    },
  );

  it('uses the rotated refresh token after a failed proactive save and a tool 401', async () => {
    const { config, storage } = await storeDiscovered(Date.now() + 120_000);
    vi.spyOn(MCPOAuthTokenStorage, 'forServer').mockReturnValue(storage);
    vi.spyOn(storage, 'saveRefreshedToken').mockRejectedValueOnce(
      new Error('lock busy'),
    );
    const storedRefreshToken = async () =>
      (await storage.getCredentials('acceptance'))?.token.refreshToken;
    requiredAccessToken = 'access-new';
    const client = await connectAppClient(config);
    expect(await storedRefreshToken()).toBe('refresh-old');

    requiredAccessToken = 'force-401';
    beforeRefreshReply = async (grant) => {
      if (grant.get('refresh_token') === 'refresh-new') {
        requiredAccessToken = 'access-new';
      } else {
        refreshError = { status: 400, code: 'invalid_grant' };
      }
    };
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    const grants = requests
      .filter((r) => r.path.endsWith('/token'))
      .map((r) => new URLSearchParams(r.body).get('refresh_token'));
    expect(grants).toEqual(['refresh-old', 'refresh-new']);
    expect(await storedRefreshToken()).toBe('refresh-new');
  });

  it('lets the SDK refresh and retry a tool call after HTTP 401', async () => {
    const { config } = await storeDiscovered(Date.now() + 3_600_000);
    requiredAccessToken = 'access-old';
    const client = await connectAppClient(config);
    requiredAccessToken = 'access-new';
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(1);
  });

  async function connectWithRejectedSse(config: MCPServerConfig) {
    requiredAccessToken = 'access-old';
    streamStatus = 401;
    const debug = vi.spyOn(runLogger, 'debug');
    const client = await connectAppClient(config);
    // The optional GET can finish after connect() returns.
    await vi.waitFor(() =>
      expect(debug).toHaveBeenCalledWith(
        expect.stringContaining("transport error on 'acceptance'"),
      ),
    );
    return client;
  }

  it('never sends an anonymous tool call after a failed SSE refresh and expiry', async () => {
    const expiresAt = Date.now() + 3_600_000;
    const { config } = await storeDiscovered(expiresAt);
    refreshError = { status: 400, code: 'invalid_grant' };
    const client = await connectWithRejectedSse(config);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    requiredAccessToken = undefined; // This server accepts anonymous requests.
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).rejects.toThrow('Use /mcp -> Authenticate');
    expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(2);
    expect(requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);
    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
  });

  it.each([false, true])(
    'keeps tools usable after an optional GET 401 but requires sign-in on a POST 401 (refresh token: %s)',
    async (withRefresh) => {
      const config = { url: `${origin}/mcp` };
      if (withRefresh) {
        await storeDiscovered(Date.now() + 3_600_000);
        refreshError = { status: 400, code: 'invalid_grant' };
      } else {
        await MCPOAuthTokenStorage.forServer('acceptance', config).saveToken(
          'acceptance',
          { issuer, accessToken: 'access-old', tokenType: 'Bearer' },
        );
      }
      const client = await connectWithRejectedSse(config);
      const refreshes = () => requests.filter((r) => r.path.endsWith('/token'));
      const call = () => client.callMcpTool({ name: 'echo', arguments: {} });
      expect(refreshes()).toHaveLength(withRefresh ? 1 : 0);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mcpServerRequiresOAuth.has('acceptance')).toBe(false);
      await expect(call()).resolves.toMatchObject({ content: [{ text: 'ok' }] });

      requiredAccessToken = 'access-new';
      await expect(call()).rejects.toThrow('Use /mcp -> Authenticate');
      expect(refreshes()).toHaveLength(withRefresh ? 2 : 0);
      expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
      expect(mcpServerRequiresOAuth.has('acceptance')).toBe(true);
    },
  );

  it.each([false, true])(
    'pairs the new client ID and refresh token after a failed SSE refresh (reuse old token: %s)',
    async (reuseOldToken) => {
      const { config, storage } = await storeDiscovered(Date.now() + 3_600_000);
      refreshError = { status: 400, code: 'invalid_grant' };
      const client = await connectWithRejectedSse(config);

      if (reuseOldToken) {
        // Repopulate the token cache without loading client A again.
        await expect(
          client.callMcpTool({ name: 'echo', arguments: {} }),
        ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
      }

      // Another session registers client B after the SSE refresh has failed.
      await storage.saveToken(
        'acceptance',
        {
          issuer,
          accessToken: 'access-b',
          refreshToken: 'refresh-b',
          tokenType: 'Bearer',
        },
        'client-b',
        `${issuer}/token`,
        config.url,
      );
      refreshError = undefined;
      requiredAccessToken = 'access-new';
      await expect(
        client.callMcpTool({ name: 'echo', arguments: {} }),
      ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
      const grants = requests
        .filter((r) => r.path.endsWith('/token'))
        .map((r) => Object.fromEntries(new URLSearchParams(r.body)));
      expect(grants).toMatchObject([
        { client_id: 'client-a', refresh_token: 'refresh-old' },
        { client_id: 'client-b', refresh_token: 'refresh-b' },
      ]);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    },
  );

  it('ignores a late SDK refresh rejection after a new sign-in', async () => {
    const { config, storage } = await storeDiscovered(Date.now() + 3_600_000);
    requiredAccessToken = 'access-old';
    const client = await connectAppClient(config);
    requiredAccessToken = 'access-new';
    refreshError = { status: 400, code: 'invalid_grant' };
    beforeRefreshReply = () =>
      storage.saveToken('acceptance', {
        issuer,
        accessToken: 'access-new',
        tokenType: 'Bearer',
      });
    // The in-flight call failed with the old credentials. The next call
    // must use the new sign-in without asking the user to authenticate.
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).rejects.toThrow();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(1);
  });

  it('retries a rejected refresh with the new client ID and its own refresh token', async () => {
    const { config, storage } = await storeDiscovered(Date.now() + 3_600_000);
    // Match Bun's native Response so the SDK recognizes invalid_grant on Node too.
    const dispose = registerMcpTransportFetchDecorator(
      (fetch) => async (url, init) => {
        const res = await fetch(url, init);
        return res.status === 400 ? new Response(await res.text(), res) : res;
      },
    );
    try {
      requiredAccessToken = 'access-old';
      const client = await connectAppClient(config);
      requiredAccessToken = 'access-new';
      beforeRefreshReply = async (grant) => {
        if (grant.get('refresh_token') === 'refresh-b') {
          if (grant.get('client_id') === 'client-b') refreshError = undefined;
          return;
        }
        refreshError = { status: 400, code: 'invalid_grant' };
        await storage.saveToken(
          'acceptance',
          {
            issuer,
            accessToken: 'access-b',
            refreshToken: 'refresh-b',
            tokenType: 'Bearer',
          },
          'client-b',
          `${issuer}/token`,
          config.url,
        );
      };
      await expect(
        client.callMcpTool({ name: 'echo', arguments: {} }),
      ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
      expect(requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(2);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    } finally {
      dispose();
    }
  });

  it('keeps valid issuerless access tokens usable without refreshing or stamping them', async () => {
    await storeLegacy();
    requiredAccessToken = 'access-old';
    issuer = `${origin}/b`;
    const storage = await connectStored();
    expect(requests.filter((r) => r.path.endsWith('/token'))).toEqual([]);
    expect((await storage.getCredentials('acceptance'))?.token).toMatchObject({
      accessToken: 'access-old',
    });
    expect(
      (await storage.getCredentials('acceptance'))?.token.issuer,
    ).toBeUndefined();
    expect(requests.some((r) => r.path.includes('.well-known'))).toBe(false);
  });

  it('requires sign-in before sending a tool call when issuerless credentials disappear', async () => {
    await storeLegacy();
    requiredAccessToken = 'access-old';
    const config = { url: `${origin}/mcp` };
    const client = await connectAppClient(config);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    await MCPOAuthTokenStorage.forServer('acceptance', config).deleteCredentials(
      'acceptance',
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);

    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).rejects.toThrow('Use /mcp -> Authenticate');
    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(requests.some((r) => r.body.includes('"tools/call"'))).toBe(false);
  });

  it('refreshes issuer-bound credentials saved elsewhere without rebuilding a legacy connection', async () => {
    await storeLegacy();
    requiredAccessToken = 'access-old';
    const config = { url: `${origin}/mcp` };
    const client = await connectAppClient(config);
    const log = vi.spyOn(runLogger, 'warn');
    const handshakes = requests.filter((r) => r.body.includes('"initialize"'));

    // A separate storage instance represents another process completing login.
    const storage = MCPOAuthTokenStorage.forServer('acceptance', config);
    const expiresAt = Date.now() + 3_600_000;
    await storage.saveToken(
      'acceptance',
      {
        accessToken: 'access-migrated',
        refreshToken: 'refresh-migrated',
        tokenType: 'Bearer',
        issuer,
        expiresAt,
      },
      'client-a',
      `${issuer}/token`,
      config.url,
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    requiredAccessToken = 'access-migrated';
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(requests.filter((r) => r.path.endsWith('/token'))).toEqual([]);

    // The migrated access token later expires; its refresh token stays valid.
    clock.mockReturnValue(expiresAt + 1);
    requiredAccessToken = 'access-new';
    await expect(
      client.callMcpTool({ name: 'echo', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });

    const refreshes = requests.filter((r) => r.path.endsWith('/token'));
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0].path).toBe('/a/token');
    expect(new URLSearchParams(refreshes[0].body).get('refresh_token')).toBe(
      'refresh-migrated',
    );
    expect(JSON.stringify(requests)).not.toContain('refresh-old');
    expect((await storage.getCredentials('acceptance'))?.token).toMatchObject({
      accessToken: 'access-new',
      issuer,
    });
    expect(requests.filter((r) => r.body.includes('"initialize"'))).toEqual(
      handshakes,
    );
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(mcpServerRequiresOAuth.has('acceptance')).toBe(false);
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining('reason=missing_issuer'),
    );
  });

  it.each(['expired', 'elapsed', 'unauthorized'] as const)(
    'parks %s issuerless credentials at the refresh window or 401 and logs why refresh was skipped',
    async (trigger) => {
      await storeLegacy(trigger === 'expired');
      const log = vi.spyOn(runLogger, 'warn');
      const config = { url: `${origin}/mcp` };
      const client = await connectAppClient(config);
      if (trigger !== 'expired') {
        expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
        if (trigger === 'elapsed') {
          vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_300_001);
        } else {
          requiredAccessToken = 'access-new';
          issuer = `${origin}/b`;
        }
        await expect(
          client.callMcpTool({ name: 'echo', arguments: {} }),
        ).rejects.toThrow('Use /mcp -> Authenticate');
      }
      expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
      expect(mcpServerRequiresOAuth.has('acceptance')).toBe(true);
      expect(requests.filter((r) => r.path.endsWith('/token'))).toEqual([]);
      expect(requests.some((r) => r.path.includes('.well-known'))).toBe(false);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `reason=missing_issuer trigger=${trigger === 'elapsed' ? 'expired' : trigger}`,
        ),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('refresh-old');
      expect(JSON.stringify(log.mock.calls)).not.toContain('access-old');
      expect(
        (
          await MCPOAuthTokenStorage.forServer(
            'acceptance',
            config,
          ).getCredentials('acceptance')
        )?.token.issuer,
      ).toBeUndefined();
    },
  );

  it.each(['explicit', 'discovered'] as const)(
    'completes fresh OAuth via %s endpoints and calls tools',
    async (mode) => {
      if (mode === 'discovered') await storeLegacy(true);
      const storage = MCPOAuthTokenStorage.forServer('acceptance', {
        url: `${origin}/mcp`,
      });
      let callback: Promise<Response> | undefined;
      await new MCPOAuthProvider(storage).authenticate(
        'acceptance',
        {
          clientId: 'client-a',
          ...(mode === 'explicit'
            ? {
                authorizationUrl: `${origin}/a/authorize`,
                tokenUrl: `${origin}/a/token`,
              }
            : {}),
        },
        `${origin}/mcp`,
        {
          skipConsent: true,
          skipBrowserOpen: true,
          onAuthUrl: (value) => {
            const authUrl = new URL(value);
            const url = new URL(authUrl.searchParams.get('redirect_uri')!);
            url.searchParams.set('state', authUrl.searchParams.get('state')!);
            url.searchParams.set('code', 'test-code');
            callback = fetch(url);
          },
        },
      );
      await callback;
      const grant = new URLSearchParams(
        requests.find((r) => r.path === '/a/token')!.body,
      );
      expect(grant.get('grant_type')).toBe('authorization_code');
      expect(grant.get('code')).toBe('test-code');
      expect(grant.get('code_verifier')).toBeTruthy();
      expect((await storage.getCredentials('acceptance'))?.token.issuer).toBe(
        mode === 'explicit' ? undefined : issuer,
      );
      requiredAccessToken = 'access-new';
      await connectStored();
    },
  );

  async function connectAppClient(serverConfig: MCPServerConfig) {
    const client = new McpClient({
      serverKey: mcpServerKey('sdk', 'acceptance'),
      serverName: 'acceptance',
      serverConfig,
      clientVersion: '1',
      debugMode: false,
      listener: () => {},
      hostContext: new McpClientContext({
        sanitizationConfig: {
          enableEnvironmentVariableRedaction: false,
          allowedEnvironmentVariables: [],
          blockedEnvironmentVariables: [],
        },
        isTrustedFolder: () => true,
        emitDiagnostic: vi.fn(),
      }),
    });
    closeClient = () => client.disconnect();
    await client.connect(new HttpMcpConnector());
    return client;
  }
});
