/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { formatHostForAuthority, isLoopbackBind } from './loopback-binds.js';
import {
  singleTokenCredentials,
  type ListenerScopedCredentials,
} from './local-control/credentials.js';
import { listenerIdentityOf } from './local-control/listener-identity.js';
import { ACCESS_LOG_REJECT_LOCAL } from './server/access-log.js';
import {
  markAccessAuditAuth,
  markAccessAuditClose,
} from './server/access-audit.js';
import {
  isCookieCsrfRequestAllowed,
  setRequestOAuthSession,
} from './remote-oauth/csrf.js';

/**
 * Stamp the access-log reject marker so the line is charged to the
 * pre-authentication budget, not the operator one. res.locals is an
 * Express convenience that embedded shims may not provide.
 */
function markPreAuthReject(res: Response): void {
  (res.locals ??= {})[ACCESS_LOG_REJECT_LOCAL] = true;
}

/**
 * Reject any request that carries an `Origin` header. CLI/SDK clients never
 * set Origin; only browsers do. Returning a deterministic 403 JSON keeps
 * the daemon from CSRF-ing itself (and is more useful to clients than the
 * 500 HTML default that the `cors` package's error-callback path produces
 * when no Express error middleware is registered). `Vary: Origin` keeps
 * intermediary caches from mixing browser and CLI/SDK responses.
 */
export const denyBrowserOriginCors: RequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (req.headers.origin) {
    res.setHeader('Vary', 'Origin');
    markPreAuthReject(res);
    res.status(403).json({ error: 'Request denied by CORS policy' });
    return;
  }
  next();
};

/**
 * A loopback host admitted on any port, written `<scheme>://<host>:*`.
 *
 * The desktop client loads its own Web Shell from
 * `http://127.0.0.1:<OS-assigned>` and the port changes on every launch, so
 * no fixed-port origin can match it. The wildcard is deliberately limited to
 * a loopback host: the host still has to match exactly, and the `*` literal
 * keeps its own meaning (any origin, REST only).
 */
export interface LoopbackPortWildcard {
  protocol: string;
  hostname: string;
}

/**
 * Parsed shape of `--allow-origin <pattern>...`. The
 * literal `*` collapses into a single boolean flag; explicit origin
 * strings live in a Set keyed by the lowercased origin (RFC 6454 §4
 * scheme/host case-insensitivity, port-sensitive). Loopback hosts may
 * instead opt into any port through `loopbackPortWildcards`.
 */
export interface ParsedAllowOriginPatterns {
  allowAny: boolean;
  origins: Set<string>;
  loopbackPortWildcards?: LoopbackPortWildcard[];
}

/**
 * Thrown by `parseAllowOriginPatterns` when an entry
 * is neither the `*` literal nor a value that round-trips through
 * `new URL(...).origin`. Caught at boot in `runQwenServe` and converted
 * to a structured stderr message identifying the malformed entry.
 *
 * Rejection is strict by intent: trailing slashes, paths, userinfo, and
 * query strings all fail the equality check. Auto-normalizing would
 * silently accept ambiguous input — operators are better served by an
 * explicit "fix your config" than a silent accept-and-rewrite.
 */
export class InvalidAllowOriginPatternError extends Error {
  readonly pattern: string;
  constructor(pattern: string, reason: string) {
    super(
      `Invalid --allow-origin pattern ${JSON.stringify(pattern)}: ${reason}. ` +
        'Expected `*`, a URL origin of the form ' +
        '`<scheme>://<host>[:<port>]`, or a loopback port wildcard ' +
        '`<scheme>://<loopback-host>:*` (no trailing slash, no path, no ' +
        'userinfo, no query).',
    );
    this.name = 'InvalidAllowOriginPatternError';
    this.pattern = pattern;
  }
}

/**
 * Validate the raw `--allow-origin` arg list and fold
 * it into the lookup-friendly `ParsedAllowOriginPatterns` shape. Throws
 * `InvalidAllowOriginPatternError` on the first malformed entry so the
 * operator sees the exact value to fix.
 *
 * Entries are matched origin-style (scheme + host + port). Scheme/host
 * lowercase per RFC 6454 §4; port stays exact (origins don't carry a
 * path, so there's nothing to canonicalize past `.origin`).
 */
