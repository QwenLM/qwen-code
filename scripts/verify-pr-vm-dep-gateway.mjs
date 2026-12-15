#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-owned read-only allowlist dependency gateway (vsock port 55, D3 / §12.4).
 *
 * Gives NIC-less `/verify-pr` microVMs read-only access to explicitly approved
 * npm, Maven, and browser mirrors without exposing arbitrary outbound proxies,
 * HTTP CONNECT tunnels, host services, private networks, link-local addresses,
 * or cloud metadata endpoints.
 *
 * Security invariants enforced outside the VM on every hop:
 *   - Read-only methods only (`GET`, `HEAD`); `CONNECT` and mutations refused.
 *   - Per-round token (`timingSafeEqual`) + host `tokenFile` revocation.
 *   - HTTPS + port 443 only by default; bare IP literals refused.
 *   - Single DNS resolution per hop (`all: true`); if ANY resolved IP is
 *     non-public (loopback, RFC1918, CGNAT/Aliyun metadata, link-local/AWS
 *     metadata, ULA, IPv4-mapped/NAT64/6to4/Teredo, multicast, reserved), the
 *     entire request is rejected fail-closed.
 *   - Pinned-IP direct connection (custom `lookup` callback + TLS `servername`
 *     pinning + `rejectUnauthorized: true`) eliminates DNS-rebinding TOCTOU.
 *   - Manual per-hop redirect validation (`maxRedirects = 5`).
 *   - Bounded concurrency, request count, single-response bytes, total bytes,
 *     and request/idle timeouts; sensitive client headers stripped upstream.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isEntryPoint } from './lib/entry-point.js';
import { isTokenFileRevoked } from './verify-pr-model-proxy.mjs';

export const DEFAULT_DEP_VSOCK_PORT = 55;
export const DEFAULT_MAX_CONNECTIONS = 16;
export const DEFAULT_MAX_REQUESTS = 500;
export const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;
const MAX_POLICY_EVENTS = 64;

export const DEFAULT_ALLOWED_MIRRORS = Object.freeze({
  npm: Object.freeze({
    baseUrl: 'https://registry.npmjs.org',
    allowedHosts: Object.freeze(['registry.npmjs.org']),
  }),
  npmmirror: Object.freeze({
    baseUrl: 'https://registry.npmmirror.com',
    allowedHosts: Object.freeze([
      'registry.npmmirror.com',
      'cdn.npmmirror.com',
      'registry.npmjs.org',
    ]),
  }),
  maven: Object.freeze({
    baseUrl: 'https://repo1.maven.org/maven2',
    allowedHosts: Object.freeze(['repo1.maven.org']),
  }),
  browser: Object.freeze({
    baseUrl: 'https://cdn.playwright.dev',
    allowedHosts: Object.freeze([
      'cdn.playwright.dev',
      'playwright.download.prss.microsoft.com',
      'playwright.azureedge.net',
      'playwright-akamai.azureedge.net',
      'playwright-verizon.azureedge.net',
    ]),
  }),
});

const SAFE_FORWARD_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'if-none-match',
  'if-modified-since',
  'range',
  'user-agent',
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ROUTE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const NUMERIC_IPV4_LIKE_RE =
  /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i;

function ipv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

const BLOCKED_IPV4_RANGES = [
  // [networkUint32, maskUint32, reason]
  [0x00000000, 0xff000000, 'unspecified-0/8'],
  [0x0a000000, 0xff000000, 'rfc1918-10/8'],
  [0x64400000, 0xffc00000, 'cgnat-100.64/10'], // includes Aliyun metadata 100.100.100.200
  [0x7f000000, 0xff000000, 'loopback-127/8'],
  [0xa9fe0000, 0xffff0000, 'link-local-169.254/16'], // includes cloud metadata 169.254.169.254
  [0xac100000, 0xfff00000, 'rfc1918-172.16/12'],
  [0xc0000000, 0xffffff00, 'ietf-protocol-192.0.0/24'],
  [0xc0000200, 0xffffff00, 'test-net-1-192.0.2/24'],
  [0xc0586300, 0xffffff00, '6to4-relay-192.88.99/24'],
  [0xc0a80000, 0xffff0000, 'rfc1918-192.168/16'],
  [0xc6120000, 0xfffe0000, 'benchmark-198.18/15'],
  [0xc6336400, 0xffffff00, 'test-net-2-198.51.100/24'],
  [0xcb007100, 0xffffff00, 'test-net-3-203.0.113/24'],
  [0xe0000000, 0xf0000000, 'multicast-224/4'],
  [0xf0000000, 0xf0000000, 'reserved-240/4'],
];

