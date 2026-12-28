/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatcher } from 'undici';

import { createDebugLogger } from './debugLogger.js';
import {
  getCertificateAuthorities,
  withBunCertificateAuthorities,
} from './certificate-store.js';

const debugLogger = createDebugLogger('RUNTIME_FETCH');

type UndiciModule = typeof import('undici');

let undiciModule: UndiciModule | undefined;
let undiciModulePromise: Promise<UndiciModule> | undefined;

/**
 * Load undici behind a dynamic import so it stays out of the eager startup
 * closure (issue #7264). esbuild compiles the CJS undici package into a
 * default-only dynamic chunk (no named exports), while Node and vitest
 * expose named exports directly — unwrap only the default-only shape.
 */
export async function loadUndici(): Promise<UndiciModule> {
  undiciModulePromise ??= import('undici').then((mod) => {
    const keys = Object.keys(mod);
    if (keys.length === 1 && keys[0] === 'default') {
      return (mod as unknown as { default: UndiciModule }).default;
    }
    return mod;
  });
  return undiciModulePromise;
}

/**
 * Async entry points that lead to the synchronous dispatcher builders below
 * (content generator creation, preconnect) must await this before calling
 * them.
 */
export async function preloadRuntimeFetchModule(): Promise<void> {
  if (undiciModule) return;
  undiciModule = await loadUndici();
}

function requireUndici(): UndiciModule {
  if (!undiciModule) {
    throw new Error(
      'undici is not loaded yet; await preloadRuntimeFetchModule() before ' +
        'building runtime fetch options or dispatchers',
    );
  }
  return undiciModule;
}

/**
 * JavaScript runtime type
 */
export type Runtime = 'node' | 'bun' | 'unknown';

/**
 * Determine whether TLS certificate verification should be disabled for
 * outbound API connections.
 *
 * This is an opt-in escape hatch for self-hosted / lab environments that use
 * self-signed certificates. Because Qwen Code installs its own undici
 * dispatcher (to control timeouts), Node's global `NODE_TLS_REJECT_UNAUTHORIZED`
 * is not automatically honored by that dispatcher — this helper feeds the
 * setting back into the dispatcher's TLS connect options.
 *
 * Sources (any one enables it):
 * - `QWEN_TLS_INSECURE` env var (`1`/`true`/`yes`/`on`, case-insensitive).
 *   The `--insecure` CLI flag sets this.
 * - `NODE_TLS_REJECT_UNAUTHORIZED=0` (Node convention, for parity)
 *
 * WARNING: disabling verification removes protection against
 * man-in-the-middle attacks. Only use it for trusted, private endpoints.
 *
 * @returns true when certificate verification should be skipped
 */
export function isTlsVerificationDisabled(): boolean {
  const flag = process.env['QWEN_TLS_INSECURE'];
  if (flag !== undefined && /^(1|true|yes|on)$/i.test(flag.trim())) {
    return true;
  }
  return process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0';
}

/**
 * Detect the current JavaScript runtime
 */
export function detectRuntime(): Runtime {
  if (typeof process !== 'undefined' && process.versions?.['bun']) {
    return 'bun';
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    return 'node';
  }
  return 'unknown';
}

/**
 * Runtime fetch options for OpenAI SDK
 */
export type OpenAIRuntimeFetchOptions =
  | {
      fetchOptions?: {
        dispatcher?: Dispatcher;
        timeout?: false;
        tls?: {
          ca?: readonly string[];
        };
      };
      // Optional fetch override. When a custom dispatcher is being passed,
      // we pin this to the bundled undici's fetch so the dispatcher and
      // fetch share a single undici version — otherwise Node's built-in
      // fetch (newer undici) rejects a dispatcher from the bundled undici
      // with errors such as `invalid onError method`.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetch?: any;
    }
  | undefined;

/**
 * Runtime fetch options backed by a shared undici dispatcher.
 */