export function parseAllowOriginPatterns(
  raw: readonly string[],
): ParsedAllowOriginPatterns {
  const origins = new Set<string>();
  const loopbackPortWildcards: LoopbackPortWildcard[] = [];
  let allowAny = false;
  for (const entry of raw) {
    if (entry === '*') {
      allowAny = true;
      continue;
    }
    if (entry.endsWith(':*')) {
      const base = entry.slice(0, -2);
      let parsed: URL;
      try {
        parsed = new URL(base);
      } catch {
        throw new InvalidAllowOriginPatternError(entry, 'not a parseable URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new InvalidAllowOriginPatternError(
          entry,
          'port wildcards are only supported for http and https origins',
        );
      }
      if (parsed.origin !== base) {
        throw new InvalidAllowOriginPatternError(
          entry,
          `expected the canonical origin ${JSON.stringify(parsed.origin)} ` +
            'without trailing slash, path, userinfo, or query',
        );
      }
      if (parsed.port !== '') {
        throw new InvalidAllowOriginPatternError(
          entry,
          'a port wildcard replaces the port; do not name one before `:*`',
        );
      }
      if (!isLoopbackBind(parsed.hostname)) {
        throw new InvalidAllowOriginPatternError(
          entry,
          'port wildcards are only supported for loopback hosts',
        );
      }
      loopbackPortWildcards.push({
        protocol: parsed.protocol,
        hostname: parsed.hostname.toLowerCase(),
      });
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new InvalidAllowOriginPatternError(entry, 'not a parseable URL');
    }
    // Browser-extension schemes (`chrome-extension:`, `moz-extension:`) get an
    // opaque `null` origin from the URL spec, so they can't round-trip through
    // `.origin`. Rebuild their canonical origin from scheme+host; the equality
    // check below still rejects a trailing slash / path / userinfo / query
    // because each of those makes `entry` differ from `<scheme>//<host>`.
    const canonical =
      parsed.origin === 'null'
        ? `${parsed.protocol}//${parsed.host}`
        : parsed.origin;
    if (canonical !== entry) {
      throw new InvalidAllowOriginPatternError(
        entry,
        `expected the canonical origin ${JSON.stringify(canonical)} ` +
          'without trailing slash, path, userinfo, or query',
      );
    }
    origins.add(canonical.toLowerCase());
  }
  return { allowAny, origins, loopbackPortWildcards };
}

export function findNonLoopbackHttpOrigin(
  patterns: ParsedAllowOriginPatterns,
): string | undefined {
  for (const origin of patterns.origins) {
    const parsed = new URL(origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !isLoopbackBind(parsed.hostname)
    ) {
      return origin;
    }
  }
  return undefined;
}

/**
 * The read side of the CORS allowlist, so the middleware can be built once at
 * app construction over a set that changes later.
 */
export interface OriginMatcher {
  allows(origin: string): boolean;
}

