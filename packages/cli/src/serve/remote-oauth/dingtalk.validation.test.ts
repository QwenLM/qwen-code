/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  createRemoteOAuthRuntime,
  registerRemoteOAuthPreAuthRoutes,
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
  const tokenRequests: Array<{ body: Record<string, unknown> }> = [];
  const userRequests: Array<{ accessTokenHeader?: string }> = [];

  const serverPromise = startServer((req, res) => {
    void (async () => {
      if (req.method === 'POST' && req.url === '/v1.0/oauth2/userAccessToken') {
        const raw = await readBody(req);
        tokenRequests.push({
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.statusCode = options?.tokenStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.tokenBody ?? {
              accessToken: 'dt-access-token-1',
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
          accessTokenHeader: typeof header === 'string' ? header : undefined,
        });
        res.statusCode = options?.userStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.userBody ?? {
              unionId: 'union-alice-1',
              nick: 'Alice Ding',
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

describe('DingTalk remote OAuth config edge guards and cross-type symmetry', () => {
  it('enforces corpId membership in allowedCorpIds and rejects cross-type DingTalk fields on github/oidc', () => {
    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-id',
              clientSecret: 'ding-secret',
              allowedSubjects: ['union-1'],
              allowedCorpIds: ['corp-B'],
              corpId: 'corp-A',
            },
          ],
        },
        {},
      ),
    ).toThrow(/corpId.*allowedCorpIds/);

    for (const type of ['github', 'oidc'] as const) {
      const baseProvider =
        type === 'github'
          ? {
              id: 'p1',
              type: 'github' as const,
              clientId: 'cid',
              clientSecret: 'sec',
              allowedSubjects: ['123'],
            }
          : {
              id: 'p1',
              type: 'oidc' as const,
              issuer: 'https://idp.example.com',
              clientId: 'cid',
              clientSecret: 'sec',
              allowedSubjects: ['sub-1'],
            };

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, allowedCorpIds: ['corp-1'] }],
          },
          {},
        ),
      ).toThrow(/does not support allowedCorpIds/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, allowedCorpIds: [] }],
          },
          {},
        ),
      ).toThrow(/does not support allowedCorpIds/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseProvider, corpId: 'corp-1' }],
          },
          {},
        ),
      ).toThrow(/does not support corpId/);

      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [
              { ...baseProvider, authBaseUrl: 'https://login.example.com' },
            ],
          },
          {},
        ),
      ).toThrow(/does not support authBaseUrl/);
    }

    const baseDingTalk = {
      id: 'dingtalk',
      type: 'dingtalk' as const,
      clientId: 'ding-id',
      clientSecret: 'ding-secret',
      allowedSubjects: ['union-1'],
    };
    for (const [override, pattern] of [
      [{ allowedEmails: [] }, /does not support allowedEmails/],
      [{ allowedLogins: [] }, /does not support allowedLogins/],
      [{ issuer: 'https://idp.example.com' }, /does not support issuer/],
      [{ webBaseUrl: 'https://github.com' }, /does not support webBaseUrl/],
    ] as const) {
      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...baseDingTalk, ...override }],
          },
          {},
        ),
      ).toThrow(pattern);
    }
  });

  it('rejects non-string or blank corpId, non-string base URLs, non-array/blank allowedCorpIds, and control chars in scopes', () => {
    const base = {
      id: 'dingtalk',
      type: 'dingtalk' as const,
      clientId: 'ding-id',
      clientSecret: 'ding-secret',
      allowedSubjects: ['union-1'],
    };

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, corpId: 123 as unknown as string }],
        },
        {},
      ),
    ).toThrow(/must be a non-empty string/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, corpId: '   ' }],
        },
        {},
      ),
    ).toThrow(/corpId/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, authBaseUrl: 123 as unknown as string }],
        },
        {},
      ),
    ).toThrow(/must be a valid URL/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, apiBaseUrl: 123 as unknown as string }],
        },
        {},
      ),
    ).toThrow(/must be a valid URL/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              ...base,
              allowedCorpIds: 'ding-corp-1' as unknown as string[],
            },
          ],
        },
        {},
      ),
    ).toThrow(/allowedCorpIds/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, allowedCorpIds: ['   '] }],
        },
        {},
      ),
    ).toThrow(/allowedCorpIds/);

    for (const badScope of [
      'bad\u0000scope',
      'bad\nscope',
      'openid\n',
      '\tprofile',
      'openid\r',
    ]) {
      expect(() =>
        resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: 'https://daemon.example.com',
            providers: [{ ...base, scopes: [badScope] }],
          },
          {},
        ),
      ).toThrow(/must not contain control characters/);
    }

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, corpId: 'ding-corp-1\n' }],
        },
        {},
      ),
    ).toThrow(/corpId/);

    expect(() =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, allowedCorpIds: ['ding-corp-1\r'] }],
        },
        {},
      ),
    ).toThrow(/must not contain control characters/);
  });

  it('always prepends openid to configured scopes and splits space-separated scope entries cleanly', () => {
    const customOnly = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-1'],
            scopes: ['profile'],
          },
        ],
      },
      {},
    )!;
    expect(
      (customOnly.providers[0] as ResolvedDingTalkOAuthProvider).scopes,
    ).toEqual(['openid', 'profile']);

    const spaceSplit = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'dingtalk',
            type: 'dingtalk',
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-1'],
            scopes: ['openid corpid', 'openid'],
          },
        ],
      },
      {},
    )!;
    expect(
      (spaceSplit.providers[0] as ResolvedDingTalkOAuthProvider).scopes,
    ).toEqual(['openid', 'corpid']);
  });
});

