/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';

export function externalDelivery(modelSelection?: Record<string, unknown>) {
  const text = `A3-${randomUUID()}\n原文🦉`;
  const baseSelection = modelSelection ?? {
    modelId: 'test-model',
    revision: 1,
    hostCatalog: true,
  };
  const target = {
    tenant: 'tenant',
    actor: 'actor',
    sessionId: randomUUID(),
    turnId: randomUUID(),
    promptId: randomUUID(),
    messageId: `ext:${randomUUID()}`,
    modelId: String(baseSelection['modelId']),
    revision: Number(baseSelection['revision']),
    modelSelection: { ...baseSelection },
    path: 'dir/a.txt',
    requestDigest: `sha256:${'a'.repeat(64)}`,
    scopeRevision: 'b'.repeat(64),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
  const snapshot = {
    type: 'external-text/1',
    requestDigest: target.requestDigest,
    path: target.path,
    name: 'a.txt',
    scopeRevision: target.scopeRevision,
    sha256: target.sha256,
    mimeType: 'text/plain',
    byteLength: Buffer.byteLength(text),
    text,
  };
  return { target, snapshot };
}
