/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pins the workspace-roots re-bind on both OAuth retry paths of
 * `connectToMcpServer()`. The plain-stdio integration case cannot reach them,
 * and the transport/token assertions in the main suite say nothing about roots,
 * so without these a deleted re-bind would leave an OAuth-retried connection
 * with no directory-change listener while every suite stayed green.
 */

import type { Client } from '@modelcontextprotocol/client';
import * as ClientLib from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { connectToMcpServer } from './mcp-client.js';

vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const HTTP_CONFIG = { httpUrl: 'http://test-server/mcp' };
const RESOURCE_METADATA =
  'https://example.com/.well-known/oauth-protected-resource';

/** Both ways the outer catch can reach an OAuth retry. */
const CHALLENGES = {
  // www-authenticate carrying resource metadata -> handleAutomaticOAuth branch.
  challenge: `HTTP 401 Unauthorized\nwww-authenticate: Bearer realm="example", resource_metadata="${RESOURCE_METADATA}"`,
  // No usable challenge -> base-url discovery branch.
  baseUrl:
    'Streamable HTTP error: Error POSTing to endpoint: {"error":"unauthorized"}',
} as const;

type ChallengeName = keyof typeof CHALLENGES;

function harness(connect: Mock) {
  const listeners: Array<() => void> = [];
  const unsubs: Mock[] = [];
  const notification = vi.fn().mockResolvedValue(undefined);
  const registerCapabilities = vi.fn();

  vi.mocked(ClientLib.Client).mockReturnValue({
    connect,
    registerCapabilities,
    setRequestHandler: vi.fn(),
    notification,
    getInstructions: vi.fn(),
    onclose: undefined,
  } as unknown as Client);

  const workspaceContext = {
    getDirectories: () => ['/tmp/roots-a'],
    onDirectoriesChanged: vi.fn((listener: () => void) => {
      listeners.push(listener);
      const unsub = vi.fn();
      unsubs.push(unsub);
      return unsub;
    }),
  } as unknown as WorkspaceContext;

  // One shared sequence across instances: production constructs a new storage
  // and provider at each step, so per-instance mocks would restart the sequence
  // and never hand back the post-authentication credentials.
  const getCredentials = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({
    clientId: 'client-id',
    mcpServerUrl: HTTP_CONFIG.httpUrl,
  });
  const authenticate = vi.fn().mockResolvedValue(undefined);
  const getValidToken = vi.fn().mockResolvedValue('access-token');
  vi.mocked(MCPOAuthTokenStorage).mockImplementation(
    () => ({ getCredentials }) as unknown as MCPOAuthTokenStorage,
  );
  vi.mocked(MCPOAuthProvider).mockImplementation(
    () => ({ authenticate, getValidToken }) as unknown as MCPOAuthProvider,
  );
  vi.spyOn(OAuthUtils, 'discoverOAuthConfig').mockResolvedValue({
    authorizationUrl: 'https://auth.example/authorize',
    tokenUrl: 'https://auth.example/token',
    scopes: ['mcp.read'],
  });
  vi.spyOn(OAuthUtils, 'parseWWWAuthenticateHeader').mockReturnValue(
    RESOURCE_METADATA,
  );
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(null, { status: 401 }),
  );

  return {
    listeners,
    unsubs,
    notification,
    registerCapabilities,
    workspaceContext,
  };
}

describe('connectToMcpServer OAuth retry keeps workspace roots bound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(Object.keys(CHALLENGES) as ChallengeName[])(
    'delivers exactly one roots/list_changed on the retried connection (%s)',
    async (challenge) => {
      const connect = vi
        .fn()
        .mockRejectedValueOnce(new Error(CHALLENGES[challenge]))
        .mockResolvedValueOnce(undefined);
      const h = harness(connect);

      await connectToMcpServer(
        'http-server',
        HTTP_CONFIG,
        false,
        h.workspaceContext,
      );

      expect(connect).toHaveBeenCalledTimes(2);
      // The pre-retry binding must be disposed, and a fresh one installed for
      // the retried connection.
      expect(h.listeners.length).toBe(2);
      expect(h.unsubs[0]).toHaveBeenCalledTimes(1);
      expect(h.unsubs[1]).not.toHaveBeenCalled();
      expect(h.registerCapabilities).toHaveBeenCalledWith({
        roots: { listChanged: true },
      });

      // The disposed binding stays silent; only the live one notifies.
      h.listeners[0]();
      await Promise.resolve();
      expect(h.notification).not.toHaveBeenCalled();

      h.listeners[1]();
      await Promise.resolve();
      expect(h.notification).toHaveBeenCalledTimes(1);
      expect(h.notification).toHaveBeenCalledWith({
        method: 'notifications/roots/list_changed',
      });
    },
  );

  it.each(Object.keys(CHALLENGES) as ChallengeName[])(
    'detaches the directory listener when the OAuth retry itself fails (%s)',
    async (challenge) => {
      const connect = vi
        .fn()
        .mockRejectedValueOnce(new Error(CHALLENGES[challenge]))
        .mockRejectedValueOnce(new Error('retry connect failed'));
      const h = harness(connect);

      await expect(
        connectToMcpServer(
          'http-server',
          HTTP_CONFIG,
          false,
          h.workspaceContext,
        ),
      ).rejects.toThrow('retry connect failed');

      expect(connect).toHaveBeenCalledTimes(2);
      expect(h.listeners.length).toBe(2);
      expect(h.unsubs[0]).toHaveBeenCalledTimes(1);
      expect(h.unsubs[1]).toHaveBeenCalledTimes(1);

      for (const listener of h.listeners) listener();
      await Promise.resolve();
      expect(h.notification).not.toHaveBeenCalled();
    },
  );
});
