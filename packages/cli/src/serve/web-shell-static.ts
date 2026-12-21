/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { Application, NextFunction, Request, Response } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';
import {
  isDocumentNavigation,
  WEB_SHELL_PWA_ASSETS,
  WEB_SHELL_PAGE_PATHS,
} from './web-shell-preauth.js';
export { resolveWebShellDir } from './web-shell-resolver.js';

export type StaticContentEncoding = 'br' | 'gzip';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const STATIC_ENCODINGS: readonly StaticContentEncoding[] = ['br', 'gzip'];
// Keep in sync with COMPRESSIBLE_EXTENSIONS, COMPANION_SUFFIXES,
// MIN_COMPRESS_BYTES and DEFAULT_BROTLI_QUALITY in
// packages/web-shell/static-compression-build.ts
// (parity guarded by scripts/tests/web-shell-compression-contract.test.js).
const ENCODING_FILE_SUFFIX: Record<StaticContentEncoding, string> = {
  br: '.br',
  gzip: '.gz',
};
const NEGOTIABLE_STATIC_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.svg',
  '.json',
  '.webmanifest',
  '.wasm',
]);
const MANAGED_INDEX_COMPRESS_MIN_BYTES = 1024;
const MANAGED_INDEX_BROTLI_QUALITY = 6;
const QVALUE_RE = /^(?:0(?:\.\d*)?|1(?:\.0*)?)$/u;

export interface StaticEncodingNegotiation {
  encodings: StaticContentEncoding[];
  identityAllowed: boolean;
}

/**
 * Parse an RFC 9110 §12.5.3 `Accept-Encoding` header and return acceptable
 * pre-compressed static encodings ordered by preference (`q` descending,
 * `br` before `gzip` on ties) together with whether `identity` is acceptable.
 * Supports RFC 9110 §12.4.2 trailing-dot qvalues (e.g. `q=0.`, `q=1.`),
 * rejects `q=0` (including `q=0.0` / `q=0.` / `q="0"`), respects explicit
 * `identity` preferences over lower-weighted encodings, and honors `*`
 * wildcards without overriding explicit `q=0` rejections.
 */
export function negotiateStaticEncoding(
  headerValue: unknown,
): StaticEncodingNegotiation {
  const raw = Array.isArray(headerValue)
    ? headerValue.filter((v): v is string => typeof v === 'string').join(',')
    : headerValue;
  if (typeof raw !== 'string' || raw.length === 0) {
    return { encodings: [], identityAllowed: true };
  }

  const weights = new Map<string, number>();
  const rejected = new Set<string>();

  for (const rawToken of raw.split(',')) {
    const parts = rawToken.trim().split(';');
    const coding = parts[0]?.trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    let hasQ = false;
    let valid = true;
    for (const param of parts.slice(1)) {
      const trimmed = param.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim().toLowerCase();
      if (key !== 'q') continue;
      if (hasQ) {
        valid = false;
        break;
      }
      hasQ = true;
      const value = trimmed
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      if (!QVALUE_RE.test(value)) {
        valid = false;
        break;
      }
      q = Number.parseFloat(value);
    }
    if (!valid) continue;

    if (q === 0) {
      rejected.add(coding);
      weights.delete(coding);
    } else if (!rejected.has(coding)) {
      const prev = weights.get(coding) ?? 0;
      if (q > prev) weights.set(coding, q);
    }
  }

  const wildcardWeight = rejected.has('*') ? 0 : (weights.get('*') ?? 0);
  const explicitIdentityWeight = rejected.has('identity')
    ? 0
    : (weights.get('identity') ?? 0);
  const identityAllowed = rejected.has('identity')
    ? false
    : weights.has('identity')
      ? true
      : !rejected.has('*');

  const candidates: Array<{ encoding: StaticContentEncoding; weight: number }> =
    [];
  for (const encoding of STATIC_ENCODINGS) {
    let weight = 0;
    if (rejected.has(encoding)) {
      weight = 0;
    } else if (weights.has(encoding)) {
      weight = weights.get(encoding) ?? 0;
    } else {
      weight = wildcardWeight;
    }
    if (weight > 0 && weight >= explicitIdentityWeight) {
      candidates.push({ encoding, weight });
    }
  }

  candidates.sort((a, b) => b.weight - a.weight);
  return {
    encodings: candidates.map((entry) => entry.encoding),
    identityAllowed,
  };
}

