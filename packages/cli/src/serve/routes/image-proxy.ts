/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lookup } from 'node:dns/promises';
import type { Application, Request, Response } from 'express';
import { isIP } from 'node:net';
import { extractMappedIPv4 } from '@qwen-code/qwen-code-core/hooks/ssrfGuard.js';

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);
const MAX_REDIRECTS = 3;

export interface ImageProxyDeps {
  maxBytes?: number;
  timeoutMs?: number;
}

function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mappedV4 = extractMappedIPv4(lower);
    if (mappedV4 !== null) return isPrivateAddress(mappedV4);
    return (
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }
  return true;
}

async function assertPublicTarget(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('unsupported protocol');
  }
  if (url.username || url.password) throw new Error('credentials in url');
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new Error('unsupported port');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('private address');
    return;
  }
  const records = await lookup(host, { all: true, verbatim: true });
  if (records.length === 0) throw new Error('unresolvable host');
  for (const { address } of records) {
    if (isPrivateAddress(address)) throw new Error('private address');
  }
}

/**
 * `GET /image-proxy?url=<encoded>` — fetch a remote image server-side and
 * relay the bytes same-origin so the Web Shell CSP (`img-src 'self' data:
 * blob:`) can display it without the browser contacting the remote host.
 *
 * Ownership classification: process-global. Registered after `bearerAuth` and
 * not in the pre-auth static allowlist, so it inherits the daemon's standard
 * bearer policy (loopback without a configured token is locally trusted).
 * SSRF guards: http/https on port 80/443 only, no credentials, every resolved
 * address (and every redirect hop) must be public, image content types only
 * (SVG excluded), a byte cap and a deadline.
 */
export function registerImageProxyRoutes(
  app: Application,
  deps: ImageProxyDeps = {},
): void {
  const maxBytes = deps.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  app.get('/image-proxy', async (req: Request, res: Response) => {
    const raw = typeof req.query['url'] === 'string' ? req.query['url'] : '';
    let target: URL;
    try {
      target = new URL(raw);
      await assertPublicTarget(target);
    } catch {
      res.status(400).json({ error: 'invalid image url' });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let current = target;
      let upstream: globalThis.Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        upstream = await fetch(current, {
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'image/*' },
        });
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get('location');
          upstream.body?.cancel();
          if (!location || hop === MAX_REDIRECTS) {
            res.status(502).json({ error: 'too many redirects' });
            return;
          }
          current = new URL(location, current);
          try {
            await assertPublicTarget(current);
          } catch {
            res.status(400).json({ error: 'invalid image url' });
            return;
          }
          continue;
        }
        break;
      }
      if (!upstream || !upstream.ok) {
        upstream?.body?.cancel();
        res.status(502).json({ error: 'upstream fetch failed' });
        return;
      }
      const contentType = (upstream.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
        upstream.body?.cancel();
        res.status(415).json({ error: 'not an image content type' });
        return;
      }
      const declared = Number(upstream.headers.get('content-length') ?? 0);
      if (declared > maxBytes) {
        upstream.body?.cancel();
        res.status(413).json({ error: 'image too large' });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Content-Disposition', 'inline');
      if (!upstream.body) {
        res.end();
        return;
      }
      let sent = 0;
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sent += value.byteLength;
        if (sent > maxBytes) {
          reader.cancel();
          res.destroy();
          return;
        }
        res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      if (!res.headersSent)
        res.status(502).json({ error: 'image fetch failed' });
      else res.destroy();
    } finally {
      clearTimeout(timer);
    }
  });
}