export type DispatcherFetchOptions = {
  fetchOptions?: {
    dispatcher?: Dispatcher;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch?: any;
};

/**
 * Runtime fetch options for Anthropic SDK
 */
export type AnthropicRuntimeFetchOptions = DispatcherFetchOptions;

/**
 * Runtime fetch options for Google GenAI (Gemini / Vertex) SDK
 */
export type GeminiRuntimeFetchOptions = DispatcherFetchOptions;

/**
 * SDK type identifier
 */
export type SDKType = 'openai' | 'anthropic' | 'gemini';

/**
 * Build runtime-specific fetch options for OpenAI SDK
 */
export function buildRuntimeFetchOptions(
  sdkType: 'openai',
  proxyUrl?: string,
): OpenAIRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options for Anthropic SDK
 */
export function buildRuntimeFetchOptions(
  sdkType: 'anthropic',
  proxyUrl?: string,
): AnthropicRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options for Google GenAI (Gemini / Vertex) SDK
 */
export function buildRuntimeFetchOptions(
  sdkType: 'gemini',
  proxyUrl?: string,
): GeminiRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options based on the detected runtime and SDK type
 * This function applies runtime-specific configurations to handle timeout differences
 * across Node.js and Bun, ensuring user-configured timeout works as expected.
 *
 * @param sdkType - The SDK type ('openai', 'anthropic', or 'gemini') to determine return type
 * @returns Runtime-specific options compatible with the specified SDK
 */
export function buildRuntimeFetchOptions(
  sdkType: SDKType,
  proxyUrl?: string,
):
  | OpenAIRuntimeFetchOptions
  | AnthropicRuntimeFetchOptions
  | GeminiRuntimeFetchOptions {
  const runtime = detectRuntime();

  // When using a custom dispatcher (proxy mode), disable undici timeouts (set to 0)
  // to let SDK's timeout parameter control the total request time. This ensures
  // user-configured timeouts work as expected for long-running requests.
  // When no proxy is configured, a bundled undici Agent with disabled timeouts
  // is used so local LLM backends (LM Studio, Ollama, etc.) are not limited
  // by undici's 300s default bodyTimeout.

  switch (runtime) {
    case 'bun': {
      // Bun: Disable built-in 300s timeout so SDK/stream timeouts govern the
      // request lifecycle, and forward merged OS/extra CA authorities via
      // `init.tls.ca` when they extend Bun's default store (required on Bun
      // 1.4.4 where native fetch ignores `tls.setDefaultCACertificates()`,
      // and a no-op when Bun 1.5.0's default store already covers all OS
      // roots or when `SSL_CERT_FILE`/`SSL_CERT_DIR` is set).
      // Bun's native fetch honors HTTP_PROXY, HTTPS_PROXY, and NO_PROXY from
      // the environment automatically.
      const bunFetch: typeof fetch = async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const tlsInit = withBunCertificateAuthorities(init);
        const bunFetchOptions: RequestInit = {
          ...tlsInit,
          // @ts-expect-error - Bun-specific timeout option
          timeout: false,
        };
        return fetch(input, bunFetchOptions);
      };

      if (sdkType === 'openai') {
        const authorities = getCertificateAuthorities();
        return {
          fetchOptions: {
            timeout: false,
            ...(authorities ? { tls: { ca: [...authorities] } } : {}),
          },
          fetch: bunFetch,
        };
      }
      return {
        fetch: bunFetch,
      };
    }

    case 'node': {
      // Node.js: Use a custom undici dispatcher with disabled timeouts in both
      // proxy and no-proxy paths so SDK timeout controls the total request time.
      // No-proxy uses a plain Agent (not ProxyAgent) for local LLM backends.
      return buildFetchOptionsWithDispatcher(sdkType, proxyUrl);
    }

    default: {
      // Unknown runtime: treat as Node.js-like environment.
      return buildFetchOptionsWithDispatcher(sdkType, proxyUrl);
    }
  }
}

/**
 * Cache of shared dispatcher instances keyed by proxy URL.
 * Ensures preconnect and SDK clients share the same connection pool.
 */
const dispatcherCache = new Map<string, Dispatcher>();

/**
 * Proxy dispatcher creation failure counts keyed by sanitized host.
 */
const proxyFailureCounts = new Map<string, number>();

/**
 * Fallback return value when no custom dispatcher is used.
 * OpenAI SDK accepts `undefined` for fetchOptions to use runtime built-in fetch;
 * Anthropic SDK and Google GenAI (Gemini) transport callers read properties from
 * the returned options object directly and require an empty object `{}`.
 */
const NO_DISPATCHER_FALLBACK = {
  openai: undefined,
  anthropic: {},
  gemini: {},
} as const;

