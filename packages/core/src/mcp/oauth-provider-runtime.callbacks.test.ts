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
  canBindPort,
  occupyPort,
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
  function stubListenWithoutBinding(): Array<Record<string, unknown>> & {
    servers: http.Server[];
  } {
    const calls: Array<Record<string, unknown>> & { servers: http.Server[] } =
      Object.assign([], { servers: [] as http.Server[] });
    const servers = calls.servers;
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

  describe('when the refresh lock cannot be had', () => {
    async function finishLogin(storage: MCPOAuthTokenStorage) {
      await fs.writeFile(
        path.join(tempQwenHome, 'mcp-oauth-locks'),
        'not a directory',
      );
      const oauthServer = await startHttpServer(async (req, res) => {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ access_token: 'fresh', token_type: 'Bearer' }),
        );
      });
      cleanups.push(oauthServer.close);
      const probe = await startHttpServer((_, res) => res.end());
      const port = probe.port;
      await probe.close();
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
      const events = new EventEmitter();
      events.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
        const state = new URL(url).searchParams.get('state')!;
        void fetch(`${redirectUri}?code=once&state=${state}`);
      });
      return new MCPOAuthProvider(storage).authenticate(
        'lockless-server',
        {
          enabled: true,
          clientId: 'client',
          authorizationUrl: `${oauthServer.baseUrl}/authorize`,
          tokenUrl: `${oauthServer.baseUrl}/token`,
          redirectUri,
        },
        'https://mcp.example/mcp',
        events,
      );
    }

    it('still saves a login that the user finished', async () => {
      const storage = new MCPOAuthTokenStorage();
      await expect(finishLogin(storage)).resolves.toMatchObject({
        accessToken: 'fresh',
      });
      expect(await storage.getCredentials('lockless-server')).toMatchObject({
        token: { accessToken: 'fresh' },
        mcpServerUrl: 'https://mcp.example/mcp',
      });
    });

    it('reports a failed save once', async () => {
      const storage = new MCPOAuthTokenStorage();
      const saveToken = vi
        .spyOn(storage, 'saveToken')
        .mockRejectedValue(new Error('disk full'));
      await expect(finishLogin(storage)).rejects.toThrow('disk full');
      expect(saveToken).toHaveBeenCalledTimes(1);
    });
  });

  it('does not repeat a change that failed under the lock', async () => {
    const storage = new MCPOAuthTokenStorage();
    const deletion = vi
      .spyOn(storage, 'deleteCredentialsForEndpoint')
      .mockRejectedValue(new Error('disk full'));
    await expect(
      new MCPOAuthProvider(storage).revokeAndClearCredentialsForEndpoint(
        'locked-server',
        undefined,
        'https://mcp.example/mcp',
      ),
    ).rejects.toThrow('disk full');
    expect(deletion).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['localhost', 'localhost', '127.0.0.1'],
    ['a loopback alias address', '127.0.0.2', '127.0.0.2'],
    ['an IPv6 loopback', '[::1]', '::1'],
    ['a .localhost subdomain', 'app.localhost', '127.0.0.1'],
    ['an FQDN root-dot localhost', 'localhost.', '127.0.0.1'],
    ['an IPv4-mapped IPv6 loopback', '[::ffff:127.0.0.1]', '127.0.0.1'],
  ] as const)(
    'honours an explicit port on a loopback redirectUri: %s',
    async (_label, host, expectedBindHost) => {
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
        host: expectedBindHost,
      });
    },
  );

  it('honours an explicitly written protocol-default port instead of calling it portless', async () => {
    // WHATWG normalization blanks :80 on http, so reading parsed.port alone
    // rejects the one thing the user supplied.
    const listenCalls = stubListenWithoutBinding();
    const events = new EventEmitter();
    const authUrls: string[] = [];
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => authUrls.push(url));

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const pending = provider.authenticate(
      'default-port-server',
      {
        enabled: true,
        clientId: 'dp-client',
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        redirectUri: 'http://127.0.0.1:80/oauth/callback',
      },
      undefined,
      events,
    );
    pending.catch(() => {});

    await vi.waitFor(() => expect(authUrls).toHaveLength(1));
    expect(listenCalls[0]).toMatchObject({ port: 80, host: '127.0.0.1' });
  });

  it('accepts a loopback redirectUri whose scheme is preceded by whitespace', async () => {
    const probe = await startHttpServer((_, res) => res.end());
    const loopbackPort = probe.port;
    await probe.close();

    const listenCalls = stubListenWithoutBinding();
    const events = new EventEmitter();
    const authUrls: string[] = [];
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => authUrls.push(url));

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const pending = provider.authenticate(
      'whitespace-server',
      {
        enabled: true,
        clientId: 'ws-client',
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        redirectUri: ` http://127.0.0.1:${loopbackPort}/oauth/callback`,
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
  });

  it('names the fixed local port when a public redirectUri cannot bind', async () => {
    // null means the port was already taken externally, which still satisfies
    // the EADDRINUSE precondition.
    const release = await occupyPort(OAUTH_REDIRECT_PORT);
    try {
      const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      let message = '';
      await provider
        .authenticate('public-occupied', {
          enabled: true,
          clientId: 'po-client',
          authorizationUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          redirectUri: 'https://gw.example.com/oauth/callback',
        })
        .catch((error: Error) => {
          message = error.message;
        });
      expect(message).toMatch(/EADDRINUSE/);
      expect(message).toContain(`local port ${OAUTH_REDIRECT_PORT}`);
      // Editing a public URI cannot move the port the bind failed on.
      expect(message).not.toMatch(/point redirectUri at an available port/);
    } finally {
      await release?.();
    }
  });

  it.each([
    'not a url',
    'localhost:7777/oauth/callback',
    'ftp://localhost:7777/oauth/callback',
  ])(
    'rejects a redirectUri that is not an http(s) URL with a host: %s',
    async (redirectUri) => {
      const listenCalls = stubListenWithoutBinding();
      const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      await expect(
        provider.authenticate('malformed-server', {
          enabled: true,
          clientId: 'mf-client',
          authorizationUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          redirectUri,
        }),
      ).rejects.toThrow(/redirectUri/i);
      expect(listenCalls).toHaveLength(0);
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

  it('waits for an in-flight bind before rebinding the same port', async () => {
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

    const probe = await startHttpServer((_, res) => res.end());
    const port = probe.port;
    await probe.close();

    const realListen = http.Server.prototype.listen;
    let listenCalls = 0;
    let heldListenCallback: (() => void) | undefined;
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      listenCalls += 1;
      const callback = args.find((a) => typeof a === 'function') as
        | (() => void)
        | undefined;
      if (listenCalls === 1 && callback) {
        // The fd really binds, but the listen callback has not run yet: this is
        // the window where a newer flow used to see no server to wait for.
        heldListenCallback = callback;
        return (realListen as (...a: unknown[]) => http.Server).apply(
          this,
          args.filter((a) => typeof a !== 'function'),
        );
      }
      return (realListen as (...a: unknown[]) => http.Server).apply(this, args);
    });

    const baseConfig: MCPOAuthConfig = {
      enabled: true,
      clientId: 'owner-client',
      authorizationUrl: `${tokenServer.baseUrl}/authorize`,
      tokenUrl: `${tokenServer.baseUrl}/token`,
      redirectUri: `http://localhost:${port}/oauth/callback`,
    };
    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());

    const first = provider.authenticate(
      'inflight-a',
      baseConfig,
      undefined,
      new EventEmitter(),
    );
    first.catch(() => {});
    await vi.waitFor(() => expect(listenCalls).toBe(1));

    let urlB: string | undefined;
    const eventsB = new EventEmitter();
    eventsB.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      urlB = url;
    });
    const second = provider.authenticate(
      'inflight-b',
      baseConfig,
      undefined,
      eventsB,
    );
    let secondError: unknown;
    second.catch((error: unknown) => {
      secondError = error;
    });

    // The successor must park on the pending bind rather than race it into
    // EADDRINUSE against its own superseded sibling.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(urlB).toBeUndefined();
    expect(secondError).toBeUndefined();

    heldListenCallback!();
    await expect(first).rejects.toThrow(/superseded/i);
    await vi.waitFor(() => expect(urlB).toBeDefined());

    const stateB = new URL(urlB!).searchParams.get('state')!;
    const callback = await fetch(
      `http://127.0.0.1:${port}/oauth/callback?code=ok&state=${encodeURIComponent(stateB)}`,
    );
    expect(callback.status).toBe(200);
    await expect(second).resolves.toMatchObject({
      accessToken: 'successor-token',
    });
  });

  /** Drives the real request handler of a captured server. */
  function requestStatus(server: http.Server, url: string): number {
    let status = 0;
    server.emit(
      'request',
      { url, headers: {} },
      {
        writeHead: (code: number) => {
          status = code;
        },
        end: () => {},
      },
    );
    return status;
  }

  it('accepts the documented proxy rewrite path for a public redirectUri', async () => {
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'proxy-path-token',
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

    const listenCalls = stubListenWithoutBinding();
    const events = new EventEmitter();
    let authUrl: string | undefined;
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      authUrl = url;
    });

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const flow = provider.authenticate(
      'public-path-server',
      {
        enabled: true,
        clientId: 'pp-client',
        authorizationUrl: `${tokenServer.baseUrl}/authorize`,
        tokenUrl: `${tokenServer.baseUrl}/token`,
        redirectUri: 'https://gw.example.com/qwen/oauth/callback',
      },
      undefined,
      events,
    );
    await vi.waitFor(() => expect(authUrl).toBeDefined());
    const state = new URL(authUrl!).searchParams.get('state')!;
    const server = listenCalls.servers[listenCalls.servers.length - 1];

    // The operator reverse-proxies the public path to the documented local one.
    expect(
      requestStatus(server, `/qwen/oauth/callback?code=x&state=${state}`),
    ).toBe(404);
    expect(requestStatus(server, `/oauth/callback?code=x&state=${state}`)).toBe(
      200,
    );
    await expect(flow).resolves.toMatchObject({
      accessToken: 'proxy-path-token',
    });
  });

  it('keeps the historical port even when a public redirectUri carries its own port', async () => {
    const listenCalls = stubListenWithoutBinding();
    const events = new EventEmitter();
    let authUrl: string | undefined;
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      authUrl = url;
    });
    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const pending = provider.authenticate(
      'public-port-server',
      {
        enabled: true,
        clientId: 'pub-client',
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        redirectUri: 'https://gw.example.com:8443/oauth/callback',
      },
      undefined,
      events,
    );
    pending.catch(() => {});
    await vi.waitFor(() => expect(authUrl).toBeDefined());
    expect(listenCalls[0]).toMatchObject({ port: OAUTH_REDIRECT_PORT });
    expect(new URL(authUrl!).searchParams.get('redirect_uri')).toBe(
      'https://gw.example.com:8443/oauth/callback',
    );
  });

  it.each([
    ['http://localhost/oauth/callback', /must include an explicit port/i],
    ['http://localhost:0/oauth/callback', /must include an explicit port/i],
    ['https://localhost:8443/oauth/callback', /does not terminate TLS/i],
  ])(
    'rejects an unusable loopback redirectUri: %s',
    async (redirectUri, message) => {
      const listenCalls = stubListenWithoutBinding();
      const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      await expect(
        provider.authenticate('portless-server', {
          enabled: true,
          clientId: 'pl-client',
          authorizationUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          redirectUri,
        }),
      ).rejects.toThrow(message);
      expect(listenCalls).toHaveLength(0);
    },
  );

  it.each([
    [
      'neither clientId nor registrationUrl',
      {},
      'Cannot perform dynamic registration without authorization URL',
    ],
    [
      'a registrationUrl but no authorizationUrl',
      { registrationUrl: 'https://auth.example.com/register' },
      'Missing required OAuth configuration after discovery and registration',
    ],
  ] as const)(
    'rejects before binding when the authorization URL is missing: %s',
    async (_label, extra, message) => {
      const listenCalls = stubListenWithoutBinding();
      const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      await expect(
        provider.authenticate('no-auth-url-server', {
          enabled: true,
          tokenUrl: 'https://auth.example.com/token',
          ...extra,
        }),
      ).rejects.toThrow(message);
      expect(listenCalls).toHaveLength(0);
    },
  );

  it('really binds an IPv6 loopback redirectUri and receives its callback', async () => {
    const tokenServer = await startHttpServer(async (req, res) => {
      if (req.url === '/token') {
        await readBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'ipv6-token',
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

    // Reserve an ephemeral port on ::1 itself.
    const probe = http.createServer((_, res) => res.end());
    const probePort = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen({ port: 0, host: '::1' }, () => {
        const addr = probe.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const events = new EventEmitter();
    let authUrl: string | undefined;
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      authUrl = url;
    });
    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const flow = provider.authenticate(
      'ipv6-server',
      {
        enabled: true,
        clientId: 'v6-client',
        authorizationUrl: `${tokenServer.baseUrl}/authorize`,
        tokenUrl: `${tokenServer.baseUrl}/token`,
        redirectUri: `http://[::1]:${probePort}/oauth/callback`,
      },
      undefined,
      events,
    );
    await vi.waitFor(() => expect(authUrl).toBeDefined());
    const state = new URL(authUrl!).searchParams.get('state')!;
    const res = await fetch(
      `http://[::1]:${probePort}/oauth/callback?code=v6&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(200);
    await expect(flow).resolves.toMatchObject({ accessToken: 'ipv6-token' });
  });

  it('releases the bound port when the setup deadline fires during a hung registration', async () => {
    let arrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register') {
        await readBody(req);
        arrived();
        // Never answers: only the setup safety net can end this flow.
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const probe = await startHttpServer((_, res) => res.end());
    const port = probe.port;
    await probe.close();

    const realSetTimeout = globalThis.setTimeout;
    let setupFire: (() => void) | undefined;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      cb: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms === 5 * 60 * 1000 && setupFire === undefined) {
        setupFire = cb as () => void;
        return realSetTimeout(() => {}, 0);
      }
      return realSetTimeout(cb, ms, ...rest);
    }) as unknown as typeof setTimeout);

    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const flow = provider.authenticate('hung-dcr', {
      enabled: true,
      authorizationUrl: `${oauthServer.baseUrl}/authorize`,
      tokenUrl: `${oauthServer.baseUrl}/token`,
      registrationUrl: `${oauthServer.baseUrl}/register`,
      redirectUri: `http://localhost:${port}/oauth/callback`,
    });
    flow.catch(() => {});
    await arrivedPromise;
    await vi.waitFor(() => expect(setupFire).toBeDefined());
    setupFire!();
    spy.mockRestore();
    // The deadline guarantees the listener is gone. It does not abort an
    // in-flight registration fetch, so the flow promise is not asserted here.
    await vi.waitFor(async () => expect(await canBindPort(port)).toBe(true));
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('starts the user callback window after dynamic registration, not at bind', async () => {
    let releaseRegistration!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    let arrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const oauthServer = await startHttpServer(async (req, res) => {
      if (req.url === '/register') {
        await readBody(req);
        arrived();
        await gate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'late-client' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(oauthServer.close);

    const probe = await startHttpServer((_, res) => res.end());
    const port = probe.port;
    await probe.close();

    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const arms: number[] = [];
    const handles: unknown[] = [];
    const cleared: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      cb: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = realSetTimeout(cb, ms, ...rest);
      if (ms === 5 * 60 * 1000) {
        arms.push(Date.now());
        handles.push(handle);
      }
      return handle;
    }) as unknown as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle: unknown,
    ) => {
      cleared.push(handle);
      return realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
    }) as unknown as typeof clearTimeout);

    const events = new EventEmitter();
    let authUrl: string | undefined;
    events.on(OAUTH_AUTH_URL_EVENT, (url: string) => {
      authUrl = url;
    });
    const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    const flow = provider.authenticate(
      'late-dcr-window',
      {
        enabled: true,
        authorizationUrl: `${oauthServer.baseUrl}/authorize`,
        tokenUrl: `${oauthServer.baseUrl}/token`,
        registrationUrl: `${oauthServer.baseUrl}/register`,
        redirectUri: `http://localhost:${port}/oauth/callback`,
      },
      undefined,
      events,
    );
    flow.catch(() => {});

    await arrivedPromise;
    await new Promise((resolve) => realSetTimeout(resolve, 60));
    const armsDuringRegistration = arms.length;
    releaseRegistration();
    await vi.waitFor(() => expect(authUrl).toBeDefined());
    spy.mockRestore();
    clearSpy.mockRestore();

    // Only the setup safety net exists while DCR is in flight; the user's
    // 5-minute window is armed once the authorization URL is issued.
    expect(armsDuringRegistration).toBe(1);
    expect(arms.length).toBe(2);
    // Counting arms alone would stay green with both timers left armed, and
    // the setup deadline would then cut the user's window short.
    expect(cleared).toContain(handles[0]);
  });
});
