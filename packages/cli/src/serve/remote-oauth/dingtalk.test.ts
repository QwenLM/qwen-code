/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  createRemoteOAuthRuntime,
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  resolveRemoteOAuthConfig,
  type ResolvedDingTalkOAuthProvider,
} from './index.js';

interface RunningHttpServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<RunningHttpServer> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function extractCookiePairs(setCookies: string[]): string[] {
  return setCookies
    .map((header) => header.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.includes('=') && !pair.endsWith('='));
}

function createFakeDingTalkServer(options?: {
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  userStatus?: number;
  userBody?: Record<string, unknown>;
}) {
  const tokenRequests: Array<{
    accept?: string;
    contentType?: string;
    userAgent?: string;
    body: Record<string, unknown>;
  }> = [];
  const userRequests: Array<{
    accept?: string;
    accessTokenHeader?: string;
    userAgent?: string;
  }> = [];

  const serverPromise = startServer((req, res) => {
    void (async () => {
      if (req.method === 'POST' && req.url === '/v1.0/oauth2/userAccessToken') {
        const raw = await readBody(req);
        tokenRequests.push({
          accept:
            typeof req.headers['accept'] === 'string'
              ? req.headers['accept']
              : undefined,
          contentType: req.headers['content-type'],
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : undefined,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.statusCode = options?.tokenStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.tokenBody ?? {
              accessToken: 'dt-access-token-1',
              refreshToken: 'dt-refresh-token-1',
              expireIn: 7200,
              corpId: 'ding-corp-1',
            },
          ),
        );
        return;
      }

      if (req.method === 'GET' && req.url === '/v1.0/contact/users/me') {
        const header = req.headers['x-acs-dingtalk-access-token'];
        userRequests.push({
          accept:
            typeof req.headers['accept'] === 'string'
              ? req.headers['accept']
              : undefined,
          accessTokenHeader: typeof header === 'string' ? header : undefined,
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : undefined,
        });
        res.statusCode = options?.userStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.userBody ?? {
              unionId: 'union-alice-1',
              openId: 'open-alice-1',
              nick: 'Alice Ding',
              email: 'alice@example.com',
              visitor: false,
            },
          ),
        );
        return;
      }

      res.statusCode = 404;
      res.end('not found');
    })();
  });

  return { serverPromise, tokenRequests, userRequests };
}

describe('DingTalk remote OAuth config validation', () => {
  it('resolves valid defaults and appends corpid scope when allowedCorpIds is configured', () => {
    const basic = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-app-key',
            clientSecretEnv: 'DT_SECRET',
            allowedSubjects: ['union-alice-1'],
          },
        ],
      },
      { DT_SECRET: 'ding-app-secret' },
    );
    expect(basic).toBeDefined();
    const pBasic = basic!.providers[0] as ResolvedDingTalkOAuthProvider;
    expect(pBasic.type).toBe('dingtalk');
    expect(pBasic.label).toBe('DingTalk');
    expect(pBasic.authBaseUrl).toBe('https://login.dingtalk.com');
    expect(pBasic.apiBaseUrl).toBe('https://api.dingtalk.com');
    expect(pBasic.scopes).toEqual(['openid']);
    expect([...pBasic.allowedSubjects]).toEqual(['union-alice-1']);
    expect(pBasic.allowedCorpIds.size).toBe(0);
    expect(pBasic.corpId).toBeUndefined();

    const withCorp = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            label: 'Alibaba DingTalk',
            clientId: 'ding-app-key',
            clientSecretEnv: 'DT_SECRET',
            allowedSubjects: ['union-alice-1'],
            allowedCorpIds: ['ding-corp-1'],
            corpId: ' ding-corp-1 ',
            scopes: ['openid'],
            authBaseUrl: 'https://exclusive-login.example.com/',
            apiBaseUrl: 'https://exclusive-api.example.com/',
          },
        ],
      },
      { DT_SECRET: 'ding-app-secret' },
    );
    const pCorp = withCorp!.providers[0] as ResolvedDingTalkOAuthProvider;
    expect(pCorp.label).toBe('Alibaba DingTalk');
    expect(pCorp.authBaseUrl).toBe('https://exclusive-login.example.com');
    expect(pCorp.apiBaseUrl).toBe('https://exclusive-api.example.com');
    expect(pCorp.scopes).toEqual(['openid', 'corpid']);
    expect([...pCorp.allowedCorpIds]).toEqual(['ding-corp-1']);
    expect(pCorp.corpId).toBe('ding-corp-1');
  });

  it('fails closed on missing allowedSubjects even when allowedCorpIds is set', () => {
    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedCorpIds: ['ding-corp-1'],
            },
          ],
        },
        {},
      ),
    ).toThrow(/allowedSubjects/);
  });

  it('fails closed when allowedEmails or allowedLogins are configured on dingtalk', () => {
    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              allowedEmails: ['alice@example.com'],
            },
          ],
        },
        {},
      ),
    ).toThrow(/allowedEmails/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              allowedLogins: ['alice'],
            },
          ],
        },
        {},
      ),
    ).toThrow(/allowedLogins/);
  });

  it('rejects non-https remote base URLs and invalid corpId / allowedCorpIds values', () => {
    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              authBaseUrl: 'http://login.example.com',
            },
          ],
        },
        {},
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              apiBaseUrl: 'http://api.example.com',
            },
          ],
        },
        {},
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              corpId: 'bad\ncorp',
            },
          ],
        },
        {},
      ),
    ).toThrow(/corpId/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-app-key',
              clientSecret: 'secret',
              allowedSubjects: ['union-1'],
              allowedCorpIds: ['bad\rcorp'],
            },
          ],
        },
        {},
      ),
    ).toThrow(/allowedCorpIds/);
  });
});