/**
 * Get or create a shared undici dispatcher for the given proxy configuration.
 * The dispatcher is cached so that preconnect and subsequent SDK requests
 * share the same connection pool, enabling TCP+TLS connection reuse.
 *
 * @param proxyUrl - Proxy URL used to create a cached proxy dispatcher
 * @returns A cached undici dispatcher that honors NO_PROXY
 */
export function getOrCreateSharedDispatcher(
  proxyUrl: string,
  insecure: boolean = isTlsVerificationDisabled(),
): Dispatcher {
  // Secure and insecure dispatchers must not share a cache entry, otherwise a
  // preconnect warmed without the flag could hand a verifying dispatcher to a
  // client that expects verification disabled (or vice versa).
  const cacheKey = insecure ? `${proxyUrl}#insecure` : proxyUrl;
  const cached = dispatcherCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const { EnvHttpProxyAgent } = requireUndici();
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
    // EnvHttpProxyAgent can dispatch either directly or through a proxy.
    // `connect` covers a direct NO_PROXY connection, `requestTls` covers the
    // origin through a proxy, and `proxyTls` covers an HTTPS proxy itself.
    ...(insecure
      ? {
          connect: { rejectUnauthorized: false },
          requestTls: { rejectUnauthorized: false },
          proxyTls: { rejectUnauthorized: false },
        }
      : {}),
  });

  dispatcherCache.set(cacheKey, dispatcher);
  return dispatcher;
}

let resolvedProxyUrlForRuntimeFetch: string | undefined;

/**
 * Records the explicit proxy URL (`--proxy` / `settings.proxy`, resolved by
 * `Config.getProxy()`) at the moment the config installs the process-wide
 * proxy dispatcher. Paths without a Config reference — the MCP transport
 * fetch below — read it back so an explicitly configured proxy is honored
 * even off the global dispatcher.
 */
export function setResolvedProxyUrlForRuntimeFetch(
  proxyUrl: string | undefined,
): void {
  resolvedProxyUrlForRuntimeFetch = proxyUrl || undefined;
}

/**
 * Cached dispatcher for the MCP streamable HTTP fetch (#7147/#7195): the MCP
 * transport pins undici's own fetch with a dedicated dispatcher (Node's
 * bundled fetch stalls same-origin POSTs behind the transport's standalone
 * SSE stream), and that dispatcher must still honor proxies:
 *
 * - With an explicit `--proxy`/settings proxy (recorded via
 *   {@link setResolvedProxyUrlForRuntimeFetch}) it reuses the same cached
 *   proxy-aware dispatcher as the LLM path (`getOrCreateSharedDispatcher`),
 *   so MCP and LLM traffic share one pool and one timeout policy.
 * - Otherwise it uses a cached `EnvHttpProxyAgent` with no explicit URL,
 *   which honors `HTTP(S)_PROXY`/`NO_PROXY` from the environment and
 *   dispatches directly when none are set — with the same disabled
 *   header/body timeouts (a standalone SSE stream legitimately idles past
 *   undici's 300s defaults).
 */
export function getOrCreateMcpDispatcher(
  insecure: boolean = isTlsVerificationDisabled(),
): Dispatcher {
  if (resolvedProxyUrlForRuntimeFetch) {
    return getOrCreateSharedDispatcher(
      resolvedProxyUrlForRuntimeFetch,
      insecure,
    );
  }
  const cacheKey = insecure ? '__env_proxy__#insecure' : '__env_proxy__';
  const cached = dispatcherCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const { EnvHttpProxyAgent } = requireUndici();
  const dispatcher = new EnvHttpProxyAgent({
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
    ...(insecure
      ? {
          connect: { rejectUnauthorized: false },
          requestTls: { rejectUnauthorized: false },
          proxyTls: { rejectUnauthorized: false },
        }
      : {}),
  });
  dispatcherCache.set(cacheKey, dispatcher);
  return dispatcher;
}

/**
 * Reset the dispatcher cache (for testing only)
 * @internal
 */
export function resetDispatcherCache(): void {
  dispatcherCache.clear();
  proxyFailureCounts.clear();
  resolvedProxyUrlForRuntimeFetch = undefined;
}

