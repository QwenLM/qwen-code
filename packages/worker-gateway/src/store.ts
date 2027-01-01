/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { GatewayError } from './errors.js';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type {
  PairingKind,
  PairingSessionRecord,
  PairingState,
  PersonalWorkspaceRecord,
  RuntimeLeaseRecord,
  RuntimeLeaseState,
  WorkerNodeRecord,
  WorkerNodeStatus,
  WorkerOnlineState,
  WorkspaceIsolationClass,
} from './types.js';

export interface HeartbeatUpdate {
  readonly tenantId: string;
  readonly nodeId: string;
  readonly tokenGeneration: number;
  readonly connectionId: string;
  readonly agentBootId: string;
  readonly hostBootId: string;
  readonly protocolVersion: number;
  readonly clientVersion: string;
  readonly platform: string;
  readonly capabilities: readonly string[];
  readonly allowedRoots: readonly string[];
  readonly now: number;
}

export interface GatewayStore {
  close(): void;
  runInTransaction<T>(fn: () => T): T;

  // Pairing sessions & enrollment tokens
  insertPairing(record: PairingSessionRecord): void;
  countActivePendingPairings(now: number): number;
  findOwnedPairing(
    tenantId: string,
    actorId: string,
    pairingId: string,
  ): PairingSessionRecord | null;
  findPairingByDeviceCodeHash(hash: string): PairingSessionRecord | null;
  findPendingPairingByUserCodeHash(
    userCodeHash: string,
  ): PairingSessionRecord | null;
  approvePairingByUserCodeHash(
    userCodeHash: string,
    tenantId: string,
    actorId: string,
    displayNameOverride: string | null,
    now: number,
  ): boolean;
  denyPairingByUserCodeHash(userCodeHash: string, now: number): boolean;
  incrementPairingAttempt(pairingId: string, now: number): void;
  consumeApprovedPairing(
    deviceCodeHash: string,
    kind: PairingKind,
    nodeId: string,
    now: number,
  ): PairingSessionRecord | null;
  expireStalePairings(now: number): number;
  deleteTerminatedPairingsBefore(cutoffMs: number, limit: number): number;

  // Worker nodes
  insertNode(node: WorkerNodeRecord): void;
  findNodeById(tenantId: string, nodeId: string): WorkerNodeRecord | null;
  findActiveNodeByTokenHash(tokenHash: string): WorkerNodeRecord | null;
  listNodesByOwner(
    tenantId: string,
    actorId: string,
    includeRevoked: boolean,
  ): WorkerNodeRecord[];
  countActiveNodesByOwner(tenantId: string, actorId: string): number;
  countActiveNodesByTenant(tenantId: string): number;
  isTokenGenerationActive(
    tenantId: string,
    nodeId: string,
    tokenGeneration: number,
  ): boolean;
  recordHeartbeat(update: HeartbeatUpdate): boolean;
  markNodeOffline(
    tenantId: string,
    nodeId: string,
    connectionId: string,
    now: number,
  ): void;
  markStaleNodesOffline(staleBefore: number, now: number): number;
  renameNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
    displayName: string,
    now: number,
  ): boolean;
  revokeNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
    now: number,
  ): boolean;
  rotateNodeToken(
    tenantId: string,
    nodeId: string,
    expectedGeneration: number,
    newTokenHash: string,
    now: number,
  ): number | null;

  // Personal workspaces
  upsertWorkspace(record: PersonalWorkspaceRecord): void;
  removeWorkspace(record: PersonalWorkspaceRecord): void;
  removedWorkspaceRevision(
    tenantId: string,
    actorId: string,
    workspaceId: string,
  ): number | null;
  findWorkspaceById(
    tenantId: string,
    workspaceId: string,
  ): PersonalWorkspaceRecord | null;
  findWorkspaceByPhysicalKey(
    tenantId: string,
    physicalKey: string,
  ): PersonalWorkspaceRecord | null;
  findWorkspaceByCanonicalRoot(
    tenantId: string,
    actorId: string,
    nodeId: string,
    canonicalRoot: string,
  ): PersonalWorkspaceRecord | null;
  listWorkspacesByOwner(
    tenantId: string,
    actorId: string,
  ): PersonalWorkspaceRecord[];
  listWorkspacesByNode(
    tenantId: string,
    nodeId: string,
  ): PersonalWorkspaceRecord[];

  // Runtime leases
  upsertLease(record: RuntimeLeaseRecord): void;
  findLeaseById(leaseId: string): RuntimeLeaseRecord | null;
  findLeaseByHandle(handle: string): RuntimeLeaseRecord | null;
  findLeaseByProvisionRequestId(
    provisionRequestId: string,
  ): RuntimeLeaseRecord | null;
  hasRunningLeaseForWorkspace(tenantId: string, workspaceId: string): boolean;
  updateLeaseState(
    leaseId: string,
    state: RuntimeLeaseState,
    now: number,
  ): void;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pairing_sessions (
  pairing_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code_hash TEXT,
  tenant_id TEXT,
  actor_id TEXT,
  display_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  client_version TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  state TEXT NOT NULL,
  node_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_user_code_hash
  ON pairing_sessions (user_code_hash);
CREATE INDEX IF NOT EXISTS idx_pairing_state_expires
  ON pairing_sessions (state, expires_at);

CREATE TABLE IF NOT EXISTS worker_nodes (
  tenant_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  online_state TEXT NOT NULL,
  active_connection_id TEXT,
  agent_boot_id TEXT,
  host_boot_id TEXT,
  protocol_version INTEGER NOT NULL,
  client_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  allowed_roots_json TEXT NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_nodes_owner
  ON worker_nodes (tenant_id, actor_id, status);
CREATE INDEX IF NOT EXISTS idx_nodes_online_heartbeat
  ON worker_nodes (online_state, last_heartbeat_at);

CREATE TABLE IF NOT EXISTS runner_grants (
  tenant_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  policy TEXT,
  pool_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, pool_key),
  UNIQUE (tenant_id, node_id),
  FOREIGN KEY (tenant_id, node_id) REFERENCES worker_nodes ON DELETE CASCADE
);

CREATE TRIGGER IF NOT EXISTS clear_runner_grant
AFTER UPDATE OF token_generation ON worker_nodes
WHEN NEW.token_generation != OLD.token_generation
BEGIN
  UPDATE runner_grants SET policy=NULL WHERE tenant_id=OLD.tenant_id AND node_id=OLD.node_id;
END;

CREATE TABLE IF NOT EXISTS personal_workspaces (
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  canonical_root TEXT NOT NULL,
  virtual_mount_root TEXT NOT NULL,
  alias_path TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  physical_key TEXT NOT NULL,
  registration_revision INTEGER NOT NULL,
  storage_ref TEXT NOT NULL,
  display_name TEXT NOT NULL,
  isolation_class TEXT NOT NULL,
  marker_id TEXT,
  source_workspace_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id),
  UNIQUE (tenant_id, physical_key)
);

