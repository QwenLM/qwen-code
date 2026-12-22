/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  constants as cryptoConstants,
  createPublicKey,
  verify as cryptoVerify,
  type JsonWebKey as NodeJsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { normalizeProxyUrl } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';
import { loadUndici } from '@qwen-code/serve/support/utils/load-undici.js';
import { isLoopbackHostname } from './config.js';
import {
  buildDingTalkAuthorizationUrl,
  exchangeDingTalkCode,
} from './dingtalk.js';
import { buildWeChatAuthorizationUrl, exchangeWeChatCode } from './wechat.js';
import {
  RemoteOAuthFlowError,
  type ResolvedGitHubOAuthProvider,
  type ResolvedOidcOAuthProvider,
  type ResolvedRemoteOAuthProvider,
  type VerifiedOAuthIdentity,
} from './types.js';

export { RemoteOAuthFlowError };

const OUTBOUND_TIMEOUT_MS = 10_000;
const MAX_OUTBOUND_RESPONSE_BYTES = 1024 * 1024;
const DISCOVERY_CACHE_TTL_MS = 15 * 60_000;
const JWKS_CACHE_TTL_MS = 10 * 60_000;
const MIN_JWKS_FORCE_REFRESH_INTERVAL_MS = 30_000;
const MAX_JWKS_KEYS = 64;
const MAX_ID_TOKEN_LENGTH = 16_384;
const JWT_CLOCK_SKEW_SECONDS = 60;

interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

interface JwkEntry extends NodeJsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
  kty?: string;
  crv?: string;
}

interface CachedEntry<T> {
  value: T;
  fetchedAt: number;
  lastForceRefreshAt: number;
  expiresAt: number;
}

type SupportedJwtAlg =
  | 'RS256'
  | 'RS384'
  | 'RS512'
  | 'PS256'
  | 'PS384'
  | 'PS512'
  | 'ES256'
  | 'ES384'
  | 'ES512'
  | 'EdDSA';

interface JwtAlgSpec {
  hash: string | null;
  kty: 'RSA' | 'EC' | 'OKP';
  crv?: readonly string[];
  padding?: number;
  saltLength?: number;
  dsaEncoding?: 'ieee-p1363';
}

const SUPPORTED_JWT_ALGS: Readonly<Record<SupportedJwtAlg, JwtAlgSpec>> = {
  RS256: { hash: 'sha256', kty: 'RSA' },
  RS384: { hash: 'sha384', kty: 'RSA' },
  RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: {
    hash: 'sha256',
    kty: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: 32,
  },
  PS384: {
    hash: 'sha384',
    kty: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: 48,
  },
  PS512: {
    hash: 'sha512',
    kty: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: 64,
  },
  ES256: {
    hash: 'sha256',
    kty: 'EC',
    crv: ['P-256'],
    dsaEncoding: 'ieee-p1363',
  },
  ES384: {
    hash: 'sha384',
    kty: 'EC',
    crv: ['P-384'],
    dsaEncoding: 'ieee-p1363',
  },
  ES512: {
    hash: 'sha512',
    kty: 'EC',
    crv: ['P-521'],
    dsaEncoding: 'ieee-p1363',
  },
  EdDSA: { hash: null, kty: 'OKP', crv: ['Ed25519', 'Ed448'] },
};

function isSupportedJwtAlg(value: unknown): value is SupportedJwtAlg {
  return typeof value === 'string' && Object.hasOwn(SUPPORTED_JWT_ALGS, value);
}

function assertSafeEndpointUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `OIDC discovery document missing ${fieldName}.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `OIDC discovery ${fieldName} is not a valid URL.`,
    );
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))
  ) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `OIDC discovery ${fieldName} must use https://.`,
    );
  }
  return parsed.toString();
}

function decodeBase64UrlJson(
  segment: string,
  label: string,
): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `Malformed base64url in OIDC ID token ${label}.`,
    );
  }
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(segment, 'base64url').toString('utf8'),
    );
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new RemoteOAuthFlowError(
      'provider_error',
      `Invalid JSON in OIDC ID token ${label}.`,
    );
  }
}

export interface RemoteOAuthProviderClientOptions {
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
  env?: Readonly<NodeJS.ProcessEnv>;
}

