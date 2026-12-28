/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler, Response } from 'express';
import { constants as zlibConstants, gzip } from 'node:zlib';

/**
 * Responses smaller than this skip compression: the gzip header/trailer (≈23
 * bytes) plus a compression pass cost more than the bytes they save on tiny
 * JSON payloads. Matches the 1 KiB default of the widely-deployed `compression`
 * middleware so behavior is familiar to reviewers.
 */
export const GZIP_MIN_RESPONSE_BYTES = 1024;

export interface GzipJsonResponsesOptions {
  /** Bodies shorter than this many bytes are sent as identity. */
  threshold?: number;
}

/**
 * Parse an `Accept-Encoding` header and report whether `gzip` is acceptable.
 *
 * Tokens are `coding[;q=weight]` separated by commas (RFC 9110 §12.5.3).
 * `gzip;q=0` (or `q=0.000`) explicitly disables gzip and must be honored even
 * when the literal "gzip" substring is present, which is why a plain substring
 * check is not enough. Unlisted weights default to 1 (acceptable).
 */
export function acceptsGzip(headerValue: unknown): boolean {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  for (const rawToken of headerValue.split(',')) {
    const parts = rawToken.trim().split(';');
    const coding = parts[0]?.trim().toLowerCase();
    if (coding !== 'gzip') continue;
    for (const param of parts.slice(1)) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const value = param
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      if (key === 'q' && Number.parseFloat(value) === 0) return false;
    }
    return true;
  }
  return false;
}

function isJsonContentType(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  // Covers `application/json` and `application/json; charset=utf-8` — the only
  // shapes Express's res.json emits.
  return contentType.toLowerCase().startsWith('application/json');
}

/** 204/304 (and any 1xx) responses have no body to compress. */
function isNoBodyStatus(statusCode: number): boolean {
  return (
    statusCode === 204 ||
    statusCode === 304 ||
    (statusCode >= 100 && statusCode < 200)
  );
}

/**
 * Attachment (Content-Disposition) and range (Content-Range) responses must be
 * delivered byte-exact: the filename handling, partial-content math, and
 * client-side download progress all assume the identity representation.
 */
function hasByteExactSemantics(res: Response): boolean {
  return (
    res.getHeader('Content-Disposition') !== undefined ||
    res.getHeader('Content-Range') !== undefined
  );
}

function coerceResponseBody(body: unknown): Buffer | undefined {
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  // Express 5 routes other shapes (objects, numbers) through res.json, which
  // re-enters res.send with the serialized string; nothing to do here.
  return undefined;
}

/**
 * Compress JSON API responses with gzip when the client asks for it (#6181).
 *
 * Web Shell session loads return multi-megabyte transcript JSON. On mobile /
 * bandwidth-constrained clients the uncompressed transfer is the dominant cost
 * of switching sessions, so the serve layer now negotiates gzip like any other
 * HTTP server. Browser `fetch` decompresses transparently — the client needs
 * no changes.
 *
 * Scope is deliberately narrow to keep the blast radius small:
 * - Mounted AFTER authentication and the rate limiter: 401/403/429 bodies are
 *   tiny and must not spend CPU on unauthenticated callers.
 * - Wraps `res.send` (the funnel Express's `res.json` flows through). SSE
 *   streams, `res.write`/`res.end` chunked responses, `res.sendFile`, and the
 *   Web Shell static/SPA mounts never pass through it and are untouched.
 * - Only `application/json` bodies at or above `threshold` bytes.
 * - Skips HEAD, no-body statuses, responses that already carry a
 *   `Content-Encoding`, and attachment/range downloads (byte-exact semantics).
 * - Compression runs on the async `zlib.gzip` callback path so the daemon's
 *   event loop keeps serving SSE frames while a large transcript is on the
 *   wire. Level stays at `Z_DEFAULT_COMPRESSION` (= 6): transcript JSON is
 *   highly repetitive text where level 6 captures nearly all of the win;
 *   higher levels cost noticeably more CPU on a local single-user daemon for
 *   marginal size savings.
 *
 * Every response that flows through the wrapper gets `Vary: Accept-Encoding`
 * so caches never reuse one client's identity/gzip representation for another.
 * On the compressed path any strong (or syntactically malformed) `ETag` is
 * dropped because strong ETags are representation-specific and cannot be
 * reused across identity and gzip encodings, whereas a syntactically valid
 * weak `ETag` (`W/"..."`) asserts semantic equivalence and is preserved
 * (RFC 9110 §8.8.3).
 */
