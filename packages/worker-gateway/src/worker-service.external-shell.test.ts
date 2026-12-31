/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { computePhysicalKey, sha256Hex } from './crypto-utils.js';
import { GatewayError } from './errors.js';
import type { JavaWorkspaceRegistrationClient } from './java-workspace-client.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import { SqliteGatewayStore } from './store.js';
import { WorkerService } from './worker-service.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('WorkerService external shell sync and idempotent bind regressions', () => {
  it('settles sync under continuous unchanged heartbeats and stops after bounded failures', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async (
        _tenantId: string,
        _nodeId: string,
        req: { body: string },
      ) => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: String(JSON.parse(req.body)['path']),
          markerId: 'm-live',
        }),
      }),
    } as unknown as RelayCoordinator;

    let updaterDelayMs = 0;
    let failUpdates = false;
    let updateCalls = 0;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async () => {
        updateCalls += 1;
        if (updaterDelayMs > 0) {
          await new Promise((r) => setTimeout(r, updaterDelayMs));
        }
        if (failUpdates) {
          throw new Error('java storage lock contention');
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
      'Livelock Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c0',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });

    for (let i = 0; i < 3; i += 1) {
      await service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: `/Users/alice/projects/repo-${i}`,
        displayName: `Repo ${i}`,
        isolationClass: 'session',
      });
    }

    // Slow pass (~180ms over 3 workspaces) with unchanged heartbeats every 20ms.
    updaterDelayMs = 60;
    service.recordHeartbeat(auth, {
      connectionId: 'hb-start',
      capabilities: ['files/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    const hbTimer = setInterval(() => {
      try {
        service.recordHeartbeat(auth, {
          connectionId: `hb-${Date.now()}`,
          capabilities: ['files/1'],
          allowedRoots: ['/Users/alice/projects'],
        });
      } catch {
        // ignore after test cleanup
      }
    }, 20);
    try {
      const before = updateCalls;
      // The heartbeat-triggered pass is fire-and-forget in production; observe
      // its effect on the Java mock instead of awaiting a test-only wrapper.
      await vi.waitFor(() => expect(updateCalls - before).toBe(3), {
        timeout: 2000,
        interval: 20,
      });
      await new Promise((r) => setTimeout(r, 120));
      const settledCount = updateCalls;
      expect(settledCount - before).toBe(3);
      await new Promise((r) => setTimeout(r, 150));
      expect(updateCalls).toBe(settledCount);

      // Java failing updates: unchanged heartbeats must not keep loop spinning.
      clearInterval(hbTimer);
      failUpdates = true;
      service.recordHeartbeat(auth, {
        connectionId: 'hb-fail',
        capabilities: ['files/1', 'fg-shell/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
      await vi.waitFor(() => expect(updateCalls - settledCount).toBe(3), {
        timeout: 2000,
        interval: 20,
      });
      expect(updateCalls - settledCount).toBe(3);
    } finally {
      clearInterval(hbTimer);
    }
  });

  it('fences a late materialization and scopes both Java receipts to the new binding', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async () => ({
        status: 200,
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/repo',
          markerId: 'same',
        }),
      }),
    } as unknown as RelayCoordinator;
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const keys: string[] = [];
    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      providerId: 'worker-gateway',
      javaClient: {
        registerExternalStorage: async (input) => {
          keys.push(input.idempotencyKey!);
          return {};
        },
        materializeExternalWorkspace: async (input) => {
          keys.push(input.idempotencyKey!);
          if (keys.length === 2) await blocked;
          return {};
        },
      },
    });
    const token = service.createEnrollmentToken('tenant-1', 'alice', 'Node');
    const { nodeId } = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'linux',
    });
    const register = () =>
      service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'alice',
        nodeId,
        path: '/repo',
        idempotencyKey: 'same-key',
      });
    const late = register();
    await vi.waitFor(() => expect(keys).toHaveLength(2));
    const first = await register();
    service.manageWorkspace('tenant-1', 'alice', first.workspaceId, '1', null);
    const second = await register();
    resume();
    await expect(late).rejects.toMatchObject({ code: 'workspace_changed' });
    const physicalKey = computePhysicalKey(
      'tenant-1',
      'alice',
      nodeId,
      '/repo',
    );
    const storageKeyFor = (id: string) =>
      `pw-storage-${sha256Hex(`tenant-1\0${physicalKey}\0${id}`).slice(0, 32)}`;
    expect(keys).toEqual([
      storageKeyFor(first.workspaceId),
      'same-key:workspace',
      storageKeyFor(first.workspaceId),
      'same-key:workspace',
      storageKeyFor(second.workspaceId),
      `pw-reg-${second.workspaceId}:workspace`,
    ]);
    expect(storageKeyFor(first.workspaceId)).not.toBe(
      storageKeyFor(second.workspaceId),
    );
    expect(
      store
        .listWorkspacesByOwner('tenant-1', 'alice')
        .map((ws) => ws.workspaceId),
    ).toEqual([second.workspaceId]);
  });

  it('retries partial Java registration after node shell toggle without idempotency digest conflict', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/Users/alice/projects/repo',
          markerId: 'm-digest',
        }),
      }),
    } as unknown as RelayCoordinator;

    const receipts = new Map<string, string>();
    const registerBodies: Array<Record<string, unknown>> = [];
    const capUpdates: Array<{
      tenantWorkspaceId: string;
      foregroundShellSupported: boolean;
    }> = [];
    let materializeCalls = 0;
    const digestOf = (input: Record<string, unknown>) => {
      const copy = { ...input };
      delete copy['requestId'];
      return sha256Hex(JSON.stringify(copy));
    };
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async (input) => {
        const raw = input as unknown as Record<string, unknown>;
        registerBodies.push(JSON.parse(JSON.stringify(raw)));
        const key = input.idempotencyKey ?? '';
        const digest = digestOf(raw);
        const existing = receipts.get(key);
        if (existing !== undefined) {
          if (existing !== digest) {
            throw new GatewayError(
              409,
              'idempotency_conflict',
              'idempotency key reused with different request digest',
            );
          }
          return { replayed: true };
        }
        receipts.set(key, digest);
        return {};
      },
      materializeExternalWorkspace: async () => {
        materializeCalls += 1;
        if (materializeCalls === 1) {
          throw new Error('simulated Java materialize timeout');
        }
        return {};
      },
      updateExternalStorageCapabilities: async (input) => {
        capUpdates.push({
          tenantWorkspaceId: input.tenantWorkspaceId,
          foregroundShellSupported: input.foregroundShellSupported,
        });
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
      'Retry Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c-shell-off',
      capabilities: ['files/1'],
      allowedRoots: ['/Users/alice/projects'],
    });

    await expect(
      service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/repo',
        displayName: 'Retry Repo',
        isolationClass: 'session',
      }),
    ).rejects.toThrow('simulated Java materialize timeout');
    expect(
      store.findWorkspaceByCanonicalRoot(
        'tenant-1',
        'actor-alice',
        enrolled.nodeId,
        '/Users/alice/projects/repo',
      ),
    ).toBeNull();
    expect(receipts.size).toBe(1);

    // Node reconnects with fg-shell/1 restored before user retries bind.
    service.recordHeartbeat(auth, {
      connectionId: 'c-shell-on',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    const bound = await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/repo',
      displayName: 'Retry Repo',
      isolationClass: 'session',
    });
    expect(bound.workspaceId).toBeTruthy();
    expect(registerBodies).toHaveLength(2);
    const stripRequestId = (body: Record<string, unknown>) => {
      const { requestId: _ignored, ...rest } = body;
      return rest;
    };
    expect(stripRequestId(registerBodies[0]!)).toEqual(
      stripRequestId(registerBodies[1]!),
    );
    expect('foregroundShellSupported' in registerBodies[0]!).toBe(false);
    const lastCapForWs = [...capUpdates]
      .reverse()
      .find((u) => u.tenantWorkspaceId === bound.workspaceId);
    expect(lastCapForWs?.foregroundShellSupported).toBe(true);
  });

  it.each([true, false])(
    'keeps single-writer serialized convergence during bind racing capability heartbeats (finalShell=%s)',
    async (finalShell) => {
      const store = new SqliteGatewayStore(':memory:');
      cleanups.push(() => store.close());
      const relay = {
        send: async (_t: string, _n: string, req: { body: string }) => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: String(JSON.parse(req.body)['path']),
            markerId: 'm-race',
          }),
        }),
      } as unknown as RelayCoordinator;

      const javaCaps = new Map<string, boolean>();
      let inFlight = 0;
      let maxInFlight = 0;
      let holdNext = false;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let releaseCurrent!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });
      const javaClient: JavaWorkspaceRegistrationClient = {
        registerExternalStorage: async () => ({}),
        materializeExternalWorkspace: async () => ({}),
        updateExternalStorageCapabilities: async (input) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (holdNext) {
              holdNext = false;
              markEntered();
              await gate;
            }
            javaCaps.set(
              input.tenantWorkspaceId,
              input.foregroundShellSupported,
            );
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
        'Race Node',
      );
      const enrolled = service.enrollWithToken({
        enrollmentToken: token.enrollmentToken,
        platform: 'darwin',
      });
      const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
      const capsFor = (shell: boolean) =>
        shell ? ['files/1', 'fg-shell/1'] : ['files/1'];
      service.recordHeartbeat(auth, {
        connectionId: 'init',
        capabilities: capsFor(true),
        allowedRoots: ['/Users/alice/projects'],
      });
      await service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/ws1',
        displayName: 'WS1',
        isolationClass: 'session',
      });
      javaCaps.clear();

      holdNext = true;
      const bindPromise = service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/ws2',
        displayName: 'WS2',
        isolationClass: 'session',
      });
      await entered;
      for (let i = 0; i < 8; i += 1) {
        service.recordHeartbeat(auth, {
          connectionId: `hb-${i}`,
          capabilities: capsFor(i % 2 === 0 ? false : true),
          allowedRoots: ['/Users/alice/projects'],
        });
      }
      service.recordHeartbeat(auth, {
        connectionId: 'hb-final',
        capabilities: capsFor(finalShell),
        allowedRoots: ['/Users/alice/projects'],
      });
      releaseCurrent();

      await Promise.race([
        bindPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('bind sync livelock')), 2500),
        ),
      ]);

      for (let i = 0; i < 5; i += 1) {
        service.recordHeartbeat(auth, {
          connectionId: `after-${i}`,
          capabilities: capsFor(finalShell),
          allowedRoots: ['/Users/alice/projects'],
        });
      }
      const boundWs = [
        ...store
          .listWorkspacesByNode('tenant-1', enrolled.nodeId)
          .map((w) => w.workspaceId),
      ];
      expect(boundWs).toHaveLength(2);
      await vi.waitFor(() => {
        for (const id of boundWs) {
          expect(javaCaps.get(id)).toBe(finalShell);
        }
      });
      await new Promise((r) => setTimeout(r, 60));
      for (const id of boundWs) {
        expect(javaCaps.get(id)).toBe(finalShell);
      }
      expect(maxInFlight).toBe(1);
    },
  );

  it('projects live capabilities without a Java client and retries a missing Java row after backfill', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const options = {
      store,
      hasActiveStream: () => true,
      relay: {
        send: async () => ({
          status: 200,
          headers: {},
          body: JSON.stringify({ allowed: true, canonicalRoot: '/demo' }),
        }),
      } as unknown as RelayCoordinator,
    };
    const standalone = new WorkerService(options);
    const tenantId = 'tenant-1';
    const actorId = 'alice';
    const token = standalone.createEnrollmentToken(tenantId, actorId, 'Mac');
    const { deviceToken, nodeId } = standalone.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = standalone.authenticateBearerToken(deviceToken)!;
    const heartbeat = {
      connectionId: 'c1',
      capabilities: ['files/1'],
      allowedRoots: ['/demo'],
    };
    standalone.recordHeartbeat(auth, heartbeat);
    const params = {
      tenantId,
      actorId,
      nodeId,
      path: '/demo',
      isolationClass: 'session' as const,
    };
    const first = await standalone.registerWorkspace(params);
    expect(first.foregroundShellSupported).toBe(false);
    standalone.recordHeartbeat(auth, {
      ...heartbeat,
      capabilities: ['files/1', 'fg-shell/1'],
    });
    expect(
      standalone.listWorkspaces(tenantId, actorId)[0]?.foregroundShellSupported,
    ).toBe(true);
    expect(
      (await standalone.registerWorkspace(params)).foregroundShellSupported,
    ).toBe(true);

    let registered = false;
    const calls: boolean[] = [];
    const direct = new WorkerService({
      ...options,
      javaClient: {
        registerExternalStorage: async () => ({}),
        materializeExternalWorkspace: async () => ({}),
        updateExternalStorageCapabilities: async (input) => {
          calls.push(input.foregroundShellSupported);
          if (!registered)
            throw new GatewayError(
              404,
              'external_storage_not_found',
              'missing',
            );
          return { updated: true };
        },
      },
    });
    direct.recordHeartbeat(auth, heartbeat);
    await vi.waitFor(() => expect(calls).toEqual([false]));
    const rebound = await direct.registerWorkspace(params);
    expect(rebound.workspaceId).toBe(first.workspaceId);
    expect(rebound.foregroundShellSupported).toBeUndefined();
    expect(calls).toEqual([false, false]);
    registered = true;
    direct.recordHeartbeat(auth, heartbeat);
    await vi.waitFor(() => expect(calls).toEqual([false, false, false]));
    await direct.registerWorkspace(params);
    expect(calls).toHaveLength(3);
  });

  it('reports post-bind capability sync failure instead of silent success and recovers on retry', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: '/Users/alice/projects/retry-cap',
          markerId: 'm-f3',
        }),
      }),
    } as unknown as RelayCoordinator;

    let failUpdates = true;
    let javaShellFlag: boolean | null = null;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async (input) => {
        if (failUpdates) {
          throw new GatewayError(500, 'db_lock_timeout', 'lock timeout');
        }
        javaShellFlag = input.foregroundShellSupported;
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
      'F3 Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'c-f3',
      capabilities: ['files/1'],
      allowedRoots: ['/Users/alice/projects'],
    });
    // Disable heartbeat-triggered background update success noise by failing all until explicitly allowed.
    const params = {
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/retry-cap',
      displayName: 'Retry Cap',
      isolationClass: 'session' as const,
    };
    await expect(service.registerWorkspace(params)).rejects.toThrow(
      /syncing worker Shell capability/,
    );
    // Retry through the `existing` local row path must ALSO verify sync, not silently succeed.
    await expect(service.registerWorkspace(params)).rejects.toThrow(
      /syncing worker Shell capability/,
    );
    failUpdates = false;
    const bound = await service.registerWorkspace(params);
    expect(bound.workspaceId).toBeTruthy();
    expect(javaShellFlag).toBe(false);
  });

  it('resolves idempotent existing re-bind on an already-synced healthy node for both shell and no-shell', async () => {
    for (const nodeCaps of [['files/1', 'fg-shell/1'], ['files/1']]) {
      const store = new SqliteGatewayStore(':memory:');
      cleanups.push(() => store.close());
      const relay = {
        send: async () => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: '/Users/alice/projects/healthy-rebind',
            markerId: 'm-hr',
          }),
        }),
      } as unknown as RelayCoordinator;
      let updateCalls = 0;
      const javaClient: JavaWorkspaceRegistrationClient = {
        registerExternalStorage: async () => ({}),
        materializeExternalWorkspace: async () => ({}),
        updateExternalStorageCapabilities: async () => {
          updateCalls += 1;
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
        'Healthy Node',
      );
      const enrolled = service.enrollWithToken({
        enrollmentToken: token.enrollmentToken,
        platform: 'darwin',
      });
      const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
      service.recordHeartbeat(auth, {
        connectionId: 'c-hr',
        capabilities: nodeCaps,
        allowedRoots: ['/Users/alice/projects'],
      });
      const params = {
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/healthy-rebind',
        displayName: 'Healthy Rebind',
        isolationClass: 'session' as const,
      };
      const first = await service.registerWorkspace(params);
      // The bind already awaited capability sync, so the cache is settled.
      const callsAfterFirst = updateCalls;
      const second = await service.registerWorkspace(params);
      expect(second.workspaceId).toBe(first.workspaceId);
      expect(updateCalls).toBe(callsAfterFirst);
    }
  });

  it('does not re-run node A capability sync when another node binds during its pass', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async (
        _tenantId: string,
        _nodeId: string,
        req: { body: string },
      ) => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: String(JSON.parse(req.body)['path']),
          markerId: 'm-cross-node',
        }),
      }),
    } as unknown as RelayCoordinator;

    const holdRef: { workspaceId?: string } = {};
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let releaseHeld!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const updatesByWorkspace = new Map<string, boolean[]>();
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async (input) => {
        const list = updatesByWorkspace.get(input.tenantWorkspaceId) ?? [];
        list.push(input.foregroundShellSupported);
        updatesByWorkspace.set(input.tenantWorkspaceId, list);
        if (
          input.tenantWorkspaceId === holdRef.workspaceId &&
          list.length === 2
        ) {
          markHeld();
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
    const enrollNode = (name: string) => {
      const token = service.createEnrollmentToken(
        'tenant-1',
        'actor-alice',
        name,
      );
      const enrolled = service.enrollWithToken({
        enrollmentToken: token.enrollmentToken,
        platform: 'darwin',
      });
      const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
      service.recordHeartbeat(auth, {
        connectionId: `conn-${name}`,
        capabilities: ['files/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
      return { nodeId: enrolled.nodeId, auth };
    };
    const nodeA = enrollNode('node-a');
    const nodeB = enrollNode('node-b');

    const paramsA = {
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: nodeA.nodeId,
      path: '/Users/alice/projects/a-1',
      displayName: 'A1',
      isolationClass: 'session' as const,
    };
    const firstA = await service.registerWorkspace(paramsA);
    expect(updatesByWorkspace.get(firstA.workspaceId)).toEqual([false]);

    holdRef.workspaceId = firstA.workspaceId;
    try {
      service.recordHeartbeat(nodeA.auth, {
        connectionId: 'conn-node-a-shell',
        capabilities: ['files/1', 'fg-shell/1'],
        allowedRoots: ['/Users/alice/projects'],
      });
      await held;

      const workspaceB = await service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: nodeB.nodeId,
        path: '/Users/alice/projects/b-1',
        displayName: 'B1',
        isolationClass: 'session',
      });
      expect(updatesByWorkspace.get(workspaceB.workspaceId)).toEqual([false]);
    } finally {
      releaseHeld();
    }

    await vi.waitFor(() =>
      expect(updatesByWorkspace.get(firstA.workspaceId)).toEqual([false, true]),
    );
  });

  it('syncs every workspace bound on the same node while a capability pass is in flight', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async (
        _tenantId: string,
        _nodeId: string,
        request: { body: string },
      ) => {
        const parsed = JSON.parse(request.body) as { path: string };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: parsed.path,
            markerId: `marker-${parsed.path}`,
          }),
        };
      },
    } as unknown as RelayCoordinator;

    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const synced = new Map<string, boolean[]>();
    let heldOnce = false;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async () => ({}),
      updateExternalStorageCapabilities: async (input) => {
        const list = synced.get(input.tenantWorkspaceId) ?? [];
        list.push(input.foregroundShellSupported);
        synced.set(input.tenantWorkspaceId, list);
        if (!heldOnce) {
          heldOnce = true;
          markFirstEntered();
          await firstGate;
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
      'Concurrent Node',
    );
    const enrolled = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const auth = service.authenticateBearerToken(enrolled.deviceToken)!;
    service.recordHeartbeat(auth, {
      connectionId: 'conn-concurrent',
      capabilities: ['files/1', 'fg-shell/1'],
      allowedRoots: ['/Users/alice/projects'],
    });

    const firstPromise = service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'actor-alice',
      nodeId: enrolled.nodeId,
      path: '/Users/alice/projects/c-1',
      displayName: 'C1',
      isolationClass: 'session',
    });
    await firstEntered;

    let first!: Awaited<typeof firstPromise>;
    let second!: Awaited<typeof firstPromise>;
    let third!: Awaited<typeof firstPromise>;
    try {
      const secondPromise = service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/c-2',
        displayName: 'C2',
        isolationClass: 'session',
      });
      const thirdPromise = service.registerWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-alice',
        nodeId: enrolled.nodeId,
        path: '/Users/alice/projects/c-3',
        displayName: 'C3',
        isolationClass: 'session',
      });
      await vi.waitFor(() =>
        expect(service.listWorkspaces('tenant-1', 'actor-alice')).toHaveLength(
          3,
        ),
      );
      releaseFirst();
      [first, second, third] = await Promise.all([
        firstPromise,
        secondPromise,
        thirdPromise,
      ]);
    } finally {
      releaseFirst();
    }

    expect(synced.get(first.workspaceId)?.at(-1)).toBe(true);
    expect(synced.get(second.workspaceId)?.at(-1)).toBe(true);
    expect(synced.get(third.workspaceId)?.at(-1)).toBe(true);
  });

  it('replays deterministic Java storage receipt when materialize failed and client idempotency key changes', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async (_t: string, _n: string, req: { body: string }) => ({
        status: 200,
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: String(JSON.parse(req.body)['path']),
          markerId: `m-${String(JSON.parse(req.body)['path'])}`,
        }),
      }),
    } as unknown as RelayCoordinator;

    // Simulate Java's durable storage rows and receipts keyed by idempotencyKey.
    const storageReceipts = new Map<
      string,
      { digest: string; workspaceId: string }
    >();
    const storageByPhysicalKey = new Map<string, string>();
    const storageKeys: string[] = [];
    let materializeAttempts = 0;
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async (input) => {
        storageKeys.push(input.idempotencyKey);
        const raw: Record<string, unknown> = { ...input };
        delete raw['requestId'];
        const digest = sha256Hex(JSON.stringify(raw));
        const prior = storageReceipts.get(input.idempotencyKey);
        if (prior) {
          if (prior.digest !== digest) {
            throw new GatewayError(
              409,
              'idempotency_conflict',
              'Storage idempotency key reused with different payload.',
            );
          }
          return { tenantWorkspaceId: prior.workspaceId, replayed: true };
        }
        if (
          storageByPhysicalKey.has(input.physicalKey) ||
          [...storageByPhysicalKey.values()].includes(input.tenantWorkspaceId)
        ) {
          throw new GatewayError(
            409,
            'alias_conflict',
            'Storage physical key or alias already exists without matching receipt.',
          );
        }
        storageByPhysicalKey.set(input.physicalKey, input.tenantWorkspaceId);
        storageReceipts.set(input.idempotencyKey, {
          digest,
          workspaceId: input.tenantWorkspaceId,
        });
        return { tenantWorkspaceId: input.tenantWorkspaceId };
      },
      materializeExternalWorkspace: async () => {
        materializeAttempts += 1;
        if (materializeAttempts === 1) {
          throw new Error('simulated Java materialize timeout');
        }
        return { materialized: true };
      },
    };

    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      providerId: 'worker-gateway',
      javaClient,
    });
    const token = service.createEnrollmentToken('tenant-1', 'alice', 'Node');
    const { nodeId } = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });
    const base = {
      tenantId: 'tenant-1',
      actorId: 'alice',
      nodeId,
      path: '/Users/alice/projects/half-registered',
    };

    await expect(
      service.registerWorkspace({
        ...base,
        idempotencyKey: 'client-attempt-1',
      }),
    ).rejects.toThrow('simulated Java materialize timeout');
    expect(storageByPhysicalKey.size).toBe(1);
    expect(storageReceipts.size).toBe(1);
    expect(service.listWorkspaces('tenant-1', 'alice')).toEqual([]);

    const rebound = await service.registerWorkspace({
      ...base,
      idempotencyKey: 'client-attempt-2',
    });
    expect(rebound.workspaceId).toBe(
      storageByPhysicalKey.get(rebound.physicalKey),
    );
    expect(storageByPhysicalKey.size).toBe(1);
    expect(storageReceipts.size).toBe(1);
    expect(storageKeys).toHaveLength(2);
    expect(storageKeys[0]).toBe(storageKeys[1]);
    expect(storageKeys[0]).toMatch(/^pw-storage-[0-9a-f]{32}$/);
    expect(service.listWorkspaces('tenant-1', 'alice')).toHaveLength(1);
    expect(service.listWorkspaces('tenant-1', 'alice')[0]?.workspaceId).toBe(
      rebound.workspaceId,
    );
  });

  it('derives distinct storage idempotency keys for distinct physicalKeys', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const relay = {
      send: async (_t: string, _n: string, req: { body: string }) => ({
        status: 200,
        body: JSON.stringify({
          allowed: true,
          canonicalRoot: String(JSON.parse(req.body)['path']),
        }),
      }),
    } as unknown as RelayCoordinator;

    const storageKeys: string[] = [];
    const physicalKeys: string[] = [];
    const service = new WorkerService({
      store,
      relay,
      hasActiveStream: () => true,
      providerId: 'worker-gateway',
      javaClient: {
        registerExternalStorage: async (input) => {
          storageKeys.push(input.idempotencyKey);
          physicalKeys.push(input.physicalKey);
          return {};
        },
        materializeExternalWorkspace: async () => ({}),
      },
    });
    const token = service.createEnrollmentToken('tenant-1', 'alice', 'Node');
    const { nodeId } = service.enrollWithToken({
      enrollmentToken: token.enrollmentToken,
      platform: 'darwin',
    });

    const a = await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'alice',
      nodeId,
      path: '/Users/alice/projects/dir-a',
      idempotencyKey: 'shared-client-key',
    });
    const b = await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'alice',
      nodeId,
      path: '/Users/alice/projects/dir-b',
      idempotencyKey: 'shared-client-key',
    });

    expect(a.physicalKey).not.toBe(b.physicalKey);
    expect(physicalKeys).toEqual([a.physicalKey, b.physicalKey]);
    expect(new Set(storageKeys).size).toBe(2);
    for (const key of storageKeys) {
      expect(key).toMatch(/^pw-storage-[0-9a-f]{32}$/);
    }
  });
});
