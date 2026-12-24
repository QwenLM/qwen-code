/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type http from 'node:http';
import { GatewayError, isGatewayError } from './errors.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const STRIPPED_OUTGOING_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'location',
  'set-cookie',
]);

export function parseBearerToken(
  authorization: string | string[] | undefined,
): string | null {
  if (Array.isArray(authorization) && authorization.length !== 1) {
    return null;
  }
  const header = Array.isArray(authorization)
    ? authorization[0]
    : authorization;
  if (typeof header !== 'string') {
    return null;
  }
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = trimmed.slice(7).trim();
  return token.length > 0 && token.length <= 4096 ? token : null;
}

export function singleHeader(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | null {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') {
    const trimmed = raw[0].trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function flattenIncomingHeaders(
  headers: http.IncomingHttpHeaders,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      continue;
    }
    if (typeof value === 'string') {
      out[lower] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      out[lower] = value.join(', ');
    }
  }
  return out;
}

const HEADER_NAME_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const MAX_OUTGOING_HEADERS = 64;
const MAX_OUTGOING_HEADER_VALUE_BYTES = 8 * 1024;
const BLOCKED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidHeaderValue(value: string): boolean {
  if (Buffer.byteLength(value, 'utf8') > MAX_OUTGOING_HEADER_VALUE_BYTES) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x09 ||
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0x80 && code <= 0xff)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

export function filterOutgoingHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (count >= MAX_OUTGOING_HEADERS) {
      break;
    }
    const lower = key.toLowerCase();
    if (
      STRIPPED_OUTGOING_HEADERS.has(lower) ||
      BLOCKED_OBJECT_KEYS.has(lower) ||
      !HEADER_NAME_TOKEN_PATTERN.test(lower)
    ) {
      continue;
    }
    if (!isValidHeaderValue(value)) {
      continue;
    }
    out[lower] = value;
    count++;
  }
  return out;
}

export async function readBoundedBody(
  req: http.IncomingMessage,
  maxBytes: number,
  tooLargeCode = 'payload_too_large',
): Promise<Buffer> {
  const rawContentLength = req.headers['content-length'];
  if (Array.isArray(rawContentLength) && rawContentLength.length > 1) {
    throw new GatewayError(
      400,
      'invalid_content_length',
      'Duplicate Content-Length headers are not allowed.',
    );
  }
  const contentLengthHeader = singleHeader(req.headers, 'content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (
      !/^[0-9]+$/.test(contentLengthHeader) ||
      !Number.isSafeInteger(declared) ||
      declared < 0
    ) {
      throw new GatewayError(
        400,
        'invalid_content_length',
        'Invalid Content-Length header.',
      );
    }
    if (declared > maxBytes) {
      throw new GatewayError(
        413,
        tooLargeCode,
        'Request body exceeds the allowed byte limit.',
      );
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(
          new GatewayError(
            413,
            tooLargeCode,
            'Request body exceeds the allowed byte limit.',
          ),
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () =>
      fail(
        new GatewayError(
          400,
          'request_aborted',
          'Request body stream aborted.',
        ),
      );
    const onClose = () => {
      if (!req.complete) {
        onAborted();
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

export async function readJsonObjectBody(
  req: http.IncomingMessage,
  maxBytes: number,
  options?: { allowEmpty?: boolean; tooLargeCode?: string },
): Promise<Record<string, unknown>> {
  const buf = await readBoundedBody(
    req,
    maxBytes,
    options?.tooLargeCode ?? 'payload_too_large',
  );
  if (buf.byteLength === 0) {
    if (options?.allowEmpty) {
      return {};
    }
    throw new GatewayError(
      400,
      'invalid_json',
      'JSON object request body is required.',
    );
  }
  const text = buf.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GatewayError(
      400,
      'invalid_json',
      'Request body is not valid JSON.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayError(
      400,
      'invalid_json',
      'Request body must be a JSON object.',
    );
  }
  return parsed as Record<string, unknown>;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  ) {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    normalized,
  );
}

export function parseReplyStatus(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 502;
}

export function isValidConnectionId(value: string): boolean {
  if (value.length === 0 || value.length > 64) {
    return false;
  }
  return !/[\p{C}\u2028\u2029]/u.test(value);
}

export function isValidWorkerSuccessStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

export function clampWorkerErrorStatus(
  status: number,
  fallback: number,
): number {
  return Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : fallback;
}

export function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded) {
    return;
  }
  const safeStatus =
    Number.isInteger(status) && status >= 100 && status <= 599 ? status : 502;
  const encoded = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(safeStatus, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(encoded.byteLength),
    ...(extraHeaders ?? {}),
  });
  res.end(encoded);
}

export function writeError(res: http.ServerResponse, error: unknown): void {
  if (isGatewayError(error)) {
    writeJson(
      res,
      error.status,
      error.toBody(),
      error.status === 413 ? { connection: 'close' } : undefined,
    );
    return;
  }
  writeJson(res, 500, {
    error: {
      code: 'internal_error',
      message: 'Internal gateway error.',
    },
  });
}

/**
 * Validates and normalizes a strict HTTP(S) origin with NO path prefix, query,
 * fragment, credentials, or trailing slash — matching Java `BrokerValues.requireOrigin`.
 */
export function requireStrictOrigin(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GatewayError(
      400,
      'invalid_origin',
      `Invalid HTTP(S) origin: "${raw}".`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new GatewayError(
      400,
      'invalid_origin',
      `Origin must use http:// or https://: "${raw}".`,
    );
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    throw new GatewayError(
      400,
      'invalid_origin',
      `Origin must not contain path, query, fragment, or credentials: "${raw}".`,
    );
  }
  // Reject explicit trailing slash when caller supplied one with a path.
  if (trimmed.endsWith('/')) {
    throw new GatewayError(
      400,
      'invalid_origin',
      `Origin must not end with a trailing slash: "${raw}".`,
    );
  }
  return parsed.origin;
}

export function isStrictBase64(value: string): boolean {
  if (value.length === 0) {
    return true;
  }
  if (value.length % 4 !== 0) {
    return false;
  }
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
    value,
  );
}
