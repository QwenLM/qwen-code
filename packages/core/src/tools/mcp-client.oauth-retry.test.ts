/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ClientLib from '@modelcontextprotocol/client';
import { SSEClientTransport } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../config/config.js';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { connectToMcpServer } from './mcp-client.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

function workspace(): WorkspaceContext {
  return {
    getDirectories: vi.fn().mockReturnValue([]),
    onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()),
  } as unknown as WorkspaceContext;
}

describe('MCP OAuth retry transport wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(MCPOAuthProvider).mockReset();
    vi.mocked(MCPOAuthTokenStorage).mockReset();
    vi.mocked(ClientLib.Client).mockReset();
  });

  it('retries an OAuth-enabled SSE server with a silent auth provider', async () => {
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error('HTTP 401 Unauthorized'))
      .mockResolvedValueOnce(undefined);
    vi.mocked(ClientLib.Client).mockReturnValue({
      connect,
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification: vi.fn(),
    } as unknown as ClientLib.Client);

    const getCredentials = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        clientId: 'client-id',
        mcpServerUrl: 'http://test-server/sse',
      });
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => ({ getCredentials }) as unknown as MCPOAuthTokenStorage,
    );
    vi.mocked(MCPOAuthProvider).mockImplementation(
      () =>
        ({
          authenticate: vi.fn().mockResolvedValue(undefined),
          getValidToken: vi.fn().mockResolvedValue('access-token'),
        }) as unknown as MCPOAuthProvider,
    );
    vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
      authorizationUrl: 'https://auth.example/authorize',
      tokenUrl: 'https://auth.example/token',
      scopes: ['mcp.read'],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 401 }),
    );

    await expect(
      connectToMcpServer(
        'sse-server',
        {
          url: 'http://test-server/sse',
          oauth: { enabled: true },
        } as MCPServerConfig,
        false,
        workspace(),
      ),
    ).resolves.toBeDefined();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[1][0]).toBeInstanceOf(SSEClientTransport);
  });

  it('pins the HTTP OAuth retry transport: silent provider, no static bearer, plugin redirect', async () => {
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error('HTTP 401 Unauthorized'))
      .mockResolvedValueOnce(undefined);
    vi.mocked(ClientLib.Client).mockReturnValue({
      connect,
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification: vi.fn(),
    } as unknown as ClientLib.Client);

    const getCredentials = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        clientId: 'client-id',
        mcpServerUrl: 'http://test-server/mcp',
      });
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => ({ getCredentials }) as unknown as MCPOAuthTokenStorage,
    );
    vi.mocked(MCPOAuthProvider).mockImplementation(
      () =>
        ({
          authenticate: vi.fn().mockResolvedValue(undefined),
          getValidToken: vi.fn().mockResolvedValue('access-token'),
        }) as unknown as MCPOAuthProvider,
    );
    vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
      authorizationUrl: 'https://auth.example/authorize',
      tokenUrl: 'https://auth.example/token',
      scopes: ['mcp.read'],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 401 }),
    );

    await expect(
      connectToMcpServer(
        'http-server',
        {
          httpUrl: 'http://test-server/mcp',
          headers: { Authorization: 'Bearer revoked-static', 'X-Tenant': 't' },
          agentPluginV1: true,
        } as MCPServerConfig,
        false,
        workspace(),
      ),
    ).resolves.toBeDefined();
    expect(connect).toHaveBeenCalledTimes(2);
    const t = connect.mock.calls[1][0] as {
      _requestInit?: {
        redirect?: string;
        headers?: Record<string, string>;
      };
      _authProvider?: { token: () => Promise<string | undefined> };
    };
    await expect(t._authProvider?.token()).resolves.toBe('access-token');
    expect(t._requestInit?.headers?.['Authorization']).toBeUndefined();
    expect(t._requestInit?.headers?.['X-Tenant']).toBe('t');
    expect(t._requestInit?.redirect).toBe('manual');
  });
});