CREATE INDEX IF NOT EXISTS idx_workspaces_owner
  ON personal_workspaces (tenant_id, actor_id, node_id);

CREATE TABLE IF NOT EXISTS removed_workspaces (
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  registration_revision INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id)
);

CREATE TABLE IF NOT EXISTS runtime_leases (
  lease_id TEXT PRIMARY KEY,
  lease_token_hash TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  runtime_instance_id TEXT NOT NULL,
  runtime_incarnation TEXT NOT NULL,
  provision_request_id TEXT NOT NULL,
  identity TEXT,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  canonical_root TEXT NOT NULL,
  virtual_mount_root TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  physical_key TEXT NOT NULL,
  registration_revision INTEGER NOT NULL,
  storage_ref TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmed_drains (
  lease_id TEXT PRIMARY KEY REFERENCES runtime_leases(lease_id) ON DELETE CASCADE,
  response TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS invalidate_drain_on_reuse
AFTER UPDATE ON runtime_leases WHEN NEW.state <> 'STOPPED'
BEGIN DELETE FROM confirmed_drains WHERE lease_id = OLD.lease_id; END;

CREATE INDEX IF NOT EXISTS idx_leases_provision_req
  ON runtime_leases (provision_request_id);
CREATE INDEX IF NOT EXISTS idx_leases_node
  ON runtime_leases (tenant_id, node_id);
CREATE INDEX IF NOT EXISTS idx_leases_workspace_state
  ON runtime_leases (tenant_id, workspace_id, state);
`;

type SqlRow = Record<string, SQLOutputValue>;

function str(row: SqlRow, key: string): string {
  const val = row[key];
  return typeof val === 'string' ? val : '';
}

function nullableStr(row: SqlRow, key: string): string | null {
  const val = row[key];
  return typeof val === 'string' ? val : null;
}

function num(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return 0;
}

function nullableNum(row: SqlRow, key: string): number | null {
  const val = row[key];
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return null;
}

function parseStringArray(raw: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function mapPairingRow(row: SqlRow): PairingSessionRecord {
  return {
    pairingId: str(row, 'pairing_id'),
    kind: str(row, 'kind') as PairingKind,
    deviceCodeHash: str(row, 'device_code_hash'),
    userCodeHash: nullableStr(row, 'user_code_hash'),
    tenantId: nullableStr(row, 'tenant_id'),
    actorId: nullableStr(row, 'actor_id'),
    displayName: str(row, 'display_name'),
    platform: str(row, 'platform'),
    clientVersion: str(row, 'client_version'),
    protocolVersion: num(row, 'protocol_version'),
    state: str(row, 'state') as PairingState,
    nodeId: nullableStr(row, 'node_id'),
    attemptCount: num(row, 'attempt_count'),
    expiresAt: num(row, 'expires_at'),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

function mapNodeRow(row: SqlRow): WorkerNodeRecord {
  return {
    tenantId: str(row, 'tenant_id'),
    nodeId: str(row, 'node_id'),
    actorId: str(row, 'actor_id'),
    displayName: str(row, 'display_name'),
    tokenHash: str(row, 'token_hash'),
    tokenGeneration: num(row, 'token_generation'),
    status: str(row, 'status') as WorkerNodeStatus,
    onlineState: str(row, 'online_state') as WorkerOnlineState,
    activeConnectionId: nullableStr(row, 'active_connection_id'),
    agentBootId: nullableStr(row, 'agent_boot_id'),
    hostBootId: nullableStr(row, 'host_boot_id'),
    protocolVersion: num(row, 'protocol_version'),
    clientVersion: str(row, 'client_version'),
    platform: str(row, 'platform'),
    capabilities: parseStringArray(str(row, 'capabilities_json')),
    allowedRoots: parseStringArray(str(row, 'allowed_roots_json')),
    lastHeartbeatAt: num(row, 'last_heartbeat_at'),
    revokedAt: nullableNum(row, 'revoked_at'),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

function mapWorkspaceRow(row: SqlRow): PersonalWorkspaceRecord {
  const sourceWorkspaceId = nullableStr(row, 'source_workspace_id');
  return {
    tenantId: str(row, 'tenant_id'),
    workspaceId: str(row, 'workspace_id'),
    actorId: str(row, 'actor_id'),
    nodeId: str(row, 'node_id'),
    canonicalRoot: str(row, 'canonical_root'),
    virtualMountRoot: str(row, 'virtual_mount_root'),
    aliasPath: str(row, 'alias_path'),
    providerId: str(row, 'provider_id'),
    physicalKey: str(row, 'physical_key'),
    registrationRevision: num(row, 'registration_revision'),
    storageRef: str(row, 'storage_ref'),
    displayName: str(row, 'display_name'),
    isolationClass: str(row, 'isolation_class') as WorkspaceIsolationClass,
    markerId: nullableStr(row, 'marker_id'),
    ...(sourceWorkspaceId ? { sourceWorkspaceId } : {}),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

function mapLeaseRow(row: SqlRow): RuntimeLeaseRecord {
  return {
    leaseId: str(row, 'lease_id'),
    filesDrain: row['files_drain'] === 1,
    leaseTokenHash: str(row, 'lease_token_hash'),
    leaseEpoch: num(row, 'lease_epoch'),
    handle: str(row, 'handle'),
    runtimeInstanceId: str(row, 'runtime_instance_id'),
    runtimeIncarnation: str(row, 'runtime_incarnation'),
    provisionRequestId: str(row, 'provision_request_id'),
    identity: nullableStr(row, 'identity'),
    tenantId: str(row, 'tenant_id'),
    actorId: str(row, 'actor_id'),
    workspaceId: str(row, 'workspace_id'),
    nodeId: str(row, 'node_id'),
    canonicalRoot: str(row, 'canonical_root'),
    virtualMountRoot: str(row, 'virtual_mount_root'),
    providerId: str(row, 'provider_id'),
    physicalKey: str(row, 'physical_key'),
    registrationRevision: num(row, 'registration_revision'),
    storageRef: str(row, 'storage_ref'),
    state: str(row, 'state') as RuntimeLeaseState,
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

export class SqliteGatewayStore implements GatewayStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.#db.exec('PRAGMA journal_mode = WAL;');
      this.#db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.#db.exec('PRAGMA foreign_keys = ON;');
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    this.#db.exec(SCHEMA_SQL);
    this.runInTransaction(() => {
      if (
        !this.#db
          .prepare('PRAGMA table_info(runtime_leases)')
          .all()
          .some((row) => row['name'] === 'files_drain')
      ) {
        this.#db.exec(
          'ALTER TABLE runtime_leases ADD COLUMN files_drain INTEGER NOT NULL DEFAULT 0',
        );
      }
      if (
        !this.#db
          .prepare('PRAGMA table_info(personal_workspaces)')
          .all()
          .some((row) => row['name'] === 'source_workspace_id')
      ) {
        this.#db.exec(
          'ALTER TABLE personal_workspaces ADD COLUMN source_workspace_id TEXT',
        );
      }
    });
    const grantsSql = this.#db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='runner_grants'",
      )
      .get()?.['sql'];
    if (
      typeof grantsSql === 'string' &&
      !/(?:UNIQUE|PRIMARY\s+KEY)\s*\(\s*tenant_id\s*,\s*pool_key\s*\)/i.test(
        grantsSql,
      )
    ) {
      this.#db.exec('BEGIN');
      try {
        this.#db.exec(`
          DROP TRIGGER IF EXISTS clear_runner_grant;
          ALTER TABLE runner_grants RENAME TO runner_grants_legacy;
          CREATE TABLE runner_grants (
            tenant_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            policy TEXT,
            pool_key TEXT NOT NULL,
            PRIMARY KEY (tenant_id, pool_key),
            UNIQUE (tenant_id, node_id),
            FOREIGN KEY (tenant_id, node_id) REFERENCES worker_nodes ON DELETE CASCADE
          );
          INSERT INTO runner_grants (tenant_id,node_id,policy,pool_key)
            SELECT tenant_id,node_id,policy,pool_key FROM runner_grants_legacy;
          DROP TABLE runner_grants_legacy;
          CREATE TRIGGER clear_runner_grant
          AFTER UPDATE OF token_generation ON worker_nodes
          WHEN NEW.token_generation != OLD.token_generation
          BEGIN
            UPDATE runner_grants SET policy=NULL WHERE tenant_id=OLD.tenant_id AND node_id=OLD.node_id;
          END;
        `);
        this.#db.exec('COMMIT');
      } catch (error) {
        this.#db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  // A null policy still pins the pool until the owner confirms cleanup.
  runnerGrant(tenant: string, node: string): string | null | undefined {
    const row = this.#db
      .prepare(
        'SELECT policy FROM runner_grants WHERE tenant_id=? AND node_id=?',
      )
      .get(tenant, node);
    if (!row) return undefined;
    return row['policy'] === null ? null : str(row, 'policy');
  }

  releaseStoppedRunnerPool(tenant: string, node: string, poolKey: string) {
    this.#db
      .prepare(
        `DELETE FROM runner_grants
         WHERE tenant_id=? AND node_id=? AND pool_key=? AND policy IS NULL`,
      )
      .run(tenant, node, poolKey);
  }

  setRunnerGrant(
    tenant: string,
    node: string,
    grant?: { policy: string; poolKey: string },
  ): boolean {
    // Draining is asynchronous. Keep the pool pinned even across revocation.
    if (!grant) {
      this.#db
        .prepare(
          'UPDATE runner_grants SET policy=NULL WHERE tenant_id=? AND node_id=?',
        )
        .run(tenant, node);
      return true;
    }
    return (
      this.#db
        .prepare(
          `INSERT INTO runner_grants (tenant_id,node_id,policy,pool_key)
        VALUES (?,?,?,?) ON CONFLICT(tenant_id,pool_key) DO UPDATE SET policy=excluded.policy
        WHERE node_id=excluded.node_id
        ON CONFLICT(tenant_id,node_id) DO NOTHING`,
        )
        .run(tenant, node, grant.policy, grant.poolKey).changes === 1
    );
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction is already aborted.
      }
      throw error;
    }
  }

  insertPairing(record: PairingSessionRecord): void {
    this.#db
      .prepare(
        `INSERT INTO pairing_sessions (
          pairing_id, kind, device_code_hash, user_code_hash,
          tenant_id, actor_id, display_name, platform, client_version,
          protocol_version, state, node_id, attempt_count,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.pairingId,
        record.kind,
        record.deviceCodeHash,
        record.userCodeHash,
        record.tenantId,
        record.actorId,
        record.displayName,
        record.platform,
        record.clientVersion,
        record.protocolVersion,
        record.state,
        record.nodeId,
        record.attemptCount,
        record.expiresAt,
        record.createdAt,
        record.updatedAt,
      );
  }

  countActivePendingPairings(now: number): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM pairing_sessions
         WHERE kind = 'DEVICE_CODE' AND state = 'PENDING' AND expires_at > ?`,
      )
      .get(now);
    return row ? num(row, 'cnt') : 0;
  }

  findOwnedPairing(
    tenantId: string,
    actorId: string,
    pairingId: string,
  ): PairingSessionRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM pairing_sessions
         WHERE tenant_id = ? AND actor_id = ? AND pairing_id = ?`,
      )
      .get(tenantId, actorId, pairingId);
    return row ? mapPairingRow(row) : null;
  }

  findPairingByDeviceCodeHash(hash: string): PairingSessionRecord | null {
    const row = this.#db
      .prepare('SELECT * FROM pairing_sessions WHERE device_code_hash = ?')
      .get(hash);
    return row ? mapPairingRow(row) : null;
  }

  findPendingPairingByUserCodeHash(
    userCodeHash: string,
  ): PairingSessionRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM pairing_sessions
         WHERE user_code_hash = ? AND kind = 'DEVICE_CODE' AND state = 'PENDING'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(userCodeHash);
    return row ? mapPairingRow(row) : null;
  }

  approvePairingByUserCodeHash(
    userCodeHash: string,
    tenantId: string,
    actorId: string,
    displayNameOverride: string | null,
    now: number,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE pairing_sessions
         SET state = 'APPROVED',
             tenant_id = ?,
             actor_id = ?,
             display_name = COALESCE(?, display_name),
             updated_at = ?
         WHERE pairing_id = (
           SELECT pairing_id FROM pairing_sessions
           WHERE user_code_hash = ?
             AND kind = 'DEVICE_CODE'
             AND state = 'PENDING'
             AND expires_at > ?
           ORDER BY created_at DESC
           LIMIT 1
         )`,
      )
      .run(tenantId, actorId, displayNameOverride, now, userCodeHash, now);
    return Number(res.changes) === 1;
  }

  denyPairingByUserCodeHash(userCodeHash: string, now: number): boolean {
    const res = this.#db
      .prepare(
        `UPDATE pairing_sessions
         SET state = 'DENIED', updated_at = ?
         WHERE pairing_id = (
           SELECT pairing_id FROM pairing_sessions
           WHERE user_code_hash = ?
             AND kind = 'DEVICE_CODE'
             AND state = 'PENDING'
             AND expires_at > ?
           ORDER BY created_at DESC
           LIMIT 1
         )`,
      )
      .run(now, userCodeHash, now);
    return Number(res.changes) === 1;
  }

  incrementPairingAttempt(pairingId: string, now: number): void {
    this.#db
      .prepare(
        `UPDATE pairing_sessions
         SET attempt_count = attempt_count + 1, updated_at = ?
         WHERE pairing_id = ?`,
      )
      .run(now, pairingId);
  }

  consumeApprovedPairing(
    deviceCodeHash: string,
    kind: PairingKind,
    nodeId: string,
    now: number,
  ): PairingSessionRecord | null {
    const res = this.#db
      .prepare(
        `UPDATE pairing_sessions
         SET state = 'CONSUMED', node_id = ?, updated_at = ?
         WHERE device_code_hash = ?
           AND kind = ?
           AND state = 'APPROVED'
           AND expires_at > ?`,
      )
      .run(nodeId, now, deviceCodeHash, kind, now);
    if (Number(res.changes) !== 1) {
      return null;
    }
    return this.findPairingByDeviceCodeHash(deviceCodeHash);
  }

  expireStalePairings(now: number): number {
    const res = this.#db
      .prepare(
        `UPDATE pairing_sessions
         SET state = 'EXPIRED', updated_at = ?
         WHERE state IN ('PENDING', 'APPROVED') AND expires_at <= ?`,
      )
      .run(now, now);
    return Number(res.changes);
  }

  deleteTerminatedPairingsBefore(cutoffMs: number, limit: number): number {
    const res = this.#db
      .prepare(
        `DELETE FROM pairing_sessions
         WHERE pairing_id IN (
           SELECT p.pairing_id FROM pairing_sessions AS p
           LEFT JOIN worker_nodes AS n
             ON n.tenant_id = p.tenant_id AND n.node_id = p.node_id
           WHERE p.updated_at <= ?
             AND (
               p.state IN ('DENIED', 'EXPIRED')
               OR (
                 p.state = 'CONSUMED'
                 AND (n.status IS NULL OR n.status <> 'ACTIVE')
               )
             )
           ORDER BY p.updated_at ASC
           LIMIT ?
         )`,
      )
      .run(cutoffMs, limit);
    return Number(res.changes);
  }

  insertNode(node: WorkerNodeRecord): void {
    this.#db
      .prepare(
        `INSERT INTO worker_nodes (
          tenant_id, node_id, actor_id, display_name, token_hash,
          token_generation, status, online_state, active_connection_id,
          agent_boot_id, host_boot_id, protocol_version, client_version,
          platform, capabilities_json, allowed_roots_json,
          last_heartbeat_at, revoked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.tenantId,
        node.nodeId,
        node.actorId,
        node.displayName,
        node.tokenHash,
        node.tokenGeneration,
        node.status,
        node.onlineState,
        node.activeConnectionId,
        node.agentBootId,
        node.hostBootId,
        node.protocolVersion,
        node.clientVersion,
        node.platform,
        JSON.stringify(node.capabilities),
        JSON.stringify(node.allowedRoots),
        node.lastHeartbeatAt,
        node.revokedAt,
        node.createdAt,
        node.updatedAt,
      );
  }

  findNodeById(tenantId: string, nodeId: string): WorkerNodeRecord | null {
    const row = this.#db
      .prepare('SELECT * FROM worker_nodes WHERE tenant_id = ? AND node_id = ?')
      .get(tenantId, nodeId);
    return row ? mapNodeRow(row) : null;
  }

  findActiveNodeByTokenHash(tokenHash: string): WorkerNodeRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM worker_nodes
         WHERE token_hash = ? AND status = 'ACTIVE'`,
      )
      .get(tokenHash);
    return row ? mapNodeRow(row) : null;
  }

  listNodesByOwner(
    tenantId: string,
    actorId: string,
    includeRevoked: boolean,
  ): WorkerNodeRecord[] {
    const rows = includeRevoked
      ? this.#db
          .prepare(
            `SELECT * FROM worker_nodes
             WHERE tenant_id = ? AND actor_id = ?
             ORDER BY created_at DESC`,
          )
          .all(tenantId, actorId)
      : this.#db
          .prepare(
            `SELECT * FROM worker_nodes
             WHERE tenant_id = ? AND actor_id = ? AND status = 'ACTIVE'
             ORDER BY created_at DESC`,
          )
          .all(tenantId, actorId);
    return rows.map(mapNodeRow);
  }

  countActiveNodesByOwner(tenantId: string, actorId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM worker_nodes
         WHERE tenant_id = ? AND actor_id = ? AND status = 'ACTIVE'`,
      )
      .get(tenantId, actorId);
    return row ? num(row, 'cnt') : 0;
  }

  countActiveNodesByTenant(tenantId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM worker_nodes
         WHERE tenant_id = ? AND status = 'ACTIVE'`,
      )
      .get(tenantId);
    return row ? num(row, 'cnt') : 0;
  }

  isTokenGenerationActive(
    tenantId: string,
    nodeId: string,
    tokenGeneration: number,
  ): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS ok FROM worker_nodes
         WHERE tenant_id = ? AND node_id = ?
           AND status = 'ACTIVE' AND token_generation = ?`,
      )
      .get(tenantId, nodeId, tokenGeneration);
    return row !== undefined;
  }

  recordHeartbeat(update: HeartbeatUpdate): boolean {
    const res = this.#db
      .prepare(
        `UPDATE worker_nodes
         SET online_state = 'ONLINE',
             active_connection_id = ?,
             agent_boot_id = ?,
             host_boot_id = ?,
             protocol_version = ?,
             client_version = ?,
             platform = ?,
             capabilities_json = ?,
             allowed_roots_json = ?,
             last_heartbeat_at = ?,
             updated_at = ?
         WHERE tenant_id = ?
           AND node_id = ?
           AND status = 'ACTIVE'
           AND token_generation = ?`,
      )
      .run(
        update.connectionId,
        update.agentBootId,
        update.hostBootId,
        update.protocolVersion,
        update.clientVersion,
        update.platform,
        JSON.stringify(update.capabilities),
        JSON.stringify(update.allowedRoots),
        update.now,
        update.now,
        update.tenantId,
        update.nodeId,
        update.tokenGeneration,
      );
    return Number(res.changes) === 1;
  }

  markNodeOffline(
    tenantId: string,
    nodeId: string,
    connectionId: string,
    now: number,
  ): void {
    this.#db
      .prepare(
        `UPDATE worker_nodes
         SET online_state = 'OFFLINE', active_connection_id = NULL, updated_at = ?
         WHERE tenant_id = ? AND node_id = ? AND active_connection_id = ?`,
      )
      .run(now, tenantId, nodeId, connectionId);
  }

  markStaleNodesOffline(staleBefore: number, now: number): number {
    const res = this.#db
      .prepare(
        `UPDATE worker_nodes
         SET online_state = 'OFFLINE', active_connection_id = NULL, updated_at = ?
         WHERE online_state = 'ONLINE' AND last_heartbeat_at > 0 AND last_heartbeat_at <= ?`,
      )
      .run(now, staleBefore);
    return Number(res.changes);
  }

  renameNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
    displayName: string,
    now: number,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE worker_nodes
         SET display_name = ?, updated_at = ?
         WHERE tenant_id = ? AND actor_id = ? AND node_id = ? AND status = 'ACTIVE'`,
      )
      .run(displayName, now, tenantId, actorId, nodeId);
    return Number(res.changes) === 1;
  }

  revokeNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
    now: number,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE worker_nodes
         SET status = 'REVOKED',
             online_state = 'OFFLINE',
             active_connection_id = NULL,
             token_generation = token_generation + 1,
             revoked_at = ?,
             updated_at = ?
         WHERE tenant_id = ? AND actor_id = ? AND node_id = ? AND status = 'ACTIVE'`,
      )
      .run(now, now, tenantId, actorId, nodeId);
    return Number(res.changes) === 1;
  }

  rotateNodeToken(
    tenantId: string,
    nodeId: string,
    expectedGeneration: number,
    newTokenHash: string,
    now: number,
  ): number | null {
    const nextGeneration = expectedGeneration + 1;
    const res = this.#db
      .prepare(
        `UPDATE worker_nodes
         SET token_hash = ?,
             token_generation = ?,
             online_state = 'OFFLINE',
             active_connection_id = NULL,
             updated_at = ?
         WHERE tenant_id = ?
           AND node_id = ?
           AND status = 'ACTIVE'
           AND token_generation = ?`,
      )
      .run(
        newTokenHash,
        nextGeneration,
        now,
        tenantId,
        nodeId,
        expectedGeneration,
      );
    return Number(res.changes) === 1 ? nextGeneration : null;
  }

  removedWorkspaceRevision(
    tenantId: string,
    actorId: string,
    workspaceId: string,
  ): number | null {
    const row = this.#db
      .prepare(
        `SELECT registration_revision FROM removed_workspaces
      WHERE tenant_id = ? AND actor_id = ? AND workspace_id = ?`,
      )
      .get(tenantId, actorId, workspaceId);
    return row ? num(row, 'registration_revision') : null;
  }

  removeWorkspace(record: PersonalWorkspaceRecord): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO removed_workspaces
      (tenant_id, workspace_id, actor_id, registration_revision) VALUES (?, ?, ?, ?)`,
      )
      .run(
        record.tenantId,
        record.workspaceId,
        record.actorId,
        record.registrationRevision,
      );
    this.#db
      .prepare(
        `DELETE FROM personal_workspaces WHERE tenant_id = ? AND workspace_id = ?`,
      )
      .run(record.tenantId, record.workspaceId);
  }

  upsertWorkspace(record: PersonalWorkspaceRecord): void {
    this.#db
      .prepare(
        `INSERT INTO personal_workspaces (
          tenant_id, workspace_id, actor_id, node_id,
          canonical_root, virtual_mount_root, alias_path,
          provider_id, physical_key, registration_revision, storage_ref,
          display_name, isolation_class, marker_id, source_workspace_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, workspace_id) DO UPDATE SET
          display_name = excluded.display_name,
          marker_id = excluded.marker_id,
          source_workspace_id = COALESCE(
            personal_workspaces.source_workspace_id,
            excluded.source_workspace_id
          ),
          updated_at = excluded.updated_at`,
      )
      .run(
        record.tenantId,
        record.workspaceId,
        record.actorId,
        record.nodeId,
        record.canonicalRoot,
        record.virtualMountRoot,
        record.aliasPath,
        record.providerId,
        record.physicalKey,
        record.registrationRevision,
        record.storageRef,
        record.displayName,
        record.isolationClass,
        record.markerId,
        record.sourceWorkspaceId ?? null,
        record.createdAt,
        record.updatedAt,
      );
  }

  findWorkspaceById(
    tenantId: string,
    workspaceId: string,
  ): PersonalWorkspaceRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM personal_workspaces
         WHERE tenant_id = ? AND workspace_id = ?`,
      )
      .get(tenantId, workspaceId);
    return row ? mapWorkspaceRow(row) : null;
  }

  findWorkspaceByPhysicalKey(
    tenantId: string,
    physicalKey: string,
  ): PersonalWorkspaceRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM personal_workspaces
         WHERE tenant_id = ? AND physical_key = ?`,
      )
      .get(tenantId, physicalKey);
    return row ? mapWorkspaceRow(row) : null;
  }

  findWorkspaceByCanonicalRoot(
    tenantId: string,
    actorId: string,
    nodeId: string,
    canonicalRoot: string,
  ): PersonalWorkspaceRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM personal_workspaces
         WHERE tenant_id = ? AND actor_id = ? AND node_id = ? AND canonical_root = ?`,
      )
      .get(tenantId, actorId, nodeId, canonicalRoot);
    return row ? mapWorkspaceRow(row) : null;
  }

  listWorkspacesByOwner(
    tenantId: string,
    actorId: string,
  ): PersonalWorkspaceRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM personal_workspaces
         WHERE tenant_id = ? AND actor_id = ?
         ORDER BY created_at DESC`,
      )
      .all(tenantId, actorId);
    return rows.map(mapWorkspaceRow);
  }

  listWorkspacesByNode(
    tenantId: string,
    nodeId: string,
  ): PersonalWorkspaceRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM personal_workspaces
         WHERE tenant_id = ? AND node_id = ?
         ORDER BY created_at DESC`,
      )
      .all(tenantId, nodeId);
    return rows.map(mapWorkspaceRow);
  }

  upsertLease(record: RuntimeLeaseRecord): void {
    const result = this.#db
      .prepare(
        `INSERT INTO runtime_leases (
          files_drain, lease_id, lease_token_hash, lease_epoch, handle,
          runtime_instance_id, runtime_incarnation, provision_request_id,
          identity, tenant_id, actor_id, workspace_id, node_id,
          canonical_root, virtual_mount_root, provider_id, physical_key,
          registration_revision, storage_ref, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(lease_id) DO UPDATE SET
          handle = excluded.handle,
          updated_at = excluded.updated_at
        WHERE runtime_leases.state='RUNNING' AND excluded.state='RUNNING'
          AND (runtime_leases.handle=excluded.handle OR
            (substr(runtime_leases.handle,1,4)<>'str:' AND substr(runtime_leases.handle,1,5)<>'json:'
             AND 'str:'||runtime_leases.handle=excluded.handle))
          AND runtime_leases.tenant_id=excluded.tenant_id
          AND runtime_leases.actor_id=excluded.actor_id AND runtime_leases.workspace_id=excluded.workspace_id
          AND runtime_leases.node_id=excluded.node_id AND runtime_leases.identity IS excluded.identity
          AND runtime_leases.registration_revision=excluded.registration_revision
          AND runtime_leases.storage_ref=excluded.storage_ref AND runtime_leases.provision_request_id=excluded.provision_request_id
          AND runtime_leases.lease_epoch=excluded.lease_epoch AND runtime_leases.lease_token_hash=excluded.lease_token_hash
          AND runtime_leases.runtime_instance_id=excluded.runtime_instance_id
          AND runtime_leases.runtime_incarnation=excluded.runtime_incarnation`,
      )
      .run(
        record.filesDrain ? 1 : 0,
        record.leaseId,
        record.leaseTokenHash,
        record.leaseEpoch,
        record.handle,
        record.runtimeInstanceId,
        record.runtimeIncarnation,
        record.provisionRequestId,
        record.identity,
        record.tenantId,
        record.actorId,
        record.workspaceId,
        record.nodeId,
        record.canonicalRoot,
        record.virtualMountRoot,
        record.providerId,
        record.physicalKey,
        record.registrationRevision,
        record.storageRef,
        record.state,
        record.createdAt,
        record.updatedAt,
      );
    if (result.changes !== 1)
      throw new GatewayError(
        409,
        'lease_conflict',
        'The original lease changed during provision.',
      );
  }

  findLeaseById(leaseId: string): RuntimeLeaseRecord | null {
    const row = this.#db
      .prepare('SELECT * FROM runtime_leases WHERE lease_id = ?')
      .get(leaseId);
    return row ? mapLeaseRow(row) : null;
  }

  findLeaseByHandle(handle: string): RuntimeLeaseRecord | null {
    const row = this.#db
      .prepare('SELECT * FROM runtime_leases WHERE handle = ?')
      .get(handle);
    return row ? mapLeaseRow(row) : null;
  }

  findLeaseByProvisionRequestId(
    provisionRequestId: string,
  ): RuntimeLeaseRecord | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM runtime_leases
         WHERE provision_request_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(provisionRequestId);
    return row ? mapLeaseRow(row) : null;
  }

  hasRunningLeaseForWorkspace(tenantId: string, workspaceId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS ok FROM runtime_leases
         WHERE tenant_id = ? AND workspace_id = ? AND state = 'RUNNING'
         LIMIT 1`,
      )
      .get(tenantId, workspaceId);
    return row !== undefined;
  }

  confirmedDrain(leaseId: string): string | null {
    const row = this.#db
      .prepare('SELECT response FROM confirmed_drains WHERE lease_id=?')
      .get(leaseId);
    return row ? str(row, 'response') : null;
  }

  stopIfCurrent(
    lease: RuntimeLeaseRecord,
    now: number,
    response?: string,
  ): boolean {
    return this.runInTransaction(() => {
      const updated = this.#db
        .prepare(
          `UPDATE runtime_leases SET state='STOPPED',updated_at=?
        WHERE lease_id=? AND state='RUNNING' AND lease_epoch=? AND runtime_instance_id=?
        AND runtime_incarnation=? AND lease_token_hash=? AND registration_revision=?
        AND tenant_id=? AND actor_id=? AND workspace_id=? AND node_id=? AND identity IS ?
        AND storage_ref=? AND provision_request_id=? AND files_drain=?`,
        )
        .run(
          now,
          lease.leaseId,
          lease.leaseEpoch,
          lease.runtimeInstanceId,
          lease.runtimeIncarnation,
          lease.leaseTokenHash,
          lease.registrationRevision,
          lease.tenantId,
          lease.actorId,
          lease.workspaceId,
          lease.nodeId,
          lease.identity,
          lease.storageRef,
          lease.provisionRequestId,
          lease.filesDrain ? 1 : 0,
        );
      if (updated.changes !== 1) return false;
      if (response !== undefined)
        this.#db
          .prepare(
            'INSERT INTO confirmed_drains (lease_id,response) VALUES (?,?)',
          )
          .run(lease.leaseId, response);
      return true;
    });
  }

  updateLeaseState(
    leaseId: string,
    state: RuntimeLeaseState,
    now: number,
  ): void {
    this.#db
      .prepare(
        'UPDATE runtime_leases SET state = ?, updated_at = ? WHERE lease_id = ?',
      )
      .run(state, now, leaseId);
  }
}
