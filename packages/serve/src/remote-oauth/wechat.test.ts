/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bearerAuth } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  DEFAULT_WECHAT_API_BASE_URL,
  DEFAULT_WECHAT_AUTH_BASE_URL,
  RemoteOAuthProviderClient,
  createRemoteOAuthRuntime,
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  resolveRemoteOAuthConfig,
  type ResolvedWeChatOAuthProvider,
} from './index.js';
import {
  createFakeWeChatServer,
  extractCookiePairs,
  startServer,
} from './wechat.test-helpers.js';

describe('WeChat remote OAuth config validation', () => {
  it('resolves defaults, clientSecretEnv, custom URLs, and comma/whitespace scopes', () => {
    const basic = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'https://daemon.example.com',
        providers: [
          {
            id: 'wechat',
            type: 'wechat',
            clientId: 'wx1234567890',
            clientSecretEnv: 'WECHAT_SECRET',
            allowedSubjects: ['wx-union-1'],
          },
        ],
      },
      { WECHAT_SECRET: 'wx-secret-env' },
    );
    expect(basic).not.toBeNull();
    const pBasic = basic!.providers[0] as ResolvedWeChatOAuthProvider;
    expect(pBasic.type).toBe('wechat');
    expect(pBasic.label).toBe('WeChat');
    expect(pBasic.clientId).toBe('wx1234567890');
    expect(pBasic.clientSecret).toBe('wx-secret-env');
    expect(pBasic.authBaseUrl).toBe(DEFAULT_WECHAT_AUTH_BASE_URL);
    expect(pBasic.apiBaseUrl).toBe(DEFAULT_WECHAT_API_BASE_URL);
    expect(pBasic.scopes).toEqual(['snsapi_login']);
    expect([...pBasic.allowedSubjects]).toEqual(['wx-union-1']);

    const custom = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'http://127.0.0.1:4170',
        providers: [
          {
            id: 'wechat-custom',
            type: 'wechat',
            label: 'Team WeChat',
            clientId: 'wx-custom',
            clientSecret: 'wx-sec',
            authBaseUrl: 'http://127.0.0.1:18080/',
            apiBaseUrl: 'https://wechat-relay.internal:8443/proxy/',
            scopes: ['custom_a, custom_b', 'snsapi_login custom_a'],
            allowedSubjects: ['wx-union-1', 'wx-union-2'],
          },
        ],
      },
      {},
    );
    const pCustom = custom!.providers[0] as ResolvedWeChatOAuthProvider;
    expect(pCustom.label).toBe('Team WeChat');
    expect(pCustom.authBaseUrl).toBe('http://127.0.0.1:18080');
    expect(pCustom.apiBaseUrl).toBe('https://wechat-relay.internal:8443/proxy');
    expect(pCustom.scopes).toEqual(['snsapi_login', 'custom_a', 'custom_b']);
  });

  it('fails closed on empty allowedSubjects, non-loopback HTTP URLs, invalid scopes, and all foreign fields', () => {
    const base = {
      id: 'wechat',
      type: 'wechat' as const,
      clientId: 'wx-cid',
      clientSecret: 'wx-sec',
      allowedSubjects: ['wx-union-1'],
    };
    const resolveWith = (override: Record<string, unknown>) =>
      resolveRemoteOAuthConfig(
        {
          enabled: true,
          publicOrigin: 'https://daemon.example.com',
          providers: [{ ...base, ...override } as never],
        },
        {},
      );

    expect(() => resolveWith({ allowedSubjects: [] })).toThrow(
      /requires non-empty allowedSubjects/,
    );
    expect(() => resolveWith({ allowedSubjects: undefined })).toThrow(
      /requires non-empty allowedSubjects/,
    );
    expect(() =>
      resolveWith({ authBaseUrl: 'http://open.weixin.qq.com' }),
    ).toThrow(/https:\/\//);
    expect(() =>
      resolveWith({ apiBaseUrl: 'http://api.weixin.qq.com' }),
    ).toThrow(/https:\/\//);
    expect(() => resolveWith({ authBaseUrl: 123 })).toThrow(
      /must be a valid URL/,
    );
    expect(() => resolveWith({ apiBaseUrl: '' })).toThrow(
      /must be a valid URL/,
    );
    expect(() => resolveWith({ scopes: ['snsapi_login\n'] })).toThrow(
      /control characters/,
    );
    expect(() => resolveWith({ scopes: [', ,'] })).toThrow(/valid scope names/);

    const foreignCases: ReadonlyArray<[Record<string, unknown>, RegExp]> = [
      [
        { allowedEmails: ['a@example.com'] },
        /does not support allowedEmails because WeChat does not provide verified email addresses/,
      ],
      [{ allowedEmails: [] }, /does not support allowedEmails/],
      [{ allowedEmails: null }, /does not support allowedEmails/],
      [
        { allowedLogins: ['alice'] },
        /does not support allowedLogins; use immutable unionid values in allowedSubjects/,
      ],
      [{ allowedLogins: false }, /does not support allowedLogins/],
      [{ issuer: 'https://idp.example.com' }, /does not support issuer/],
      [{ issuer: '' }, /does not support issuer/],
      [
        { webBaseUrl: 'https://github.com' },
        /does not support webBaseUrl; use authBaseUrl for wechat providers/,
      ],
      [{ webBaseUrl: 0 }, /does not support webBaseUrl/],
      [{ allowedCorpIds: ['ding-corp-1'] }, /does not support allowedCorpIds/],
      [{ allowedCorpIds: [] }, /does not support allowedCorpIds/],
      [{ corpId: 'ding-corp-1' }, /does not support corpId/],
      [{ corpId: '' }, /does not support corpId/],
    ];
    for (const [override, pattern] of foreignCases) {
      expect(() => resolveWith(override)).toThrow(pattern);
    }
  });
});

