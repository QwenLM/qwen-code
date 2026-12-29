/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readBody,
  startHttpServer,
} from '../test-utils/mcp-oauth-runtime-fixtures.js';
import { withMcpOAuthRefreshLock } from './oauth-file-lock.js';
import {
  MCPOAuthProvider,
  OAUTH_AUTH_URL_EVENT,
  type MCPOAuthConfig,
} from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';

vi.mock('../utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: vi.fn(),
}));

vi.mock('./oauth-file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./oauth-file-lock.js')>();
  return {
    ...actual,
    withMcpOAuthRefreshLock: vi.fn(actual.withMcpOAuthRefreshLock),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function browserCallback(
  authUrl: URL,
  parameters: Record<string, string>,
) {
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const state = authUrl.searchParams.get('state');
  assert.ok(redirectUri && state);
  const callback = new URL(redirectUri);
  callback.search = new URLSearchParams({ ...parameters, state }).toString();
  const response = await fetch(callback, { signal: AbortSignal.timeout(1000) });
  await response.text();
  return response.status;
}

describe('cancelling a managed MCP OAuth login', () => {
  const serverName = 'managed-login';
  const urls: URL[] = [];
  const controllers: AbortController[] = [];
  let home: string;
  let issuer: Awaited<ReturnType<typeof startHttpServer>>;
  let config: MCPOAuthConfig;
  let storage: MCPOAuthTokenStorage;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'qwen-oauth-cancellation-'));
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE', 'false');
    storage = new MCPOAuthTokenStorage();

    issuer = await startHttpServer(async (req, res) => {
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: issuer.baseUrl,
            authorization_endpoint: config.authorizationUrl,
            token_endpoint: config.tokenUrl,
          }),
        );
      } else if (req.url === '/token') {
        const code = new URLSearchParams(await readBody(req)).get('code');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: code, token_type: 'Bearer' }));
      } else {
        res.writeHead(404).end();
      }
    });
    const callbackPort = await startHttpServer((_, res) => res.end());
    await callbackPort.close();
    config = {
      enabled: true,
      clientId: 'client',
      redirectUri: callbackPort.baseUrl + '/oauth/callback',
      authorizationUrl: issuer.baseUrl + '/authorize',
      tokenUrl: issuer.baseUrl + '/token',
    };
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0)) controller.abort();
    await Promise.allSettled(
      urls
        .splice(0)
        .map((url) => browserCallback(url, { error: 'access_denied' })),
    );
    await issuer.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  function start(oauth = config) {
    const controller = new AbortController();
    controllers.push(controller);
    const event = new EventEmitter();
    const url = deferred<URL>();
    event.once(OAUTH_AUTH_URL_EVENT, (value: string) => {
      const target = new URL(value);
      urls.push(target);
      url.resolve(target);
    });
    const completed = new MCPOAuthProvider(storage).authenticate(
      serverName,
      oauth,
      issuer.baseUrl + '/mcp',
      event,
      controller.signal,
    );
    void completed.catch(() => {});
    return { controller, url: url.promise, completed };
  }

  it('keeps the retry callback when cancelled discovery returns late', async () => {
    const discovery = deferred<Response>();
    const fetchOriginal = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      input === issuer.baseUrl + '/mcp' && init?.method === 'HEAD'
        ? discovery.promise
        : fetchOriginal(input, init),
    );

    const old = start({ ...config, authorizationUrl: undefined });
    old.controller.abort();
    const retry = start();
    const retryUrl = await retry.url;
    discovery.resolve(new Response(null, { status: 200 }));

    const oldOutcome = await Promise.race([
      old.url.then(() => 'bound a superseded callback'),
      old.completed.catch((error: unknown) => error),
    ]);
    expect(oldOutcome).toMatchObject({ name: 'AbortError' });
    expect(await browserCallback(retryUrl, { code: 'retry-token' })).toBe(200);
    await expect(retry.completed).resolves.toMatchObject({
      accessToken: 'retry-token',
    });
  });

  it('closes the listener when a waiting callback is cancelled', async () => {
    const old = start();
    const authUrl = await old.url;
    old.controller.abort();

    await expect(old.completed).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      browserCallback(authUrl, { code: 'cancelled-token' }),
    ).rejects.toThrow();
    await expect(storage.getCredentials(serverName)).resolves.toBeNull();
  });

  it('skips a cancelled save that was already waiting for the refresh lock', async () => {
    const waitingToSave = deferred<void>();
    const release = deferred<void>();
    vi.mocked(withMcpOAuthRefreshLock).mockImplementationOnce(
      async (_key, save) => {
        waitingToSave.resolve();
        await release.promise;
        return save();
      },
    );

    const old = start();
    try {
      expect(await browserCallback(await old.url, { code: 'old-token' })).toBe(
        200,
      );
      await waitingToSave.promise;
      old.controller.abort();

      const retry = start();
      const retryUrl = await retry.url;
      expect(await browserCallback(retryUrl, { code: 'retry-token' })).toBe(
        200,
      );
      await retry.completed;
    } finally {
      release.resolve();
    }

    await expect(old.completed).rejects.toMatchObject({ name: 'AbortError' });
    await expect(storage.getCredentials(serverName)).resolves.toMatchObject({
      token: { accessToken: 'retry-token' },
    });
  });
});
