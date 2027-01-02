/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';

export function signedManagedHeaders(options: {
  method: string;
  path: string;
  body: Buffer;
  signingKey: string;
  tenantId: string;
  actorId: string;
  idempotencyKey?: string;
}): Record<string, string> {
  const queryIndex = options.path.indexOf('?');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const canonical = [
    'qwen-broker-auth-v1',
    options.method,
    queryIndex < 0 ? options.path : options.path.slice(0, queryIndex),
    queryIndex < 0 ? '' : options.path.slice(queryIndex + 1),
    options.tenantId,
    options.actorId,
    timestamp,
    createHash('sha256').update(options.body).digest('hex'),
    options.idempotencyKey ?? '',
  ].join('\n');
  return {
    'X-Qwen-Tenant-Id': options.tenantId,
    'X-Qwen-Actor-Id': options.actorId,
    'X-Qwen-Signature-Timestamp': timestamp,
    'X-Qwen-Signature': `v1=${createHmac('sha256', options.signingKey).update(canonical).digest('hex')}`,
    ...(options.idempotencyKey === undefined
      ? {}
      : { 'Idempotency-Key': options.idempotencyKey }),
  };
}
