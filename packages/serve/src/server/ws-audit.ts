/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';
import { extractInboundTraceId } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { AccessAuditRecord, AccessAuditSink } from './access-audit.js';

export interface WsAudit {
  auth: AccessAuditRecord['auth'];
  opened(): void;
  reject(status?: number): void;
  error(): void;
}

export function startWsAudit(
  sink: Pick<AccessAuditSink, 'write'> | undefined,
  req: IncomingMessage,
  route: string,
): WsAudit | undefined {
  if (!sink) return undefined;
  const startedAt = performance.now();
  const requestId = randomUUID();
  const method = req.method ?? 'GET';
  const sourceIp = req.socket.remoteAddress?.replace(/^::ffff:(?=\d+\.)/i, '');
  const traceId = extractInboundTraceId(req.headers);
  let state: 'pending' | 'opened' | 'done' = 'pending';
  function record(outcome: AccessAuditRecord['outcome'], status?: number) {
    if (state === 'done' || (state === 'opened' && outcome !== 'closed'))
      return;
    state = outcome === 'opened' ? 'opened' : 'done';
    sink?.write({
      kind: 'websocket',
      transport: 'websocket',
      timestamp: new Date().toISOString(),
      requestId,
      sourceIp,
      traceId,
      method,
      route,
      auth: audit.auth,
      outcome,
      ...(status === undefined ? {} : { status }),
      durationMs: Math.round(performance.now() - startedAt),
    });
  }
  const audit: WsAudit = {
    auth: 'none',
    opened: () => record('opened', 101),
    reject: (status) => record('rejected', status),
    error: () => record('error'),
  };
  // ws may reject a malformed handshake without invoking handleUpgrade's callback.
  req.socket.once('close', () =>
    record(state === 'opened' ? 'closed' : 'rejected'),
  );
  return audit;
}
