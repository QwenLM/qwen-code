/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';
import type { Request } from 'express';
import { TLSSocket } from 'node:tls';
import type { AuthenticatedBrowserSession } from './types.js';

export const OAUTH_SESSION_COOKIE_SECURE = '__Host-qwen_session';
export const OAUTH_SESSION_COOKIE_DEV = 'qwen_session';
export const OAUTH_TX_COOKIE_SECURE = '__Host-qwen_oauth_tx';
export const OAUTH_TX_COOKIE_DEV = 'qwen_oauth_tx';
export const OAUTH_CONFIG_PATH = '/auth/oauth/config';
export const OAUTH_LOGIN_PREFIX = '/auth/oauth/login/';
export const OAUTH_CALLBACK_PREFIX = '/auth/oauth/callback/';

const OAUTH_LOGIN_PATH_RE = /^\/auth\/oauth\/login\/[a-z0-9][a-z0-9_-]{0,31}$/;
const OAUTH_CALLBACK_PATH_RE =
  /^\/auth\/oauth\/callback\/[a-z0-9][a-z0-9_-]{0,31}$/;

export function isRemoteOAuthCallbackPath(pathname: string): boolean {
  return OAUTH_CALLBACK_PATH_RE.test(pathname);
}

export function isRemoteOAuthPreAuthPath(pathname: string): boolean {
  return (
    pathname === OAUTH_CONFIG_PATH ||
    OAUTH_LOGIN_PATH_RE.test(pathname) ||
    OAUTH_CALLBACK_PATH_RE.test(pathname)
  );
}

/**
 * Authenticated OAuth browser session attached by `bearerAuth` when a request
 * authenticated through a session cookie rather than an `Authorization` header.
 */
export const OAUTH_SESSION_CONTEXT = Symbol('qwen.serve.oauthSessionContext');

/**
 * Original `Origin` header preserved across `installRemoteSelfOriginMiddleware`
 * when that middleware strips `req.headers.origin` to bypass CORS rejection for
 * a verified same-origin browser request.
 */
export const VERIFIED_SAME_ORIGIN = Symbol('qwen.serve.verifiedSameOrigin');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function sessionCookieName(secure: boolean): string {
  return secure ? OAUTH_SESSION_COOKIE_SECURE : OAUTH_SESSION_COOKIE_DEV;
}

export function txCookieName(secure: boolean): string {
  return secure ? OAUTH_TX_COOKIE_SECURE : OAUTH_TX_COOKIE_DEV;
}

/**
 * Parse a `Cookie` header into a raw map without URI-decoding token bytes.
 * Keeps the first occurrence for duplicate cookie names (RFC 6265 §5.4 order).
 */
export function parseCookieHeader(
  header: string | undefined,
): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  let start = 0;
  while (start < header.length) {
    let end = header.indexOf(';', start);
    if (end === -1) end = header.length;
    const eq = header.indexOf('=', start);
    if (eq > start && eq < end) {
      const name = header.slice(start, eq).trim();
      const value = header.slice(eq + 1, end).trim();
      if (name && !cookies.has(name)) {
        cookies.set(name, value);
      }
    }
    start = end + 1;
  }
  return cookies;
}

export function serializeCookie(options: {
  name: string;
  value: string;
  secure: boolean;
  maxAgeSeconds: number;
  path?: string;
}): string {
  const parts = [
    `${options.name}=${options.value}`,
    `Path=${options.path ?? '/'}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function getRequestOAuthSession(
  req: Request,
): AuthenticatedBrowserSession | undefined {
  return (
    req as Request & {
      [OAUTH_SESSION_CONTEXT]?: AuthenticatedBrowserSession;
    }
  )[OAUTH_SESSION_CONTEXT];
}

export function setRequestOAuthSession(
  req: Request,
  session: AuthenticatedBrowserSession,
): void {
  (
    req as Request & {
      [OAUTH_SESSION_CONTEXT]?: AuthenticatedBrowserSession;
    }
  )[OAUTH_SESSION_CONTEXT] = session;
}

export function setVerifiedSameOrigin(req: Request, origin: string): void {
  (req as Request & { [VERIFIED_SAME_ORIGIN]?: string })[VERIFIED_SAME_ORIGIN] =
    origin;
}

export function getVerifiedSameOrigin(req: Request): string | undefined {
  return (req as Request & { [VERIFIED_SAME_ORIGIN]?: string })[
    VERIFIED_SAME_ORIGIN
  ];
}

export function computeDirectRequestOrigin(
  req: IncomingMessage,
): string | undefined {
  const host = req.headers.host;
  if (!host) return undefined;
  const scheme =
    req.socket instanceof TLSSocket && req.socket.encrypted ? 'https' : 'http';
  try {
    return new URL(`${scheme}://${host}`).origin;
  } catch {
    return undefined;
  }
}

export function isAllowedSameOriginForCookie(
  origin: string,
  req: IncomingMessage,
  trustedBrowserOrigin?: string,
): boolean {
  if (origin === 'null') return false;
  if (trustedBrowserOrigin !== undefined && origin === trustedBrowserOrigin) {
    return true;
  }
  const directOrigin = computeDirectRequestOrigin(req);
  return directOrigin !== undefined && origin === directOrigin;
}

/**
 * Enforce same-origin CSRF protection for requests authenticated via an OAuth
 * session cookie. Safe methods pass through; state-changing methods require
 * either a verified exact same-origin `Origin` (matching the direct listener
 * origin or the operator's `publicOrigin`) or `Sec-Fetch-Site: same-origin`
 * when `Origin` is absent.
 */
export function isCookieCsrfRequestAllowed(
  req: Request,
  trustedBrowserOrigin?: string,
): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    return true;
  }
  const origin = getVerifiedSameOrigin(req) ?? req.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    return isAllowedSameOriginForCookie(origin, req, trustedBrowserOrigin);
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  return (
    typeof secFetchSite === 'string' &&
    secFetchSite.toLowerCase() === 'same-origin'
  );
}
