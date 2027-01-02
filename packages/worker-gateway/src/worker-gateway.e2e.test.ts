/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeExternalStorageRef } from './crypto-utils.js';
import { createWorkerGateway } from './gateway-server.js';
import {
  CONNECTION_REPLACED_CLOSE_CODE,
  TOKEN_REVOKED_CLOSE_CODE,
} from './stream-registry.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  connectSimulatedWorker,
  postJson,
  startMockJavaWorkspaceServer,
} from './test-helpers.js';

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('Worker Gateway E2E', () => {
  it('hides expired pairings before the cleanup timer runs', async () => {
    let now = Date.now();
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-1',
      managementToken: 'mgmt-secret-1',
      now: () => now,
    });
    activeCleanups.push(() => gateway.close());
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const base = `${gateway.publicUrl}/v1/personal-workers`;
    const issued = await postJson(`${base}/enrollment-tokens`, {}, headers);
    const url = `${base}/pairings/${issued.json['pairingId']}/node`;
    expect((await fetch(url, { headers })).status).toBe(200);
    const used = await postJson(`${base}/enrollment-tokens`, {}, headers);
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: used.json['enrollmentToken'],
      },
    );
    expect(enrolled.status).toBe(200);
    now = Number(issued.json['expiresAt']);
    expect((await fetch(url, { headers })).status).toBe(404);
    const lookup = await fetch(
      `${base}/pairings/${used.json['pairingId']}/node`,
      { headers },
    );
    expect(await lookup.json()).toMatchObject({
      node: { nodeId: enrolled.json['nodeId'], online: false },
    });
  });

  it('keeps consumed pairings queryable while the node remains active', async () => {
    let now = Date.now();
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-1',
      managementToken: 'mgmt-secret-1',
      now: () => now,
      sweepIntervalMs: 0,
    });
    activeCleanups.push(() => gateway.close());
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const base = `${gateway.publicUrl}/v1/personal-workers`;
    const issued = await postJson(`${base}/enrollment-tokens`, {}, headers);
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      { enrollmentToken: issued.json['enrollmentToken'] },
    );
    expect(enrolled.status).toBe(200);
    const url = `${base}/pairings/${issued.json['pairingId']}/node`;

    now += 2 * 60 * 60 * 1000;
    gateway.workerService.sweepStaleState();
    const lookup = await fetch(url, { headers });
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toMatchObject({
      node: { nodeId: enrolled.json['nodeId'], online: false },
    });

    const revoked = await postJson(
      `${base}/nodes/${enrolled.json['nodeId']}/revoke`,
      {},
      headers,
    );
    expect(revoked.status).toBe(200);
    gateway.workerService.sweepStaleState();
    expect((await fetch(url, { headers })).status).toBe(404);
  });

  it('folds missing node rows for consumed pairings into pairing_not_found and prunes them', async () => {
    let now = Date.now();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-orphan-pairing-'));
    const dbPath = path.join(dir, 'gateway.db');
    const gateway = await createWorkerGateway({
      dbPath,
      providerToken: 'prov-secret-1',
      managementToken: 'mgmt-secret-1',
      now: () => now,
      sweepIntervalMs: 0,
    });
    activeCleanups.push(async () => {
      await gateway.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const base = `${gateway.publicUrl}/v1/personal-workers`;
    const issued = await postJson(`${base}/enrollment-tokens`, {}, headers);
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      { enrollmentToken: issued.json['enrollmentToken'] },
    );
    expect(enrolled.status).toBe(200);
    const url = `${base}/pairings/${issued.json['pairingId']}/node`;
    expect((await fetch(url, { headers })).status).toBe(200);

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('DELETE FROM worker_nodes WHERE node_id = ?').run(
        String(enrolled.json['nodeId']),
      );
    } finally {
      db.close();
    }

    const orphan = await fetch(url, { headers });
    expect(orphan.status).toBe(404);
    expect(await orphan.json()).toMatchObject({
      error: { code: 'personal_worker_pairing_not_found' },
    });

    now += 2 * 60 * 60 * 1000;
    gateway.workerService.sweepStaleState();
    expect(
      gateway.store.findOwnedPairing(
        'tenant-1',
        'actor-alice',
        String(issued.json['pairingId']),
      ),
    ).toBeNull();
  });

  it('supports Device Flow pairing, enrollment tokens, 4409 replacement, and 4401 rotation/revocation eviction', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-1',
      managementToken: 'mgmt-secret-1',
      maxPendingPairings: 2,
    });
    activeCleanups.push(() => gateway.close());

    // 1. Device Flow pairing: start -> pending -> approve -> poll approved -> replay 409
    const start1 = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: 'Alice MacBook',
        platform: 'darwin',
        clientVersion: '0.30.9',
        protocolVersion: 1,
      },
    );
    expect(start1.status).toBe(200);
    const deviceCode1 = String(start1.json['deviceCode']);
    const userCode1 = String(start1.json['userCode']);
    expect(userCode1).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const pollPending = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: deviceCode1 },
    );
    expect(pollPending.status).toBe(200);
    expect(pollPending.json['status']).toBe('pending');

    // Second pairing fills pending quota (maxPendingPairings = 2); third hits 429.
    const start2 = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: 'Denied Box',
        platform: 'linux',
      },
    );
    expect(start2.status).toBe(200);
    const start3 = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: 'Quota Overflow',
      },
    );
    expect(start3.status).toBe(429);

    // Deny second pairing via management API.
    const denyRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/device-codes/deny`,
      { userCode: start2.json['userCode'] },
      actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1'),
    );
    expect(denyRes.status).toBe(200);
    const pollDenied = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: start2.json['deviceCode'] },
    );
    expect(pollDenied.status).toBe(200);
    expect(pollDenied.json['status']).toBe('denied');

    // Approve first pairing via management API.
    const approveRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/device-codes/approve`,
      { userCode: userCode1, displayName: 'Alice Primary Mac' },
      actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1'),
    );
    expect(approveRes.status).toBe(200);

    const pollApproved = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: deviceCode1 },
    );
    expect(pollApproved.status).toBe(200);
    expect(pollApproved.json['status']).toBe('approved');
    const nodeId1 = String(pollApproved.json['nodeId']);
    const token1 = String(pollApproved.json['deviceToken']);
    expect(nodeId1).toMatch(/^pwn_/);
    expect(token1).toMatch(/^qw_wrk_/);

    // Re-polling consumed deviceCode returns 409.
    const pollReplay = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: deviceCode1 },
    );
    expect(pollReplay.status).toBe(409);

    // 2. Enrollment token one-time enroll + replay 401.
    const issuedEnr = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'CI Runner' },
      actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1'),
    );
    expect(issuedEnr.status).toBe(200);
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const pairingUrl = `${gateway.publicUrl}/v1/personal-workers/pairings/${issuedEnr.json['pairingId']}/node`;
    expect((await fetch(pairingUrl)).status).toBe(401);
    const withoutManagementToken = await fetch(pairingUrl, {
      headers: actorHeaders('tenant-1', 'actor-alice'),
    });
    expect(withoutManagementToken.status).toBe(401);
    const pending = await fetch(pairingUrl, { headers });
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ node: null });
    for (const foreign of [
      actorHeaders('tenant-1', 'actor-bob', 'mgmt-secret-1'),
      actorHeaders('tenant-2', 'actor-alice', 'mgmt-secret-1'),
    ]) {
      expect((await fetch(pairingUrl, { headers: foreign })).status).toBe(404);
    }
    const enrToken = String(issuedEnr.json['enrollmentToken']);
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enrToken,
        platform: 'linux',
        clientVersion: '0.30.9',
        protocolVersion: 1,
      },
    );
    expect(enrolled.status).toBe(200);
    const nodeId2 = String(enrolled.json['nodeId']);
    const token2 = String(enrolled.json['deviceToken']);

    const enrolledReplay = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      { enrollmentToken: enrToken },
    );
    expect(enrolledReplay.status).toBe(401);

    // 3. Connection replacement evicts previous WSS connection with close code 4409.
    const conn1 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: token1,
      connectionId: 'conn-old',
    });
    const conn2 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: token1,
      connectionId: 'conn-new',
    });
    const replacedClose = await conn1.closedPromise;
    expect(replacedClose.code).toBe(CONNECTION_REPLACED_CLOSE_CODE);

    // 4. Token rotation evicts live WSS with 4401 and fences old token on poll/stream.
    const rotated = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId1}/rotate-token`,
      {},
      actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1'),
    );
    expect(rotated.status).toBe(200);
    const rotatedToken = String(rotated.json['deviceToken']);
    expect(rotated.json['tokenGeneration']).toBe(2);

    const rotatedClose = await conn2.closedPromise;
    expect(rotatedClose.code).toBe(TOKEN_REVOKED_CLOSE_CODE);

    // Old token rejected on HTTP poll.
    const oldPoll = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      { connectionId: 'conn-stale', waitMillis: 0 },
      { Authorization: `Bearer ${token1}` },
    );
    expect(oldPoll.status).toBe(401);

    // New rotated token works for WSS and self-rotation.
    const conn3 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: rotatedToken,
      connectionId: 'conn-gen2',
    });
    const selfRotated = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/token:rotate`,
      {},
      { Authorization: `Bearer ${rotatedToken}` },
    );
    expect(selfRotated.status).toBe(200);
    expect(selfRotated.json['tokenGeneration']).toBe(3);
    expect((await conn3.closedPromise).code).toBe(TOKEN_REVOKED_CLOSE_CODE);

    // 5. Revocation evicts live WSS with 4401 and prevents future auth.
    const connNode2 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: token2,
      connectionId: 'conn-n2',
    });
    const paired = await fetch(pairingUrl, { headers });
    expect(paired.status).toBe(200);
    const detail = await fetch(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId2}`,
      { headers },
    );
    const publicNode = await detail.json();
    expect(publicNode).toMatchObject({ nodeId: nodeId2, online: true });
    expect(await paired.json()).toEqual({ node: publicNode });
    const revokeRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId2}/revoke`,
      {},
      actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1'),
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.json['status']).toBe('REVOKED');
    expect((await connNode2.closedPromise).code).toBe(TOKEN_REVOKED_CLOSE_CODE);
    expect((await fetch(pairingUrl, { headers })).status).toBe(404);

    const revokedPoll = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      { connectionId: 'conn-n2-retry', waitMillis: 0 },
      { Authorization: `Bearer ${token2}` },
    );
    expect(revokedPoll.status).toBe(401);
  });

  it('registers workspaces via Java API, maps virtual/real paths across provision/observe/reattach, and proxies HTTP over WSS + long-poll fallback', async () => {
    const mockJava = await startMockJavaWorkspaceServer(
      'X-Qwen-Operator-Token',
      'java-op-secret',
    );
    activeCleanups.push(() => mockJava.close());

    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      providerId: 'worker-gateway',
      javaWorkspaceApi: {
        baseUrl: mockJava.baseUrl,
        operatorAuth: {
          token: 'java-op-secret',
          headerName: 'X-Qwen-Operator-Token',
        },
      },
    });
    activeCleanups.push(() => gateway.close());

    // Enroll worker via one-time token.
    const issued = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'Windows Laptop' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: issued.json['enrollmentToken'],
        platform: 'win32',
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    const realWindowsRoot = 'C:\\Users\\alice\\My Project\\中文仓库';
    let runtimeAlive = true;
    let lastProvisionBoot: Record<string, unknown> | null = null;
    let lastAttestPayload: Record<string, unknown> | null = null;
    let lastAttestHeaders: Record<string, string> | null = null;

    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'win-conn-1',
      onRequest: (req) => {
        const kind = req['kind'];
        const reqPath = String(req['path']);
        const reqHeaders = (req['headers'] ?? {}) as Record<string, string>;
        const bodyObj = req['body']
          ? (JSON.parse(String(req['body'])) as Record<string, unknown>)
          : {};

        if (kind === 'PROBE_DIR') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: true,
              isDirectory: true,
              allowed: true,
              canonicalPath: realWindowsRoot,
            }),
          };
        }
        if (kind === 'REGISTER_STORAGE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              allowed: true,
              canonicalRoot: realWindowsRoot,
              markerId: 'marker-win-1',
            }),
          };
        }
        if (kind === 'PROVISION') {
          lastProvisionBoot = bodyObj['boot'] as Record<string, unknown>;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'ready',
              version: 2,
              managedContext: 'managed-context/1',
              runtimeInstanceId: lastProvisionBoot['runtimeInstanceId'],
              runtimeIncarnation: lastProvisionBoot['runtimeIncarnation'],
              leaseId: lastProvisionBoot['leaseId'],
              epoch: lastProvisionBoot['epoch'],
              url: 'http://127.0.0.1:41234',
            }),
          };
        }
        if (kind === 'OBSERVE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
              runtimeAlive
                ? {
                    state: 'alive',
                    runtimeInstanceId: bodyObj['runtimeInstanceId'],
                    runtimeIncarnation: bodyObj['runtimeIncarnation'],
                  }
                : {
                    state: 'absent',
                    runtimeInstanceId: bodyObj['runtimeInstanceId'],
                  },
            ),
          };
        }
        if (
          kind === 'RUNTIME_HTTP' &&
          reqPath === '/internal/managed-runtime/v3/attest'
        ) {
          lastAttestPayload = bodyObj;
          lastAttestHeaders = reqHeaders;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              protocolVersion: 3,
              managedContext: 'managed-context/1',
              mountRoot: bodyObj['mountRoot'],
              runtimeInstanceId: reqHeaders['x-qwen-personal-runtime-instance'],
            }),
          };
        }
        if (
          kind === 'RUNTIME_HTTP' &&
          reqPath.startsWith('/internal/managed-runtime/v2/publication:')
        ) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              protocolVersion: 2,
              route: reqPath,
              storageRevision: reqHeaders['x-qwen-managed-storage-revision'],
              chunk: 'stdout-line-1\n',
            }),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, echoedPath: reqPath }),
        };
      },
    });
    activeCleanups.push(() => worker.close());

    // 1. Directory probe
    const probe = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/probe-directory`,
      { path: realWindowsRoot },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    expect(probe.status).toBe(200);
    expect(probe.json).toMatchObject({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: realWindowsRoot,
    });

    // 2. Register workspace -> verifies Java storage:register-external + workspace:materialize-external
    const wsRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${nodeId}/workspaces`,
      { path: realWindowsRoot, displayName: 'Windows Repo' },
      actorHeaders('tenant-1', 'actor-alice'),
    );
    expect(wsRes.status).toBe(200);
    const workspaceId = String(wsRes.json['workspaceId']);
    const virtualMountRoot = String(wsRes.json['virtualMountRoot']);
    const physicalKey = String(wsRes.json['physicalKey']);
    expect(virtualMountRoot).toBe(`/personal/${workspaceId}`);
    expect(wsRes.json['canonicalRoot']).toBe(realWindowsRoot);

    expect(mockJava.requests).toHaveLength(3);
    const [regReq, matReq, capReq] = mockJava.requests;
    expect(capReq!.path).toBe(
      '/internal/managed-workspaces/v1/storage:update-capabilities',
    );
    expect(capReq!.body).toMatchObject({
      providerId: 'worker-gateway',
      tenantWorkspaceId: workspaceId,
    });
    expect(regReq!.path).toBe(
      '/internal/managed-workspaces/v1/storage:register-external',
    );
    expect(regReq!.headers['x-qwen-tenant-id']).toBe('tenant-1');
    expect(regReq!.body).toMatchObject({
      identity: {
        providerId: 'worker-gateway',
        physicalKey,
        registrationRevision: 1,
      },
      alias: {
        tenantWorkspaceId: workspaceId,
        aliasPath: virtualMountRoot,
        mountRoot: virtualMountRoot,
        isolationClass: 'session',
        privateOwnerActorId: 'actor-alice',
        ownerSelfRecovery: true,
      },
    });
    expect(matReq!.path).toBe(
      '/internal/managed-workspaces/v1/workspace:materialize-external',
    );
    expect(matReq!.body).toMatchObject({
      registeredAliasId: workspaceId,
      displayName: 'Windows Repo',
      ownerActorId: 'actor-alice',
    });

    // 3. Provider auth enforcement (401 on wrong token)
    const unauthProvision = await postJson(
      `${gateway.providerUrl}/provision`,
      { protocolVersion: 1 },
      { Authorization: 'Bearer wrong-token' },
    );
    expect(unauthProvision.status).toBe(401);

    // 4. Java ExternalHttpRuntimeClient POST /provision
    const expectedStorageRef = computeExternalStorageRef(
      'worker-gateway',
      physicalKey,
      1,
    );
    const provBody = buildJavaProvisionBody({
      tenantId: 'tenant-1',
      workspaceId,
      virtualMountRoot,
      physicalKey,
      handle: 'java-handle-1',
      leaseId: 'lease-win-1',
      leaseToken: 'lease-secret-win-1',
      leaseEpoch: 2,
      runtimeInstanceId: 'rt-win-1',
      runtimeIncarnation: 'inc-win-1',
      provisionRequestId: 'prov-win-1',
    });
    const provRes = await postJson(
      `${gateway.providerUrl}/provision`,
      provBody,
      {
        Authorization: 'Bearer java-provider-secret',
      },
    );
    expect(provRes.status).toBe(200);
    expect(provRes.json).toEqual({
      protocolVersion: 1,
      handle: 'java-handle-1',
      state: 'RUNNING',
      endpoint: gateway.proxyOrigin,
      storage: {
        storageRef: expectedStorageRef,
        mountRoot: virtualMountRoot,
        continuity: 'confirms',
      },
    });
    const parsedEndpoint = new URL(String(provRes.json['endpoint']));
    expect(parsedEndpoint.pathname).toBe('/');
    expect(String(provRes.json['endpoint'])).toBe(parsedEndpoint.origin);

    expect(lastProvisionBoot).not.toBeNull();
    expect(lastProvisionBoot!['mountRoot']).toBe(realWindowsRoot);
    expect(Object.hasOwn(lastProvisionBoot!, 'storage')).toBe(false);

    // 5. Proxy HTTP over WSS: /v3/attest translates mountRoot both ways & injects runtime instance header
    const leaseHeaders = {
      Authorization: 'Bearer lease-secret-win-1',
      'X-Qwen-Managed-Lease-Id': 'lease-win-1',
      'X-Qwen-Managed-Lease-Epoch': '2',
    };
    const attestRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
      {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        mountRoot: virtualMountRoot,
      },
      leaseHeaders,
    );
    expect(attestRes.status).toBe(200);
    expect(lastAttestPayload!['mountRoot']).toBe(realWindowsRoot);
    expect(lastAttestHeaders!['x-qwen-personal-runtime-instance']).toBe(
      'rt-win-1',
    );
    expect(attestRes.json['mountRoot']).toBe(virtualMountRoot);

    // Proxy HTTP Tool Publication pull endpoint transparently
    const pubRes = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:read`,
      { protocolVersion: 2, channelId: 'ch-1', offset: 0 },
      {
        ...leaseHeaders,
        'X-Qwen-Managed-Storage-Revision': '1',
        'X-Qwen-Managed-Runtime-Incarnation': 'inc-win-1',
      },
    );
    expect(pubRes.status).toBe(200);
    expect(pubRes.json).toEqual({
      protocolVersion: 2,
      route: '/internal/managed-runtime/v2/publication:read',
      storageRevision: '1',
      chunk: 'stdout-line-1\n',
    });

    // Lease auth errors: bad token -> 401, wrong epoch -> 403
    const badTokenProxy = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
      {},
      { ...leaseHeaders, Authorization: 'Bearer wrong-lease-token' },
    );
    expect(badTokenProxy.status).toBe(401);
    const badEpochProxy = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
      {},
      { ...leaseHeaders, 'X-Qwen-Managed-Lease-Epoch': '99' },
    );
    expect(badEpochProxy.status).toBe(403);

    // 6. Close WSS -> wait for gateway to observe OFFLINE -> observe returns UNKNOWN (no storage), proxy returns 503 when offline
    await worker.close();
    const offlineDeadline = Date.now() + 2_000;
    while (
      Date.now() < offlineDeadline &&
      gateway.store.findNodeById('tenant-1', nodeId)?.onlineState !== 'OFFLINE'
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(gateway.store.findNodeById('tenant-1', nodeId)?.onlineState).toBe(
      'OFFLINE',
    );
    const offlineObserve = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: 'java-handle-1' },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(offlineObserve.status).toBe(200);
    expect(offlineObserve.json).toEqual({
      protocolVersion: 1,
      handle: 'java-handle-1',
      state: 'UNKNOWN',
    });
    expect(Object.hasOwn(offlineObserve.json, 'storage')).toBe(false);

    const offlineProxy = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/execute`,
      { tool: 'read_file' },
      leaseHeaders,
    );
    expect(offlineProxy.status).toBe(503);

    // 7. HTTP long-poll fallback: worker polls over HTTP without WSS and answers proxied request
    const longPollPromise = postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      {
        connectionId: 'http-poll-conn-1',
        protocolVersion: 1,
        clientVersion: '0.30.9',
        platform: 'win32',
        maxItems: 4,
        waitMillis: 5000,
      },
      { Authorization: `Bearer ${deviceToken}` },
    );
    await new Promise((r) => setTimeout(r, 40));

    const proxiedViaPollPromise = postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/execute`,
      { command: 'pwd' },
      leaseHeaders,
    );

    const pollResp = await longPollPromise;
    expect(pollResp.status).toBe(200);
    const polledRequests = pollResp.json['requests'] as Array<
      Record<string, unknown>
    >;
    expect(polledRequests).toHaveLength(1);
    const relayedReq = polledRequests[0]!;
    expect(relayedReq['kind']).toBe('RUNTIME_HTTP');
    expect(relayedReq['path']).toBe('/internal/managed-runtime/v2/execute');

    const replyAck = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/requests/${String(relayedReq['requestId'])}:reply`,
      {
        connectionId: 'http-poll-conn-1',
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ via: 'http-long-poll', ok: true }),
      },
      { Authorization: `Bearer ${deviceToken}` },
    );
    expect(replyAck.status).toBe(200);
    expect(replyAck.json['accepted']).toBe(true);

    const proxiedViaPoll = await proxiedViaPollPromise;
    expect(proxiedViaPoll.status).toBe(200);
    expect(proxiedViaPoll.json).toEqual({ via: 'http-long-poll', ok: true });

    // 8. Reconnect WSS -> observe RUNNING, reattach RUNNING, then runtime absent -> GONE
    const worker2 = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'win-conn-2',
      onRequest: (req) => {
        const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
          string,
          unknown
        >;
        if (req['kind'] === 'OBSERVE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
              runtimeAlive
                ? {
                    state: 'alive',
                    runtimeInstanceId: bodyObj['runtimeInstanceId'],
                    runtimeIncarnation: bodyObj['runtimeIncarnation'],
                  }
                : {
                    state: 'absent',
                    runtimeInstanceId: bodyObj['runtimeInstanceId'],
                  },
            ),
          };
        }
        return { status: 200, headers: {}, body: '{}' };
      },
    });
    activeCleanups.push(() => worker2.close());

    const reattachAlive = await postJson(
      `${gateway.providerUrl}/reattach`,
      {
        protocolVersion: 1,
        handle: 'java-handle-1',
        endpoint: gateway.proxyOrigin,
      },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(reattachAlive.status).toBe(200);
    expect(reattachAlive.json['state']).toBe('RUNNING');
    expect(reattachAlive.json['storage']).toEqual({
      storageRef: expectedStorageRef,
      mountRoot: virtualMountRoot,
      continuity: 'confirms',
    });

    runtimeAlive = false;
    const observeGone = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: 'java-handle-1' },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(observeGone.status).toBe(200);
    expect(observeGone.json).toEqual({
      protocolVersion: 1,
      handle: 'java-handle-1',
      state: 'GONE',
    });
    expect(Object.hasOwn(observeGone.json, 'storage')).toBe(false);
  });

  it('supports Java object handles, externalStorage PROVISION payload, and publication:stop-drained', async () => {
    const javaServer = await startMockJavaWorkspaceServer(
      'X-Qwen-Operator-Token',
      'java-op-secret',
    );
    activeCleanups.push(() => javaServer.close());

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'));
    activeCleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const startGateway = () =>
      createWorkerGateway({
        dbPath: path.join(dir, 'gw.db'),
        providerToken: 'java-provider-secret',
        providerId: 'worker-gateway',
        managementToken: 'mgmt-secret',
        javaWorkspaceApi: {
          baseUrl: javaServer.baseUrl,
          operatorAuth: {
            token: 'java-op-secret',
            headerName: 'X-Qwen-Operator-Token',
          },
        },
      });
    let gateway = await startGateway();
    activeCleanups.push(() => gateway.close());

    const enrollTokenRes = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'ObjHandleMac' },
      actorHeaders('tenant-a', 'alice', 'mgmt-secret'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enrollTokenRes.json['enrollmentToken'],
        displayName: 'ObjHandleMac',
        platform: 'darwin',
        clientVersion: '0.31.0',
        protocolVersion: 1,
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    let sawExternalStorage = false;
    let stopDrainedCalls = 0;
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'obj-conn-1',
      onRequest: (req) => {
        const bodyObj = JSON.parse(String(req['body'] ?? '{}')) as Record<
          string,
          unknown
        >;
        if (req['kind'] === 'PROBE_DIR') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              allowed: true,
              exists: true,
              canonicalPath: '/tmp/我的 项目',
            }),
          };
        }
        if (req['kind'] === 'REGISTER_STORAGE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              allowed: true,
              canonicalRoot: '/tmp/我的 项目',
              markerId: 'marker-obj-1',
            }),
          };
        }
        if (req['kind'] === 'PROVISION') {
          const ext = bodyObj['externalStorage'] as
            | Record<string, unknown>
            | undefined;
          const bootObj = bodyObj['boot'] as Record<string, unknown>;
          sawExternalStorage =
            ext?.['kind'] === 'external' &&
            typeof ext?.['registrationRevision'] === 'number';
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
              url: 'http://127.0.0.1:41235',
            }),
          };
        }
        if (req['kind'] === 'OBSERVE') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              state: 'alive',
              runtimeInstanceId: 'rt-obj-1',
              runtimeIncarnation: 'inc-obj-1',
            }),
          };
        }
        if (
          req['path'] ===
          '/internal/managed-runtime/v2/publication:stop-drained'
        ) {
          stopDrainedCalls++;
          if (stopDrainedCalls === 1) {
            return {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'cache-control': 'no-store',
              },
              body: JSON.stringify({
                protocolVersion: 2,
                state: 'undrained',
                channels: ['events'],
              }),
            };
          }
          return {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            },
            body: JSON.stringify({
              protocolVersion: 2,
              proof: {
                resourceId: 'f120dc54-3d91-4dbb-84e3-3ca1127a883c',
                kind: 'external-publication',
                schemaVersion: 1,
                byteLength: 231,
                digest: 'a'.repeat(64),
              },
              receipts: [],
              state: 'drained',
            }),
          };
        }
        return { status: 200, headers: {}, body: '{}' };
      },
    });
    activeCleanups.push(() => worker.close());

    const wsReg = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces`,
      {
        nodeId,
        path: '/tmp/我的 项目',
        displayName: 'ObjHandleProj',
        idempotencyKey: 'obj-idem-1',
      },
      actorHeaders('tenant-a', 'alice', 'mgmt-secret'),
    );
    expect(wsReg.status).toBe(200);
    const workspaceId = String(wsReg.json['workspaceId']);
    const virtualMountRoot = String(wsReg.json['virtualMountRoot']);
    const physicalKey = String(wsReg.json['physicalKey']);

    const javaHandle = { requestId: 'prov-obj-1' };
    const provBody = {
      ...buildJavaProvisionBody({
        tenantId: 'tenant-a',
        workspaceId,
        virtualMountRoot,
        physicalKey,
        handle: 'placeholder',
        leaseId: 'lease-obj-1',
        leaseToken: 'lease-tok-obj-1',
        leaseEpoch: 1,
        runtimeInstanceId: 'rt-obj-1',
        runtimeIncarnation: 'inc-obj-1',
        provisionRequestId: 'prov-obj-1',
      }),
      handle: javaHandle,
    };
    const files =
      'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';
    const body = provBody as Record<string, unknown>;
    (body['boot'] as Record<string, unknown>)['capabilityDigest'] = files;
    delete (body['scope'] as Record<string, unknown>)['capabilityDigest'];
    const provisioned = await postJson(
      `${gateway.providerUrl}/provision`,
      provBody,
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(provisioned.status).toBe(200);
    expect(provisioned.json['handle']).toEqual(javaHandle);
    expect(sawExternalStorage).toBe(true);

    const conflict = await postJson(
      `${gateway.providerUrl}/provision`,
      { ...provBody, identity: 'wrong' },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(conflict.status).toBe(409);
    const stopHeaders = {
      Authorization: 'Bearer lease-tok-obj-1',
      'X-Qwen-Managed-Lease-Id': 'lease-obj-1',
      'X-Qwen-Managed-Lease-Epoch': '1',
      'X-Qwen-Managed-Runtime-Incarnation': 'inc-obj-1',
      'X-Qwen-Managed-Storage-Revision': '1',
    };
    const undrained = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:stop-drained`,
      { protocolVersion: 2, channel: 'all' },
      stopHeaders,
    );
    expect(undrained.status).toBe(200);
    expect(undrained.json['state']).toBe('undrained');

    // `undrained` must NOT mark the lease STOPPED so Java Broker can finish draining.
    const observedWhileUndrained = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: javaHandle },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(observedWhileUndrained.status).toBe(200);
    expect(observedWhileUndrained.json['state']).toBe('RUNNING');

    const originalLease = gateway.store.findLeaseById('lease-obj-1')!;
    const pendingQuery = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:drain-receipt`,
      { protocolVersion: 2, channel: 'all' },
      stopHeaders,
    );
    expect(pendingQuery.status).toBe(403);
    const drained = await postJson(
      `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:stop-drained`,
      { protocolVersion: 2, channel: 'all' },
      stopHeaders,
    );
    expect(drained.status).toBe(200);
    expect(drained.json['state']).toBe('drained');
    expect(stopDrainedCalls).toBe(2);

    const observedAfterStop = await postJson(
      `${gateway.providerUrl}/observe`,
      { protocolVersion: 1, handle: javaHandle },
      { Authorization: 'Bearer java-provider-secret' },
    );
    expect(observedAfterStop.status).toBe(200);
    expect(observedAfterStop.json['handle']).toEqual(javaHandle);
    expect(observedAfterStop.json['state']).toBe('GONE');
    await worker.close();
    await gateway.close();
    gateway = await startGateway();
    const url = `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:drain-receipt`;
    const query = { protocolVersion: 2, channel: 'all' };
    const hint = await fetch(
      `${gateway.proxyOrigin}/internal/managed-runtime/v3/attest`,
      { method: 'POST', headers: stopHeaders, body: '{}' },
    );
    expect(hint.status).toBe(403);
    expect(hint.headers.get('X-Qwen-Drain-Receipt')).toBe('available');
    await hint.text();
    for (const header of [
      'X-Qwen-Managed-Storage-Revision',
      'X-Qwen-Managed-Runtime-Incarnation',
      'X-Qwen-Managed-Lease-Epoch',
      'Authorization',
    ]) {
      const headers: Record<string, string> = { ...stopHeaders };
      delete headers[header];
      expect((await postJson(url, query, headers)).status).not.toBe(200);
      expect(
        (await postJson(url, query, { ...stopHeaders, [header]: '2' })).status,
      ).not.toBe(200);
    }
    expect(
      (await postJson(url, { ...query, extra: true }, stopHeaders)).status,
    ).toBe(403);
    const recovered = await postJson(url, query, stopHeaders);
    expect(recovered.status).toBe(200);
    expect(recovered.json).toEqual(drained.json);
    expect(stopDrainedCalls).toBe(2);
    expect(() => gateway.store.upsertLease(originalLease)).toThrow(
      'original lease changed',
    );
    expect(
      (
        await postJson(
          `${gateway.proxyOrigin}/internal/managed-runtime/v2/publication:stop-drained`,
          query,
          stopHeaders,
        )
      ).status,
    ).toBe(403);
    const db = new DatabaseSync(path.join(dir, 'gw.db'));
    try {
      const revision = db.prepare(
        'UPDATE personal_workspaces SET registration_revision=? WHERE workspace_id=?',
      );
      expect(revision.run(2, workspaceId).changes).toBe(1);
      expect(
        gateway.store.findWorkspaceById('tenant-a', workspaceId)
          ?.registrationRevision,
      ).toBe(2);
      expect((await postJson(url, query, stopHeaders)).status).toBe(403);
      revision.run(1, workspaceId);
      expect((await postJson(url, query, stopHeaders)).status).toBe(200);
      db.exec('DELETE FROM confirmed_drains');
      expect((await postJson(url, query, stopHeaders)).status).toBe(403);
    } finally {
      db.close();
    }
  });
});
