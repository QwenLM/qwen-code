/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Application, Response } from 'express';
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';

export { createAccessAuditSink } from './audit-sink.js';

export type AccessAuditAuth =
  | 'open-loopback'
  | 'bearer'
  | 'oauth-cookie'
  | 'managed-ticket'
  | 'desktop-relay'
  | 'none'
  | 'rejected';

export interface AccessAuditRecord {
  kind: 'http_request' | 'websocket';
  timestamp: string;
  requestId: string;
  sourceIp?: string;
  traceId?: string;
  auth?: AccessAuditAuth;
  transport: 'http' | 'sse' | 'websocket';
  method: string;
  route: string;
  status?: number;
  durationMs: number;
  outcome: 'opened' | 'allowed' | 'rejected' | 'closed' | 'error';
  closeReason?: string;
}

export interface AccessAuditSink {
  activity: import('./audit-activity.js').AuditActivity;
  write(record: AccessAuditRecord): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  recent(): AccessAuditRecord[];
  getPath(): string;
  getStatus(): {
    path: string;
    health: 'ok' | 'degraded';
    droppedRecords: number;
    droppedBytes: number;
    pendingBytes: number;
  };
}

export function pendingUpgradeAudit(sink: AccessAuditSink, address?: string) {
  const started = performance.now();
  return (status?: number) =>
    sink.write({
      kind: 'websocket',
      transport: 'websocket',
      requestId: randomUUID(),
      timestamp: new Date().toISOString(),
      sourceIp: address?.replace(/^::ffff:(?=\d+\.)/i, ''),
      auth: 'none',
      method: 'GET',
      route: 'pre-transport',
      status,
      outcome: status ? 'error' : 'closed',
      durationMs: Math.round(performance.now() - started),
    });
}

const authentication = new WeakMap<Response, AccessAuditAuth>();

export function markAccessAuditAuth(
  response: Response,
  auth: AccessAuditAuth,
): void {
  authentication.set(response, auth);
}

export function installAccessAuditMiddleware(
  app: Application,
  sink: Pick<AccessAuditSink, 'write' | 'activity' | 'getPath'> | undefined,
  now = () => performance.now(),
): void {
  if (!sink?.getPath()) return;
  app.use((req, res, next) => {
    // The deferred listener can dispatch the same response into the runtime app.
    if (authentication.has(res)) return next();
    authentication.set(res, 'none');
    const start = now();
    const sourceIp = req.socket.remoteAddress?.replace(
      /^::ffff:(?=\d+\.)/i,
      '',
    );
    const requestId = randomUUID();
    const path = req.path.split('?', 1)[0];
    const method = req.method;
    const isSse = () =>
      /^text\/event-stream(?:;|$)/i.test(String(res.getHeader('content-type')));
    // Observe committed headers, not Accept: rejected requests can ask for SSE too.
    const writeHead = res.writeHead;
    res.writeHead = function (...args: Parameters<typeof writeHead>) {
      const result = writeHead.apply(res, args);
      if (res.statusCode === 200 && isSse()) {
        sink.activity.observe({
          kind: 'http_request',
          requestId,
          sourceIp,
          timestamp: new Date().toISOString(),
          transport: 'sse',
          outcome: 'opened',
          auth: authentication.get(res),
          method,
          route: 'sse',
          durationMs: 0,
        });
      }
      return result;
    } as typeof writeHead;
    const finish = () => {
      res.off('finish', finish);
      res.off('close', finish);
      const status = res.headersSent ? res.statusCode : undefined;
      if (method === 'GET' && path === '/health' && status === 200) return;
      const sse = isSse();
      const template: unknown = req.route?.path;
      const route =
        typeof template === 'string'
          ? template
          : /^\/(?:health|capabilities|daemon\/status|session|acp|workspaces)?$/.test(
                path,
              )
            ? path
            : path.startsWith('/managed/')
              ? '/managed/*'
              : 'unmatched';
      sink.write({
        kind: 'http_request',
        timestamp: new Date().toISOString(),
        requestId,
        sourceIp,
        traceId: getDaemonTelemetryInboundTraceId(res),
        auth: authentication.get(res),
        transport: sse ? 'sse' : 'http',
        method,
        route,
        status,
        durationMs: Math.max(0, Math.round(now() - start)),
        outcome: !res.writableFinished
          ? 'closed'
          : res.statusCode >= 500
            ? 'error'
            : res.statusCode >= 400
              ? 'rejected'
              : 'allowed',
        ...(!res.writableFinished && { closeReason: 'client_disconnect' }),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  });
}
