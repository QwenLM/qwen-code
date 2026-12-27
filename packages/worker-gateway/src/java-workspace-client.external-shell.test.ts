/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { sha256Hex } from './crypto-utils.js';
import { createWorkerGateway } from './gateway-server.js';
import {
  HttpJavaWorkspaceClient,
  type JavaWorkspaceRegistrationClient,
  type UpdateExternalStorageCapabilitiesInput,
} from './java-workspace-client.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import { SqliteGatewayStore } from './store.js';
import {
  actorHeaders,
  buildJavaProvisionBody,
  postJson,
  startMockJavaWorkspaceServer,
} from './test-helpers.js';
import { WorkerService } from './worker-service.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function connectWorkerWithCapabilities(params: {
  publicUrl: string;
  deviceToken: string;
  connectionId: string;
  capabilities: string[];
}): Promise<WebSocket> {
  const ws = new WebSocket(
    params.publicUrl.replace(/^http/, 'ws') + '/v1/worker/v1/stream',
    { headers: { Authorization: `Bearer ${params.deviceToken}` } },
  );
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          connectionId: params.connectionId,
          agentBootId: 'boot-1',
          hostBootId: 'host-1',
          protocolVersion: 1,
          clientVersion: '0.32.0',
          platform: 'darwin',
          capabilities: params.capabilities,
          allowedRoots: ['/Users/alice/projects'],
        }),
      );
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (frame['type'] === 'welcome') {
        resolve();
        return;
      }
      if (frame['type'] === 'request') {
        const req = frame['request'] as Record<string, unknown>;
        const payload =
          req['kind'] === 'REGISTER_STORAGE'
            ? {
                allowed: true,
                canonicalRoot: '/Users/alice/projects/repo',
                markerId: 'marker-1',
              }
            : {
                exists: true,
                isDirectory: true,
                allowed: true,
                canonicalPath: '/Users/alice/projects/repo',
              };
        ws.send(
          JSON.stringify({
            type: 'reply',
            requestId: req['requestId'],
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        );
      }
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      }),
  );
  return ws;
}

