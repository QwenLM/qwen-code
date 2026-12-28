/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Application, Response } from 'express';
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';
import { resolveDaemonTelemetryRoute } from './telemetry.js';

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

export function classifyUpgradeAuditRoute(rawUrl: string | undefined): string {
  const pathname = (rawUrl ?? '').split('?', 1)[0] ?? '';
  if (pathname === '/acp') return '/acp';
  if (pathname === '/managed/acp') return '/managed/acp';
  if (/^\/api\/agent\/web-shell\/v1\/sessions\/[^/]+\/terminal$/.test(pathname))
    return '/api/agent/web-shell/v1/sessions/:session/terminal';
  if (/^\/workspaces\/[^/]+\/acp\/?$/.test(pathname))
    return '/workspaces/:workspace/acp';
  if (/^\/workspaces\/[^/]+\/voice\/stream\/?$/.test(pathname))
    return '/workspaces/:workspace/voice/stream';
  if (pathname === '/voice/stream') return '/voice/stream';
  if (pathname === '/live/web' || pathname === '/live/host') return pathname;
  if (pathname === '/cdp') return '/cdp';
  if (pathname === '/terminal') return '/terminal';
  return 'unknown';
}

export function pendingUpgradeAudit(
  sink: Pick<AccessAuditSink, 'write'>,
  address?: string,
  rawUrl?: string,
) {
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
      route: classifyUpgradeAuditRoute(rawUrl),
      status,
      outcome: status ? 'error' : 'closed',
      durationMs: Math.round(performance.now() - started),
    });
}

const closeOverrides = new WeakMap<Response, string>();

export function markAccessAuditClose(response: Response, reason: string): void {
  closeOverrides.set(response, reason);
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
      const isHealthProbe =
        (method === 'GET' || method === 'HEAD') &&
        (path === '/health' || path === '/health/');
      if (isHealthProbe && status === 200) return;
      if (
        method === 'POST' &&
        path.endsWith('/heartbeat') &&
        status !== undefined &&
        status < 400
      )
        return;
      if (
        (method === 'GET' || method === 'HEAD') &&
        (path.startsWith('/assets/') || path === '/favicon.ico') &&
        status !== undefined &&
        status < 400
      )
        return;
      const sse = isSse();
      const template: unknown = req.route?.path;
      const telemetryRoute = resolveDaemonTelemetryRoute(req)?.route;
      const route =
        typeof template === 'string'
          ? template
          : telemetryRoute
            ? telemetryRoute.replace(/^[A-Z]+ /, '')
            : /^\/(?:health|capabilities|daemon\/status|session|acp|workspaces)?$/.test(
                  path,
                )
              ? path
              : path.startsWith('/api/agent/') || path.startsWith('/v1/agents/')
                ? '/api/agent/*'
                : path.startsWith('/managed/')
                  ? '/managed/*'
                  : 'unmatched';
      const serverCloseReason = closeOverrides.get(res);
      const interrupted =
        !res.writableFinished || serverCloseReason !== undefined;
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
        outcome: interrupted
          ? 'closed'
          : res.statusCode >= 500
            ? 'error'
            : res.statusCode >= 400
              ? 'rejected'
              : 'allowed',
        ...(interrupted && {
          closeReason: serverCloseReason ?? 'client_disconnect',
        }),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  });
}
