/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { createWsCloseCodeWatcher } from './server/ws-close-frame.js';
import type { WsAudit } from './server/ws-audit.js';
import express from 'express';
import type { Application, ErrorRequestHandler } from 'express';
import { isLoopbackAddress } from './loopback-binds.js';
import { mountManagedLocalAssetsBridgeRoutes } from './managed-local-assets-bridge.js';
import { mountManagedLocalWorkerManagement } from './managed-local-worker-management.js';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import { mountManagedLocalWorkerRoutes } from './managed-local-worker-routes.js';
import type { ManagedLocalPersonalWorker } from './managed-local-personal-worker.js';
import type { ManagedLocalWorkerGatewayStatus } from './managed-local-worker-gateway.js';

export { signedManagedHeaders } from './managed-local-signed-headers.js';

export interface ManagedLocalOpsRuntimeInfo {
  cliVersion?: string;
  hostCliVersion?: string;
  resolveHostCliVersion?: () => string | undefined;
  javaVersion?: string;
  javaSource?: 'bundled' | 'system';
  serverSha256Prefix?: string;
  approvalMode?: string;
  modelCount?: number;
  defaultModelId?: string;
  mcpManifestActive?: boolean;
  hookManifestActive?: boolean;
}

export interface ManagedLocalOpsRuntimeContext {
  startedAt: string;
  javaPid?: number;
  harnessPid?: number;
  internalUrl?: string;
  databaseEngine?: 'h2' | 'mysql';
  databaseTarget?: string;
  databasePasswordProtected?: boolean;
  harnessToken?: string;
  redactedSecrets?: readonly string[];
  runtimeInfo?: ManagedLocalOpsRuntimeInfo;
  probeWorkerGatewayStatus?: () => Promise<
    ManagedLocalWorkerGatewayStatus | undefined
  >;
}

export interface ManagedLocalWebOptions {
  javaUrl: string;
  signingKey: string;
  tenantId: string;
  actorId: string;
  productScope: string;
  agentId: string;
  managedOnly?: boolean;
  localUpdateAvailable?: boolean;
  approvalMode?: 'default' | 'auto-edit';
  dataDirectory?: string;
  resolveTrustedWorkspaceCwd?: (cwd: string) => string | null;
  modelPresets?: ReadonlyArray<{
    agentId: string;
    label: string;
    modelId?: string;
  }>;
  localOps?: ManagedLocalOpsRuntimeContext;
  workerManagement?: Parameters<typeof mountManagedLocalWorkerManagement>[1];
  personalWorker?: {
    controller: ManagedLocalPersonalWorker;
    authorized: (req: express.Request) => boolean;
  };
}

const MANAGED_TERMINAL_UPGRADE_PATH =
  /^\/api\/agent\/web-shell\/v1\/sessions\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/terminal$/;
const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';

const TERMINAL_REQUEST_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'traceparent',
  'tracestate',
  'x-request-id',
];
const TERMINAL_RESPONSE_HEADERS = [
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'x-request-id',
  'x-trace-id',
];

export function isManagedTerminalUpgradePath(rawPath: string): boolean {
  return MANAGED_TERMINAL_UPGRADE_PATH.test(rawPath);
}

export function isManagedAcpUpgradePath(
  rawPath: string,
  managedOnly = false,
): boolean {
  return rawPath === (managedOnly ? '/acp' : '/managed/acp');
}

export function isManagedAcpUpgradeRequest(
  req: IncomingMessage,
  managedOnly = false,
): boolean {
  const rawUrl = req.url ?? '';
  if (!isManagedAcpUpgradePath(rawUrl, managedOnly)) {
    return false;
  }
  const wsKey = req.headers['sec-websocket-key'];
  if (typeof wsKey !== 'string' || !wsKey.trim()) return false;
  const protocolHeader = req.headers['sec-websocket-protocol'];
  if (typeof protocolHeader !== 'string') return false;
  return protocolHeader.split(',').some((entry) => {
    const token = entry.trim();
    return (
      token.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX) &&
      token.length > WS_BEARER_SUBPROTOCOL_PREFIX.length
    );
  });
}

