/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import { expect } from 'vitest';
import { createWorkerGateway, type WorkerGatewayInstance } from './index.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

export const cleanups: Array<() => Promise<void>> = [];

export async function cleanupContractHardeningTestHelpers(): Promise<void> {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export async function startCustomHttpServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind server'));
        return;
      }
      resolve(addr.port);
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function setupProvisionedGateway(options?: {
  terminalOpenTimeoutMs?: number;
  maxTerminalChannelsPerNode?: number;
  onProxyHttp?: (
    req: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
  onTerminalFrame?: (
    frame: Record<string, unknown>,
    send: (reply: Record<string, unknown>) => void,
  ) => void;
  beforeRuntimeReply?: () => void;
  onStop?: (
    req: Record<string, unknown>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  readyOverride?: (bootObj: Record<string, unknown>) => Record<string, unknown>;
}): Promise<{
  gateway: WorkerGatewayInstance;
  nodeId: string;
  workspaceId: string;
  virtualMountRoot: string;
  physicalKey: string;
  leaseHeaders: Record<string, string>;
  worker: Awaited<ReturnType<typeof connectSimulatedWorker>>;
}> {
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'java-provider-secret',
    managementToken: 'mgmt-secret',
    sweepIntervalMs: 0,
    terminalOpenTimeoutMs: options?.terminalOpenTimeoutMs,
    maxTerminalChannelsPerNode: options?.maxTerminalChannelsPerNode,
  });
  cleanups.push(() => gateway.close());

  const enrollToken = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'HardeningBox' },
    actorHeaders('tenant-h', 'alice', 'mgmt-secret'),
  );
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: enrollToken.json['enrollmentToken'],
    platform: 'linux',
    clientVersion: '0.31.0',
    protocolVersion: 1,
  });
  const nodeId = String(enrolled.json['nodeId']);
  const deviceToken = String(enrolled.json['deviceToken']);

  const worker = await connectSimulatedWorker({
    publicUrl: gateway.publicUrl,
    deviceToken,
    connectionId: 'hardening-conn-1',
    onRequest: (req) => {
      const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
        string,
        unknown
      >;
      if (req['kind'] === 'REGISTER_STORAGE') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: '/home/alice/repo',
            markerId: 'marker-h-1',
          }),
        };
      }
      if (req['kind'] === 'OBSERVE') {
        options?.beforeRuntimeReply?.();
        return {
          status: 200,
          body: JSON.stringify({ ...bodyObj, state: 'alive' }),
        };
      }
      if (req['kind'] === 'STOP') {
        return (
          options?.onStop?.(req) ?? {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              stopped: true,
              runtimeInstanceId: bodyObj['runtimeInstanceId'],
            }),
          }
        );
      }
      if (req['kind'] === 'PROVISION') {
        options?.beforeRuntimeReply?.();
        const bootObj = bodyObj['boot'] as Record<string, unknown>;
        const ready = options?.readyOverride
          ? options.readyOverride(bootObj)
          : {
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: bootObj['runtimeInstanceId'],
              runtimeIncarnation: bootObj['runtimeIncarnation'],
              leaseId: bootObj['leaseId'],
              epoch: bootObj['epoch'],
            };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ready),
        };
      }
      if (req['kind'] === 'RUNTIME_HTTP' && options?.onProxyHttp) {
        const custom = options.onProxyHttp(req);
        if (custom) {
          return custom;
        }
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, path: req['path'] }),
      };
    },
    onTerminalFrame: options?.onTerminalFrame,
  });
  cleanups.push(() => worker.close());

  const wsReg = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/workspaces`,
    { nodeId, path: '/home/alice/repo', displayName: 'Repo' },
    actorHeaders('tenant-h', 'alice', 'mgmt-secret'),
  );
  expect(wsReg.status).toBe(200);
  const workspaceId = String(wsReg.json['workspaceId']);
  const virtualMountRoot = String(wsReg.json['virtualMountRoot']);
  const physicalKey = String(wsReg.json['physicalKey']);

  const leaseHeaders = {
    Authorization: 'Bearer lease-tok-h-1',
    'X-Qwen-Managed-Lease-Id': 'lease-h-1',
    'X-Qwen-Managed-Lease-Epoch': '1',
  };

  if (!options?.readyOverride) {
    const prov = await postJson(
      `${gateway.providerUrl}/provision`,
      buildJavaProvisionBody({
        tenantId: 'tenant-h',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'handle-h-1',
        leaseId: 'lease-h-1',
        leaseToken: 'lease-tok-h-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-h-1',
        runtimeIncarnation: 'inc-h-1',
        provisionRequestId: 'prov-h-1',
      }),
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(prov.status).toBe(200);
  }

  return {
    gateway,
    nodeId,
    workspaceId,
    virtualMountRoot,
    physicalKey,
    leaseHeaders,
    worker,
  };
}
