/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import {
  McpOAuthReauthRequiredError,
  SilentMcpOAuthClientProvider,
} from './silent-oauth-client-provider.js';

describe('SilentMcpOAuthClientProvider state resets', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-silent-oauth-recovery-test-'),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!;
      await cleanup().catch(() => {});
    }
    vi.restoreAllMocks();
    if (previousQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = previousQwenHome;
    }
    await fs.rm(tempQwenHome, { recursive: true, force: true });
  });

  /** Token endpoint that is down until `up` flips, counting POSTs. */
  async function endpoint() {
    const state = { up: false, posts: 0 };
    const server = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        state.posts += 1;
        await readBody(req);
        if (!state.up) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${state.posts + 1}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `rt-${state.posts + 1}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(server.close);
    return { state, server };
  }

  async function seed(
    serverName: string,
    tokenUrl: string,
    endpointUrl: string,
  ) {
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      serverName,
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'reset-client',
      tokenUrl,
      endpointUrl,
    );
    return storage;
  }

  it('reads the credential store once across steady-state requests', async () => {
    const { server } = await endpoint();
    const url = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'steady',
      {
        accessToken: 'tok-steady',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'reset-client',
      `${server.baseUrl}/token`,
      url,
    );
    const reads = vi.spyOn(storage, 'getCredentials');
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'steady',
      mcpServerConfig: { httpUrl: url },
      oauthConfig: { enabled: true, clientId: 'reset-client' },
      tokenStorage: storage,
    });

    // The transport resolves the bearer per request; an agent loop of N tool
    // calls must not pay N whole-file reads (and decrypts).
    expect(await provider.token()).toBe('tok-steady');
    expect(await provider.token()).toBe('tok-steady');
    expect(await provider.token()).toBe('tok-steady');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('re-reads the store after a 401 so a peer rotation is picked up', async () => {
    const { state, server } = await endpoint();
    state.up = true;
    const url = 'https://mcp.example/mcp';
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'invalidate',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'reset-client',
      `${server.baseUrl}/token`,
      url,
    );
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'invalidate',
      mcpServerConfig: { httpUrl: url },
      oauthConfig: { enabled: true, clientId: 'reset-client' },
      tokenStorage: storage,
    });

    expect(await provider.token()).toBe('tok-1');
    // A peer rotates the stored generation behind our back.
    await storage.saveToken(
      'invalidate',
      {
        accessToken: 'tok-peer',
        refreshToken: 'rt-peer',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'reset-client',
      `${server.baseUrl}/token`,
      url,
    );
    await provider.onUnauthorized({
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(url),
      fetchFn: fetch,
    });
    // The cached generation must not survive the 401.
    expect(await provider.token()).not.toBe('tok-1');
  });

  it('lets a server recover once the token-endpoint outage ends', async () => {
    const state = { up: false, posts: 0 };
    // Reissues the SAME access token, so the stored generation still matches
    // the one the transient failure was recorded against.
    const server = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        state.posts += 1;
        await readBody(req);
        if (!state.up) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
          return;
        }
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
    cleanups.push(server.close);
    const url = 'https://mcp.example/mcp';
    const storage = await seed('recovers', `${server.baseUrl}/token`, url);
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'recovers',
      mcpServerConfig: { httpUrl: url },
      oauthConfig: { enabled: true, clientId: 'reset-client' },
      tokenStorage: storage,
    });
    const ctx = () => ({
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(url),
      fetchFn: fetch,
    });

    // Outage: tokens() sees a transient failure and records the stored token.
    expect(await provider.token()).toBeUndefined();
    await expect(provider.onUnauthorized(ctx())).rejects.toThrow(
      /temporarily unavailable/i,
    );
    const postsDuringOutage = state.posts;

    // The outage ends. The recorded transient failure must not keep the
    // server pinned as unavailable forever.
    state.up = true;
    expect(await provider.token()).toBe('tok-1');
    expect(state.posts).toBeGreaterThan(postsDuringOutage);
    // The endpoint reissued the same token, so escalating to re-auth is
    // correct. What must not happen is the stale outage flag still answering
    // "temporarily unavailable" for a server that is demonstrably back up.
    const outcome = await provider.onUnauthorized(ctx()).then(
      () => 'resolved',
      (error: Error) => error.message,
    );
    expect(outcome).not.toMatch(/temporarily unavailable/i);
  });

  it('marks re-authentication when the 401 credential read throws', async () => {
    const storage = new MCPOAuthTokenStorage();
    vi.spyOn(storage, 'getCredentials').mockRejectedValue(
      new Error('Keychain is not available'),
    );
    const onAuthRequired = vi.fn();
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'unreadable',
      mcpServerConfig: { httpUrl: 'https://mcp.example/mcp' },
      oauthConfig: { enabled: true, clientId: 'reset-client' },
      tokenStorage: storage,
      onAuthRequired,
    });

    await expect(
      provider.onUnauthorized({
        response: new Response(null, {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="unreadable"' },
        }),
        serverUrl: new URL('https://mcp.example/mcp'),
        fetchFn: fetch,
      }),
    ).rejects.toBeInstanceOf(McpOAuthReauthRequiredError);
    expect(onAuthRequired).toHaveBeenCalledWith('Bearer realm="unreadable"');
  });

  it('resumes absorbing sibling 401s after a genuine rejection of the refreshed token', async () => {
    const { state, server } = await endpoint();
    state.up = true;
    const url = 'https://mcp.example/mcp';
    const storage = await seed('reabsorbs', `${server.baseUrl}/token`, url);
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'reabsorbs',
      mcpServerConfig: { httpUrl: url },
      oauthConfig: { enabled: true, clientId: 'reset-client' },
      tokenStorage: storage,
    });
    const ctx = () => ({
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(url),
      fetchFn: fetch,
    });

    // First 401 refreshes; the retry then presents the refreshed token.
    await provider.onUnauthorized(ctx());
    const refreshed = await provider.token();
    expect(refreshed).toMatch(/^tok-/);
    // A late sibling 401 for the pre-refresh token is absorbed once…
    await provider.onUnauthorized(ctx());
    expect(state.posts).toBe(1);
    // …so the next 401 is a genuine rejection of the refreshed token and must
    // force a rotation.
    await provider.onUnauthorized(ctx());
    const rotated = await provider.token();
    expect(rotated).not.toBe(refreshed);
    const postsAfterRotation = state.posts;

    // …and absorption must arm again for the newly rotated token, so a late
    // sibling 401 does not burn another refresh token.
    await provider.onUnauthorized(ctx());
    expect(state.posts).toBe(postsAfterRotation);
  });
});