/**
 * Extract hostname (with port) from a proxy URL for deduplication.
 *
 * This function extracts just the host part from a proxy URL, removing any
 * credentials. This allows different credentials for the same host to be
 * logged separately when dispatcher creation fails, enabling administrators
 * to diagnose credential issues.
 *
 * Examples:
 * - `http://user:pass@proxy.example.com:8080` → `proxy.example.com:8080`
 * - `https://proxy.example.com:8080` → `proxy.example.com:8080`
 *
 * @param proxyUrl - Proxy URL that may contain credentials
 * @returns Hostname with port (credentials removed)
 */
export function extractHostnameFromProxyUrl(proxyUrl: string): string {
  try {
    const url = new URL(proxyUrl);
    if (url.hostname) {
      return url.port ? `${url.hostname}:${url.port}` : url.hostname;
    }
  } catch {
    // Fall through to the regex fallback below.
  }

  const match = proxyUrl.match(/@([^:/\s]+)(:\d+)?/);
  return match ? match[1] + (match[2] ?? '') : redactProxyCredentials(proxyUrl);
}

function hasPlausibleProxyPort(host: string): boolean {
  const portMatch = host.match(/:(\d{1,5})$/);
  if (!portMatch) {
    return false;
  }

  const port = Number(portMatch[1]);
  return port >= 80 && port <= 65535;
}

function hasLocalOrProxyLikeHost(host: string): boolean {
  const hostWithoutPort = host.replace(/:\d{1,5}$/, '').toLowerCase();
  if (hostWithoutPort === 'localhost') {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostWithoutPort)) {
    return true;
  }
  return hostWithoutPort
    .split(/[.-]/)
    .some((label) => /^(proxy|gateway|gw|squid)\d*$/.test(label));
}

function hasNetworkErrorContext(message: string, offset: number): boolean {
  const context = message.slice(Math.max(0, offset - 80), offset).toLowerCase();
  return /\b(connect|dispatcher|econnrefused|econnreset|enotfound|etimedout|proxy|tunnel)\b/.test(
    context,
  );
}

function shouldRedactTokenOnlyCredential(
  host: string,
  message: string,
  offset: number,
): boolean {
  return (
    hasPlausibleProxyPort(host) &&
    (hasLocalOrProxyLikeHost(host) || hasNetworkErrorContext(message, offset))
  );
}

/**
 * Redact proxy credentials from error messages to prevent credential leakage.
 *
 * Per RFC 3986, userinfo cannot contain unencoded '@', so `[^/\s]*` correctly
 * matches only the userinfo portion without over-consuming hostname or unrelated '@'.
 * The /g flag ensures all credential occurrences in multi-line error chains are redacted.
 *
 * Two patterns are supported:
 * - With scheme: `http://user:pass@proxy.local` → `http://<redacted>@proxy.local`
 * - Without scheme (Node.js native errors): `token@proxy.local:8080` → `<redacted>@proxy.local:8080`
 *
 * Scheme-less token-only credentials are only redacted when the host has a
 * plausible proxy port and either local/proxy-like host structure or nearby
 * network-error context. This avoids mangling email or SSH-like strings such
 * as `git@github.com:22` and `user@example.com:123`.
 *
 * @param message - Error message that may contain proxy URLs with credentials
 * @returns Message with all proxy credentials replaced by '<redacted>'
 */
