/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  attemptAutomaticMcpOAuth,
  McpClient,
  mcpServerRequiresOAuth,
  probeMcpServerForOAuth,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';

const login = vi.hoisted(() => ({
  mcpServerUrl: '',
  token: null as string | null,
  failure: undefined as 'transient' | 'revoked' | undefined,
  started: 0,
}));
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({
    getCredentials: async () => ({
      mcpServerUrl: login.mcpServerUrl,
      token: { accessToken: 'stored' },
    }),
    isTokenExpired: () => false,
  })),
}));
vi.mock('../mcp/oauth-provider.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MCPOAuthProvider: vi.fn(() => ({
    getValidToken: async (
      _name: string,
      _config: unknown,
      options?: { onRefreshFailure?: (kind: string) => void },
    ) => {
      if (login.failure) options?.onRefreshFailure?.(login.failure);
      return login.token;
    },
    authenticate: async () => {
      login.started += 1;
    },
  })),
}));

/** Answers `status` to a request with the stored login, 401 to all others. */
let status: number;
let server: Server;

beforeEach(async () => {
  server = createServer((request, response) => {
    const signedIn = request.headers.authorization === 'Bearer stored';
    response.writeHead(signedIn ? status : 401).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  Object.assign(login, {
    mcpServerUrl: `http://127.0.0.1:${port}/mcp`,
    token: null,
    failure: undefined,
    started: 0,
  });
  vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
    authorizationUrl: 'https://auth.test/authorize',
    tokenUrl: 'https://auth.test/token',
  });
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});

describe.each([
  ['HTTP', 'httpUrl', true],
  ['HTTP, without login settings', 'httpUrl', false],
  ['SSE', 'url', true],
  ['SSE, without login settings', 'url', false],
] as const)('a stored login (%s)', (transport, key, configured) => {
  /** Connects as the terminal does, which signs in when that is needed. */
  async function connect(name: string) {
    const config = {
      [key]: login.mcpServerUrl,
      ...(configured && { oauth: { enabled: true } }),
    } as MCPServerConfig;
    const client = new McpClient(
      name,
      config,
      { registerTool: vi.fn() } as unknown as ToolRegistry,
      { registerPrompt: vi.fn() } as unknown as PromptRegistry,
      {
        getDirectories: () => [],
        onDirectoriesChanged: () => () => {},
      } as unknown as WorkspaceContext,
      false,
    );
    const error = await client.connect().catch((e: Error) => e);
    await probeMcpServerForOAuth(name, config);
    const needed = mcpServerRequiresOAuth.get(name) === true;
    // Only streamable HTTP or explicit settings start a login by themselves.
    await attemptAutomaticMcpOAuth(name, config, true);
    return { error, needed, started: login.started };
  }

  it('is not asked for again while the server is down', async () => {
    login.token = 'stored';
    status = 503;
    const result = await connect(`down ${transport}`);
    expect(result).toMatchObject({ needed: false, started: 0 });
  });

  it('is not asked for again while it cannot be renewed', async () => {
    login.failure = 'transient';
    const result = await connect(`unavailable ${transport}`);
    expect(result).toMatchObject({
      error: { name: 'McpOAuthRefreshUnavailableError' },
      needed: false,
      started: 0,
    });
  });

  it.each([
    ['was revoked', 'revoked', null, 401],
    ['is refused', undefined, 'stored', 401],
    ['does not give access', undefined, 'stored', 403],
  ] as const)(
    'is asked for again when it %s',
    async (how, failure, token, answer) => {
      Object.assign(login, { failure, token });
      status = answer;
      const { needed } = await connect(`${how} ${transport}`);
      expect(needed).toBe(true);
    },
  );
});
