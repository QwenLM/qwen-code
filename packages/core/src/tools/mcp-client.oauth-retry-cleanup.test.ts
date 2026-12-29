/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { _setMcpFetchForTest, connectToMcpServer } from './mcp-client.js';

vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');

const origin = 'http://127.0.0.1:9876';
const endpoint = `${origin}/mcp`;
const metadata = `${origin}/.well-known/oauth-protected-resource`;
const token = 'local-fixture-token';

afterEach(() => {
  _setMcpFetchForTest();
  vi.restoreAllMocks();
  vi.mocked(MCPOAuthProvider).mockReset();
  vi.mocked(MCPOAuthTokenStorage).mockReset();
});

it.each([
  { route: 'WWW-Authenticate challenge', discoveryUrl: metadata },
  { route: 'base-URL discovery', discoveryUrl: origin },
])(
  'closes the failed legacy fallback before rejecting after $route',
  async ({ discoveryUrl }) => {
    let authenticated = false;
    vi.mocked(MCPOAuthProvider).mockImplementation(
      () =>
        ({
          authenticate: async () => {
            authenticated = true;
          },
          getValidToken: async () => token,
        }) as unknown as MCPOAuthProvider,
    );
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () =>
        ({
          getCredentials: async () =>
            authenticated
              ? {
                  clientId: 'fixture-client',
                  mcpServerUrl: endpoint,
                  token: { accessToken: token },
                }
              : null,
          isTokenExpired: () => false,
        }) as unknown as MCPOAuthTokenStorage,
    );
    const discover = vi
      .spyOn(OAuthUtils, 'discoverOAuthConfig')
      .mockResolvedValue({
        authorizationUrl: `${origin}/authorize`,
        tokenUrl: `${origin}/token`,
        scopes: [],
      });
    const requests: Array<[string, string | null]> = [];
    _setMcpFetchForTest(async (_url, init) => {
      const { method, id } = JSON.parse(String(init?.body)) as {
        method: string;
        id: number;
      };
      const authorization = new Headers(init?.headers).get('authorization');
      requests.push([method, authorization]);
      if (!authorization) {
        return new Response(null, {
          status: 401,
          headers:
            discoveryUrl === metadata
              ? { 'www-authenticate': `Bearer resource_metadata="${metadata}"` }
              : {},
        });
      }
      if (method === 'server/discover')
        return new Response(null, { status: 500 });
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Fixture legacy initialize failed' },
      });
    });

    const connect = vi.spyOn(Client.prototype, 'connect');
    const close = StreamableHTTPClientTransport.prototype.close;
    const completed = new Set<StreamableHTTPClientTransport>();
    const pending: Array<Promise<void>> = [];
    vi.spyOn(
      StreamableHTTPClientTransport.prototype,
      'close',
    ).mockImplementation(function (this: StreamableHTTPClientTransport) {
      const done = (async () => {
        // The SDK may start closing without waiting for it to finish.
        if (this === connect.mock.calls[2]?.[0]) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await close.call(this);
        completed.add(this);
      })();
      pending.push(done);
      return done;
    });

    try {
      await expect(
        connectToMcpServer(
          `oauth-cleanup-${discoveryUrl === metadata ? 'challenge' : 'base'}`,
          { httpUrl: endpoint, versionNegotiation: 'auto', timeout: 2000 },
          false,
          new WorkspaceContext(process.cwd()),
        ),
      ).rejects.toThrow('Fixture legacy initialize failed');
      expect(discover).toHaveBeenCalledExactlyOnceWith(discoveryUrl);
      expect(requests).toEqual([
        ['server/discover', null],
        ['server/discover', `Bearer ${token}`],
        ['initialize', `Bearer ${token}`],
      ]);
      const transports = connect.mock.calls.map(([transport]) => transport);
      expect(new Set(transports).size).toBe(3);
      expect(completed).toEqual(new Set(transports));
    } finally {
      await Promise.all(pending);
    }
  },
);