export function redactProxyCredentials(message: string): string {
  // Primary: match URLs with scheme (http://user:pass@host or https://user:pass@host)
  let result = message.replace(/\/\/[^/\s]*@/g, '//<redacted>@');
  // Fallback: match bare credential patterns without scheme (e.g., Node.js
  // native errors). Redact password-bearing userinfo, or token-only userinfo
  // when the host has an explicit non-low port that looks like a proxy endpoint
  // rather than an SSH port or email line reference.
  result = result.replace(
    /(^|[\s([=:])([^\s/@()[\]=]+@[^@\s/()[\]=]+)/g,
    (
      match,
      prefix: string,
      candidate: string,
      offset: number,
      message: string,
    ) => {
      const atIndex = candidate.indexOf('@');
      const userInfo = candidate.slice(0, atIndex);
      const host = candidate.slice(atIndex + 1);

      if (
        !userInfo.includes(':') &&
        !shouldRedactTokenOnlyCredential(host, message, offset)
      ) {
        return match;
      }

      return `${prefix}<redacted>@${host}`;
    },
  );
  return result;
}

/**
 * Redact proxy credentials from thrown SDK errors in-place where possible.
 *
 * Preserving or cloning from the original error object keeps SDK-specific
 * fields such as status, code, and retry metadata intact while preventing
 * proxy credentials from leaking through message, stack, logs, or upstream
 * crash reports.
 *
 * @param error - Error-like value that may contain proxy credentials
 * @returns A redacted error value, reusing the original object when writable
 */
export function redactProxyError(error: unknown): unknown {
  return redactProxyErrorValue(error, new WeakMap<object, unknown>());
}

function redactProxyErrorValue(
  error: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof error === 'string') {
    return redactProxyCredentials(error);
  }

  if (!error || typeof error !== 'object') {
    return error;
  }

  if (seen.has(error)) {
    return seen.get(error);
  }

  const errorRecord = error as {
    message?: unknown;
    stack?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  const redactedMessage =
    typeof errorRecord.message === 'string'
      ? redactProxyCredentials(errorRecord.message)
      : undefined;
  const redactedStack =
    typeof errorRecord.stack === 'string'
      ? redactProxyCredentials(errorRecord.stack)
      : undefined;
  let redactedCause: unknown = errorRecord.cause;
  let redactedErrors: unknown = errorRecord.errors;

  const messageUnchanged =
    redactedMessage === undefined || redactedMessage === errorRecord.message;
  const stackUnchanged =
    redactedStack === undefined || redactedStack === errorRecord.stack;

  if (
    messageUnchanged &&
    stackUnchanged &&
    errorRecord.cause === undefined &&
    errorRecord.errors === undefined
  ) {
    seen.set(error, error);
    return error;
  }

  const needsClone = shouldCloneForRedaction(error, errorRecord);

  if (needsClone) {
    const { clone, messageApplied } = createRedactedClone(
      error,
      redactedMessage,
    );
    seen.set(error, clone);

    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
    }

    cloneErrorWithRedactedFields(
      error,
      clone,
      messageApplied,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );
    return clone;
  }

  seen.set(error, error);

  try {
    if (redactedMessage !== undefined) {
      errorRecord.message = redactedMessage;
    }
    if (redactedStack !== undefined) {
      errorRecord.stack = redactedStack;
    }
    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
      errorRecord.cause = redactedCause;
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
      errorRecord.errors = redactedErrors;
    }
    return error;
  } catch {
    const { clone, messageApplied } = createRedactedClone(
      error,
      redactedMessage,
    );
    seen.set(error, clone);
    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
    }
    cloneErrorWithRedactedFields(
      error,
      clone,
      messageApplied,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );
    return clone;
  }
}

function isDomException(
  value: object,
): value is { name: string; message: string } {
  return (
    (typeof DOMException === 'function' && value instanceof DOMException) ||
    Object.prototype.toString.call(value) === '[object DOMException]'
  );
}

function createRedactedClone(
  error: object,
  redactedMessage: string | undefined,
): { clone: object; messageApplied: boolean } {
  // DOMException prototype accessors (.name, .message, .code) enforce an
  // internal WebIDL brand check in Node.js; Object.create(DOMException.prototype)
  // produces an unbranded object whose .name getter throws ERR_INVALID_THIS.
  if (isDomException(error) && typeof DOMException === 'function') {
    return {
      clone: new DOMException(redactedMessage ?? error.message, error.name),
      messageApplied: true,
    };
  }
  return {
    clone: Object.create(Object.getPrototypeOf(error)),
    messageApplied: false,
  };
}

function redactProxyErrorCollection(
  errors: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (!Array.isArray(errors)) {
    return redactProxyErrorValue(errors, seen);
  }

  if (seen.has(errors)) {
    return seen.get(errors);
  }

  const redactedErrors: unknown[] = [];
  seen.set(errors, redactedErrors);
  for (const error of errors) {
    redactedErrors.push(redactProxyErrorValue(error, seen));
  }
  return redactedErrors;
}

function shouldCloneForRedaction(
  error: object,
  errorRecord: {
    message?: unknown;
    stack?: unknown;
    cause?: unknown;
    errors?: unknown;
  },
): boolean {
  return (
    (typeof errorRecord.message === 'string' &&
      !canAssignProperty(error, 'message')) ||
    (typeof errorRecord.stack === 'string' &&
      !canAssignProperty(error, 'stack')) ||
    (errorRecord.cause !== undefined && !canAssignProperty(error, 'cause')) ||
    (errorRecord.errors !== undefined && !canAssignProperty(error, 'errors'))
  );
}