function expandIpv6Groups(rawIp) {
  const lower = rawIp.toLowerCase();
  if (lower.includes('%')) return null;

  let working = lower;
  // Convert trailing embedded IPv4 (e.g. ::ffff:169.254.169.254) into two hex groups.
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToUint32(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const fill = new Array(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

/**
 * Returns `{ blocked: boolean, reason: string | null }` for any IPv4 or IPv6
 * literal. Fails closed on unparseable, zone-qualified, loopback, private,
 * CGNAT/metadata, link-local, multicast, IPv4-mapped/NAT64/6to4/Teredo, and
 * non-global-unicast addresses.
 */
export function isBlockedIpAddress(rawIp) {
  if (typeof rawIp !== 'string') {
    return { blocked: true, reason: 'invalid-ip-type' };
  }
  const ip = rawIp.trim();
  if (!ip || ip.includes('%')) {
    return { blocked: true, reason: 'empty-or-zone-qualified-ip' };
  }
  const family = isIP(ip);
  if (family === 4) {
    const n = ipv4ToUint32(ip);
    if (n === null) return { blocked: true, reason: 'invalid-ipv4' };
    for (const [network, mask, reason] of BLOCKED_IPV4_RANGES) {
      if ((n & mask) >>> 0 === network >>> 0) {
        return { blocked: true, reason };
      }
    }
    return { blocked: false, reason: null };
  }
  if (family === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return { blocked: true, reason: 'invalid-ipv6' };
    const allZero = g.every((v) => v === 0);
    if (allZero) return { blocked: true, reason: 'ipv6-unspecified' };
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 1
    ) {
      return { blocked: true, reason: 'ipv6-loopback' };
    }
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0xffff
    ) {
      return { blocked: true, reason: 'ipv6-ipv4-mapped' };
    }
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0
    ) {
      return { blocked: true, reason: 'ipv6-ipv4-compatible' };
    }
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)
    ) {
      return { blocked: true, reason: 'ipv6-nat64' };
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
      return { blocked: true, reason: 'ipv6-discard' };
    }
    if ((g[0] & 0xfe00) === 0xfc00) {
      return { blocked: true, reason: 'ipv6-ula-private' };
    }
    if ((g[0] & 0xffc0) === 0xfe80) {
      return { blocked: true, reason: 'ipv6-link-local' };
    }
    if ((g[0] & 0xffc0) === 0xfec0) {
      return { blocked: true, reason: 'ipv6-site-local' };
    }
    if ((g[0] & 0xff00) === 0xff00) {
      return { blocked: true, reason: 'ipv6-multicast' };
    }
    if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) {
      return { blocked: true, reason: 'ipv6-ietf-special-2001::/23' };
    }
    if (g[0] === 0x2001 && g[1] === 0x0db8) {
      return { blocked: true, reason: 'ipv6-documentation' };
    }
    if (g[0] === 0x2002) {
      return { blocked: true, reason: 'ipv6-6to4' };
    }
    if ((g[0] & 0xe000) !== 0x2000) {
      return { blocked: true, reason: 'ipv6-non-global-unicast' };
    }
    return { blocked: false, reason: null };
  }
  return { blocked: true, reason: 'unparseable-ip' };
}

export function normalizeHostname(rawHost) {
  if (typeof rawHost !== 'string') return null;
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host || host.endsWith('.') || /[\s/\\@\0\r\n]/.test(host)) {
    return null;
  }
  return host;
}

/**
 * Validates protocol, port, and hostname allowlist for a target dependency URL.
 * Rejects credentials in URLs, bare/obfuscated IP literals, non-443 ports, and
 * non-allowlisted hosts.
 */