describe('DingTalk remote OAuth protocol, routes, persistence, and proxy', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function mountOAuthApp(params: {
    dingtalkBaseUrl: string;
    stateFilePath?: string;
    allowedSubjects?: string[];
    allowedCorpIds?: string[];
    corpId?: string;
    env?: Record<string, string>;
    warnings?: string[];
  }) {
    const app = express();
    let serverBaseUrl = '';
    const server = await startServer(app);
    serverBaseUrl = server.baseUrl;
    cleanups.push(() => server.close());

    const config = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: serverBaseUrl,
        persistSessions: Boolean(params.stateFilePath),
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            label: 'DingTalk',
            clientId: 'ding-client-id',
            clientSecret: 'ding-client-secret',
            authBaseUrl: params.dingtalkBaseUrl,
            apiBaseUrl: params.dingtalkBaseUrl,
            allowedSubjects: params.allowedSubjects ?? ['union-alice-1'],
            ...(params.allowedCorpIds
              ? { allowedCorpIds: params.allowedCorpIds }
              : {}),
            ...(params.corpId ? { corpId: params.corpId } : {}),
          },
        ],
      },
      {},
    )!;

    const daemonLog = {
      info: vi.fn(),
      warn: vi.fn((msg: string) => {
        params.warnings?.push(msg);
      }),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as DaemonLogger;

    const runtime = createRemoteOAuthRuntime({
      config,
      stateFilePath: params.stateFilePath,
      env: params.env,
      daemonLog,
    });

    registerRemoteOAuthPreAuthRoutes(app, runtime, { daemonLog });
    app.use((req, res, next) => {
      const session = runtime.sessionStore.verifyCookieHeader(
        req.headers.cookie,
      );
      if (!session) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      (req as unknown as Record<string, unknown>)['__testSession'] = session;
      next();
    });
    registerRemoteOAuthSessionRoutes(app, runtime, {
      strictMutationGate: (_req, _res, next) => next(),
    });

    return { baseUrl: serverBaseUrl, runtime, daemonLog };
  }

  async function startLogin(baseUrl: string, returnTo = '/session/dt-1') {
    const res = await fetch(
      `${baseUrl}/auth/oauth/login/dingtalk?returnTo=${encodeURIComponent(returnTo)}`,
      { redirect: 'manual' },
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location')!);
    const txCookies = extractCookiePairs(res.headers.getSetCookie());
    return {
      location,
      state: location.searchParams.get('state')!,
      txCookieHeader: txCookies.join('; '),
    };
  }

  it('builds authorization URL without PKCE/nonce and completes authCode + code login', async () => {
    const fake = createFakeDingTalkServer();
    const fakeServer = await fake.serverPromise;
    cleanups.push(() => fakeServer.close());

    const { baseUrl, runtime } = await mountOAuthApp({
      dingtalkBaseUrl: fakeServer.baseUrl,
      allowedCorpIds: ['ding-corp-1'],
      corpId: 'ding-corp-1',
    });

    const cfgRes = await fetch(`${baseUrl}/auth/oauth/config`);
    expect(cfgRes.status).toBe(200);
    expect(await cfgRes.json()).toEqual({
      enabled: true,
      allowBearer: true,
      providers: [{ id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' }],
    });

    // 1) Login using DingTalk's native `authCode` parameter
    const login1 = await startLogin(baseUrl, '/session/dt-1');
    expect(login1.location.origin).toBe(fakeServer.baseUrl);
    expect(login1.location.pathname).toBe('/oauth2/auth');
    expect(login1.location.searchParams.get('response_type')).toBe('code');
    expect(login1.location.searchParams.get('client_id')).toBe(
      'ding-client-id',
    );
    expect(login1.location.searchParams.get('redirect_uri')).toBe(
      `${baseUrl}/auth/oauth/callback/dingtalk`,
    );
    expect(login1.location.searchParams.get('scope')).toBe('openid corpid');
    expect(login1.location.searchParams.get('prompt')).toBe('consent');
    expect(login1.location.searchParams.get('corpId')).toBe('ding-corp-1');
    expect(login1.location.searchParams.get('code_challenge')).toBeNull();
    expect(
      login1.location.searchParams.get('code_challenge_method'),
    ).toBeNull();
    expect(login1.location.searchParams.get('nonce')).toBeNull();

    const cb1 = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?authCode=dt-auth-code-1&state=${encodeURIComponent(login1.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: login1.txCookieHeader },
      },
    );
    expect(cb1.status).toBe(302);
    expect(cb1.headers.get('location')).toBe('/session/dt-1');

    expect(fake.tokenRequests).toHaveLength(1);
    expect(fake.tokenRequests[0]!.accept).toBe('application/json');
    expect(fake.tokenRequests[0]!.contentType).toContain('application/json');
    expect(fake.tokenRequests[0]!.userAgent).toBe('qwen-code-daemon');
    expect(fake.tokenRequests[0]!.body).toEqual({
      clientId: 'ding-client-id',
      clientSecret: 'ding-client-secret',
      code: 'dt-auth-code-1',
      grantType: 'authorization_code',
    });
    expect(fake.userRequests).toEqual([
      {
        accept: 'application/json',
        accessTokenHeader: 'dt-access-token-1',
        userAgent: 'qwen-code-daemon',
      },
    ]);

    const sessionCookies = extractCookiePairs(cb1.headers.getSetCookie());
    expect(sessionCookies.length).toBe(1);
    const verified = runtime.sessionStore.verifyCookieHeader(sessionCookies[0]);
    expect(verified).toMatchObject({
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice-1',
      displayName: 'Alice Ding',
    });

    // 2) Fallback `code` parameter and identical `authCode === code` both work
    const login2 = await startLogin(baseUrl, '/session/dt-2');
    const cb2 = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?code=dt-code-2&state=${encodeURIComponent(login2.state)}`,
      { redirect: 'manual', headers: { Cookie: login2.txCookieHeader } },
    );
    expect(cb2.status).toBe(302);
    expect(cb2.headers.get('location')).toBe('/session/dt-2');

    const login3 = await startLogin(baseUrl, '/session/dt-3');
    const cb3 = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?authCode=same-3&code=same-3&state=${encodeURIComponent(login3.state)}`,
      { redirect: 'manual', headers: { Cookie: login3.txCookieHeader } },
    );
    expect(cb3.status).toBe(302);
    expect(cb3.headers.get('location')).toBe('/session/dt-3');
  });

  it('rejects conflicting authCode/code, duplicate params, and maps error=deny to access_denied', async () => {
    const fake = createFakeDingTalkServer();
    const fakeServer = await fake.serverPromise;
    cleanups.push(() => fakeServer.close());
    const { baseUrl } = await mountOAuthApp({
      dingtalkBaseUrl: fakeServer.baseUrl,
    });

    const loginConflict = await startLogin(baseUrl);
    const cbConflict = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?authCode=a&code=b&state=${encodeURIComponent(loginConflict.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: loginConflict.txCookieHeader },
      },
    );
    expect(cbConflict.status).toBe(302);
    expect(cbConflict.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    expect(fake.tokenRequests).toHaveLength(0);

    const loginDup = await startLogin(baseUrl);
    const cbDup = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?authCode=a&authCode=b&state=${encodeURIComponent(loginDup.state)}`,
      { redirect: 'manual', headers: { Cookie: loginDup.txCookieHeader } },
    );
    expect(cbDup.status).toBe(302);
    expect(cbDup.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    expect(fake.tokenRequests).toHaveLength(0);

    const loginDeny = await startLogin(baseUrl);
    const cbDeny = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?error=deny&state=${encodeURIComponent(loginDeny.state)}`,
      { redirect: 'manual', headers: { Cookie: loginDeny.txCookieHeader } },
    );
    expect(cbDeny.status).toBe(302);
    expect(cbDeny.headers.get('location')).toContain(
      'oauth_error=access_denied',
    );

    const loginDupError = await startLogin(baseUrl);
    const cbDupError = await fetch(
      `${baseUrl}/auth/oauth/callback/dingtalk?error=deny&error=other&state=${encodeURIComponent(loginDupError.state)}`,
      { redirect: 'manual', headers: { Cookie: loginDupError.txCookieHeader } },
    );
    expect(cbDupError.status).toBe(302);
    expect(cbDupError.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
  });

  it('falls back to unionId when nick is missing, omits unverified email, and fails closed on missing accessToken or unionId', async () => {
    const fakeNoNick = createFakeDingTalkServer({
      userBody: {
        unionId: 'union-alice-1',
        email: 'unverified@example.com',
      },
    });
    const serverNoNick = await fakeNoNick.serverPromise;
    cleanups.push(() => serverNoNick.close());
    const cfgNoNick = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            apiBaseUrl: serverNoNick.baseUrl,
            allowedSubjects: ['union-alice-1'],
          },
        ],
      },
      {},
    )!;
    const rtNoNick = createRemoteOAuthRuntime({ config: cfgNoNick });
    const identity = await rtNoNick.providerClient.exchangeCodeAndVerify({
      provider: cfgNoNick.providers[0]!,
      code: 'c-no-nick',
      redirectUri: 'https://daemon.example.com/auth/oauth/callback/dingtalk',
      codeVerifier: 'unused',
      expectedNonce: 'unused',
    });
    expect(identity).toEqual({
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice-1',
      displayName: 'union-alice-1',
    });
    expect(identity.email).toBeUndefined();

    const fakeNoToken = createFakeDingTalkServer({
      tokenBody: { code: 'invalidParameter', message: 'bad code' },
    });
    const serverNoToken = await fakeNoToken.serverPromise;
    cleanups.push(() => serverNoToken.close());
    const appNoToken = await mountOAuthApp({
      dingtalkBaseUrl: serverNoToken.baseUrl,
    });
    const lNoTok = await startLogin(appNoToken.baseUrl);
    const rNoTok = await fetch(
      `${appNoToken.baseUrl}/auth/oauth/callback/dingtalk?authCode=bad&state=${encodeURIComponent(lNoTok.state)}`,
      { redirect: 'manual', headers: { Cookie: lNoTok.txCookieHeader } },
    );
    expect(rNoTok.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    const fakeNoUnion = createFakeDingTalkServer({
      userBody: { openId: 'only-open-id', nick: 'No Union' },
    });
    const serverNoUnion = await fakeNoUnion.serverPromise;
    cleanups.push(() => serverNoUnion.close());
    const appNoUnion = await mountOAuthApp({
      dingtalkBaseUrl: serverNoUnion.baseUrl,
    });
    const lNoUnion = await startLogin(appNoUnion.baseUrl);
    const rNoUnion = await fetch(
      `${appNoUnion.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lNoUnion.state)}`,
      { redirect: 'manual', headers: { Cookie: lNoUnion.txCookieHeader } },
    );
    expect(rNoUnion.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
  });

  it('rejects unauthorized unionId (logging unionId server-side only), visitor accounts, and corpId mismatches', async () => {
    const warnings: string[] = [];
    const fakeUnlisted = createFakeDingTalkServer({
      userBody: { unionId: 'union-bob-999', nick: 'Bob' },
    });
    const serverUnlisted = await fakeUnlisted.serverPromise;
    cleanups.push(() => serverUnlisted.close());
    const appUnlisted = await mountOAuthApp({
      dingtalkBaseUrl: serverUnlisted.baseUrl,
      allowedSubjects: ['union-alice-1'],
      warnings,
    });
    const l1 = await startLogin(appUnlisted.baseUrl);
    const r1 = await fetch(
      `${appUnlisted.baseUrl}/auth/oauth/callback/dingtalk?authCode=c1&state=${encodeURIComponent(l1.state)}`,
      { redirect: 'manual', headers: { Cookie: l1.txCookieHeader } },
    );
    expect(r1.headers.get('location')).toContain('oauth_error=not_authorized');
    expect(r1.headers.get('location')).not.toContain('union-bob-999');
    expect(warnings.some((w) => w.includes('union-bob-999'))).toBe(true);

    // Visitor account rejected even if unionId is listed
    const fakeVisitor = createFakeDingTalkServer({
      userBody: { unionId: 'union-alice-1', nick: 'Alice', visitor: true },
    });
    const serverVisitor = await fakeVisitor.serverPromise;
    cleanups.push(() => serverVisitor.close());
    const appVisitor = await mountOAuthApp({
      dingtalkBaseUrl: serverVisitor.baseUrl,
      allowedSubjects: ['union-alice-1'],
    });
    const l2 = await startLogin(appVisitor.baseUrl);
    const r2 = await fetch(
      `${appVisitor.baseUrl}/auth/oauth/callback/dingtalk?authCode=c2&state=${encodeURIComponent(l2.state)}`,
      { redirect: 'manual', headers: { Cookie: l2.txCookieHeader } },
    );
    expect(r2.headers.get('location')).toContain('oauth_error=not_authorized');

    // Wrong corpId rejected under allowedCorpIds
    const fakeWrongCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok', corpId: 'ding-other-corp' },
    });
    const serverWrongCorp = await fakeWrongCorp.serverPromise;
    cleanups.push(() => serverWrongCorp.close());
    const appWrongCorp = await mountOAuthApp({
      dingtalkBaseUrl: serverWrongCorp.baseUrl,
      allowedSubjects: ['union-alice-1'],
      allowedCorpIds: ['ding-corp-1'],
    });
    const l3 = await startLogin(appWrongCorp.baseUrl);
    const r3 = await fetch(
      `${appWrongCorp.baseUrl}/auth/oauth/callback/dingtalk?authCode=c3&state=${encodeURIComponent(l3.state)}`,
      { redirect: 'manual', headers: { Cookie: l3.txCookieHeader } },
    );
    expect(r3.headers.get('location')).toContain('oauth_error=not_authorized');
    expect(fakeWrongCorp.userRequests).toHaveLength(0);

    // Missing corpId rejected under allowedCorpIds
    const fakeMissingCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok' },
    });
    const serverMissingCorp = await fakeMissingCorp.serverPromise;
    cleanups.push(() => serverMissingCorp.close());
    const appMissingCorp = await mountOAuthApp({
      dingtalkBaseUrl: serverMissingCorp.baseUrl,
      allowedSubjects: ['union-alice-1'],
      allowedCorpIds: ['ding-corp-1'],
    });
    const l4 = await startLogin(appMissingCorp.baseUrl);
    const r4 = await fetch(
      `${appMissingCorp.baseUrl}/auth/oauth/callback/dingtalk?authCode=c4&state=${encodeURIComponent(l4.state)}`,
      { redirect: 'manual', headers: { Cookie: l4.txCookieHeader } },
    );
    expect(r4.headers.get('location')).toContain('oauth_error=not_authorized');
  });

  it('persists dingtalk sessions across restarts and invalidates when dingtalk config fingerprint changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-oauth-dt-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const stateFilePath = join(dir, 'oauth-sessions.json');

    const baseConfig = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        persistSessions: true,
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-alice-1'],
            allowedCorpIds: ['ding-corp-1'],
            corpId: 'ding-corp-1',
          },
        ],
      },
      {},
    )!;

    const rt1 = createRemoteOAuthRuntime({
      config: baseConfig,
      stateFilePath,
    });
    const { cookieValue } = rt1.sessionStore.createSession({
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice-1',
      displayName: 'Alice Ding',
    });
    const cookieHeader = `__Host-qwen_session=${cookieValue}`;

    // Same config reloads persisted dingtalk session; reordering scopes or changing UI-only corpId hint also preserves it
    const rtSame = createRemoteOAuthRuntime({
      config: baseConfig,
      stateFilePath,
    });
    expect(rtSame.sessionStore.verifyCookieHeader(cookieHeader)).toMatchObject({
      providerType: 'dingtalk',
      subject: 'union-alice-1',
    });

    const reorderedAndHintChanged = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        persistSessions: true,
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-alice-1'],
            allowedCorpIds: ['ding-corp-1'],
            scopes: ['corpid', 'openid'],
          },
        ],
      },
      {},
    )!;
    const rtCosmetic = createRemoteOAuthRuntime({
      config: reorderedAndHintChanged,
      stateFilePath,
    });
    expect(
      rtCosmetic.sessionStore.verifyCookieHeader(cookieHeader),
    ).toMatchObject({
      providerType: 'dingtalk',
      subject: 'union-alice-1',
    });

    // Any identity/authorization-relevant dingtalk config change invalidates persisted session
    const mutations: Array<Record<string, unknown>> = [
      { clientId: 'ding-id-2' },
      { allowedSubjects: ['union-alice-2'] },
      { allowedCorpIds: ['ding-corp-2'], corpId: 'ding-corp-2' },
      { scopes: ['openid', 'extra-scope'] },
      { authBaseUrl: 'https://exclusive-login.example.com' },
      { apiBaseUrl: 'https://exclusive-api.example.com' },
    ];
    for (const override of mutations) {
      const changed = resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          persistSessions: true,
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-id',
              clientSecret: 'ding-secret',
              allowedSubjects: ['union-alice-1'],
              allowedCorpIds: ['ding-corp-1'],
              corpId: 'ding-corp-1',
              ...override,
            },
          ],
        },
        {},
      )!;
      const rtChanged = createRemoteOAuthRuntime({
        config: changed,
        stateFilePath,
      });
      expect(
        rtChanged.sessionStore.verifyCookieHeader(cookieHeader),
      ).toBeUndefined();
    }
  });

  it('routes outbound DingTalk token and profile requests through HTTP_PROXY and honors NO_PROXY', async () => {
    const fake = createFakeDingTalkServer();
    const fakeServer = await fake.serverPromise;
    cleanups.push(() => fakeServer.close());
    const targetUrl = new URL(fakeServer.baseUrl);

    const connects: string[] = [];
    const tunnels = new Set<net.Socket>();
    const proxyRaw = createServer((_req, res) => {
      res.statusCode = 405;
      res.end();
    });
    proxyRaw.on('connect', (req, clientSocket, head) => {
      connects.push(req.url ?? '');
      const sock = clientSocket as net.Socket;
      tunnels.add(sock);
      sock.once('close', () => tunnels.delete(sock));
      const [host, portStr] = (req.url ?? '').split(':');
      const upstream = net.connect(Number(portStr), host, () => {
        tunnels.add(upstream);
        upstream.once('close', () => tunnels.delete(upstream));
        clientSocket.write(
          'HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\n',
        );
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => {
      proxyRaw.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyAddr = proxyRaw.address();
    if (!proxyAddr || typeof proxyAddr === 'string') {
      throw new Error('Failed to bind proxy port');
    }
    const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          for (const sock of tunnels) sock.destroy();
          proxyRaw.closeAllConnections();
          proxyRaw.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const config = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-client-id',
            clientSecret: 'ding-client-secret',
            allowedSubjects: ['union-alice-1'],
            allowedCorpIds: ['ding-corp-1'],
            apiBaseUrl: fakeServer.baseUrl,
          },
        ],
      },
      {},
    )!;
    const runtimeProxied = createRemoteOAuthRuntime({
      config,
      env: { HTTP_PROXY: proxyUrl, NO_PROXY: '' },
    });
    const identityProxied =
      await runtimeProxied.providerClient.exchangeCodeAndVerify({
        provider: config.providers[0]!,
        code: 'proxy-code',
        redirectUri: 'https://daemon.example.com/auth/oauth/callback/dingtalk',
        codeVerifier: 'unused',
        expectedNonce: 'unused',
      });
    expect(identityProxied).toEqual({
      providerId: 'dingtalk',
      providerType: 'dingtalk',
      subject: 'union-alice-1',
      displayName: 'Alice Ding',
    });
    expect(connects).toContain(`${targetUrl.hostname}:${targetUrl.port}`);
    const connectsBeforeBypass = connects.length;

    const runtimeBypassed = createRemoteOAuthRuntime({
      config,
      env: {
        HTTP_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: targetUrl.hostname,
      },
    });
    const identityBypassed =
      await runtimeBypassed.providerClient.exchangeCodeAndVerify({
        provider: config.providers[0]!,
        code: 'direct-code',
        redirectUri: 'https://daemon.example.com/auth/oauth/callback/dingtalk',
        codeVerifier: 'unused',
        expectedNonce: 'unused',
      });
    expect(identityBypassed.subject).toBe('union-alice-1');
    expect(connects.length).toBe(connectsBeforeBypass);
  });
});
