/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { IncomingMessage } from 'node:http';
import { singleHeader } from './http-utils.js';
import type { RuntimeLeaseRecord } from './types.js';

export const RECEIPT_PATH =
  '/internal/managed-runtime/v2/publication:drain-receipt';
export const STOP_PATH =
  '/internal/managed-runtime/v2/publication:stop-drained';
export const FILES_DIGEST =
  'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';

export function pinnedDrain(
  req: IncomingMessage,
  lease: RuntimeLeaseRecord,
  body: string | undefined,
) {
  return (
    req.method === 'POST' &&
    !!lease.identity &&
    singleHeader(req.headers, 'x-qwen-managed-runtime-incarnation') ===
      lease.runtimeIncarnation &&
    singleHeader(req.headers, 'x-qwen-managed-storage-revision') ===
      String(lease.registrationRevision) &&
    (body === '{"protocolVersion":2,"channel":"all"}' ||
      body === '{"channel":"all","protocolVersion":2}')
  );
}

export function fileReceipt(body: string | undefined) {
  if (!body || Buffer.byteLength(body) > 65536) return false;
  try {
    const value = JSON.parse(body) as Record<string, unknown>;
    const ref = value['proof'] as Record<string, unknown>;
    return (
      JSON.stringify(value) === body &&
      Object.keys(value).length === 4 &&
      value['protocolVersion'] === 2 &&
      value['state'] === 'drained' &&
      Array.isArray(value['receipts']) &&
      value['receipts'].length === 0 &&
      Object.keys(ref).length === 5 &&
      ref['kind'] === 'external-publication' &&
      ref['schemaVersion'] === 1 &&
      typeof ref['resourceId'] === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        ref['resourceId'],
      ) &&
      typeof ref['digest'] === 'string' &&
      /^[a-f0-9]{64}$/.test(ref['digest']) &&
      typeof ref['byteLength'] === 'number' &&
      Number.isSafeInteger(ref['byteLength']) &&
      ref['byteLength'] > 0 &&
      ref['byteLength'] <= 67108864
    );
  } catch {
    return false;
  }
}
