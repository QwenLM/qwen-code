/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage } from './errors.js';
import { delay } from './retry.js';
import {
  detectRuntime,
  isTlsVerificationDisabled,
  loadUndici,
} from './runtimeFetchOptions.js';
import { URL } from 'node:url';
import type { Agent } from 'undici';
import { resolveNetworkTarget } from './network-policy.js';

const PRIVATE_IP_RANGES = [
  /^10\./,
  /^127\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^192\.168\./,
  // IPv4 link-local (incl. cloud metadata endpoints) and CGNAT 100.64.0.0/10.
  /^169\.254\./,
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^::$/,
  // ULA fc00::/7 covers fc00: through fdff: (fd00: is the common prefix in
  // practice); link-local fe80::/10 covers fe80: through febf:.
  /^f[cd][0-9a-f]{2}:/i,
  /^fe[89ab][0-9a-f]:/i,
];

const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const FETCH_TROUBLESHOOTING_ERROR_CODES = new Set([
  ...TLS_ERROR_CODES,
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export class FetchError extends Error {
  constructor(
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

// Errors indicating the connection/TLS handshake itself failed — the class
// where falling back from an opportunistic https upgrade to the originally
// requested http URL is reasonable (e.g. an intranet FQDN that resolves to
// a private address and only serves plain http).
//
// Every member is an https→http downgrade trigger (tools/web-fetch.ts), so
// fetch.test.ts pins this set's exact membership in both directions. Note the
// ...TLS_ERROR_CODES spread is a shared-source coupling: TLS_ERROR_CODES also
// drives the user-facing TLS hint in shouldShowTlsHint, so adding a code there
// for hint purposes alone would silently widen the downgrade trigger.
/** @internal Exported for the membership pin in fetch.test.ts only. */
export const CONNECTION_LEVEL_ERROR_CODES: ReadonlySet<string> = new Set([
  ...TLS_ERROR_CODES,
  'ECONNREFUSED',
  'EPROTO',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  // Servers that don't speak TLS on 443 often reset during the handshake
  // rather than refusing the connection. Safe to include: the http fallback
  // only ever fires for URLs the caller requested as http.
  'ECONNRESET',
  'UND_ERR_SOCKET',
  // Filtered port 443 (silent drop): undici's own bounded connect timeout.
  // Deliberately NOT the full-budget ETIMEDOUT — that can fire mid-body on
  // a healthy https server, and a fallback there would double a worst-case
  // 60s wait for an ambiguous gain.
  'UND_ERR_CONNECT_TIMEOUT',
  // Port 443 unreachable at the network layer (ICMP host/net unreachable) —
  // the routing-level sibling of ECONNREFUSED, same fallback rationale.
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export function isConnectionLevelError(error: unknown): boolean {
  return (
    error instanceof FetchError &&
    error.code !== undefined &&
    CONNECTION_LEVEL_ERROR_CODES.has(error.code)
  );
}

// IPv4-mapped IPv6 (::ffff:a.b.c.d) — the URL API may normalize the tail to
// hex groups (::ffff:7f00:1), so translate back to dotted form for the IPv4
// range checks.
function mappedIpv4(hostname: string): string | undefined {
  const match = /^::ffff:(.+)$/i.exec(hostname);
  if (!match) return undefined;
  const tail = match[1]!;
  if (tail.includes('.')) return tail;
  const groups = tail.split(':');
  if (groups.length !== 2) return undefined;
  const hi = Number.parseInt(groups[0]!, 16);
  const lo = Number.parseInt(groups[1]!, 16);
  if (Number.isNaN(hi) || Number.isNaN(lo)) return undefined;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Classify a bare IP address (not a URL) against the private ranges.
 *
 * Hostname *text* only — a public-looking name whose A record points at a
 * private address is not caught here. Callers that hand fetched bytes to a
 * third party must resolve and pin the connection instead; see
 * `resolveNetworkTarget` in extension/network-policy.ts.
 */
function isPrivateAddress(address: string): boolean {
  // The URL API brackets IPv6 hostnames ([::1]); strip them so the IPv6
  // ranges above can actually match.
  const bare = address.replace(/^\[|\]$/g, '');
  const target = mappedIpv4(bare) ?? bare;
  return PRIVATE_IP_RANGES.some((range) => range.test(target));
}

export function isPrivateIp(url: string): boolean {
  try {
    return isPrivateAddress(new URL(url).hostname);
  } catch (_e) {
    return false;
  }
}

// Suffixes conventionally used for non-public hostnames. Getting this wrong
// only affects callers' https upgrades (an internal http host wrongly
// upgraded would fail to connect), so err on the side of matching more.
const INTERNAL_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.home.arpa'];

/** Generalizes isPrivateIp to hostnames that are never publicly routable. */
export function isPrivateHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname === 'host.docker.internal' ||
      // Single-label hostnames (intranet, ci, printserver) are never public.
      // IPv6 literals are bracketed and dot-free but CAN be public — they
      // are classified by isPrivateIp below, not by this heuristic.
      (!hostname.includes('.') && !hostname.startsWith('[')) ||
      INTERNAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
      isPrivateIp(url)
    );
  } catch {
    return false;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A redirect is followed silently only when it stays on the same host
 * (allowing a leading "www." to be added or removed), same protocol and
 * port, and carries no credentials. Anything else is surfaced to the
 * caller: WebFetch permission rules are domain-scoped, so silently
 * following a cross-host redirect would fetch from a domain the user
 * never approved.
 */
export function isPermittedRedirect(
  originalUrl: string,
  redirectUrl: string,
): boolean {
  try {
    const original = new URL(originalUrl);
    const redirect = new URL(redirectUrl);
    if (redirect.protocol !== original.protocol) return false;
    if (redirect.port !== original.port) return false;
    if (redirect.username || redirect.password) return false;
    const stripWww = (hostname: string) => hostname.replace(/^www\./, '');
    return stripWww(original.hostname) === stripWww(redirect.hostname);
  } catch {
    return false;
  }
}

export interface FetchPolicyOptions {
  /** Resolve and pin connections under the named network policy. */
  networkPolicy?: 'public' | 'allow-private';
  /** Budget for the entire transfer — headers AND body. */
  timeoutMs: number;
  /** Reject responses larger than this, before or during body read. */
  maxBytes: number;
  /** Same-host redirect hops to follow before erroring. */
  maxRedirects: number;
  /** Disable browser-style transient retries for API requests. */
  retryTransient?: boolean;
  /** Read bounded JSON error bodies for API callers that display business errors. */
  readErrorBody?: boolean;
  headers?: Record<string, string>;
  /** Caller cancellation (e.g. the tool's abort signal). */
  signal?: AbortSignal;
}

export interface FetchPolicyResponse {
  kind: 'response';
  status: number;
  statusText: string;
  contentType: string;
  /** Content-Disposition header, if any — carries the server's filename. */
  contentDisposition: string;
  retryAfter?: string;
  body: Buffer;
  /** URL after any followed same-host redirects. */
  finalUrl: string;
}

export interface FetchPolicyRedirect {
  kind: 'cross-host-redirect';
  originalUrl: string;
  redirectUrl: string;
  status: number;
}

export type FetchPolicyResult = FetchPolicyResponse | FetchPolicyRedirect;

// One retry, narrow triggers: transient blocks/rate limits and connection
// resets. Not 404s (deterministic), not timeouts (budget already spent).
const RETRYABLE_STATUSES = new Set([403, 429]);
// UND_ERR_SOCKET is undici's representation of a peer-closed/reset socket —
// the same class as ECONNRESET (see stream-transport-retry.ts).
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
]);
const RETRY_DELAY_MS = 500;

/**
 * Fetch with manual redirect handling, a full-transfer timeout, a byte cap
 * enforced while streaming, caller-abort wiring, and a single retry on
 * transient failures (403/429 statuses, connection resets). Uses the global
 * fetch so the process-wide proxy dispatcher (setGlobalDispatcher) applies
 * unless a public-only request supplies its own pinned, TLS-verified agent.
 * The timeout budget spans both attempts.
 */
export async function fetchWithPolicy(
  url: string,
  options: FetchPolicyOptions,
): Promise<FetchPolicyResult> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  // Maps an abort observed during the retry window to the caller's
  // cancellation or the timeout error; undefined when not aborted.
  const abortError = (): Error | undefined => {
    if (options.signal?.aborted) {
      return options.signal.reason instanceof Error
        ? options.signal.reason
        : new FetchError('Request aborted', 'ABORT_ERR');
    }
    if (timeoutSignal.aborted) {
      return new FetchError(
        `Request timed out after ${options.timeoutMs}ms`,
        'ETIMEDOUT',
      );
    }
    return undefined;
  };

  let first: FetchPolicyResult;
  try {
    first = await fetchPolicyAttempt(url, options, signal, timeoutSignal);
  } catch (error) {
    if (
      options.retryTransient !== false &&
      error instanceof FetchError &&
      error.code !== undefined &&
      RETRYABLE_ERROR_CODES.has(error.code) &&
      !signal.aborted
    ) {
      try {
        await delay(RETRY_DELAY_MS, signal);
      } catch {
        throw abortError() ?? error;
      }
      return fetchPolicyAttempt(url, options, signal, timeoutSignal);
    }
    throw error;
  }

  if (
    options.retryTransient !== false &&
    first.kind === 'response' &&
    RETRYABLE_STATUSES.has(first.status) &&
    !signal.aborted
  ) {
    try {
      await delay(RETRY_DELAY_MS, signal);
      return await fetchPolicyAttempt(url, options, signal, timeoutSignal);
    } catch {
      // Cancellation/timeout must win over "return the original response" —
      // the tool must report the abort, not a stale 403.
      const aborted = abortError();
      if (aborted) throw aborted;
      // The retry failed outright — the original response is still the most
      // informative outcome we have.
      return first;
    }
  }
  return first;
}

async function fetchPolicyAttempt(
  url: string,
  options: FetchPolicyOptions,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<FetchPolicyResult> {
  const wrapAbort = (error: unknown): never => {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new FetchError('Request aborted', 'ABORT_ERR');
    }
    if (timeoutSignal.aborted) {
      throw new FetchError(
        `Request timed out after ${options.timeoutMs}ms`,
        'ETIMEDOUT',
      );
    }
    if (error instanceof FetchError) throw error;
    const code =
      getErrorCode(error) ??
      (error instanceof Error
        ? getErrorCode((error as Error & { cause?: unknown }).cause)
        : undefined);
    throw new FetchError(
      getErrorMessage(error),
      // A multi-address connect failure arrives as an AggregateError whose
      // top-level code is only the FIRST attempt's, so a whitelisted attempt
      // masked by a non-whitelisted one (e.g. ETIMEDOUT) must still classify
      // as connection-level — otherwise the https→http fallback depends on
      // address-attempt order (issue #12720).
      findConnectionLevelCode(error) ?? code,
    );
  };

  let currentUrl = url;
  for (let hop = 0; hop <= options.maxRedirects; hop++) {
    let dispatcher: Agent | undefined;
    try {
      let request = fetch;
      if (options.networkPolicy) {
        if (detectRuntime() !== 'node')
          throw new FetchError(
            'Network requests require Node.js for DNS-pinned connections.',
          );
        const target = await resolveNetworkTarget(
          currentUrl,
          options.networkPolicy,
          signal,
        );
        const undici = await loadUndici();
        dispatcher = new undici.Agent({
          connect: { lookup: target.lookup, rejectUnauthorized: true },
        });
        request = undici.fetch as unknown as typeof fetch;
      }
      let response: Response;
      try {
        const init: RequestInit & { dispatcher?: Agent } = {
          signal,
          headers: options.headers,
          redirect: 'manual',
          ...(dispatcher ? { dispatcher } : {}),
        };
        response = await request(currentUrl, init);
      } catch (error) {
        return wrapAbort(error);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new FetchError('Redirect response missing Location header');
        }
        let redirectUrl: string;
        try {
          redirectUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new FetchError(
            `Redirect response has a malformed Location header: ${location}`,
          );
        }
        if (!isPermittedRedirect(currentUrl, redirectUrl)) {
          return {
            kind: 'cross-host-redirect',
            originalUrl: currentUrl,
            redirectUrl,
            status: response.status,
          };
        }
        currentUrl = redirectUrl;
        continue;
      }

      const failed = response.status < 200 || response.status >= 300;
      const responseInfo = {
        kind: 'response' as const,
        status: response.status,
        statusText: response.statusText,
        contentType: response.headers.get('content-type') ?? '',
        contentDisposition: response.headers.get('content-disposition') ?? '',
        ...(response.headers.get('retry-after')
          ? { retryAfter: response.headers.get('retry-after')! }
          : {}),
        finalUrl: currentUrl,
      };
      // Web page callers only use status; avoid buffering slow or oversized error pages.
      if (failed && !options.readErrorBody) {
        await response.body?.cancel().catch(() => {});
        return { ...responseInfo, body: Buffer.alloc(0) };
      }

      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        await response.body?.cancel().catch(() => {});
        if (failed) return { ...responseInfo, body: Buffer.alloc(0) };
        throw new FetchError(
          `Response too large: ${contentLength} bytes exceeds the ${options.maxBytes}-byte limit`,
          'EMSGSIZE',
        );
      }

      // Chunks are retained as-is (undici yields a fresh Uint8Array per read);
      // Buffer.concat below performs the single necessary copy.
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > options.maxBytes) {
              throw new FetchError(
                `Response too large: exceeded the ${options.maxBytes}-byte limit while streaming`,
                'EMSGSIZE',
              );
            }
            chunks.push(value);
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          if (failed && !options.signal?.aborted)
            return { ...responseInfo, body: Buffer.alloc(0) };
          if (error instanceof FetchError) throw error;
          return wrapAbort(error);
        } finally {
          reader.releaseLock();
        }
      }

      return { ...responseInfo, body: Buffer.concat(chunks, total) };
    } finally {
      await dispatcher?.close();
    }
  }
  throw new FetchError(
    `Too many redirects (exceeded ${options.maxRedirects})`,
    'EMAXREDIRECTS',
  );
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  if (
    'code' in error &&
    typeof (error as Record<string, unknown>)['code'] === 'string'
  ) {
    return (error as Record<string, string>)['code'];
  }

  return undefined;
}

