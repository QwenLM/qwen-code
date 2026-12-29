/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createHash,
  createSign,
  generateKeyPairSync,
  type JsonWebKey,
} from 'node:crypto';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bearerAuth,
  createMutationGate,
  denyBrowserOriginCors,
} from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import {
  listenerIdentityOf,
  tagListener,
} from '../local-control/listener-identity.js';
import { installRemoteSelfOriginMiddleware } from '../server/self-origin.js';
import { resolveRemoteOAuthConfig } from './config.js';
import {
  createRemoteOAuthRuntime,
  registerRemoteOAuthPreAuthRoutes,
  registerRemoteOAuthSessionRoutes,
  type RemoteOAuthRuntime,
} from './routes.js';

interface RunningServer {
  server: Server;
  origin: string;
  close(): Promise<void>;
}

const activeServers: RunningServer[] = [];

async function listenServer(
  handler: http.RequestListener,
): Promise<RunningServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const entry: RunningServer = {
    server,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
  activeServers.push(entry);
  return entry;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

function extractCookiePairs(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  const headers = res.headers.getSetCookie?.() ?? [];
  for (const header of headers) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
  return map;
}

function buildRs256Jwt(
  privateKeyPem: string,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  const sig = signer.sign(privateKeyPem).toString('base64url');
  return `${h}.${p}.${sig}`;
}

async function createFakeOAuthEcosystem() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const pubJwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const privatePem = privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }) as string;

  let githubUser = { id: 424242, login: 'alice', name: 'Alice Dev' };
  let lastGitHubCodeVerifier: string | undefined;
  let lastOidcCodeVerifier: string | undefined;
  let oidcClaimsOverride: Record<string, unknown> = {};
  let oidcHeaderOverride: Record<string, unknown> = {};
  let oidcTamperSig = false;
  let oidcAlgOverride: string | undefined;

  const idpApp = express();
  idpApp.use(express.urlencoded({ extended: false }));

  idpApp.post('/login/oauth/access_token', (req, res) => {
    lastGitHubCodeVerifier = String(req.body['code_verifier'] ?? '');
    res.json({ access_token: 'gho_test_access_token', token_type: 'bearer' });
  });
  idpApp.get('/user', (req, res) => {
    if (req.headers.authorization !== 'Bearer gho_test_access_token') {
      res.status(401).json({ message: 'bad token' });
      return;
    }
    res.json(githubUser);
  });

  let idpOrigin = '';
  idpApp.get('/.well-known/openid-configuration', (_req, res) => {
    res.json({
      issuer: idpOrigin,
      authorization_endpoint: `${idpOrigin}/oidc/authorize`,
      token_endpoint: `${idpOrigin}/oidc/token`,
      jwks_uri: `${idpOrigin}/oidc/jwks`,
      userinfo_endpoint: `${idpOrigin}/oidc/userinfo`,
    });
  });
  idpApp.get('/oidc/jwks', (_req, res) => {
    res.json({
      keys: [{ ...pubJwk, kid: 'key-1', use: 'sig', alg: 'RS256' }],
    });
  });
  idpApp.post('/oidc/token', (req, res) => {
    lastOidcCodeVerifier = String(req.body['code_verifier'] ?? '');
    const code = String(req.body['code'] ?? '');
    // Encode the expected nonce inside the test code for round-trip verification.
    const nonce = code.startsWith('nonce:') ? code.slice(6) : 'wrong-nonce';
    const nowSec = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: idpOrigin,
      sub: 'oidc-user-1',
      aud: 'oidc-client',
      exp: nowSec + 300,
      iat: nowSec,
      nonce,
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice OIDC',
      ...oidcClaimsOverride,
    };
    let idToken = buildRs256Jwt(
      privatePem,
      {
        alg: oidcAlgOverride ?? 'RS256',
        typ: 'JWT',
        kid: 'key-1',
        ...oidcHeaderOverride,
      },
      claims,
    );
    if (oidcTamperSig) {
      const parts = idToken.split('.');
      idToken = `${parts[0]}.${parts[1]}.AAAA${parts[2]!.slice(4)}`;
    }
    res.json({
      access_token: 'oidc-access-token',
      token_type: 'Bearer',
      id_token: idToken,
    });
  });
  idpApp.get('/oidc/userinfo', (_req, res) => {
    res.json({
      sub: 'oidc-user-1',
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice UserInfo',
    });
  });

  const idpServer = await listenServer(idpApp);
  idpOrigin = idpServer.origin;

  return {
    idpOrigin,
    setGitHubUser: (next: { id: number; login: string; name: string }) => {
      githubUser = next;
    },
    getLastGitHubCodeVerifier: () => lastGitHubCodeVerifier,
    getLastOidcCodeVerifier: () => lastOidcCodeVerifier,
    setOidcClaims: (override: Record<string, unknown>) => {
      oidcClaimsOverride = override;
    },
    setOidcHeader: (override: Record<string, unknown>) => {
      oidcHeaderOverride = override;
    },
    setOidcTamperSig: (value: boolean) => {
      oidcTamperSig = value;
    },
    setOidcAlgOverride: (alg: string | undefined) => {
      oidcAlgOverride = alg;
    },
  };
}