function canAssignProperty(target: object, key: PropertyKey): boolean {
  let current: object | null = target;

  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      if ('writable' in descriptor) {
        return descriptor.writable === true;
      }
      return typeof descriptor.set === 'function';
    }
    current = Object.getPrototypeOf(current);
  }

  return Object.isExtensible(target);
}

function cloneErrorWithRedactedFields(
  error: object,
  clone: object,
  messageApplied: boolean,
  redactedMessage: string | undefined,
  redactedStack: string | undefined,
  redactedCause: unknown,
  redactedErrors: unknown,
): void {
  const copiedKeys = new Set<PropertyKey>();
  for (const key of Reflect.ownKeys(error)) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if (!descriptor) {
      continue;
    }

    copiedKeys.add(key);
    const updatedDescriptor = getRedactedPropertyDescriptor(
      key,
      descriptor,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );

    try {
      Object.defineProperty(clone, key, updatedDescriptor);
    } catch {
      // Ignore non-critical metadata that cannot be copied.
    }
  }

  if (!messageApplied) {
    defineMissingRedactedValue(clone, copiedKeys, 'message', redactedMessage);
  }
  defineMissingRedactedValue(clone, copiedKeys, 'stack', redactedStack);
  defineMissingRedactedValue(clone, copiedKeys, 'cause', redactedCause);
  defineMissingRedactedValue(clone, copiedKeys, 'errors', redactedErrors);
}

function getRedactedPropertyDescriptor(
  key: PropertyKey,
  descriptor: PropertyDescriptor,
  redactedMessage: string | undefined,
  redactedStack: string | undefined,
  redactedCause: unknown,
  redactedErrors: unknown,
): PropertyDescriptor {
  const redactedValue =
    key === 'message'
      ? redactedMessage
      : key === 'stack'
        ? redactedStack
        : key === 'cause'
          ? redactedCause
          : key === 'errors'
            ? redactedErrors
            : undefined;

  if (redactedValue === undefined) {
    return { ...descriptor };
  }

  if ('value' in descriptor) {
    return { ...descriptor, value: redactedValue };
  }

  return {
    configurable: descriptor.configurable,
    enumerable: descriptor.enumerable,
    value: redactedValue,
    writable: true,
  };
}

function defineMissingRedactedValue(
  target: object,
  copiedKeys: Set<PropertyKey>,
  key: PropertyKey,
  value: unknown,
): void {
  if (value === undefined || copiedKeys.has(key)) {
    return;
  }

  try {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: false,
      value,
      writable: true,
    });
  } catch {
    // Ignore non-critical metadata that cannot be copied.
  }
}

function recordProxyFailure(hostname: string): number {
  const failureCount = (proxyFailureCounts.get(hostname) ?? 0) + 1;
  proxyFailureCounts.set(hostname, failureCount);
  return failureCount;
}

