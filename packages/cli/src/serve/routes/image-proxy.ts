/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lookup } from 'node:dns/promises';
import type { Application, Request, Response } from 'express';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, ProxyAgent, type Dispatcher } from 'undici';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import {
  expandIPv6Groups,
  extractMappedIPv4,
  isBlockedAddress,
} from '@qwen-code/qwen-code-core/hooks/ssrfGuard.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { normalizeProxyUrl } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';

const debugLogger = createDebugLogger('IMAGE_PROXY');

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
  if (protocol === 'http:') return httpProxy;
  if (protocol === 'https:') {
    return readProxyEnv(env, 'https_proxy', 'HTTPS_PROXY') ?? httpProxy;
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
    if (token === '*') return true;
    let hostToken = token;
    let entryPort = 0;
    const bracketed = /^(\[[^\]]+\])(?::(\d+))?$/.exec(token);
    if (bracketed) {
      hostToken = bracketed[1]!;
      entryPort = bracketed[2] ? Number.parseInt(bracketed[2], 10) : 0;
    } else if (token.indexOf(':') === token.lastIndexOf(':')) {
      const match = /^(.+):(\d+)$/.exec(token);
      if (match) {
        hostToken = match[1]!;
        entryPort = Number.parseInt(match[2]!, 10);
      }
    }
    const entryHost = stripIpv6Brackets(hostToken)
      .replace(/^\*?\./, '')
      .toLowerCase();
    if (!entryHost) continue;
    if (entryPort && entryPort !== port) continue;
    if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

function resolveProxyUrl(
  url: URL,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  const noProxy = env['no_proxy'] ?? env['NO_PROXY'] ?? '';
  if (isExcludedByNoProxy(url, noProxy)) return undefined;
  const rawProxy = proxyForProtocol(env, url.protocol);
  if (!rawProxy) return undefined;
  return normalizeProxyUrl(rawProxy);
}

function createHopDispatcher(
  target: URL,
  pin: PinnedTarget,
  env: Readonly<NodeJS.ProcessEnv>,
): Dispatcher {
  const proxyUrl = resolveProxyUrl(target, env);
  if (!proxyUrl) {
    return new Agent({
      connect: { lookup: createPinnedLookup(pin) },
    });
  }
  // Keep the validated hostname in CONNECT so domain-routing proxies and
  // corporate ACLs can match rules and undici preserves TLS SNI. Every hop
  // still passes assertPublicTarget before reaching the proxy.
  return new ProxyAgent({
    uri: proxyUrl,
    proxyTunnel: true,
  });
}

function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    // Delegate core's private/CGNAT/link-local partition first so new core
    // ranges propagate here, then add loopback and reserved/metadata/doc
    // ranges that core hooks intentionally allow or do not cover.
    if (isBlockedAddress(address)) return true;
    const [a, b, c] = address.split('.').map(Number);
    // Keep 192.0.0.0/24 narrow (Oracle Cloud metadata 192.0.0.192, NAT64
    // discovery 192.0.0.170) so public 192.0.64.0/18 hosts stay reachable.
    return (
      a === 127 ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    const mappedV4 = extractMappedIPv4(lower);
    if (mappedV4 !== null) return isPrivateAddress(mappedV4);
    if (isBlockedAddress(lower)) return true;
    const groups = expandIPv6Groups(lower);
    if (!groups) return true;
    const g0 = groups[0]!;
    const g1 = groups[1]!;
    // Allow only Global Unicast (2000::/3). This rejects ::/96 (unspecified,
    // loopback, deprecated IPv4-compatible), NAT64 (64:ff9b::/96 &
    // 64:ff9b:1::/48), discard (100::/64), ULA (fc00::/7), link-local
    // (fe80::/10), site-local (fec0::/10), and multicast (ff00::/8) numerically.
    if ((g0 & 0xe000) !== 0x2000) return true;
    // Exclude IPv4-embedding tunnels and reserved/documentation ranges inside
    // 2000::/3, mirroring packages/network-policy: 6to4 (2002::/16), the
    // 2001::/23 reserved block (Teredo 2001::/32, benchmarking 2001:2::/48,
    // ORCHID 2001:10::/28 & 2001:20::/28, 2001:1::/32, 2001:3::/32 — numeric so
    // WHATWG's `2001::` canonicalization cannot slip past), documentation
    // (2001:db8::/32), and 3fff::/20.
    if (g0 === 0x2002) return true;
    if (g0 === 0x2001 && g1 <= 0x01ff) return true;
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    if (g0 === 0x3fff && g1 <= 0x0fff) return true;
    return false;
  }
  return true;
}