/**
 * Convenience wrapper returning only the preferred encoding order for callers
 * and tests that do not need `identityAllowed`; serving paths call
 * {@link negotiateStaticEncoding} directly.
 */
export function preferredStaticEncodings(
  headerValue: unknown,
): StaticContentEncoding[] {
  return negotiateStaticEncoding(headerValue).encodings;
}

function isPathInside(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function buildEncodedEtag(
  size: number,
  mtimeMs: number,
  encoding: StaticContentEncoding,
): string {
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}-${encoding}"`;
}

function resolveAssetRelativePath(reqPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return undefined;
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
    return undefined;
  }
  if (decoded.endsWith('/')) return undefined;
  const trimmed = decoded.replace(/^\/+/u, '');
  if (!trimmed) return undefined;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.startsWith('.')
    ) {
      return undefined;
    }
  }
  if (/\.(?:br|gz)$/iu.test(trimmed)) return undefined;
  return path.join(...segments);
}

interface CompanionFile {
  encoding: StaticContentEncoding;
  filePath: string;
  size: number;
  mtimeMs: number;
}

async function resolveCompanionFile(
  realRoot: string,
  rawPath: string,
  encodings: readonly StaticContentEncoding[],
): Promise<CompanionFile | undefined> {
  for (const encoding of encodings) {
    const companionPath = `${rawPath}${ENCODING_FILE_SUFFIX[encoding]}`;
    try {
      const entry = await lstat(companionPath);
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const realCompanion = await realpath(companionPath);
      if (!isPathInside(realRoot, realCompanion)) continue;
      return {
        encoding,
        filePath: companionPath,
        size: entry.size,
        mtimeMs: entry.mtime.getTime(),
      };
    } catch {
      continue;
    }
  }
  return undefined;
}

type SendFileError = Error & {
  status?: number;
  code?: string;
  headers?: Record<string, string>;
};

interface NegotiatedStaticFileOptions {
  rootDir: string;
  filePath: string;
  allowNegotiation: boolean;
  beforeSend?: () => void;
  onNotFound?: () => void;
  onSendError: (err: SendFileError) => void;
}

function hasWeakIfRangeHeader(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  return typeof raw === 'string' && /^\s*W\//u.test(raw);
}

