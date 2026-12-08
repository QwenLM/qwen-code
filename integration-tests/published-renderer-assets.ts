/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import tls from 'node:tls';

const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_CDN_TIMEOUT_MS = 15_000;
const DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS = 60_000;
const DEFAULT_PRIMARY_REGISTRY_TIMEOUT_MS = 180_000;
const DEFAULT_FALLBACK_REGISTRY_TIMEOUT_MS = 150_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface PublishedRendererAssetSpec {
  readonly file: string;
  readonly url: string;
  readonly integrity: string;
  readonly bytes: number;
}

export interface FetchBufferWithEnvProxyOptions {
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  readonly tlsOptions?: tls.ConnectionOptions;
}

export interface LoadPublishedRendererAssetsOptions {
  readonly packageName: string;
  readonly version: string;
  readonly assets: readonly PublishedRendererAssetSpec[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cacheDir?: string | null;
  readonly cdnTimeoutMs?: number;
  readonly mirrorRegistryTimeoutMs?: number;
  readonly registryTimeoutMs?: number;
  readonly maxRedirects?: number;
  readonly tlsOptions?: tls.ConnectionOptions;
  readonly fetchBytes?: (
    url: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<Buffer>;
  readonly extractFromTarball?: (
    tarball: Buffer,
    file: string,
    maxBytes: number,
  ) => Buffer;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function normalizeHostForComparison(rawHost: string): string {
  const unbracketed = stripIpv6Brackets(rawHost.trim().toLowerCase()).replace(
    /\.+$/,
    '',
  );
  if (isIP(unbracketed) === 6) {
    try {
      return stripIpv6Brackets(new URL(`http://[${unbracketed}]`).hostname);
    } catch {
      return unbracketed;
    }
  }
  return unbracketed;
}

function readNoProxy(env: NodeJS.ProcessEnv): string {
  const lower = env['no_proxy']?.trim();
  if (lower) return lower;
  return env['NO_PROXY']?.trim() ?? '';
}

export function shouldBypassProxy(
  targetUrl: URL,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawNoProxy = readNoProxy(env);
  if (!rawNoProxy) return false;

  const targetHost = normalizeHostForComparison(targetUrl.hostname);
  const targetPort =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  const targetIsIp = isIP(targetHost) !== 0;

  for (const rawEntry of rawNoProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;

    let entryHost = '';
    let entryPort = '';
    if (entry.startsWith('[')) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
      if (!match) continue;
      entryHost = match[1]!;
      entryPort = match[2] ?? '';
    } else {
      const firstColon = entry.indexOf(':');
      const lastColon = entry.lastIndexOf(':');
      if (firstColon === -1) {
        entryHost = entry;
      } else if (firstColon === lastColon) {
        entryHost = entry.slice(0, firstColon);
        const portCandidate = entry.slice(firstColon + 1);
        if (portCandidate && !/^\d+$/.test(portCandidate)) continue;
        entryPort = portCandidate;
      } else {
        // Bare IPv6 literal without port (e.g. `::1`).
        entryHost = entry;
      }
    }

    if (entryPort && entryPort !== targetPort) continue;

    const normalizedEntryHost = normalizeHostForComparison(
      entryHost.replace(/^\.+/, ''),
    );
    if (!normalizedEntryHost) continue;

    if (targetIsIp || isIP(normalizedEntryHost) !== 0) {
      if (targetHost === normalizedEntryHost) return true;
      continue;
    }

    if (
      targetHost === normalizedEntryHost ||
      targetHost.endsWith(`.${normalizedEntryHost}`)
    ) {
      return true;
    }
  }

  return false;
}

function parseHttpProxyUrl(raw: string | undefined): URL | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    ) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveProxyUrlForTarget(
  targetUrl: URL,
  env: NodeJS.ProcessEnv,
): URL | undefined {
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return undefined;
  }
  if (shouldBypassProxy(targetUrl, env)) return undefined;

  const candidates =
    targetUrl.protocol === 'https:'
      ? [
          env['https_proxy'],
          env['HTTPS_PROXY'],
          env['all_proxy'],
          env['ALL_PROXY'],
        ]
      : [
          env['http_proxy'],
          env['HTTP_PROXY'],
          env['all_proxy'],
          env['ALL_PROXY'],
        ];

