/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import WebSocket from 'ws';

export interface RecordedJavaRequest {
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

export interface MockJavaServer {
  readonly baseUrl: string;
  readonly requests: RecordedJavaRequest[];
  close(): Promise<void>;
}

export async function startMockJavaWorkspaceServer(
  expectedOperatorHeader: string,
  expectedOperatorValue: string,
): Promise<MockJavaServer> {
  const requests: RecordedJavaRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      requests.push({
        path: req.url ?? '/',
        headers: req.headers,
        body: parsed,
      });

      const actualAuth = req.headers[expectedOperatorHeader.toLowerCase()];
      if (actualAuth !== expectedOperatorValue) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 'operator_credential_required',
              message: 'Forbidden',
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock Java server'));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export interface SimulatedWorkerHandle {
  readonly ws: WebSocket;
  readonly receivedRequests: Array<Record<string, unknown>>;
  readonly terminalFrames: Array<Record<string, unknown>>;
  readonly closedPromise: Promise<{ code: number; reason: string }>;
  sendFrame(frame: Record<string, unknown>): void;
  close(): Promise<void>;
}

export async function connectSimulatedWorker(params: {
  publicUrl: string;
  deviceToken: string;
  connectionId: string;
  capabilities?: readonly string[];
  resources?: Record<string, unknown>;
  onRequest?: (
    req: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onTerminalFrame?: (
    frame: Record<string, unknown>,
    send: (reply: Record<string, unknown>) => void,
  ) => void;
}): Promise<SimulatedWorkerHandle> {
  const wsUrl =
    params.publicUrl.replace(/^http/, 'ws') + '/v1/worker/v1/stream';
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${params.deviceToken}` },
  });

  const receivedRequests: Array<Record<string, unknown>> = [];
  const terminalFrames: Array<Record<string, unknown>> = [];
  const sendFrame = (frame: Record<string, unknown>) => {
    ws.send(JSON.stringify(frame));
  };

  let resolveClose!: (info: { code: number; reason: string }) => void;
  const closedPromise = new Promise<{ code: number; reason: string }>(
    (resolve) => {
      resolveClose = resolve;
    },
  );
  ws.on('close', (code, reasonBuf) => {
    resolveClose({ code, reason: reasonBuf.toString('utf8') });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    ws.once('error', onError);
    ws.once('open', () => {
      ws.off('error', onError);
      sendFrame({
        type: 'hello',
        connectionId: params.connectionId,
        agentBootId: 'agent-boot-1',
        hostBootId: 'host-boot-1',
        protocolVersion: 1,
        clientVersion: '0.30.9',
        platform: 'darwin',
        resources: params.resources,
        capabilities: params.capabilities ?? ['terminal/1', 'fg-shell/1'],
        allowedRoots: ['/Users/alice/My Project', 'C:\\Users\\alice\\My Repo'],
      });
    });

    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8')) as Record<
        string,
        unknown
      >;
      const type = frame['type'];
      if (type === 'welcome') {
        resolve();
        return;
      }
      if (type === 'request') {
        const req = frame['request'] as Record<string, unknown>;
        receivedRequests.push(req);
        if (params.onRequest) {
          void Promise.resolve(params.onRequest(req)).then((reply) => {
            sendFrame({
              type: 'reply',
              requestId: req['requestId'],
              ...reply,
            });
          });
        }
        return;
      }
      if (
        type === 'terminal.open' ||
        type === 'terminal.data' ||
        type === 'terminal.close'
      ) {
        terminalFrames.push(frame);
        params.onTerminalFrame?.(frame, sendFrame);
      }
    });
  });

  return {
    ws,
    receivedRequests,
    terminalFrames,
    closedPromise,
    sendFrame,
    close: async () => {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000, 'test_done');
        await closedPromise;
      }
    },
  };
}

export async function postJson(
  url: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<{
  status: number;
  json: Record<string, unknown>;
  headers: Headers;
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text.length > 0) {
    parsed = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: res.status, json: parsed, headers: res.headers };
}

export function actorHeaders(
  tenantId: string,
  actorId: string,
  managementToken?: string,
): Record<string, string> {
  return {
    'X-Qwen-Tenant-Id': tenantId,
    'X-Qwen-Actor-Id': actorId,
    ...(managementToken ? { 'X-Qwen-Management-Token': managementToken } : {}),
  };
}

export function buildJavaProvisionBody(params: {
  tenantId: string;
  workspaceId: string;
  virtualMountRoot: string;
  physicalKey: string;
  handle: string;
  leaseId: string;
  leaseToken: string;
  leaseEpoch: number;
  runtimeInstanceId: string;
  runtimeIncarnation: string;
  provisionRequestId: string;
}): Record<string, unknown> {
  const capabilityDigest = `sha256:${'b'.repeat(64)}`;
  return {
    protocolVersion: 1,
    provisionRequestId: params.provisionRequestId,
    identity: `ident-${params.provisionRequestId}`,
    handle: params.handle,
    workerVersion: '0.30.9',
    scope: {
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      workspaceGeneration: '1',
      storageId: params.workspaceId,
      mountRoot: params.virtualMountRoot,
      capabilityDigest,
      isolationClass: 'session',
    },
    boot: {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId: params.runtimeInstanceId,
      runtimeIncarnation: params.runtimeIncarnation,
      leaseId: params.leaseId,
      provisionRequestId: params.provisionRequestId,
      epoch: params.leaseEpoch,
      token: params.leaseToken,
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      workspaceGeneration: '1',
      storageId: params.workspaceId,
      mountRoot: params.virtualMountRoot,
      capabilityDigest,
      isolationClass: 'session',
      storage: {
        kind: 'external',
        physicalKey: params.physicalKey,
        aliasPath: params.virtualMountRoot,
        mountRoot: params.virtualMountRoot,
        registrationRevision: 1,
      },
    },
  };
}