// node:dns/promises.lookup ignores AbortSignal on Node 22, so race it against
// the request signal to bound request latency to the deadline. The underlying
// libuv getaddrinfo call itself cannot be cancelled once started.
function lookupWithSignal(
  host: string,
  signal: AbortSignal,
): Promise<Array<{ address: string; family: number }>> {
  const makeAbortError = () =>
    Object.assign(new Error('dns lookup aborted'), { name: 'AbortError' });
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    lookup(host, { all: true, verbatim: true }).then(
      (records) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(records);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function redactUrlForLog(raw: string): string {
  // Parse first so whitespace/newline-bearing credentials (which WHATWG URL
  // normalizes, unlike a whitespace-delimited regex) are stripped cleanly;
  // delegate malformed or multi-@ forms to the shared core redactor.
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
      return parsed.toString();
    }
    return redactUrlCredentials(raw);
  } catch {
    return redactUrlCredentials(
      raw.includes('@') ? raw.replace(/\s+/g, '%20') : raw,
    );
  }
}

export interface PinnedTarget {
  hostname: string;
  addresses: Array<{ address: string; family: number }>;
}

async function assertPublicTarget(
  url: URL,
  signal: AbortSignal,
): Promise<PinnedTarget> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('unsupported protocol');
  }
  if (url.username || url.password) throw new Error('credentials in url');
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new Error('unsupported port');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const kind = isIP(host);
  if (kind) {
    if (isPrivateAddress(host)) throw new Error('private address');
    return { hostname: host, addresses: [{ address: host, family: kind }] };
  }
  const records = await lookupWithSignal(host, signal);
  if (records.length === 0) throw new Error('unresolvable host');
  for (const { address } of records) {
    if (isPrivateAddress(address)) throw new Error('private address');
  }
  return { hostname: host, addresses: records };
}

type PinnedLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