async function mountTestDaemon(params: {
  idpOrigin: string;
  token?: string;
  allowBearer?: boolean;
  publicOriginOverride?: string;
  listenerKind?: 'primary' | 'remote-access';
  oidcAllowedSubjects?: string[];
  oidcAllowedEmails?: string[];
  bind?: string;
}) {
  const app = express();
  app.use(express.json());

  const server = http.createServer(app);
  if (params.listenerKind === 'remote-access') {
    tagListener(server, { kind: 'remote-access' });
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const daemonOrigin = `http://127.0.0.1:${port}`;
  activeServers.push({
    server,
    origin: daemonOrigin,
    close: () => new Promise<void>((r) => server.close(() => r())),
  });

  const publicOrigin = params.publicOriginOverride ?? daemonOrigin;
  const config = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin,
    allowBearer: params.allowBearer ?? true,
    persistSessions: false,
    providers: [
      {
        id: 'github',
        type: 'github',
        label: 'GitHub',
        clientId: 'gh-client',
        clientSecret: 'gh-secret',
        webBaseUrl: params.idpOrigin,
        apiBaseUrl: params.idpOrigin,
        allowedSubjects: ['424242'],
      },
      {
        id: 'corp',
        type: 'oidc',
        label: 'Corp SSO',
        issuer: params.idpOrigin,
        clientId: 'oidc-client',
        clientSecret: 'oidc-secret',
        allowedSubjects: params.oidcAllowedSubjects ?? ['oidc-user-1'],
        allowedEmails: params.oidcAllowedEmails,
      },
    ],
  })!;

  const warnLogs: string[] = [];
  const runtime: RemoteOAuthRuntime = createRemoteOAuthRuntime({
    config,
    daemonLog: {
      warn: (msg: string) => warnLogs.push(msg),
    } as never,
  });

  const credentials = new CredentialStore(params.token, runtime.authenticator);
  const authenticate = bearerAuth(credentials);
  const mutate = createMutationGate({
    tokenConfigured: true,
    requireAuth: true,
    trustedLoopbackMode: false,
  });

  installRemoteSelfOriginMiddleware(app, params.bind ?? '0.0.0.0', credentials);
  app.use(denyBrowserOriginCors);
  registerRemoteOAuthPreAuthRoutes(app, runtime, {
    daemonLog: {
      warn: (msg: string) => warnLogs.push(msg),
    } as never,
  });
  app.use(authenticate);
  registerRemoteOAuthSessionRoutes(app, runtime, {
    strictMutationGate: mutate({ strict: true }),
  });

  app.get('/protected', (req, res) => {
    res.json({ ok: true, listener: listenerIdentityOf(req).kind });
  });
  app.post('/protected-mutation', mutate({ strict: true }), (_req, res) => {
    res.json({ mutated: true });
  });

  return { daemonOrigin, publicOrigin, runtime, credentials, warnLogs };
}