/**
 * Any-attempt-match classification for multi-address connect failures
 * (issue #12720): Node surfaces an exhausted dual-stack connect as an
 * AggregateError whose top-level `code` reflects only the FIRST attempted
 * address (lib/internal/errors.js NodeAggregateError), so reading a single
 * code makes the https→http fallback attempt-order dependent. If ANY
 * attempt's code is connection-level, the failure is connection-level;
 * per-attempt exemptions (e.g. ETIMEDOUT) hold simply by staying out of
 * CONNECTION_LEVEL_ERROR_CODES.
 *
 * Traversal mirrors describeCodedCause (utils/errors.ts): unwrap
 * AggregateError.errors[] and nested `.cause` chains — undici wraps each
 * attempt in its own `TypeError: fetch failed` — with a depth cap and a
 * visited set. A plain single-error chain resolves to the same code as
 * before (its own code when whitelisted, otherwise undefined here and the
 * caller keeps the first-derived code).
 */
function findConnectionLevelCode(
  error: unknown,
  depth = 0,
  visited = new Set<object>(),
): string | undefined {
  if (
    error == null ||
    depth >= 8 ||
    typeof error !== 'object' ||
    visited.has(error)
  ) {
    return undefined;
  }
  visited.add(error);

  const code = getErrorCode(error);
  if (code !== undefined && CONNECTION_LEVEL_ERROR_CODES.has(code)) {
    return code;
  }

  if (error instanceof AggregateError && Array.isArray(error.errors)) {
    for (const attempt of error.errors) {
      const found = findConnectionLevelCode(attempt, depth + 1, visited);
      if (found !== undefined) return found;
    }
  }

  return findConnectionLevelCode(
    (error as { cause?: unknown }).cause,
    depth + 1,
    visited,
  );
}

function formatUnknownErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return error;
  }

  if (
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    typeof error === 'bigint'
  ) {
    return String(error);
  }

  if (error instanceof Error) {
    return error.message;
  }

  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const message = (error as Record<string, unknown>)['message'];
  if (typeof message === 'string') {
    return message;
  }

  return undefined;
}

function formatErrorCause(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const cause = (error as Error & { cause?: unknown }).cause;
  if (!cause) {
    return undefined;
  }

  const causeCode = getErrorCode(cause);
  const causeMessage = formatUnknownErrorMessage(cause);

  if (!causeCode && !causeMessage) {
    return undefined;
  }

  if (causeCode && causeMessage && !causeMessage.includes(causeCode)) {
    return `${causeCode}: ${causeMessage}`;
  }

  return causeMessage ?? causeCode;
}

export function formatFetchErrorForUser(
  error: unknown,
  options: { url?: string } = {},
): string {
  const errorMessage = getErrorMessage(error);

  const code =
    error instanceof Error
      ? (getErrorCode((error as Error & { cause?: unknown }).cause) ??
        getErrorCode(error))
      : getErrorCode(error);

  const cause = formatErrorCause(error);
  const fullErrorMessage = [
    errorMessage,
    cause ? `(cause: ${cause})` : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  const shouldShowFetchHints =
    errorMessage.toLowerCase().includes('fetch failed') ||
    (code != null && FETCH_TROUBLESHOOTING_ERROR_CODES.has(code));

  const shouldShowTlsHint = code != null && TLS_ERROR_CODES.has(code);

  if (!shouldShowFetchHints) {
    return fullErrorMessage;
  }

  const hintLines = [
    '',
    'Troubleshooting:',
    ...(options.url
      ? [`- Confirm you can reach ${options.url} from this machine.`]
      : []),
    '- If you are behind a proxy, pass `--proxy <url>` (or set `proxy` in settings).',
    ...(shouldShowTlsHint
      ? isTlsVerificationDisabled()
        ? [
            '- TLS verification is already disabled (`--insecure` / `QWEN_TLS_INSECURE`), so this is likely a network or protocol issue rather than a certificate trust problem.',
          ]
        : [
            '- If your network uses a corporate TLS inspection CA, set `NODE_EXTRA_CA_CERTS` to your CA bundle.',
            '- For a trusted self-signed endpoint, pass `--insecure` (or set `QWEN_TLS_INSECURE=1`) to skip certificate verification.',
          ]
      : []),
  ];

  return `${fullErrorMessage}${hintLines.join('\n')}`;
}