// Mirrors packages/network-policy's resolveNetworkTarget pinned lookup: the
// connect-time lookup only ever yields addresses validated for this hop, so a
// second DNS answer (a TTL-0 rebinding responder) cannot steer the socket
// elsewhere. The `options.all` branch yields the full validated set so
// happy-eyeballs fallback to a later reachable answer still works.
export function createPinnedLookup(pin: PinnedTarget): LookupFunction {
  const lookup = (
    requestedHostname: string,
    // dns.lookup-compatible: callers may omit options and pass the callback
    // second, as the two-argument overload does.
    optionsOrCallback: { all?: boolean } | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback,
  ): void => {
    const callback =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback!;
    const options =
      typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    if (requestedHostname.replace(/^\[|\]$/g, '') !== pin.hostname) {
      const error = Object.assign(
        new Error('pinned lookup hostname mismatch'),
        {
          code: 'ENOTFOUND',
        },
      );
      callback(error, '', 0);
      return;
    }
    if (options.all) {
      callback(null, pin.addresses);
    } else {
      const selected = pin.addresses[0]!;
      callback(null, selected.address, selected.family);
    }
  };
  return lookup as LookupFunction;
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
 * address (and every redirect hop) must be public. Direct fetches pin the
 * upstream socket through an undici connect lookup so validation and connect
 * share one resolution. When the operator configures `HTTP_PROXY`/`HTTPS_PROXY`
 * (and `NO_PROXY` does not exclude the hop), the request tunnels through the
 * proxy via `CONNECT <hostname>:<port>` after `assertPublicTarget` passes,
 * keeping domain-routing proxies and TLS SNI working while delegating egress
 * resolution past the proxy boundary to the operator's proxy. Delegates core
 * ssrfGuard plus loopback/reserved IPv4
 * and Global Unicast `2000::/3` IPv6 excluding 6to4/Teredo/reserved ranges;
 * image content types only (SVG excluded); a byte cap (declared and streamed);
 * an absolute acquisition deadline raced
 * against DNS lookup and upstream headers, and a progress-resetting idle timer
 * while streaming to the browser. Cross-site fetch metadata is refused; a
 * client disconnect aborts the upstream pull and backpressure is honored.
 */
export function registerImageProxyRoutes(
  app: Application,
  deps: ImageProxyDeps = {},
): void {
  const maxBytes = deps.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const env = deps.env ?? process.env;
  app.get('/image-proxy', async (req: Request, res: Response) => {
    // A drive-by page can embed <img src=daemon/image-proxy>; image loads carry
    // no Origin, so the origin wall does not apply. Fetch metadata does.
    if (req.get('sec-fetch-site')?.trim().toLowerCase() === 'cross-site') {
      res.status(403).json({ error: 'cross-site request refused' });
      return;
    }
    const controller = new AbortController();
    // Acquisition (DNS + redirects + headers) runs under one absolute deadline;
    // once 200 headers are sent, the same timer becomes an idle timeout reset
    // on each chunk/drain so slow-but-progressing links can finish large images.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dispatcher: Dispatcher | undefined;
    const resetTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
    };
    resetTimer();
    // Stop pulling upstream bytes once the browser cancels the load.
    const onClose = () => controller.abort();
    res.on('close', onClose);
    try {
      const raw = typeof req.query['url'] === 'string' ? req.query['url'] : '';
      let target: URL;
      let pin: PinnedTarget;
      try {
        target = new URL(raw);
        pin = await assertPublicTarget(target, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        debugLogger.debug(
          'image-proxy rejected url:',
          redactUrlForLog(raw),
          error,
        );
        if (res.destroyed) return;
        res.status(400).json({ error: 'invalid image url' });
        return;
      }
      let current = target;
      let upstream: globalThis.Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        // One dispatcher per validated hop: direct hops pin the validated
        // address; proxied hops route through the operator's configured proxy.
        void dispatcher?.destroy().catch(() => {});
        dispatcher = createHopDispatcher(current, pin, env);
        // The DOM lib's RequestInit lacks `dispatcher`, but Node's fetch
        // honors an undici dispatcher at runtime.
        const init: RequestInit & { dispatcher: Dispatcher } = {
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'image/*' },
          dispatcher,
        };
        upstream = await fetch(current, init);
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get('location');
          void upstream.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECTS) {
            res.status(502).json({ error: 'too many redirects' });
            return;
          }
          current = new URL(location, current);
          try {
            pin = await assertPublicTarget(current, controller.signal);
          } catch (error) {
            if (controller.signal.aborted) throw error;
            debugLogger.debug(
              'image-proxy rejected redirect:',
              redactUrlForLog(current.toString()),
              error,
            );
            if (res.destroyed) return;
            res.status(400).json({ error: 'invalid image url' });
            return;
          }
          continue;
        }
        break;
      }
      if (!upstream || !upstream.ok) {
        debugLogger.debug('image-proxy upstream status:', upstream?.status);
        void upstream?.body?.cancel().catch(() => {});
        res.status(502).json({ error: 'upstream fetch failed' });
        return;
      }
      const contentType = (upstream.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
        void upstream.body?.cancel().catch(() => {});
        res.status(415).json({ error: 'not an image content type' });
        return;
      }
      const declared = Number(upstream.headers.get('content-length') ?? 0);
      if (declared > maxBytes) {
        void upstream.body?.cancel().catch(() => {});
        res.status(413).json({ error: 'image too large' });
        return;
      }
      if (res.destroyed || controller.signal.aborted) {
        void upstream.body?.cancel().catch(() => {});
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
      // Switch from acquisition deadline to per-progress idle timeout.
      resetTimer();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        resetTimer();
        sent += value.byteLength;
        if (sent > maxBytes) {
          debugLogger.debug('image-proxy stream cap exceeded:', sent);
          void reader.cancel().catch(() => {});
          res.destroy();
          return;
        }
        if (!res.write(Buffer.from(value))) {
          // Bound memory on a slow client; wake on drain, disconnect, or idle timeout.
          await new Promise<void>((resolve) => {
            if (controller.signal.aborted) {
              resolve();
              return;
            }
            const onWake = () => {
              res.off('drain', onWake);
              res.off('close', onWake);
              controller.signal.removeEventListener('abort', onWake);
              resolve();
            };
            res.once('drain', onWake);
            res.once('close', onWake);
            controller.signal.addEventListener('abort', onWake, { once: true });
          });
          if (controller.signal.aborted) {
            void reader.cancel().catch(() => {});
            if (!res.destroyed) res.destroy();
            return;
          }
          resetTimer();
        }
      }
      res.end();
    } catch (error) {
      debugLogger.debug('image-proxy fetch failed:', error);
      // A client disconnect aborts the pull; the socket is already gone.
      if (res.destroyed) return;
      if (!res.headersSent)
        res.status(502).json({ error: 'image fetch failed' });
      else res.destroy();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      void dispatcher?.destroy().catch(() => {});
      res.off('close', onClose);
    }
  });
}
