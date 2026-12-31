/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());
vi.mock('../utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mockOpenBrowserSecurely,
}));

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import {
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import { acquireMcpOAuthRefreshLock } from './oauth-file-lock.js';
import { MCPOAuthProvider } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { SilentMcpOAuthClientProvider } from './silent-oauth-client-provider.js';

describe('MCPOAuthProvider refresh credential safety and lock degradation', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-oauth-refresh-test-'),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
    mockOpenBrowserSecurely.mockResolvedValue(undefined);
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

  it('preserves a peer credential that kept the same refresh token on a non-rotating IdP', async () => {
    const storage = new MCPOAuthTokenStorage();
    let tokenUrl = '';
    let peerWriteMode: 'same-refresh-token' | 'rotated-refresh-token' =
      'same-refresh-token';

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        // A writer that does not take our lock persists a fresh access token
        // before this attempt receives its non-recoverable answer.
        const rotated = peerWriteMode === 'rotated-refresh-token';
        await storage.saveToken(
          'nonrot-server',
          {
            accessToken: 'tok-fresh-from-peer',
            refreshToken: rotated ? 'rt-peer' : 'rt-1',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 3_600_000,
          },
          'nr-client',
          tokenUrl,
          'https://mcp.example/mcp',
        );
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'stale attempt',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);
    tokenUrl = `${tokenServer.baseUrl}/token`;

    const provider = new MCPOAuthProvider(storage);
    const seedExpired = () =>
      storage.saveToken(
        'nonrot-server',
        {
          accessToken: 'tok-expired',
          refreshToken: 'rt-1',
          tokenType: 'Bearer',
          expiresAt: Date.now() - 60_000,
        },
        'nr-client',
        tokenUrl,
        'https://mcp.example/mcp',
      );

    // Non-rotating IdP: the refresh token is unchanged, so it cannot identify
    // an untouched store on its own.
    await seedExpired();
    peerWriteMode = 'same-refresh-token';
    await expect(
      provider.getValidToken('nonrot-server', { clientId: 'nr-client' }),
    ).resolves.toBe('tok-fresh-from-peer');
    const sameRt = await storage.getCredentials('nonrot-server');
    expect(sameRt?.token.accessToken).toBe('tok-fresh-from-peer');
    expect(sameRt?.token.refreshToken).toBe('rt-1');

    // Control: a rotating peer is still preserved (unchanged behaviour).
    await seedExpired();
    peerWriteMode = 'rotated-refresh-token';
    await expect(
      provider.getValidToken('nonrot-server', { clientId: 'nr-client' }),
    ).resolves.toBe('tok-fresh-from-peer');
    const rotated = await storage.getCredentials('nonrot-server');
    expect(rotated?.token.refreshToken).toBe('rt-peer');
  });

  it('still deletes an untouched credential on a non-recoverable revocation', async () => {
    const storage = new MCPOAuthTokenStorage();
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    await storage.saveToken(
      'revoked-server',
      {
        accessToken: 'tok-dead',
        refreshToken: 'rt-dead',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'rv-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken('revoked-server', { clientId: 'rv-client' }),
    ).resolves.toBeNull();
    expect(await storage.getCredentials('revoked-server')).toBeNull();
  });

  it('degrades to null when the lock directory is unusable instead of rejecting', async () => {
    const storage = new MCPOAuthTokenStorage();
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unused', token_type: 'Bearer' }));
    });
    cleanups.push(tokenServer.close);

    await storage.saveToken(
      'locked-out-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'lo-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    // Make the lock directory path a regular file: mkdir/open cannot succeed.
    await fs.writeFile(
      path.join(tempQwenHome, 'mcp-oauth-locks'),
      'not a directory',
      'utf-8',
    );

    const provider = new MCPOAuthProvider(storage);
    const results = await Promise.all([
      provider.getValidToken('locked-out-server', { clientId: 'lo-client' }),
      provider.getValidToken('locked-out-server', { clientId: 'lo-client' }),
    ]);
    expect(results).toEqual([null, null]);
    // Credentials must survive an infrastructure problem.
    expect(
      (await storage.getCredentials('locked-out-server'))?.token.refreshToken,
    ).toBe('rt-keep');

    // The runtime provider must see "no token", not a raw filesystem rejection.
    const silent = new SilentMcpOAuthClientProvider({
      serverName: 'locked-out-server',
      mcpServerConfig: { httpUrl: 'https://mcp.example/mcp' },
      tokenStorage: storage,
      oauthProvider: provider,
    });
    await expect(silent.tokens()).resolves.toBeUndefined();
    await expect(silent.token()).resolves.toBeUndefined();
  });

  it('returns a peer token written during lock contention instead of throwing', async () => {
    const storage = new MCPOAuthTokenStorage();
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'should-not-be-used',
          token_type: 'Bearer',
        }),
      );
    });
    cleanups.push(tokenServer.close);
    const tokenUrl = `${tokenServer.baseUrl}/token`;

    const held = await acquireMcpOAuthRefreshLock(
      Storage.getMcpOAuthTokensPath(),
      {
        waitMs: 1_000,
        staleMs: 60_000,
      },
    );
    cleanups.push(() => held.release());

    // The peer holding the lock persists its refresh after this caller read
    // the expired credentials it passes in below.
    await storage.saveToken(
      'contended-server',
      {
        accessToken: 'tok-from-peer',
        refreshToken: 'rt-peer',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'ct-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'contended-server',
        { clientId: 'ct-client' },
        {
          credentials: {
            serverName: 'contended-server',
            token: {
              accessToken: 'tok-expired',
              refreshToken: 'rt-1',
              tokenType: 'Bearer',
              expiresAt: Date.now() - 60_000,
            },
            clientId: 'ct-client',
            tokenUrl,
            mcpServerUrl: 'https://mcp.example/mcp',
            updatedAt: Date.now(),
          },
          lock: { waitMs: 250, staleMs: 60_000 },
        },
      ),
    ).resolves.toBe('tok-from-peer');
  });

  it('gives coalesced callers the same transient classification as the initiator', async () => {
    const storage = new MCPOAuthTokenStorage();
    let posts = 0;
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        posts += 1;
        await readBody(req);
        // Hold the answer so the second caller coalesces onto the first.
        await new Promise((resolve) => setTimeout(resolve, 120));
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('authorization server down');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    await storage.saveToken(
      'coalesced-outage-server',
      {
        accessToken: 'tok-1',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'co-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    const kinds: Array<string | undefined> = [];
    const call = () =>
      provider.getValidToken(
        'coalesced-outage-server',
        { clientId: 'co-client' },
        {
          forceRefreshIfTokenMatches: 'tok-1',
          onRefreshFailure: (kind) => kinds.push(kind),
        },
      );

    const results = await Promise.all([call(), call()]);
    expect(results).toEqual([null, null]);
    expect(posts).toBe(1);
    // Without propagation the coalesced caller sees no classification and would
    // escalate a temporary outage to interactive re-authentication.
    expect(kinds).toEqual(['transient', 'transient']);
    expect(
      (await storage.getCredentials('coalesced-outage-server'))?.token
        .refreshToken,
    ).toBe('rt-keep');
  });

  it('resolves to null on lock contention when no peer token appeared', async () => {
    const storage = new MCPOAuthTokenStorage();
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unused', token_type: 'Bearer' }));
    });
    cleanups.push(tokenServer.close);

    await storage.saveToken(
      'contended-null-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'cn-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    const held = await acquireMcpOAuthRefreshLock(
      Storage.getMcpOAuthTokensPath(),
      {
        waitMs: 1_000,
        staleMs: 60_000,
      },
    );
    cleanups.push(() => held.release());

    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'contended-null-server',
        { clientId: 'cn-client' },
        { lock: { waitMs: 150, staleMs: 60_000 } },
      ),
    ).resolves.toBeNull();
    expect(
      (await storage.getCredentials('contended-null-server'))?.token
        .refreshToken,
    ).toBe('rt-1');
  });

  it('tells generations apart by access token when neither has an expiry', async () => {
    const storage = new MCPOAuthTokenStorage();
    let tokenUrl = '';
    let answer: 'revoked' | 'refreshed' = 'revoked';

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        // A sibling writer outside our lock lands a new access token for the
        // same non-rotating refresh token. Neither generation carries an expiry,
        // so the access token is the only remaining discriminator.
        await storage.saveToken(
          'noexpiry-server',
          {
            accessToken: 'tok-fresh-from-peer',
            refreshToken: 'rt-1',
            tokenType: 'Bearer',
          },
          'ne-client',
          tokenUrl,
          'https://mcp.example/mcp',
        );
        if (answer === 'revoked') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-our-refresh',
            token_type: 'Bearer',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);
    tokenUrl = `${tokenServer.baseUrl}/token`;

    const provider = new MCPOAuthProvider(storage);
    const seed = () =>
      storage.saveToken(
        'noexpiry-server',
        {
          accessToken: 'tok-revoked',
          refreshToken: 'rt-1',
          tokenType: 'Bearer',
        },
        'ne-client',
        tokenUrl,
        'https://mcp.example/mcp',
      );
    const forceRuntimeRefresh = () =>
      provider.getValidToken(
        'noexpiry-server',
        { clientId: 'ne-client' },
        { forceRefreshIfTokenMatches: 'tok-revoked' },
      );

    // Compare-before-delete: a revocation must not delete the peer's generation.
    await seed();
    answer = 'revoked';
    await expect(forceRuntimeRefresh()).resolves.toBe('tok-fresh-from-peer');
    expect(
      (await storage.getCredentials('noexpiry-server'))?.token.accessToken,
    ).toBe('tok-fresh-from-peer');

    // Compare-before-write: our own answer must not overwrite it either.
    await seed();
    answer = 'refreshed';
    await expect(forceRuntimeRefresh()).resolves.toBe('tok-fresh-from-peer');
    expect(
      (await storage.getCredentials('noexpiry-server'))?.token.accessToken,
    ).toBe('tok-fresh-from-peer');
  });

  it('frees the store-wide lock when the token endpoint blackholes the refresh', async () => {
    const storage = new MCPOAuthTokenStorage();
    // Never answers: the heartbeat keeps the lock fresh for as long as the
    // fetch hangs, and that lock is the one every server's refresh needs.
    const tokenServer = await startHttpServer(async (req) => {
      await readBody(req);
    });
    cleanups.push(tokenServer.close);

    await storage.saveToken(
      'blackhole-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'bh-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    const kinds: string[] = [];
    const provider = new MCPOAuthProvider(storage);
    const started = Date.now();
    await expect(
      provider.getValidToken(
        'blackhole-server',
        { clientId: 'bh-client' },
        { onRefreshFailure: (kind) => kinds.push(kind) },
      ),
    ).resolves.toBeNull();
    // Below the 15s a peer would otherwise wait before degrading to null.
    expect(Date.now() - started).toBeLessThan(14_000);
    // A deadline is an outage, not a revocation: the grant must survive.
    expect(kinds).toEqual(['transient']);
    expect(
      (await storage.getCredentials('blackhole-server'))?.token.refreshToken,
    ).toBe('rt-1');

    const peer = await acquireMcpOAuthRefreshLock(
      Storage.getMcpOAuthTokensPath(),
      { waitMs: 500, staleMs: 60_000 },
    );
    await peer.release();
  }, 20_000);

  it('reports transient (not revoked) when the lock infrastructure fails', async () => {
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'kind-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'kd-client',
      'https://auth.example/token',
      'https://mcp.example/mcp',
    );
    await fs.writeFile(
      path.join(tempQwenHome, 'mcp-oauth-locks'),
      'not a directory',
      'utf-8',
    );

    const kinds: string[] = [];
    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'kind-server',
        { clientId: 'kd-client' },
        { onRefreshFailure: (kind) => kinds.push(kind) },
      ),
    ).resolves.toBeNull();
    // Classifying an infrastructure hiccup as 'revoked' would tell the user to
    // re-authorize in a browser for a problem that has nothing to do with grants.
    expect(kinds).toEqual(['transient']);
  });

  it('degrades to null when the recovery credential read itself throws', async () => {
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'recovery-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-keep',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'rc-client',
      'https://auth.example/token',
      'https://mcp.example/mcp',
    );
    await fs.writeFile(
      path.join(tempQwenHome, 'mcp-oauth-locks'),
      'not a directory',
      'utf-8',
    );

    // Encrypted backends throw on a corrupt file / unavailable keychain. The
    // recovery read must not reject the promise every coalesced caller awaits.
    vi.spyOn(storage, 'getCredentials').mockImplementation(async (name) => {
      if (name === 'recovery-server') {
        throw new Error('Keychain is not available');
      }
      return null;
    });

    const kinds: string[] = [];
    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'recovery-server',
        { clientId: 'rc-client' },
        {
          credentials: {
            serverName: 'recovery-server',
            token: {
              accessToken: 'tok-expired',
              refreshToken: 'rt-keep',
              tokenType: 'Bearer',
              expiresAt: Date.now() - 60_000,
            },
            clientId: 'rc-client',
            tokenUrl: 'https://auth.example/token',
            mcpServerUrl: 'https://mcp.example/mcp',
            updatedAt: Date.now(),
          },
          onRefreshFailure: (kind) => kinds.push(kind),
        },
      ),
    ).resolves.toBeNull();
    expect(kinds).toEqual(['transient']);
  });

  it('tells generations apart by expiry when token and refresh token match', async () => {
    const storage = new MCPOAuthTokenStorage();
    const startedExpiry = Date.now() - 60_000;
    let tokenUrl = '';
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      // Same access token, same non-rotating refresh token: only the expiry
      // moved, so it is the sole discriminator left.
      await storage.saveToken(
        'expiry-only',
        {
          accessToken: 'tok-same',
          refreshToken: 'rt-1',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3_600_000,
        },
        'eo-client',
        tokenUrl,
        'https://mcp.example/mcp',
      );
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    cleanups.push(tokenServer.close);
    tokenUrl = `${tokenServer.baseUrl}/token`;

    await storage.saveToken(
      'expiry-only',
      {
        accessToken: 'tok-same',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: startedExpiry,
      },
      'eo-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken('expiry-only', { clientId: 'eo-client' }),
    ).resolves.toBe('tok-same');
    expect(
      (await storage.getCredentials('expiry-only'))?.token.expiresAt,
    ).toBeGreaterThan(startedExpiry);
  });

  it('uses the post-lock re-read, not the caller snapshot, to decide freshness', async () => {
    const storage = new MCPOAuthTokenStorage();
    let posts = 0;
    const tokenServer = await startHttpServer(async (req, res) => {
      posts += 1;
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'tok-should-not-happen',
          token_type: 'Bearer',
        }),
      );
    });
    cleanups.push(tokenServer.close);
    const tokenUrl = `${tokenServer.baseUrl}/token`;

    // The store already holds a fresh generation…
    await storage.saveToken(
      'stale-snapshot',
      {
        accessToken: 'tok-peer-fresh',
        refreshToken: 'rt-2',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3_600_000,
      },
      'ss-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    // …while the caller passes a snapshot that is already expired.
    await expect(
      provider.getValidToken(
        'stale-snapshot',
        { clientId: 'ss-client' },
        {
          credentials: {
            serverName: 'stale-snapshot',
            token: {
              accessToken: 'tok-old',
              refreshToken: 'rt-1',
              tokenType: 'Bearer',
              expiresAt: Date.now() - 60_000,
            },
            clientId: 'ss-client',
            tokenUrl,
            mcpServerUrl: 'https://mcp.example/mcp',
            updatedAt: Date.now(),
          },
        },
      ),
    ).resolves.toBe('tok-peer-fresh');
    expect(posts).toBe(0);
  });

  it('still reports revoked when the compare-before-delete read throws', async () => {
    const storage = new MCPOAuthTokenStorage();
    let endpointAnswered = false;
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      endpointAnswered = true;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    cleanups.push(tokenServer.close);

    const token = {
      accessToken: 'tok-expired',
      refreshToken: 'rt-dead',
      tokenType: 'Bearer',
      expiresAt: Date.now() - 60_000,
    };
    const tokenUrl = `${tokenServer.baseUrl}/token`;
    await storage.saveToken(
      'delete-read-server',
      token,
      'dr-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );

    // The compare-before-delete read is the first read after the endpoint
    // answered; keying on that fact survives folding or reordering the reads
    // that precede it.
    const realGet = storage.getCredentials.bind(storage);
    vi.spyOn(storage, 'getCredentials').mockImplementation(async (name) => {
      if (endpointAnswered) {
        throw new Error('Keychain is not available');
      }
      return realGet(name);
    });

    const kinds: string[] = [];
    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'delete-read-server',
        { clientId: 'dr-client' },
        { onRefreshFailure: (kind) => kinds.push(kind) },
      ),
    ).resolves.toBeNull();
    // An unreadable store must not turn a definite revocation into "retry later".
    expect(kinds).toEqual(['revoked']);
  });

  it('still reports revoked when the compare-before-delete delete throws', async () => {
    const storage = new MCPOAuthTokenStorage();
    const tokenServer = await startHttpServer(async (req, res) => {
      await readBody(req);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    cleanups.push(tokenServer.close);

    const tokenUrl = `${tokenServer.baseUrl}/token`;
    await storage.saveToken(
      'delete-throws-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-dead',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'dt-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );
    // Encrypted backends throw when the entry is already gone or the keychain
    // is unavailable; a failed delete must not demote the endpoint's verdict.
    vi.spyOn(storage, 'deleteCredentials').mockRejectedValue(
      new Error('No credentials found for delete-throws-server'),
    );

    const kinds: string[] = [];
    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken(
        'delete-throws-server',
        { clientId: 'dt-client' },
        { onRefreshFailure: (kind) => kinds.push(kind) },
      ),
    ).resolves.toBeNull();
    expect(kinds).toEqual(['revoked']);
    expect(await storage.getCredentials('delete-throws-server')).not.toBeNull();
  });

  it('keeps a newer generation written while the token endpoint was answering', async () => {
    const storage = new MCPOAuthTokenStorage();
    let tokenUrl = '';
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        // An interactive re-authentication completes while this refresh is in
        // flight; it does not take the refresh lock.
        await storage.saveToken(
          'reauth-server',
          {
            accessToken: 'tok-from-interactive',
            refreshToken: 'rt-from-interactive',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 3_600_000,
          },
          'ra-client',
          tokenUrl,
          'https://mcp.example/mcp',
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-stale-refresh',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-stale-refresh',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);
    tokenUrl = `${tokenServer.baseUrl}/token`;

    await storage.saveToken(
      'reauth-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'ra-client',
      tokenUrl,
      'https://mcp.example/mcp',
    );

    const provider = new MCPOAuthProvider(storage);
    await expect(
      provider.getValidToken('reauth-server', { clientId: 'ra-client' }),
    ).resolves.toBe('tok-from-interactive');
    const after = await storage.getCredentials('reauth-server');
    expect(after?.token.accessToken).toBe('tok-from-interactive');
    expect(after?.token.refreshToken).toBe('rt-from-interactive');
  });
});
