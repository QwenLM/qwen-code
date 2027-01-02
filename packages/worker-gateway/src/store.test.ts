/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeExternalStorageRef, sha256Hex } from './crypto-utils.js';
import { SqliteGatewayStore } from './store.js';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-gateway-store-'));
  tempDirs.push(dir);
  return path.join(dir, 'gateway.db');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteGatewayStore', () => {
  it('enforces single-use atomic pairing consumption and TTL expiry', () => {
    const dbPath = createTempDbPath();
    const store = new SqliteGatewayStore(dbPath);
    const now = 1_700_000_000_000;
    const deviceHash = sha256Hex('dev-code-1');
    const userHash = sha256Hex('ABCD2345');

    try {
      store.insertPairing({
        pairingId: 'pwp_1',
        kind: 'DEVICE_CODE',
        deviceCodeHash: deviceHash,
        userCodeHash: userHash,
        tenantId: null,
        actorId: null,
        displayName: 'Laptop',
        platform: 'darwin',
        clientVersion: '0.30.9',
        protocolVersion: 1,
        state: 'PENDING',
        nodeId: null,
        attemptCount: 0,
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      });

      expect(store.countActivePendingPairings(now)).toBe(1);
      expect(
        store.approvePairingByUserCodeHash(
          userHash,
          'tenant-a',
          'actor-a',
          'Alice Mac',
          now + 100,
        ),
      ).toBe(true);
      // Second approval must fail atomically.
      expect(
        store.approvePairingByUserCodeHash(
          userHash,
          'tenant-b',
          'actor-b',
          null,
          now + 200,
        ),
      ).toBe(false);

      const firstClaim = store.consumeApprovedPairing(
        deviceHash,
        'DEVICE_CODE',
        'pwn_1',
        now + 300,
      );
      expect(firstClaim?.state).toBe('CONSUMED');
      expect(firstClaim?.displayName).toBe('Alice Mac');

      const secondClaim = store.consumeApprovedPairing(
        deviceHash,
        'DEVICE_CODE',
        'pwn_2',
        now + 400,
      );
      expect(secondClaim).toBeNull();
    } finally {
      store.close();
    }
  });

  it('persists nodes, workspaces, and leases across SQLite restarts with tokenGeneration fencing', () => {
    const dbPath = createTempDbPath();
    const now = 1_700_000_000_000;
    const token1Hash = sha256Hex('qw_wrk_pwn_1.secret1');
    const token2Hash = sha256Hex('qw_wrk_pwn_1.secret2');
    const storageRef = computeExternalStorageRef('worker-gateway', 'pwk_1', 1);

    const store1 = new SqliteGatewayStore(dbPath);
    try {
      store1.insertNode({
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        nodeId: 'pwn_1',
        displayName: 'Dev Machine',
        tokenHash: token1Hash,
        tokenGeneration: 1,
        status: 'ACTIVE',
        onlineState: 'OFFLINE',
        activeConnectionId: null,
        agentBootId: null,
        hostBootId: null,
        protocolVersion: 1,
        clientVersion: '0.30.9',
        platform: 'linux',
        capabilities: ['terminal/1'],
        allowedRoots: ['/Users/alice/My Project'],
        lastHeartbeatAt: 0,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(
        store1.recordHeartbeat({
          tenantId: 'tenant-1',
          nodeId: 'pwn_1',
          tokenGeneration: 1,
          connectionId: 'conn-1',
          agentBootId: 'ab-1',
          hostBootId: 'hb-1',
          protocolVersion: 1,
          clientVersion: '0.30.9',
          platform: 'linux',
          capabilities: ['terminal/1'],
          allowedRoots: ['/Users/alice/My Project'],
          now: now + 1000,
        }),
      ).toBe(true);

      const nextGen = store1.rotateNodeToken(
        'tenant-1',
        'pwn_1',
        1,
        token2Hash,
        now + 2000,
      );
      expect(nextGen).toBe(2);

      // Stale generation heartbeat and rotation are fenced.
      expect(
        store1.recordHeartbeat({
          tenantId: 'tenant-1',
          nodeId: 'pwn_1',
          tokenGeneration: 1,
          connectionId: 'conn-1',
          agentBootId: 'ab-1',
          hostBootId: 'hb-1',
          protocolVersion: 1,
          clientVersion: '0.30.9',
          platform: 'linux',
          capabilities: ['terminal/1'],
          allowedRoots: ['/Users/alice/My Project'],
          now: now + 2100,
        }),
      ).toBe(false);
      expect(
        store1.rotateNodeToken(
          'tenant-1',
          'pwn_1',
          1,
          sha256Hex('another'),
          now + 2200,
        ),
      ).toBeNull();

      store1.upsertWorkspace({
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        workspaceId: 'pw_ws1',
        nodeId: 'pwn_1',
        canonicalRoot: '/Users/alice/My Project',
        virtualMountRoot: '/personal/pw_ws1',
        aliasPath: '/personal/pw_ws1',
        providerId: 'worker-gateway',
        physicalKey: 'pwk_1',
        registrationRevision: 1,
        storageRef,
        displayName: 'My Project',
        isolationClass: 'session',
        markerId: 'marker-1',
        createdAt: now,
        updatedAt: now,
      });

      store1.upsertLease({
        leaseId: 'lease-1',
        leaseTokenHash: sha256Hex('lease-secret'),
        leaseEpoch: 3,
        handle: 'handle-1',
        runtimeInstanceId: 'rt-1',
        runtimeIncarnation: 'inc-1',
        provisionRequestId: 'prov-1',
        identity: 'ident-1',
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        workspaceId: 'pw_ws1',
        nodeId: 'pwn_1',
        canonicalRoot: '/Users/alice/My Project',
        virtualMountRoot: '/personal/pw_ws1',
        providerId: 'worker-gateway',
        physicalKey: 'pwk_1',
        registrationRevision: 1,
        storageRef,
        state: 'RUNNING',
        createdAt: now,
        updatedAt: now,
      });
    } finally {
      store1.close();
    }

    const legacy = new DatabaseSync(dbPath);
    legacy.exec('ALTER TABLE runtime_leases DROP COLUMN files_drain');
    legacy.exec(
      'ALTER TABLE personal_workspaces DROP COLUMN source_workspace_id',
    );
    legacy.close();
    // Reopen fresh instance from the same SQLite file.
    const store2 = new SqliteGatewayStore(dbPath);
    try {
      expect(store2.findActiveNodeByTokenHash(token1Hash)).toBeNull();
      const reopenedNode = store2.findActiveNodeByTokenHash(token2Hash);
      expect(reopenedNode?.nodeId).toBe('pwn_1');
      expect(reopenedNode?.tokenGeneration).toBe(2);
      expect(store2.isTokenGenerationActive('tenant-1', 'pwn_1', 1)).toBe(
        false,
      );
      expect(store2.isTokenGenerationActive('tenant-1', 'pwn_1', 2)).toBe(true);

      const reopenedWs = store2.findWorkspaceById('tenant-1', 'pw_ws1');
      expect(reopenedWs?.canonicalRoot).toBe('/Users/alice/My Project');
      expect(reopenedWs?.virtualMountRoot).toBe('/personal/pw_ws1');
      expect(reopenedWs?.sourceWorkspaceId).toBeUndefined();
      store2.upsertWorkspace({
        ...reopenedWs!,
        sourceWorkspaceId: 'pw_source',
      });
      store2.upsertWorkspace(reopenedWs!);
      expect(
        store2.findWorkspaceById('tenant-1', 'pw_ws1')?.sourceWorkspaceId,
      ).toBe('pw_source');

      const reopenedLease = store2.findLeaseByHandle('handle-1');
      expect(reopenedLease?.leaseId).toBe('lease-1');
      expect(reopenedLease?.leaseEpoch).toBe(3);
      expect(reopenedLease?.storageRef).toBe(storageRef);
      const second = new SqliteGatewayStore(dbPath);
      try {
        second.upsertLease(reopenedLease!);
        expect(() =>
          second.upsertLease({ ...reopenedLease!, handle: 'different' }),
        ).toThrow('original lease changed');
        expect(store2.findLeaseById('lease-1')?.handle).toBe('handle-1');
        second.upsertLease({ ...reopenedLease!, handle: 'str:handle-1' });
        expect(store2.findLeaseById('lease-1')?.handle).toBe('str:handle-1');
      } finally {
        second.close();
      }
      expect(reopenedLease?.filesDrain).toBe(false);
      expect(store2.confirmedDrain('lease-1')).toBeNull();
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TRIGGER inject_failure BEFORE INSERT ON confirmed_drains BEGIN SELECT RAISE(ABORT,'receipt failure'); END;",
        );
        expect(() =>
          store2.stopIfCurrent(reopenedLease!, now, 'proof'),
        ).toThrow('receipt failure');
        expect(store2.findLeaseById('lease-1')?.state).toBe('RUNNING');
        expect(store2.confirmedDrain('lease-1')).toBeNull();
        expect(
          store2.stopIfCurrent({ ...reopenedLease!, leaseEpoch: 99 }, now),
        ).toBe(false);
        expect(store2.findLeaseById('lease-1')?.state).toBe('RUNNING');
      } finally {
        db.close();
      }
    } finally {
      store2.close();
    }
  });

  it('migrates legacy runner_grants pool primary key without losing pins', () => {
    const dbPath = createTempDbPath();
    const store = new SqliteGatewayStore(dbPath);
    try {
      store.insertNode({
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        nodeId: 'pwn_1',
        displayName: 'Dev Machine',
        tokenHash: sha256Hex('legacy-token'),
        tokenGeneration: 1,
        status: 'ACTIVE',
        onlineState: 'OFFLINE',
        activeConnectionId: null,
        agentBootId: null,
        hostBootId: null,
        protocolVersion: 1,
        clientVersion: '0.30.9',
        platform: 'linux',
        capabilities: [],
        allowedRoots: [],
        lastHeartbeatAt: 0,
        revokedAt: null,
        createdAt: 1,
        updatedAt: 1,
      });
    } finally {
      store.close();
    }
    const db = new DatabaseSync(dbPath);
    db.exec(`
      DROP TRIGGER IF EXISTS clear_runner_grant;
      DROP TABLE runner_grants;
      CREATE TABLE runner_grants (
        tenant_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        policy TEXT,
        pool_key TEXT PRIMARY KEY,
        UNIQUE (tenant_id, node_id),
        FOREIGN KEY (tenant_id, node_id) REFERENCES worker_nodes ON DELETE CASCADE
      );
      INSERT INTO runner_grants (tenant_id,node_id,policy,pool_key)
        VALUES ('tenant-1','pwn_1','{}','org/repo/pool');
    `);
    db.close();
    const migrated = new SqliteGatewayStore(dbPath);
    try {
      expect(migrated.runnerGrant('tenant-1', 'pwn_1')).toBe('{}');
      expect(
        migrated.setRunnerGrant('tenant-1', 'pwn_1', {
          policy: '{"a":1}',
          poolKey: 'org/repo/pool',
        }),
      ).toBe(true);
      expect(migrated.runnerGrant('tenant-1', 'pwn_1')).toBe('{"a":1}');
    } finally {
      migrated.close();
    }
  });

  it('invalidates confirmed_drains via invalidate_drain_on_reuse when a stopped lease transitions back to RUNNING', () => {
    const dbPath = createTempDbPath();
    const store = new SqliteGatewayStore(dbPath);
    const now = 1_700_000_000_000;
    const storageRef = computeExternalStorageRef('worker-gateway', 'pwk_1', 1);

    const makeLease = (leaseId: string, handle: string) => ({
      filesDrain: true,
      leaseId,
      leaseTokenHash: sha256Hex(`token-${leaseId}`),
      leaseEpoch: 1,
      handle,
      runtimeInstanceId: `rt-${leaseId}`,
      runtimeIncarnation: `inc-${leaseId}`,
      provisionRequestId: `prov-${leaseId}`,
      identity: `ident-${leaseId}`,
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      workspaceId: 'pw_ws1',
      nodeId: 'pwn_1',
      canonicalRoot: '/Users/alice/My Project',
      virtualMountRoot: '/personal/pw_ws1',
      providerId: 'worker-gateway',
      physicalKey: 'pwk_1',
      registrationRevision: 1,
      storageRef,
      state: 'RUNNING' as const,
      createdAt: now,
      updatedAt: now,
    });

    try {
      const lease1 = makeLease('lease-reuse-1', 'str:handle-reuse-1');
      const lease2 = makeLease('lease-reuse-2', 'str:handle-reuse-2');
      store.upsertLease(lease1);
      store.upsertLease(lease2);

      const receipt1 = '{"protocolVersion":2,"state":"drained","receipts":[]}';
      const receipt2 = '{"protocolVersion":2,"state":"drained","other":true}';

      expect(store.stopIfCurrent(lease1, now + 10, receipt1)).toBe(true);
      expect(store.stopIfCurrent(lease2, now + 10, receipt2)).toBe(true);
      expect(store.confirmedDrain(lease1.leaseId)).toBe(receipt1);
      expect(store.confirmedDrain(lease2.leaseId)).toBe(receipt2);

      // Updating a STOPPED lease while keeping state = STOPPED preserves its receipt.
      store.updateLeaseState(lease1.leaseId, 'STOPPED', now + 20);
      expect(store.confirmedDrain(lease1.leaseId)).toBe(receipt1);

      // Transitioning back to RUNNING triggers invalidate_drain_on_reuse for only this lease.
      store.updateLeaseState(lease1.leaseId, 'RUNNING', now + 30);
      expect(store.findLeaseById(lease1.leaseId)?.state).toBe('RUNNING');
      expect(store.confirmedDrain(lease1.leaseId)).toBeNull();
      expect(store.confirmedDrain(lease2.leaseId)).toBe(receipt2);
    } finally {
      store.close();
    }
  });

  it('does not create filesystem parents for SQLite file: URIs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-gateway-store-'));
    tempDirs.push(dir);
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    try {
      const store = new SqliteGatewayStore(
        `file:${path.join(dir, 'virtual-parent', 'db.sqlite')}?mo%64e=%6Demory#ignored`,
      );
      try {
        expect(store.countActivePendingPairings(0)).toBe(0);
      } finally {
        store.close();
      }
      expect(mkdirSpy).not.toHaveBeenCalled();

      const nested = path.join(dir, 'created-parent', 'gateway.db');
      const diskStore = new SqliteGatewayStore(nested);
      diskStore.close();
      expect(fs.existsSync(path.dirname(nested))).toBe(true);
    } finally {
      mkdirSpy.mockRestore();
    }
  });
});