function buildFetchOptionsWithDispatcher(
  sdkType: SDKType,
  proxyUrl?: string,
):
  | OpenAIRuntimeFetchOptions
  | AnthropicRuntimeFetchOptions
  | GeminiRuntimeFetchOptions {
  const insecure = isTlsVerificationDisabled();
  const { Agent, fetch: undiciFetch } = requireUndici();
  // When no proxy is configured, use a cached plain undici Agent with disabled
  // timeouts (headersTimeout: 0, bodyTimeout: 0). This prevents undici's 300s
  // default bodyTimeout from aborting long-running requests to local LLM
  // backends (LM Studio, Ollama, llama.cpp, MLX). The Agent is cached for
  // connection pool reuse, matching the proxy path's caching behavior.
  if (!proxyUrl) {
    const NO_PROXY_KEY = insecure ? '__no_proxy__#insecure' : '__no_proxy__';
    let dispatcher = dispatcherCache.get(NO_PROXY_KEY);
    if (!dispatcher) {
      dispatcher = new Agent({
        headersTimeout: 0,
        bodyTimeout: 0,
        keepAliveTimeout: 60_000,
        // For a direct (non-proxy) Agent, `connect` options flow straight to
        // the TLS connector, so this disables upstream cert verification.
        ...(insecure ? { connect: { rejectUnauthorized: false } } : {}),
      });
      dispatcherCache.set(NO_PROXY_KEY, dispatcher);
    }
    return { fetchOptions: { dispatcher }, fetch: undiciFetch };
  }

  try {
    const dispatcher = getOrCreateSharedDispatcher(proxyUrl, insecure);
    // Pin fetch to undici's own implementation so the dispatcher and fetch
    // come from the same undici version. Node's bundled undici may differ in
    // major version from the packaged one (e.g. v8 vs v7), which
    // breaks dispatcher handler-interface checks (`invalid onError method`).
    // The no-proxy branch above also pins undiciFetch for consistency.
    return { fetchOptions: { dispatcher }, fetch: undiciFetch };
  } catch (error) {
    // Log dispatcher creation failure - requests will fallback to direct connection
    // bypassing the configured proxy. This is important for environments requiring
    // proxy for security controls (TLS inspection, traffic logging).
    // Log only the hostname (without credentials) to avoid credential leakage,
    // and do not deduplicate so that administrators can see each credential change
    // attempt's failure when debugging proxy issues.
    const hostname = extractHostnameFromProxyUrl(proxyUrl);
    const failureCount = recordProxyFailure(hostname);
    const failureLabel =
      failureCount === 1 ? 'first failure' : `failure #${failureCount}`;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const redactedMessage = redactProxyCredentials(errorMessage);
    const logMessage = `Failed to create proxy dispatcher for ${hostname} (${failureLabel}), falling back to direct connection: ${redactedMessage}`;
    debugLogger.warn(logMessage);
    // Dual logging: debugLogger writes to ~/.qwen/debug/ (for local debugging),
    // console.error writes to stderr (captured by container orchestrators and log aggregators).
    // This ensures visibility in production even when debug sessions are inactive.
    // eslint-disable-next-line no-console
    console.error(`[RUNTIME_FETCH] ${logMessage}`);
    return NO_DISPATCHER_FALLBACK[sdkType];
  }
}

/**
 * Perform a bounded, best-effort HEAD preconnect against `baseUrl`'s origin
 * using the shared undici dispatcher cached by `buildRuntimeFetchOptions` so
 * the subsequent LLM request reuses the warm TCP+TLS socket.
 *
 * Returns `true` on any HTTP response (including 401/404/405) and `false` on
 * error. Never throws.
 */
export async function preconnectRuntimeOrigin(
  baseUrl: string,
  proxyUrl?: string,
  timeoutMs = 2_000,
): Promise<boolean> {
  let origin: string;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    origin = parsed.origin;
  } catch {
    return false;
  }
  const boundedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 2_000;
  try {
    await preloadRuntimeFetchModule();
    const runtimeOptions = buildRuntimeFetchOptions('openai', proxyUrl);
    const dispatcher = runtimeOptions?.fetchOptions?.dispatcher;
    const signal = AbortSignal.timeout(boundedTimeoutMs);
    if (dispatcher) {
      // undici's `fetch()` defaults `reset = true` for HEAD requests, which
      // sends `Connection: close` and discards the freshly handshaked socket.
      // Use `undici.request(..., { reset: false })` on the exact cached
      // dispatcher so the TCP/TLS socket is returned to the keep-alive pool.
      const { request: undiciRequest } = requireUndici();
      const response = await undiciRequest(origin, {
        method: 'HEAD',
        reset: false,
        dispatcher,
        signal,
      });
      await response.body.dump().catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return true;
    }
    if (proxyUrl || detectRuntime() !== 'bun') {
      return false;
    }
    const fetchFn = (runtimeOptions?.fetch ?? globalThis.fetch) as (
      input: string,
      init?: RequestInit & Record<string, unknown>,
    ) => Promise<Response>;
    const response = await fetchFn(origin, {
      method: 'HEAD',
      redirect: 'manual',
      signal,
      ...(runtimeOptions?.fetchOptions ?? {}),
    });
    await response.arrayBuffer().catch(() => undefined);
    return true;
  } catch (error) {
    debugLogger.debug(
      `Runtime origin preconnect failed for ${origin}: ${
        error instanceof Error
          ? redactProxyCredentials(error.message)
          : String(error)
      }`,
    );
    return false;
  }
}
