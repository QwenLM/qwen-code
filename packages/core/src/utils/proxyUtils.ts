/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Normalizes a proxy URL to ensure it has a valid protocol prefix.
 *
 * Many proxy tools and environment variables provide proxy addresses without
 * a protocol prefix (e.g., "127.0.0.1:7860" instead of "http://127.0.0.1:7860").
 * This function adds the "http://" prefix if missing, since HTTP proxies are
 * the most common default.
 *
 * Note: Only HTTP and HTTPS proxies are supported. SOCKS proxies (socks://,
 * socks4://, socks4a://, socks5://, socks5h://) are NOT supported because the
 * underlying undici library does not support them.
 * See: https://github.com/nodejs/undici/issues/2224
 *
 * @param proxyUrl - The proxy URL to normalize
 * @returns The normalized proxy URL with protocol prefix, or undefined if input is undefined/empty
 * @throws Error if a SOCKS proxy URL is provided
 */
export function normalizeProxyUrl(
  proxyUrl: string | undefined,
): string | undefined {
  if (!proxyUrl) {
    return undefined;
  }

  const trimmed = proxyUrl.trim();
  if (!trimmed) {
    return undefined;
  }

  // Check if the URL already has a protocol prefix
  // Only support http and https protocols (undici limitation)
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Reject SOCKS proxies - undici does not support them.
  //
  // Any scheme in the socks family is matched, not just socks/socks4/socks5.
  // The `socks5h` and `socks4a` variants -- which ask the proxy to resolve
  // hostnames, and are what curl, proxychains and most tunnels emit -- were
  // missed by the narrower test, so `HTTPS_PROXY=socks5h://127.0.0.1:1080`
  // fell through to the http:// prefix below and produced
  // `http://socks5h://127.0.0.1:1080`. That parses as the host `socks5h` on
  // port 80, so the user saw an ENOTFOUND for a nonexistent host instead of
  // the actionable message this guard exists to give. A scheme starting with
  // `socks` is always a SOCKS proxy, and prefixing http:// to one is never
  // the right answer.
  if (/^socks[a-z0-9]*:\/\//i.test(trimmed)) {
    throw new Error(
      `SOCKS proxy is not supported. The underlying HTTP client (undici) only supports HTTP and HTTPS proxies. ` +
        `Please use an HTTP/HTTPS proxy instead, or set up a SOCKS-to-HTTP proxy converter. ` +
        `See: https://github.com/nodejs/undici/issues/2224`,
    );
  }

  // Add http:// prefix for proxy URLs without protocol
  // HTTP is the default for most proxy configurations
  return `http://${trimmed}`;
}

export function readProxyEnv(
  env: Readonly<NodeJS.ProcessEnv>,
  lowerKey: 'http_proxy' | 'https_proxy',
  upperKey: 'HTTP_PROXY' | 'HTTPS_PROXY',
): string | undefined {
  const raw = env[lowerKey] ?? env[upperKey];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function proxyForProtocol(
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

export function isExcludedByNoProxy(url: URL, noProxy: string): boolean {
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
    if (!entryHost) continue;
    if (entryPort && entryPort !== port) continue;
    if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrlForTarget(
  url: URL,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  const noProxy = env['no_proxy'] ?? env['NO_PROXY'] ?? '';
  if (isExcludedByNoProxy(url, noProxy)) return undefined;
  const rawProxy = proxyForProtocol(env, url.protocol);
  if (!rawProxy) return undefined;
  return normalizeProxyUrl(rawProxy);
}