async function sendNegotiatedStaticFile(
  req: Request,
  res: Response,
  options: NegotiatedStaticFileOptions,
): Promise<void> {
  let realRoot: string;
  let realRaw: string;
  try {
    realRoot = await realpath(options.rootDir);
    const rawStat = await stat(options.filePath);
    if (!rawStat.isFile()) {
      if (options.onNotFound) {
        options.onNotFound();
        return;
      }
      res.sendFile(
        options.filePath,
        { cacheControl: false, dotfiles: 'allow' },
        (err) => {
          if (err) options.onSendError(err as SendFileError);
        },
      );
      return;
    }
    realRaw = await realpath(options.filePath);
  } catch (error) {
    const err = error as SendFileError;
    if (
      options.onNotFound &&
      (err.code === 'ENOENT' || err.code === 'ENOTDIR')
    ) {
      options.onNotFound();
      return;
    }
    res.sendFile(
      options.filePath,
      { cacheControl: false, dotfiles: 'allow' },
      (sendErr) => {
        if (sendErr) options.onSendError(sendErr as SendFileError);
      },
    );
    return;
  }

  if (!isPathInside(realRoot, realRaw)) {
    if (options.onNotFound) {
      options.onNotFound();
    } else if (!res.headersSent) {
      res.status(404).type('text/plain').send('Not found');
    }
    return;
  }

  if (res.headersSent || res.writableEnded) return;
  const negotiation = negotiateStaticEncoding(req.headers['accept-encoding']);
  // RFC 9110 §13.1.5 requires strong comparison for If-Range; Express `send`
  // matches weak ETags via substring lookup, so disable Range processing when
  // the request supplies a weak If-Range validator.
  const ignoreWeakIfRange =
    req.headers.range !== undefined &&
    hasWeakIfRangeHeader(req.headers['if-range']);
  const applyRange = req.headers.range !== undefined && !ignoreWeakIfRange;
  const identitySendOptions = ignoreWeakIfRange
    ? { cacheControl: false, dotfiles: 'allow' as const, acceptRanges: false }
    : { cacheControl: false, dotfiles: 'allow' as const };
  options.beforeSend?.();
  if (options.allowNegotiation) {
    res.vary('Accept-Encoding');
  }

  if (options.allowNegotiation && !applyRange) {
    if (negotiation.encodings.length > 0) {
      const companion = await resolveCompanionFile(
        realRoot,
        options.filePath,
        negotiation.encodings,
      );
      if (res.headersSent || res.writableEnded) return;
      if (companion) {
        if (!res.getHeader('Content-Type')) {
          res.type(path.extname(options.filePath));
        }
        res.setHeader('Content-Encoding', companion.encoding);
        res.setHeader(
          'ETag',
          buildEncodedEtag(
            companion.size,
            companion.mtimeMs,
            companion.encoding,
          ),
        );
        res.sendFile(
          companion.filePath,
          {
            cacheControl: false,
            dotfiles: 'allow',
            acceptRanges: false,
            etag: false,
          },
          (err) => {
            if (!err) return;
            const sendErr = err as SendFileError;
            if (!res.headersSent) {
              res.removeHeader('Content-Encoding');
              res.removeHeader('ETag');
              if (sendErr.code === 'ENOENT') {
                if (!negotiation.identityAllowed) {
                  res.removeHeader('Cache-Control');
                  res.status(406).type('text/plain').send('Not acceptable');
                  return;
                }
                res.sendFile(
                  options.filePath,
                  identitySendOptions,
                  (fallbackErr) => {
                    if (fallbackErr) {
                      options.onSendError(fallbackErr as SendFileError);
                    }
                  },
                );
                return;
              }
            }
            options.onSendError(sendErr);
          },
        );
        return;
      }
    }
  }

  if (!negotiation.identityAllowed) {
    res.vary('Accept-Encoding');
    res.removeHeader('Cache-Control');
    res.status(406).type('text/plain').send('Not acceptable');
    return;
  }

  res.sendFile(options.filePath, identitySendOptions, (err) => {
    if (err) options.onSendError(err as SendFileError);
  });
}

/**
 * Content-Security-Policy for the Web Shell HTML shell.
 *
 * Deliberately looser than a `default-src 'none'` static page: the real
 * UI loads same-origin module scripts plus the inline performance.measure
 * patch baked into `index.html`, runs shiki/mermaid (eval + wasm + blob
 * workers), pulls katex fonts/images as `data:`, and streams SSE
 * (`connect-src 'self'` plus the validated `?daemon=` origin from
 * `remoteDaemonConnectOrigins`; the client asks before connecting to an origin
 * it has not used). `frame-ancestors 'none'` + `X-Frame-Options: DENY`
 * still block clickjacking. Tightening `script-src` (drop `'unsafe-inline'`
 * via a hash, externalise the inline patch) is a follow-up, not a blocker for
 * a loopback-default local tool.
 */
const WEB_SHELL_CSP_DIRECTIVES = [
  "default-src 'self'",
  // Export previews embed SRI-verified assets as data URLs; child frames stay offline.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:",
  "style-src 'self' 'unsafe-inline' data:",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "media-src 'self' data:",
  "worker-src 'self' blob:",
  // base-uri does NOT fall back to default-src; lock it so an injected <base>
  // (the SPA renders AI-generated markdown) cannot repoint relative URLs to an
  // attacker origin.
  "base-uri 'none'",
];