function readProxyEnv(
  env: Readonly<NodeJS.ProcessEnv>,
  lowerKey: 'http_proxy' | 'https_proxy',
  upperKey: 'HTTP_PROXY' | 'HTTPS_PROXY',
): string | undefined {
  const raw = env[lowerKey] ?? env[upperKey];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function proxyForProtocol(
  env: Readonly<NodeJS.ProcessEnv>,
  protocol: string,
): string | undefined {
  const httpProxy = readProxyEnv(env, 'http_proxy', 'HTTP_PROXY');
  if (protocol === 'http:') {
    return httpProxy;
  }
  if (protocol === 'https:') {
    return readProxyEnv(env, 'https_proxy', 'HTTPS_PROXY') ?? httpProxy;
  }
  return undefined;
}

function requestUrlOf(
  input: Parameters<typeof globalThis.fetch>[0],
): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input);
    if (input instanceof URL) return input;
    if (typeof input === 'object' && input !== null && 'url' in input) {
      const url = (input as { url?: unknown }).url;
      if (typeof url === 'string') return new URL(url);
    }
  } catch {
    // Unparseable inputs fall through to the direct fetch path.
  }
  return undefined;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function isExcludedByNoProxy(url: URL, noProxy: string): boolean {
  const value = noProxy.trim();
  if (value === '') return false;
  if (value === '*') return true;
  const hostname = stripIpv6Brackets(url.hostname.toLowerCase());
  const port = url.port
    ? Number.parseInt(url.port, 10)
    : url.protocol === 'https:'
      ? 443
      : url.protocol === 'http:'
        ? 80
        : 0;
  for (const token of value.split(/[,\s]+/)) {
    if (token === '') continue;
    let hostToken = token;
    let entryPort = 0;
    const bracketed = /^(\[[^\]]+\])(?::(\d+))?$/.exec(token);
    if (bracketed) {
      hostToken = bracketed[1]!;
      entryPort = bracketed[2] ? Number.parseInt(bracketed[2], 10) : 0;
    } else if (token.indexOf(':') === token.lastIndexOf(':')) {
      // Only a plain `host:port` carries a single colon. IPv6 literals have
      // two or more colons and only take a port when bracketed (`[::1]:8443`).
      const match = /^(.+):(\d+)$/.exec(token);
      if (match) {
        hostToken = match[1]!;
        entryPort = Number.parseInt(match[2]!, 10);
      }
    }
    const entryHost = stripIpv6Brackets(hostToken)
      .replace(/^\*?\./, '')
      .toLowerCase();
    if (entryPort && entryPort !== port) continue;
    if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

function createOutboundFetch(
  env: Readonly<NodeJS.ProcessEnv>,
  fetchImpl: typeof globalThis.fetch | undefined,
): typeof globalThis.fetch {
  if (fetchImpl !== undefined) return fetchImpl;
  if (
    readProxyEnv(env, 'http_proxy', 'HTTP_PROXY') === undefined &&
    readProxyEnv(env, 'https_proxy', 'HTTPS_PROXY') === undefined
  ) {
    return globalThis.fetch.bind(globalThis);
  }
  const directFetch = globalThis.fetch.bind(globalThis);
  const noProxy = env['no_proxy'] ?? env['NO_PROXY'] ?? '';
  const dispatchers = new Map<
    string,
    Promise<{
      undici: Awaited<ReturnType<typeof loadUndici>>;
      dispatcher: import('undici').Dispatcher;
    }>
  >();
  const loadProxyDispatcher = (proxyUrl: string) => {
    let pending = dispatchers.get(proxyUrl);
    if (!pending) {
      pending = (async () => {
        const undici = await loadUndici();
        return {
          undici,
          dispatcher: new undici.EnvHttpProxyAgent({
            httpProxy: proxyUrl,
            httpsProxy: '',
            noProxy: '',
          }),
        };
      })();
      dispatchers.set(proxyUrl, pending);
    }
    return pending;
  };
  const proxiedFetch: typeof globalThis.fetch = async (input, init) => {
    const target = requestUrlOf(input);
    if (!target || isExcludedByNoProxy(target, noProxy)) {
      return directFetch(input, init);
    }
    const rawProxy = proxyForProtocol(env, target.protocol);
    if (!rawProxy) {
      return directFetch(input, init);
    }
    // normalizeProxyUrl returns undefined only for empty input, which
    // readProxyEnv already filtered out; SOCKS proxies throw here and surface
    // through #fetchJson's provider_error wrap.
    const proxyUrl = normalizeProxyUrl(rawProxy)!;
    const { undici, dispatcher } = await loadProxyDispatcher(proxyUrl);
    const response = await undici.fetch(
      input as Parameters<typeof undici.fetch>[0],
      { ...init, dispatcher } as Parameters<typeof undici.fetch>[1],
    );
    return response as unknown as Response;
  };
  return proxiedFetch;
}

export class RemoteOAuthProviderClient {
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #discoveryCache = new Map<
    string,
    CachedEntry<OidcDiscoveryDocument>
  >();
  readonly #jwksCache = new Map<string, CachedEntry<JwkEntry[]>>();

  constructor(options: RemoteOAuthProviderClientOptions = {}) {
    this.#fetch = createOutboundFetch(options.env ?? {}, options.fetchImpl);
    this.#now = options.now ?? (() => Date.now());
  }

  async buildAuthorizationUrl(params: {
    provider: ResolvedRemoteOAuthProvider;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    nonce: string;
  }): Promise<string> {
    const { provider, redirectUri, state, codeChallenge, nonce } = params;
    if (provider.type === 'github') {
      const url = new URL(`${provider.webBaseUrl}/login/oauth/authorize`);
      url.searchParams.set('client_id', provider.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', provider.scopes.join(' '));
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    }
    if (provider.type === 'dingtalk') {
      return buildDingTalkAuthorizationUrl({
        provider,
        redirectUri,
        state,
      });
    }
    if (provider.type === 'wechat') {
      return buildWeChatAuthorizationUrl({
        provider,
        redirectUri,
        state,
      });
    }

    const discovery = await this.#getOidcDiscovery(provider);
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', provider.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', provider.scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  async exchangeCodeAndVerify(params: {
    provider: ResolvedRemoteOAuthProvider;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    expectedNonce: string;
  }): Promise<VerifiedOAuthIdentity> {
    if (params.provider.type === 'github') {
      return this.#exchangeGitHub(
        params.provider,
        params.code,
        params.redirectUri,
        params.codeVerifier,
      );
    }
    if (params.provider.type === 'dingtalk') {
      return exchangeDingTalkCode({
        provider: params.provider,
        code: params.code,
        fetchJson: (url, init, label) => this.#fetchJson(url, init, label),
      });
    }
    if (params.provider.type === 'wechat') {
      return exchangeWeChatCode({
        provider: params.provider,
        code: params.code,
        fetchJson: (url, init, label) => this.#fetchJson(url, init, label),
      });
    }
    return this.#exchangeOidc(
      params.provider,
      params.code,
      params.redirectUri,
      params.codeVerifier,
      params.expectedNonce,
    );
  }

  async #exchangeGitHub(
    provider: ResolvedGitHubOAuthProvider,
    code: string,
    redirectUri: string,
    codeVerifier: string,
  ): Promise<VerifiedOAuthIdentity> {
    const body = new URLSearchParams({
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const tokenPayload = await this.#fetchJson(
      `${provider.webBaseUrl}/login/oauth/access_token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'qwen-code-daemon',
        },
        body: body.toString(),
      },
      'GitHub token exchange',
    );

    if (typeof tokenPayload['error'] === 'string') {
      throw new RemoteOAuthFlowError(
        tokenPayload['error'] === 'access_denied'
          ? 'access_denied'
          : 'provider_error',
        `GitHub token exchange failed: ${tokenPayload['error']}`,
      );
    }
    const accessToken = tokenPayload['access_token'];
    if (typeof accessToken !== 'string' || accessToken.trim() === '') {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'GitHub token exchange response did not include an access_token.',
      );
    }

    const userPayload = await this.#fetchJson(
      `${provider.apiBaseUrl}/user`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'qwen-code-daemon',
        },
      },
      'GitHub user profile',
    );

    const rawId = userPayload['id'];
    const subject =
      typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
        ? String(rawId)
        : typeof rawId === 'string' && /^\d+$/.test(rawId)
          ? rawId
          : '';
    const login =
      typeof userPayload['login'] === 'string'
        ? userPayload['login'].trim()
        : '';
    if (!subject || !login) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'GitHub user profile missing required id or login.',
      );
    }

    const allowedById = provider.allowedSubjects.has(subject);
    const allowedByLogin = provider.allowedLogins.has(login.toLowerCase());
    if (!allowedById && !allowedByLogin) {
      throw new RemoteOAuthFlowError(
        'not_authorized',
        `GitHub user ${login} (id=${subject}) is not in the allowlist for provider "${provider.id}".`,
      );
    }

    const displayName =
      typeof userPayload['name'] === 'string' &&
      userPayload['name'].trim() !== ''
        ? `${userPayload['name'].trim()} (@${login})`
        : `@${login}`;
    return {
      providerId: provider.id,
      providerType: 'github',
      subject,
      displayName,
    };
  }

  async #exchangeOidc(
    provider: ResolvedOidcOAuthProvider,
    code: string,
    redirectUri: string,
    codeVerifier: string,
    expectedNonce: string,
  ): Promise<VerifiedOAuthIdentity> {
    const discovery = await this.#getOidcDiscovery(provider);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const tokenPayload = await this.#fetchJson(
      discovery.token_endpoint,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'qwen-code-daemon',
        },
        body: body.toString(),
      },
      'OIDC token exchange',
    );
    if (typeof tokenPayload['error'] === 'string') {
      throw new RemoteOAuthFlowError(
        tokenPayload['error'] === 'access_denied'
          ? 'access_denied'
          : 'provider_error',
        `OIDC token exchange failed: ${tokenPayload['error']}`,
      );
    }

    const idToken = tokenPayload['id_token'];
    if (typeof idToken !== 'string' || idToken.trim() === '') {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC token response missing id_token.',
      );
    }

    const claims = await this.#verifyOidcIdToken({
      provider,
      discovery,
      idToken,
      expectedNonce,
    });

    const subject =
      typeof claims['sub'] === 'string' ? claims['sub'].trim() : '';
    if (!subject) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token missing sub claim.',
      );
    }

    const emailVerifiedClaim = claims['email_verified'];
    const hasEmailVerifiedClaim = emailVerifiedClaim !== undefined;
    let email =
      typeof claims['email'] === 'string' ? claims['email'].trim() : undefined;
    let emailVerified = emailVerifiedClaim === true;
    let displayNameCandidate =
      typeof claims['name'] === 'string' && claims['name'].trim() !== ''
        ? claims['name'].trim()
        : typeof claims['preferred_username'] === 'string' &&
            claims['preferred_username'].trim() !== ''
          ? claims['preferred_username'].trim()
          : undefined;

    // Only consult userinfo when email or email_verified was omitted from the
    // ID token. An explicit `email_verified: false` in the signed ID token is
    // authoritative and must not be overridden by userinfo.
    if (
      provider.allowedEmails.size > 0 &&
      emailVerifiedClaim !== false &&
      (email === undefined || !hasEmailVerifiedClaim) &&
      discovery.userinfo_endpoint &&
      typeof tokenPayload['access_token'] === 'string' &&
      tokenPayload['access_token'].trim() !== ''
    ) {
      const userinfo = await this.#fetchJson(
        discovery.userinfo_endpoint,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${tokenPayload['access_token']}`,
            'User-Agent': 'qwen-code-daemon',
          },
        },
        'OIDC userinfo',
      );
      if (userinfo['sub'] !== subject) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          'OIDC userinfo sub did not match ID token sub.',
        );
      }
      if (typeof userinfo['email'] === 'string' && userinfo['email'].trim()) {
        email = userinfo['email'].trim();
      }
      emailVerified = userinfo['email_verified'] === true;
      if (
        !displayNameCandidate &&
        typeof userinfo['name'] === 'string' &&
        userinfo['name'].trim()
      ) {
        displayNameCandidate = userinfo['name'].trim();
      }
    }

    const allowedBySubject = provider.allowedSubjects.has(subject);
    const allowedByEmail =
      emailVerified &&
      email !== undefined &&
      provider.allowedEmails.has(email.toLowerCase());
    if (!allowedBySubject && !allowedByEmail) {
      throw new RemoteOAuthFlowError(
        'not_authorized',
        `OIDC subject "${subject}" is not authorized for provider "${provider.id}".`,
      );
    }

    const displayName = displayNameCandidate ?? email ?? subject;
    return {
      providerId: provider.id,
      providerType: 'oidc',
      subject,
      displayName,
      ...(email && emailVerified ? { email } : {}),
    };
  }

  async #verifyOidcIdToken(params: {
    provider: ResolvedOidcOAuthProvider;
    discovery: OidcDiscoveryDocument;
    idToken: string;
    expectedNonce: string;
  }): Promise<Record<string, unknown>> {
    if (params.idToken.length > MAX_ID_TOKEN_LENGTH) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token exceeded maximum allowed length.',
      );
    }
    const parts = params.idToken.split('.');
    if (parts.length !== 3) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token must have 3 dot-separated JWT segments.',
      );
    }
    const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
    const header = decodeBase64UrlJson(headerSeg, 'header');
    const claims = decodeBase64UrlJson(payloadSeg, 'payload');

    // RFC 7515 §4.1.11: reject JWTs declaring critical header extensions we do
    // not understand.
    if (header['crit'] !== undefined) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token contains unsupported critical header parameters.',
      );
    }

    if (!isSupportedJwtAlg(header['alg'])) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        `Unsupported or disallowed OIDC ID token alg "${String(header['alg'])}".`,
      );
    }
    const alg: SupportedJwtAlg = header['alg'];
    const spec = SUPPORTED_JWT_ALGS[alg];
    const kid = typeof header['kid'] === 'string' ? header['kid'] : undefined;

    if (!/^[A-Za-z0-9_-]+$/.test(sigSeg)) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'Malformed OIDC ID token signature.',
      );
    }
    const signature = Buffer.from(sigSeg, 'base64url');
    const signingInput = Buffer.from(`${headerSeg}.${payloadSeg}`, 'ascii');

    const verified = await this.#verifyWithJwks({
      jwksUri: params.discovery.jwks_uri,
      alg,
      spec,
      kid,
      signingInput,
      signature,
    });
    if (!verified) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token signature verification failed.',
      );
    }

    if (claims['iss'] !== params.discovery.issuer) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token issuer mismatch.',
      );
    }

    const aud = claims['aud'];
    const audMatches =
      typeof aud === 'string'
        ? aud === params.provider.clientId
        : Array.isArray(aud) &&
          aud.some((entry) => entry === params.provider.clientId);
    if (!audMatches) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token audience mismatch.',
      );
    }
    if (Array.isArray(aud) && aud.length > 1) {
      if (claims['azp'] !== params.provider.clientId) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          'OIDC ID token azp claim must match clientId for multi-audience tokens.',
        );
      }
    } else if (
      claims['azp'] !== undefined &&
      claims['azp'] !== params.provider.clientId
    ) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token azp claim mismatch.',
      );
    }

    const nowSec = Math.floor(this.#now() / 1000);
    const exp = claims['exp'];
    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token missing valid exp claim.',
      );
    }
    if (nowSec > exp + JWT_CLOCK_SKEW_SECONDS) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token expired.',
      );
    }

    const nbf = claims['nbf'];
    if (nbf !== undefined) {
      if (typeof nbf !== 'number' || !Number.isFinite(nbf)) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          'OIDC ID token has invalid nbf claim.',
        );
      }
      if (nowSec + JWT_CLOCK_SKEW_SECONDS < nbf) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          'OIDC ID token not yet valid.',
        );
      }
    }

    if (claims['nonce'] !== params.expectedNonce) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC ID token nonce mismatch.',
      );
    }

    return claims;
  }

  async #verifyWithJwks(params: {
    jwksUri: string;
    alg: SupportedJwtAlg;
    spec: JwtAlgSpec;
    kid: string | undefined;
    signingInput: Buffer;
    signature: Buffer;
  }): Promise<boolean> {
    for (const forceRefresh of [false, true]) {
      const keys = await this.#getJwks(params.jwksUri, forceRefresh);
      const candidates = keys.filter((jwk) => {
        if (jwk.use && jwk.use !== 'sig') return false;
        if (jwk.kty !== params.spec.kty) return false;
        if (
          params.spec.crv !== undefined &&
          (typeof jwk.crv !== 'string' || !params.spec.crv.includes(jwk.crv))
        ) {
          return false;
        }
        if (jwk.alg && jwk.alg !== params.alg) return false;
        if (params.kid !== undefined) return jwk.kid === params.kid;
        return keys.length === 1 || jwk.kid === undefined;
      });
      if (candidates.length === 0) {
        if (!forceRefresh) continue;
        return false;
      }
      for (const jwk of candidates) {
        let publicKey: KeyObject;
        try {
          publicKey = createPublicKey({ key: jwk, format: 'jwk' });
        } catch {
          continue;
        }
        try {
          const ok = cryptoVerify(
            params.spec.hash,
            params.signingInput,
            {
              key: publicKey,
              ...(params.spec.padding !== undefined
                ? {
                    padding: params.spec.padding,
                    saltLength: params.spec.saltLength,
                  }
                : {}),
              ...(params.spec.dsaEncoding !== undefined
                ? { dsaEncoding: params.spec.dsaEncoding }
                : {}),
            },
            params.signature,
          );
          if (ok) return true;
        } catch {
          // Try remaining matching keys if any.
        }
      }
      // Signature mismatch with a present kid does not retry unless refresh
      // wasn't attempted yet (handles in-place key rotation under same kid).
    }
    return false;
  }

  async #getOidcDiscovery(
    provider: ResolvedOidcOAuthProvider,
  ): Promise<OidcDiscoveryDocument> {
    const now = this.#now();
    const cached = this.#discoveryCache.get(provider.issuer);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const discoveryUrl = `${provider.issuer}/.well-known/openid-configuration`;
    const payload = await this.#fetchJson(
      discoveryUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'qwen-code-daemon',
        },
      },
      'OIDC discovery',
    );
    const rawIssuer =
      typeof payload['issuer'] === 'string'
        ? payload['issuer'].replace(/\/+$/, '')
        : '';
    if (rawIssuer !== provider.issuer) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        `OIDC discovery issuer "${String(payload['issuer'])}" does not match configured issuer "${provider.issuer}".`,
      );
    }

    const doc: OidcDiscoveryDocument = {
      issuer: payload['issuer'] as string,
      authorization_endpoint: assertSafeEndpointUrl(
        payload['authorization_endpoint'],
        'authorization_endpoint',
      ),
      token_endpoint: assertSafeEndpointUrl(
        payload['token_endpoint'],
        'token_endpoint',
      ),
      jwks_uri: assertSafeEndpointUrl(payload['jwks_uri'], 'jwks_uri'),
      ...(payload['userinfo_endpoint'] !== undefined
        ? {
            userinfo_endpoint: assertSafeEndpointUrl(
              payload['userinfo_endpoint'],
              'userinfo_endpoint',
            ),
          }
        : {}),
    };
    this.#discoveryCache.set(provider.issuer, {
      value: doc,
      fetchedAt: now,
      lastForceRefreshAt: 0,
      expiresAt: now + DISCOVERY_CACHE_TTL_MS,
    });
    return doc;
  }

  async #getJwks(jwksUri: string, forceRefresh: boolean): Promise<JwkEntry[]> {
    const now = this.#now();
    const cached = this.#jwksCache.get(jwksUri);
    if (
      cached &&
      ((!forceRefresh && cached.expiresAt > now) ||
        (forceRefresh &&
          cached.lastForceRefreshAt > 0 &&
          now - cached.lastForceRefreshAt < MIN_JWKS_FORCE_REFRESH_INTERVAL_MS))
    ) {
      return cached.value;
    }
    const payload = await this.#fetchJson(
      jwksUri,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'qwen-code-daemon',
        },
      },
      'OIDC JWKS',
    );
    if (!Array.isArray(payload['keys'])) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OIDC JWKS response missing keys array.',
      );
    }
    const keys = payload['keys']
      .filter(
        (entry): entry is JwkEntry =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      )
      .slice(0, MAX_JWKS_KEYS);
    this.#jwksCache.set(jwksUri, {
      value: keys,
      fetchedAt: now,
      lastForceRefreshAt: forceRefresh
        ? now
        : (cached?.lastForceRefreshAt ?? 0),
      expiresAt: now + JWKS_CACHE_TTL_MS,
    });
    return keys;
  }

  async #fetchJson(
    url: string,
    init: RequestInit,
    label: string,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OUTBOUND_TIMEOUT_MS);
    try {
      const response = await this.#fetch(url, {
        ...init,
        signal: controller.signal,
        redirect: 'error',
      });
      if (!response.ok) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          `${label} returned HTTP ${response.status}.`,
        );
      }
      const raw = await readBoundedText(response, MAX_OUTBOUND_RESPONSE_BYTES);
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new RemoteOAuthFlowError(
          'provider_error',
          `${label} returned a non-object JSON payload.`,
        );
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof RemoteOAuthFlowError) throw err;
      throw new RemoteOAuthFlowError(
        'provider_error',
        `${label} request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OAuth provider response exceeded maximum size limit.',
      );
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RemoteOAuthFlowError(
        'provider_error',
        'OAuth provider response exceeded maximum size limit.',
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
