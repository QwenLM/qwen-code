/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import {
  RECEIPT_PATH,
  STOP_PATH,
  pinnedDrain,
  fileReceipt,
} from './drain-receipt.js';
import type net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  constantTimeEquals,
  constantTimeSecretEquals,
  sha256Hex,
} from './crypto-utils.js';
import { GatewayError, isGatewayError } from './errors.js';
import {
  filterOutgoingHeaders,
  flattenIncomingHeaders,
  isLoopbackHost,
  isValidConnectionId,
  parseBearerToken,
  parseReplyStatus,
  readBoundedBody,
  readJsonObjectBody,
  requireStrictOrigin,
  singleHeader,
  writeError,
  writeJson,
} from './http-utils.js';
import { HttpJavaWorkspaceClient } from './java-workspace-client.js';
import {
  assertNoReservedTerminalCallId,
  isAttestPath,
  isSafeRuntimeIdentifier,
  mapVirtualPathToHost,
  normalizeRuntimeRoutePath,
  translateAttestRequestBody,
  translateAttestResponseBody,
} from './path-mapping.js';
import { ExternalProviderService } from './provider-service.js';
import { RelayCoordinator } from './relay-coordinator.js';
import { RunnerFleet } from './runner-fleet.js';
import { SqliteGatewayStore, type GatewayStore } from './store.js';
import {
  TERMINAL_LOST_CLOSE_CODE,
  WorkerStreamRegistry,
} from './stream-registry.js';
import type {
  AuthenticatedWorkerNode,
  RuntimeLeaseRecord,
  WorkerGatewayConfig,
  WorkerNodeRecord,
  WorkspaceIsolationClass,
} from './types.js';
import { WorkerService, toPublicWorkerNode } from './worker-service.js';

const PAIRING_BODY_LIMIT_BYTES = 16 * 1024;
const CONTROL_BODY_LIMIT_BYTES = 64 * 1024;
const PROVIDER_BODY_LIMIT_BYTES = 256 * 1024;
const REPLY_ENVELOPE_OVERHEAD_BYTES = 64 * 1024;
const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const DEFAULT_SWEEP_INTERVAL_MS = 10_000;
const DEFAULT_TERMINAL_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TERMINAL_CHANNELS_PER_NODE = 32;
const DEFAULT_HTTP_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const MAX_TERMINAL_PENDING_FRAMES = 64;
const MAX_TERMINAL_PENDING_BYTES = 1024 * 1024;
const MAX_UPSTREAM_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const TENANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function tryParseRequestUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

function parseRequestUrl(rawUrl: string | undefined): URL {
  const parsed = tryParseRequestUrl(rawUrl);
  if (!parsed) {
    throw new GatewayError(400, 'invalid_url', 'Request URL is malformed.');
  }
  return parsed;
}

function isStopDrainedConfirmed(rawBody: string | undefined): boolean {
  if (!rawBody) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  return (parsed as Record<string, unknown>)['state'] === 'drained';
}

function isValidReplayParam(value: string): boolean {
  return (
    value === '0' || value === '1' || value === 'true' || value === 'false'
  );
}

function parseIsolationClass(value: unknown): WorkspaceIsolationClass {
  if (value === undefined || value === null || value === '') {
    return 'session';
  }
  if (value === 'session' || value === 'workspace') {
    return value;
  }
  throw new GatewayError(
    400,
    'invalid_request',
    'isolationClass must be "session" or "workspace".',
  );
}

function configureHttpServer(server: http.Server): void {
  server.headersTimeout = DEFAULT_HTTP_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS;
}

export interface WorkerGatewayInstance {
  readonly publicUrl: string;
  readonly providerUrl: string;
  readonly proxyOrigin: string;
  readonly publicPort: number;
  readonly providerPort: number;
  readonly proxyPort: number;
  readonly store: GatewayStore;
  readonly workerService: WorkerService;
  readonly providerService: ExternalProviderService;
  readonly streamRegistry: WorkerStreamRegistry;
  readonly relayCoordinator: RelayCoordinator;
  close(): Promise<void>;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function formatOrigin(host: string, port: number): string {
  const normalizedHost =
    host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const hostPart =
    normalizedHost.includes(':') && !normalizedHost.startsWith('[')
      ? `[${normalizedHost}]`
      : normalizedHost;
  return requireStrictOrigin(`http://${hostPart}:${port}`);
}

function writeUpgradeHttpError(
  socket: net.Socket,
  status: number,
  reason: string,
): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.destroy();
  }
}

function normalizeWsCloseCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999)
    ? code
    : TERMINAL_LOST_CLOSE_CODE;
}

function safeCloseUpstreamWs(
  ws: WebSocket,
  code: number,
  reason: string,
): void {
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close(normalizeWsCloseCode(code), reason.slice(0, 120));
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore close cleanup errors.
    }
  }
}

function listenServer(
  server: http.Server,
  host: string,
  port: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('HTTP server did not bind to a TCP port.'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

function closeWss(wss: WebSocketServer): Promise<void> {
  return new Promise<void>((resolve) => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Best-effort cleanup.
      }
    }
    wss.close(() => resolve());
  });
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new GatewayError(400, 'invalid_path', 'Malformed URL path encoding.');
  }
}

