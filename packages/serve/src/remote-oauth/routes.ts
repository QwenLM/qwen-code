/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { sanitizeForStderr } from '../auth/device-flow.js';
import {
  CredentialStore,
  type BrowserSessionAuthenticator,
  type ListenerScopedCredentials,
} from '../local-control/credentials.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { hasUnparsedBody } from '../server/request-helpers.js';
import {
  OAUTH_ALERT_PROBE_WINDOW_MS,
  OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
  OAuthAlertMonitor,
} from './alert-monitor.js';
import {
  OAUTH_CALLBACK_PREFIX,
  OAUTH_CONFIG_PATH,
  OAUTH_LOGIN_PREFIX,
  getRequestOAuthSession,
  isRemoteOAuthPreAuthPath,
  parseCookieHeader,
  serializeCookie,
  sessionCookieName,
  txCookieName,
} from './csrf.js';
import {
  RemoteOAuthFlowError,
  RemoteOAuthProviderClient,
} from './providers.js';
import { RemoteOAuthSessionStore, sanitizeReturnTo } from './session-store.js';
import {
  isOAuthAlertCode,
  type OAuthAlertCode,
  type PublicOAuthConfigResponse,
  type RemoteOAuthErrorCode,
  type ResolvedRemoteOAuthConfig,
  type ResolvedRemoteOAuthProvider,
} from './types.js';

export {
  OAUTH_CALLBACK_PREFIX,
  OAUTH_CONFIG_PATH,
  OAUTH_LOGIN_PREFIX,
  isRemoteOAuthPreAuthPath,
};
export const OAUTH_SESSION_PATH = '/auth/oauth/session';
export const OAUTH_LOGOUT_PATH = '/auth/oauth/logout';
export const OAUTH_SESSIONS_PREFIX = '/auth/oauth/sessions';
export const OAUTH_ALERTS_ACK_PATH = '/auth/oauth/alerts/ack';

export interface RemoteOAuthRuntime {
  readonly config: ResolvedRemoteOAuthConfig;
  readonly sessionStore: RemoteOAuthSessionStore;
  readonly providerClient: RemoteOAuthProviderClient;
  readonly alertMonitor: OAuthAlertMonitor;
  readonly authenticator: BrowserSessionAuthenticator;
  publicConfig(): PublicOAuthConfigResponse;
  startupBanner(): string;
  createCredentials(token: string | undefined): ListenerScopedCredentials;
  registerPreAuthRoutes(
    app: Application,
    options?: {
      rateLimiter?: RateLimiterInstance;
      daemonLog?: DaemonLogger;
    },
  ): void;
}

export interface CreateRemoteOAuthRuntimeOptions {
  config: ResolvedRemoteOAuthConfig;
  runtimeDir?: string;
  stateFilePath?: string;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
  env?: Readonly<NodeJS.ProcessEnv>;
  daemonLog?: DaemonLogger;
}