export function validateTargetUrl(
  rawUrl,
  {
    allowedHosts,
    allowedPorts = new Set([443]),
    allowInsecureHttp = false,
  } = {},
) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, category: 'host', reason: 'invalid-url' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, category: 'host', reason: 'userinfo-refused' };
  }
  if (parsed.protocol !== 'https:') {
    if (!(allowInsecureHttp && parsed.protocol === 'http:')) {
      return {
        ok: false,
        category: 'protocol',
        reason: `disallowed-protocol:${parsed.protocol}`,
      };
    }
  }
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (
    !Number.isSafeInteger(effectivePort) ||
    effectivePort < 1 ||
    effectivePort > 65535 ||
    !allowedPorts.has(effectivePort)
  ) {
    return {
      ok: false,
      category: 'port',
      reason: `disallowed-port:${effectivePort}`,
    };
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    return { ok: false, category: 'host', reason: 'invalid-hostname' };
  }
  if (isIP(hostname) !== 0 || NUMERIC_IPV4_LIKE_RE.test(hostname)) {
    return { ok: false, category: 'host', reason: 'ip-literal-refused' };
  }
  if (!allowedHosts || !allowedHosts.has(hostname)) {
    return {
      ok: false,
      category: 'host',
      reason: `host-not-allowlisted:${hostname}`,
    };
  }
  return {
    ok: true,
    url: parsed,
    hostname,
    port: effectivePort,
    protocol: parsed.protocol,
  };
}

/**
 * Performs a single DNS lookup for `hostname`, verifies EVERY returned address
 * is a public unicast IP, and returns the pinned address for direct connection
 * (preventing DNS-rebinding TOCTOU).
 */
export async function resolveAndValidateHost(
  hostname,
  {
    resolveHost = (h) => dnsLookup(h, { all: true, verbatim: true }),
    // Strictly for in-process loopback test fixtures; never exposed via CLI or env.
    unsafeDisableIpGuardForTest = false,
  } = {},
) {
  let records;
  try {
    records = await resolveHost(hostname);
  } catch (error) {
    return {
      ok: false,
      category: 'upstream',
      reason: `dns-lookup-failed:${error.code ?? error.message}`,
    };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, category: 'ip', reason: 'dns-returned-empty' };
  }
  const normalized = [];
  for (const rec of records) {
    const address =
      typeof rec === 'string'
        ? rec
        : typeof rec?.address === 'string'
          ? rec.address
          : '';
    const family = isIP(address);
    if (family !== 4 && family !== 6) {
      return {
        ok: false,
        category: 'ip',
        reason: `dns-invalid-address:${address}`,
      };
    }
    if (!unsafeDisableIpGuardForTest) {
      const check = isBlockedIpAddress(address);
      if (check.blocked) {
        return {
          ok: false,
          category: 'ip',
          reason: `blocked-ip:${address}(${check.reason})`,
        };
      }
    }
    normalized.push({ address, family });
  }
  return {
    ok: true,
    pinnedAddress: normalized[0].address,
    pinnedFamily: normalized[0].family,
    allAddresses: normalized,
  };
}

function timingSafeTokenEquals(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normalizeMirrorsConfig(
  mirrors,
  extraAllowedHosts = [],
  { allowInsecureHttp = false } = {},
) {
  const source = mirrors ?? DEFAULT_ALLOWED_MIRRORS;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('mirrors must be an object mapping route names to configs');
  }
  const normalizedMirrors = new Map();
  const allowedHosts = new Set();

  for (const [route, rawEntry] of Object.entries(source)) {
    if (!ROUTE_NAME_RE.test(route)) {
      throw new Error(`invalid dependency mirror route name: ${route}`);
    }
    const baseUrlStr =
      typeof rawEntry === 'string' ? rawEntry : rawEntry?.baseUrl;
    if (typeof baseUrlStr !== 'string' || !baseUrlStr.trim()) {
      throw new Error(`mirror ${route} requires a non-empty baseUrl`);
    }
    const parsed = new URL(baseUrlStr);
    if (parsed.username || parsed.password) {
      throw new Error(`mirror ${route} baseUrl must not embed credentials`);
    }
    if (
      parsed.protocol !== 'https:' &&
      !(allowInsecureHttp && parsed.protocol === 'http:')
    ) {
      throw new Error(
        `mirror ${route} baseUrl must use https: (got ${parsed.protocol})`,
      );
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host || isIP(host) !== 0 || NUMERIC_IPV4_LIKE_RE.test(host)) {
      throw new Error(
        `mirror ${route} baseUrl hostname must be a domain name (got ${parsed.hostname})`,
      );
    }
    allowedHosts.add(host);
    for (const builtin of Object.values(DEFAULT_ALLOWED_MIRRORS)) {
      const builtinHost = normalizeHostname(new URL(builtin.baseUrl).hostname);
      if (builtinHost === host) {
        for (const companion of builtin.allowedHosts) {
          const normCompanion = normalizeHostname(companion);
          if (normCompanion) allowedHosts.add(normCompanion);
        }
      }
    }
    const extra = Array.isArray(rawEntry?.allowedHosts)
      ? rawEntry.allowedHosts
      : [];
    for (const h of extra) {
      const norm = normalizeHostname(h);
      if (!norm || isIP(norm) !== 0 || NUMERIC_IPV4_LIKE_RE.test(norm)) {
        throw new Error(`invalid allowedHost for mirror ${route}: ${h}`);
      }
      allowedHosts.add(norm);
    }
    const basePath = parsed.pathname.replace(/\/+$/, '');
    normalizedMirrors.set(route, {
      route,
      origin: parsed.origin,
      basePath,
      baseUrl: `${parsed.origin}${basePath}`,
    });
  }
  for (const h of extraAllowedHosts) {
    const norm = normalizeHostname(h);
    if (!norm || isIP(norm) !== 0 || NUMERIC_IPV4_LIKE_RE.test(norm)) {
      throw new Error(`invalid allowedHost: ${h}`);
    }
    allowedHosts.add(norm);
  }
  if (normalizedMirrors.size === 0) {
    throw new Error(
      'dependency gateway requires at least one configured mirror',
    );
  }
  return { normalizedMirrors, allowedHosts };
}