describe('worker-gateway foregroundShellSupported storage registration', () => {
  it('omits foregroundShellSupported from registration alias bodies', async () => {
    const javaServer = await startMockJavaWorkspaceServer(
      'X-Qwen-Operator-Token',
      'java-op-secret',
    );
    cleanups.push(() => javaServer.close());
    const client = new HttpJavaWorkspaceClient({
      baseUrl: javaServer.baseUrl,
      operatorAuth: {
        token: 'java-op-secret',
        headerName: 'X-Qwen-Operator-Token',
      },
    });

    await client.registerExternalStorage({
      tenantId: 'tenant-1',
      providerId: 'worker-gateway',
      physicalKey: 'phys-shell',
      registrationRevision: 1,
      tenantWorkspaceId: 'pw_ws_shell',
      aliasPath: '/workspace',
      mountRoot: '/workspace',
      isolationClass: 'session',
      privateOwnerActorId: 'actor-alice',
      ownerSelfRecovery: true,
      idempotencyKey: 'idem-shell',
      requestId: 'req-shell',
    });

    await client.registerExternalStorage({
      tenantId: 'tenant-1',
      providerId: 'worker-gateway',
      physicalKey: 'phys-second',
      registrationRevision: 1,
      tenantWorkspaceId: 'pw_ws_second',
      aliasPath: '/workspace',
      mountRoot: '/workspace',
      isolationClass: 'session',
      privateOwnerActorId: 'actor-alice',
      ownerSelfRecovery: true,
      idempotencyKey: 'idem-second',
      requestId: 'req-second',
    });

    expect(javaServer.requests).toHaveLength(2);
    const shellAlias = (
      javaServer.requests[0]!.body as { alias: Record<string, unknown> }
    ).alias;
    const secondAlias = (
      javaServer.requests[1]!.body as { alias: Record<string, unknown> }
    ).alias;
    expect('foregroundShellSupported' in shellAlias).toBe(false);
    expect('foregroundShellSupported' in secondAlias).toBe(false);
  });

  it('sets initial foregroundShellSupported via update-capabilities and keeps registration bodies stable', async () => {
    const javaServer = await startMockJavaWorkspaceServer(
      'X-Qwen-Operator-Token',
      'java-op-secret',
    );
    cleanups.push(() => javaServer.close());
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-1',
      providerId: 'worker-gateway',
      managementToken: 'mgmt-secret-1',
      javaWorkspaceApi: {
        baseUrl: javaServer.baseUrl,
        operatorAuth: {
          token: 'java-op-secret',
          headerName: 'X-Qwen-Operator-Token',
        },
      },
    });
    cleanups.push(() => gateway.close());
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const base = `${gateway.publicUrl}/v1/personal-workers`;

    const enrNoShell = await postJson(
      `${base}/enrollment-tokens`,
      { displayName: 'No-Shell Node' },
      headers,
    );
    const enrolledNoShell = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enrNoShell.json['enrollmentToken'],
        platform: 'darwin',
      },
    );
    const noShellNodeId = String(enrolledNoShell.json['nodeId']);
    await connectWorkerWithCapabilities({
      publicUrl: gateway.publicUrl,
      deviceToken: String(enrolledNoShell.json['deviceToken']),
      connectionId: 'conn-no-shell',
      capabilities: ['files/1'],
    });

    const wsNoShell = await postJson(
      `${base}/nodes/${noShellNodeId}/workspaces`,
      {
        path: '/Users/alice/projects/repo',
        displayName: 'Files Only Repo',
        isolationClass: 'session',
      },
      headers,
    );
    expect([200, 201]).toContain(wsNoShell.status);

    const enrShell = await postJson(
      `${base}/enrollment-tokens`,
      { displayName: 'Shell Node' },
      headers,
    );
    const enrolledShell = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enrShell.json['enrollmentToken'],
        platform: 'darwin',
      },
    );
    const shellNodeId = String(enrolledShell.json['nodeId']);
    await connectWorkerWithCapabilities({
      publicUrl: gateway.publicUrl,
      deviceToken: String(enrolledShell.json['deviceToken']),
      connectionId: 'conn-shell',
      capabilities: ['files/1', 'fg-shell/1'],
    });

    const wsShell = await postJson(
      `${base}/nodes/${shellNodeId}/workspaces`,
      {
        path: '/Users/alice/projects/repo',
        displayName: 'Shell Repo',
        isolationClass: 'session',
      },
      headers,
    );
    expect([200, 201]).toContain(wsShell.status);

    const wsNoShellWorkspaceId = String(wsNoShell.json['workspaceId']);
    const wsShellWorkspaceId = String(wsShell.json['workspaceId']);
    const storageRegistrations = javaServer.requests.filter((r) =>
      r.path.includes('storage:register-external'),
    );
    expect(storageRegistrations).toHaveLength(2);
    const firstAlias = (
      storageRegistrations[0]!.body as { alias: Record<string, unknown> }
    ).alias;
    const secondAlias = (
      storageRegistrations[1]!.body as { alias: Record<string, unknown> }
    ).alias;
    expect('foregroundShellSupported' in firstAlias).toBe(false);
    expect('foregroundShellSupported' in secondAlias).toBe(false);
    const capabilityUpdates = javaServer.requests
      .filter((r) => r.path.includes('storage:update-capabilities'))
      .map((r) => r.body as Record<string, unknown>);
    expect(capabilityUpdates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tenantWorkspaceId: wsNoShellWorkspaceId,
          foregroundShellSupported: false,
        }),
        expect.objectContaining({
          tenantWorkspaceId: wsShellWorkspaceId,
          foregroundShellSupported: true,
        }),
      ]),
    );
  });

  it('reconciles foregroundShellSupported in Java when a node reconnects toggling --no-shell and fails closed on EXTERNAL_SHELL /provision', async () => {
    const javaServer = await startMockJavaWorkspaceServer(
      'X-Qwen-Operator-Token',
      'java-op-secret',
    );
    cleanups.push(() => javaServer.close());
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'prov-secret-1',
      providerId: 'worker-gateway',
      managementToken: 'mgmt-secret-1',
      javaWorkspaceApi: {
        baseUrl: javaServer.baseUrl,
        operatorAuth: {
          token: 'java-op-secret',
          headerName: 'X-Qwen-Operator-Token',
        },
      },
    });
    cleanups.push(() => gateway.close());
    const headers = actorHeaders('tenant-1', 'actor-alice', 'mgmt-secret-1');
    const base = `${gateway.publicUrl}/v1/personal-workers`;

    const enr = await postJson(
      `${base}/enrollment-tokens`,
      { displayName: 'Toggle Node' },
      headers,
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: enr.json['enrollmentToken'],
        platform: 'darwin',
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    // 1. Connect with fg-shell/1 and bind a workspace.
    const ws1 = await connectWorkerWithCapabilities({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'conn-1',
      capabilities: ['files/1', 'fg-shell/1'],
    });
    const created = await postJson(
      `${base}/nodes/${nodeId}/workspaces`,
      {
        path: '/Users/alice/projects/repo',
        displayName: 'Toggle Repo',
        isolationClass: 'session',
      },
      headers,
    );
    expect([200, 201]).toContain(created.status);
    const workspaceId = String(created.json['workspaceId']);
    const physicalKey = String(created.json['physicalKey']);
    const virtualMountRoot = String(created.json['virtualMountRoot']);
    const initialUpdateCount = javaServer.requests.filter((r) =>
      r.path.includes('storage:update-capabilities'),
    ).length;

    // 2. Disconnect and reconnect with --no-shell (capabilities: ['files/1']).
    await new Promise<void>((resolve) => {
      ws1.once('close', () => resolve());
      ws1.close();
    });
    const ws2 = await connectWorkerWithCapabilities({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'conn-2',
      capabilities: ['files/1'],
    });

    // The reconnect heartbeat drives capability sync in the background; wait
    // for it to reach the mock Java server.
    await vi.waitFor(() =>
      expect(
        javaServer.requests.filter((r) =>
          r.path.includes('storage:update-capabilities'),
        ),
      ).toHaveLength(initialUpdateCount + 1),
    );
    const updatesAfterDisable = javaServer.requests.filter((r) =>
      r.path.includes('storage:update-capabilities'),
    );
    expect(updatesAfterDisable).toHaveLength(initialUpdateCount + 1);
    expect(
      updatesAfterDisable[updatesAfterDisable.length - 1]!.body,
    ).toMatchObject({
      providerId: 'worker-gateway',
      tenantWorkspaceId: workspaceId,
      foregroundShellSupported: false,
    });

    // 3. Defense-in-depth: /provision with EXTERNAL_SHELL_CAPABILITY_DIGEST must fail closed with 409.
    const externalShellDigest =
      'sha256:3c5d6034815a24441f8ba119e7f6f81baa09686d4bbfd7bbf3ce75837be2f840';
    expect(
      `sha256:${sha256Hex('managed-workspace-execution/1;external-shell/1')}`,
    ).toBe(externalShellDigest);
    const provBody = buildJavaProvisionBody({
      tenantId: 'tenant-1',
      workspaceId,
      virtualMountRoot,
      physicalKey,
      handle: 'java-handle-noshell-1',
      leaseId: 'lease-noshell-1',
      leaseToken: 'lease-secret-noshell-1',
      leaseEpoch: 1,
      runtimeInstanceId: 'rt-noshell-1',
      runtimeIncarnation: 'inc-noshell-1',
      provisionRequestId: 'prov-noshell-1',
    });
    (provBody['scope'] as Record<string, unknown>)['capabilityDigest'] =
      externalShellDigest;
    (provBody['boot'] as Record<string, unknown>)['capabilityDigest'] =
      externalShellDigest;
    const provisionRes = await postJson(
      `${gateway.providerUrl}/provision`,
      provBody,
      { Authorization: 'Bearer prov-secret-1' },
    );
    expect(provisionRes.status).toBe(409);
    expect(provisionRes.json['error']).toMatchObject({
      code: 'personal_worker_shell_disabled',
    });

    // 4. Reconnect with fg-shell/1 restored -> syncs foregroundShellSupported: true back to Java.
    await new Promise<void>((resolve) => {
      ws2.once('close', () => resolve());
      ws2.close();
    });
    await connectWorkerWithCapabilities({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'conn-3',
      capabilities: ['files/1', 'fg-shell/1'],
    });
    await vi.waitFor(() =>
      expect(
        javaServer.requests.filter((r) =>
          r.path.includes('storage:update-capabilities'),
        ),
      ).toHaveLength(updatesAfterDisable.length + 1),
    );
    const updatesAfterReenable = javaServer.requests.filter((r) =>
      r.path.includes('storage:update-capabilities'),
    );
    expect(updatesAfterReenable).toHaveLength(updatesAfterDisable.length + 1);
    expect(
      updatesAfterReenable[updatesAfterReenable.length - 1]!.body,
    ).toMatchObject({
      providerId: 'worker-gateway',
      tenantWorkspaceId: workspaceId,
      foregroundShellSupported: true,
    });
  });

  it('coalesces burst heartbeats under a slow Java server with single-flight concurrency', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/Users/alice/projects/repo',
          markerId: 'marker-coalesce',
        }),
      }),
    } as unknown as RelayCoordinator;

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });
    const updates: UpdateExternalStorageCapabilitiesInput[] = [];
    let blockOnFirstSyncUpdate = false;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async (input) => {
        updates.push(input);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (blockOnFirstSyncUpdate && updates.length === 1) {
            releaseFirst();
            await firstGate;
          }
          return { updated: true };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      javaClient,
      providerId: 'worker-gateway',
    });

    const token = service.createEnrollmentToken(
      'tenant-1',
      'actor-alice',
      'Burst Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c-0',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/repo',
      displayName: 'Burst Repo',
      isolationClass: 'session',
    });
    updates.length = 0;
    blockOnFirstSyncUpdate = true;

    // Trigger initial slow sync, then send 15 burst heartbeats toggling capabilities, ending on --no-shell.
    service.recordHeartbeat(auth, {
      connectionId: 'c-1',
      capabilities: ['files/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    await firstEntered;

    for (let i = 0; i < 15; i += 1) {
      service.recordHeartbeat(auth, {
        connectionId: `c-burst-${i}`,
        capabilities: i % 2 === 0 ? ['files/1', 'fg-shell/1'] : ['files/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
    }
    service.recordHeartbeat(auth, {
      connectionId: 'c-final',
      capabilities: ['files/1'],
      allowedRoots: ['/Users/alice/projects'],
    });

    expect(maxInFlight).toBe(1);
    expect(updates).toHaveLength(1);
    unblockFirst();

    // Let the fire-and-forget heartbeat pass settle; the coalesced burst must
    // not trigger a redundant HTTP pass.
    await new Promise((r) => setTimeout(r, 50));
    expect(maxInFlight).toBe(1);
    // Final capability matches initial pass, so coalesced burst needs no redundant HTTP pass.
    expect(updates).toHaveLength(1);
    expect(updates[0]!.foregroundShellSupported).toBe(false);
  });

  it('handles store.close() during in-flight capability sync without unhandled promise rejections', async () => {
    const store = new SqliteGatewayStore(':memory:');
    const relay = {
      send: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/Users/alice/projects/repo',
          markerId: 'marker-shutdown',
        }),
      }),
    } as unknown as RelayCoordinator;

    let entered!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let holdGate = false;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async () => {
        if (holdGate) {
          entered();
          await gate;
        }
        return { updated: true };
      },
    };

    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      javaClient,
      providerId: 'worker-gateway',
    });

    const token = service.createEnrollmentToken(
      'tenant-1',
      'actor-alice',
      'Shutdown Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c-0',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/repo',
      displayName: 'Shutdown Repo',
      isolationClass: 'session',
    });
    holdGate = true;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      service.recordHeartbeat(auth, {
        connectionId: 'c-1',
        capabilities: ['files/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
      await inFlightStarted;
      // Mark dirty before closing store so the loop attempts another store read after gate resolves.
      service.recordHeartbeat(auth, {
        connectionId: 'c-2',
        capabilities: ['files/1', 'fg-shell/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
      store.close();
      unblock();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reconciles concurrent --no-shell reconnect during new bind and reconciles re-bind directly', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/Users/alice/projects/repo',
          markerId: 'marker-race',
        }),
      }),
    } as unknown as RelayCoordinator;

    let inFlightUpdates = 0;
    let maxInFlightUpdates = 0;
    const updates: UpdateExternalStorageCapabilitiesInput[] = [];
    let onRegisterStorage: (() => void) | undefined;
    let slowUpdateGate: Promise<void> | undefined;
    let releaseSlowUpdate: (() => void) | undefined;

    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => {
        onRegisterStorage?.();
        return {};
      },
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async (input) => {
        updates.push(input);
        inFlightUpdates += 1;
        maxInFlightUpdates = Math.max(maxInFlightUpdates, inFlightUpdates);
        try {
          if (slowUpdateGate) {
            const gate = slowUpdateGate;
            slowUpdateGate = undefined;
            await gate;
          }
          return { updated: true };
        } finally {
          inFlightUpdates -= 1;
        }
      },
    };

    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      javaClient,
      providerId: 'worker-gateway',
    });

    const token = service.createEnrollmentToken(
      'tenant-1',
      'actor-alice',
      'Race Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c-init',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });

    // Simulate node reconnecting with --no-shell right in the middle of registerExternalStorage.
    onRegisterStorage = () => {
      service.recordHeartbeat(auth, {
        connectionId: 'c-noshell-mid-bind',
        capabilities: ['files/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
    };

    const bound = await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/repo',
      displayName: 'Race Repo',
      isolationClass: 'session',
    });

    // Post-bind drift detection must have reconciled the newly bound workspace to foregroundShellSupported=false.
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates[updates.length - 1]).toMatchObject({
      tenantWorkspaceId: bound.workspaceId,
      foregroundShellSupported: false,
    });

    // Now test concurrent heartbeat + idempotent re-bind serialization (maxInFlightUpdates stays 1).
    onRegisterStorage = undefined;
    slowUpdateGate = new Promise<void>((resolve) => {
      releaseSlowUpdate = resolve;
    });
    service.recordHeartbeat(auth, {
      connectionId: 'c-reenable',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    const rebindPromise = service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/repo',
      displayName: 'Race Repo',
      isolationClass: 'session',
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseSlowUpdate?.();
    const rebound = await rebindPromise;
    // The re-bind already awaited the in-flight capability pass to completion.
    expect(rebound.workspaceId).toBe(bound.workspaceId);
    expect(maxInFlightUpdates).toBe(1);
    expect(updates[updates.length - 1]!.foregroundShellSupported).toBe(true);
  });
});