function matchesLoopbackPortWildcard(
  origin: string,
  wildcards: readonly LoopbackPortWildcard[] | undefined,
): boolean {
  if (!wildcards || wildcards.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  // An Origin header carries no path. Accept the canonical serialization,
  // which drops a scheme-default port (`http://127.0.0.1:80` becomes
  // `http://127.0.0.1`), so a non-browser client that spells that port still
  // matches the "any port" contract.
  if (parsed.origin !== origin) {
    const defaultPort = parsed.protocol === 'http:' ? '80' : '443';
    if (origin !== `${parsed.origin}:${defaultPort}`) return false;
  }
  return wildcards.some(
    (wildcard) =>
      wildcard.protocol === parsed.protocol &&
      wildcard.hostname === parsed.hostname,
  );
}

/**
 * Match an origin against the explicitly listed entries: static origins and
 * loopback port wildcards. `*` is intentionally excluded so callers such as
 * the WebSocket CSRF gate can keep a tighter policy than REST CORS.
 */
export function originIsExplicitlyAllowed(
  patterns: ParsedAllowOriginPatterns,
  origin: string,
): boolean {
  const normalized = origin.toLowerCase();
  if (patterns.origins.has(normalized)) return true;
  return matchesLoopbackPortWildcard(
    normalized,
    patterns.loopbackPortWildcards,
  );
}

/** Match an origin the way the REST CORS middleware does, including `*`. */
export function allowOriginMatches(
  patterns: ParsedAllowOriginPatterns,
  origin: string,
): boolean {
  return patterns.allowAny || originIsExplicitlyAllowed(patterns, origin);
}

/**
 * A CORS allowlist that accepts runtime additions.
 *
 * `--allow-origin` entries are fixed at boot, but a Local Control session
 * advertises a LAN origin that does not exist until it is enabled and must
 * stop being honored the moment it is disabled. Registering a second CORS
 * middleware at that point would not work — Express middleware order is fixed
 * once the app is built — so the middleware is installed once over this
 * object and the set behind it moves instead.
 *
 * Dynamic entries are keyed so a caller revokes exactly what it added,
 * without needing to know whether the same origin was also configured
 * statically (in which case removing it must not revoke the operator's entry).
 */
export class MutableOriginAllowlist implements OriginMatcher {
  readonly #allowAny: boolean;
  readonly #static: ReadonlySet<string>;
  readonly #wildcards: readonly LoopbackPortWildcard[];
  readonly #dynamic = new Map<
    string,
    { origins: ReadonlySet<string>; webSocket: boolean }
  >();

  constructor(base: ParsedAllowOriginPatterns) {
    this.#allowAny = base.allowAny;
    this.#static = new Set(base.origins);
    this.#wildcards = base.loopbackPortWildcards ?? [];
  }

  allowsExplicit(origin: string, opts?: { webSocket?: boolean }): boolean {
    const normalized = origin.toLowerCase();
    if (this.#static.has(normalized)) return true;
    if (matchesLoopbackPortWildcard(normalized, this.#wildcards)) return true;
    for (const group of this.#dynamic.values()) {
      if (opts?.webSocket && !group.webSocket) continue;
      if (group.origins.has(normalized)) return true;
    }
    return false;
  }

  allows(origin: string): boolean {
    return this.#allowAny || this.allowsExplicit(origin);
  }

  /** Add a runtime origin under `key`; re-adding the same key replaces it. */
  add(key: string, origin: string, opts?: { webSocket?: boolean }): void {
    this.#dynamic.set(key, {
      origins: new Set([origin.toLowerCase()]),
      webSocket: opts?.webSocket === true,
    });
  }

  /** Replace a runtime origin group atomically without affecting static entries. */
  set(
    key: string,
    origins: readonly string[],
    opts?: { webSocket?: boolean },
  ): void {
    if (origins.length === 0) {
      this.#dynamic.delete(key);
      return;
    }
    this.#dynamic.set(key, {
      origins: new Set(origins.map((origin) => origin.toLowerCase())),
      webSocket: opts?.webSocket === true,
    });
  }

  remove(key: string): void {
    this.#dynamic.delete(key);
  }
}

function toMatcher(
  patterns: ParsedAllowOriginPatterns | OriginMatcher,
): OriginMatcher {
  return 'allows' in patterns
    ? patterns
    : {
        allows: (origin: string) => allowOriginMatches(patterns, origin),
      };
}

/**
 * Build the CORS allowlist middleware. Replaces
 * `denyBrowserOriginCors` when `--allow-origin` is configured — owns both
 * halves of the policy (match → allow with CORS headers, unmatched →
 * 403). When no `Origin` header is present (CLI/SDK clients), passes
 * through with no work.
 *
 * The unmatched-origin 403 keeps the `denyBrowserOriginCors` error message
 * and adds a `code` for programmatic handling, with the rejected origin
 * echoed so simple (non-preflighted) cross-origin requests can read it.
 *
 * OPTIONS preflight short-circuits with 204 when the browser includes a
 * preflight request header. Plain OPTIONS requests keep flowing downstream
 * with CORS headers attached.
 *
 * `Access-Control-Allow-Credentials` is intentionally NOT set: the
 * daemon's auth model is bearer-token-in-`Authorization`, which works
 * cross-origin without `credentials: 'include'`. Adding credentials
 * would require a separate flag plus a "no `*` allowed" boot check
 * (CORS spec forbids `*` with credentials).
 */
