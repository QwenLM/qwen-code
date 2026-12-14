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

import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import { OAUTH_REDIRECT_PORT } from './constants.js';
import {
  MCPOAuthProvider,
  OAUTH_AUTH_URL_EVENT,
  type MCPOAuthConfig,
} from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';

const PUBLIC_REDIRECT_URI = 'https://public.example.com/oauth/callback';

describe('MCPOAuthProvider callback binding and liveness', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-oauth-callbacks-test-'),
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

  /** Records listen arguments without binding, so no real port is consumed. */
  function stubListenWithoutBinding(): Array<Record<string, unknown>> {
    const calls: Array<Record<string, unknown>> = [];
    const servers: http.Server[] = [];
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      const options = args[0] as Record<string, unknown>;
      calls.push(options);
      servers.push(this);
      vi.spyOn(this, 'address').mockReturnValue({
        address: '127.0.0.1',
        family: 'IPv4',
        port: Number(options['port']) || OAUTH_REDIRECT_PORT,
      });
      const callback = args.find((a) => typeof a === 'function') as
        | (() => void)
        | undefined;
      callback?.();
      return this;
    });
    cleanups.push(async () => {
      for (const server of servers) {
        server.emit('error', new Error('test teardown'));
      }
    });
    return calls;
  }

  it('keeps the local listener on the historical port for a public reverse-proxied redirectUri', async () => {
    let dcrRedirectUris: string[] | undefined;
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as {
          redirect_uris: string[];
        };
        dcrRedirectUris = body.redirect_uris;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'dcr-public' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const listenCalls = stubListenWithoutBinding();
    const events = new EventEmitter();
    const authUrls: string[] = [];
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => authUrls.push(url));

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const config: MCPOAuthConfig = {
      enabled: true,
      authorizationUrl: `${oauthServer.baseUrl}/authorize`,
      tokenUrl: `${oauthServer.baseUrl}/token`,
      registrationUrl: `${oauthServer.baseUrl}/register`,
      redirectUri: PUBLIC_REDIRECT_URI,
    };

    // The flow is settled by teardown; the binding decision is what is asserted.
    const pending = provider.authenticate(
      'public-proxy-server',
      config,
      undefined,
      events,
    );
    pending.catch(() => {});

    await vi.waitFor(() => expect(authUrls).toHaveLength(1));

    // A public https URI must NOT make the process bind loopback :443.
    expect(listenCalls[0]).toMatchObject({
      port: OAUTH_REDIRECT_PORT,
      host: '127.0.0.1',
    });
    // The public URI is what flows into DCR and the authorization URL.
    expect(dcrRedirectUris).toEqual([PUBLIC_REDIRECT_URI]);
    expect(new URL(authUrls[0]).searchParams.get('redirect_uri')).toBe(
      PUBLIC_REDIRECT_URI,
    );
  });

  it.each([
    ['localhost', 'localhost'],
    ['a loopback alias address', '127.0.0.2'],
    ['an IPv6 loopback', '[::1]'],
    ['a .localhost subdomain', 'app.localhost'],
  ] as const)(
    'honours an explicit port on a loopback redirectUri: %s',
    async (_label, host) => {
      const probe = await startHttpServer((_, res) => res.end());
      const loopbackPort = probe.port;
      await probe.close();

      const listenCalls = stubListenWithoutBinding();
      const events = new EventEmitter();
      const authUrls: string[] = [];
      events.on(OAUTH_AUTH_URL_EVENT, (url: string) => authUrls.push(url));

      const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      const pending = provider.authenticate(
        'loopback-server',
        {
          enabled: true,
          clientId: 'loopback-client',
          authorizationUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          redirectUri: `http://${host}:${loopbackPort}/oauth/callback`,
        },
        undefined,
        events,
      );
      pending.catch(() => {});

      await vi.waitFor(() => expect(authUrls).toHaveLength(1));
      expect(listenCalls[0]).toMatchObject({
        port: loopbackPort,
        host: '127.0.0.1',
      });
    },
  );

  it('does not advertise the URL or open a browser once the callback timeout settled the flow', async () => {
    let releaseRegistration!: () => void;
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    let registrationArrived!: () => void;
    const registrationArrivedPromise = new Promise<void>((resolve) => {
      registrationArrived = resolve;
    });

    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register' && req.method === 'POST') {
        await readBody(req);
        registrationArrived();
        await registrationGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'late-dcr' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const probe = await startHttpServer((_, res) => res.end());
    const callbackPort = probe.port;
    await probe.close();

    // Capture the real 5-minute callback timer so the test can fire it early.
    const realSetTimeout = globalThis.setTimeout;
    let callbackTimeout: (() => void) | undefined;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      cb: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms === 5 * 60 * 1000) {
        callbackTimeout = cb as () => void;
        return realSetTimeout(() => {}, 0);
      }
      return realSetTimeout(cb, ms, ...rest);
    }) as unknown as typeof setTimeout);

    const events = new EventEmitter();
    const authUrls: string[] = [];
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => authUrls.push(url));

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const pending = provider.authenticate(
      'slow-dcr-server',
      {
        enabled: true,
        authorizationUrl: `${oauthServer.baseUrl}/authorize`,
        tokenUrl: `${oauthServer.baseUrl}/token`,
        registrationUrl: `${oauthServer.baseUrl}/register`,
        redirectUri: `http://localhost:${callbackPort}/oauth/callback`,
      },
      undefined,
      events,
    );

    await registrationArrivedPromise;
    await vi.waitFor(() => expect(callbackTimeout).toBeDefined());
    // The listener is gone before DCR answers.
    callbackTimeout!();
    releaseRegistration();

    await expect(pending).rejects.toThrow('OAuth callback timeout');
    timeoutSpy.mockRestore();

    expect(authUrls).toHaveLength(0);
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('ignores a superseded server error so the successor keeps its timer and reject handle', async () => {
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'successor-token',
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

    const probeA = await startHttpServer((_, res) => res.end());
    const portA = probeA.port;
    await probeA.close();
    const probeB = await startHttpServer((_, res) => res.end());
    const portB = probeB.port;
    await probeB.close();

    const servers: http.Server[] = [];
    const realListen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      servers.push(this);
      return (realListen as (...a: unknown[]) => http.Server).apply(this, args);
    });

    const baseConfig: MCPOAuthConfig = {
      enabled: true,
      clientId: 'owner-client',
      authorizationUrl: `${tokenServer.baseUrl}/authorize`,
      tokenUrl: `${tokenServer.baseUrl}/token`,
    };
    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());

    const eventsA = new EventEmitter();
    let urlA: string | undefined;
    eventsA.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      urlA = url;
    });
    const first = provider.authenticate(
      'owner-a',
      {
        ...baseConfig,
        redirectUri: `http://localhost:${portA}/oauth/callback`,
      },
      undefined,
      eventsA,
    );
    first.catch(() => {});
    await vi.waitFor(() => expect(urlA).toBeDefined());
    const serverA = servers[servers.length - 1];

    const eventsB = new EventEmitter();
    let urlB: string | undefined;
    eventsB.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      urlB = url;
    });
    const second = provider.authenticate(
      'owner-b',
      {
        ...baseConfig,
        redirectUri: `http://localhost:${portB}/oauth/callback`,
      },
      undefined,
      eventsB,
    );
    second.catch(() => {});
    await vi.waitFor(() => expect(urlB).toBeDefined());
    await expect(first).rejects.toThrow(/superseded/i);

    // A late error on the superseded listener must not clear the successor's
    // active timer/reject handle.
    serverA.emit('error', new Error('late error from superseded listener'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // If the guard were missing, activeCallbackReject would already be null and
    // this third flow could not reject the second one — it would hang instead.
    const eventsC = new EventEmitter();
    let urlC: string | undefined;
    eventsC.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      urlC = url;
    });
    const third = provider.authenticate(
      'owner-c',
      {
        ...baseConfig,
        redirectUri: `http://localhost:${portB}/oauth/callback`,
      },
      undefined,
      eventsC,
    );
    await vi.waitFor(() => expect(urlC).toBeDefined());
    await expect(second).rejects.toThrow(/superseded/i);

    const stateC = new URL(urlC!).searchParams.get('state')!;
    const callback = await fetch(
      `http://127.0.0.1:${portB}/oauth/callback?code=ok&state=${encodeURIComponent(stateC)}`,
    );
    expect(callback.status).toBe(200);
    await expect(third).resolves.toMatchObject({
      accessToken: 'successor-token',
    });
  });
});
