/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from './crypto-utils.js';
import { FILES_DIGEST, RECEIPT_PATH, STOP_PATH } from './drain-receipt.js';
import { createWorkerGateway, type WorkerGatewayInstance } from './index.js';
import { SqliteGatewayStore } from './store.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';
import type { WorkspaceIsolationClass } from './types.js';

const EXTERNAL_SHELL_CAPABILITY_DIGEST = `sha256:${sha256Hex(
  'managed-workspace-execution/1;external-shell/1',
)}`;

const VALID_PROOF = {
  resourceId: 'f120dc54-3d91-4dbb-84e3-3ca1127a883c',
  kind: 'external-publication',
  schemaVersion: 1,
  byteLength: 231,
  digest: 'a'.repeat(64),
};

const VALID_RECEIPT_OBJ = {
  protocolVersion: 2,
  state: 'drained',
  proof: VALID_PROOF,
  receipts: [],
};

const VALID_RECEIPT_BODY = JSON.stringify(VALID_RECEIPT_OBJ);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
});

interface DrainHarnessOptions {
  workspaceIsolationClass?: WorkspaceIsolationClass;
  scopeIsolationClass?: WorkspaceIsolationClass;
  bootCapabilityDigest?: string;
  scopeCapabilityDigest?: string | null;
  onRuntimeHttp?: (
    req: Record<string, unknown>,
    gateway: WorkerGatewayInstance,
    leaseId: string,
  ) => Record<string, unknown>;
}

async function setupDrainHarness(options?: DrainHarnessOptions) {
  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'java-provider-secret',
    managementToken: 'mgmt-secret',
    sweepIntervalMs: 0,
  });
  cleanups.push(() => gateway.close());

  const enrollToken = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'DrainBox' },
    actorHeaders('tenant-d', 'alice', 'mgmt-secret'),
  );
  expect(enrollToken.status).toBe(200);
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: enrollToken.json['enrollmentToken'],
    platform: 'linux',
    clientVersion: '0.31.0',
    protocolVersion: 1,
  });
  expect(enrolled.status).toBe(200);

  const nodeId = String(enrolled.json['nodeId']);
  const deviceToken = String(enrolled.json['deviceToken']);
  const leaseId = 'lease-drain-1';

  const worker = await connectSimulatedWorker({
    publicUrl: gateway.publicUrl,
    deviceToken,
    connectionId: 'drain-conn-1',
    capabilities: ['terminal/1', 'fg-shell/1'],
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
            markerId: 'marker-d-1',
          }),
        };
      }
      if (req['kind'] === 'PROVISION') {
        const bootObj = bodyObj['boot'] as Record<string, unknown>;
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'ready',
            version: 2,
            managedContext: 'managed-context/1',
            runtimeInstanceId: bootObj['runtimeInstanceId'],
            runtimeIncarnation: bootObj['runtimeIncarnation'],
            leaseId: bootObj['leaseId'],
            epoch: bootObj['epoch'],
          }),
        };
      }
      if (req['kind'] === 'RUNTIME_HTTP' && options?.onRuntimeHttp) {
        return options.onRuntimeHttp(req, gateway, leaseId);
      }
      return {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
        body: VALID_RECEIPT_BODY,
      };
    },
  });
  cleanups.push(() => worker.close());

  const wsReg = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/workspaces`,
    {
      nodeId,
      path: '/home/alice/repo',
      displayName: 'DrainRepo',
      isolationClass: options?.workspaceIsolationClass ?? 'session',
    },
    actorHeaders('tenant-d', 'alice', 'mgmt-secret'),
  );
  expect(wsReg.status).toBe(200);

  const workspaceId = String(wsReg.json['workspaceId']);
  const virtualMountRoot = String(wsReg.json['virtualMountRoot']);
  const physicalKey = String(wsReg.json['physicalKey']);

  const provBody = buildJavaProvisionBody({
    tenantId: 'tenant-d',
    workspaceId,
    virtualMountRoot,
    physicalKey,
    handle: 'handle-drain-1',
    leaseId,
    leaseToken: 'lease-tok-drain-1',
    leaseEpoch: 1,
    runtimeInstanceId: 'rt-drain-1',
    runtimeIncarnation: 'inc-drain-1',
    provisionRequestId: 'prov-drain-1',
  });
  const scope = provBody['scope'] as Record<string, unknown>;
  const boot = provBody['boot'] as Record<string, unknown>;
  const bootDigest = options?.bootCapabilityDigest ?? FILES_DIGEST;
  boot['capabilityDigest'] = bootDigest;
  scope['isolationClass'] = options?.scopeIsolationClass ?? 'session';
  if (options?.scopeCapabilityDigest === null) {
    delete scope['capabilityDigest'];
  } else {
    scope['capabilityDigest'] = options?.scopeCapabilityDigest ?? bootDigest;
  }

  const provisioned = await postJson(
    `${gateway.providerUrl}/provision`,
    provBody,
    { Authorization: 'Bearer java-provider-secret' },
  );
  expect(provisioned.status).toBe(200);

  const stopHeaders: Record<string, string> = {
    Authorization: 'Bearer lease-tok-drain-1',
    'X-Qwen-Managed-Lease-Id': leaseId,
    'X-Qwen-Managed-Lease-Epoch': '1',
    'X-Qwen-Managed-Runtime-Incarnation': 'inc-drain-1',
    'X-Qwen-Managed-Storage-Revision': '1',
  };

  return {
    gateway,
    leaseId,
    stopHeaders,
    stopUrl: `${gateway.proxyOrigin}${STOP_PATH}`,
    receiptUrl: `${gateway.proxyOrigin}${RECEIPT_PATH}`,
    attestUrl: `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
  };
}