export function buildWebShellPermissionsPolicy(): string {
  return [
    'camera=()',
    'microphone=(self)',
    'geolocation=()',
    'payment=()',
    'clipboard-write=(self)',
  ].join(', ');
}

/**
 * Build the Web Shell CSP. `frame-ancestors` defaults to `'none'` (the caller
 * also sets `X-Frame-Options: DENY`) to block clickjacking. When the daemon is
 * started with `--allow-origin chrome-extension://<id>`, those extension
 * origins are allowed to frame the shell so the extension can host the UI in a
 * Chrome side panel (issue #5626); X-Frame-Options is dropped in that case
 * since it can't express an allowlist.
 */
export function buildWebShellCsp(
  frameAncestors: readonly string[] = [],
  connectOrigins: readonly string[] = [],
): string {
  const fa = frameAncestors.length
    ? `frame-ancestors ${frameAncestors.join(' ')}`
    : "frame-ancestors 'none'";
  // PDF attachments use blob URLs; live previews pin their own child source.
  const frameSrc = 'frame-src http: https: blob:';
  const connectSrc = [
    "connect-src 'self'",
    ...connectOrigins,
    'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/',
    'https://unpkg.com/@qwen-code/',
  ].join(' ');
  return [...WEB_SHELL_CSP_DIRECTIVES, connectSrc, frameSrc, fa].join('; ');
}

/**
 * The `?daemon=` value read with the client's parser instead of `req.query`.
 *
 * Hardening against a configuration dependency, not a fix for a live defect.
 * Express 5 defaults `query parser` to `'simple'` (Node's `querystring`) and
 * nothing in this repo ever sets it, so `req.query['daemon']` never saw the
 * bracket folding `qs` produces and the previous read agreed with the client on
 * every shape a browser can send. Under `'extended'` it did not: `qs` folds
 * `?daemon[]=x` into `{ daemon: ['x'] }`, a key the client's
 * `URLSearchParams.get('daemon')` never reports, so taking `raw[0]` granted
 * `connect-src` for an origin the client never parsed — and for
 * `?daemon[]=A&daemon=B` it granted A while the client connected to B, leaving
 * the client's own target CSP-blocked. Measured over 38 query strings against
 * real sockets: 18 divergences under `extended`, 0 under `simple`, 0 after this
 * change under either. Reading the raw query with the client's own parser drops
 * the dependency on that setting altogether.
 */
export function requestedDaemonParam(originalUrl: string): string | null {
  const queryStart = originalUrl.indexOf('?');
  return new URLSearchParams(
    queryStart === -1 ? '' : originalUrl.slice(queryStart + 1),
  ).get('daemon');
}

/**
 * Repeated `?fanout=` values naming extra daemons the page connects to
 * simultaneously (multi-daemon view, #13727). Read with the client's own
 * parser for the same reasons as `requestedDaemonParam`; `getAll` keeps every
 * repeated value, and each value is validated individually by
 * `remoteDaemonConnectOrigins`.
 */
export function requestedFanoutParams(originalUrl: string): string[] {
  const queryStart = originalUrl.indexOf('?');
  const values = new URLSearchParams(
    queryStart === -1 ? '' : originalUrl.slice(queryStart + 1),
  ).getAll('fanout');
  return [...new Set(values)];
}

export function remoteDaemonConnectOrigins(value: string | null): string[] {
  if (!value) return [];
  try {
    const url = new URL(value);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !/^[a-z0-9._\-[\]:]+$/iu.test(url.hostname)
    ) {
      return [];
    }
    // A bracketed IPv6 host is not a valid CSP host-source (CSP3 host-part
    // excludes '[', ']' and ':'). The invalid source expression is ignored
    // while the rest of connect-src stays in effect, so it cannot grant the
    // connection. The client gate rejects a remote bracketed target for the
    // same reason; when the page itself is served from that origin, 'self'
    // already covers the connection.
    if (url.hostname.startsWith('[')) return [];
    const websocket = new URL(url.origin);
    websocket.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return [url.origin, websocket.origin];
  } catch {
    return [];
  }
}