function computeOAuthConfigFingerprint(
  config: ResolvedRemoteOAuthConfig,
  options?: { legacyDingTalkFingerprint?: boolean },
): string {
  const legacyDingTalk = options?.legacyDingTalkFingerprint === true;
  const providers = config.providers
    .map((provider) => {
      if (provider.type === 'github') {
        return {
          id: provider.id,
          type: provider.type,
          clientId: provider.clientId,
          webBaseUrl: provider.webBaseUrl,
          apiBaseUrl: provider.apiBaseUrl,
          allowedSubjects: [...provider.allowedSubjects].sort(),
          allowedLogins: [...provider.allowedLogins].sort(),
        };
      }
      if (provider.type === 'dingtalk') {
        return {
          id: provider.id,
          type: provider.type,
          clientId: provider.clientId,
          authBaseUrl: provider.authBaseUrl,
          apiBaseUrl: provider.apiBaseUrl,
          scopes: legacyDingTalk
            ? [...provider.scopes]
            : [...provider.scopes].sort(),
          allowedSubjects: [...provider.allowedSubjects].sort(),
          allowedCorpIds: [...provider.allowedCorpIds].sort(),
          ...(legacyDingTalk && provider.corpId !== undefined
            ? { corpId: provider.corpId }
            : {}),
        };
      }
      if (provider.type === 'wechat') {
        return {
          id: provider.id,
          type: provider.type,
          clientId: provider.clientId,
          authBaseUrl: provider.authBaseUrl,
          apiBaseUrl: provider.apiBaseUrl,
          scopes: [...provider.scopes].sort(),
          allowedSubjects: [...provider.allowedSubjects].sort(),
        };
      }
      return {
        id: provider.id,
        type: provider.type,
        clientId: provider.clientId,
        issuer: provider.issuer,
        allowedSubjects: [...provider.allowedSubjects].sort(),
        allowedEmails: [...provider.allowedEmails].sort(),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash('sha256')
    .update(
      JSON.stringify({
        publicOrigin: config.publicOrigin,
        providers,
      }),
      'utf8',
    )
    .digest('hex');
}

function readSingleQueryParam(
  value: unknown,
): { ok: true; value: string } | { ok: false } {
  if (value === undefined) return { ok: true, value: '' };
  if (typeof value === 'string') return { ok: true, value };
  return { ok: false };
}

function mapCallbackError(
  provider: ResolvedRemoteOAuthProvider,
  rawError: string,
): RemoteOAuthErrorCode {
  if (
    rawError === 'access_denied' ||
    (provider.type === 'dingtalk' && rawError === 'deny')
  ) {
    return 'access_denied';
  }
  return 'provider_error';
}

const MAX_LOGGED_OAUTH_ERROR_LENGTH = 200;

// Provider error parameters and thrown provider messages can contain caller
// controlled control characters or Unicode line/bidi controls; reuse the
// package's shared stderr sanitizer classification, collapse scrubbed runs to
// spaces, and keep each log record on a single bounded line.
function sanitizeLoggedOAuthError(value: string): string {
  const scrubbed = sanitizeForStderr(value);
  let sanitized = '';
  for (let i = 0; i < value.length; i += 1) {
    if (scrubbed[i] !== value[i]) {
      if (!sanitized.endsWith(' ')) {
        sanitized += ' ';
      }
    } else {
      sanitized += value[i];
    }
  }
  sanitized = sanitized.trim();
  if (sanitized.length === 0) return '(empty)';
  return sanitized.length > MAX_LOGGED_OAUTH_ERROR_LENGTH
    ? `${sanitized.slice(0, MAX_LOGGED_OAUTH_ERROR_LENGTH)}…`
    : sanitized;
}

function extractCallbackCode(
  provider: ResolvedRemoteOAuthProvider,
  query: Request['query'],
): { ok: true; code: string } | { ok: false; reason: string } {
  const codeParam = readSingleQueryParam(query['code']);
  if (!codeParam.ok) {
    return { ok: false, reason: 'duplicate code query parameter' };
  }
  const codeValue = codeParam.value.trim();
  if (provider.type !== 'dingtalk') {
    return { ok: true, code: codeValue };
  }
  const authCodeParam = readSingleQueryParam(query['authCode']);
  if (!authCodeParam.ok) {
    return { ok: false, reason: 'duplicate authCode query parameter' };
  }
  const authCodeValue = authCodeParam.value.trim();
  if (authCodeValue && codeValue && authCodeValue !== codeValue) {
    return { ok: false, reason: 'conflicting authCode and code parameters' };
  }
  return { ok: true, code: authCodeValue || codeValue };
}

export function createRemoteOAuthRuntime(
  options: CreateRemoteOAuthRuntimeOptions,
): RemoteOAuthRuntime {
  const stateFilePath =
    options.stateFilePath ??
    (options.config.persistSessions && options.runtimeDir
      ? join(options.runtimeDir, 'daemon', 'oauth-sessions.json')
      : undefined);

  const configFingerprint = computeOAuthConfigFingerprint(options.config);
  const hasDingTalk = options.config.providers.some(
    (provider) => provider.type === 'dingtalk',
  );
  const legacyFingerprint = hasDingTalk
    ? computeOAuthConfigFingerprint(options.config, {
        legacyDingTalkFingerprint: true,
      })
    : undefined;
  const legacyConfigFingerprints =
    legacyFingerprint !== undefined && legacyFingerprint !== configFingerprint
      ? [legacyFingerprint]
      : undefined;

  const alertMonitor = new OAuthAlertMonitor({
    knownProviderIds: new Set(options.config.providersById.keys()),
    now: options.now,
  });

  const sessionStore = new RemoteOAuthSessionStore({
    secureCookies: options.config.secureCookies,
    sessionTtlMs: options.config.sessionTtlMs,
    sessionIdleTtlMs: options.config.sessionIdleTtlMs,
    maxSessions: options.config.maxSessions,
    stateFilePath,
    configFingerprint,
    legacyConfigFingerprints,
    now: options.now,
    onWarning: (message) => options.daemonLog?.warn?.(message),
    onSessionEvicted: (evicted) => {
      alertMonitor.recordSessionEvicted(evicted.providerId);
      options.daemonLog?.warn?.(
        'OAuth session evicted due to maxSessions cap',
        {
          event: 'oauth.session.evicted',
          evictedSessionId: evicted.id,
          providerId: evicted.providerId,
          maxSessions: options.config.maxSessions,
        },
      );
    },
    onRevokeListenerError: (sessionId, providerId, _error, eviction) => {
      if (!eviction) {
        alertMonitor.recordSessionEvicted(providerId);
      }
      options.daemonLog?.warn?.(
        'OAuth session revocation disconnect listener failed',
        {
          event: 'oauth.session.revoke_disconnect_failed',
          sessionId,
          ...(providerId ? { providerId } : {}),
        },
      );
    },
  });

  const providerClient = new RemoteOAuthProviderClient({
    fetchImpl: options.fetchImpl,
    now: options.now,
    env: options.env,
  });

  const authenticator: BrowserSessionAuthenticator = {
    allowBearer: options.config.allowBearer,
    trustedBrowserOrigin: options.config.publicOrigin,
    verifyCookieHeader: (cookieHeader) =>
      sessionStore.verifyCookieHeader(cookieHeader),
    registerSessionConnection: (sessionId, onRevoke) =>
      sessionStore.registerSessionConnection(sessionId, onRevoke),
    recordAuthRejection: () => {
      const count = alertMonitor.recordAuthRejection();
      if (count === OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD) {
        options.daemonLog?.warn?.('Primary HTTP/WS auth rejection spike', {
          event: 'oauth.probe_spike',
          count,
          windowMs: OAUTH_ALERT_PROBE_WINDOW_MS,
        });
      }
    },
  };

  const runtime: RemoteOAuthRuntime = {
    config: options.config,
    sessionStore,
    providerClient,
    alertMonitor,
    authenticator,
    publicConfig: () => ({
      enabled: true,
      allowBearer: options.config.allowBearer,
      providers: options.config.providers.map((provider) => ({
        id: provider.id,
        type: provider.type,
        label: provider.label,
      })),
    }),
    startupBanner: () => {
      const summary = options.config.providers
        .map((p) => `${p.id}(${p.type})`)
        .join(', ');
      return `qwen serve: remote OAuth login enabled (${options.config.publicOrigin}, providers=${summary}, allowBearer=${options.config.allowBearer}).`;
    },
    createCredentials: (token) => new CredentialStore(token, authenticator),
    registerPreAuthRoutes: (app, routeOptions) => {
      registerRemoteOAuthPreAuthRoutes(app, runtime, routeOptions);
    },
  };
  return runtime;
}

function redirectWithError(
  res: Response,
  code: RemoteOAuthErrorCode,
  returnTo = '/',
): void {
  const safePath = sanitizeReturnTo(returnTo);
  const url = new URL(safePath, 'https://daemon.invalid');
  url.searchParams.set('oauth_error', code);
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, `${url.pathname}${url.search}${url.hash}`);
}

function appendSetCookie(res: Response, cookie: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', cookie);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookie]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookie]);
  }
}

function clearTxCookie(res: Response, secure: boolean): void {
  appendSetCookie(
    res,
    serializeCookie({
      name: txCookieName(secure),
      value: '',
      secure,
      maxAgeSeconds: 0,
      path: '/',
    }),
  );
}

function clearSessionCookie(res: Response, secure: boolean): void {
  appendSetCookie(
    res,
    serializeCookie({
      name: sessionCookieName(secure),
      value: '',
      secure,
      maxAgeSeconds: 0,
      path: '/',
    }),
  );
}

/**
 * Mount pre-auth OAuth routes before `bearerAuth`.
 * Ownership: process-global, scoped exclusively to the `primary` listener.
 */
export function registerRemoteOAuthPreAuthRoutes(
  app: Application,
  runtime: RemoteOAuthRuntime | undefined,
  options?: {
    rateLimiter?: RateLimiterInstance;
    daemonLog?: DaemonLogger;
  },
): void {
  const rateLimitGuard: RequestHandler =
    options?.rateLimiter?.middleware ?? ((_req, _res, next) => next());

  app.get(OAUTH_CONFIG_PATH, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!runtime || listenerIdentityOf(req).kind !== 'primary') {
      res.status(200).json({
        enabled: false,
        allowBearer: true,
        providers: [],
      } satisfies PublicOAuthConfigResponse);
      return;
    }
    res.status(200).json(runtime.publicConfig());
  });

  if (!runtime) return;

  app.get(
    '/auth/oauth/login/:providerId',
    rateLimitGuard,
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const providerId = String(req.params['providerId'] ?? '');
      const provider = runtime.config.providersById.get(providerId);
      if (!provider) {
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          'OAuth login requested for unknown provider',
          {
            event: 'oauth.login.failed',
            code: 'unknown_provider',
          },
        );
        res.status(404).json({ error: 'Unknown OAuth provider' });
        return;
      }
      const returnTo = sanitizeReturnTo(req.query['returnTo']);
      const tx = runtime.sessionStore.createTransaction(provider.id, returnTo);
      const redirectUri = `${runtime.config.publicOrigin}/auth/oauth/callback/${encodeURIComponent(provider.id)}`;

      try {
        const authorizeUrl = await runtime.providerClient.buildAuthorizationUrl(
          {
            provider,
            redirectUri,
            state: tx.state,
            codeChallenge: tx.codeChallenge,
            nonce: tx.nonce,
          },
        );
        appendSetCookie(
          res,
          serializeCookie({
            name: txCookieName(runtime.config.secureCookies),
            value: tx.txCookieValue,
            secure: runtime.config.secureCookies,
            maxAgeSeconds: tx.maxAgeSeconds,
            path: '/',
          }),
        );
        res.redirect(302, authorizeUrl);
      } catch (err) {
        const code: RemoteOAuthErrorCode =
          err instanceof RemoteOAuthFlowError ? err.code : 'provider_error';
        if (code !== 'access_denied') {
          runtime.alertMonitor.recordProviderError(provider.id);
        }
        options?.daemonLog?.warn?.(
          `OAuth login initiation failed for provider "${provider.id}": ${sanitizeLoggedOAuthError(
            err instanceof Error ? err.message : String(err),
          )}`,
          {
            event: 'oauth.login.failed',
            providerId: provider.id,
            providerType: provider.type,
            code,
          },
        );
        clearTxCookie(res, runtime.config.secureCookies);
        redirectWithError(res, code, returnTo);
      }
    },
  );

  app.get(
    '/auth/oauth/callback/:providerId',
    rateLimitGuard,
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const providerId = String(req.params['providerId'] ?? '');
      const provider = runtime.config.providersById.get(providerId);
      const secure = runtime.config.secureCookies;
      clearTxCookie(res, secure);

      if (!provider) {
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          'OAuth callback received for unknown provider',
          {
            event: 'oauth.login.failed',
            code: 'unknown_provider',
          },
        );
        redirectWithError(res, 'provider_error');
        return;
      }

      const errorParam = readSingleQueryParam(req.query['error']);
      const state =
        typeof req.query['state'] === 'string' ? req.query['state'] : '';
      const cookies = parseCookieHeader(req.headers.cookie);
      const txCookie = cookies.get(txCookieName(secure));

      const tx = runtime.sessionStore.consumeTransaction(
        provider.id,
        state,
        txCookie,
      );
      if (!tx) {
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          `OAuth callback rejected for provider "${provider.id}": invalid or expired state/transaction binding.`,
          {
            event: 'oauth.login.failed',
            providerId: provider.id,
            providerType: provider.type,
            code: 'invalid_state',
          },
        );
        redirectWithError(res, 'invalid_state');
        return;
      }

      if (!errorParam.ok) {
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          `OAuth callback rejected for provider "${provider.id}": duplicate error query parameter.`,
          {
            event: 'oauth.login.failed',
            providerId: provider.id,
            providerType: provider.type,
            code: 'provider_error',
            reason: 'duplicate_error_param',
          },
        );
        redirectWithError(res, 'provider_error', tx.returnTo);
        return;
      }
      const rawError = errorParam.value.trim();
      if (rawError) {
        const mapped = mapCallbackError(provider, rawError);
        if (mapped === 'access_denied') {
          options?.daemonLog?.info?.('OAuth sign-in cancelled by user', {
            event: 'oauth.login.cancelled',
            providerId: provider.id,
            providerType: provider.type,
            code: mapped,
          });
        } else {
          runtime.alertMonitor.recordProviderError(provider.id);
          options?.daemonLog?.warn?.(
            `OAuth callback returned error="${sanitizeLoggedOAuthError(rawError)}" for provider "${provider.id}".`,
            {
              event: 'oauth.login.failed',
              providerId: provider.id,
              providerType: provider.type,
              code: mapped,
            },
          );
        }
        redirectWithError(res, mapped, tx.returnTo);
        return;
      }

      const extracted = extractCallbackCode(provider, req.query);
      if (!extracted.ok) {
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          `OAuth callback rejected for provider "${provider.id}": ${extracted.reason}.`,
          {
            event: 'oauth.login.failed',
            providerId: provider.id,
            providerType: provider.type,
            code: 'provider_error',
            reason: 'invalid_callback_code',
          },
        );
        redirectWithError(res, 'provider_error', tx.returnTo);
        return;
      }
      const { code } = extracted;

      if (!code) {
        // WeChat Open Platform redirects with only `state` (no `error`, no `code`)
        // when the user declines authorization on the QR page.
        if (provider.type === 'wechat') {
          options?.daemonLog?.info?.('OAuth sign-in cancelled by user', {
            event: 'oauth.login.cancelled',
            providerId: provider.id,
            providerType: provider.type,
            code: 'access_denied',
          });
          redirectWithError(res, 'access_denied', tx.returnTo);
          return;
        }
        runtime.alertMonitor.recordCallbackProbe();
        options?.daemonLog?.warn?.(
          `OAuth callback rejected for provider "${provider.id}": missing authorization code.`,
          {
            event: 'oauth.login.failed',
            providerId: provider.id,
            providerType: provider.type,
            code: 'provider_error',
            reason: 'missing_code',
          },
        );
        redirectWithError(res, 'provider_error', tx.returnTo);
        return;
      }

      const redirectUri = `${runtime.config.publicOrigin}/auth/oauth/callback/${encodeURIComponent(provider.id)}`;
      try {
        const identity = await runtime.providerClient.exchangeCodeAndVerify({
          provider,
          code,
          redirectUri,
          codeVerifier: tx.codeVerifier,
          expectedNonce: tx.nonce,
        });
        const { cookieValue, session } = runtime.sessionStore.createSession(
          identity,
          req.headers['user-agent'],
        );
        options?.daemonLog?.info?.('OAuth sign-in succeeded', {
          event: 'oauth.login.succeeded',
          providerId: provider.id,
          providerType: provider.type,
          sessionId: session.id,
          subject: session.subject,
        });
        appendSetCookie(
          res,
          serializeCookie({
            name: sessionCookieName(secure),
            value: cookieValue,
            secure,
            maxAgeSeconds: runtime.sessionStore.sessionTtlSeconds,
            path: '/',
          }),
        );
        res.redirect(302, tx.returnTo);
      } catch (err) {
        const errorCode: RemoteOAuthErrorCode =
          err instanceof RemoteOAuthFlowError ? err.code : 'provider_error';
        if (errorCode === 'access_denied') {
          options?.daemonLog?.info?.('OAuth sign-in cancelled by user', {
            event: 'oauth.login.cancelled',
            providerId: provider.id,
            providerType: provider.type,
            code: errorCode,
          });
        } else {
          if (errorCode === 'not_authorized') {
            runtime.alertMonitor.recordUnauthorizedAttempt(provider.id);
          } else if (errorCode === 'invalid_state') {
            runtime.alertMonitor.recordCallbackProbe();
          } else {
            runtime.alertMonitor.recordProviderError(provider.id);
          }
          options?.daemonLog?.warn?.(
            `OAuth callback failed for provider "${provider.id}" (${errorCode}): ${sanitizeLoggedOAuthError(
              err instanceof Error ? err.message : String(err),
            )}`,
            {
              event: 'oauth.login.failed',
              providerId: provider.id,
              providerType: provider.type,
              code: errorCode,
            },
          );
        }
        redirectWithError(res, errorCode, tx.returnTo);
      }
    },
  );
}