export function allowOriginCors(
  patterns: ParsedAllowOriginPatterns | OriginMatcher,
  options?: {
    includeAcpHeaders?: boolean;
    onPrimaryRejectedOrigin?: (origin: string) => void;
  },
): RequestHandler {
  const matcher = toMatcher(patterns);
  const allowedMethods = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
  // `X-Qwen-Event-Epoch` pairs with `Last-Event-ID` on SSE reconnects
  // (DAEMON-001): it must survive preflight AND be readable from the
  // response, or cross-origin clients silently lose stale-cursor detection.
  const allowedHeaders =
    'Authorization, Content-Type, Cache-Control, X-Qwen-Client-Id, Last-Event-ID, X-Qwen-Event-Epoch, X-Qwen-Mux-Stream-Token, If-None-Match, traceparent, tracestate, X-Request-Id';
  const maxAgeSeconds = '86400';
  const exposedHeaders =
    'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id';
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (!origin) {
      next();
      return;
    }
    // `Origin: null` is sent by sandboxed iframes, file:// documents,
    // data: URLs, and cross-origin redirects. Echoing it under `*`
    // would let any attacker page mint a sandboxed iframe to read API
    // responses without holding the bearer locally. The CORS spec
    // doesn't forbid `null` echoes but the threat surface is non-
    // obvious. Operators who genuinely need null origins (a rare set
    // — typically only debugging file:// HTML) can ask for an opt-in
    // flag if/when that materializes.
    if (origin === 'null') {
      res.setHeader('Vary', 'Origin');
      markPreAuthReject(res);
      res.status(403).json({ error: 'Request denied by CORS policy' });
      return;
    }
    const listener = listenerIdentityOf(req);
    const matched =
      listener.kind === 'remote-access'
        ? listener.allowedOrigins?.allows(origin) === true
        : matcher.allows(origin);
    if (matched) {
      // Echo the request's origin verbatim (not literal `*`) even under
      // the any-origin pattern. Browser caches use the echo paired with
      // `Vary: Origin` as the response key, and echoing leaves room to
      // add `Access-Control-Allow-Credentials` in a future flag without
      // a schema change (the CORS spec forbids `*` with credentials).
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Methods',
        listener.kind === 'remote-access'
          ? `${allowedMethods}, PUT`
          : allowedMethods,
      );
      const exposeAcpHeaders =
        listener.kind === 'remote-access' ||
        options?.includeAcpHeaders === true;
      let allow = exposeAcpHeaders
        ? `${allowedHeaders}, Acp-Connection-Id, Acp-Session-Id`
        : allowedHeaders;
      if (
        /^\/workspaces\/[^/]+\/session-(?:imports|transfers)\/?$/.test(req.path)
      ) {
        allow += ', Idempotency-Key';
      }
      res.setHeader('Access-Control-Allow-Headers', allow);
      res.setHeader('Access-Control-Max-Age', maxAgeSeconds);
      let expose = exposeAcpHeaders
        ? `${exposedHeaders}, Acp-Connection-Id`
        : exposedHeaders;
      if (/^\/workspaces\/[^/]+\/session\/[^/]+\/bundle\/?$/.test(req.path)) {
        expose += ', Content-Disposition';
      }
      res.setHeader('Access-Control-Expose-Headers', expose);
      if (
        req.method === 'OPTIONS' &&
        (req.headers['access-control-request-method'] ||
          req.headers['access-control-request-headers'])
      ) {
        res.status(204).end();
        return;
      }
      next();
      return;
    }
    if (listener.kind === 'remote-access') {
      listener.onRejectedOrigin?.(origin);
    } else if (listener.kind === 'primary') {
      options?.onPrimaryRejectedOrigin?.(origin);
    }
    // `Vary: Origin` on the reject path too — the daemon now returns
    // different status codes for the same URL depending on Origin, and
    // an intermediary cache (corporate proxy, CDN) without origin
    // awareness could otherwise serve a stale 403 to a different
    // origin. The match path sets the same header for symmetry.
    //
    // Echo the rejected origin so a cross-origin page making a simple
    // (non-preflighted) request can read this 403 instead of an opaque
    // network error. Safe to expose: this pre-auth body is a constant with
    // no credentials or allowlist detail, so it only tells the rejected
    // origin that it was rejected. Preflight failures remain unreadable in
    // browsers by CORS spec.
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', origin);
    markPreAuthReject(res);
    res.status(403).json({
      error: 'Request denied by CORS policy',
      code: 'cors_origin_denied',
    });
  };
}