/**
 * Relays a ticket-authenticated Managed WebSocket upgrade (terminal or `/acp`)
 * to the control plane. The browser cannot set the gateway's bearer on an
 * upgrade, so it carries a single-use ticket in Sec-WebSocket-Protocol instead;
 * the gateway forwards only the WebSocket handshake headers (never cookies,
 * authorization, or HMAC headers) and lets the control plane consume the ticket.
 * Every other upgrade path stays refused.
 */
function forwardManagedWebSocketUpgrade(
  java: URL,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  tracked: Set<Duplex>,
  upstreamPath: string | undefined,
  audit?: WsAudit,
): void {
  // Track both ends (including the in-flight upgrade) so gateway shutdown can
  // destroy them; closeAllConnections() does not reach upgraded sockets.
  tracked.add(socket);
  socket.once('close', () => tracked.delete(socket));
  const headers: Record<string, string> = {
    connection: 'Upgrade',
    upgrade: 'websocket',
  };
  for (const name of TERMINAL_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const upstream = httpRequest(java, {
    method: 'GET',
    path: upstreamPath,
    headers,
  });
  let clientGone = false;
  let upgradedSocket: Duplex | undefined;
  let peerCloseReason: string | undefined;
  const markClientGone = (reason?: string): void => {
    if (clientGone) return;
    clientGone = true;
    const resolvedReason = peerCloseReason ?? reason;
    if (resolvedReason) audit?.close(resolvedReason);
    else audit?.close();
    upstream.destroy();
    upgradedSocket?.destroy();
  };
  // Track the upstream socket as soon as it is assigned — before the 101
  // arrives — so shutdown destroys an in-flight upgrade's control-plane leg
  // too, not just the browser end.
  upstream.on('socket', (upstreamSocket) => {
    tracked.add(upstreamSocket);
    upstreamSocket.once('close', () => tracked.delete(upstreamSocket));
  });
  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    tracked.add(upstreamSocket);
    upstreamSocket.once('close', () => tracked.delete(upstreamSocket));
    if (clientGone || socket.destroyed) {
      upstreamSocket.destroy();
      return;
    }
    upgradedSocket = upstreamSocket;
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
    ];
    for (const name of TERMINAL_RESPONSE_HEADERS) {
      const value = upstreamRes.headers[name];
      if (typeof value === 'string') lines.push(`${name}: ${value}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (audit) {
      audit.auth = 'managed-ticket';
      audit.opened();
      const watchCloseCode = (code: number) => {
        peerCloseReason ??= `ws_${code}`;
      };
      // Node delivers the first frame bytes in the upgrade heads, before data events.
      const fromClient = createWsCloseCodeWatcher(watchCloseCode);
      const fromUpstream = createWsCloseCodeWatcher(watchCloseCode);
      fromClient(head);
      fromUpstream(upstreamHead);
      socket.on('data', fromClient);
      upstreamSocket.on('data', fromUpstream);
    }
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    upstreamSocket.on('error', () => {
      if (!clientGone) audit?.close(peerCloseReason ?? 'upstream_error');
      socket.destroy();
    });
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    // After the 101 Node detaches the socket from the ClientRequest, so the
    // outer upstream.destroy() on browser close is a no-op on this leg. An
    // abrupt teardown (RST) emits 'close' without 'end', which pipe does not
    // forward; destroy the opposite leg explicitly in both directions so
    // neither side leaks.
    socket.once('close', () => upstreamSocket.destroy());
    socket.once('end', () => upstreamSocket.destroy());
    upstreamSocket.once('close', () => {
      if (!clientGone) audit?.close(peerCloseReason ?? 'upstream_error');
      socket.destroy();
    });
  });
  upstream.on('response', (res) => {
    if (clientGone) {
      res.destroy();
      return;
    }
    const status = res.statusCode ?? 502;
    if (audit) {
      if (status === 401 || status === 403) audit.auth = 'rejected';
      if (status >= 500) audit.error(status);
      else audit.reject(status);
    }
    socket.write(
      `HTTP/1.1 ${status} ${res.statusMessage ?? ''}\r\n` +
        'Connection: close\r\n\r\n',
    );
    res.destroy();
    socket.destroy();
  });
  upstream.on('error', () => {
    if (clientGone) {
      audit?.close('client_disconnect');
      socket.destroy();
      return;
    }
    audit?.error();
    socket.destroy();
  });
  socket.once('error', () => markClientGone('client_disconnect'));
  socket.once('end', () => markClientGone('client_half_close'));
  // Shutdown destroys the tracked browser socket, which emits 'close' (not
  // 'error'); tear down the in-flight upstream request too, or it survives
  // close() and a late 101 is relayed to a client that no longer exists.
  socket.once('close', () => markClientGone());
  upstream.end();
}

export function forwardManagedTerminalUpgrade(
  java: URL,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  tracked: Set<Duplex>,
  audit?: WsAudit,
): void {
  forwardManagedWebSocketUpgrade(
    java,
    req,
    socket,
    head,
    tracked,
    req.url,
    audit,
  );
}

export function forwardManagedAcpUpgrade(
  java: URL,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  tracked: Set<Duplex>,
  audit?: WsAudit,
): void {
  forwardManagedWebSocketUpgrade(
    java,
    req,
    socket,
    head,
    tracked,
    '/acp',
    audit,
  );
}

const RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'etag',
  'retry-after',
  'acp-connection-id',
  'x-accel-buffering',
  'x-request-id',
  'x-trace-id',
  'x-qwen-request-id',
  'x-qwen-idempotent-replay',
];
const ACP_REQUEST_HEADERS = [
  'acp-connection-id',
  'acp-session-id',
  'last-event-id',
];
const ARTIFACT_CONTENT =
  /^\/v1\/agents\/sessions\/(?!\.\.?\/)[^/?]+\/artifacts\/(?!\.\.?\/)[^/?]+\/content$/u;
const DELIVERABLE_CONTENT =
  /^\/v1\/agents\/sessions\/(?!\.\.?\/)[^/?]+\/deliverables\/(?!\.\.?\/)[^/?]+\/content$/u;
const HOOK_CATALOG =
  /^\/v1\/agents\/sessions\/(?!\.\.?\/)[^/?]+\/hook-catalog$/u;

function hasSafePathSegments(rawPath: string): boolean {
  for (const segment of rawPath.split('/')) {
    if (!segment) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    ) {
      return false;
    }
  }
  return true;
}

export function parseManagedLocalJavaUrl(javaUrl: string): URL {
  const java = new URL(javaUrl);
  if (
    java.protocol !== 'http:' ||
    !isLoopbackAddress(java.hostname) ||
    java.username ||
    java.password ||
    java.pathname !== '/' ||
    java.search ||
    java.hash
  ) {
    throw new Error('Managed local Java URL must be a loopback HTTP origin.');
  }
  return java;
}

export function mountManagedLocalWeb(
  app: Application,
  options: ManagedLocalWebOptions & { managedSubSessionBinding?: string },
  observeTicket?: (
    request: IncomingMessage,
    response: IncomingMessage,
    path: string,
  ) => void,
): void {
  const java = parseManagedLocalJavaUrl(options.javaUrl);
  const localOpsAvailable = Boolean(options.localOps && options.dataDirectory);
  app.get('/managed/boot', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      mode: 'managed',
      productScope: options.productScope,
      agentId: options.agentId,
      enableWorkspaceBinding: true,
      managedSubSessionBinding: options.managedSubSessionBinding,
      modelPresets: options.modelPresets,
      ...(options.managedOnly ? { managedOnly: true } : {}),
      ...(localOpsAvailable
        ? { localOpsAvailable: true, localTelemetryAvailable: true }
        : {}),
      ...(options.managedOnly && options.localUpdateAvailable
        ? { localUpdateAvailable: true }
        : {}),
    });
  });
  if (options.workerManagement) {
    mountManagedLocalWorkerManagement(app, options.workerManagement);
  }
  if (options.dataDirectory) {
    if (options.personalWorker) {
      mountManagedLocalWorkerRoutes(
        app,
        options.dataDirectory,
        options.personalWorker,
      );
    }
    mountManagedLocalAssetsBridgeRoutes(app, {
      dataDirectory: options.dataDirectory,
      tenantId: options.tenantId,
      resolveTrustedWorkspaceCwd: options.resolveTrustedWorkspaceCwd,
    });
  }
  // Standalone Managed gateways own `/acp` directly; dual-path `qwen serve --managed`
  // keeps `/acp` for the local daemon and exposes Managed ACP at `/managed/acp`.
  const acpMountPath = options.managedOnly ? '/acp' : '/managed/acp';
  app.use(
    [
      acpMountPath,
      '/api/agent/web-shell/v1',
      ARTIFACT_CONTENT,
      DELIVERABLE_CONTENT,
      HOOK_CATALOG,
    ],
    express.raw({ type: () => true, limit: 10 * 1024 * 1024, inflate: false }),
    (req, res) => {
      const queryIndex = req.originalUrl.indexOf('?');
      const rawPath =
        queryIndex < 0 ? req.originalUrl : req.originalUrl.slice(0, queryIndex);
      const rawQuery = queryIndex < 0 ? '' : req.originalUrl.slice(queryIndex);
      const isAcp =
        rawPath === acpMountPath &&
        (req.method === 'POST' ||
          req.method === 'GET' ||
          req.method === 'DELETE');
      if (
        !hasSafePathSegments(rawPath) ||
        !(
          isAcp ||
          /^\/api\/agent\/web-shell\/v1\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/?$/iu.test(
            rawPath,
          ) ||
          ((req.method === 'GET' || req.method === 'HEAD') &&
            (ARTIFACT_CONTENT.test(rawPath) ||
              DELIVERABLE_CONTENT.test(rawPath))) ||
          (req.method === 'GET' && HOOK_CATALOG.test(rawPath))
        )
      ) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      let idempotencyHeaders = 0;
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        if (req.rawHeaders[index]?.toLowerCase() === 'idempotency-key') {
          idempotencyHeaders++;
        }
      }
      if (idempotencyHeaders > 1) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const upstreamPath = isAcp ? `/acp${rawQuery}` : req.originalUrl;
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const idempotencyKey = req.get('idempotency-key');
      const headers: Record<string, string> = {
        ...signedManagedHeaders({
          method: req.method,
          path: upstreamPath,
          body,
          signingKey: options.signingKey,
          tenantId: options.tenantId,
          actorId: options.actorId,
          idempotencyKey,
        }),
        'content-length': String(body.byteLength),
      };
      for (const name of [
        'content-type',
        'accept',
        'if-match',
        'if-range',
        'range',
        'traceparent',
        'tracestate',
        'x-request-id',
      ]) {
        const value = req.get(name);
        if (value !== undefined) headers[name] = value;
      }
      if (isAcp) {
        for (const name of ACP_REQUEST_HEADERS) {
          const value = req.get(name);
          if (value !== undefined) headers[name] = value;
        }
      }
      const upstream = httpRequest(
        java,
        { method: req.method, path: upstreamPath, headers },
        (response) => {
          res.status(response.statusCode ?? 502);
          for (const name of RESPONSE_HEADERS) {
            const value = response.headers[name];
            if (value !== undefined) res.setHeader(name, value);
          }
          res.setHeader('cache-control', 'no-store');
          res.setHeader('x-content-type-options', 'nosniff');
          response.on('error', () => res.destroy());
          observeTicket?.(req, response, rawPath);
          response.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else res.status(502).json({ error: 'managed_service_unavailable' });
      });
      res.once('close', () => upstream.destroy());
      upstream.end(body);
    },
  );
  app.use(
    [
      '/api/agent',
      '/v1/agents',
      '/internal/managed-session-store',
      '/internal/runtime-broker',
      '/internal/managed-channels',
    ],
    (_req, res) => {
      res.status(404).json({ error: 'not_found' });
    },
  );
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    res
      .status(error?.type === 'entity.too.large' ? 413 : 400)
      .json({ error: 'invalid_request' });
  };
  app.use(handleError);
}