export async function createWorkerGateway(
  config: WorkerGatewayConfig,
): Promise<WorkerGatewayInstance> {
  if (!config.providerToken || config.providerToken.trim().length === 0) {
    throw new GatewayError(
      400,
      'invalid_config',
      'providerToken is required to authenticate Java ExternalHttpRuntimeClient calls.',
    );
  }
  const publicHost = config.publicHost?.trim() || '127.0.0.1';
  if (
    !isLoopbackHost(publicHost) &&
    (!config.managementToken || config.managementToken.trim().length === 0)
  ) {
    throw new GatewayError(
      400,
      'invalid_config',
      'managementToken (WORKER_GATEWAY_MANAGEMENT_TOKEN) is required when publicHost is not a loopback address.',
    );
  }
  const explicitProxyOrigin = config.proxyPublicOrigin
    ? requireStrictOrigin(config.proxyPublicOrigin)
    : undefined;

  const now = config.now ?? (() => Date.now());
  const maxPayloadBytes = Math.max(
    64 * 1024,
    config.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
  );
  const relayTimeoutMs = config.relayTimeoutMs ?? 30_000;
  const terminalOpenTimeoutMs = Math.max(
    100,
    config.terminalOpenTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS,
  );
  const maxTerminalChannelsPerNode = Math.max(
    1,
    config.maxTerminalChannelsPerNode ?? DEFAULT_MAX_TERMINAL_CHANNELS_PER_NODE,
  );

  const store = new SqliteGatewayStore(config.dbPath);
  const relayCoordinator = new RelayCoordinator({
    now,
    defaultTimeoutMs: relayTimeoutMs,
  });
  const javaClient = config.javaWorkspaceApi
    ? new HttpJavaWorkspaceClient(config.javaWorkspaceApi)
    : undefined;

  let streamRegistryRef: WorkerStreamRegistry | null = null;
  const workerService = new WorkerService({
    store,
    relay: relayCoordinator,
    hasActiveStream: (tenantId, nodeId) =>
      streamRegistryRef?.hasActiveStream(tenantId, nodeId) ?? false,
    javaClient,
    providerId: config.providerId,
    allowAnonymousDevicePairing: config.allowAnonymousDevicePairing,
    minProtocolVersion: config.minProtocolVersion,
    minClientVersion: config.minClientVersion,
    pairingTtlMs: config.pairingTtlMs,
    enrollmentTokenTtlMs: config.enrollmentTokenTtlMs,
    maxPendingPairings: config.maxPendingPairings,
    maxPairingAttempts: config.maxPairingAttempts,
    maxNodesPerActor: config.maxNodesPerActor,
    maxNodesPerTenant: config.maxNodesPerTenant,
    offlineGraceMs: config.offlineGraceMs,
    controlTimeoutMs: relayTimeoutMs,
    now,
  });

  const streamRegistry = new WorkerStreamRegistry(
    relayCoordinator,
    {
      isActiveTokenGeneration: (tenantId, nodeId, tokenGeneration) =>
        workerService.isActiveTokenGeneration(
          tenantId,
          nodeId,
          tokenGeneration,
        ),
      recordHeartbeat: (worker, command) =>
        workerService.recordHeartbeat(worker, command).lastHeartbeatAt,
      markConnectionOffline: (tenantId, nodeId, connectionId) => {
        workerService.markConnectionOffline(tenantId, nodeId, connectionId);
      },
    },
    {
      now,
      offlineGraceMs: config.offlineGraceMs,
      maxTerminalChannelsPerNode,
    },
  );
  streamRegistryRef = streamRegistry;

  const fleet = new RunnerFleet(
    store,
    now,
    config.monotonic ?? (config.now ? now : undefined),
  );
  const publicNode = (node: WorkerNodeRecord) => ({
    ...toPublicWorkerNode(
      node,
      workerService.isNodeOnline(
        node,
        streamRegistry.hasActiveStream(node.tenantId, node.nodeId),
      ),
      workerService.getResources(node),
    ),
    fleet: node.status === 'ACTIVE' ? fleet.describe(node) : undefined,
  });

  const unsubRevoke = workerService.onRevoked((tenantId, nodeId) => {
    streamRegistry.evictRevoked(tenantId, nodeId);
  });

  let resolvedProxyOrigin = explicitProxyOrigin ?? '';
  const providerService = new ExternalProviderService({
    store,
    relay: relayCoordinator,
    streams: streamRegistry,
    workerService,
    getProxyOrigin: () => resolvedProxyOrigin,
    controlTimeoutMs: relayTimeoutMs,
    now,
  });

  const requireWorkerAuth = (
    req: http.IncomingMessage,
  ): AuthenticatedWorkerNode => {
    const token = parseBearerToken(req.headers['authorization']);
    const worker = workerService.authenticateBearerToken(token);
    if (!worker) {
      throw new GatewayError(
        401,
        'worker_token_invalid',
        'Personal worker authentication is required.',
      );
    }
    return worker;
  };

  const requireManagementAuth = (req: http.IncomingMessage): void => {
    if (!config.managementToken) {
      return;
    }
    const token =
      singleHeader(req.headers, 'x-qwen-management-token') ??
      parseBearerToken(req.headers['authorization']);
    if (!constantTimeSecretEquals(token, config.managementToken)) {
      throw new GatewayError(
        401,
        'management_unauthorized',
        'Management authentication is required.',
      );
    }
  };

  const requireActorHeaders = (
    req: http.IncomingMessage,
  ): { tenantId: string; actorId: string } => {
    requireManagementAuth(req);
    const tenantId = singleHeader(req.headers, 'x-qwen-tenant-id');
    const actorId = singleHeader(req.headers, 'x-qwen-actor-id');
    if (!tenantId || !TENANT_ID_PATTERN.test(tenantId)) {
      throw new GatewayError(
        400,
        'invalid_tenant',
        'X-Qwen-Tenant-Id is required and must be a valid tenant identifier.',
      );
    }
    if (!actorId || actorId.length > 128 || actorId.includes('\0')) {
      throw new GatewayError(
        401,
        'actor_required',
        'X-Qwen-Actor-Id is required.',
      );
    }
    return { tenantId, actorId };
  };

  const authenticateLeaseRequest = (
    headers: http.IncomingHttpHeaders,
    receiptOnly = false,
  ): {
    lease: RuntimeLeaseRecord;
    node: WorkerNodeRecord;
    leaseToken: string;
  } => {
    const leaseToken = parseBearerToken(headers['authorization']);
    const leaseId = singleHeader(headers, 'x-qwen-managed-lease-id');
    const epochHeader = singleHeader(headers, 'x-qwen-managed-lease-epoch');
    if (!leaseToken || !leaseId || !epochHeader) {
      throw new GatewayError(
        401,
        'invalid_lease_credentials',
        'Authorization Bearer token, X-Qwen-Managed-Lease-Id, and X-Qwen-Managed-Lease-Epoch are required.',
      );
    }
    const leaseEpoch = Number(epochHeader);
    if (
      !/^[1-9][0-9]{0,18}$/.test(epochHeader) ||
      !Number.isSafeInteger(leaseEpoch)
    ) {
      throw new GatewayError(
        401,
        'invalid_lease_credentials',
        'X-Qwen-Managed-Lease-Epoch must be a positive safe integer.',
      );
    }

    const lease = store.findLeaseById(leaseId);
    if (
      !lease ||
      !constantTimeEquals(sha256Hex(leaseToken), lease.leaseTokenHash)
    ) {
      throw new GatewayError(
        401,
        'invalid_lease_credentials',
        'Lease credentials are invalid.',
      );
    }
    if (
      lease.leaseEpoch !== leaseEpoch ||
      (lease.state === 'STOPPED') !== receiptOnly ||
      store.removedWorkspaceRevision(
        lease.tenantId,
        lease.actorId,
        lease.workspaceId,
      ) !== null
    ) {
      throw new GatewayError(
        403,
        'lease_fenced',
        'Lease epoch is fenced or runtime has stopped.',
      );
    }

    const incarnationHeader = singleHeader(
      headers,
      'x-qwen-managed-runtime-incarnation',
    );
    if (
      incarnationHeader !== null &&
      incarnationHeader !== lease.runtimeIncarnation
    ) {
      throw new GatewayError(
        403,
        'lease_fenced',
        'X-Qwen-Managed-Runtime-Incarnation does not match the active lease.',
      );
    }

    const storageRevisionHeader = singleHeader(
      headers,
      'x-qwen-managed-storage-revision',
    );
    if (
      storageRevisionHeader !== null &&
      storageRevisionHeader !== String(lease.registrationRevision)
    ) {
      throw new GatewayError(
        403,
        'storage_revision_mismatch',
        'X-Qwen-Managed-Storage-Revision does not match the active lease.',
      );
    }

    const node = store.findNodeById(lease.tenantId, lease.nodeId);
    if (!node || node.status !== 'ACTIVE' || node.actorId !== lease.actorId) {
      throw new GatewayError(
        403,
        'personal_worker_inactive',
        'Personal worker node is no longer active for this lease.',
      );
    }

    return { lease, node, leaseToken };
  };

  // --- 1. Public Worker & Management Server ---
  const workerWss = new WebSocketServer({
    noServer: true,
    maxPayload: maxPayloadBytes + REPLY_ENVELOPE_OVERHEAD_BYTES,
  });

  const handlePublicRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = parseRequestUrl(req.url);
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/healthz') {
      writeJson(res, 200, { status: 'ok' });
      return;
    }

    // --- Worker outbound public surface (/v1/worker/v1/**) ---
    if (
      method === 'POST' &&
      (pathname === '/v1/worker/v1/pairing/start' ||
        pathname === '/v1/worker/v1/pairings')
    ) {
      const body = await readJsonObjectBody(req, PAIRING_BODY_LIMIT_BYTES, {
        allowEmpty: true,
        tooLargeCode: 'personal_worker_payload_too_large',
      });
      const started = workerService.startPairing({
        displayName: asOptionalString(body['displayName']),
        platform: asOptionalString(body['platform']),
        clientVersion: asOptionalString(body['clientVersion']),
        protocolVersion: asInt(body['protocolVersion'], 1),
      });
      writeJson(res, 200, started);
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/v1/worker/v1/pairing/poll' ||
        pathname === '/v1/worker/v1/pairings/poll')
    ) {
      const body = await readJsonObjectBody(req, PAIRING_BODY_LIMIT_BYTES, {
        tooLargeCode: 'personal_worker_payload_too_large',
      });
      const polled = workerService.pollPairing(asString(body['deviceCode']));
      writeJson(res, 200, polled);
      return;
    }

    if (method === 'POST' && pathname === '/v1/worker/v1/enroll') {
      const body = await readJsonObjectBody(req, PAIRING_BODY_LIMIT_BYTES, {
        tooLargeCode: 'personal_worker_payload_too_large',
      });
      const enrolled = workerService.enrollWithToken({
        enrollmentToken: asString(body['enrollmentToken']),
        displayName: asOptionalString(body['displayName']),
        platform: asOptionalString(body['platform']),
        clientVersion: asOptionalString(body['clientVersion']),
        protocolVersion: asInt(body['protocolVersion'], 1),
      });
      writeJson(res, 200, enrolled);
      return;
    }

    if (method === 'POST' && pathname === '/v1/worker/v1/runner-report') {
      const worker = requireWorkerAuth(req);
      const body = await readJsonObjectBody(req, 8192);
      if (
        !workerService.isActiveTokenGeneration(
          worker.tenantId,
          worker.nodeId,
          worker.tokenGeneration,
        )
      ) {
        throw new GatewayError(
          401,
          'worker_token_revoked',
          'Worker credential is no longer active.',
        );
      }
      writeJson(res, 200, fleet.report(worker, body));
      return;
    }

    if (method === 'POST' && pathname === '/v1/worker/v1/poll') {
      const worker = requireWorkerAuth(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES, {
        allowEmpty: true,
        tooLargeCode: 'personal_worker_payload_too_large',
      });
      const rawConnectionId = asString(body['connectionId']);
      const connectionId = rawConnectionId.trim();
      if (
        !isValidConnectionId(rawConnectionId) ||
        !isValidConnectionId(connectionId)
      ) {
        throw new GatewayError(
          400,
          'invalid_connection_id',
          'connectionId must be 1..64 printable characters.',
        );
      }
      workerService.recordHeartbeat(worker, {
        connectionId,
        agentBootId: asOptionalString(body['agentBootId']),
        hostBootId: asOptionalString(body['hostBootId']),
        protocolVersion: asInt(body['protocolVersion'], 1),
        clientVersion: asOptionalString(body['clientVersion']),
        platform: asOptionalString(body['platform']),
        capabilities: asStringArray(body['capabilities']),
        allowedRoots: asStringArray(body['allowedRoots']),
        resources: body['resources'],
      });
      streamRegistry.evictStreamForPoll(
        worker.tenantId,
        worker.nodeId,
        connectionId,
      );
      const pollAbort = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) {
          pollAbort.abort();
        }
      };
      res.once('close', onResClose);
      let requests;
      try {
        requests = await relayCoordinator.pollWait(
          worker.tenantId,
          worker.nodeId,
          connectionId,
          worker.tokenGeneration,
          asInt(body['maxItems'], 4),
          asInt(body['waitMillis'], 20_000),
          pollAbort.signal,
        );
      } finally {
        res.removeListener('close', onResClose);
      }
      if (res.writableEnded || res.destroyed) {
        return;
      }
      if (
        !workerService.isActiveTokenGeneration(
          worker.tenantId,
          worker.nodeId,
          worker.tokenGeneration,
        )
      ) {
        throw new GatewayError(
          401,
          'worker_token_revoked',
          'Worker credential is no longer active.',
        );
      }
      writeJson(res, 200, { nodeId: worker.nodeId, requests });
      return;
    }

    if (
      method === 'POST' &&
      pathname.startsWith('/v1/worker/v1/requests/') &&
      pathname.endsWith(':reply')
    ) {
      const worker = requireWorkerAuth(req);
      if (
        !workerService.isActiveTokenGeneration(
          worker.tenantId,
          worker.nodeId,
          worker.tokenGeneration,
        )
      ) {
        throw new GatewayError(
          401,
          'worker_token_revoked',
          'Worker credential is no longer active.',
        );
      }
      const rawReqId = pathname.slice(
        '/v1/worker/v1/requests/'.length,
        -':reply'.length,
      );
      const requestId = decodePathSegment(rawReqId);
      const body = await readJsonObjectBody(
        req,
        maxPayloadBytes + REPLY_ENVELOPE_OVERHEAD_BYTES,
        { tooLargeCode: 'personal_worker_payload_too_large' },
      );
      const connId = asOptionalString(body['connectionId'])?.trim() || null;
      const accepted = relayCoordinator.submitReply(
        worker.tenantId,
        worker.nodeId,
        requestId,
        connId,
        {
          status: parseReplyStatus(body['status']),
          headers: asStringRecord(body['headers']),
          ...(typeof body['body'] === 'string' ? { body: body['body'] } : {}),
          ...(typeof body['errorCode'] === 'string'
            ? { errorCode: body['errorCode'] }
            : {}),
        },
      );
      writeJson(res, 200, { accepted, requestId });
      return;
    }

    if (method === 'POST' && pathname === '/v1/worker/v1/token:rotate') {
      const worker = requireWorkerAuth(req);
      await readBoundedBody(
        req,
        CONTROL_BODY_LIMIT_BYTES,
        'personal_worker_payload_too_large',
      );
      const rotated = workerService.rotateTokenByWorker(worker);
      writeJson(res, 200, rotated);
      return;
    }

    // --- Management API (/v1/personal-workers/**) ---
    if (method === 'POST' && pathname === '/v1/personal-workers/device-codes') {
      requireManagementAuth(req);
      const body = await readJsonObjectBody(req, PAIRING_BODY_LIMIT_BYTES, {
        allowEmpty: true,
      });
      const started = workerService.startPairing({
        displayName: asOptionalString(body['displayName']),
        platform: asOptionalString(body['platform']),
        clientVersion: asOptionalString(body['clientVersion']),
        protocolVersion: asInt(body['protocolVersion'], 1),
      });
      writeJson(res, 200, started);
      return;
    }

    if (
      method === 'POST' &&
      pathname === '/v1/personal-workers/device-codes/poll'
    ) {
      requireManagementAuth(req);
      const body = await readJsonObjectBody(req, PAIRING_BODY_LIMIT_BYTES);
      const polled = workerService.pollPairing(asString(body['deviceCode']));
      writeJson(res, 200, polled);
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/v1/personal-workers/device-codes/approve' ||
        pathname === '/v1/personal-workers/pairings/approve')
    ) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
      const approved = workerService.approvePairing(
        tenantId,
        actorId,
        asString(body['userCode']),
        asOptionalString(body['displayName']),
      );
      writeJson(res, 200, approved);
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/v1/personal-workers/device-codes/deny' ||
        pathname === '/v1/personal-workers/pairings/deny')
    ) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
      workerService.denyPairing(tenantId, actorId, asString(body['userCode']));
      writeJson(res, 200, { status: 'denied' });
      return;
    }

    if (
      method === 'POST' &&
      pathname === '/v1/personal-workers/enrollment-tokens'
    ) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES, {
        allowEmpty: true,
      });
      const issued = workerService.createEnrollmentToken(
        tenantId,
        actorId,
        asOptionalString(body['displayName']),
      );
      writeJson(res, 200, issued);
      return;
    }

    const pairingNodeMatch =
      /^\/v1\/personal-workers\/pairings\/([^/]+)\/node$/.exec(pathname);
    if (method === 'GET' && pairingNodeMatch) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const node = workerService.getPairingNode(
        tenantId,
        actorId,
        decodePathSegment(pairingNodeMatch[1]!),
      );
      writeJson(res, 200, { node: node ? publicNode(node) : null });
      return;
    }

    if (method === 'GET' && pathname === '/v1/personal-workers/nodes') {
      const { tenantId, actorId } = requireActorHeaders(req);
      const includeRevoked = url.searchParams.get('includeRevoked') === 'true';
      const nodes = workerService.listNodes(tenantId, actorId, includeRevoked);
      writeJson(res, 200, { nodes: nodes.map(publicNode) });
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/v1/personal-workers/probe-directory' ||
        pathname === '/v1/personal-workers/list-directory')
    ) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
      const nodeId = asString(body['nodeId']).trim();
      const targetPath = asString(body['path']);
      const result =
        pathname === '/v1/personal-workers/list-directory'
          ? await workerService.listDirectory(
              tenantId,
              actorId,
              nodeId,
              targetPath,
            )
          : await workerService.probeDirectory(
              tenantId,
              actorId,
              nodeId,
              targetPath,
            );
      writeJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/v1/personal-workers/workspaces') {
      const { tenantId, actorId } = requireActorHeaders(req);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
      const isolationClass = parseIsolationClass(body['isolationClass']);
      const workspace = await workerService.registerWorkspace({
        tenantId,
        actorId,
        nodeId: asString(body['nodeId']).trim(),
        path: asString(body['path']),
        displayName: asOptionalString(body['displayName']),
        isolationClass,
        idempotencyKey: asOptionalString(body['idempotencyKey']),
      });
      writeJson(res, 200, workspace);
      return;
    }

    if (method === 'GET' && pathname === '/v1/personal-workers/workspaces') {
      const { tenantId, actorId } = requireActorHeaders(req);
      const workspaces = workerService.listWorkspaces(tenantId, actorId);
      writeJson(res, 200, { workspaces });
      return;
    }

    const action =
      /^\/v1\/personal-workers\/workspaces\/([^/]+)\/(git|manage|worktree)$/.exec(
        pathname,
      );
    if (method === 'POST' && action) {
      if (!config.managementToken?.trim()) {
        throw new GatewayError(
          403,
          'management_unauthorized',
          'Workspace actions require management authentication.',
        );
      }
      const { tenantId, actorId } = requireActorHeaders(req);
      const workspaceId = decodePathSegment(action[1]!);
      const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
      const operation = body['operation'];
      const keys = Object.keys(body).length;
      if (
        action[2] === 'git' &&
        keys === 1 &&
        (operation === 'status' || operation === 'diff')
      ) {
        const result = await workerService.workspaceGit(
          tenantId,
          actorId,
          workspaceId,
          operation,
        );
        writeJson(res, 200, result);
        return;
      }
      if (
        action[2] === 'manage' &&
        ((operation === 'remove' && keys === 1) ||
          (operation === 'rename' && keys === 2))
      ) {
        workerService.manageWorkspace(
          tenantId,
          actorId,
          workspaceId,
          singleHeader(req.headers, 'x-qwen-workspace-revision'),
          operation === 'remove' ? null : asString(body['displayName']),
        );
        writeJson(res, 200, { ok: true });
        return;
      }
      if (action[2] === 'worktree') {
        const rev = singleHeader(req.headers, 'x-qwen-workspace-revision');
        const req0 = { tenantId, actorId, workspaceId, body, rev };
        writeJson(res, 200, await workerService.workspaceWorktree(req0));
        return;
      }
      throw new GatewayError(
        400,
        'invalid_operation',
        'Invalid workspace operation.',
      );
    }

    const wsDetailMatch = /^\/v1\/personal-workers\/workspaces\/([^/]+)$/.exec(
      pathname,
    );
    if (method === 'GET' && wsDetailMatch) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const workspaceId = decodePathSegment(wsDetailMatch[1]!);
      const workspace = workerService.requireOwnedWorkspace(
        tenantId,
        actorId,
        workspaceId,
      );
      if (config.managementToken?.trim()) {
        res.setHeader('X-Qwen-Workspace-Management', '1');
      }
      writeJson(res, 200, workspace);
      return;
    }

    const nodeMatch =
      /^\/v1\/personal-workers\/nodes\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
    if (nodeMatch) {
      const { tenantId, actorId } = requireActorHeaders(req);
      const nodeId = decodePathSegment(nodeMatch[1]!);
      const action = nodeMatch[2] ?? '';

      if (action === '' && method === 'GET') {
        const node = workerService.requireOwnedNode(tenantId, actorId, nodeId);
        writeJson(res, 200, publicNode(node));
        return;
      }

      if (action === '' && method === 'PATCH') {
        const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
        const updated = workerService.renameNode(
          tenantId,
          actorId,
          nodeId,
          asString(body['displayName']),
        );
        writeJson(res, 200, publicNode(updated));
        return;
      }

      if (
        (action === '' && method === 'DELETE') ||
        (action === 'revoke' && method === 'POST')
      ) {
        await readBoundedBody(req, CONTROL_BODY_LIMIT_BYTES);
        const revoked = workerService.revokeNode(tenantId, actorId, nodeId);
        writeJson(res, 200, toPublicWorkerNode(revoked, false));
        return;
      }

      if (action === 'runner' && method === 'POST') {
        const body = await readJsonObjectBody(req, 1024);
        const node = workerService.requireOwnedNode(tenantId, actorId, nodeId);
        if (node.status !== 'ACTIVE') {
          throw new GatewayError(409, 'worker_revoked', 'Worker is revoked.');
        }
        writeJson(res, 200, fleet.update(node, body));
        return;
      }

      if (action === 'rotate-token' && method === 'POST') {
        await readBoundedBody(req, CONTROL_BODY_LIMIT_BYTES);
        const rotated = workerService.rotateTokenByOwner(
          tenantId,
          actorId,
          nodeId,
        );
        writeJson(res, 200, rotated);
        return;
      }

      if (
        (action === 'probe-directory' || action === 'list-directory') &&
        method === 'POST'
      ) {
        const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
        const result =
          action === 'list-directory'
            ? await workerService.listDirectory(
                tenantId,
                actorId,
                nodeId,
                asString(body['path']),
              )
            : await workerService.probeDirectory(
                tenantId,
                actorId,
                nodeId,
                asString(body['path']),
              );
        writeJson(res, 200, result);
        return;
      }

      if (action === 'workspaces' && method === 'POST') {
        const body = await readJsonObjectBody(req, CONTROL_BODY_LIMIT_BYTES);
        const isolationClass = parseIsolationClass(body['isolationClass']);
        const workspace = await workerService.registerWorkspace({
          tenantId,
          actorId,
          nodeId,
          path: asString(body['path']),
          displayName: asOptionalString(body['displayName']),
          isolationClass,
          idempotencyKey: asOptionalString(body['idempotencyKey']),
        });
        writeJson(res, 200, workspace);
        return;
      }
    }

    throw new GatewayError(404, 'not_found', 'Endpoint not found.');
  };

  const publicServer = http.createServer((req, res) => {
    void handlePublicRequest(req, res).catch((error) => {
      writeError(res, error);
    });
  });
  configureHttpServer(publicServer);

  publicServer.on('upgrade', (req, socket: net.Socket, head) => {
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      writeUpgradeHttpError(socket, 405, 'Method Not Allowed');
      return;
    }
    const url = tryParseRequestUrl(req.url);
    if (!url) {
      writeUpgradeHttpError(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname !== '/v1/worker/v1/stream') {
      writeUpgradeHttpError(socket, 404, 'Not Found');
      return;
    }
    const token = parseBearerToken(req.headers['authorization']);
    const worker = workerService.authenticateBearerToken(token);
    if (!worker) {
      writeUpgradeHttpError(socket, 401, 'Unauthorized');
      return;
    }
    workerWss.handleUpgrade(req, socket, head, (ws) => {
      streamRegistry.handleConnection(ws, worker);
    });
  });

  // --- 2. Java External Provider Server (/provision, /observe, /reattach) ---
  const handleProviderRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = parseRequestUrl(req.url);
    const pathname = url.pathname;

    const bearer = parseBearerToken(req.headers['authorization']);
    if (!constantTimeSecretEquals(bearer, config.providerToken)) {
      throw new GatewayError(
        401,
        'provider_unauthorized',
        'Valid Bearer provider token is required.',
      );
    }

    if (method !== 'POST') {
      throw new GatewayError(405, 'method_not_allowed', 'POST is required.');
    }

    const body = await readJsonObjectBody(req, PROVIDER_BODY_LIMIT_BYTES);
    if (pathname === '/provision') {
      const response = await providerService.provision(body);
      writeJson(res, 200, response);
      return;
    }
    if (pathname === '/observe') {
      const response = await providerService.observe(body);
      writeJson(res, 200, response);
      return;
    }
    if (pathname === '/reattach') {
      const response = await providerService.reattach(body);
      writeJson(res, 200, response);
      return;
    }
    if (pathname === '/workspace-files') {
      const response = await providerService.workspaceFiles(body);
      writeJson(res, 200, response);
      return;
    }
    if (pathname === '/workspace-git') {
      const response = await providerService.workspaceGit(body);
      writeJson(res, 200, response);
      return;
    }

    throw new GatewayError(404, 'not_found', 'Provider endpoint not found.');
  };

  const providerServer = http.createServer((req, res) => {
    void handleProviderRequest(req, res).catch((error) => {
      writeError(res, error);
    });
  });
  configureHttpServer(providerServer);

  // --- 3. Single-Port HTTP + WS Lease Proxy Server ---
  const terminalWss = new WebSocketServer({
    noServer: true,
    maxPayload: maxPayloadBytes,
  });

  const handleProxyRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    if (
      req.method === 'POST' &&
      req.url === '/internal/managed-runtime/v3/attest'
    ) {
      const leaseId = singleHeader(req.headers, 'x-qwen-managed-lease-id');
      if (leaseId && store.confirmedDrain(leaseId)) {
        authenticateLeaseRequest(req.headers, true);
        writeJson(
          res,
          403,
          { error: { code: 'lease_fenced', message: 'Runtime has stopped.' } },
          { 'x-qwen-drain-receipt': 'available' },
        );
        return;
      }
    }
    if (req.url === RECEIPT_PATH && req.method === 'POST') {
      authenticateLeaseRequest(req.headers, true);
      const body = (
        await readBoundedBody(req, CONTROL_BODY_LIMIT_BYTES)
      ).toString('utf8');
      const receipt = store.runInTransaction(() => {
        const { lease } = authenticateLeaseRequest(req.headers, true);
        const ws = store.findWorkspaceById(lease.tenantId, lease.workspaceId);
        const proof = store.confirmedDrain(lease.leaseId);
        if (
          !lease.filesDrain ||
          !pinnedDrain(req, lease, body) ||
          !ws ||
          ws.nodeId !== lease.nodeId ||
          ws.actorId !== lease.actorId ||
          ws.storageRef !== lease.storageRef ||
          ws.registrationRevision !== lease.registrationRevision ||
          !proof ||
          !fileReceipt(proof)
        )
          throw new GatewayError(
            403,
            'lease_fenced',
            'No matching drain receipt.',
          );
        return proof;
      });
      writeJson(res, 200, JSON.parse(receipt));
      return;
    }
    const { lease, node } = authenticateLeaseRequest(req.headers);
    const online = workerService.isNodeOnline(
      node,
      streamRegistry.hasActiveStream(node.tenantId, node.nodeId),
    );
    if (!online) {
      throw new GatewayError(
        503,
        'personal_worker_offline',
        'Owning personal worker is offline.',
      );
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = parseRequestUrl(req.url);
    const pathname = url.pathname;
    const rawBodyBuf = await readBoundedBody(req, maxPayloadBytes);
    let bodyText: string | undefined =
      rawBodyBuf.byteLength > 0 ? rawBodyBuf.toString('utf8') : undefined;

    assertNoReservedTerminalCallId(pathname, bodyText);

    if (isAttestPath(pathname)) {
      bodyText = translateAttestRequestBody(
        bodyText,
        lease.virtualMountRoot,
        lease.canonicalRoot,
      );
    }

    const forwardedHeaders = flattenIncomingHeaders(req.headers);
    forwardedHeaders['x-qwen-personal-runtime-instance'] =
      lease.runtimeInstanceId;

    const reply = await relayCoordinator.send(lease.tenantId, lease.nodeId, {
      kind: 'RUNTIME_HTTP',
      method,
      path: `${pathname}${url.search}`,
      headers: forwardedHeaders,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      timeoutMs: relayTimeoutMs,
    });

    const status = reply.status;
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid HTTP status code.',
      );
    }
    if (status >= 300 && status <= 399) {
      throw new GatewayError(
        502,
        'personal_worker_redirect_refused',
        'Personal worker HTTP redirects are not permitted on lease proxy routes.',
      );
    }

    const normalizedRoutePath = normalizeRuntimeRoutePath(pathname);
    if (
      method === 'POST' &&
      (normalizedRoutePath ===
        '/internal/managed-runtime/v2/publication:stop-drained' ||
        normalizedRoutePath === '/internal/managed-runtime/v2/stop-drained') &&
      status === 200 &&
      isStopDrainedConfirmed(reply.body)
    ) {
      const headers = filterOutgoingHeaders(reply.headers);
      const recoverable =
        lease.filesDrain &&
        req.url === STOP_PATH &&
        pinnedDrain(req, lease, bodyText) &&
        fileReceipt(reply.body) &&
        headers['cache-control'] === 'no-store' &&
        !('content-encoding' in headers) &&
        /^application\/json(?:;\s*charset=utf-8)?$/i.test(
          headers['content-type'] ?? '',
        );
      if (
        !store.stopIfCurrent(lease, now(), recoverable ? reply.body : undefined)
      )
        throw new GatewayError(403, 'lease_fenced', 'Original lease changed.');
    }

    let responseBody = reply.body ?? '';
    if (isAttestPath(pathname) && responseBody.length > 0) {
      responseBody =
        translateAttestResponseBody(
          responseBody,
          lease.virtualMountRoot,
          lease.canonicalRoot,
        ) ?? responseBody;
    }

    const outHeaders = filterOutgoingHeaders(reply.headers);
    // Only the gateway can advertise a locally persisted receipt.
    delete outHeaders['x-qwen-drain-receipt'];
    const encoded = Buffer.from(responseBody, 'utf8');
    outHeaders['content-length'] = String(encoded.byteLength);
    if (!outHeaders['cache-control']) {
      outHeaders['cache-control'] = 'no-store';
    }
    res.writeHead(status, outHeaders);
    res.end(encoded);
  };

  const proxyServer = http.createServer((req, res) => {
    void handleProxyRequest(req, res).catch((error) => {
      writeError(res, error);
    });
  });
  configureHttpServer(proxyServer);

  proxyServer.on('upgrade', (req, socket: net.Socket, head) => {
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      writeUpgradeHttpError(socket, 405, 'Method Not Allowed');
      return;
    }
    const url = tryParseRequestUrl(req.url);
    if (!url) {
      writeUpgradeHttpError(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname !== '/internal/managed-runtime/v3/terminal') {
      writeUpgradeHttpError(socket, 404, 'Not Found');
      return;
    }

    let leaseCtx: {
      lease: RuntimeLeaseRecord;
      node: WorkerNodeRecord;
      leaseToken: string;
    };
    try {
      leaseCtx = authenticateLeaseRequest(req.headers);
    } catch (error) {
      const status = isGatewayError(error) ? error.status : 401;
      const reason =
        status === 403
          ? 'Forbidden'
          : status === 503
            ? 'Service Unavailable'
            : 'Unauthorized';
      writeUpgradeHttpError(socket, status, reason);
      return;
    }

    const terminalId = url.searchParams.get('terminalId')?.trim() ?? '';
    if (!terminalId || !isSafeRuntimeIdentifier(terminalId)) {
      writeUpgradeHttpError(socket, 400, 'Bad Request');
      return;
    }
    const rawCwd = url.searchParams.get('cwd')?.trim() || undefined;
    let mappedCwd: string | undefined;
    let sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    if (sessionId && !isSafeRuntimeIdentifier(sessionId)) {
      writeUpgradeHttpError(socket, 400, 'Bad Request');
      return;
    }
    const replay = url.searchParams.get('replay')?.trim() || undefined;
    if (replay !== undefined && !isValidReplayParam(replay)) {
      writeUpgradeHttpError(socket, 400, 'Bad Request');
      return;
    }
    if (rawCwd) {
      if (rawCwd.startsWith('/')) {
        try {
          mappedCwd = mapVirtualPathToHost(
            rawCwd,
            leaseCtx.lease.virtualMountRoot,
            leaseCtx.lease.canonicalRoot,
          );
        } catch {
          writeUpgradeHttpError(socket, 400, 'Bad Request');
          return;
        }
      } else if (
        !sessionId &&
        isSafeRuntimeIdentifier(rawCwd) &&
        !rawCwd.includes('..')
      ) {
        // Java TerminalRelayHandler passes the Managed sessionId in the `cwd` query parameter.
        sessionId = rawCwd;
      } else {
        writeUpgradeHttpError(socket, 400, 'Bad Request');
        return;
      }
    }

    if (
      !streamRegistry.hasActiveStream(
        leaseCtx.lease.tenantId,
        leaseCtx.lease.nodeId,
      )
    ) {
      writeUpgradeHttpError(socket, 503, 'Service Unavailable');
      return;
    }

    if (
      streamRegistry.countTerminalChannels(
        leaseCtx.lease.tenantId,
        leaseCtx.lease.nodeId,
      ) >= maxTerminalChannelsPerNode
    ) {
      writeUpgradeHttpError(socket, 429, 'Too Many Requests');
      return;
    }

    terminalWss.handleUpgrade(req, socket, head, (upstreamWs) => {
      let opened = false;
      let closed = false;
      let pendingBytes = 0;
      const pendingFrames: Array<{
        isBinary: boolean;
        payload: Buffer | string;
      }> = [];
      let channelId: string | null = null;
      let openTimer: NodeJS.Timeout | null = null;

      const clearOpenTimer = () => {
        if (openTimer) {
          clearTimeout(openTimer);
          openTimer = null;
        }
      };

      const teardown = (
        code: number,
        reason: string,
        notifyWorker: boolean,
      ) => {
        if (closed) {
          return;
        }
        closed = true;
        clearOpenTimer();
        pendingFrames.length = 0;
        const activeChannelId = channelId;
        channelId = null;
        if (notifyWorker && activeChannelId) {
          streamRegistry.closeTerminalChannel(
            activeChannelId,
            normalizeWsCloseCode(code),
            reason,
          );
        }
        safeCloseUpstreamWs(upstreamWs, code, reason);
      };

      const sendToWorker = (isBinary: boolean, payload: Buffer | string) => {
        if (!channelId) {
          return false;
        }
        if (isBinary) {
          return streamRegistry.sendTerminalBinary(
            channelId,
            Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
          );
        }
        return streamRegistry.sendTerminalText(
          channelId,
          typeof payload === 'string' ? payload : payload.toString('utf8'),
        );
      };

      channelId = streamRegistry.openTerminalChannel({
        tenantId: leaseCtx.lease.tenantId,
        nodeId: leaseCtx.lease.nodeId,
        runtimeInstanceId: leaseCtx.lease.runtimeInstanceId,
        leaseToken: leaseCtx.leaseToken,
        leaseId: leaseCtx.lease.leaseId,
        leaseEpoch: leaseCtx.lease.leaseEpoch,
        sessionId,
        terminalId,
        cwd: mappedCwd,
        replay,
        listener: {
          onOpened: () => {
            if (closed) {
              return;
            }
            clearOpenTimer();
            opened = true;
            for (const queued of pendingFrames.splice(0)) {
              if (!sendToWorker(queued.isBinary, queued.payload)) {
                teardown(TERMINAL_LOST_CLOSE_CODE, 'backpressure', true);
                return;
              }
            }
            pendingBytes = 0;
          },
          onText: (text) => {
            if (closed || upstreamWs.readyState !== WebSocket.OPEN) {
              return;
            }
            if (upstreamWs.bufferedAmount > MAX_UPSTREAM_WS_BUFFERED_BYTES) {
              teardown(TERMINAL_LOST_CLOSE_CODE, 'upstream_backpressure', true);
              return;
            }
            upstreamWs.send(text);
          },
          onBinary: (bytes) => {
            if (closed || upstreamWs.readyState !== WebSocket.OPEN) {
              return;
            }
            if (upstreamWs.bufferedAmount > MAX_UPSTREAM_WS_BUFFERED_BYTES) {
              teardown(TERMINAL_LOST_CLOSE_CODE, 'upstream_backpressure', true);
              return;
            }
            upstreamWs.send(bytes, { binary: true });
          },
          onClosed: (code, reason) => {
            teardown(code, reason || 'terminal_closed', false);
          },
        },
      });

      if (!channelId) {
        teardown(TERMINAL_LOST_CLOSE_CODE, 'worker_stream_unavailable', false);
        return;
      }

      openTimer = setTimeout(() => {
        if (!opened && !closed) {
          teardown(TERMINAL_LOST_CLOSE_CODE, 'terminal_open_timeout', true);
        }
      }, terminalOpenTimeoutMs);
      openTimer.unref();

      upstreamWs.on('message', (data, isBinary) => {
        if (closed) {
          return;
        }
        const payload = isBinary
          ? Buffer.isBuffer(data)
            ? data
            : Buffer.from(
                Array.isArray(data)
                  ? Buffer.concat(data)
                  : new Uint8Array(data),
              )
          : typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Buffer.from(
                  Array.isArray(data)
                    ? Buffer.concat(data)
                    : new Uint8Array(data),
                ).toString('utf8');

        if (!opened) {
          const size = Buffer.isBuffer(payload)
            ? payload.byteLength
            : Buffer.byteLength(payload, 'utf8');
          if (
            pendingFrames.length >= MAX_TERMINAL_PENDING_FRAMES ||
            pendingBytes + size > MAX_TERMINAL_PENDING_BYTES
          ) {
            teardown(TERMINAL_LOST_CLOSE_CODE, 'buffer_overflow', true);
            return;
          }
          pendingBytes += size;
          pendingFrames.push({ isBinary, payload });
          return;
        }

        if (!sendToWorker(isBinary, payload)) {
          teardown(TERMINAL_LOST_CLOSE_CODE, 'worker_backpressure', true);
        }
      });

      upstreamWs.on('close', (code, reasonBuf) => {
        const reason = reasonBuf.toString('utf8') || 'client_closed';
        teardown(code, reason, true);
      });

      upstreamWs.on('error', () => {
        teardown(TERMINAL_LOST_CLOSE_CODE, 'upstream_error', true);
      });
    });
  });

  const providerHost = config.providerHost?.trim() || '127.0.0.1';
  const proxyHost = config.proxyHost?.trim() || '127.0.0.1';

  let publicPort = 0;
  let providerPort = 0;
  let proxyPort = 0;
  let sweepTimer: NodeJS.Timeout | null = null;

  try {
    [publicPort, providerPort, proxyPort] = await Promise.all([
      listenServer(publicServer, publicHost, config.publicPort ?? 0),
      listenServer(providerServer, providerHost, config.providerPort ?? 0),
      listenServer(proxyServer, proxyHost, config.proxyPort ?? 0),
    ]);
    resolvedProxyOrigin =
      explicitProxyOrigin ?? formatOrigin(proxyHost, proxyPort);
  } catch (error) {
    unsubRevoke();
    streamRegistry.close();
    relayCoordinator.close();
    await Promise.all([
      closeWss(workerWss),
      closeWss(terminalWss),
      closeServer(publicServer),
      closeServer(providerServer),
      closeServer(proxyServer),
    ]);
    store.close();
    throw error;
  }

  const sweepIntervalMs = config.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      try {
        fleet.sweep();
        workerService.sweepStaleState();
      } catch {
        // Ignore transient sweep errors.
      }
    }, sweepIntervalMs);
    sweepTimer.unref();
  }

  let closed = false;
  return {
    publicUrl: formatOrigin(publicHost, publicPort),
    providerUrl: formatOrigin(providerHost, providerPort),
    proxyOrigin: resolvedProxyOrigin,
    publicPort,
    providerPort,
    proxyPort,
    store,
    workerService,
    providerService,
    streamRegistry,
    relayCoordinator,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      unsubRevoke();
      streamRegistry.close();
      relayCoordinator.close();
      await Promise.all([
        closeWss(workerWss),
        closeWss(terminalWss),
        closeServer(publicServer),
        closeServer(providerServer),
        closeServer(proxyServer),
      ]);
      store.close();
    },
  };
}
