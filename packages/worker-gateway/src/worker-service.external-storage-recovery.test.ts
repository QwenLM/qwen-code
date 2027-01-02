/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from './crypto-utils.js';
import { GatewayError } from './errors.js';
import type { JavaWorkspaceRegistrationClient } from './java-workspace-client.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import { SqliteGatewayStore } from './store.js';
import { WorkerService } from './worker-service.js';

function enrollOnline(
  service: WorkerService,
  enrollmentToken: string,
  platform: string,
) {
  const worker = service.enrollWithToken({ enrollmentToken, platform });
  service.recordHeartbeat(
    service.authenticateBearerToken(worker.deviceToken)!,
    {
      connectionId: 'conn-1',
      platform,
    },
  );
  return worker;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('WorkerService external storage receipt recovery', () => {
  it('replays both receipts when the client key changes before and after materialization commits', async () => {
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

    const storageReceipts = new Map<
      string,
      { digest: string; workspaceId: string }
    >();
    const storageByPhysicalKey = new Map<string, string>();
    const storageKeys: string[] = [];
    let materializeAttempts = 0;
    let committedKey: string | undefined;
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
      materializeExternalWorkspace: async ({ idempotencyKey }) => {
        materializeAttempts += 1;
        if (materializeAttempts === 1) {
          throw new Error('simulated Java materialize timeout');
        }
        if (!committedKey) {
          committedKey = idempotencyKey;
          throw new Error('lost materialization response');
        }
        if (committedKey !== idempotencyKey) {
          throw new GatewayError(409, 'external_workspace_conflict', 'Exists');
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
    const { nodeId } = enrollOnline(service, token.enrollmentToken, 'darwin');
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

    await expect(
      service.registerWorkspace({
        ...base,
        idempotencyKey: 'client-attempt-2',
      }),
    ).rejects.toThrow('lost materialization response');
    expect(service.listWorkspaces('tenant-1', 'alice')).toEqual([]);
    const rebound = await service.registerWorkspace({
      ...base,
      idempotencyKey: 'client-attempt-3',
    });
    expect(rebound.workspaceId).toBe(
      storageByPhysicalKey.get(rebound.physicalKey),
    );
    expect(storageByPhysicalKey.size).toBe(1);
    expect(storageReceipts.size).toBe(1);
    expect(storageKeys).toHaveLength(3);
    expect(new Set(storageKeys).size).toBe(1);
    expect(storageKeys[0]).toMatch(/^pw-storage-[0-9a-f]{32}$/);
    expect(service.listWorkspaces('tenant-1', 'alice')).toHaveLength(1);
    expect(service.listWorkspaces('tenant-1', 'alice')[0]?.workspaceId).toBe(
      rebound.workspaceId,
    );
  });

  it('only materializes a legacy registration after Java confirms matching storage', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const keys: string[] = [];
    const service = new WorkerService({
      store,
      relay: {
        send: async () => ({
          status: 200,
          body: JSON.stringify({ allowed: true, canonicalRoot: '/repo' }),
        }),
      } as unknown as RelayCoordinator,
      hasActiveStream: () => true,
      providerId: 'worker-gateway',
      javaClient: {
        registerExternalStorage: async ({ idempotencyKey, isolationClass }) => {
          keys.push(idempotencyKey);
          if (isolationClass !== 'session') {
            throw new GatewayError(409, 'alias_conflict', 'Already registered');
          }
          return {};
        },
        materializeExternalWorkspace: async ({ idempotencyKey }) => {
          keys.push(idempotencyKey);
          return { displayName: 'AdoptedCurrentName' };
        },
      },
    });
    const token = service.createEnrollmentToken('tenant', 'owner', 'Node');
    const { nodeId } = enrollOnline(service, token.enrollmentToken, 'linux');
    const request = {
      tenantId: 'tenant',
      actorId: 'owner',
      nodeId,
      path: '/repo',
    };
    await expect(
      service.registerWorkspace({ ...request, isolationClass: 'workspace' }),
    ).rejects.toMatchObject({ status: 409, code: 'alias_conflict' });
    expect(service.listWorkspaces('tenant', 'owner')).toEqual([]);
    const first = await service.registerWorkspace({
      ...request,
      idempotencyKey: 'client-key-a',
      displayName: 'NewLocalLabel',
    });
    const retry = await service.registerWorkspace({
      ...request,
      idempotencyKey: 'client-key-b',
      displayName: 'AnotherLabel',
    });
    expect(retry.workspaceId).toBe(first.workspaceId);
    expect(first.displayName).toBe('AdoptedCurrentName');
    expect(retry.displayName).toBe('AdoptedCurrentName');
    const storageKey = `pw-storage-${sha256Hex(`tenant\0${first.physicalKey}\0${first.workspaceId}`).slice(0, 32)}`;
    const matKey = `pw-workspace-${sha256Hex(`tenant\0${first.physicalKey}\0${first.workspaceId}`).slice(0, 32)}`;
    expect(first.isolationClass).toBe('session');
    expect(keys).toEqual([storageKey, storageKey, matKey]);
    expect(service.listWorkspaces('tenant', 'owner')).toHaveLength(1);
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
    const { nodeId } = enrollOnline(service, token.enrollmentToken, 'darwin');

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

  it('derives materialize idempotency keys from the binding rather than caller keys', async () => {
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

    const materializeKeys: string[] = [];
    const materializeReceipts = new Map<string, string>();
    const javaClient: JavaWorkspaceRegistrationClient = {
      registerExternalStorage: async () => ({}),
      materializeExternalWorkspace: async (input) => {
        materializeKeys.push(input.idempotencyKey);
        const prior = materializeReceipts.get(input.idempotencyKey);
        if (prior !== undefined && prior !== input.registeredAliasId) {
          throw new GatewayError(
            409,
            'idempotency_conflict',
            'Materialize key reused for another workspace.',
          );
        }
        materializeReceipts.set(input.idempotencyKey, input.registeredAliasId);
        if (materializeKeys.length === 1) {
          throw new Error('simulated response loss after materialize commit');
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
    const { nodeId } = enrollOnline(service, token.enrollmentToken, 'darwin');
    const base = {
      tenantId: 'tenant-1',
      actorId: 'alice',
      nodeId,
      path: '/Users/alice/projects/retry',
    };

    await expect(
      service.registerWorkspace({ ...base, idempotencyKey: 'client-key-1' }),
    ).rejects.toThrow('simulated response loss after materialize commit');
    const rebound = await service.registerWorkspace({
      ...base,
      idempotencyKey: 'client-key-2',
    });
    expect(materializeKeys).toHaveLength(2);
    expect(materializeKeys[0]).toBe(materializeKeys[1]);
    expect(materializeKeys[0]).toBe(
      `pw-workspace-${sha256Hex(`tenant-1\0${rebound.physicalKey}\0${rebound.workspaceId}`).slice(0, 32)}`,
    );
    expect(materializeKeys[0]).toMatch(/^pw-workspace-[0-9a-f]{32}$/);
    expect(materializeReceipts.size).toBe(1);
    expect(materializeReceipts.get(materializeKeys[0]!)).toBe(
      rebound.workspaceId,
    );

    const otherPath = await service.registerWorkspace({
      ...base,
      path: '/Users/alice/projects/other',
      idempotencyKey: 'client-key-1',
    });
    service.manageWorkspace(
      'tenant-1',
      'alice',
      rebound.workspaceId,
      '1',
      null,
    );
    const nextRevision = await service.registerWorkspace({
      ...base,
      idempotencyKey: 'client-key-3',
    });
    expect(otherPath.physicalKey).not.toBe(rebound.physicalKey);
    expect(nextRevision.registrationRevision).toBe(2);
    expect(nextRevision.workspaceId).not.toBe(rebound.workspaceId);
    expect(materializeKeys).toHaveLength(4);
    expect(materializeKeys[2]).not.toBe(materializeKeys[0]);
    expect(materializeKeys[3]).not.toBe(materializeKeys[0]);
    expect(materializeKeys[2]).not.toBe(materializeKeys[3]);
  });

  it('stores the display name returned by Java materialize so retries converge to current name', async () => {
    const store = new SqliteGatewayStore(':memory:');
    cleanups.push(() => store.close());
    const service = new WorkerService({
      store,
      relay: {
        send: async () => ({
          status: 200,
          body: JSON.stringify({ allowed: true, canonicalRoot: '/repo' }),
        }),
      } as unknown as RelayCoordinator,
      hasActiveStream: () => true,
      providerId: 'worker-gateway',
      javaClient: {
        registerExternalStorage: async () => ({}),
        materializeExternalWorkspace: async () => ({
          displayName: 'CurrentServerName',
        }),
      },
    });
    const token = service.createEnrollmentToken('tenant-1', 'alice', 'Node');
    const { nodeId } = enrollOnline(service, token.enrollmentToken, 'darwin');
    const created = await service.registerWorkspace({
      tenantId: 'tenant-1',
      actorId: 'alice',
      nodeId,
      path: '/repo',
      displayName: 'StaleClientName',
    });
    expect(created.displayName).toBe('CurrentServerName');
    expect(
      store.findWorkspaceById('tenant-1', created.workspaceId)?.displayName,
    ).toBe('CurrentServerName');
  });
});
