/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lookup } from 'node:dns/promises';
import type { Application, Request, Response } from 'express';
import { isIP } from 'node:net';
import { Agent, ProxyAgent, type Dispatcher } from 'undici';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { resolveProxyUrlForTarget } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';
import {
  createPinnedLookup,
  isPrivateOutboundAddress,
  type PinnedTarget,
} from '../outbound-address-guard.js';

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
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

export interface ImageProxyDeps {
  maxBytes?: number;
  timeoutMs?: number;
  /** Max wait for active responses to finish before cached agents are force-destroyed. */
  disposeTimeoutMs?: number;
  env?: Readonly<NodeJS.ProcessEnv>;
}

interface AcquiredHopDispatcher {
  dispatcher: Dispatcher;
  release: () => void;
}

interface CachedProxyAgent {
  agent: ProxyAgent;
  active: number;
  onIdleAfterClose?: () => void;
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
    if (isPrivateOutboundAddress(host)) throw new Error('private address');
    return { hostname: host, addresses: [{ address: host, family: kind }] };
  }
  const records = await lookupWithSignal(host, signal);
  if (records.length === 0) throw new Error('unresolvable host');
  for (const { address } of records) {
    if (isPrivateOutboundAddress(address)) throw new Error('private address');
  }
  return { hostname: host, addresses: records };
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
): () => Promise<void> {
  const maxBytes = deps.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const disposeTimeoutMs = deps.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS;
  const env = deps.env ?? process.env;
  const proxyAgents = new Map<string, CachedProxyAgent>();
  let closed = false;
  let disposePromise: Promise<void> | undefined;

  const acquireHopDispatcher = (
    target: URL,
    pin: PinnedTarget,
  ): AcquiredHopDispatcher => {
    const proxyUrl = resolveProxyUrlForTarget(target, env);
    if (!proxyUrl) {
      const agent = new Agent({
        connect: { lookup: createPinnedLookup(pin) },
      });
      return {
        dispatcher: agent,
        release: () => {
          void agent.destroy().catch(() => {});
        },
      };
    }
    // Keep the validated hostname in CONNECT so domain-routing proxies and
    // corporate ACLs can match rules and undici preserves TLS SNI. Every hop
    // still passes assertPublicTarget before reaching the proxy.
    if (closed) {
      const agent = new ProxyAgent({ uri: proxyUrl, proxyTunnel: true });
      return {
        dispatcher: agent,
        release: () => {
          void agent.destroy().catch(() => {});
        },
      };
    }
    let entry = proxyAgents.get(proxyUrl);
    if (!entry) {
      entry = {
        agent: new ProxyAgent({ uri: proxyUrl, proxyTunnel: true }),
        active: 0,
      };
      proxyAgents.set(proxyUrl, entry);
    }
    const cached = entry;
    cached.active += 1;
    let released = false;
    return {
      dispatcher: cached.agent,
      release: () => {
        if (released) return;
        released = true;
        cached.active -= 1;
        if (closed && cached.active === 0) {
          cached.onIdleAfterClose?.();
          cached.onIdleAfterClose = undefined;
        }
      },
    };
  };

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
    let activeDispatcher: AcquiredHopDispatcher | undefined;
    const releaseActiveDispatcher = () => {
      activeDispatcher?.release();
      activeDispatcher = undefined;
    };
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
        // Direct hops create and destroy a per-hop pinned Agent; proxied hops
        // reuse the route's cached ProxyAgent per resolved proxy URL.
        releaseActiveDispatcher();
        activeDispatcher = acquireHopDispatcher(current, pin);
        // The DOM lib's RequestInit lacks `dispatcher`, but Node's fetch
        // honors an undici dispatcher at runtime.
        const init: RequestInit & { dispatcher: Dispatcher } = {
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'image/*' },
          dispatcher: activeDispatcher.dispatcher,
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
      releaseActiveDispatcher();
      res.off('close', onClose);
    }
  });

  return () => {
    disposePromise ??= (async () => {
      closed = true;
      const entries = [...proxyAgents.values()];
      proxyAgents.clear();
      await Promise.allSettled(
        entries.map(async (entry) => {
          if (entry.active > 0) {
            await new Promise<void>((resolve) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const settle = () => {
                if (timer !== undefined) {
                  clearTimeout(timer);
                  timer = undefined;
                }
                entry.onIdleAfterClose = undefined;
                resolve();
              };
              entry.onIdleAfterClose = settle;
              timer = setTimeout(settle, disposeTimeoutMs);
            });
          }
          await entry.agent.destroy();
        }),
      );
    })();
    return disposePromise;
  };
}
