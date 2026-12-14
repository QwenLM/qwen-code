/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request } from 'express';
import { TLSSocket } from 'node:tls';
import { bearerAuth } from '../auth.js';
import { isPreAuthWebShellRequest } from '../web-shell-preauth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { formatHostForAuthority, isLoopbackBind } from '../loopback-binds.js';
import { ACCESS_LOG_REJECT_LOCAL } from './access-log.js';
import type { ListenerScopedCredentials } from '../local-control/credentials.js';
import {
  OAUTH_CALLBACK_PREFIX,
  isRemoteOAuthPreAuthPath,
  setVerifiedSameOrigin,
} from '../remote-oauth/csrf.js';

export function installRemoteSelfOriginMiddleware(
  app: Application,
  bind: string,
  token: string | undefined | ListenerScopedCredentials,
): void {
  const credentials =
    typeof token === 'object' && token !== null ? token : undefined;
  const trustedBrowserOrigin = credentials?.trustedBrowserOrigin?.({
    kind: 'primary',
  });
  if ((isLoopbackBind(bind) && !trustedBrowserOrigin) || !token) return;
  const authenticate = bearerAuth(token);
  const loopbackBind = isLoopbackBind(bind);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (!origin || !host || listenerIdentityOf(req).kind !== 'primary') {
      next();
      return;
    }
    // Browsers frequently attach `Origin: null` (or the IdP origin) when
    // following a cross-origin 302 redirect from an IdP's authorization POST
    // form to our callback URL. Callbacks never return readable API data
    // (always 302 + Cache-Control: no-store) and verify `state` + the HttpOnly
    // tx cookie, so strip the redirect Origin here without marking same-origin.
    if (
      trustedBrowserOrigin !== undefined &&
      req.method === 'GET' &&
      req.path.startsWith(OAUTH_CALLBACK_PREFIX)
    ) {
      delete req.headers.origin;
      next();
      return;
    }
    const matchesTrustedOrigin =
      trustedBrowserOrigin !== undefined && origin === trustedBrowserOrigin;
    let matchesDirectOrigin = false;
    if (!loopbackBind && !matchesTrustedOrigin) {
      const scheme =
        req.socket instanceof TLSSocket && req.socket.encrypted
          ? 'https'
          : 'http';
      // Browsers serialize Origin with a lowercase host and omit the
      // scheme-default port, while an intermediary may case-preserve Host or
      // keep an explicit default port. Normalize Host the same way before
      // comparing; never forwarded headers.
      let authority = host.toLowerCase();
      if (scheme === 'http' && authority.endsWith(':80'))
        authority = authority.slice(0, -3);
      else if (scheme === 'https' && authority.endsWith(':443'))
        authority = authority.slice(0, -4);
      matchesDirectOrigin = origin === `${scheme}://${authority}`;
    }
    if (!matchesTrustedOrigin && !matchesDirectOrigin) {
      next();
      return;
    }
    try {
      if (new URL(origin).origin !== origin) {
        next();
        return;
      }
    } catch {
      next();
      return;
    }
    // Charge a same-origin credential reject to the pre-auth budget, not
    // the operator one: the marker is set provisionally and cleared when
    // the credential actually verifies.
    (res.locals ??= {})[ACCESS_LOG_REJECT_LOCAL] = true;
    const allow = () => {
      delete res.locals[ACCESS_LOG_REJECT_LOCAL];
      setVerifiedSameOrigin(req, origin);
      delete req.headers.origin;
      next();
    };
    // Public shell assets and OAuth pre-auth endpoints cannot attach
    // Authorization. Pairing exchange has its own single-use credential check
    // before the ordinary bearer gate.
    if (
      isPreAuthWebShellRequest(req) ||
      (req.method === 'GET' && isRemoteOAuthPreAuthPath(req.path)) ||
      (req.method === 'POST' && req.path === '/web-shell/pairing/exchange')
    )
      allow();
    else authenticate(req, res, allow);
  });
}

/**
 * Allow same-origin requests from the Web Shell. Browsers send an `Origin`
 * header on same-origin POST/fetch calls; the browser-origin wall would reject
 * them. Only loopback origins are matched.
 */
export function installSelfOriginStripMiddleware(
  app: Application,
  getPort: () => number,
  bind: string,
): void {
  let cachedStripPort = -1;
  let cachedSelfOrigins: Set<string> = new Set();
  const boundHost = isLoopbackBind(bind)
    ? formatHostForAuthority(bind)
    : undefined;

  app.use((req: Request, _res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const port = getPort();
      if (port !== cachedStripPort) {
        cachedStripPort = port;
        // Both schemes: under `--tls-cert/--tls-key` the loopback web
        // shell is served over https, so its same-origin requests carry
        // an `https://` Origin. Loopback hosts are trusted as same-origin
        // regardless of scheme.
        cachedSelfOrigins = new Set([
          `http://127.0.0.1:${port}`,
          `http://localhost:${port}`,
          `http://[::1]:${port}`,
          `http://host.docker.internal:${port}`,
          `https://127.0.0.1:${port}`,
          `https://localhost:${port}`,
          `https://[::1]:${port}`,
          `https://host.docker.internal:${port}`,
        ]);
        if (boundHost) {
          cachedSelfOrigins.add(`http://${boundHost}:${port}`);
          cachedSelfOrigins.add(`https://${boundHost}:${port}`);
        }
        // RFC 7230 §5.4: browsers omit the port in the Origin header when
        // it matches the scheme default (http→80, https→443).
        if (port === 80) {
          for (const host of [
            '127.0.0.1',
            'localhost',
            '[::1]',
            'host.docker.internal',
          ]) {
            cachedSelfOrigins.add(`http://${host}`);
          }
          if (boundHost) {
            cachedSelfOrigins.add(`http://${boundHost}`);
          }
        } else if (port === 443) {
          for (const host of [
            '127.0.0.1',
            'localhost',
            '[::1]',
            'host.docker.internal',
          ]) {
            cachedSelfOrigins.add(`https://${host}`);
          }
          if (boundHost) {
            cachedSelfOrigins.add(`https://${boundHost}`);
          }
        }
      }
      if (cachedSelfOrigins.has(origin)) {
        setVerifiedSameOrigin(req, origin);
        delete req.headers.origin;
      }
    }
    next();
  });
}
