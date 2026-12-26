/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type {
  HotBoundaryKind,
  ImportedPublicBatch,
  JsonlByteSource,
  SessionImportDiagnostic,
  SessionImportReport,
} from '@qwen-code/qwen-code-core/managed-runtime/jsonl-import/managed-session-jsonl-import.js';
import { isLoopbackBind } from './loopback-binds.js';

export const HOSTED_SESSION_IMPORT_STORE_PREFIX =
  '/internal/managed-session-store/v1/session-imports/';
export const HOSTED_SESSION_IMPORT_CLAIM_HEADER =
  'X-Qwen-Import-Claim-Generation';

const MAX_URL_LENGTH = 8192;
const MAX_INTERNAL_PATH_LENGTH = 2048;
const MAX_CONTROL_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_TRANSIENT_RETRIES = 2;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u;
const REMOTE_ERROR_CODE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export type HostedSessionImportPhase =
  | 'INDEXING'
  | 'INGESTING_PUBLIC'
  | 'INGESTING_JOURNAL'
  | 'FINALIZING';

export class ImportClaimSupersededError extends Error {
  readonly code = 'import_claim_superseded' as const;

  constructor(message = 'Session import claim was superseded.') {
    super(message);
    this.name = 'ImportClaimSupersededError';
  }
}

export class HostedSessionImportHttpError extends Error {
  constructor(
    readonly status: number,
    readonly remoteCode: string,
    readonly route: string,
    message: string,
  ) {
    super(message);
    this.name = 'HostedSessionImportHttpError';
  }
}

function sanitizeUrlForDiagnostic(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export function validateImportSourceUrl(
  raw: string,
  allowInsecureOrigin?: string,
): URL {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new Error('Import source URL is invalid.');
  }
  const url = new URL(raw);
  if (url.username || url.password) {
    throw new Error('Import source URL must not carry credentials.');
  }
  if (url.protocol === 'https:') {
    return url;
  }
  if (
    url.protocol === 'http:' &&
    (isLoopbackBind(url.hostname) ||
      (allowInsecureOrigin !== undefined && url.origin === allowInsecureOrigin))
  ) {
    return url;
  }
  throw new Error(
    'Import source URL must use HTTPS outside the loopback interface.',
  );
}

export function resolveInternalSourceUrl(
  storeBaseUrl: string,
  internalSourcePath: string,
): URL {
  if (
    internalSourcePath.length === 0 ||
    internalSourcePath.length > MAX_INTERNAL_PATH_LENGTH ||
    !internalSourcePath.startsWith(HOSTED_SESSION_IMPORT_STORE_PREFIX) ||
    internalSourcePath.includes('\\') ||
    [...internalSourcePath].some((ch) => ch.charCodeAt(0) < 32)
  ) {
    throw new Error('Import internalSourcePath is invalid.');
  }
  const base = new URL(storeBaseUrl);
  const resolved = new URL(internalSourcePath, `${base.origin}/`);
  if (
    resolved.origin !== base.origin ||
    resolved.username ||
    resolved.password ||
    !resolved.pathname.startsWith(HOSTED_SESSION_IMPORT_STORE_PREFIX)
  ) {
    throw new Error('Import internalSourcePath escapes the store origin.');
  }
  return resolved;
}