export function gzipJsonResponses(
  options: GzipJsonResponsesOptions = {},
): RequestHandler {
  const threshold =
    options.threshold !== undefined && options.threshold >= 0
      ? options.threshold
      : GZIP_MIN_RESPONSE_BYTES;
  return function gzipJsonResponsesMiddleware(req, res, next) {
    if (!acceptsGzip(req.headers['accept-encoding'])) {
      // This client never negotiates gzip; leave its responses untouched
      // (zero per-request overhead, no Vary noise).
      next();
      return;
    }
    const originalSend = res.send.bind(res);
    res.send = function gzipAwareSend(body: unknown) {
      res.append('Vary', 'Accept-Encoding');
      const passthrough = (): Response => originalSend(body);
      const payload = coerceResponseBody(body);
      if (
        req.method === 'HEAD' ||
        res.headersSent ||
        res.writableEnded ||
        isNoBodyStatus(res.statusCode) ||
        res.getHeader('Content-Encoding') !== undefined ||
        hasByteExactSemantics(res) ||
        !isJsonContentType(res.getHeader('Content-Type')) ||
        payload === undefined ||
        payload.byteLength < threshold
      ) {
        return passthrough();
      }
      // This branch ends the response itself, so Express's `res.send` never
      // runs — and with it neither the ETag generation nor the `req.fresh`
      // 304 branch that live inside it. Without mirroring both here a
      // compressed response carries no validator and can never answer a
      // conditional GET, which turns `no-cache` into a full transfer per poll.
      // `no-store` forbids a client from keeping the response, so no validator
      // can ever come back: hashing here would be a synchronous pass over a
      // multi-megabyte body for a tag nothing may use.
      // `req.fresh` is false for every method but GET/HEAD, so a tag on a
      // write response can never be revalidated. HEAD already took the
      // passthrough above, leaving GET as the only method that reaches here
      // with a usable validator.
      const cacheControl = res.getHeader('Cache-Control');
      const storable =
        typeof cacheControl !== 'string' || !/\bno-store\b/i.test(cacheControl);
      if (
        storable &&
        req.method === 'GET' &&
        res.getHeader('ETag') === undefined
      ) {
        const etagFn = req.app.get('etag fn') as
          | ((body: Buffer, encoding?: string) => string | undefined)
          | undefined;
        const tag =
          typeof etagFn === 'function' ? etagFn(payload, 'utf8') : undefined;
        // Only a weak tag may label the gzip representation; a strong one is
        // representation-specific, so leave it to the strip below.
        if (typeof tag === 'string' && tag.startsWith('W/')) {
          res.setHeader('ETag', tag);
        }
      }
      // Take the 304 only for a validator this branch is willing to emit on
      // the compressed 200. A route's own strong tag is stripped there, so
      // answering 304 with it would label a gzip entry with an identity-only
      // validator (RFC 9110 §8.8.3) and skip that strip entirely.
      const validator = res.getHeader('ETag');
      const weakValidator =
        typeof validator === 'string' &&
        validator.startsWith('W/"') &&
        validator.endsWith('"');
      if (weakValidator && req.fresh) {
        res.status(304);
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
        res.removeHeader('Transfer-Encoding');
        res.end();
        return res;
      }
      // Z_DEFAULT_COMPRESSION keeps the CPU/size balance the zlib authors
      // tuned for text payloads (see the doc comment above).
      gzip(
        payload,
        { level: zlibConstants.Z_DEFAULT_COMPRESSION },
        (error, compressed) => {
          if (error || res.headersSent || res.writableEnded) {
            // Another writer already won the race; only recover when the
            // response is still open, otherwise stay silent to avoid a
            // double-send ERR_HTTP_HEADERS_SENT.
            if (!res.headersSent && !res.writableEnded) originalSend(body);
            return;
          }
          if (compressed.byteLength >= payload.byteLength) {
            // Incompressible payload — the identity body is smaller.
            originalSend(body);
            return;
          }
          // RFC 9110 §8.8.3: strong ETags are representation-specific and cannot
          // be reused across identity and gzip encodings, whereas weak ETags
          // (`W/"..."`) indicate semantic equivalence and remain valid under gzip.
          const currentEtag = res.getHeader('ETag');
          if (
            typeof currentEtag !== 'string' ||
            !currentEtag.startsWith('W/"') ||
            !currentEtag.endsWith('"')
          ) {
            res.removeHeader('ETag');
          }
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', String(compressed.byteLength));
          res.end(compressed);
        },
      );
      // res.send/res.json are chainable; the body is flushed asynchronously
      // by the gzip callback.
      return res;
    };
    next();
  };
}