async function postRawHttp(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function readConfirmedDrain(
  gateway: WorkerGatewayInstance,
  leaseId: string,
): string | null {
  expect(gateway.store).toBeInstanceOf(SqliteGatewayStore);
  return (gateway.store as SqliteGatewayStore).confirmedDrain(leaseId);
}

async function assertNoPersistedReceipt(harness: {
  gateway: WorkerGatewayInstance;
  leaseId: string;
  stopHeaders: Record<string, string>;
  receiptUrl: string;
  attestUrl: string;
}) {
  expect(readConfirmedDrain(harness.gateway, harness.leaseId)).toBeNull();

  const receiptRes = await postJson(
    harness.receiptUrl,
    { protocolVersion: 2, channel: 'all' },
    harness.stopHeaders,
  );
  expect(receiptRes.status).toBe(403);
  expect((receiptRes.json['error'] as Record<string, unknown>)['code']).toBe(
    'lease_fenced',
  );

  const attestRes = await fetch(harness.attestUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...harness.stopHeaders,
    },
    body: '{}',
  });
  expect(attestRes.status).toBe(403);
  expect(attestRes.headers.get('x-qwen-drain-receipt')).toBeNull();
  await attestRes.text();
}

describe('Worker Gateway drain-receipt recovery predicate and header guards', () => {
  it('persists receipt and advertises x-qwen-drain-receipt on attest when all recovery predicates hold', async () => {
    const harness = await setupDrainHarness({
      onRuntimeHttp: () => ({
        status: 200,
        headers: {
          'content-type': 'Application/JSON; charset=UTF-8',
          'cache-control': 'no-store',
        },
        body: VALID_RECEIPT_BODY,
      }),
    });

    expect(
      harness.gateway.store.findLeaseById(harness.leaseId)?.filesDrain,
    ).toBe(true);

    const stopRes = await postJson(
      harness.stopUrl,
      { protocolVersion: 2, channel: 'all' },
      harness.stopHeaders,
    );
    expect(stopRes.status).toBe(200);
    expect(readConfirmedDrain(harness.gateway, harness.leaseId)).toBe(
      VALID_RECEIPT_BODY,
    );

    const receiptRes = await postJson(
      harness.receiptUrl,
      { protocolVersion: 2, channel: 'all' },
      harness.stopHeaders,
    );
    expect(receiptRes.status).toBe(200);
    expect(receiptRes.json).toEqual(VALID_RECEIPT_OBJ);

    const attestRes = await fetch(harness.attestUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...harness.stopHeaders,
      },
      body: '{}',
    });
    expect(attestRes.status).toBe(403);
    expect(attestRes.headers.get('x-qwen-drain-receipt')).toBe('available');
    await attestRes.text();
  });

  it('does not persist confirmed_drains when cache-control is missing or not exact no-store', async () => {
    for (const cacheControl of [
      undefined,
      'public, max-age=60',
      'no-cache',
      'private, no-store',
    ]) {
      const harness = await setupDrainHarness({
        onRuntimeHttp: () => ({
          status: 200,
          headers: {
            'content-type': 'application/json',
            ...(cacheControl !== undefined
              ? { 'cache-control': cacheControl }
              : {}),
          },
          body: VALID_RECEIPT_BODY,
        }),
      });

      const stopRes = await postJson(
        harness.stopUrl,
        { protocolVersion: 2, channel: 'all' },
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('does not persist confirmed_drains when stop-drained response carries content-encoding', async () => {
    for (const encoding of ['gzip', 'identity']) {
      const harness = await setupDrainHarness({
        onRuntimeHttp: () => ({
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'content-encoding': encoding,
          },
          body: VALID_RECEIPT_BODY,
        }),
      });

      const stopRes = await postRawHttp(
        harness.stopUrl,
        JSON.stringify({ protocolVersion: 2, channel: 'all' }),
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(stopRes.headers['content-encoding']).toBe(encoding);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('does not persist confirmed_drains when stop-drained response has invalid content-type', async () => {
    for (const contentType of [
      undefined,
      'text/plain',
      'application/octet-stream',
      'application/json; charset=iso-8859-1',
    ]) {
      const harness = await setupDrainHarness({
        onRuntimeHttp: () => ({
          status: 200,
          headers: {
            'cache-control': 'no-store',
            ...(contentType !== undefined
              ? { 'content-type': contentType }
              : {}),
          },
          body: VALID_RECEIPT_BODY,
        }),
      });

      const stopRes = await postJson(
        harness.stopUrl,
        { protocolVersion: 2, channel: 'all' },
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('does not persist confirmed_drains when stop-drained body fails fileReceipt validation', async () => {
    const invalidBodies = [
      JSON.stringify({
        ...VALID_RECEIPT_OBJ,
        receipts: [
          {
            channelId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
            receipt: VALID_PROOF,
          },
        ],
      }),
      JSON.stringify(VALID_RECEIPT_OBJ, null, 2),
      JSON.stringify({ protocolVersion: 2, state: 'drained', receipts: [] }),
    ];

    for (const body of invalidBodies) {
      const harness = await setupDrainHarness({
        onRuntimeHttp: () => ({
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          },
          body,
        }),
      });

      const stopRes = await postJson(
        harness.stopUrl,
        { protocolVersion: 2, channel: 'all' },
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('strips forged upstream x-qwen-drain-receipt headers from proxied responses', async () => {
    const harness = await setupDrainHarness({
      onRuntimeHttp: (req) => {
        if (req['path'] === '/internal/managed-runtime/v3/attest') {
          return {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'X-Qwen-Drain-Receipt': 'available',
              'x-upstream-marker': 'kept-attest',
            },
            body: JSON.stringify({
              error: { code: 'lease_fenced', message: 'Forged upstream 403' },
            }),
          };
        }
        return {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-qwen-drain-receipt': 'available',
            'x-upstream-marker': 'kept-normal',
          },
          body: JSON.stringify({ ok: true }),
        };
      },
    });

    const forgedAttest = await fetch(harness.attestUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...harness.stopHeaders,
      },
      body: '{}',
    });
    expect(forgedAttest.status).toBe(403);
    expect(forgedAttest.headers.get('x-qwen-drain-receipt')).toBeNull();
    expect(forgedAttest.headers.get('x-upstream-marker')).toBe('kept-attest');
    await forgedAttest.text();

    const forgedNormal = await postJson(
      `${harness.gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
      { executionCallId: 'call-1' },
      harness.stopHeaders,
    );
    expect(forgedNormal.status).toBe(200);
    expect(forgedNormal.headers.get('x-qwen-drain-receipt')).toBeNull();
    expect(forgedNormal.headers.get('x-upstream-marker')).toBe('kept-normal');
  });

  it('returns 403 lease_fenced and does not persist receipt when stopIfCurrent returns false', async () => {
    const harness = await setupDrainHarness({
      onRuntimeHttp: (_req, gateway, leaseId) => {
        // Simulate concurrent lease state transition while stop-drained is in flight.
        gateway.store.updateLeaseState(leaseId, 'STOPPED', Date.now());
        return {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          },
          body: VALID_RECEIPT_BODY,
        };
      },
    });

    const stopRes = await postJson(
      harness.stopUrl,
      { protocolVersion: 2, channel: 'all' },
      harness.stopHeaders,
    );
    expect(stopRes.status).toBe(403);
    expect((stopRes.json['error'] as Record<string, unknown>)['code']).toBe(
      'lease_fenced',
    );
    await assertNoPersistedReceipt(harness);
  });
});

describe('ExternalProviderService filesDrain negative guards', () => {
  it('sets filesDrain=false for shared workspace isolation with FILES_DIGEST and refuses receipt persistence', async () => {
    const cases: Array<{
      workspaceIsolationClass: WorkspaceIsolationClass;
      scopeIsolationClass: WorkspaceIsolationClass;
    }> = [
      {
        workspaceIsolationClass: 'workspace',
        scopeIsolationClass: 'workspace',
      },
      { workspaceIsolationClass: 'workspace', scopeIsolationClass: 'session' },
      { workspaceIsolationClass: 'session', scopeIsolationClass: 'workspace' },
    ];

    for (const c of cases) {
      const harness = await setupDrainHarness({
        workspaceIsolationClass: c.workspaceIsolationClass,
        scopeIsolationClass: c.scopeIsolationClass,
        bootCapabilityDigest: FILES_DIGEST,
        scopeCapabilityDigest: FILES_DIGEST,
      });

      expect(
        harness.gateway.store.findLeaseById(harness.leaseId)?.filesDrain,
      ).toBe(false);

      const stopRes = await postJson(
        harness.stopUrl,
        { protocolVersion: 2, channel: 'all' },
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('sets filesDrain=false for session isolation with EXTERNAL_SHELL_CAPABILITY_DIGEST and refuses receipt persistence', async () => {
    for (const scopeCapabilityDigest of [
      EXTERNAL_SHELL_CAPABILITY_DIGEST,
      null,
    ]) {
      const harness = await setupDrainHarness({
        workspaceIsolationClass: 'session',
        scopeIsolationClass: 'session',
        bootCapabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
        scopeCapabilityDigest,
      });

      expect(
        harness.gateway.store.findLeaseById(harness.leaseId)?.filesDrain,
      ).toBe(false);

      const stopRes = await postJson(
        harness.stopUrl,
        { protocolVersion: 2, channel: 'all' },
        harness.stopHeaders,
      );
      expect(stopRes.status).toBe(200);
      expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
        'STOPPED',
      );
      await assertNoPersistedReceipt(harness);
    }
  });

  it('sets filesDrain=false when scope.capabilityDigest disagrees with boot capabilityDigest', async () => {
    const harness = await setupDrainHarness({
      workspaceIsolationClass: 'session',
      scopeIsolationClass: 'session',
      bootCapabilityDigest: FILES_DIGEST,
      scopeCapabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
    });

    expect(
      harness.gateway.store.findLeaseById(harness.leaseId)?.filesDrain,
    ).toBe(false);

    const stopRes = await postJson(
      harness.stopUrl,
      { protocolVersion: 2, channel: 'all' },
      harness.stopHeaders,
    );
    expect(stopRes.status).toBe(200);
    expect(harness.gateway.store.findLeaseById(harness.leaseId)?.state).toBe(
      'STOPPED',
    );
    await assertNoPersistedReceipt(harness);
  });
});