/** Default (no-framing) Web Shell CSP. */
export const WEB_SHELL_CSP = buildWebShellCsp();

// The pre-auth discriminators live in the dependency-light
// `web-shell-preauth.ts` so the serve fast-path static closure
// (`server/self-origin.ts`) can use them without eagerly loading this
// module's express-static/CSP machinery. Re-exported here because this
// module remains their canonical import for the runtime app.
export {
  isDocumentNavigation,
  isPreAuthWebShellRequest,
} from './web-shell-preauth.js';

interface ManagedIndexCache {
  sourceHtml: string;
  identity: Buffer;
  br?: Buffer;
  gzip?: Buffer;
  etagBase: string;
}

async function buildManagedIndexCache(
  sourceHtml: string,
): Promise<ManagedIndexCache> {
  const injected = sourceHtml.replace(
    /<\/head>/iu,
    '<meta name="qwen-managed-app" content="true"></head>',
  );
  const identity = Buffer.from(injected, 'utf8');
  const etagBase = createHash('sha256')
    .update(identity)
    .digest('base64url')
    .slice(0, 16);
  const cache: ManagedIndexCache = { sourceHtml, identity, etagBase };
  if (identity.byteLength >= MANAGED_INDEX_COMPRESS_MIN_BYTES) {
    const [br, gz] = await Promise.all([
      brotliCompressAsync(identity, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: MANAGED_INDEX_BROTLI_QUALITY,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: identity.byteLength,
        },
      }),
      gzipAsync(identity, { level: zlibConstants.Z_BEST_COMPRESSION }),
    ]);
    if (br.byteLength < identity.byteLength) cache.br = br;
    if (gz.byteLength < identity.byteLength) cache.gzip = gz;
  }
  return cache;
}

/**
 * Build the `index.html` responder for a Web Shell dir. Sets the security
 * headers + a no-cache policy (a redeploy changes the hashed asset names
 * index.html references, so a stale shell would point at missing chunks; the
 * asset files themselves are immutable).
 */