/**
 * Reject requests whose Host header isn't one of the bound interfaces.
 * Defense against DNS rebinding when the daemon is on loopback.
 *
 * `bind` is the hostname the listener was started with. `getPort` is read
 * lazily on each request because callers commonly request port 0 (ephemeral)
 * and only learn the actual port once `listen()` has resolved.
 */
export function hostAllowlist(
  bind: string,
  getPort: () => number,
): RequestHandler {
  const primaryGate = buildPrimaryHostGate(bind, getPort);
  return (req: Request, res: Response, next: NextFunction) => {
    const listener = listenerIdentityOf(req);
    if (listener.kind === 'primary') {
      primaryGate(req, res, next);
      return;
    }
    // The LAN listener always carries a real Host gate, whatever the primary
    // bind is. This is the DNS-rebinding defense the CLI path lacked: it bound
    // the daemon itself to `0.0.0.0`, which took the non-loopback opt-out
    // below and left the LAN with no Host check at all, while the Rust proxy
    // enforced one per request.
    //
    // Accept the exact bind authority plus the canonical authority browsers
    // send when the scheme uses its default port.
    const host = (req.headers.host || '').toLowerCase();
    const browserHost =
      listener.origin === undefined
        ? undefined
        : new URL(listener.origin).host.toLowerCase();
    if (
      listener.authority === undefined ||
      (host !== listener.authority && host !== browserHost)
    ) {
      markPreAuthReject(res);
      res.status(403).json({ error: 'Invalid Host header' });
      return;
    }
    next();
  };
}

function buildPrimaryHostGate(
  bind: string,
  getPort: () => number,
): RequestHandler {
  if (!isLoopbackBind(bind)) {
    // For non-loopback binds the operator chose the surface area; trust the
    // bearer token gate to cover Host header spoofing.
    return (_req: Request, _res: Response, next: NextFunction) => next();
  }
  // Cache the allowed-Host Set per port. `getPort()` is invoked
  // lazily because tests bind to ephemeral port 0 — the actual port
  // is only known after `listen()` resolves and tests can call
  // through with a placeholder port that flips later. SSE
  // heartbeats and high-frequency probes go through this middleware,
  // so allocating a fresh Set + 4 interpolated strings per request
  // is wasted work. Rebuild only when the port changes.
  let cachedPort = -1;
  let cachedAllowed: Set<string> = new Set();
  const boundHost = formatHostForAuthority(bind);
  const allowedFor = (port: number): Set<string> => {
    if (port === cachedPort) return cachedAllowed;
    cachedPort = port;
    cachedAllowed = new Set([
      `localhost:${port}`,
      `127.0.0.1:${port}`,
      `[::1]:${port}`,
      `host.docker.internal:${port}`,
      `${boundHost}:${port}`,
    ]);
    // RFC 7230 §5.4: clients may omit the port suffix when it matches
    // the URI scheme's default. http → 80, https → 443. Accept the
    // no-port forms when we're listening on either default port
    // (uncommon but valid for an operator who points at a privileged
    // port for clean URLs, or who enables TLS on 443).
    if (port === 80 || port === 443) {
      cachedAllowed.add('localhost');
      cachedAllowed.add('127.0.0.1');
      cachedAllowed.add('[::1]');
      cachedAllowed.add('host.docker.internal');
      cachedAllowed.add(boundHost);
    }
    return cachedAllowed;
  };
  return (req: Request, res: Response, next: NextFunction) => {
    const port = getPort();
    // Per RFC 7230 §5.4, Host is case-insensitive. Express normalizes
    // header *names* to lowercase but NOT values, so a Docker-proxy
    // that capitalizes the hostname (`Host: Localhost:4170`) or a
    // platform with case-preserving DNS (`HOST.docker.internal`) would
    // get 403 with an exact-string compare. Lowercase both sides.
    const host = (req.headers.host || '').toLowerCase();
    if (!allowedFor(port).has(host)) {
      markPreAuthReject(res);
      res.status(403).json({ error: 'Invalid Host header' });
      return;
    }
    next();
  };
}

/**
 * Bearer token middleware. Primary loopback requests may be open when the
 * configured source has no token; Local Control always requires its pairing
 * credential. `runQwenServe` still enforces that any non-loopback primary bind
 * has a token, and that `--require-auth` boots only with a token configured.
 */