  for (const raw of candidates) {
    const parsed = parseHttpProxyUrl(raw);
    if (parsed) return parsed;
  }
  return undefined;
}

function formatProxyAuthorization(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const decodePart = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const credentials = `${decodePart(proxyUrl.username)}:${decodePart(proxyUrl.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

function formatConnectAuthority(targetUrl: URL): string {
  const port =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  return `${targetUrl.hostname}:${port}`;
}

interface SingleHopResult {
  readonly statusCode: number;
  readonly location?: string;
  readonly body: Buffer;
}

function normalizeLocationHeader(
  header: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(header)) return header[0];
  return header;
}

function executeHttpRequest(
  targetUrl: URL,
  proxyUrl: URL | undefined,
  signal: AbortSignal,
  tlsOptions?: tls.ConnectionOptions,
): Promise<SingleHopResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanups: Array<() => void> = [];

    const runCleanups = () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        try {
          fn();
        } catch {
          // Best-effort resource cleanup.
        }
      }
    };

    const finishResolve = (result: SingleHopResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolvePromise(result);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      runCleanups();
      rejectPromise(error);
    };

    const abortError = (): Error => {
      if (signal.reason instanceof Error) return signal.reason;
      return new Error(`Request aborted: ${targetUrl.href}`);
    };

    const onAbort = () => {
      finishReject(abortError());
    };

    if (signal.aborted) {
      finishReject(abortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const attachResponseHandlers = (
      res: http.IncomingMessage,
      extraCleanup?: () => void,
    ) => {
      cleanups.push(() => res.destroy());
      const statusCode = res.statusCode ?? 0;
      const location = normalizeLocationHeader(res.headers.location);

      if (REDIRECT_STATUS_CODES.has(statusCode) && location) {
        finishResolve({ statusCode, location, body: Buffer.alloc(0) });
        res.resume();
        res.destroy();
        extraCleanup?.();
        return;
      }

      if (statusCode < 200 || statusCode >= 300) {
        finishResolve({ statusCode, location, body: Buffer.alloc(0) });
        res.resume();
        res.destroy();
        extraCleanup?.();
        return;
      }

      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        chunks.push(
          typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk),
        );
      });
      res.on('error', (error) => {
        finishReject(error);
      });
      res.on('end', () => {
        if (!res.complete) {
          finishReject(new Error(`Incomplete response from ${targetUrl.href}`));
          return;
        }
        finishResolve({
          statusCode,
          location,
          body: Buffer.concat(chunks),
        });
        extraCleanup?.();
      });
      res.on('close', () => {
        if (!settled && !res.complete) {
          finishReject(new Error(`Incomplete response from ${targetUrl.href}`));
        }
      });
    };

    const proxyAuth = proxyUrl ? formatProxyAuthorization(proxyUrl) : undefined;

    if (!proxyUrl) {
      const requestFn =
        targetUrl.protocol === 'https:' ? https.request : http.request;
      const requestOptions: https.RequestOptions = {
        protocol: targetUrl.protocol,
        hostname: stripIpv6Brackets(targetUrl.hostname),
        port:
          targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80'),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'GET',
        headers: { Host: targetUrl.host, Connection: 'close' },
        agent: false,
        ...(targetUrl.protocol === 'https:' ? tlsOptions : undefined),
      };
      const req = requestFn(requestOptions, (res) =>
        attachResponseHandlers(res, () => req.destroy()),
      );
      cleanups.push(() => req.destroy());
      req.on('error', finishReject);
      req.end();
      return;
    }

    if (targetUrl.protocol === 'http:') {
      const proxyRequestFn =
        proxyUrl.protocol === 'https:' ? https.request : http.request;
      const headers: http.OutgoingHttpHeaders = {
        Host: targetUrl.host,
        Connection: 'close',
      };
      if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth;
      const req = proxyRequestFn(
        {
          protocol: proxyUrl.protocol,
          hostname: stripIpv6Brackets(proxyUrl.hostname),
          port:
            proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80'),
          path: targetUrl.href,
          method: 'GET',
          headers,
          agent: false,
          ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
        },
        (res) => attachResponseHandlers(res, () => req.destroy()),
      );
      cleanups.push(() => req.destroy());
      req.on('error', finishReject);
      req.end();
      return;
    }

    // HTTPS target through HTTP/HTTPS proxy via CONNECT tunnel.
    const authority = formatConnectAuthority(targetUrl);
    const connectHeaders: http.OutgoingHttpHeaders = { Host: authority };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    const proxyRequestFn =
      proxyUrl.protocol === 'https:' ? https.request : http.request;

    const connectReq = proxyRequestFn({
      protocol: proxyUrl.protocol,
      hostname: stripIpv6Brackets(proxyUrl.hostname),
      port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80'),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      agent: false,
      ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
    });
    cleanups.push(() => connectReq.destroy());
    connectReq.on('error', finishReject);

    connectReq.on('connect', (proxyRes, tunnelSocket, head) => {
      if (settled) {
        tunnelSocket.destroy();
        return;
      }
      cleanups.push(() => tunnelSocket.destroy());
      tunnelSocket.on('error', finishReject);

      if (proxyRes.statusCode !== 200) {
        finishReject(
          new Error(
            `Proxy CONNECT ${authority} failed: HTTP ${proxyRes.statusCode ?? 0}`,
          ),
        );
        return;
      }

      if (head.length > 0) {
        tunnelSocket.unshift(head);
      }

      const rawHost = stripIpv6Brackets(targetUrl.hostname);
      const servername = isIP(rawHost) === 0 ? rawHost : undefined;
      let activeTlsSocket: tls.TLSSocket | undefined;

      // Do NOT pass `agent: false` alongside `createConnection`: Node's
      // ClientRequest instantiates a fresh default Agent on `agent: false`,
      // which bypasses `createConnection` and dials the target directly.
      // Leaving `agent` undefined with `createConnection` skips pooling and
      // sends the request exclusively over the upgraded tunnel socket.
      const tunneledReq = https.request(
        {
          protocol: 'https:',
          hostname: rawHost,
          port: targetUrl.port || '443',
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: { Host: targetUrl.host, Connection: 'close' },
          createConnection: () => {
            const tlsSocket = tls.connect({
              ...tlsOptions,
              socket: tunnelSocket,
              ...(servername ? { servername } : undefined),
            });
            activeTlsSocket = tlsSocket;
            cleanups.push(() => tlsSocket.destroy());
            tlsSocket.on('error', finishReject);
            return tlsSocket;
          },
        },
        (res) =>
          attachResponseHandlers(res, () => {
            activeTlsSocket?.destroy();
            tunnelSocket.destroy();
          }),
      );
      cleanups.push(() => tunneledReq.destroy());
      tunneledReq.on('error', finishReject);
      tunneledReq.end();
    });

    connectReq.end();
  });
}

export async function fetchBufferWithEnvProxy(
  url: string,
  options: FetchBufferWithEnvProxyOptions,
): Promise<Buffer> {
  const env = options.env ?? process.env;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const controller = new AbortController();
  let currentUrl = new URL(url);

  const onExternalAbort = () => {
    controller.abort(
      options.signal?.reason ??
        new Error(`Request aborted: ${currentUrl.href}`),
    );
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(
      new Error(
        `Request timed out after ${options.timeoutMs}ms: ${currentUrl.href}`,
      ),
    );
  }, options.timeoutMs);
  timer.unref?.();

  try {
    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw new Error(
          `Unsupported protocol for ${currentUrl.href}: ${currentUrl.protocol}`,
        );
      }
      const proxyUrl = resolveProxyUrlForTarget(currentUrl, env);
      const result = await executeHttpRequest(
        currentUrl,
        proxyUrl,
        controller.signal,
        options.tlsOptions,
      );

      if (REDIRECT_STATUS_CODES.has(result.statusCode) && result.location) {
        if (redirects === maxRedirects) {
          throw new Error(`${url}: too many redirects (>${maxRedirects})`);
        }
        currentUrl = new URL(result.location, currentUrl);
        continue;
      }

      if (result.statusCode < 200 || result.statusCode >= 300) {
        throw new Error(`${currentUrl.href}: HTTP ${result.statusCode}`);
      }
      return result.body;
    }

    throw new Error(`${url}: too many redirects (>${maxRedirects})`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export function resolveRegistryUrls(env: NodeJS.ProcessEnv): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const addCandidate = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (parsed.search || parsed.hash) return;
      const normalized = `${parsed.origin}${parsed.pathname}`.replace(
        /\/+$/,
        '',
      );
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    } catch {
      // Ignore malformed registry overrides and fall back to npmjs.
    }
  };

  addCandidate(env['npm_config_registry']);
  addCandidate(env['NPM_CONFIG_REGISTRY']);
  addCandidate(DEFAULT_REGISTRY_URL);
  return urls;
}

export function buildPackageTarballUrl(
  registryUrl: string,
  packageName: string,
  version: string,
): string {
  const base = registryUrl.replace(/\/+$/, '');
  const unscoped = packageName.includes('/')
    ? packageName.slice(packageName.lastIndexOf('/') + 1)
    : packageName;
  return `${base}/${packageName}/-/${unscoped}-${version}.tgz`;
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment === basename(segment) &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

export function resolvePublishedRendererCacheDir(
  env: NodeJS.ProcessEnv,
  version: string,
): string | undefined {
  if (!isSafePathSegment(version)) return undefined;

  const explicit = env['QWEN_TRANSCRIPT_RENDERER_CACHE_DIR']?.trim();
  if (explicit) return resolve(explicit, version);

  const xdgCache = env['XDG_CACHE_HOME']?.trim();
  if (xdgCache) {
    return join(xdgCache, 'qwen-code', 'published-renderer-cache', version);
  }

  const home = env['HOME']?.trim();
  if (home) {
    return join(
      home,
      '.cache',
      'qwen-code',
      'published-renderer-cache',
      version,
    );
  }

  const localAppData = env['LOCALAPPDATA']?.trim();
  if (localAppData) {
    return join(localAppData, 'qwen-code', 'published-renderer-cache', version);
  }

  const userProfile = env['USERPROFILE']?.trim();
  if (userProfile) {
    return join(
      userProfile,
      '.cache',
      'qwen-code',
      'published-renderer-cache',
      version,
    );
  }

  try {
    const fallbackHome = homedir();
    if (fallbackHome) {
      return join(
        fallbackHome,
        '.cache',
        'qwen-code',
        'published-renderer-cache',
        version,
      );
    }
  } catch {
    return undefined;
  }

  return undefined;
}

export function verifyPublishedAssetBytes(
  asset: Buffer,
  spec: Pick<PublishedRendererAssetSpec, 'file' | 'bytes' | 'integrity'>,
  sourceLabel: string,
): void {
  if (asset.byteLength !== spec.bytes) {
    throw new Error(
      `${sourceLabel} (${spec.file}): expected ${spec.bytes} bytes, got ${asset.byteLength}`,
    );
  }
  const actualIntegrity = `sha384-${createHash('sha384').update(asset).digest('base64')}`;
  if (actualIntegrity !== spec.integrity) {
    throw new Error(
      `${sourceLabel} (${spec.file}): expected integrity ${spec.integrity}, got ${actualIntegrity}`,
    );
  }
}

function cacheEntryFilename(spec: PublishedRendererAssetSpec): string {
  const hashTag = createHash('sha256')
    .update(spec.integrity)
    .digest('hex')
    .slice(0, 16);
  return `${spec.file}.${hashTag}`;
}

function readVerifiedCache(
  cacheDir: string,
  assets: readonly PublishedRendererAssetSpec[],
): Buffer[] | undefined {
  try {
    const loaded: Buffer[] = [];
    for (const spec of assets) {
      if (!isSafePathSegment(spec.file)) return undefined;
      const entryPath = join(cacheDir, cacheEntryFilename(spec));
      const data = readFileSync(entryPath);
      verifyPublishedAssetBytes(data, spec, `cache ${entryPath}`);
      loaded.push(data);
    }
    return loaded;
  } catch {
    return undefined;
  }
}

function writeVerifiedCache(
  cacheDir: string,
  assets: readonly PublishedRendererAssetSpec[],
  buffers: readonly Buffer[],
): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    for (let index = 0; index < assets.length; index += 1) {
      const spec = assets[index]!;
      if (!isSafePathSegment(spec.file)) continue;
      const targetPath = join(cacheDir, cacheEntryFilename(spec));
      const tmpPath = join(
        cacheDir,
        `.${cacheEntryFilename(spec)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        writeFileSync(tmpPath, buffers[index]!);
        renameSync(tmpPath, targetPath);
      } finally {
        rmSync(tmpPath, { force: true });
      }
    }
  } catch {
    // Caching is an optimization; read-only or contended cache directories must
    // never fail a test that already holds verified bytes in memory.
  }
}