function createSendIndex(
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): (req: Request, res: Response) => void {
  const indexPath = path.join(webShellDir, 'index.html');
  let managedCache: ManagedIndexCache | undefined;

  return (req: Request, res: Response): void => {
    const csp = buildWebShellCsp(frameAncestors, [
      ...(!managedApp
        ? [
            ...remoteDaemonConnectOrigins(
              requestedDaemonParam(req.originalUrl),
            ),
            ...requestedFanoutParams(req.originalUrl).flatMap(
              remoteDaemonConnectOrigins,
            ),
          ]
        : []),
      ...(desktopRelayEnabled ? ['http://127.0.0.1:47821'] : []),
    ]);
    res
      .status(200)
      .set('Content-Security-Policy', csp)
      .set('X-Content-Type-Options', 'nosniff')
      .set('Referrer-Policy', 'no-referrer')
      .set(
        // `microphone=(self)` lets the same-origin Web Shell document request
        // the mic for voice dictation (the prompt won't even appear under an
        // empty `microphone=()` allowlist). Camera/geolocation stay disabled:
        // the MCP App inner iframe is opaque-origin, so those grants cannot
        // work there, and this header also blocks delegating them to the
        // cross-origin sandbox.
        'Permissions-Policy',
        buildWebShellPermissionsPolicy(),
      )
      .set('Cache-Control', 'no-cache');
    // X-Frame-Options can't express an allowlist, so only send the hard DENY
    // when no extension is permitted to frame the shell; otherwise CSP
    // frame-ancestors (set above) governs framing.
    if (frameAncestors.length === 0) {
      res.set('X-Frame-Options', 'DENY');
    }
    if (managedApp) {
      void readFile(indexPath, 'utf8')
        .then(async (html) => {
          const entry =
            managedCache && managedCache.sourceHtml === html
              ? managedCache
              : await buildManagedIndexCache(html);
          managedCache = entry;
          if (res.headersSent || res.writableEnded) return;

          res.vary('Accept-Encoding');
          const negotiation = negotiateStaticEncoding(
            req.headers['accept-encoding'],
          );
          const hasRange = req.headers.range !== undefined;
          // Managed HTML only exposes a weak ETag and no strong Last-Modified,
          // so per RFC 9110 §13.1.5 any If-Range condition fails strong
          // comparison and must ignore Range in favor of a full 200 response.
          const applyRange = hasRange && req.headers['if-range'] === undefined;
          let encoding: StaticContentEncoding | undefined;
          let payload = entry.identity;
          if (!applyRange) {
            for (const candidate of negotiation.encodings) {
              const compressed = candidate === 'br' ? entry.br : entry.gzip;
              if (compressed) {
                encoding = candidate;
                payload = compressed;
                break;
              }
            }
          }
          if (!encoding && !negotiation.identityAllowed) {
            res.removeHeader('Cache-Control');
            res.status(406).type('text/plain').send('Not acceptable');
            return;
          }
          const etag = encoding
            ? `W/"${entry.etagBase}-${encoding}"`
            : `W/"${entry.etagBase}"`;
          res.setHeader('ETag', etag);
          if (req.fresh) {
            res.status(304).end();
            return;
          }
          if (applyRange) {
            const totalSize = entry.identity.byteLength;
            const parsed = req.range(totalSize);
            if (parsed === -1) {
              res
                .status(416)
                .set('Content-Range', `bytes */${totalSize}`)
                .type('text/plain')
                .send('Range Not Satisfiable');
              return;
            }
            if (
              Array.isArray(parsed) &&
              parsed.type === 'bytes' &&
              parsed.length === 1 &&
              parsed[0]
            ) {
              const { start, end } = parsed[0];
              const slice = entry.identity.subarray(start, end + 1);
              res
                .status(206)
                .type('html')
                .set('Accept-Ranges', 'bytes')
                .set('Content-Range', `bytes ${start}-${end}/${totalSize}`)
                .set('Content-Length', String(slice.byteLength));
              if (req.method === 'HEAD') {
                res.end();
                return;
              }
              res.end(slice);
              return;
            }
          }
          res.type('html');
          if (encoding) {
            res.setHeader('Content-Encoding', encoding);
          } else {
            res.setHeader('Accept-Ranges', 'bytes');
          }
          res.setHeader('Content-Length', String(payload.byteLength));
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          res.end(payload);
        })
        .catch(() => {
          if (!res.headersSent) {
            res.status(500).type('text/plain').send('Failed to load Web Shell');
          } else {
            res.end();
          }
        });
      return;
    }

    const onIndexSendError = (err: SendFileError): void => {
      // Log filesystem failures so an operator can see why the shell stopped
      // loading (EACCES/ESTALE on a network mount, a permissions change, or
      // a partial deploy).
      writeStderrLine(
        `qwen serve: Web Shell index send failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent) {
        res.status(500).type('text/plain').send('Failed to load Web Shell');
      } else {
        // Failed mid-stream (truncated/corrupt index.html): end the
        // half-written response instead of leaving the client on a 200 with a
        // partial body.
        res.end();
      }
    };

    void sendNegotiatedStaticFile(req, res, {
      rootDir: webShellDir,
      filePath: indexPath,
      allowNegotiation: true,
      onSendError: onIndexSendError,
    }).catch((err: unknown) => {
      onIndexSendError(err instanceof Error ? err : new Error(String(err)));
    });
  };
}

/**
 * Mount the Web Shell static assets BEFORE `bearerAuth`. The shell carries no
 * secrets and a browser cannot attach an `Authorization` header to a
 * `<script src>` subresource or an address-bar navigation, so gating these
 * would just break the UI. The front-end's own API calls still carry the
 * bearer via `getDaemonAuthHeaders()`.
 *
 *  - `GET /assets/*` — hashed, immutable build chunks (long-cache).
 *  - `GET /` and `GET /index.html` — the HTML shell, always (so `curl /`
 *    shows the UI too).
 *  - `GET /session/:id` and exact page paths in `WEB_SHELL_PAGE_PATHS`
 *    document navigations — the HTML shell, so a browser
 *    refresh can load before the front-end adds its bearer header.
 *  - `GET /manifest.webmanifest` and `GET /sw.js` — public PWA metadata and
 *    the origin-scoped worker, revalidated on every request.
 *
 * `GET /mcp-app-sandbox` is a separate pre-auth route mounted by
 * `mountMcpAppSandbox` (the iframe proxy, not the shell HTML).
 *
 * `isPreAuthWebShellRequest` encodes this same surface for the
 * deferred-runtime gate; keep the two in sync.
 *
 * Caller must have already verified `webShellDir` exists.
 */
export function mountWebShellAssets(
  app: Application,
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): void {
  const sendIndex = createSendIndex(
    webShellDir,
    frameAncestors,
    desktopRelayEnabled,
    managedApp,
  );
  const assetsDir = path.resolve(webShellDir, 'assets');
  app.use('/assets', (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    // Preserve express.static's mount-point redirect so bare `/assets`
    // (without trailing slash) answers 301 → `/assets/` (matching the warm
    // app and deferred-runtime gate tests) while `/assets/` falls through to 404.
    if (req.path === '/') {
      const queryIndex = req.originalUrl.indexOf('?');
      const originalPath =
        queryIndex === -1
          ? req.originalUrl
          : req.originalUrl.slice(0, queryIndex);
      const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex);
      if (!originalPath.endsWith('/')) {
        const location = `${originalPath.replace(/^\/+/u, '/')}/${query}`;
        res
          .status(301)
          .set('Content-Security-Policy', "default-src 'none'")
          .set('X-Content-Type-Options', 'nosniff')
          .set('Location', location)
          .type('text/plain')
          .send(`Redirecting to ${location}`);
        return;
      }
    }
    const relPath = resolveAssetRelativePath(req.path);
    if (!relPath) {
      next();
      return;
    }
    const filePath = path.resolve(assetsDir, relPath);
    if (!isPathInside(assetsDir, filePath)) {
      next();
      return;
    }
    const fileName = path.basename(filePath);
    // Vite content hashes are the only safe basis for immutable caching.
    // Future unhashed assets therefore revalidate by default instead of
    // silently inheriting a one-year lifetime.
    const contentAddressed = /-[a-zA-Z0-9_-]{8,}\.[^.]+$/u.test(fileName);
    const allowNegotiation = NEGOTIABLE_STATIC_EXTENSIONS.has(
      path.extname(fileName).toLowerCase(),
    );
    const onAssetError = (err: SendFileError): void => {
      if (res.headersSent) {
        res.end();
        return;
      }
      res.removeHeader('Cache-Control');
      if (err.status === 404 || err.code === 'ENOENT') {
        next();
        return;
      }
      // `send` surfaces client protocol conditions (unsatisfiable Range -> 416
      // with Content-Range, failed If-Match/If-Unmodified-Since -> 412)
      // through this callback; preserve them instead of masking as 500 while
      // keeping filesystem errors (e.g. 403 EACCES) on the 500 + log path.
      if (err.status === 412 || err.status === 416) {
        res.status(err.status);
        if (err.headers) res.set(err.headers);
        res.end();
        return;
      }
      writeStderrLine(
        `qwen serve: Web Shell asset send failed (${req.originalUrl}): ${err instanceof Error ? err.message : String(err)}`,
      );
      res.status(500).type('text/plain').send('Failed to load Web Shell asset');
    };
    void sendNegotiatedStaticFile(req, res, {
      rootDir: assetsDir,
      filePath,
      allowNegotiation,
      beforeSend: () => {
        res.setHeader(
          'Cache-Control',
          contentAddressed ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
      onNotFound: () => {
        next();
      },
      onSendError: onAssetError,
    }).catch((err: unknown) => {
      onAssetError(err instanceof Error ? err : new Error(String(err)));
    });
  });
  // A request still under /assets here is a missing chunk (e.g. a stale hashed
  // name after a redeploy) — return a clean 404 rather than letting it reach
  // the SPA fallback, which would answer a browser nav to /assets/<anything>
  // with a 200 index.html. (express.static's own `fallthrough: false` can't be
  // used: it forwards a 404 error to the catch-all error handler, which turns
  // it into a 500.)
  app.use('/assets', (req: Request, res: Response) => {
    // Quiet by default (a redeploy can briefly 404 many stale chunks); surface
    // it under serve debug mode so a white-screen shell has a diagnostic trail.
    if (isServeDebugMode()) {
      writeStderrLine(
        `qwen serve: Web Shell asset not found: ${req.originalUrl}`,
      );
    }
    res.status(404).type('text/plain').send('Not found');
  });
  app.get(['/', '/index.html'], (req: Request, res: Response) =>
    sendIndex(req, res),
  );
  app.get(
    [...WEB_SHELL_PAGE_PATHS, '/session/:id'],
    (req: Request, res: Response, next: NextFunction) => {
      if (!isDocumentNavigation(req)) return next();
      sendIndex(req, res);
    },
  );
  // Process-global public PWA files carry no daemon credentials or workspace data.
  for (const {
    route,
    contentType,
    serviceWorkerAllowed,
  } of WEB_SHELL_PWA_ASSETS) {
    const assetPath = path.join(webShellDir, route.slice(1));
    app.get(route, (req: Request, res: Response) => {
      res
        .set('Content-Type', contentType)
        .set('Cache-Control', 'no-cache')
        .set('X-Content-Type-Options', 'nosniff');
      if (serviceWorkerAllowed) res.set('Service-Worker-Allowed', '/');
      const onPwaError = (err: SendFileError): void => {
        if (res.headersSent) {
          res.end();
          return;
        }
        const status = err.status === 404 || err.code === 'ENOENT' ? 404 : 500;
        if (status === 500) {
          writeStderrLine(
            `qwen serve: Web Shell asset send failed (${route}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        res
          .status(status)
          .type('text/plain')
          .send(
            status === 404 ? 'Not found' : 'Failed to load Web Shell asset',
          );
      };
      void sendNegotiatedStaticFile(req, res, {
        rootDir: webShellDir,
        filePath: assetPath,
        allowNegotiation: true,
        onSendError: onPwaError,
      }).catch((err: unknown) => {
        onPwaError(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }
}

/**
 * Mount the SPA deep-link fallback for routes not explicitly mounted above.
 * Registered AFTER all API routes — just before the error handler — so real
 * routes, INCLUDING their `bearerAuth` 401s, always win and only genuine 404
 * misses fall through to the shell.
 *
 * This is what keeps a token-gated daemon honest: a navigation with an
 * attacker-controlled `Accept: text/html` to an authed route (e.g.
 * `/capabilities`, `/health` on a non-loopback bind) hits that route's real
 * response / 401, not this shell. Because real routes run first, no per-path
 * denylist is needed. The exceptions are exact page and `/session/:id` document
 * navigations, which `mountWebShellAssets` claims BEFORE auth so a browser
 * refresh can load the shell. That stays safe because the route matches a
 * exact page or single session path segment, serves only document navigations,
 * and never claims JSON API fetches (including `/goals`). API subpaths like
 * `/session/:id/status` still hit `bearerAuth`.
 *
 * Only GET/HEAD document navigations are claimed; API fetches send
 * `Accept: application/json`, fail `isDocumentNavigation`, and fall through to
 * the standard JSON 404.
 */
export function mountWebShellSpaFallback(
  app: Application,
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): void {
  const sendIndex = createSendIndex(
    webShellDir,
    frameAncestors,
    desktopRelayEnabled,
    managedApp,
  );
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!isDocumentNavigation(req)) return next();
    // Debug-only: lets an operator see deep-link navigations falling through to
    // the shell vs. hitting real routes (routing-misconfig / proxy diagnosis).
    if (isServeDebugMode()) {
      writeStderrLine(
        `qwen serve: Web Shell SPA fallback served for ${req.method} ${req.originalUrl}`,
      );
    }
    sendIndex(req, res);
  });
}
