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

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canBindPort,
  occupyPort,
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import { OAUTH_REDIRECT_PORT } from './constants.js';
import { MCPOAuthProvider, type MCPOAuthConfig } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';

const require = createRequire(import.meta.url);
const tsxLoaderUrl = pathToFileURL(require.resolve('tsx')).href;
const oauthProviderModuleUrl = pathToFileURL(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    'oauth-provider.ts',
  ),
).href;

describe('MCPOAuthProvider real-server runtime behavior', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-oauth-runtime-test-'),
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

  it('immediately rejects a superseded authenticate() during openBrowserSecurely with zero unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(async () => {
      process.off('unhandledRejection', onUnhandled);
    });

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-second',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-second',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    // Allocate a single free ephemeral port shared by both concurrent flows so
    // we also prove same-port superseding closes the old socket cleanly before
    // rebinding (no spurious EADDRINUSE).
    const freePortProbe = await startHttpServer((_, res) => res.end());
    const sharedPort = freePortProbe.port;
    await freePortProbe.close();

    let releaseFirstBrowser!: () => void;
    let firstBrowserEntered!: () => void;
    const firstBrowserEnteredPromise = new Promise<void>((resolve) => {
      firstBrowserEntered = resolve;
    });
    const firstBrowserGate = new Promise<void>((resolve) => {
      releaseFirstBrowser = resolve;
    });

    const capturedAuthUrls: string[] = [];
    mockOpenBrowserSecurely.mockImplementation(async (url: string) => {
      capturedAuthUrls.push(url);
      if (capturedAuthUrls.length === 1) {
        firstBrowserEntered();
        await firstBrowserGate;
      }
    });

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const baseConfig: MCPOAuthConfig = {
      enabled: true,
      clientId: 'client-1',
      authorizationUrl: `${tokenServer.baseUrl}/authorize`,
      tokenUrl: `${tokenServer.baseUrl}/token`,
      redirectUri: `http://localhost:${sharedPort}/oauth/callback`,
    };

    const auth1 = provider.authenticate('srv-a', baseConfig);
    await firstBrowserEnteredPromise;

    // Start second authentication on the exact same port while first is
    // suspended in openBrowserSecurely.
    const auth2 = provider.authenticate('srv-b', baseConfig);

    // Wait for auth2 to bind and supersede auth1 before releasing browser1.
    await vi.waitFor(() => {
      expect(capturedAuthUrls.length).toBe(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(unhandled).toEqual([]);

    releaseFirstBrowser();
    await expect(auth1).rejects.toThrow(/superseded/i);

    // Complete auth2 via real HTTP callback on the reused port.
    const secondUrl = new URL(capturedAuthUrls[1]);
    const state2 = secondUrl.searchParams.get('state')!;
    const callbackResp = await fetch(
      `http://127.0.0.1:${sharedPort}/oauth/callback?code=code-2&state=${encodeURIComponent(state2)}`,
    );
    expect(callbackResp.status).toBe(200);
    expect(await callbackResp.text()).toContain('Authentication Successful');

    const token2 = await auth2;
    expect(token2.accessToken).toBe('tok-second');
    expect(unhandled).toEqual([]);
  });

  it('cleans up active callback state on runtime server error so subsequent auth succeeds', async () => {
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-after-err',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    const createdServers: http.Server[] = [];
    const origListen = http.Server.prototype.listen;
    const spyListen = vi
      .spyOn(http.Server.prototype, 'listen')
      .mockImplementation(function (
        this: http.Server,
        ...args: unknown[]
      ): http.Server {
        createdServers.push(this);
        return (origListen as (...a: unknown[]) => http.Server).apply(
          this,
          args,
        );
      });

    let browserCalls = 0;
    let authUrl2: string | undefined;
    mockOpenBrowserSecurely.mockImplementation(async (url: string) => {
      browserCalls += 1;
      if (browserCalls === 1) {
        createdServers[0].emit('error', new Error('simulated runtime error'));
      } else {
        authUrl2 = url;
      }
    });

    const free = await startHttpServer((_, res) => res.end());
    const port = free.port;
    await free.close();
    // Ignore the ephemeral probe server we just closed.
    createdServers.length = 0;

    const callbackTimeouts: Array<ReturnType<typeof setTimeout>> = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...rest: unknown[]
      ) => {
        const handle = origSetTimeout(cb, ms, ...rest);
        if (ms === 5 * 60 * 1000) {
          callbackTimeouts.push(handle);
        }
        return handle;
      }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const cfg: MCPOAuthConfig = {
      enabled: true,
      clientId: 'err-client',
      authorizationUrl: `${tokenServer.baseUrl}/authorize`,
      tokenUrl: `${tokenServer.baseUrl}/token`,
      redirectUri: `http://localhost:${port}/oauth/callback`,
    };

    await expect(provider.authenticate('err-srv', cfg)).rejects.toThrow(
      'simulated runtime error',
    );
    spyListen.mockRestore();

    // Verify server.on('error') cleared the active 5-minute deadline immediately
    // (before any subsequent authenticate() starts). Two are armed by design: a
    // setup safety net at bind, replaced by the user window at URL emission.
    expect(callbackTimeouts.length).toBeGreaterThanOrEqual(1);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(
      callbackTimeouts[callbackTimeouts.length - 1],
    );
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();

    // Active references were cleared; starting a fresh flow on the same port works.
    const auth2 = provider.authenticate('err-srv', cfg);
    await vi.waitFor(() => {
      expect(authUrl2).toBeDefined();
    });
    const state = new URL(authUrl2!).searchParams.get('state')!;
    const cbResp = await fetch(
      `http://127.0.0.1:${port}/oauth/callback?code=c2&state=${encodeURIComponent(state)}`,
    );
    expect(cbResp.status).toBe(200);
    await expect(auth2).resolves.toMatchObject({
      accessToken: 'tok-after-err',
    });
  });

  it('falls back to an ephemeral port on EADDRINUSE for DCR and keeps redirect_uri consistent across DCR, authorize, and token exchange', async () => {
    const release7777 = await occupyPort(OAUTH_REDIRECT_PORT);
    if (release7777) {
      cleanups.push(release7777);
    }

    let dcrRedirectUris: string[] | undefined;
    let tokenExchangeRedirectUri: string | undefined;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as {
          redirect_uris: string[];
        };
        dcrRedirectUris = body.redirect_uris;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: 'dcr-client-id',
            redirect_uris: body.redirect_uris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        );
        return;
      }
      if (req.url === '/token' && req.method === 'POST') {
        const params = new URLSearchParams(await readBody(req));
        tokenExchangeRedirectUri = params.get('redirect_uri') ?? undefined;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'dcr-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'dcr-refresh-token',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    let capturedAuthUrl: string | undefined;
    mockOpenBrowserSecurely.mockImplementation(async (url: string) => {
      capturedAuthUrl = url;
    });

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const authPromise = provider.authenticate('dcr-server', {
      enabled: true,
      authorizationUrl: `${oauthServer.baseUrl}/authorize`,
      tokenUrl: `${oauthServer.baseUrl}/token`,
      registrationUrl: `${oauthServer.baseUrl}/register`,
    });

    await vi.waitFor(() => {
      expect(capturedAuthUrl).toBeDefined();
    });

    const authUrl = new URL(capturedAuthUrl!);
    const authRedirectUri = authUrl.searchParams.get('redirect_uri')!;
    const redirectParsed = new URL(authRedirectUri);
    const dynamicPort = Number(redirectParsed.port);

    expect(dynamicPort).toBeGreaterThan(0);
    expect(dynamicPort).not.toBe(OAUTH_REDIRECT_PORT);
    expect(dcrRedirectUris).toEqual([authRedirectUri]);

    const state = authUrl.searchParams.get('state')!;
    const cbResp = await fetch(
      `http://127.0.0.1:${dynamicPort}/oauth/callback?code=dcr-code&state=${encodeURIComponent(state)}`,
    );
    expect(cbResp.status).toBe(200);
    expect(await cbResp.text()).toContain('Authentication Successful');

    const token = await authPromise;
    expect(token.accessToken).toBe('dcr-access-token');
    expect(tokenExchangeRedirectUri).toBe(authRedirectUri);
  });

  it('closes the bound callback server when DCR fails so no listening port leaks', async () => {
    const release7777 = await occupyPort(OAUTH_REDIRECT_PORT);
    if (release7777) {
      cleanups.push(release7777);
    }

    let attemptedDynamicPort = 0;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as {
          redirect_uris: string[];
        };
        attemptedDynamicPort = Number(new URL(body.redirect_uris[0]).port);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('registration unavailable');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    await expect(
      provider.authenticate('dcr-fail-server', {
        enabled: true,
        authorizationUrl: `${oauthServer.baseUrl}/authorize`,
        tokenUrl: `${oauthServer.baseUrl}/token`,
        registrationUrl: `${oauthServer.baseUrl}/register`,
      }),
    ).rejects.toThrow(/Client registration failed: 500/);

    expect(attemptedDynamicPort).toBeGreaterThan(0);
    expect(attemptedDynamicPort).not.toBe(OAUTH_REDIRECT_PORT);
    // The bound ephemeral callback port must have been released cleanly.
    await expect(canBindPort(attemptedDynamicPort)).resolves.toBe(true);
  });

  it('refuses ephemeral port fallback when a pre-registered clientId collides with port 7777', async () => {
    const release7777 = await occupyPort(OAUTH_REDIRECT_PORT);
    if (release7777) {
      cleanups.push(release7777);
    }

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    await expect(
      provider.authenticate('prereg-server', {
        enabled: true,
        clientId: 'pre-registered-client',
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
      }),
    ).rejects.toThrow(/7777.*already in use.*EADDRINUSE/i);
  });

  it('honors an explicit custom redirectUri path and port and refuses fallback on EADDRINUSE', async () => {
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'custom-cb-tok',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    const occupied = await startHttpServer((_, res) => res.end());
    cleanups.push(occupied.close);

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    await expect(
      provider.authenticate('explicit-port-busy', {
        enabled: true,
        authorizationUrl: `${tokenServer.baseUrl}/authorize`,
        tokenUrl: `${tokenServer.baseUrl}/token`,
        registrationUrl: `${tokenServer.baseUrl}/register`,
        redirectUri: `http://localhost:${occupied.port}/custom/cb`,
      }),
    ).rejects.toThrow(new RegExp(`${occupied.port}.*EADDRINUSE`, 'i'));

    // Now test on a free explicit port + custom path.
    const free = await startHttpServer((_, res) => res.end());
    const customPort = free.port;
    await free.close();

    let capturedUrl: string | undefined;
    mockOpenBrowserSecurely.mockImplementation(async (url: string) => {
      capturedUrl = url;
    });
    const authPromise = provider.authenticate('explicit-port-ok', {
      enabled: true,
      clientId: 'custom-client',
      authorizationUrl: `${tokenServer.baseUrl}/authorize`,
      tokenUrl: `${tokenServer.baseUrl}/token`,
      redirectUri: `http://localhost:${customPort}/custom/cb`,
    });
    await vi.waitFor(() => expect(capturedUrl).toBeDefined());
    const state = new URL(capturedUrl!).searchParams.get('state')!;
    const cbResp = await fetch(
      `http://127.0.0.1:${customPort}/custom/cb?code=c-custom&state=${encodeURIComponent(state)}`,
    );
    expect(cbResp.status).toBe(200);
    await expect(authPromise).resolves.toMatchObject({
      accessToken: 'custom-cb-tok',
    });
  });

  it('coalesces concurrent in-process and cross-process getValidToken() refreshes into a single rotating-token request', async () => {
    let refreshRequests = 0;
    let activeRefreshToken = 'rt-1';

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        refreshRequests += 1;
        const params = new URLSearchParams(await readBody(req));
        const submittedRt = params.get('refresh_token');
        // Delay slightly so concurrent callers overlap.
        await new Promise((resolve) => setTimeout(resolve, 80));

        if (submittedRt !== activeRefreshToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Refresh token already rotated',
            }),
          );
          return;
        }
        const nextNum = refreshRequests + 1;
        activeRefreshToken = `rt-${nextNum}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${nextNum}`,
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
    cleanups.push(tokenServer.close);

    const storage = new MCPOAuthTokenStorage();
    const saveExpired = async (rt: string) => {
      await storage.saveToken(
        'rot-server',
        {
          accessToken: 'tok-expired',
          refreshToken: rt,
          tokenType: 'Bearer',
          expiresAt: Date.now() - 60_000,
        },
        'rot-client',
        `${tokenServer.baseUrl}/token`,
        'https://mcp.example/mcp',
      );
    };

    // 1) In-process concurrent refresh across two distinct MCPOAuthProvider instances.
    await saveExpired('rt-1');
    const p1 = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const p2 = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const [t1, t2] = await Promise.all([
      p1.getValidToken('rot-server', { clientId: 'rot-client' }),
      p2.getValidToken('rot-server', { clientId: 'rot-client' }),
    ]);
    expect(t1).toBe('tok-2');
    expect(t2).toBe('tok-2');
    expect(refreshRequests).toBe(1);

    // 2) Cross-process concurrent refresh across two real OS child processes.
    await saveExpired('rt-2');
    const workerScript = path.join(tempQwenHome, 'refresh-worker.mjs');
    await fs.writeFile(
      workerScript,
      `
import { MCPOAuthProvider } from ${JSON.stringify(oauthProviderModuleUrl)};
const provider = new MCPOAuthProvider();
const tok = await provider.getValidToken('rot-server', { clientId: 'rot-client' });
process.stdout.write(JSON.stringify({ tok }));
`,
      'utf-8',
    );

    const runRefreshChild = () =>
      new Promise<string | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', tsxLoaderUrl, workerScript],
          {
            env: { ...process.env, QWEN_HOME: tempQwenHome },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0) {
            resolve((JSON.parse(stdout) as { tok: string | null }).tok);
          } else {
            reject(new Error(`child exited ${code}: ${stderr}`));
          }
        });
      });

    const [childTok1, childTok2] = await Promise.all([
      runRefreshChild(),
      runRefreshChild(),
    ]);
    expect(childTok1).toBe('tok-3');
    expect(childTok2).toBe('tok-3');
    expect(refreshRequests).toBe(2);
  });

  it('preserves newly rotated credentials on compare-before-delete and does not delete credentials on 503 transient failure', async () => {
    const storage = new MCPOAuthTokenStorage();
    let mode: '503' | 'race-invalid-grant' | 'real-invalid-grant' | 'ok' =
      '503';

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        if (mode === '503') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('service temporarily unavailable');
          return;
        }
        if (mode === 'race-invalid-grant') {
          // Simulate a peer process rotating and persisting fresh credentials
          // before this stale attempt receives invalid_grant.
          await storage.saveToken(
            'cbd-server',
            {
              accessToken: 'tok-from-peer',
              refreshToken: 'rt-from-peer',
              tokenType: 'Bearer',
              expiresAt: Date.now() + 3_600_000,
            },
            'cbd-client',
            `${tokenServer.baseUrl}/token`,
            'https://mcp.example/mcp',
          );
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'old refresh token already used',
            }),
          );
          return;
        }
        if (mode === 'real-invalid-grant') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'refresh token revoked',
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'tok-recovered',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-recovered',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    const provider = new MCPOAuthProvider(storage);
    await storage.saveToken(
      'cbd-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-initial',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'cbd-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );

    // 1) Transient 503 must NOT delete credentials.
    mode = '503';
    await expect(
      provider.getValidToken('cbd-server', { clientId: 'cbd-client' }),
    ).resolves.toBeNull();
    const after503 = await storage.getCredentials('cbd-server');
    expect(after503?.token.refreshToken).toBe('rt-initial');

    // 2) Once transient failure recovers, the preserved refresh token succeeds.
    mode = 'ok';
    await expect(
      provider.getValidToken('cbd-server', { clientId: 'cbd-client' }),
    ).resolves.toBe('tok-recovered');

    // 3) Race where peer rotates refresh_token before invalid_grant arrives:
    // compare-before-delete keeps the peer's fresh credentials intact.
    await storage.saveToken(
      'cbd-server',
      {
        accessToken: 'tok-stale',
        refreshToken: 'rt-stale',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'cbd-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );
    mode = 'race-invalid-grant';
    await expect(
      provider.getValidToken('cbd-server', { clientId: 'cbd-client' }),
    ).resolves.toBe('tok-from-peer');
    const afterRace = await storage.getCredentials('cbd-server');
    expect(afterRace?.token.accessToken).toBe('tok-from-peer');
    expect(afterRace?.token.refreshToken).toBe('rt-from-peer');

    // 4) Uncontested non-recoverable invalid_grant removes stored credentials.
    await storage.saveToken(
      'cbd-server',
      {
        accessToken: 'tok-dead',
        refreshToken: 'rt-dead',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'cbd-client',
      `${tokenServer.baseUrl}/token`,
      'https://mcp.example/mcp',
    );
    mode = 'real-invalid-grant';
    await expect(
      provider.getValidToken('cbd-server', { clientId: 'cbd-client' }),
    ).resolves.toBeNull();
    expect(await storage.getCredentials('cbd-server')).toBeNull();

    // 5) Network error (closed endpoint) must NOT delete stored credentials.
    const deadServer = await startHttpServer((_, res) => res.end());
    const closedUrl = `${deadServer.baseUrl}/token`;
    await deadServer.close();
    await storage.saveToken(
      'net-err-server',
      {
        accessToken: 'tok-expired',
        refreshToken: 'rt-keep-me',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
      },
      'net-client',
      closedUrl,
      'https://mcp.example/mcp',
    );
    await expect(
      provider.getValidToken('net-err-server', { clientId: 'net-client' }),
    ).resolves.toBeNull();
    expect(
      (await storage.getCredentials('net-err-server'))?.token.refreshToken,
    ).toBe('rt-keep-me');
  });

  it('deletes credentials on any permanent OAuth code below 500 (including a 200 error body) and preserves them on 5xx', async () => {
    const storage = new MCPOAuthTokenStorage();
    let statusToSend = 400;
    let oauthErrorToSend = 'invalid_request';

    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        await readBody(req);
        res.writeHead(statusToSend, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: oauthErrorToSend,
            error_description: 'test error',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);

    const provider = new MCPOAuthProvider(storage);
    const seed = async (name: string) => {
      await storage.saveToken(
        name,
        {
          accessToken: 'tok-old',
          refreshToken: `rt-${name}`,
          tokenType: 'Bearer',
          expiresAt: Date.now() - 60_000,
        },
        'cls-client',
        `${tokenServer.baseUrl}/token`,
        'https://mcp.example/mcp',
      );
    };

    // A permanent request-shape rejection is not an outage: it must escalate
    // rather than be retried forever with credentials kept.
    for (const code of [
      'invalid_request',
      'invalid_scope',
      'unsupported_grant_type',
    ]) {
      await seed(`del-${code}`);
      statusToSend = 400;
      oauthErrorToSend = code;
      await expect(
        provider.getValidToken(`del-${code}`, { clientId: 'cls-client' }),
      ).resolves.toBeNull();
      expect(await storage.getCredentials(`del-${code}`)).toBeNull();
    }

    // A server error stays transient even when its body names a permanent
    // code, so an outage never deletes still-valid credentials.
    await seed('keep-503-invalid-grant');
    statusToSend = 503;
    oauthErrorToSend = 'invalid_grant';
    await expect(
      provider.getValidToken('keep-503-invalid-grant', {
        clientId: 'cls-client',
      }),
    ).resolves.toBeNull();
    expect(
      (await storage.getCredentials('keep-503-invalid-grant'))?.token
        .refreshToken,
    ).toBe('rt-keep-503-invalid-grant');

    // A 200 whose body carries a permanent error is a real rejection too.
    await seed('del-200-invalid-grant');
    statusToSend = 200;
    oauthErrorToSend = 'invalid_grant';
    await expect(
      provider.getValidToken('del-200-invalid-grant', {
        clientId: 'cls-client',
      }),
    ).resolves.toBeNull();
    expect(await storage.getCredentials('del-200-invalid-grant')).toBeNull();

    // 401 invalid_client deletes credentials.
    await seed('del-invalid-client');
    statusToSend = 401;
    oauthErrorToSend = 'invalid_client';
    await expect(
      provider.getValidToken('del-invalid-client', { clientId: 'cls-client' }),
    ).resolves.toBeNull();
    expect(await storage.getCredentials('del-invalid-client')).toBeNull();

    // 400 unauthorized_client deletes credentials.
    await seed('del-unauthorized-client');
    statusToSend = 400;
    oauthErrorToSend = 'unauthorized_client';
    await expect(
      provider.getValidToken('del-unauthorized-client', {
        clientId: 'cls-client',
      }),
    ).resolves.toBeNull();
    expect(await storage.getCredentials('del-unauthorized-client')).toBeNull();
  });

  it('keeps both servers credentials when two processes refresh different servers', async () => {
    const storage = new MCPOAuthTokenStorage();
    let tokenUrl = '';
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        const params = new URLSearchParams(await readBody(req));
        const rt = params.get('refresh_token') ?? 'unknown';
        // Hold the answer so the two processes overlap inside the store write.
        await new Promise((resolve) => setTimeout(resolve, 150));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${rt}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `next-${rt}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(tokenServer.close);
    tokenUrl = `${tokenServer.baseUrl}/token`;

    for (const name of ['srv-alpha', 'srv-beta']) {
      await storage.saveToken(
        name,
        {
          accessToken: 'tok-expired',
          refreshToken: `rt-${name}`,
          tokenType: 'Bearer',
          expiresAt: Date.now() - 60_000,
        },
        'shared-client',
        tokenUrl,
        'https://mcp.example/mcp',
      );
    }

    const workerScript = path.join(tempQwenHome, 'two-server-worker.mjs');
    const goFile = path.join(tempQwenHome, 'two-server-go.flag');
    const readyFile = path.join(tempQwenHome, 'two-server-ready.log');
    await fs.writeFile(
      workerScript,
      `
import { promises as fs } from 'node:fs';
import { MCPOAuthProvider } from ${JSON.stringify(oauthProviderModuleUrl)};
const name = process.argv[2];
await fs.appendFile(${JSON.stringify(readyFile)}, name + '\\n', 'utf-8');
for (let i = 0; i < 800; i++) {
  try { await fs.access(${JSON.stringify(goFile)}); break; } catch { await new Promise((r) => setTimeout(r, 25)); }
}
const provider = new MCPOAuthProvider();
const token = await provider.getValidToken(name, { clientId: 'shared-client' });
process.stdout.write(JSON.stringify({ name, token }));
`,
      'utf-8',
    );

    const children: Array<ReturnType<typeof spawn>> = [];
    const runWorker = (name: string) =>
      new Promise<{ name: string; token: string | null }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', tsxLoaderUrl, workerScript, name],
          {
            env: { ...process.env, QWEN_HOME: tempQwenHome },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        children.push(child);
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += String(d)));
        child.stderr.on('data', (d) => (err += String(d)));
        child.on('error', reject);
        child.on('exit', (code) =>
          code === 0
            ? resolve(JSON.parse(out.trim().split('\n').pop()!))
            : reject(new Error(`worker ${name} exited ${code}: ${err}`)),
        );
      });

    const both = Promise.all([runWorker('srv-alpha'), runWorker('srv-beta')]);
    let alpha: { name: string; token: string | null };
    let beta: { name: string; token: string | null };
    try {
      // Budget stays inside the 15s test ceiling; racing against the workers
      // surfaces a child's own stderr instead of an opaque timeout.
      const bothParked = (async () => {
        for (let i = 0; i < 320; i++) {
          const ready = await fs.readFile(readyFile, 'utf-8').catch(() => '');
          if (ready.trim().split('\n').filter(Boolean).length >= 2) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      })();
      await Promise.race([bothParked, both]);
      await fs.writeFile(goFile, 'go', 'utf-8');
      [alpha, beta] = await both;
    } finally {
      for (const child of children) {
        child.kill('SIGKILL');
      }
    }

    expect(alpha.token).toBe('tok-rt-srv-alpha');
    expect(beta.token).toBe('tok-rt-srv-beta');
    // The store is one file rewritten in full: a per-server lock would let the
    // later writer drop the earlier writer's entry.
    const afterAlpha = await storage.getCredentials('srv-alpha');
    const afterBeta = await storage.getCredentials('srv-beta');
    expect(afterAlpha?.token.accessToken).toBe('tok-rt-srv-alpha');
    expect(afterBeta?.token.accessToken).toBe('tok-rt-srv-beta');
  });
});