describe('remote OAuth end-to-end HTTP flows and security guards', () => {
  it('completes GitHub OAuth with PKCE, issues HttpOnly session cookie, enforces CSRF, and revokes on logout', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      token: 'static-bearer-token',
      allowBearer: true,
    });

    // 1. Public discovery leaks no secrets or allowlists.
    const cfgRes = await fetch(`${daemon.daemonOrigin}/auth/oauth/config`);
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as {
      enabled: boolean;
      allowBearer: boolean;
      providers: Array<Record<string, unknown>>;
    };
    expect(cfgBody.enabled).toBe(true);
    expect(cfgBody.allowBearer).toBe(true);
    expect(cfgBody.providers).toEqual([
      { id: 'github', type: 'github', label: 'GitHub' },
      { id: 'corp', type: 'oidc', label: 'Corp SSO' },
    ]);

    // 2. Initiate login -> 302 to GitHub with PKCE S256 + state + tx cookie.
    const loginRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/login/github?returnTo=%2Fchat%3Ftab%3D1`,
      { redirect: 'manual' },
    );
    expect(loginRes.status).toBe(302);
    const authorizeUrl = new URL(loginRes.headers.get('location')!);
    expect(authorizeUrl.origin).toBe(idp.idpOrigin);
    expect(authorizeUrl.pathname).toBe('/login/oauth/authorize');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(
      `${daemon.publicOrigin}/auth/oauth/callback/github`,
    );
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authorizeUrl.searchParams.get('state')!;
    const challenge = authorizeUrl.searchParams.get('code_challenge')!;
    const txCookies = extractCookiePairs(loginRes);
    const txCookie = txCookies.get('qwen_oauth_tx');
    expect(txCookie).toBeTruthy();

    // 3. Callback exchanges code + PKCE verifier even when the browser attaches
    // `Origin: null` after a cross-origin POST->302 redirect from the IdP.
    const cbRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github?code=gh-code-1&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: {
          Cookie: `qwen_oauth_tx=${txCookie}`,
          Origin: 'null',
          'User-Agent': 'MobileSafari/18.0',
        },
      },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/chat?tab=1');
    const verifier = idp.getLastGitHubCodeVerifier()!;
    expect(
      createHash('sha256').update(verifier, 'ascii').digest('base64url'),
    ).toBe(challenge);
    const setCookies = cbRes.headers.getSetCookie();
    expect(
      setCookies.some(
        (c) =>
          c.startsWith('qwen_session=') &&
          c.includes('HttpOnly') &&
          c.includes('SameSite=Lax'),
      ),
    ).toBe(true);
    const sessionCookie = extractCookiePairs(cbRes).get('qwen_session')!;
    expect(sessionCookie.length).toBeGreaterThanOrEqual(32);

    // 4. Replaying the same callback state/code is rejected.
    const replayRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github?code=gh-code-1&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txCookie}` },
      },
    );
    expect(replayRes.status).toBe(302);
    expect(replayRes.headers.get('location')).toContain(
      'oauth_error=invalid_state',
    );

    // 5. Cookie authenticates GET and same-origin POST (strict mutation gate).
    const getRes = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Cookie: `qwen_session=${sessionCookie}` },
    });
    expect(getRes.status).toBe(200);

    const sameOriginPost = await fetch(
      `${daemon.daemonOrigin}/protected-mutation`,
      {
        method: 'POST',
        headers: {
          Cookie: `qwen_session=${sessionCookie}`,
          Origin: daemon.daemonOrigin,
        },
      },
    );
    expect(sameOriginPost.status).toBe(200);
    expect(await sameOriginPost.json()).toEqual({ mutated: true });

    // 6. CSRF defense: Cookie POST without Origin/Sec-Fetch-Site or with evil Origin -> 403!
    const noOriginPost = await fetch(
      `${daemon.daemonOrigin}/protected-mutation`,
      {
        method: 'POST',
        headers: { Cookie: `qwen_session=${sessionCookie}` },
      },
    );
    expect(noOriginPost.status).toBe(403);

    const evilOriginPost = await fetch(
      `${daemon.daemonOrigin}/protected-mutation`,
      {
        method: 'POST',
        headers: {
          Cookie: `qwen_session=${sessionCookie}`,
          Origin: 'https://evil.example',
        },
      },
    );
    expect(evilOriginPost.status).toBe(403);

    // 7. Wrong Authorization header NEVER silently falls back to valid Cookie!
    const wrongBearerWithCookie = await fetch(
      `${daemon.daemonOrigin}/protected`,
      {
        headers: {
          Authorization: 'Bearer wrong-token',
          Cookie: `qwen_session=${sessionCookie}`,
        },
      },
    );
    expect(wrongBearerWithCookie.status).toBe(401);

    // 8. Session inspection reports authenticatedVia: 'oauth' and active session.
    const sessRes = await fetch(`${daemon.daemonOrigin}/auth/oauth/session`, {
      headers: { Cookie: `qwen_session=${sessionCookie}` },
    });
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      authenticatedVia: string;
      currentSession: { subject: string; displayName: string; id: string };
      sessions: Array<{ id: string; current?: boolean }>;
    };
    expect(sessBody.authenticatedVia).toBe('oauth');
    expect(sessBody.currentSession.subject).toBe('424242');
    expect(sessBody.currentSession.displayName).toBe('Alice Dev (@alice)');
    expect(sessBody.sessions).toHaveLength(1);
    expect(sessBody.sessions[0]?.current).toBe(true);

    // 9. Logout revokes cookie immediately.
    const logoutRes = await fetch(`${daemon.daemonOrigin}/auth/oauth/logout`, {
      method: 'POST',
      headers: {
        Cookie: `qwen_session=${sessionCookie}`,
        Origin: daemon.daemonOrigin,
      },
    });
    expect(logoutRes.status).toBe(204);

    const afterLogout = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Cookie: `qwen_session=${sessionCookie}` },
    });
    expect(afterLogout.status).toBe(401);
  });

  it('rejects non-allowlisted GitHub user without setting any session cookie', async () => {
    const idp = await createFakeOAuthEcosystem();
    idp.setGitHubUser({ id: 999999, login: 'mallory', name: 'Mallory' });
    const daemon = await mountTestDaemon({ idpOrigin: idp.idpOrigin });

    const loginRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/login/github`,
      { redirect: 'manual' },
    );
    const state = new URL(loginRes.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const txCookie = extractCookiePairs(loginRes).get('qwen_oauth_tx')!;

    const cbRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github?code=c1&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: {
          Cookie: `qwen_oauth_tx=${txCookie}`,
          Origin: 'https://github.com',
        },
      },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toContain(
      'oauth_error=not_authorized',
    );
    expect(extractCookiePairs(cbRes).get('qwen_session')).toBeUndefined();
    expect(daemon.warnLogs.some((l) => l.includes('not_authorized'))).toBe(
      true,
    );
  });

  it('verifies OIDC Discovery, RS256 JWKS, nonce, and email_verified=true, rejecting forged or unverified tokens', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      oidcAllowedSubjects: [],
      oidcAllowedEmails: ['alice@example.com'],
    });

    const startOidc = async () => {
      const loginRes = await fetch(
        `${daemon.daemonOrigin}/auth/oauth/login/corp`,
        { redirect: 'manual' },
      );
      expect(loginRes.status).toBe(302);
      const authUrl = new URL(loginRes.headers.get('location')!);
      return {
        state: authUrl.searchParams.get('state')!,
        nonce: authUrl.searchParams.get('nonce')!,
        txCookie: extractCookiePairs(loginRes).get('qwen_oauth_tx')!,
      };
    };

    // Valid RS256 + matching nonce + email_verified: true succeeds.
    const txOk = await startOidc();
    const okRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txOk.nonce}`)}&state=${encodeURIComponent(txOk.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txOk.txCookie}` },
      },
    );
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get('location')).toBe('/');
    expect(extractCookiePairs(okRes).get('qwen_session')).toBeTruthy();

    // Tampered signature rejected.
    idp.setOidcTamperSig(true);
    const txTampered = await startOidc();
    const tamperedRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txTampered.nonce}`)}&state=${encodeURIComponent(txTampered.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txTampered.txCookie}` },
      },
    );
    expect(tamperedRes.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    idp.setOidcTamperSig(false);

    // alg: "none" rejected.
    idp.setOidcAlgOverride('none');
    const txNone = await startOidc();
    const noneRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txNone.nonce}`)}&state=${encodeURIComponent(txNone.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txNone.txCookie}` },
      },
    );
    expect(noneRes.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    idp.setOidcAlgOverride(undefined);

    // Wrong nonce rejected.
    const txWrongNonce = await startOidc();
    const wrongNonceRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=nonce:someone-else&state=${encodeURIComponent(txWrongNonce.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txWrongNonce.txCookie}` },
      },
    );
    expect(wrongNonceRes.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );

    // RFC 7515 crit header rejected.
    idp.setOidcHeader({ crit: ['exp'] });
    const txCrit = await startOidc();
    const critRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txCrit.nonce}`)}&state=${encodeURIComponent(txCrit.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txCrit.txCookie}` },
      },
    );
    expect(critRes.headers.get('location')).toContain(
      'oauth_error=provider_error',
    );
    idp.setOidcHeader({});

    // Unverified email rejected even when email matches allowedEmails.
    idp.setOidcClaims({ email_verified: false });
    const txUnverified = await startOidc();
    const unverifiedRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txUnverified.nonce}`)}&state=${encodeURIComponent(txUnverified.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txUnverified.txCookie}` },
      },
    );
    expect(unverifiedRes.headers.get('location')).toContain(
      'oauth_error=not_authorized',
    );

    // Missing email/email_verified may use userinfo (sub matches, verified).
    idp.setOidcClaims({ email: undefined, email_verified: undefined });
    const txUserInfo = await startOidc();
    const userInfoRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txUserInfo.nonce}`)}&state=${encodeURIComponent(txUserInfo.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txUserInfo.txCookie}` },
      },
    );
    expect(userInfoRes.headers.get('location')).toBe('/');
    expect(extractCookiePairs(userInfoRes).get('qwen_session')).toBeTruthy();

    // An explicit email_verified:false without an email claim is still
    // authoritative and must not fall back to userinfo's verified email.
    idp.setOidcClaims({ email: undefined, email_verified: false });
    const txExplicitFalse = await startOidc();
    const explicitFalseRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/corp?code=${encodeURIComponent(`nonce:${txExplicitFalse.nonce}`)}&state=${encodeURIComponent(txExplicitFalse.state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txExplicitFalse.txCookie}` },
      },
    );
    expect(explicitFalseRes.headers.get('location')).toContain(
      'oauth_error=not_authorized',
    );
    expect(
      extractCookiePairs(explicitFalseRes).get('qwen_session'),
    ).toBeUndefined();
  });

  it('respects allowBearer=false by rejecting static bearer tokens while accepting OAuth cookies', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      token: 'static-secret-token',
      allowBearer: false,
    });

    const bearerRes = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Authorization: 'Bearer static-secret-token' },
    });
    expect(bearerRes.status).toBe(401);

    const { cookieValue } = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const cookieRes = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Cookie: `qwen_session=${cookieValue}` },
    });
    expect(cookieRes.status).toBe(200);
  });

  it('keeps the gate closed on an OAuth-only daemon without a static bearer token', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({ idpOrigin: idp.idpOrigin });

    const unauthenticated = await fetch(`${daemon.daemonOrigin}/protected`);
    expect(unauthenticated.status).toBe(401);

    const { cookieValue } = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const authenticated = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Cookie: `qwen_session=${cookieValue}` },
    });
    expect(authenticated.status).toBe(200);
  });

  it('activates same-origin verification for a loopback bind behind a trusted HTTPS origin', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      token: 'static-bearer-token',
      publicOriginOverride: 'https://daemon.example',
      bind: '127.0.0.1',
    });

    const { cookieValue } = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const cookie = `__Host-qwen_session=${cookieValue}`;

    const trusted = await fetch(`${daemon.daemonOrigin}/protected-mutation`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://daemon.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(trusted.status).toBe(200);

    const crossSite = await fetch(`${daemon.daemonOrigin}/protected-mutation`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(crossSite.status).toBe(403);
  });

  it('scopes OAuth routes and cookies strictly to the primary listener', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      listenerKind: 'remote-access',
    });

    const cfgRes = await fetch(`${daemon.daemonOrigin}/auth/oauth/config`);
    expect(await cfgRes.json()).toEqual({
      enabled: false,
      allowBearer: true,
      providers: [],
    });

    const loginRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/login/github`,
      { redirect: 'manual' },
    );
    expect(loginRes.status).toBe(404);

    const { cookieValue } = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const protectedRes = await fetch(`${daemon.daemonOrigin}/protected`, {
      headers: { Cookie: `qwen_session=${cookieValue}` },
    });
    expect(protectedRes.status).toBe(401);
  });

  it('revokes individual sessions and other sessions via strict session management routes', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({
      idpOrigin: idp.idpOrigin,
      token: 'bearer-tok',
      allowBearer: true,
    });

    const s1 = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const s2 = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });
    const s3 = daemon.runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });

    // Delete s2 by public ID while authenticated as s1.
    const delRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/sessions/${s2.session.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: `qwen_session=${s1.cookieValue}`,
          Origin: daemon.daemonOrigin,
        },
      },
    );
    expect(delRes.status).toBe(204);
    expect(
      (
        await fetch(`${daemon.daemonOrigin}/protected`, {
          headers: { Cookie: `qwen_session=${s2.cookieValue}` },
        })
      ).status,
    ).toBe(401);

    // Revoke all other sessions -> s3 invalidated, s1 stays active.
    const revokeOthers = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/sessions/revoke-all`,
      {
        method: 'POST',
        headers: {
          Cookie: `qwen_session=${s1.cookieValue}`,
          Origin: daemon.daemonOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCurrent: false }),
      },
    );
    expect(revokeOthers.status).toBe(200);
    expect(await revokeOthers.json()).toEqual({ revoked: 1 });
    expect(
      (
        await fetch(`${daemon.daemonOrigin}/protected`, {
          headers: { Cookie: `qwen_session=${s3.cookieValue}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${daemon.daemonOrigin}/protected`, {
          headers: { Cookie: `qwen_session=${s1.cookieValue}` },
        })
      ).status,
    ).toBe(200);

    expect(vi.isMockFunction(fetch)).toBe(false);
  });

  it('admits OAuth browser requests from publicOrigin when --allow-origin omits it', async () => {
    const app = express();
    app.use(express.json());
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const daemonOrigin = `http://127.0.0.1:${port}`;
    activeServers.push({
      server,
      origin: daemonOrigin,
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    });
    const config = resolveRemoteOAuthConfig({
      enabled: true,
      publicOrigin: 'https://qwen.example.com',
      allowBearer: false,
      persistSessions: false,
      providers: [
        {
          id: 'github',
          type: 'github',
          clientId: 'gh-client',
          clientSecret: 'gh-secret',
          allowedSubjects: ['424242'],
        },
      ],
    })!;
    const runtime = createRemoteOAuthRuntime({ config });
    const credentials = new CredentialStore(undefined, runtime.authenticator);
    installRemoteSelfOriginMiddleware(app, '127.0.0.1', credentials);
    app.use(denyBrowserOriginCors);
    app.use(bearerAuth(credentials));
    app.get('/protected', (_req, res) => {
      res.json({ ok: true });
    });
    const { cookieValue } = runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '424242',
      displayName: '@alice',
    });

    const res = await fetch(`${daemonOrigin}/protected`, {
      headers: {
        Cookie: `__Host-qwen_session=${cookieValue}`,
        Origin: 'https://qwen.example.com',
      },
    });
    expect(res.status).toBe(200);
  });

  it('rejects spoofed error without valid tx cookie and blocks cross-origin callback path traversal', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({ idpOrigin: idp.idpOrigin });

    // Unverified query error=access_denied without tx cookie must collapse to invalid_state.
    const spoofed = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github?error=access_denied&state=bogus`,
      { redirect: 'manual' },
    );
    expect(spoofed.status).toBe(302);
    expect(spoofed.headers.get('location')).toBe('/?oauth_error=invalid_state');

    // Non-callback nested path with evil Origin MUST NOT bypass CORS origin wall.
    const nestedEvil = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github/extra`,
      {
        redirect: 'manual',
        headers: { Origin: 'https://evil.example' },
      },
    );
    expect(nestedEvil.status).toBe(403);
  });

  it('rejects duplicate code query parameters on GitHub callback before contacting token endpoint', async () => {
    const idp = await createFakeOAuthEcosystem();
    const daemon = await mountTestDaemon({ idpOrigin: idp.idpOrigin });

    const loginRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/login/github`,
      { redirect: 'manual' },
    );
    const state = new URL(loginRes.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const txCookie = extractCookiePairs(loginRes).get('qwen_oauth_tx')!;
    expect(txCookie).toBeTruthy();

    const dupRes = await fetch(
      `${daemon.daemonOrigin}/auth/oauth/callback/github?code=first&code=second&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: { Cookie: `qwen_oauth_tx=${txCookie}` },
      },
    );
    expect(dupRes.status).toBe(302);
    expect(dupRes.headers.get('location')).toBe('/?oauth_error=provider_error');
    expect(idp.getLastGitHubCodeVerifier()).toBeUndefined();
  });
});