/**
 * Mount authenticated OAuth session management routes after `bearerAuth`.
 * Ownership: process-global, scoped exclusively to the `primary` listener.
 */
export function registerRemoteOAuthSessionRoutes(
  app: Application,
  runtime: RemoteOAuthRuntime | undefined,
  options: {
    strictMutationGate: RequestHandler;
    daemonLog?: DaemonLogger;
  },
): void {
  app.get(OAUTH_SESSION_PATH, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (listenerIdentityOf(req).kind !== 'primary') {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (!runtime) {
      res.status(200).json({
        enabled: false,
        allowBearer: true,
        authenticatedVia: 'bearer',
        currentSession: null,
        sessions: [],
      });
      return;
    }
    const current = getRequestOAuthSession(req);
    const sessions = runtime.sessionStore.listSessions(current?.id);
    res.status(200).json({
      enabled: true,
      allowBearer: runtime.config.allowBearer,
      authenticatedVia: current ? 'oauth' : 'bearer',
      currentSession: current ?? null,
      sessions,
      alerts: runtime.alertMonitor.getSnapshot(),
    });
  });

  if (!runtime) return;

  app.post(OAUTH_LOGOUT_PATH, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (listenerIdentityOf(req).kind !== 'primary') {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const current = getRequestOAuthSession(req);
    if (current) {
      runtime.sessionStore.revokeById(current.id);
      options.daemonLog?.info?.('OAuth session signed out', {
        event: 'oauth.session.logout',
        sessionId: current.id,
        providerId: current.providerId,
      });
    }
    clearSessionCookie(res, runtime.config.secureCookies);
    res.status(204).end();
  });

  app.delete(
    `${OAUTH_SESSIONS_PREFIX}/:id`,
    options.strictMutationGate,
    (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const id = String(req.params['id'] ?? '').trim();
      if (!id) {
        res.status(400).json({ error: 'Missing session id' });
        return;
      }
      const current = getRequestOAuthSession(req);
      const removed = runtime.sessionStore.revokeById(id);
      if (!removed) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (current && current.id === id) {
        clearSessionCookie(res, runtime.config.secureCookies);
      }
      options.daemonLog?.info?.('OAuth session revoked', {
        event: 'oauth.session.revoked',
        sessionId: id,
        actor: current ? 'oauth' : 'bearer',
        selfRevoke: current?.id === id,
      });
      res.status(204).end();
    },
  );

  app.post(
    `${OAUTH_SESSIONS_PREFIX}/revoke-all`,
    options.strictMutationGate,
    (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const includeCurrent =
        typeof req.body === 'object' &&
        req.body !== null &&
        (req.body as { includeCurrent?: unknown }).includeCurrent === true;
      const current = getRequestOAuthSession(req);
      const revoked = runtime.sessionStore.revokeAll(
        includeCurrent ? undefined : current?.id,
      );
      if (includeCurrent && current) {
        clearSessionCookie(res, runtime.config.secureCookies);
      }
      options.daemonLog?.info?.('OAuth sessions revoked in bulk', {
        event: 'oauth.sessions.revoked_all',
        revoked,
        includeCurrent,
        actor: current ? 'oauth' : 'bearer',
      });
      res.status(200).json({ revoked });
    },
  );

  app.post(
    OAUTH_ALERTS_ACK_PATH,
    options.strictMutationGate,
    (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (hasUnparsedBody(req)) {
        res.status(415).json({
          error: 'OAuth alert acknowledgement requires application/json',
          code: 'unsupported_media_type',
        });
        return;
      }
      const rawBody: unknown = req.body;
      let targetCode: OAuthAlertCode | undefined;
      if (rawBody !== undefined) {
        if (
          rawBody === null ||
          typeof rawBody !== 'object' ||
          Array.isArray(rawBody) ||
          Object.keys(rawBody).some((key) => key !== 'code')
        ) {
          res.status(400).json({
            error: 'Invalid request body',
            code: 'invalid_alert_code',
          });
          return;
        }
        const rawCode = (rawBody as Record<string, unknown>)['code'];
        if (rawCode !== undefined) {
          if (!isOAuthAlertCode(rawCode)) {
            res.status(400).json({
              error: 'Unknown or invalid OAuth alert code',
              code: 'invalid_alert_code',
            });
            return;
          }
          targetCode = rawCode;
        }
      }
      const current = getRequestOAuthSession(req);
      const result = runtime.alertMonitor.acknowledge(targetCode);
      options.daemonLog?.info?.('OAuth security alerts acknowledged', {
        event: 'oauth.alerts.acknowledged',
        scope: targetCode ?? 'all',
        actor: current ? 'oauth' : 'bearer',
        acknowledgedAt: result.acknowledgedAt,
      });
      res.status(200).json(result);
    },
  );
}
