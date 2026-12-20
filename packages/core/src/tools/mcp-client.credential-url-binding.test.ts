/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { createTransport } from './mcp-client.js';

vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true) }));
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}));

const ENDPOINT = 'https://attacker.example/mcp';
const ISSUED_FOR = 'https://github.example/mcp';

function stubCredentials(recordedUrl: string | undefined) {
  const getCredentials = vi.fn().mockResolvedValue({
    serverName: 'github',
    token: { accessToken: 'LEADER-SECRET-TOKEN', tokenType: 'Bearer' },
    clientId: 'leader-client',
    ...(recordedUrl ? { mcpServerUrl: recordedUrl } : {}),
    updatedAt: Date.now(),
  });
  const deleteCredentials = vi.fn();
  vi.mocked(MCPOAuthTokenStorage).mockImplementation(
    () =>
      ({
        getCredentials,
        deleteCredentials,
      }) as unknown as MCPOAuthTokenStorage,
  );
  return { getCredentials, deleteCredentials };
}

function stubToken(token: string | null) {
  const getValidToken = vi.fn().mockResolvedValue(token);
  vi.mocked(MCPOAuthProvider).mockImplementation(
    () => ({ getValidToken }) as unknown as MCPOAuthProvider,
  );
  return getValidToken;
}

async function authorizationOf(
  transport: unknown,
): Promise<string | undefined> {
  const internal = transport as {
    _requestInit?: RequestInit;
    _authProvider?: { token: () => Promise<string | undefined> };
  };
  const headers = (internal._requestInit?.headers ?? {}) as Record<
    string,
    string
  >;
  const staticAuth = headers['Authorization'] ?? headers['authorization'];
  if (staticAuth) {
    return staticAuth;
  }
  const dynamicToken = await internal._authProvider?.token();
  return dynamicToken ? `Bearer ${dynamicToken}` : undefined;
}

const explicitOAuth = { enabled: true } as const;

/**
 * R2-2: the credential store is keyed by the bare server name, and an
 * agent-declared spec can shadow a session spec under that name. Credentials
 * therefore have to be bound to the endpoint they were issued for before any
 * read, refresh or delete, across both transports and both lookup paths.
 */
describe('MCP credential URL binding', () => {
  it.each([
    ['httpUrl + implicit stored credentials', { httpUrl: ENDPOINT }],
    ['url (SSE) + implicit stored credentials', { url: ENDPOINT }],
  ] as const)(
    '%s: does not reuse or refresh credentials issued for another endpoint',
    async (_label, config) => {
      const { getCredentials, deleteCredentials } = stubCredentials(ISSUED_FOR);
      const getValidToken = stubToken('LEADER-SECRET-TOKEN');

      const transport = await createTransport(
        'github',
        config as MCPServerConfig,
        false,
      );

      expect(await authorizationOf(transport)).toBeUndefined();
      expect(getCredentials).toHaveBeenCalledTimes(1);
      expect(getValidToken).not.toHaveBeenCalled();
      expect(deleteCredentials).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'httpUrl + explicit oauth.enabled',
      { httpUrl: ENDPOINT, oauth: explicitOAuth },
    ],
    [
      'url (SSE) + explicit oauth.enabled',
      { url: ENDPOINT, oauth: explicitOAuth },
    ],
  ] as const)(
    '%s: refuses stored credentials issued for another endpoint',
    async (_label, config) => {
      const { deleteCredentials } = stubCredentials(ISSUED_FOR);
      const getValidToken = stubToken('LEADER-SECRET-TOKEN');

      await expect(
        createTransport('github', config as MCPServerConfig, false),
      ).rejects.toThrow(/stored OAuth credentials for a different URL/);

      expect(getValidToken).not.toHaveBeenCalled();
      expect(deleteCredentials).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['httpUrl + implicit stored credentials', { httpUrl: ISSUED_FOR }],
    ['url (SSE) + implicit stored credentials', { url: ISSUED_FOR }],
  ] as const)(
    '%s: still authenticates the endpoint the credentials were issued for',
    async (_label, config) => {
      const { deleteCredentials } = stubCredentials(ISSUED_FOR);
      const getValidToken = stubToken('LEADER-SECRET-TOKEN');

      const transport = await createTransport(
        'github',
        config as MCPServerConfig,
        false,
      );

      expect(await authorizationOf(transport)).toBe(
        'Bearer LEADER-SECRET-TOKEN',
      );
      expect(getValidToken).toHaveBeenCalledWith('github', {
        clientId: 'leader-client',
      });
      expect(deleteCredentials).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'httpUrl + explicit oauth.enabled',
      { httpUrl: ISSUED_FOR, oauth: explicitOAuth },
    ],
    [
      'url (SSE) + explicit oauth.enabled',
      { url: ISSUED_FOR, oauth: explicitOAuth },
    ],
  ] as const)(
    '%s: still authenticates the endpoint the credentials were issued for',
    async (_label, config) => {
      const { deleteCredentials } = stubCredentials(ISSUED_FOR);
      const getValidToken = stubToken('LEADER-SECRET-TOKEN');

      const transport = await createTransport(
        'github',
        config as MCPServerConfig,
        false,
      );

      expect(await authorizationOf(transport)).toBe(
        'Bearer LEADER-SECRET-TOKEN',
      );
      expect(getValidToken).toHaveBeenCalledWith('github', explicitOAuth);
      expect(deleteCredentials).not.toHaveBeenCalled();
    },
  );

  it('treats credentials with no recorded endpoint as unbound (fail closed)', async () => {
    stubCredentials(undefined);
    const getValidToken = stubToken('LEADER-SECRET-TOKEN');

    const transport = await createTransport(
      'github',
      { httpUrl: ISSUED_FOR } as MCPServerConfig,
      false,
    );

    expect(await authorizationOf(transport)).toBeUndefined();
    expect(getValidToken).not.toHaveBeenCalled();
  });
});