function concatChunks(chunks: readonly Buffer[], total: number): Buffer {
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

function extractRemoteErrorCode(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return '';
  }
  const record = body as Record<string, unknown>;
  let candidate: unknown = record['code'];
  if (typeof candidate !== 'string') {
    const nested = record['error'];
    if (
      typeof nested === 'object' &&
      nested !== null &&
      !Array.isArray(nested)
    ) {
      candidate = (nested as Record<string, unknown>)['code'];
    }
  }
  return typeof candidate === 'string' &&
    REMOTE_ERROR_CODE_PATTERN.test(candidate)
    ? candidate
    : '';
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${label} exceeded maximum size of ${maxBytes} bytes.`);
      }
      chunks.push(
        Buffer.from(value.buffer, value.byteOffset, value.byteLength),
      );
    }
    return concatChunks(chunks, total);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function parseErrorResponse(
  response: Response,
  route: string,
  allowSuperseded: boolean,
): Promise<never> {
  const bytes = await readBoundedBytes(
    response,
    MAX_CONTROL_RESPONSE_BYTES,
    route,
  ).catch(() => Buffer.alloc(0));
  let parsed: unknown;
  if (bytes.byteLength > 0) {
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      // Non-JSON error body.
    }
  }
  const remoteCode = extractRemoteErrorCode(parsed);
  if (
    allowSuperseded &&
    response.status === 409 &&
    remoteCode === 'import_claim_superseded'
  ) {
    throw new ImportClaimSupersededError();
  }
  throw new HostedSessionImportHttpError(
    response.status,
    remoteCode || 'hosted_session_import_http_error',
    route,
    `${route} failed with status ${response.status}${remoteCode ? ` (${remoteCode})` : ''}.`,
  );
}

function buildAuthHeaders(auth: {
  readonly tenantId: string;
  readonly importToken?: string;
  readonly writerToken?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]: auth.tenantId,
  };
  if (auth.importToken !== undefined) {
    headers['authorization'] = `Bearer ${auth.importToken}`;
  } else if (auth.writerToken !== undefined) {
    headers[HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader] =
      auth.writerToken;
  }
  return headers;
}

function createTimeoutError(message: string): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  signal?.throwIfAborted();
  return new Promise<ReadableStreamReadResult<Uint8Array>>(
    (resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        callback();
      };
      const onAbort = (): void => {
        finish(() => {
          const reason = signal?.reason;
          if (reason instanceof Error) {
            reject(reason);
            return;
          }
          const abortError = new Error('The operation was aborted.');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      };
      const timer = setTimeout(() => {
        finish(() => {
          reject(
            createTimeoutError(
              `Import source stream stalled for ${idleTimeoutMs}ms.`,
            ),
          );
        });
      }, idleTimeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      );
    },
  );
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function isTransientError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || error instanceof ImportClaimSupersededError) {
    return false;
  }
  if (error instanceof HostedSessionImportHttpError) {
    return RETRYABLE_STATUSES.has(error.status);
  }
  return error instanceof TypeError || isAbortError(error, undefined);
}

async function withTransientRetries<T>(
  operation: () => Promise<T>,
  options: {
    readonly retryable: boolean;
    readonly retryDelayMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<T> {
  const maxAttempts = options.retryable ? MAX_TRANSIENT_RETRIES + 1 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (
        attempt + 1 >= maxAttempts ||
        !isTransientError(error, options.signal)
      ) {
        throw error;
      }
      await delay(options.retryDelayMs * (attempt + 1), undefined, {
        signal: options.signal,
      });
    }
  }
  throw lastError;
}

export interface HostedSessionImportByteSourceOptions {
  readonly presignedUrl?: URL;
  readonly internalSourceUrl?: URL;
  readonly byteLength: number;
  readonly tenantId: string;
  readonly claimGeneration: number;
  readonly importToken?: string;
  readonly writerToken?: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly retryDelayMs?: number;
}

/**
 * Streaming HTTP JsonlByteSource that reads from a validated presigned OSS URL
 * (supporting RFC 9110 Range reads) and falls back to the authenticated
 * internal session-store source proxy when direct OSS access is unavailable.
 */
export function createHostedSessionImportByteSource(
  options: HostedSessionImportByteSourceOptions,
): JsonlByteSource {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const proxyAuthHeaders = {
    ...buildAuthHeaders({
      tenantId: options.tenantId,
      importToken: options.importToken,
      writerToken: options.writerToken,
    }),
    [HOSTED_SESSION_IMPORT_CLAIM_HEADER]: String(options.claimGeneration),
  };

  if (!options.presignedUrl && !options.internalSourceUrl) {
    throw new Error('Import byte source requires presignedUrl or proxy URL.');
  }

  let preferProxy = options.presignedUrl === undefined;

  const openTarget = async (
    target: 'presigned' | 'proxy',
    range: { readonly start: number; readonly end: number } | undefined,
  ): Promise<{
    readonly response: Response;
    readonly expectedMaxBytes: number;
  }> => {
    const url =
      target === 'presigned'
        ? options.presignedUrl!
        : options.internalSourceUrl!;
    const route =
      target === 'presigned'
        ? `GET ${sanitizeUrlForDiagnostic(url)}`
        : 'GET session-import/source';
    const headers: Record<string, string> =
      target === 'proxy' ? { ...proxyAuthHeaders } : {};
    if (range !== undefined) {
      headers['range'] = `bytes=${range.start}-${range.end}`;
    }
    // Apply timeoutMs only while waiting for response headers so large active
    // streaming bodies (e.g. 1 GiB Pass 1) are not torn down mid-transfer;
    // mid-body stalls are bounded per chunk in openStream.
    const headerTimeout = new AbortController();
    const headerTimer = setTimeout(() => {
      headerTimeout.abort(
        createTimeoutError(
          `${route} response headers timed out after ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);
    let response: Response;
    try {
      response = await fetchFn(url.toString(), {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: options.signal
          ? AbortSignal.any([options.signal, headerTimeout.signal])
          : headerTimeout.signal,
      });
    } finally {
      clearTimeout(headerTimer);
    }
    if (response.status === 206) {
      if (range === undefined) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedSessionImportHttpError(
          206,
          'unexpected_partial_content',
          route,
          `${route} returned unexpected 206 without a Range request.`,
        );
      }
      const contentRange = response.headers.get('content-range') ?? '';
      const match = CONTENT_RANGE_PATTERN.exec(contentRange.trim());
      const rangeStart = match ? Number(match[1]) : Number.NaN;
      const rangeEnd = match ? Number(match[2]) : Number.NaN;
      const declaredTotal =
        match && match[3] !== '*' ? Number(match[3]) : undefined;
      const expectedEnd = Math.min(range.end, options.byteLength - 1);
      if (
        !match ||
        rangeStart !== range.start ||
        rangeEnd < rangeStart ||
        rangeEnd > range.end
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedSessionImportHttpError(
          206,
          'invalid_content_range',
          route,
          `${route} returned an unexpected Content-Range header.`,
        );
      }
      if (
        (declaredTotal !== undefined && declaredTotal !== options.byteLength) ||
        rangeEnd < expectedEnd
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedSessionImportHttpError(
          502,
          'source_length_mismatch',
          route,
          `${route} returned a truncated Content-Range (${contentRange.trim()}) for declared size ${options.byteLength}.`,
        );
      }
      return {
        response,
        expectedMaxBytes: rangeEnd - rangeStart + 1,
      };
    }
    if (response.status === 200) {
      if (range !== undefined && range.start > 0) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostedSessionImportHttpError(
          200,
          'range_not_supported',
          route,
          `${route} ignored Range request starting at offset ${range.start}.`,
        );
      }
      return {
        response,
        expectedMaxBytes:
          range !== undefined
            ? Math.min(range.end, options.byteLength - 1) - range.start + 1
            : options.byteLength,
      };
    }
    await parseErrorResponse(response, route, target === 'proxy');
    throw new Error('Unreachable');
  };

  const openWithFallback = async (
    range: { readonly start: number; readonly end: number } | undefined,
  ): Promise<{
    readonly response: Response;
    readonly expectedMaxBytes: number;
    readonly target: 'presigned' | 'proxy';
  }> => {
    const primary: 'presigned' | 'proxy' = preferProxy ? 'proxy' : 'presigned';
    try {
      const opened = await openTarget(primary, range);
      return { ...opened, target: primary };
    } catch (error) {
      if (
        primary === 'presigned' &&
        options.internalSourceUrl !== undefined &&
        !options.signal?.aborted &&
        !(error instanceof ImportClaimSupersededError)
      ) {
        preferProxy = true;
        const opened = await openTarget('proxy', range);
        return { ...opened, target: 'proxy' };
      }
      throw error;
    }
  };

  async function* openStream(range?: {
    readonly start: number;
    readonly end: number;
  }): AsyncGenerator<Uint8Array> {
    options.signal?.throwIfAborted();
    if (range !== undefined && (range.start < 0 || range.end < range.start)) {
      return;
    }
    if (range === undefined && options.byteLength === 0) {
      return;
    }
    if (range !== undefined && range.start >= options.byteLength) {
      throw new HostedSessionImportHttpError(
        502,
        'source_length_mismatch',
        'GET session-import/source',
        `Requested range start (${range.start}) exceeds declared byte length (${options.byteLength}).`,
      );
    }
    const { response, expectedMaxBytes } = await openWithFallback(range);
    if (!response.body) {
      if (expectedMaxBytes > 0) {
        throw new HostedSessionImportHttpError(
          502,
          'source_length_mismatch',
          'GET session-import/source',
          `Import source returned an empty body (expected ${expectedMaxBytes} bytes).`,
        );
      }
      return;
    }
    const reader = response.body.getReader();
    let yielded = 0;
    try {
      for (;;) {
        options.signal?.throwIfAborted();
        const { done, value } = await readChunkWithIdleTimeout(
          reader,
          timeoutMs,
          options.signal,
        );
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (range !== undefined && response.status === 200) {
          const remaining = expectedMaxBytes - yielded;
          if (remaining <= 0) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          if (value.byteLength >= remaining) {
            yield value.subarray(0, remaining);
            yielded += remaining;
            await reader.cancel().catch(() => undefined);
            break;
          }
          yielded += value.byteLength;
          yield value;
          continue;
        }
        yielded += value.byteLength;
        if (yielded > expectedMaxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HostedSessionImportHttpError(
            502,
            'source_length_mismatch',
            'GET session-import/source',
            `Import source exceeded expected byte length (${expectedMaxBytes}).`,
          );
        }
        yield value;
      }
      if (yielded !== expectedMaxBytes) {
        throw new HostedSessionImportHttpError(
          502,
          'source_length_mismatch',
          'GET session-import/source',
          `Import source ended early after ${yielded} bytes (expected ${expectedMaxBytes}).`,
        );
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async function readRange(start: number, length: number): Promise<Buffer> {
    options.signal?.throwIfAborted();
    if (length <= 0) return Buffer.alloc(0);
    if (start < 0 || start >= options.byteLength) {
      throw new HostedSessionImportHttpError(
        502,
        'source_length_mismatch',
        'GET session-import/source',
        `Requested range start (${start}) is outside declared byte length (${options.byteLength}).`,
      );
    }
    const range = { start, end: start + length - 1 };
    const expectedBytes = Math.min(length, options.byteLength - start);
    return withTransientRetries(
      async () => {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of openStream(range)) {
          chunks.push(
            Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          );
          total += chunk.byteLength;
        }
        if (total !== expectedBytes) {
          throw new HostedSessionImportHttpError(
            502,
            'source_length_mismatch',
            'GET session-import/source',
            `Import source range read returned ${total} bytes (expected ${expectedBytes}).`,
          );
        }
        return concatChunks(chunks, total);
      },
      {
        retryable: true,
        retryDelayMs,
        signal: options.signal,
      },
    );
  }

  return { openStream, readRange };
}

export interface HostedSessionImportHeartbeatRequest {
  readonly workspaceId: string;
  readonly claimGeneration: number;
  readonly phase: HostedSessionImportPhase;
  readonly processedBytes: number;
  readonly totalBytes: number;
  readonly importedTurns?: number;
  readonly totalTurns?: number;
  readonly nextHotRecordIndex?: number;
}

export interface HostedSessionImportHeartbeatResponse {
  readonly cancelled: boolean;
  readonly leaseUntil?: number;
}

export interface HostedSessionImportPublicBatchRequest
  extends ImportedPublicBatch {
  readonly workspaceId: string;
  readonly claimGeneration: number;
}

export interface HostedSessionImportPublicBatchResponse {
  readonly nextPublicBatchIndex?: number;
  readonly lastPublicSequence?: number;
  readonly replayed?: boolean;
}

export interface HostedSessionImportCompleteRequest {
  readonly workspaceId: string;
  readonly claimGeneration: number;
  readonly sourceSha256: string;
  readonly totalBytes: number;
  readonly resolvedTitle: string | undefined;
  readonly resolvedTitleSource: 'auto' | 'manual' | undefined;
  readonly totalTurns: number;
  readonly hotStartTurnIndex: number;
  readonly hotBoundaryKind: HotBoundaryKind;
  readonly committedSequence: number;
  readonly committedPrefixHash: string;
  readonly report: SessionImportReport;
}

export interface HostedSessionImportFailRequest {
  readonly workspaceId: string;
  readonly claimGeneration: number;
  readonly failureCode: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly diagnostics?: readonly SessionImportDiagnostic[];
}

export interface HostedSessionImportControlClient {
  heartbeat(
    request: HostedSessionImportHeartbeatRequest,
    signal?: AbortSignal,
  ): Promise<HostedSessionImportHeartbeatResponse>;
  submitPublicBatch(
    request: HostedSessionImportPublicBatchRequest,
    signal?: AbortSignal,
  ): Promise<HostedSessionImportPublicBatchResponse>;
  complete(
    request: HostedSessionImportCompleteRequest,
    signal?: AbortSignal,
  ): Promise<void>;
  fail(
    request: HostedSessionImportFailRequest,
    signal?: AbortSignal,
  ): Promise<void>;
}

export function createHostedSessionImportControlClient(options: {
  readonly baseUrl: string;
  readonly importId: string;
  readonly tenantId: string;
  readonly importToken?: string;
  readonly writerToken?: string;
  readonly fetchFn?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly retryDelayMs?: number;
}): HostedSessionImportControlClient {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const root = `${options.baseUrl.replace(/\/$/u, '')}${HOSTED_SESSION_IMPORT_STORE_PREFIX}${encodeURIComponent(options.importId)}`;
  const authHeaders = buildAuthHeaders({
    tenantId: options.tenantId,
    importToken: options.importToken,
    writerToken: options.writerToken,
  });

  const postJson = async (
    suffix: string,
    body: unknown,
    signal: AbortSignal | undefined,
    retryable: boolean,
  ): Promise<Record<string, unknown>> => {
    const url = `${root}${suffix}`;
    const route = `POST session-import${suffix}`;
    const serialized = JSON.stringify(body);
    return withTransientRetries(
      async () => {
        const response = await fetchFn(url, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'content-type': 'application/json',
          },
          body: serialized,
          redirect: 'error',
          signal: combineSignals(signal, timeoutMs),
        });
        if (!response.ok) {
          await parseErrorResponse(response, route, true);
        }
        const bytes = await readBoundedBytes(
          response,
          MAX_CONTROL_RESPONSE_BYTES,
          route,
        );
        if (bytes.byteLength === 0) {
          return {};
        }
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        return typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      },
      { retryable, retryDelayMs, signal },
    );
  };

  return {
    async heartbeat(request, signal) {
      const body = await postJson('/heartbeat', request, signal, false);
      return {
        cancelled: body['cancelled'] === true,
        ...(typeof body['leaseUntil'] === 'number' &&
        Number.isSafeInteger(body['leaseUntil'])
          ? { leaseUntil: body['leaseUntil'] }
          : {}),
      };
    },
    async submitPublicBatch(request, signal) {
      const body = await postJson('/public-batches', request, signal, true);
      return {
        ...(typeof body['nextPublicBatchIndex'] === 'number' &&
        Number.isSafeInteger(body['nextPublicBatchIndex'])
          ? { nextPublicBatchIndex: body['nextPublicBatchIndex'] }
          : {}),
        ...(typeof body['lastPublicSequence'] === 'number' &&
        Number.isSafeInteger(body['lastPublicSequence'])
          ? { lastPublicSequence: body['lastPublicSequence'] }
          : {}),
        ...(typeof body['replayed'] === 'boolean'
          ? { replayed: body['replayed'] }
          : {}),
      };
    },
    async complete(request, signal) {
      await postJson(':complete', request, signal, true);
    },
    async fail(request, signal) {
      await postJson(':fail', request, signal, false);
    },
  };
}