describe('WeChat remote OAuth login, callback, redaction, and persistence', () => {
  const tempDirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = 'qwen-oauth-wechat-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeLogger(): {
    logger: DaemonLogger;
    warnings: string[];
  } {
    const warnings: string[] = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn((msg: string) => warnings.push(msg)),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as DaemonLogger;
    return { logger, warnings };
  }

  async function mountApp(options: {
    apiBaseUrl: string;
    authBaseUrl?: string;
    label?: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
    allowedSubjects?: string[];
    persistSessions?: boolean;
    runtimeDir?: string;
    extraProviders?: Array<Record<string, unknown>>;
    fetchImpl?: typeof globalThis.fetch;
    env?: Record<string, string | undefined>;
    daemonLog?: DaemonLogger;
  }) {
    const runtimeDir = options.runtimeDir ?? makeTempDir();
    const app = express();
    app.use(express.json());
    let serverBaseUrl = '';
    const running = await startServer((req, res) => {
      app(req, res);
    });
    servers.push(running);
    serverBaseUrl = running.baseUrl;

    const config = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: serverBaseUrl,
        allowBearer: false,
        persistSessions: options.persistSessions ?? false,
        providers: [
          {
            id: 'wechat',
            type: 'wechat',
            label: options.label,
            clientId: options.clientId ?? 'wx-app-id',
            clientSecret: options.clientSecret ?? 'wx-app-secret',
            authBaseUrl: options.authBaseUrl ?? 'https://open.weixin.qq.com',
            apiBaseUrl: options.apiBaseUrl,
            scopes: options.scopes,
            allowedSubjects: options.allowedSubjects ?? ['wx-union-alice-1'],
          },
          ...((options.extraProviders ?? []) as never[]),
        ],
      },
      {},
    )!;

    const runtime = createRemoteOAuthRuntime({
      config,
      runtimeDir,
      daemonLog: options.daemonLog,
      fetchImpl: options.fetchImpl,
      env: options.env,
    });
    registerRemoteOAuthPreAuthRoutes(app, runtime, {
      daemonLog: options.daemonLog,
    });
    app.use(bearerAuth(runtime.createCredentials(undefined)));
    registerRemoteOAuthSessionRoutes(app, runtime, {
      strictMutationGate: (_req, _res, next) => next(),
    });

    return {
      baseUrl: serverBaseUrl,
      runtime,
      runtimeDir,
      config,
    };
  }

  async function startLogin(
    baseUrl: string,
    providerId = 'wechat',
    returnTo = '/chat',
  ) {
    const res = await fetch(
      `${baseUrl}/auth/oauth/login/${providerId}?returnTo=${encodeURIComponent(returnTo)}`,
      { redirect: 'manual' },
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const authUrl = new URL(location);
    const txCookie = extractCookiePairs(res.headers.getSetCookie()).find((p) =>
      p.startsWith('qwen_oauth_tx='),
    );
    expect(txCookie).toBeDefined();
    return {
      authUrl,
      state: authUrl.searchParams.get('state')!,
      txCookie: txCookie!,
    };
  }

  it('builds WeChat qrconnect URL with hex state and completes full login + session lifecycle', async () => {
    const fake = createFakeWeChatServer();
    const fakeServer = await fake.serverPromise;
    servers.push(fakeServer);

    const mounted = await mountApp({
      apiBaseUrl: fakeServer.baseUrl,
      scopes: ['snsapi_login', 'extra_scope'],
    });

    const configRes = await fetch(`${mounted.baseUrl}/auth/oauth/config`);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      enabled: true,
      allowBearer: false,
      providers: [{ id: 'wechat', type: 'wechat', label: 'WeChat' }],
    });

    const { authUrl, state, txCookie } = await startLogin(
      mounted.baseUrl,
      'wechat',
      '/session/s1',
    );
    expect(authUrl.origin).toBe('https://open.weixin.qq.com');
    expect(authUrl.pathname).toBe('/connect/qrconnect');
    expect(authUrl.hash).toBe('#wechat_redirect');
    expect(authUrl.searchParams.get('appid')).toBe('wx-app-id');
    expect(authUrl.searchParams.get('client_id')).toBeNull();
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      `${mounted.baseUrl}/auth/oauth/callback/wechat`,
    );
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('scope')).toBe('snsapi_login,extra_scope');
    expect(authUrl.searchParams.get('code_challenge')).toBeNull();
    expect(authUrl.searchParams.get('code_challenge_method')).toBeNull();
    expect(authUrl.searchParams.get('nonce')).toBeNull();
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(state.length).toBeLessThanOrEqual(128);

    const cbRes = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/wechat?code=wx-code-42&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { Cookie: txCookie } },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/session/s1');
    const sessionCookie = extractCookiePairs(cbRes.headers.getSetCookie()).find(
      (p) => p.startsWith('qwen_session='),
    );
    expect(sessionCookie).toBeDefined();

    expect(fake.tokenRequests).toEqual([
      {
        accept: 'application/json',
        userAgent: 'qwen-code-daemon',
        query: {
          appid: 'wx-app-id',
          secret: 'wx-app-secret',
          code: 'wx-code-42',
          grant_type: 'authorization_code',
        },
      },
    ]);
    expect(fake.userRequests).toEqual([
      {
        accept: 'application/json',
        userAgent: 'qwen-code-daemon',
        query: {
          access_token: 'wx-access-token-1',
          openid: 'wx-open-alice-1',
          lang: 'zh_CN',
        },
      },
    ]);

    const sessionRes = await fetch(`${mounted.baseUrl}/auth/oauth/session`, {
      headers: { Cookie: sessionCookie! },
    });
    expect(sessionRes.status).toBe(200);
    const body = (await sessionRes.json()) as {
      currentSession: Record<string, unknown>;
    };
    expect(body.currentSession['providerId']).toBe('wechat');
    expect(body.currentSession['providerType']).toBe('wechat');
    expect(body.currentSession['subject']).toBe('wx-union-alice-1');
    expect(body.currentSession['displayName']).toBe('Alice WeChat');
    expect(body.currentSession['email']).toBeUndefined();
  });

  it('supports errcode=0, unionid from either response, and falls back displayName to unionid', async () => {
    const fakeTokenOnlyUnion = createFakeWeChatServer({
      tokenBody: {
        errcode: 0,
        access_token: 'wx-tok-2',
        openid: 'wx-open-2',
        unionid: 'wx-union-alice-1',
      },
      userBody: {
        errcode: 0,
        openid: 'wx-open-2',
        nickname: '   ',
      },
    });
    const server1 = await fakeTokenOnlyUnion.serverPromise;
    servers.push(server1);

    const mounted1 = await mountApp({ apiBaseUrl: server1.baseUrl });
    const l1 = await startLogin(mounted1.baseUrl);
    const cb1 = await fetch(
      `${mounted1.baseUrl}/auth/oauth/callback/wechat?code=c1&state=${encodeURIComponent(l1.state)}`,
      { redirect: 'manual', headers: { Cookie: l1.txCookie } },
    );
    expect(cb1.status).toBe(302);
    expect(cb1.headers.get('location')).toBe('/chat');
    const cookie1 = extractCookiePairs(cb1.headers.getSetCookie()).find((p) =>
      p.startsWith('qwen_session='),
    )!;
    const sess1 = await (
      await fetch(`${mounted1.baseUrl}/auth/oauth/session`, {
        headers: { Cookie: cookie1 },
      })
    ).json();
    expect(sess1.currentSession.displayName).toBe('wx-union-alice-1');

    const fakeUserOnlyUnion = createFakeWeChatServer({
      tokenBody: {
        access_token: 'wx-tok-3',
        openid: 'wx-open-3',
      },
      userBody: {
        openid: 'wx-open-3',
        unionid: 'wx-union-alice-1',
        nickname: 'Bob WX',
      },
    });
    const server2 = await fakeUserOnlyUnion.serverPromise;
    servers.push(server2);

    const mounted2 = await mountApp({ apiBaseUrl: server2.baseUrl });
    const l2 = await startLogin(mounted2.baseUrl);
    const cb2 = await fetch(
      `${mounted2.baseUrl}/auth/oauth/callback/wechat?code=c2&state=${encodeURIComponent(l2.state)}`,
      { redirect: 'manual', headers: { Cookie: l2.txCookie } },
    );
    expect(cb2.status).toBe(302);
    expect(cb2.headers.get('location')).toBe('/chat');
  });

  it('maps missing code on WeChat callback to access_denied while preserving provider_error on other providers and invalid_state without tx', async () => {
    const fake = createFakeWeChatServer();
    const fakeServer = await fake.serverPromise;
    servers.push(fakeServer);

    const mounted = await mountApp({
      apiBaseUrl: fakeServer.baseUrl,
      extraProviders: [
        {
          id: 'github',
          type: 'github',
          clientId: 'gh-cid',
          clientSecret: 'gh-sec',
          allowedSubjects: ['123'],
        },
        {
          id: 'dingtalk',
          type: 'dingtalk',
          clientId: 'dt-cid',
          clientSecret: 'dt-sec',
          allowedSubjects: ['dt-union-1'],
        },
      ],
    });

    // 1) WeChat user decline: valid state + tx cookie, no code -> access_denied
    const wxDecline = await startLogin(mounted.baseUrl, 'wechat');
    const rWxDecline = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/wechat?state=${encodeURIComponent(wxDecline.state)}`,
      { redirect: 'manual', headers: { Cookie: wxDecline.txCookie } },
    );
    expect(rWxDecline.status).toBe(302);
    expect(rWxDecline.headers.get('location')).toContain(
      'oauth_error=access_denied',
    );

    // 2) WeChat ignores DingTalk authCode param -> missing code -> access_denied
    const wxAuthCode = await startLogin(mounted.baseUrl, 'wechat');
    const rWxAuthCode = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/wechat?authCode=not-for-wechat&state=${encodeURIComponent(wxAuthCode.state)}`,
      { redirect: 'manual', headers: { Cookie: wxAuthCode.txCookie } },
    );
    expect(rWxAuthCode.headers.get('location')).toContain(
      'oauth_error=access_denied',
    );

    // 3) Invalid/missing tx cookie without code still collapses to invalid_state
    const rNoTx = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/wechat?state=bogus`,
      { redirect: 'manual' },
    );
    expect(rNoTx.headers.get('location')).toBe('/?oauth_error=invalid_state');

    // 4) Duplicate code on WeChat still fails closed as provider_error
    const wxDup = await startLogin(mounted.baseUrl, 'wechat');
    const rWxDup = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/wechat?code=a&code=b&state=${encodeURIComponent(wxDup.state)}`,
      { redirect: 'manual', headers: { Cookie: wxDup.txCookie } },
    );
    expect(rWxDup.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    // 5) Missing code on GitHub & DingTalk remains provider_error
    const ghMissing = await startLogin(mounted.baseUrl, 'github');
    const rGhMissing = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/github?state=${encodeURIComponent(ghMissing.state)}`,
      { redirect: 'manual', headers: { Cookie: ghMissing.txCookie } },
    );
    expect(rGhMissing.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    const dtMissing = await startLogin(mounted.baseUrl, 'dingtalk');
    const rDtMissing = await fetch(
      `${mounted.baseUrl}/auth/oauth/callback/dingtalk?state=${encodeURIComponent(dtMissing.state)}`,
      { redirect: 'manual', headers: { Cookie: dtMissing.txCookie } },
    );
    expect(rDtMissing.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    expect(fake.tokenRequests).toHaveLength(0);
  });

  it('fails closed on WeChat errcode, snapshot users, identity mismatches, missing unionid, and unlisted unionid', async () => {
    const scenarios: ReadonlyArray<{
      name: string;
      serverOptions: Parameters<typeof createFakeWeChatServer>[0];
      expectedError: string;
      expectUserInfoCalled: boolean;
      expectWarnContains?: string;
      expectLocationNotContains?: string;
    }> = [
      {
        name: 'token HTTP 200 non-zero errcode',
        serverOptions: {
          tokenBody: { errcode: 40029, errmsg: 'invalid code' },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: false,
      },
      {
        name: 'token HTTP 500 rejected',
        serverOptions: { tokenStatus: 500 },
        expectedError: 'provider_error',
        expectUserInfoCalled: false,
      },
      {
        name: 'token malformed blank unionid fails closed',
        serverOptions: {
          tokenBody: {
            access_token: 'wx-tok',
            openid: 'wx-open-alice-1',
            unionid: '   ',
          },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: false,
      },
      {
        name: 'userinfo HTTP 500 rejected',
        serverOptions: { userStatus: 500 },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
      },
      {
        name: 'userinfo snapshot account rejected',
        serverOptions: {
          userBody: {
            openid: 'wx-open-alice-1',
            unionid: 'wx-union-alice-1',
            is_snapshotuser: 1,
            nickname: 'Snapshot',
          },
        },
        expectedError: 'not_authorized',
        expectUserInfoCalled: true,
      },
      {
        name: 'userinfo non-string unionid fails closed',
        serverOptions: {
          tokenBody: {
            access_token: 'wx-tok',
            openid: 'wx-open-alice-1',
          },
          userBody: {
            openid: 'wx-open-alice-1',
            unionid: 123456,
            nickname: 'Bad UnionId',
          },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
        expectWarnContains: 'malformed unionid',
      },
      {
        name: 'token string errcode "0" rejected fail-closed',
        serverOptions: {
          tokenBody: {
            errcode: '0',
            access_token: 'wx-tok',
            openid: 'wx-open-alice-1',
            unionid: 'wx-union-alice-1',
          },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: false,
      },
      {
        name: 'token is_snapshotuser=1 rejected',
        serverOptions: {
          tokenBody: {
            access_token: 'wx-tok',
            openid: 'wx-open-alice-1',
            unionid: 'wx-union-alice-1',
            is_snapshotuser: 1,
          },
        },
        expectedError: 'not_authorized',
        expectUserInfoCalled: false,
      },
      {
        name: 'userinfo HTTP 200 non-zero errcode',
        serverOptions: {
          userBody: { errcode: 40001, errmsg: 'invalid credential' },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
      },
      {
        name: 'userinfo openid mismatch',
        serverOptions: {
          userBody: {
            openid: 'wx-open-DIFFERENT',
            unionid: 'wx-union-alice-1',
            nickname: 'Mismatch',
          },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
      },
      {
        name: 'userinfo unionid mismatch',
        serverOptions: {
          userBody: {
            openid: 'wx-open-alice-1',
            unionid: 'wx-union-DIFFERENT',
            nickname: 'Mismatch',
          },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
      },
      {
        name: 'missing unionid in both responses',
        serverOptions: {
          tokenBody: { access_token: 'wx-tok', openid: 'wx-open-alice-1' },
          userBody: { openid: 'wx-open-alice-1', nickname: 'No UnionId' },
        },
        expectedError: 'provider_error',
        expectUserInfoCalled: true,
      },
      {
        name: 'unlisted unionid denied and logged server-side',
        serverOptions: {
          tokenBody: {
            access_token: 'wx-tok',
            openid: 'wx-open-bob',
            unionid: 'wx-union-bob-unlisted',
          },
          userBody: {
            openid: 'wx-open-bob',
            unionid: 'wx-union-bob-unlisted',
            nickname: 'Bob',
          },
        },
        expectedError: 'not_authorized',
        expectUserInfoCalled: true,
        expectWarnContains: 'unionid=wx-union-bob-unlisted',
        expectLocationNotContains: 'wx-union-bob-unlisted',
      },
    ];

    for (const s of scenarios) {
      const fake = createFakeWeChatServer(s.serverOptions);
      const fakeServer = await fake.serverPromise;
      servers.push(fakeServer);
      const { logger, warnings } = makeLogger();

      const mounted = await mountApp({
        apiBaseUrl: fakeServer.baseUrl,
        daemonLog: logger,
      });
      const login = await startLogin(mounted.baseUrl);
      const cb = await fetch(
        `${mounted.baseUrl}/auth/oauth/callback/wechat?code=code-1&state=${encodeURIComponent(login.state)}`,
        { redirect: 'manual', headers: { Cookie: login.txCookie } },
      );
      expect({ name: s.name, status: cb.status }).toEqual({
        name: s.name,
        status: 302,
      });
      expect(cb.headers.get('location')).toContain(
        `oauth_error=${s.expectedError}`,
      );
      expect(
        extractCookiePairs(cb.headers.getSetCookie()).find((p) =>
          p.startsWith('qwen_session='),
        ),
      ).toBeUndefined();
      expect({
        name: s.name,
        userInfoCalled: fake.userRequests.length > 0,
      }).toEqual({
        name: s.name,
        userInfoCalled: s.expectUserInfoCalled,
      });
      expect(warnings.join('\n')).not.toContain('wx-app-secret');
      if (s.expectWarnContains) {
        expect(warnings.some((w) => w.includes(s.expectWarnContains!))).toBe(
          true,
        );
      }
      if (s.expectLocationNotContains) {
        expect(cb.headers.get('location')).not.toContain(
          s.expectLocationNotContains,
        );
      }
    }
  });

  it('redacts query-string clientSecret and access_token from thrown errors and daemon logs', async () => {
    const secret = 'wx+sec&raw space=123';
    const token = 'wx_tok+special&val=999';
    const { logger, warnings } = makeLogger();

    const leakyTokenFetch: typeof globalThis.fetch = async (input) => {
      throw new Error(`network failure reaching ${String(input)}`);
    };
    const mountedToken = await mountApp({
      apiBaseUrl: 'http://127.0.0.1:19999',
      clientSecret: secret,
      fetchImpl: leakyTokenFetch,
      daemonLog: logger,
    });
    const l1 = await startLogin(mountedToken.baseUrl);
    const r1 = await fetch(
      `${mountedToken.baseUrl}/auth/oauth/callback/wechat?code=c1&state=${encodeURIComponent(l1.state)}`,
      { redirect: 'manual', headers: { Cookie: l1.txCookie } },
    );
    expect(r1.headers.get('location')).toContain('oauth_error=provider_error');
    const tokenWarn = warnings.join('\n');
    expect(tokenWarn).toContain('[REDACTED]');
    expect(tokenWarn).not.toContain(secret);
    expect(tokenWarn).not.toContain(encodeURIComponent(secret));

    warnings.length = 0;
    const leakyUserFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes('/sns/oauth2/access_token')) {
        return new Response(
          JSON.stringify({
            access_token: token,
            openid: 'wx-open-1',
            unionid: 'wx-union-alice-1',
          }),
          { status: 200, headers: { 'Content-Type': 'text/plain' } },
        );
      }
      throw new Error(`proxy timeout for ${url} (raw token=${token})`);
    };
    const mountedUser = await mountApp({
      apiBaseUrl: 'http://127.0.0.1:19999',
      clientSecret: secret,
      fetchImpl: leakyUserFetch,
      daemonLog: logger,
    });
    const l2 = await startLogin(mountedUser.baseUrl);
    const r2 = await fetch(
      `${mountedUser.baseUrl}/auth/oauth/callback/wechat?code=c2&state=${encodeURIComponent(l2.state)}`,
      { redirect: 'manual', headers: { Cookie: l2.txCookie } },
    );
    expect(r2.headers.get('location')).toContain('oauth_error=provider_error');
    const userWarn = warnings.join('\n');
    expect(userWarn).toContain('[REDACTED]');
    expect(userWarn).not.toContain(token);
    expect(userWarn).not.toContain(encodeURIComponent(token));
    expect(userWarn).not.toContain(secret);
  });

  it('persists WeChat sessions across restarts, ignores cosmetic label/scope-order edits, and invalidates on security changes', async () => {
    const fake = createFakeWeChatServer();
    const fakeServer = await fake.serverPromise;
    servers.push(fakeServer);
    const runtimeDir = makeTempDir('qwen-oauth-wechat-persist-');

    const first = await mountApp({
      apiBaseUrl: fakeServer.baseUrl,
      scopes: ['snsapi_login', 'scope_b', 'scope_a'],
      persistSessions: true,
      runtimeDir,
    });
    const login = await startLogin(first.baseUrl);
    const cb = await fetch(
      `${first.baseUrl}/auth/oauth/callback/wechat?code=persist-1&state=${encodeURIComponent(login.state)}`,
      { redirect: 'manual', headers: { Cookie: login.txCookie } },
    );
    const sessionCookie = extractCookiePairs(cb.headers.getSetCookie()).find(
      (p) => p.startsWith('qwen_session='),
    )!;
    expect(sessionCookie).toBeDefined();

    const createRestartRuntime = (override: Record<string, unknown>) =>
      createRemoteOAuthRuntime({
        config: resolveRemoteOAuthConfig(
          {
            enabled: true,
            publicOrigin: first.baseUrl,
            allowBearer: false,
            persistSessions: true,
            providers: [
              {
                id: 'wechat',
                type: 'wechat',
                label: 'WeChat',
                clientId: 'wx-app-id',
                clientSecret: 'wx-app-secret',
                authBaseUrl: 'https://open.weixin.qq.com',
                apiBaseUrl: fakeServer.baseUrl,
                scopes: ['snsapi_login', 'scope_b', 'scope_a'],
                allowedSubjects: ['wx-union-alice-1'],
                ...override,
              } as never,
            ],
          },
          {},
        )!,
        runtimeDir,
      });

    // Same security config with cosmetic label change + reordered scopes -> preserved
    const restoredSame = createRestartRuntime({
      label: 'Renamed WeChat',
      scopes: ['scope_a', 'snsapi_login', 'scope_b'],
    });
    expect(
      restoredSame.sessionStore.verifyCookieHeader(sessionCookie),
    ).toMatchObject({
      providerType: 'wechat',
      subject: 'wx-union-alice-1',
    });

    // Security-relevant mutations invalidate persisted session
    for (const mutation of [
      { clientId: 'wx-app-id-NEW' },
      { allowedSubjects: ['wx-union-alice-1', 'wx-union-other'] },
      { scopes: ['snsapi_login', 'scope_a'] },
      { authBaseUrl: 'https://open-alt.weixin.qq.com' },
      { apiBaseUrl: 'https://api-alt.weixin.qq.com' },
    ]) {
      const invalidated = createRestartRuntime(mutation);
      expect({
        mutation,
        session: invalidated.sessionStore.verifyCookieHeader(sessionCookie),
      }).toEqual({
        mutation,
        session: undefined,
      });
    }
  });

  it('routes WeChat token and userinfo calls through HTTP_PROXY and honors NO_PROXY', async () => {
    const fake = createFakeWeChatServer();
    const fakeServer = await fake.serverPromise;
    servers.push(fakeServer);
    const targetUrl = new URL(fakeServer.baseUrl);

    const connects: string[] = [];
    const tunnels = new Set<net.Socket>();
    const proxyServer = createServer((_req, res) => {
      res.statusCode = 405;
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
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
    await new Promise<void>((resolve) =>
      proxyServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    servers.push({
      close: () =>
        new Promise<void>((resolve, reject) => {
          for (const sock of tunnels) sock.destroy();
          proxyServer.closeAllConnections();
          proxyServer.close((err) => (err ? reject(err) : resolve()));
        }),
    });

    const provider = resolveRemoteOAuthConfig(
      {
        enabled: true,
        publicOrigin: 'http://127.0.0.1:4170',
        providers: [
          {
            id: 'wechat',
            type: 'wechat',
            clientId: 'wx-proxy-cid',
            clientSecret: 'wx-proxy-sec',
            apiBaseUrl: fakeServer.baseUrl,
            allowedSubjects: ['wx-union-alice-1'],
          },
        ],
      },
      {},
    )!.providers[0]!;

    const client = new RemoteOAuthProviderClient({
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '' },
    });
    const identity = await client.exchangeCodeAndVerify({
      provider,
      code: 'proxy-code',
      redirectUri: 'http://127.0.0.1:4170/auth/oauth/callback/wechat',
      codeVerifier: 'unused',
      expectedNonce: 'unused',
    });

    expect(identity).toEqual({
      providerId: 'wechat',
      providerType: 'wechat',
      subject: 'wx-union-alice-1',
      displayName: 'Alice WeChat',
    });
    expect(connects).toContain(`${targetUrl.hostname}:${targetUrl.port}`);
    const connectsBeforeBypass = connects.length;

    const bypassedClient = new RemoteOAuthProviderClient({
      env: {
        HTTP_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: targetUrl.hostname,
      },
    });
    const bypassed = await bypassedClient.exchangeCodeAndVerify({
      provider,
      code: 'direct-code',
      redirectUri: 'http://127.0.0.1:4170/auth/oauth/callback/wechat',
      codeVerifier: 'unused',
      expectedNonce: 'unused',
    });
    expect(bypassed.subject).toBe('wx-union-alice-1');
    expect(connects.length).toBe(connectsBeforeBypass);
  });
});
