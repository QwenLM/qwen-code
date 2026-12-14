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

  beforeEach(async () => {
    dirs.root = await mkdtemp(join(tmpdir(), 'mcp-oauth-migration-'));
    requests = [];
    requiredAccessToken = undefined;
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
        json({
          access_token: 'access-new',
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
          expires_in: 3600,
        });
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