describe('DingTalk remote OAuth protocol edge cases and HTTPS_PROXY routing', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function mountApp(params: {
    dingtalkBaseUrl: string;
    allowedSubjects?: string[];
    allowedCorpIds?: string[];
    corpId?: string;
    includeGitHub?: boolean;
    warnings?: string[];
  }) {
    const app = express();
    const server = await startServer(app);
    cleanups.push(() => server.close());

    const providers = [
      {
        id: 'dingtalk',
        type: 'dingtalk' as const,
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
      ...(params.includeGitHub
        ? [
            {
              id: 'github',
              type: 'github' as const,
              clientId: 'gh-id',
              clientSecret: 'gh-secret',
              webBaseUrl: params.dingtalkBaseUrl,
              apiBaseUrl: params.dingtalkBaseUrl,
              allowedSubjects: ['42'],
            },
          ]
        : []),
    ];

    const config = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: server.baseUrl,
        persistSessions: false,
        providers,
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

    const runtime = createRemoteOAuthRuntime({ config, daemonLog });
    registerRemoteOAuthPreAuthRoutes(app, runtime, { daemonLog });
    return { baseUrl: server.baseUrl, runtime };
  }

  async function startLogin(
    baseUrl: string,
    providerId = 'dingtalk',
    returnTo = '/session/edge',
  ) {
    const res = await fetch(
      `${baseUrl}/auth/oauth/login/${providerId}?returnTo=${encodeURIComponent(returnTo)}`,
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

  it('omits corpId query param when unconfigured, allows omitted corpId when allowedCorpIds is empty, and treats corpId as UI hint only', async () => {
    const fakeNoCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok-no-corp' },
    });
    const serverNoCorp = await fakeNoCorp.serverPromise;
    cleanups.push(() => serverNoCorp.close());

    const appPlain = await mountApp({ dingtalkBaseUrl: serverNoCorp.baseUrl });
    const lPlain = await startLogin(appPlain.baseUrl, 'dingtalk', '/ok-1');
    expect(lPlain.location.searchParams.get('corpId')).toBeNull();
    const rPlain = await fetch(
      `${appPlain.baseUrl}/auth/oauth/callback/dingtalk?authCode=c1&state=${encodeURIComponent(lPlain.state)}`,
      { redirect: 'manual', headers: { Cookie: lPlain.txCookieHeader } },
    );
    expect(rPlain.status).toBe(302);
    expect(rPlain.headers.get('location')).toBe('/ok-1');
    expect(extractCookiePairs(rPlain.headers.getSetCookie())).toHaveLength(1);

    // corpId hint alone does NOT enforce allowedCorpIds
    const fakeOtherCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok-other', corpId: 'ding-other-corp' },
    });
    const serverOtherCorp = await fakeOtherCorp.serverPromise;
    cleanups.push(() => serverOtherCorp.close());

    const appHintOnly = await mountApp({
      dingtalkBaseUrl: serverOtherCorp.baseUrl,
      corpId: 'ding-corp-1',
    });
    const lHint = await startLogin(appHintOnly.baseUrl, 'dingtalk', '/ok-hint');
    expect(lHint.location.searchParams.get('corpId')).toBe('ding-corp-1');
    const rHint = await fetch(
      `${appHintOnly.baseUrl}/auth/oauth/callback/dingtalk?authCode=c2&state=${encodeURIComponent(lHint.state)}`,
      { redirect: 'manual', headers: { Cookie: lHint.txCookieHeader } },
    );
    expect(rHint.status).toBe(302);
    expect(rHint.headers.get('location')).toBe('/ok-hint');
    expect(extractCookiePairs(rHint.headers.getSetCookie())).toHaveLength(1);
  });

  it('handles non-2xx DingTalk responses, duplicate code params, whitespace-only fields, padded corpId, warning logs, and scoped error mapping', async () => {
    // Non-2xx token & profile responses fail closed without session cookies
    const fakeTok500 = createFakeDingTalkServer({
      tokenStatus: 500,
      tokenBody: { code: 'InternalError', message: 'boom' },
    });
    const serverTok500 = await fakeTok500.serverPromise;
    cleanups.push(() => serverTok500.close());
    const appTok500 = await mountApp({ dingtalkBaseUrl: serverTok500.baseUrl });
    const l500 = await startLogin(appTok500.baseUrl);
    const r500 = await fetch(
      `${appTok500.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(l500.state)}`,
      { redirect: 'manual', headers: { Cookie: l500.txCookieHeader } },
    );
    expect(r500.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    expect(extractCookiePairs(r500.headers.getSetCookie())).toHaveLength(0);

    const fakeUser500 = createFakeDingTalkServer({
      userStatus: 500,
      userBody: { code: 'InternalError', message: 'profile down' },
    });
    const serverUser500 = await fakeUser500.serverPromise;
    cleanups.push(() => serverUser500.close());
    const appUser500 = await mountApp({
      dingtalkBaseUrl: serverUser500.baseUrl,
    });
    const lU500 = await startLogin(appUser500.baseUrl);
    const rU500 = await fetch(
      `${appUser500.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lU500.state)}`,
      { redirect: 'manual', headers: { Cookie: lU500.txCookieHeader } },
    );
    expect(rU500.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    expect(extractCookiePairs(rU500.headers.getSetCookie())).toHaveLength(0);

    // Duplicate `code` on dingtalk + scoped error mapping (dingtalk access_denied vs github deny)
    const fakeOk = createFakeDingTalkServer();
    const serverOk = await fakeOk.serverPromise;
    cleanups.push(() => serverOk.close());
    const appMixed = await mountApp({
      dingtalkBaseUrl: serverOk.baseUrl,
      includeGitHub: true,
    });

    const lDupCode = await startLogin(appMixed.baseUrl, 'dingtalk');
    const rDupCode = await fetch(
      `${appMixed.baseUrl}/auth/oauth/callback/dingtalk?code=a&code=b&state=${encodeURIComponent(lDupCode.state)}`,
      { redirect: 'manual', headers: { Cookie: lDupCode.txCookieHeader } },
    );
    expect(rDupCode.status).toBe(302);
    expect(rDupCode.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    expect(fakeOk.tokenRequests).toHaveLength(0);

    const lDtAccessDenied = await startLogin(appMixed.baseUrl, 'dingtalk');
    const rDtAccessDenied = await fetch(
      `${appMixed.baseUrl}/auth/oauth/callback/dingtalk?error=access_denied&state=${encodeURIComponent(lDtAccessDenied.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: lDtAccessDenied.txCookieHeader },
      },
    );
    expect(rDtAccessDenied.headers.get('location')).toContain(
      'oauth_error=access_denied',
    );

    const lGhDeny = await startLogin(appMixed.baseUrl, 'github');
    const rGhDeny = await fetch(
      `${appMixed.baseUrl}/auth/oauth/callback/github?error=deny&state=${encodeURIComponent(lGhDeny.state)}`,
      { redirect: 'manual', headers: { Cookie: lGhDeny.txCookieHeader } },
    );
    expect(rGhDeny.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    // Whitespace-only accessToken, unionId, and nick handling
    const fakeBlankTok = createFakeDingTalkServer({
      tokenBody: { accessToken: '   ', corpId: 'ding-corp-1' },
    });
    const serverBlankTok = await fakeBlankTok.serverPromise;
    cleanups.push(() => serverBlankTok.close());
    const appBlankTok = await mountApp({
      dingtalkBaseUrl: serverBlankTok.baseUrl,
    });
    const lBT = await startLogin(appBlankTok.baseUrl);
    const rBT = await fetch(
      `${appBlankTok.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lBT.state)}`,
      { redirect: 'manual', headers: { Cookie: lBT.txCookieHeader } },
    );
    expect(rBT.headers.get('location')).toContain('oauth_error=provider_error');

    const fakeBlankUnion = createFakeDingTalkServer({
      userBody: { unionId: '   ', nick: 'X' },
    });
    const serverBlankUnion = await fakeBlankUnion.serverPromise;
    cleanups.push(() => serverBlankUnion.close());
    const appBlankUnion = await mountApp({
      dingtalkBaseUrl: serverBlankUnion.baseUrl,
    });
    const lBU = await startLogin(appBlankUnion.baseUrl);
    const rBU = await fetch(
      `${appBlankUnion.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lBU.state)}`,
      { redirect: 'manual', headers: { Cookie: lBU.txCookieHeader } },
    );
    expect(rBU.headers.get('location')).toContain('oauth_error=provider_error');

    const fakeBlankNick = createFakeDingTalkServer({
      userBody: { unionId: 'union-alice-1', nick: '   ' },
    });
    const serverBlankNick = await fakeBlankNick.serverPromise;
    cleanups.push(() => serverBlankNick.close());
    const appBlankNick = await mountApp({
      dingtalkBaseUrl: serverBlankNick.baseUrl,
    });
    const lBN = await startLogin(appBlankNick.baseUrl, 'dingtalk', '/ok-nick');
    const rBN = await fetch(
      `${appBlankNick.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lBN.state)}`,
      { redirect: 'manual', headers: { Cookie: lBN.txCookieHeader } },
    );
    expect(rBN.headers.get('location')).toBe('/ok-nick');
    const nickCookie = extractCookiePairs(rBN.headers.getSetCookie())[0];
    expect(
      appBlankNick.runtime.sessionStore.verifyCookieHeader(nickCookie)
        ?.displayName,
    ).toBe('union-alice-1');

    // Whitespace-padded corpId trimmed on allow, and server-side warnings logged for wrong/blank corpId
    const fakePaddedCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok', corpId: ' ding-corp-1 ' },
    });
    const serverPaddedCorp = await fakePaddedCorp.serverPromise;
    cleanups.push(() => serverPaddedCorp.close());
    const appPaddedCorp = await mountApp({
      dingtalkBaseUrl: serverPaddedCorp.baseUrl,
      allowedCorpIds: ['ding-corp-1'],
    });
    const lPC = await startLogin(appPaddedCorp.baseUrl, 'dingtalk', '/ok-corp');
    const rPC = await fetch(
      `${appPaddedCorp.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lPC.state)}`,
      { redirect: 'manual', headers: { Cookie: lPC.txCookieHeader } },
    );
    expect(rPC.headers.get('location')).toBe('/ok-corp');

    const warningsWrong: string[] = [];
    const fakeWrongCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok', corpId: 'ding-other-corp' },
    });
    const serverWrongCorp = await fakeWrongCorp.serverPromise;
    cleanups.push(() => serverWrongCorp.close());
    const appWrongCorp = await mountApp({
      dingtalkBaseUrl: serverWrongCorp.baseUrl,
      allowedCorpIds: ['ding-corp-1'],
      warnings: warningsWrong,
    });
    const lWC = await startLogin(appWrongCorp.baseUrl);
    const rWC = await fetch(
      `${appWrongCorp.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lWC.state)}`,
      { redirect: 'manual', headers: { Cookie: lWC.txCookieHeader } },
    );
    expect(rWC.headers.get('location')).toContain('oauth_error=not_authorized');
    expect(rWC.headers.get('location')).not.toContain('ding-other-corp');
    expect(warningsWrong.some((w) => w.includes('ding-other-corp'))).toBe(true);

    const warningsBlank: string[] = [];
    const fakeBlankCorp = createFakeDingTalkServer({
      tokenBody: { accessToken: 'tok', corpId: '   ' },
    });
    const serverBlankCorp = await fakeBlankCorp.serverPromise;
    cleanups.push(() => serverBlankCorp.close());
    const appBlankCorp = await mountApp({
      dingtalkBaseUrl: serverBlankCorp.baseUrl,
      allowedCorpIds: ['ding-corp-1'],
      warnings: warningsBlank,
    });
    const lBC = await startLogin(appBlankCorp.baseUrl);
    const rBC = await fetch(
      `${appBlankCorp.baseUrl}/auth/oauth/callback/dingtalk?authCode=c&state=${encodeURIComponent(lBC.state)}`,
      { redirect: 'manual', headers: { Cookie: lBC.txCookieHeader } },
    );
    expect(rBC.headers.get('location')).toContain('oauth_error=not_authorized');
    expect(rBC.headers.get('location')).not.toContain('<missing>');
    expect(warningsBlank.some((w) => w.includes('<missing>'))).toBe(true);
  });

  it('selects HTTPS_PROXY for https:// DingTalk apiBaseUrl', async () => {
    const connects: string[] = [];
    const proxyServer = createServer((_req, res) => {
      res.statusCode = 405;
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket) => {
      connects.push(req.url ?? '');
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyAddr = proxyServer.address();
    if (!proxyAddr || typeof proxyAddr === 'string') {
      throw new Error('Failed to bind proxy port');
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          proxyServer.closeAllConnections();
          proxyServer.close((err) => (err ? reject(err) : resolve()));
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
            clientId: 'ding-id',
            clientSecret: 'ding-secret',
            allowedSubjects: ['union-alice-1'],
            apiBaseUrl: 'https://dingtalk-https-proxy.test:8443',
          },
        ],
      },
      {},
    )!;
    const runtime = createRemoteOAuthRuntime({
      config,
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${proxyAddr.port}`,
        NO_PROXY: '',
      },
    });

    await expect(
      runtime.providerClient.exchangeCodeAndVerify({
        provider: config.providers[0]!,
        code: 'https-proxy-code',
        redirectUri: 'https://daemon.example.com/auth/oauth/callback/dingtalk',
        codeVerifier: 'unused',
        expectedNonce: 'unused',
      }),
    ).rejects.toThrow(/DingTalk token exchange/);
    expect(connects).toEqual(['dingtalk-https-proxy.test:8443']);
  });

  it('migrates legacy #21517 persisted sessions across GitHub, OIDC, and DingTalk on upgrade without re-login while still failing closed on config changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-oauth-upgrade-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const stateFilePath = join(dir, 'oauth-sessions.json');

    const threeProviderInput = {
      enabled: true,
      publicOrigin: 'https://daemon.example.com',
      persistSessions: true,
      providers: [
        {
          id: 'github',
          type: 'github' as const,
          clientId: 'gh-client',
          clientSecret: 'gh-secret',
          allowedSubjects: ['123456'],
        },
        {
          id: 'corp',
          type: 'oidc' as const,
          issuer: 'https://idp.example.com',
          clientId: 'oidc-client',
          clientSecret: 'oidc-secret',
          allowedSubjects: ['user-sub-1'],
          allowedEmails: ['alice@example.com'],
        },
        {
          id: 'dingtalk',
          type: 'dingtalk' as const,
          clientId: 'ding-client',
          clientSecret: 'ding-secret',
          allowedSubjects: ['union-alice-1'],
          allowedCorpIds: ['ding-corp-1'],
          corpId: 'ding-corp-1',
        },
      ],
    };

    const config = resolveRemoteOAuthConfig(threeProviderInput, {})!;
    const writer = createRemoteOAuthRuntime({ config, stateFilePath });
    const ghCookie = `__Host-qwen_session=${
      writer.sessionStore.createSession({
        providerId: 'github',
        providerType: 'github',
        subject: '123456',
        displayName: 'alice-gh',
      }).cookieValue
    }`;
    const oidcCookie = `__Host-qwen_session=${
      writer.sessionStore.createSession({
        providerId: 'corp',
        providerType: 'oidc',
        subject: 'user-sub-1',
        displayName: 'Alice Corp',
      }).cookieValue
    }`;
    const dtCookie = `__Host-qwen_session=${
      writer.sessionStore.createSession({
        providerId: 'dingtalk',
        providerType: 'dingtalk',
        subject: 'union-alice-1',
        displayName: 'Alice Ding',
      }).cookieValue
    }`;

    // Rewrite the on-disk fingerprint to match #21517's pre-upgrade format
    // (unsorted DingTalk scopes ["openid","corpid"] and included corpId).
    const legacyFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          publicOrigin: 'https://daemon.example.com',
          providers: [
            {
              id: 'corp',
              type: 'oidc',
              clientId: 'oidc-client',
              issuer: 'https://idp.example.com',
              allowedSubjects: ['user-sub-1'],
              allowedEmails: ['alice@example.com'],
            },
            {
              id: 'dingtalk',
              type: 'dingtalk',
              clientId: 'ding-client',
              authBaseUrl: 'https://login.dingtalk.com',
              apiBaseUrl: 'https://api.dingtalk.com',
              scopes: ['openid', 'corpid'],
              allowedSubjects: ['union-alice-1'],
              allowedCorpIds: ['ding-corp-1'],
              corpId: 'ding-corp-1',
            },
            {
              id: 'github',
              type: 'github',
              clientId: 'gh-client',
              webBaseUrl: 'https://github.com',
              apiBaseUrl: 'https://api.github.com',
              allowedSubjects: ['123456'],
              allowedLogins: [],
            },
          ],
        }),
        'utf8',
      )
      .digest('hex');

    const persistedBefore = JSON.parse(readFileSync(stateFilePath, 'utf8')) as {
      version: number;
      configFingerprint: string;
      sessions: unknown[];
    };
    const canonicalFingerprint = persistedBefore.configFingerprint;
    expect(legacyFingerprint).not.toBe(canonicalFingerprint);
    writeFileSync(
      stateFilePath,
      JSON.stringify({
        ...persistedBefore,
        configFingerprint: legacyFingerprint,
      }),
      { mode: 0o600 },
    );

    // 1) Upgrading with unchanged config preserves all 3 sessions and migrates disk fingerprint in place
    const upgraded = createRemoteOAuthRuntime({ config, stateFilePath });
    expect(upgraded.sessionStore.verifyCookieHeader(ghCookie)).toMatchObject({
      providerType: 'github',
      subject: '123456',
    });
    expect(upgraded.sessionStore.verifyCookieHeader(oidcCookie)).toMatchObject({
      providerType: 'oidc',
      subject: 'user-sub-1',
    });
    expect(upgraded.sessionStore.verifyCookieHeader(dtCookie)).toMatchObject({
      providerType: 'dingtalk',
      subject: 'union-alice-1',
    });
    const persistedAfter = JSON.parse(readFileSync(stateFilePath, 'utf8')) as {
      configFingerprint: string;
    };
    expect(persistedAfter.configFingerprint).toBe(canonicalFingerprint);

    // 2) Upgrading while also changing an allowlist entry still rejects the legacy file (0/3)
    writeFileSync(
      stateFilePath,
      JSON.stringify({
        ...persistedBefore,
        configFingerprint: legacyFingerprint,
      }),
      { mode: 0o600 },
    );
    const tightenedConfig = resolveRemoteOAuthConfig(
      {
        ...threeProviderInput,
        providers: [
          { ...threeProviderInput.providers[0]!, allowedSubjects: ['999999'] },
          threeProviderInput.providers[1]!,
          threeProviderInput.providers[2]!,
        ],
      },
      {},
    )!;
    const tightened = createRemoteOAuthRuntime({
      config: tightenedConfig,
      stateFilePath,
    });
    expect(tightened.sessionStore.verifyCookieHeader(ghCookie)).toBeUndefined();
    expect(
      tightened.sessionStore.verifyCookieHeader(oidcCookie),
    ).toBeUndefined();
    expect(tightened.sessionStore.verifyCookieHeader(dtCookie)).toBeUndefined();
  });
});