function buildMirrorTargetUrl(mirror, rawSubpath) {
  if (typeof rawSubpath !== 'string' || /[\0\r\n\\#]/.test(rawSubpath)) {
    return null;
  }
  const qIdx = rawSubpath.indexOf('?');
  const pathPart = qIdx === -1 ? rawSubpath : rawSubpath.slice(0, qIdx);
  const queryPart = qIdx === -1 ? '' : rawSubpath.slice(qIdx);
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  if (/[\0\r\n\\]/.test(decoded)) return null;
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return null;
  }
  const normalizedSub = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  const candidate = `${mirror.origin}${mirror.basePath}${normalizedSub}${queryPart}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.origin !== mirror.origin) return null;
  if (
    mirror.basePath !== '' &&
    parsed.pathname !== mirror.basePath &&
    !parsed.pathname.startsWith(`${mirror.basePath}/`)
  ) {
    return null;
  }
  return parsed.toString();
}

function extractHeaderToken(req) {
  const direct = req.headers['x-qwen-dep-token'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const proxyAuth = req.headers['proxy-authorization'];
  if (typeof proxyAuth === 'string') {
    const bearer = proxyAuth.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return bearer[1];
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const bearer = auth.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return bearer[1];
  }
  return null;
}

/**
 * Creates a host-side allowlist-only read-only dependency gateway HTTP server.
 * Caller binds it to a per-round Unix domain socket (`v.sock_55` / `dg.sock`)
 * or loopback TCP port.
 */
export function createDependencyGateway({
  token,
  nonce,
  tokenFile = null,
  mirrors = DEFAULT_ALLOWED_MIRRORS,
  allowedHosts: extraAllowedHosts = [],
  allowedPorts = null,
  allowInsecureHttp = false,
  // Strictly for in-process loopback test fixtures; never exposed via CLI or env.
  unsafeDisableIpGuardForTest = false,
  resolveHost = (h) => dnsLookup(h, { all: true, verbatim: true }),
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('dependency gateway requires a non-empty token');
  }
  if (typeof nonce !== 'string' || !nonce.trim()) {
    throw new Error('dependency gateway requires a non-empty nonce');
  }
  for (const [label, val] of [
    ['maxConnections', maxConnections],
    ['maxRequests', maxRequests],
    ['maxResponseBytes', maxResponseBytes],
    ['maxTotalBytes', maxTotalBytes],
    ['requestTimeoutMs', requestTimeoutMs],
    ['idleTimeoutMs', idleTimeoutMs],
  ]) {
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new Error(`${label} must be a positive safe integer`);
    }
  }
  if (
    !Number.isSafeInteger(maxRedirects) ||
    maxRedirects < 0 ||
    maxRedirects > 10
  ) {
    throw new Error('maxRedirects must be an integer in 0..10');
  }

  const { normalizedMirrors, allowedHosts } = normalizeMirrorsConfig(
    mirrors,
    extraAllowedHosts,
    { allowInsecureHttp },
  );
  const portSet = new Set(
    allowedPorts ?? (allowInsecureHttp ? [443, 80] : [443]),
  );
  if (allowInsecureHttp) {
    for (const m of normalizedMirrors.values()) {
      const p = new URL(m.origin);
      const port = p.port ? Number(p.port) : p.protocol === 'https:' ? 443 : 80;
      portSet.add(port);
    }
  }

  const stats = {
    acceptedRequests: 0,
    bytesTransferred: 0,
    rejectedMethod: 0,
    rejectedAuth: 0,
    rejectedRevoked: 0,
    rejectedHost: 0,
    rejectedPort: 0,
    rejectedProtocol: 0,
    rejectedIp: 0,
    rejectedRedirect: 0,
    rejectedBudget: 0,
    upstreamErrors: 0,
    policyEvents: [],
  };
  let activeConnections = 0;
  let totalRequests = 0;

  const recordPolicy = (category, detail) => {
    if (stats.policyEvents.length < MAX_POLICY_EVENTS) {
      stats.policyEvents.push({ category, detail });
    }
  };

  const sendText = (res, status, text) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`${text}\n`);
  };

  const forwardWithValidation = (req, res, initialUrl, method, deadlineAt) => {
    let activeUpReq = null;
    let activeTotalTimer = null;
    let settled = false;
    let responseBytes = 0;

    const clearTimer = () => {
      if (activeTotalTimer !== null) {
        clearTimeout(activeTotalTimer);
        activeTotalTimer = null;
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      activeConnections = Math.max(0, activeConnections - 1);
    };

    const abortUpstream = () => {
      if (activeUpReq && !activeUpReq.destroyed) {
        activeUpReq.destroy();
      }
    };

    req.on('aborted', () => {
      abortUpstream();
      finish();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        abortUpstream();
      }
      finish();
    });

    const step = async (targetUrlStr, hopCount) => {
      if (settled || req.destroyed || res.destroyed) return;
      if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
        stats.rejectedRevoked += 1;
        recordPolicy('revoked', 'token-revoked-mid-redirect');
        sendText(res, 403, 'dependency gateway token revoked');
        finish();
        return;
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        stats.upstreamErrors += 1;
        sendText(res, 504, 'dependency gateway request deadline exceeded');
        finish();
        return;
      }

      const urlCheck = validateTargetUrl(targetUrlStr, {
        allowedHosts,
        allowedPorts: portSet,
        allowInsecureHttp,
      });
      if (!urlCheck.ok) {
        if (urlCheck.category === 'protocol') stats.rejectedProtocol += 1;
        else if (urlCheck.category === 'port') stats.rejectedPort += 1;
        else stats.rejectedHost += 1;
        if (hopCount > 0) stats.rejectedRedirect += 1;
        recordPolicy(urlCheck.category, urlCheck.reason);
        sendText(res, 403, `blocked dependency target: ${urlCheck.reason}`);
        finish();
        return;
      }

      const dnsCheck = await resolveAndValidateHost(urlCheck.hostname, {
        resolveHost,
        unsafeDisableIpGuardForTest,
      });
      if (settled || req.destroyed || res.destroyed) return;
      if (!dnsCheck.ok) {
        if (dnsCheck.category === 'ip') {
          stats.rejectedIp += 1;
          if (hopCount > 0) stats.rejectedRedirect += 1;
          recordPolicy('ip', dnsCheck.reason);
          sendText(res, 403, `blocked dependency IP: ${dnsCheck.reason}`);
        } else {
          stats.upstreamErrors += 1;
          recordPolicy('upstream', dnsCheck.reason);
          sendText(
            res,
            502,
            `dependency upstream resolution failed: ${dnsCheck.reason}`,
          );
        }
        finish();
        return;
      }

      const forwardHeaders = { host: urlCheck.url.host };
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (SAFE_FORWARD_REQUEST_HEADERS.has(lk) && v !== undefined) {
          forwardHeaders[lk] = v;
        }
      }

      const transport = urlCheck.protocol === 'https:' ? https : http;
      const verifiedList =
        Array.isArray(dnsCheck.allAddresses) && dnsCheck.allAddresses.length > 0
          ? dnsCheck.allAddresses
          : [
              {
                address: dnsCheck.pinnedAddress,
                family: dnsCheck.pinnedFamily,
              },
            ];
      const pinnedLookup = (_host, options, cb) => {
        const callback = typeof options === 'function' ? options : cb;
        const opts =
          typeof options === 'object' && options !== null ? options : {};
        if (opts.all) {
          callback(
            null,
            verifiedList.map((entry) => ({
              address: entry.address,
              family: entry.family,
            })),
          );
        } else {
          const preferred =
            opts.family === 4 || opts.family === 6
              ? (verifiedList.find((e) => e.family === opts.family) ??
                verifiedList[0])
              : (verifiedList.find((e) => e.family === 4) ?? verifiedList[0]);
          callback(null, preferred.address, preferred.family);
        }
      };

      const requestOpts = {
        agent: false,
        autoSelectFamily: true,
        protocol: urlCheck.protocol,
        hostname: urlCheck.hostname,
        port: urlCheck.port,
        path: `${urlCheck.url.pathname}${urlCheck.url.search}`,
        method,
        headers: forwardHeaders,
        lookup: pinnedLookup,
        timeout: Math.min(idleTimeoutMs, Math.max(1, deadlineAt - Date.now())),
        ...(urlCheck.protocol === 'https:'
          ? { servername: urlCheck.hostname, rejectUnauthorized: true }
          : {}),
      };

      clearTimer();
      activeTotalTimer = setTimeout(
        () => {
          abortUpstream();
          stats.upstreamErrors += 1;
          sendText(res, 504, 'dependency gateway request timed out');
          finish();
        },
        Math.max(1, deadlineAt - Date.now()),
      );

      let hopAbandoned = false;
      const upReq = transport.request(requestOpts, (upRes) => {
        const statusCode = upRes.statusCode ?? 502;
        if (REDIRECT_STATUSES.has(statusCode) && upRes.headers.location) {
          clearTimer();
          hopAbandoned = true;
          upReq.destroy();
          if (hopCount >= maxRedirects) {
            stats.rejectedRedirect += 1;
            recordPolicy('redirect', `too-many-redirects:${maxRedirects}`);
            sendText(
              res,
              403,
              'blocked dependency redirect: maxRedirects exceeded',
            );
            finish();
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(upRes.headers.location, urlCheck.url).toString();
          } catch {
            stats.rejectedRedirect += 1;
            recordPolicy('redirect', 'invalid-redirect-location');
            sendText(res, 403, 'blocked dependency redirect: invalid Location');
            finish();
            return;
          }
          step(nextUrl, hopCount + 1);
          return;
        }

        const declaredLen = Number(upRes.headers['content-length']);
        if (
          Number.isFinite(declaredLen) &&
          declaredLen > 0 &&
          (declaredLen > maxResponseBytes ||
            stats.bytesTransferred + declaredLen > maxTotalBytes)
        ) {
          clearTimer();
          hopAbandoned = true;
          upReq.destroy();
          stats.rejectedBudget += 1;
          recordPolicy(
            'budget',
            `content-length-exceeds-budget:${declaredLen}`,
          );
          sendText(res, 413, 'dependency response exceeds byte budget');
          finish();
          return;
        }

        const dynamicHop = new Set(HOP_BY_HOP_RESPONSE_HEADERS);
        const connHdr = upRes.headers.connection;
        if (typeof connHdr === 'string') {
          for (const tokenName of connHdr.split(',')) {
            const trimmed = tokenName.trim().toLowerCase();
            if (trimmed) dynamicHop.add(trimmed);
          }
        }
        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (!dynamicHop.has(k.toLowerCase()) && v !== undefined) {
            outHeaders[k] = v;
          }
        }
        stats.acceptedRequests += 1;
        res.writeHead(statusCode, outHeaders);

        upRes.on('data', (chunk) => {
          responseBytes += chunk.length;
          stats.bytesTransferred += chunk.length;
          if (
            responseBytes > maxResponseBytes ||
            stats.bytesTransferred > maxTotalBytes
          ) {
            clearTimer();
            hopAbandoned = true;
            stats.rejectedBudget += 1;
            recordPolicy('budget', 'stream-byte-budget-exceeded');
            upReq.destroy();
            res.destroy();
            finish();
            return;
          }
          if (!res.write(chunk)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
        });
        upRes.on('end', () => {
          clearTimer();
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          finish();
        });
        upRes.on('error', () => {
          if (hopAbandoned || settled) return;
          clearTimer();
          stats.upstreamErrors += 1;
          if (!res.headersSent) {
            sendText(res, 502, 'dependency upstream stream error');
          } else if (!res.destroyed) {
            res.destroy();
          }
          finish();
        });
      });

      activeUpReq = upReq;
      upReq.on('timeout', () => {
        if (hopAbandoned || settled) return;
        clearTimer();
        hopAbandoned = true;
        upReq.destroy();
        stats.upstreamErrors += 1;
        if (!res.headersSent) {
          sendText(res, 504, 'dependency upstream idle timeout');
        }
        finish();
      });
      upReq.on('error', (error) => {
        if (hopAbandoned || settled) return;
        clearTimer();
        stats.upstreamErrors += 1;
        recordPolicy(
          'upstream',
          `connect-error:${error.code ?? error.message}`,
        );
        if (!res.headersSent) {
          sendText(
            res,
            502,
            `dependency upstream error: ${error.code ?? error.message}`,
          );
        }
        finish();
      });
      upReq.end();
    };

    step(initialUrl, 0);
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '/';

    // 1. Health probe (no outbound network, echoes per-round nonce).
    if (method === 'GET' && rawUrl === '/__health') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(nonce);
      return;
    }

    // 2. Host tokenFile revocation check (fail-closed).
    if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
      stats.rejectedRevoked += 1;
      recordPolicy('revoked', 'token-revoked');
      sendText(res, 403, 'dependency gateway token revoked');
      return;
    }

    // 3. Read-only methods only, with no request body.
    if (method !== 'GET' && method !== 'HEAD') {
      stats.rejectedMethod += 1;
      recordPolicy('method', `disallowed-method:${method}`);
      sendText(res, 405, `only GET and HEAD are allowed (got ${method})`);
      return;
    }
    const reqContentLength = req.headers['content-length'];
    if (
      req.headers['transfer-encoding'] !== undefined ||
      (reqContentLength !== undefined &&
        String(reqContentLength).trim() !== '0')
    ) {
      stats.rejectedMethod += 1;
      recordPolicy('method', 'request-body-disallowed-on-read-only');
      sendText(res, 400, 'request body is not allowed on GET/HEAD');
      return;
    }

    // 4. Resolve either path-tokenized mirror route `/t/<token>/<route>/<path>`
    //    or header-authenticated allowlisted absolute URL.
    let targetUrl = null;
    if (rawUrl.startsWith('/t/')) {
      const rest = rawUrl.slice(3);
      const slash1 = rest.indexOf('/');
      if (slash1 <= 0) {
        stats.rejectedAuth += 1;
        sendText(res, 401, 'malformed path token route');
        return;
      }
      const pathToken = rest.slice(0, slash1);
      if (!timingSafeTokenEquals(pathToken, token)) {
        stats.rejectedAuth += 1;
        recordPolicy('auth', 'invalid-path-token');
        sendText(res, 401, 'unauthorized dependency gateway token');
        return;
      }
      const afterToken = rest.slice(slash1 + 1);
      const slash2 = afterToken.indexOf('/');
      const qIdx = afterToken.indexOf('?');
      let routeName;
      let subpath;
      if (slash2 === -1 && qIdx === -1) {
        routeName = afterToken;
        subpath = '/';
      } else if (slash2 !== -1 && (qIdx === -1 || slash2 < qIdx)) {
        routeName = afterToken.slice(0, slash2);
        subpath = afterToken.slice(slash2);
      } else {
        routeName = afterToken.slice(0, qIdx);
        subpath = `/${afterToken.slice(qIdx)}`;
      }
      const mirror = normalizedMirrors.get(routeName);
      if (!mirror) {
        stats.rejectedHost += 1;
        recordPolicy('host', `unknown-mirror-route:${routeName}`);
        sendText(res, 403, `unknown dependency mirror route: ${routeName}`);
        return;
      }
      targetUrl = buildMirrorTargetUrl(mirror, subpath);
      if (!targetUrl) {
        stats.rejectedHost += 1;
        recordPolicy('host', 'unsafe-mirror-subpath');
        sendText(res, 403, 'unsafe dependency mirror path');
        return;
      }
    } else if (/^https?:\/\//i.test(rawUrl)) {
      const hdrToken = extractHeaderToken(req);
      if (!timingSafeTokenEquals(hdrToken, token)) {
        stats.rejectedAuth += 1;
        recordPolicy('auth', 'invalid-header-token');
        sendText(res, 401, 'unauthorized dependency gateway token');
        return;
      }
      targetUrl = rawUrl;
    } else {
      stats.rejectedAuth += 1;
      sendText(
        res,
        401,
        'expected /__health, /t/<token>/<route>/<path>, or authenticated allowlisted URL',
      );
      return;
    }

    // 5. Enforce concurrency, request count, and total byte budgets.
    if (
      activeConnections >= maxConnections ||
      totalRequests >= maxRequests ||
      stats.bytesTransferred >= maxTotalBytes
    ) {
      stats.rejectedBudget += 1;
      recordPolicy('budget', 'request-or-connection-budget-exceeded');
      sendText(res, 429, 'dependency gateway budget exceeded');
      return;
    }

    activeConnections += 1;
    totalRequests += 1;
    forwardWithValidation(
      req,
      res,
      targetUrl,
      method,
      Date.now() + requestTimeoutMs,
    );
  });

  // Explicitly refuse HTTP CONNECT tunneling (arbitrary TCP tunnel).
  server.on('connect', (_req, clientSocket) => {
    stats.rejectedMethod += 1;
    recordPolicy('method', 'connect-tunnel-refused');
    try {
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nHTTP CONNECT tunneling is forbidden\n',
      );
    } catch {
      // Ignore write error on half-closed client socket.
    }
    clientSocket.destroy();
  });

  // Explicitly refuse HTTP Upgrade (e.g. WebSocket tunneling).
  server.on('upgrade', (_req, clientSocket) => {
    stats.rejectedMethod += 1;
    recordPolicy('method', 'upgrade-tunnel-refused');
    try {
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nHTTP Upgrade is forbidden\n',
      );
    } catch {
      // Ignore write error on half-closed client socket.
    }
    clientSocket.destroy();
  });

  server.headersTimeout = Math.min(idleTimeoutMs, 15_000);
  server.keepAliveTimeout = 5_000;

  server.getStats = () => ({
    ...stats,
    policyEvents: stats.policyEvents.map((e) => ({ ...e })),
  });
  server.routes = [...normalizedMirrors.keys()];
  server.allowedHosts = [...allowedHosts];
  return server;
}

export function parseDepGatewayArgs(argv) {
  const opts = {
    listen: '127.0.0.1',
    socketPath: null,
    tokenFile: null,
    npmMirror: null,
    allowedHosts: [],
    maxConnections: DEFAULT_MAX_CONNECTIONS,
    maxRequests: DEFAULT_MAX_REQUESTS,
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
  };
  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val === '' || val.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--listen') {
      opts.listen = take(arg, i);
      i += 1;
    } else if (arg === '--socket') {
      opts.socketPath = take(arg, i);
      i += 1;
    } else if (arg === '--token-file') {
      opts.tokenFile = take(arg, i);
      i += 1;
    } else if (arg === '--npm-mirror') {
      opts.npmMirror = take(arg, i);
      i += 1;
    } else if (arg === '--allow-host') {
      opts.allowedHosts.push(take(arg, i));
      i += 1;
    } else if (arg === '--max-requests') {
      const raw = take(arg, i);
      if (!/^[1-9]\d*$/.test(raw)) {
        throw new Error('--max-requests must be a positive integer');
      }
      opts.maxRequests = Number(raw);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseDepGatewayArgs(argv);
  } catch (error) {
    process.stderr.write(`verify-pr dep-gateway: ${error.message}\n`);
    process.exit(2);
  }
  const token = randomBytes(24).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const mirrors = { ...DEFAULT_ALLOWED_MIRRORS };
  if (opts.npmMirror) {
    const parsed = new URL(opts.npmMirror);
    mirrors.npm = {
      baseUrl: opts.npmMirror,
      allowedHosts: [parsed.hostname, ...opts.allowedHosts],
    };
  }
  const server = createDependencyGateway({
    token,
    nonce,
    tokenFile: opts.tokenFile,
    mirrors,
    allowedHosts: opts.allowedHosts,
    maxConnections: opts.maxConnections,
    maxRequests: opts.maxRequests,
    maxResponseBytes: opts.maxResponseBytes,
    maxTotalBytes: opts.maxTotalBytes,
  });
  const target = opts.socketPath ?? { host: opts.listen, port: 0 };
  server.listen(target, () => {
    const addr = server.address();
    const out = opts.socketPath
      ? { socketPath: opts.socketPath, token, nonce, routes: server.routes }
      : {
          host: addr.address,
          port: addr.port,
          token,
          nonce,
          routes: server.routes,
        };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2));
}