export function bearerAuth(
  source: string | undefined | ListenerScopedCredentials,
): RequestHandler {
  const credentials =
    typeof source === 'object' && source !== null
      ? source
      : singleTokenCredentials(source);
  return (req: Request, res: Response, next: NextFunction) => {
    // Resolved per request rather than once at construction: the same app is
    // served by both the primary listener and, while Local Control is on, the
    // LAN listener — and they accept different credentials. See
    // `local-control/credentials.ts` for the scoping table.
    const listener = listenerIdentityOf(req);
    if (credentials.isOpen(listener)) {
      markAccessAuditAuth(res, 'open-loopback');
      next();
      return;
    }
    // Unauthenticated liveness probes on /health are expected on deployments
    // that gate the daemon with OAuth; keep them out of the probe-spike signal.
    const originalPath = (req.originalUrl ?? req.url ?? '').split('?', 1)[0];
    const isHealthProbe =
      (req.method === 'GET' || req.method === 'HEAD') &&
      (originalPath === '/health' || originalPath === '/health/');
    const recordRejection = () => {
      if (!isHealthProbe) {
        credentials.recordAuthRejection?.(listener);
      }
    };
    markAccessAuditAuth(res, isHealthProbe ? 'none' : 'rejected');
    const header = req.headers.authorization;
    if (!header) {
      const browserSession = credentials.verifyBrowserSession?.(
        req.headers.cookie,
        listener,
      );
      if (!browserSession) {
        recordRejection();
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      markAccessAuditAuth(res, 'oauth-cookie');
      if (
        !isCookieCsrfRequestAllowed(
          req,
          credentials.trustedBrowserOrigin?.(listener),
        )
      ) {
        recordRejection();
        markPreAuthReject(res);
        res.status(403).json({ error: 'Cross-site request rejected' });
        return;
      }
      setRequestOAuthSession(req, browserSession);
      const unregisterSessionConnection =
        credentials.registerBrowserSessionConnection?.(
          browserSession.id,
          () => {
            // Let a revocation request finish its own response before teardown.
            queueMicrotask(() => {
              if (res.writableEnded || res.destroyed) return;
              const socket = res.socket ?? req.socket;
              markAccessAuditClose(res, 'session_revoked');
              try {
                res.end();
              } catch {
                // Best-effort response finalization before disconnect.
              }
              res.destroy();
              socket?.destroy();
            });
          },
          listener,
        );
      if (unregisterSessionConnection) {
        res.once('close', unregisterSessionConnection);
        res.once('finish', unregisterSessionConnection);
      }
      (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
        AUTHENTICATED_REQUEST
      ] = true;
      next();
      return;
    }
    if (credentials.allowsBearer?.(listener) === false) {
      recordRejection();
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    // Per RFC 7235 §2.1 / RFC 7230 §3.2.6 the auth scheme token is
    // case-insensitive — `Bearer` / `bearer` / `BEARER` are all valid.
    // Lowercase the scheme before comparing; the token value itself
    // stays case-sensitive (it's user-defined opaque material).
    //
    // Hand-rolled split rather than a regex like `^(\S+)\s+(.+)$`
    // because CodeQL flags the latter as a polynomial-regex risk on
    // user-controlled input (the `\s+` / `.+` overlap can backtrack
    // on adversarial whitespace-heavy headers). Two indexOf calls
    // are O(n) total with no backtracking.
    const schemeEnd = header.indexOf(' ');
    if (schemeEnd <= 0) {
      recordRejection();
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const scheme = header.slice(0, schemeEnd).toLowerCase();
    if (scheme !== 'bearer') {
      recordRejection();
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    // After the initial SP separator (the scheme→credentials boundary
    // matches RFC 9110 §11.6.2's `1*SP`), skip any extra BWS before
    // the credentials. RFC 7230 §3.2.6 BWS allows both SP (0x20)
    // and HTAB (0x09); accept both so a client emitting
    // `Authorization: Bearer \t<token>` (SP then HTAB) doesn't 401.
    // Pure-HTAB-as-separator (`Bearer\t<token>`) is still rejected
    // because the scheme parse uses `indexOf(' ')` — that's
    // intentional per RFC 9110, not an oversight.
    let credStart = schemeEnd + 1;
    while (
      credStart < header.length &&
      (header.charCodeAt(credStart) === 0x20 ||
        header.charCodeAt(credStart) === 0x09)
    ) {
      credStart++;
    }
    const presented = header.slice(credStart);
    if (presented.length === 0) {
      recordRejection();
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!credentials.verify(presented, listener)) {
      recordRejection();
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    markAccessAuditAuth(res, 'bearer');
    (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
      AUTHENTICATED_REQUEST
    ] = true;
    next();
  };
}

export const AUTHENTICATED_REQUEST = Symbol('qwen.serve.authenticatedRequest');

/**
 * Whether the request presented credentials that `bearerAuth` verified.
 * NOTE: "open" loopback requests on a no-token daemon pass `bearerAuth`
 * without being authenticated. Keep that distinction intact: deployment
 * authority is evaluated separately by `requestHasOperatorAuthority`.
 */
export function requestWasAuthenticated(req: Request): boolean {
  return (
    (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
      AUTHENTICATED_REQUEST
    ] === true
  );
}

export interface TrustedLoopbackModeInput {
  loopbackBind: boolean;
  tokenConfigured: boolean;
  requireAuth: boolean;
}

/** Whether the primary listener trusts every caller that can reach loopback. */
export function isTrustedLoopbackMode(
  input: TrustedLoopbackModeInput,
): boolean {
  return input.loopbackBind && !input.tokenConfigured && !input.requireAuth;
}

/**
 * Whether a request may act with daemon operator authority.
 *
 * Credential authentication and deployment-boundary authorization remain
 * separate facts: trusted loopback requests are authorized without being
 * stamped as bearer-authenticated.
 */
export function requestHasOperatorAuthority(
  req: Request,
  trustedLoopbackMode: boolean,
): boolean {
  return (
    requestWasAuthenticated(req) ||
    (trustedLoopbackMode && listenerIdentityOf(req).kind === 'primary')
  );
}

/**
 * Per-route mutation gate.
 *
 * A single mutation-gating helper so all state-changing routes share one
 * choke point. Routes opt into `strict: true` to enforce
 * operator authority without changing legacy non-strict behavior.
 *
 * Behavior matrix:
 *
 * | daemon config                  | route opts   | result          |
 * | ------------------------------ | ------------ | --------------- |
 * | token configured               | any          | passthrough (1) |
 * | trusted loopback primary       | any          | passthrough     |
 * | no token, authenticated LAN    | strict=true  | passthrough     |
 * | no token, non-trusted request  | strict=true  | 401 + code      |
 * | no token                       | strict=false | passthrough     |
 *
 * (1) Any token configuration makes the global `bearerAuth` reject missing
 *     credentials before a request can reach this gate, so the gate is
 *     redundant but harmless.
 *
 * The 401 body uses `code: 'token_required'` (distinct from
 * `bearerAuth`'s plain `Unauthorized` shape) so SDK clients can branch
 * on it: surface a "this deployment needs the daemon to be configured with
 * a token" hint rather than a
 * generic auth failure. Pre-flight via `/capabilities.features.require_auth`
 * still requires a successful unauthenticated `/capabilities` call,
 * which is only possible when the daemon has not enforced auth — so
 * the gate's own 401 is the discovery surface for routes that opt in
 * to strict mode on otherwise-open daemons.
 */
export interface MutationGateOptions {
  /**
   * When true, this route requires operator authority: bearer or pairing
   * credentials, or a primary-listener request in trusted-loopback mode.
   * Used by high-impact mutation routes (memory, file edit, tool enable,
   * MCP restart, device-flow auth).
   * Defaults to false so existing routes can adopt the helper without
   * behavior change.
   */
  strict?: boolean;
}

export interface CreateMutationGateDeps {
  /** Was the daemon configured with a bearer token? */
  tokenConfigured: boolean;
  /** Was `--require-auth` passed at boot? */
  requireAuth: boolean;
  /**
   * Does the primary listener trust all loopback callers? Defaults to false so
   * direct users of this exported helper fail closed until they opt in.
   */
  trustedLoopbackMode?: boolean;
}

/**
 * Build a route-scoped mutation gate factory. Returns a function that
 * — given `MutationGateOptions` — yields an Express `RequestHandler`.
 *
 * Callers cache the factory at app construction time and invoke it per
 * route, e.g.:
 *
 *   const mutate = createMutationGate({ tokenConfigured, requireAuth });
 *   app.post('/workspace/memory', mutate({ strict: true }), handler);
 *   app.post('/session', mutate(), handler);
 *
 * The factory is hot-path-friendly: the strict-passthrough decision is
 * made once at construction and the returned handler is a cheap closure.
 */
export function createMutationGate(
  deps: CreateMutationGateDeps,
): (opts?: MutationGateOptions) => RequestHandler {
  // When the global gate is already enforcing bearer auth (token set
  // via --token / env), every
  // request that reaches the route handler has already passed
  // `bearerAuth`. The mutation gate becomes a passthrough — return a
  // pre-built no-op so we don't allocate one closure per route call.
  const passthrough: RequestHandler = (
    _req: Request,
    _res: Response,
    next: NextFunction,
  ) => next();
  if (deps.tokenConfigured) {
    return () => passthrough;
  }
  const trustedLoopbackMode =
    deps.trustedLoopbackMode === true && deps.requireAuth === false;
  // Without a configured token, non-strict routes preserve their existing
  // open behavior. Strict routes accept trusted primary-listener requests and
  // real listener-scoped credentials, then fail closed everywhere else.
  //
  // Body-parser ordering: the strict 401
  // fires AFTER `express.json()` because the gate is per-route
  // middleware, not app-level. On non-trusted no-token deployments a strict
  // route therefore parses the request body before refusing it —
  // bounded by `express.json({limit: '10mb'})` × `--max-connections`
  // (256 default). Production non-loopback entry points are already bearer
  // gated before parsing; direct embeds own their listener boundary. The
  // worst case is
  // ~2.5 GB transient on a fully-saturated listener. The strict routes
  // Wave 4 actually adds (memory writes / file edits / device-flow
  // auth) carry small bodies in legitimate use, so the parsing-cost
  // amplification isn't a production hot path. If a future strict
  // route accepts large bodies, lift its gate to app-level (maintain a
  // strict-path Set in `createServeApp` and check it before
  // `express.json()`); tracked as a Wave 4 follow-up rather than
  // re-architecting the helper here.
  //
  // Allocation symmetry: cache the strict
  // denier alongside `passthrough` so a route table with N strict
  // routes doesn't allocate N identical closures. The auth.test.ts
  // identity assertion anchors this — a future change that loses the
  // cache is visible.
  const strictDenier: RequestHandler = (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (requestHasOperatorAuthority(req, trustedLoopbackMode)) {
      next();
      return;
    }
    // Only list remediations that work standalone. `--require-auth` is
    // paired-required-with-a-token at boot (`run-qwen-serve.ts` refuses
    // to start with the flag set but no token), so naming it as a
    // third standalone option here would loop the operator into a
    // different boot error. Configuring a token via `QWEN_SERVER_TOKEN`
    // or `--token` IS the fix; the operator can decide separately
    // whether to also harden loopback with `--require-auth`.
    res.status(401).json({
      error:
        'This route requires the daemon to be configured with a bearer ' +
        'token. Set QWEN_SERVER_TOKEN or pass --token to enable bearer ' +
        'auth.',
      code: 'token_required',
    });
  };
  return (opts: MutationGateOptions = {}): RequestHandler =>
    opts.strict ? strictDenier : passthrough;
}

/**
 * Predicate for process-global daemon control routes (`/daemon/update`,
 * `/daemon/cleanup`) that require the primary listener and runtime credential
 * (or an open primary listener when no runtime token is configured).
 */
export function createPrimaryRuntimeCredentialGate(
  runtimeToken: string | undefined,
): (req: Request) => boolean {
  const credentials = singleTokenCredentials(runtimeToken);
  return (req: Request): boolean => {
    const listener = listenerIdentityOf(req);
    if (listener.kind !== 'primary') return false;
    if (credentials.isOpen(listener)) return true;
    const header = req.headers.authorization ?? '';
    const separator = header.indexOf(' ');
    return (
      separator > 0 &&
      header.slice(0, separator).toLowerCase() === 'bearer' &&
      credentials.verify(
        header.slice(separator + 1).replace(/^[ \t]+/, ''),
        listener,
      )
    );
  };
}