function defaultExtractFromTarball(
  tarball: Buffer,
  file: string,
  maxBytes: number,
): Buffer {
  if (!isSafePathSegment(file)) {
    throw new Error(`Refusing to extract unsafe archive path: ${file}`);
  }
  return execFileSync('tar', ['-xOzf', '-', `package/${file}`], {
    input: tarball,
    maxBuffer: maxBytes + 1,
    timeout: 30_000,
  });
}

function formatErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message || error.name];
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    const suffix = code ? `${code}: ${cause.message}` : cause.message;
    if (suffix && !parts[0]!.includes(suffix)) parts.push(`cause: ${suffix}`);
  } else if (cause !== undefined) {
    parts.push(`cause: ${String(cause)}`);
  }
  return parts.join(' (') + (parts.length > 1 ? ')' : '');
}

export async function loadPublishedRendererAssets(
  options: LoadPublishedRendererAssetsOptions,
): Promise<Buffer[]> {
  const env = options.env ?? process.env;
  const cacheDir =
    options.cacheDir === null
      ? undefined
      : (options.cacheDir ??
        resolvePublishedRendererCacheDir(env, options.version));

  if (cacheDir) {
    const cached = readVerifiedCache(cacheDir, options.assets);
    if (cached) return cached;
  }

  const fetchBytes =
    options.fetchBytes ??
    ((url: string, timeoutMs: number, signal?: AbortSignal) =>
      fetchBufferWithEnvProxy(url, {
        timeoutMs,
        env,
        maxRedirects: options.maxRedirects,
        signal,
        tlsOptions: options.tlsOptions,
      }));
  const extractFromTarball =
    options.extractFromTarball ?? defaultExtractFromTarball;

  const failures: Array<{ label: string; error: unknown }> = [];
  const cdnTimeoutMs = options.cdnTimeoutMs ?? DEFAULT_CDN_TIMEOUT_MS;
  const cdnAbort = new AbortController();

  try {
    const assets = await Promise.all(
      options.assets.map(async (spec) => {
        try {
          const bytes = await fetchBytes(
            spec.url,
            cdnTimeoutMs,
            cdnAbort.signal,
          );
          verifyPublishedAssetBytes(bytes, spec, spec.url);
          return bytes;
        } catch (error) {
          cdnAbort.abort(error);
          throw error;
        }
      }),
    );
    if (cacheDir) writeVerifiedCache(cacheDir, options.assets, assets);
    return assets;
  } catch (cdnFailure) {
    cdnAbort.abort(cdnFailure);
    failures.push({ label: 'CDN', error: cdnFailure });
  }

  const registries = resolveRegistryUrls(env);
  const customMirrorCount = registries.filter(
    (registry) => registry !== DEFAULT_REGISTRY_URL,
  ).length;
  const hasCustomMirror = customMirrorCount > 0;
  const mirrorTimeoutMs =
    options.mirrorRegistryTimeoutMs ??
    (customMirrorCount > 0
      ? Math.floor(DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS / customMirrorCount)
      : DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS);

  for (const registry of registries) {
    const isDefaultRegistry = registry === DEFAULT_REGISTRY_URL;
    const timeoutMs =
      options.registryTimeoutMs ??
      (isDefaultRegistry
        ? hasCustomMirror
          ? DEFAULT_FALLBACK_REGISTRY_TIMEOUT_MS
          : DEFAULT_PRIMARY_REGISTRY_TIMEOUT_MS
        : mirrorTimeoutMs);
    const tarballUrl = buildPackageTarballUrl(
      registry,
      options.packageName,
      options.version,
    );
    try {
      const tarball = await fetchBytes(tarballUrl, timeoutMs);
      const assets = options.assets.map((spec) => {
        const extracted = extractFromTarball(tarball, spec.file, spec.bytes);
        verifyPublishedAssetBytes(extracted, spec, tarballUrl);
        return extracted;
      });
      if (cacheDir) writeVerifiedCache(cacheDir, options.assets, assets);
      return assets;
    } catch (registryFailure) {
      failures.push({ label: `npm (${registry})`, error: registryFailure });
    }
  }

  const details = failures
    .map(({ label, error }) => `  - ${label}: ${formatErrorDetail(error)}`)
    .join('\n');
  throw new AggregateError(
    failures.map(({ error }) => error),
    `Cannot load the published renderer from the CDN or npm:\n${details}`,
  );
}
