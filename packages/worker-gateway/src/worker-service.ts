/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEVICE_TOKEN_PREFIX,
  computeExternalStorageRef,
  computePhysicalKey,
  constantTimeEquals,
  deriveWorkspaceId,
  newDeviceCode,
  newDeviceToken,
  newEnrollmentToken,
  newNodeId,
  newPairingId,
  newRequestId,
  newUserCode,
  normalizeUserCode,
  sha256Hex,
} from './crypto-utils.js';
import { GatewayError } from './errors.js';
import {
  clampWorkerErrorStatus,
  isValidWorkerSuccessStatus,
} from './http-utils.js';
import type { JavaWorkspaceRegistrationClient } from './java-workspace-client.js';
import {
  buildVirtualMountRoot,
  hasControlChars,
  isValidCanonicalHostPath,
} from './path-mapping.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import type { GatewayStore } from './store.js';
import type {
  AuthenticatedWorkerNode,
  DirectoryListResult,
  DirectoryProbeResult,
  PersonalWorkspaceRecord,
  PublicWorkerNode,
  WorkerNodeRecord,
  WorkerResourceSnapshot,
  WorkspaceIsolationClass,
} from './types.js';
import { directorySpace, sanitizeResources } from './worker-resources.js';
import {
  executeWorkspaceWorktree,
  type WorktreeReq,
} from './worker-worktree.js';

const MAX_DISPLAY_NAME_LENGTH = 128;
const MAX_CONNECTION_ID_LENGTH = 64;
const DEFAULT_PAIRING_TTL_MS = 10 * 60_000;
const DEFAULT_ENROLLMENT_TOKEN_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_PENDING_PAIRINGS = 1_000;
const DEFAULT_MAX_PAIRING_ATTEMPTS = 240;
const DEFAULT_PAIRING_POLL_INTERVAL_SECONDS = 3;
export const DEFAULT_OFFLINE_GRACE_MS = 45_000;
const DEFAULT_PAIRING_RETENTION_MS = 60 * 60_000;
const DEFAULT_MAX_NODES_PER_ACTOR = 20;
const DEFAULT_MAX_NODES_PER_TENANT = 500;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const MAX_DIRECTORY_LIST_ENTRIES = 256;
const MAX_DIRECTORY_ENTRY_NAME_LENGTH = 255;

export interface WorkerServiceOptions {
  readonly store: GatewayStore;
  readonly relay: RelayCoordinator;
  readonly hasActiveStream?: (tenantId: string, nodeId: string) => boolean;
  readonly javaClient?: JavaWorkspaceRegistrationClient;
  readonly providerId?: string;
  readonly allowAnonymousDevicePairing?: boolean;
  readonly minProtocolVersion?: number;
  readonly minClientVersion?: string;
  readonly pairingTtlMs?: number;
  readonly enrollmentTokenTtlMs?: number;
  readonly maxPendingPairings?: number;
  readonly maxPairingAttempts?: number;
  readonly maxNodesPerActor?: number;
  readonly maxNodesPerTenant?: number;
  readonly offlineGraceMs?: number;
  readonly controlTimeoutMs?: number;
  readonly now?: () => number;
}

export type RevocationListener = (tenantId: string, nodeId: string) => void;

export interface PairingStartResult {
  readonly pairingId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationPath: string;
  readonly pollIntervalSeconds: number;
  readonly expiresAt: number;
}

export interface PairingPollResult {
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly nodeId?: string;
  readonly deviceToken?: string;
  readonly displayName: string;
  readonly expiresAt: number;
}

export interface EnrollmentTokenResult {
  readonly pairingId: string;
  readonly enrollmentToken: string;
  readonly displayName: string;
  readonly expiresAt: number;
}

export interface EnrollResult {
  readonly nodeId: string;
  readonly deviceToken: string;
  readonly displayName: string;
}

export function toPublicWorkerNode(
  node: WorkerNodeRecord,
  isOnline: boolean,
  resources?: WorkerResourceSnapshot,
): PublicWorkerNode {
  return {
    ...(resources && { resources }),
    nodeId: node.nodeId,
    displayName: node.displayName,
    status: node.status,
    onlineState: isOnline ? 'ONLINE' : 'OFFLINE',
    online: isOnline,
    tokenGeneration: node.tokenGeneration,
    protocolVersion: node.protocolVersion,
    clientVersion: node.clientVersion,
    platform: node.platform,
    capabilities: node.capabilities,
    allowedRoots: node.allowedRoots,
    lastHeartbeatAt: node.lastHeartbeatAt,
    revokedAt: node.revokedAt,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

export class WorkerService {
  readonly #store: GatewayStore;
  readonly #relay: RelayCoordinator;
  readonly #hasActiveStream: (tenantId: string, nodeId: string) => boolean;
  readonly #javaClient?: JavaWorkspaceRegistrationClient;
  readonly #providerId: string;
  readonly #allowAnonymousDevicePairing: boolean;
  readonly #minProtocolVersion: number;
  readonly #minClientVersion?: string;
  readonly #pairingTtlMs: number;
  readonly #enrollmentTokenTtlMs: number;
  readonly #maxPendingPairings: number;
  readonly #maxPairingAttempts: number;
  readonly #maxNodesPerActor: number;
  readonly #maxNodesPerTenant: number;
  readonly #offlineGraceMs: number;
  readonly #controlTimeoutMs: number;
  readonly #now: () => number;
  readonly #resources = new Map<string, WorkerResourceSnapshot>();
  readonly #revocationListeners = new Set<RevocationListener>();
  readonly #syncedNodeShellCapability = new Map<string, boolean>();
  readonly #activeNodeCapabilitySync = new Map<string, Promise<boolean>>();
  readonly #bindingsChanged = new Set<string>();

  constructor(options: WorkerServiceOptions) {
    this.#store = options.store;
    this.#relay = options.relay;
    this.#hasActiveStream = options.hasActiveStream ?? (() => false);
    this.#javaClient = options.javaClient;
    this.#providerId = options.providerId?.trim() || 'worker-gateway';
    this.#allowAnonymousDevicePairing =
      options.allowAnonymousDevicePairing ?? true;
    this.#minProtocolVersion = Math.max(1, options.minProtocolVersion ?? 1);
    this.#minClientVersion = options.minClientVersion?.trim() || undefined;
    this.#pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
    this.#enrollmentTokenTtlMs =
      options.enrollmentTokenTtlMs ?? DEFAULT_ENROLLMENT_TOKEN_TTL_MS;
    this.#maxPendingPairings =
      options.maxPendingPairings ?? DEFAULT_MAX_PENDING_PAIRINGS;
    this.#maxPairingAttempts =
      options.maxPairingAttempts ?? DEFAULT_MAX_PAIRING_ATTEMPTS;
    this.#maxNodesPerActor =
      options.maxNodesPerActor ?? DEFAULT_MAX_NODES_PER_ACTOR;
    this.#maxNodesPerTenant =
      options.maxNodesPerTenant ?? DEFAULT_MAX_NODES_PER_TENANT;
    this.#offlineGraceMs = options.offlineGraceMs ?? DEFAULT_OFFLINE_GRACE_MS;
    this.#controlTimeoutMs =
      options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  get providerId(): string {
    return this.#providerId;
  }

  onRevoked(listener: RevocationListener): () => void {
    this.#revocationListeners.add(listener);
    return () => {
      this.#revocationListeners.delete(listener);
    };
  }

  startPairing(params: {
    displayName?: string;
    platform?: string;
    clientVersion?: string;
    protocolVersion?: number;
  }): PairingStartResult {
    if (!this.#allowAnonymousDevicePairing) {
      throw new GatewayError(
        403,
        'personal_worker_device_pairing_disabled',
        'Anonymous device pairing is disabled on this gateway; use an enrollment token.',
      );
    }
    const protocolVersion = params.protocolVersion ?? 1;
    this.#requireProtocolSupported(protocolVersion);
    this.#requireClientVersionSupported(params.clientVersion);

    const now = this.#now();
    const cleanName = sanitizeDisplayName(params.displayName, params.platform);
    const cleanPlatform = sanitizeShort(params.platform, 32);
    const cleanVersion = sanitizeShort(params.clientVersion, 64);
    const expiresAt = now + this.#pairingTtlMs;
    const pairingId = newPairingId();
    const deviceCode = newDeviceCode();
    const userCode = newUserCode();

    this.#store.runInTransaction(() => {
      this.#store.expireStalePairings(now);
      if (
        this.#store.countActivePendingPairings(now) >= this.#maxPendingPairings
      ) {
        throw new GatewayError(
          429,
          'personal_worker_pairing_rate_limited',
          'Too many pending personal worker pairing sessions; retry later.',
        );
      }

      this.#store.insertPairing({
        pairingId,
        kind: 'DEVICE_CODE',
        deviceCodeHash: sha256Hex(deviceCode),
        userCodeHash: sha256Hex(normalizeUserCode(userCode)),
        tenantId: null,
        actorId: null,
        displayName: cleanName,
        platform: cleanPlatform,
        clientVersion: cleanVersion,
        protocolVersion,
        state: 'PENDING',
        nodeId: null,
        attemptCount: 0,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      });
    });

    return {
      pairingId,
      deviceCode,
      userCode,
      verificationPath: `/personal-workers/pair?code=${userCode}`,
      pollIntervalSeconds: DEFAULT_PAIRING_POLL_INTERVAL_SECONDS,
      expiresAt,
    };
  }

  approvePairing(
    tenantId: string,
    actorId: string,
    userCode: string,
    displayNameOverride?: string,
  ): { pairingId: string; displayName: string; status: string } {
    requireActor(tenantId, actorId);
    this.#enforceQuotas(tenantId, actorId);
    const normalized = normalizeUserCode(userCode);
    if (normalized.length !== 8) {
      throw new GatewayError(
        400,
        'invalid_pairing_code',
        'Pairing code must contain 8 characters.',
      );
    }
    const cleanOverride =
      displayNameOverride && displayNameOverride.trim().length > 0
        ? sanitizeDisplayName(displayNameOverride, '')
        : null;
    const userCodeHash = sha256Hex(normalized);
    const now = this.#now();
    const pending = this.#store.findPendingPairingByUserCodeHash(userCodeHash);
    if (!pending || pending.expiresAt <= now) {
      throw new GatewayError(
        404,
        'personal_worker_pairing_not_found',
        'Pairing code was not found or has expired.',
      );
    }
    const approved = this.#store.approvePairingByUserCodeHash(
      userCodeHash,
      tenantId,
      actorId,
      cleanOverride,
      now,
    );
    if (!approved) {
      throw new GatewayError(
        409,
        'personal_worker_pairing_conflict',
        'Pairing code could not be approved because its state changed.',
      );
    }
    const updated = this.#store.findPairingByDeviceCodeHash(
      pending.deviceCodeHash,
    );
    return {
      pairingId: updated?.pairingId ?? pending.pairingId,
      displayName: updated?.displayName ?? cleanOverride ?? pending.displayName,
      status: 'approved',
    };
  }

  denyPairing(tenantId: string, actorId: string, userCode: string): void {
    requireActor(tenantId, actorId);
    const normalized = normalizeUserCode(userCode);
    if (normalized.length !== 8) {
      throw new GatewayError(
        400,
        'invalid_pairing_code',
        'Pairing code must contain 8 characters.',
      );
    }
    const denied = this.#store.denyPairingByUserCodeHash(
      sha256Hex(normalized),
      this.#now(),
    );
    if (!denied) {
      throw new GatewayError(
        404,
        'personal_worker_pairing_not_found',
        'Pairing code was not found or is no longer pending.',
      );
    }
  }

  pollPairing(deviceCode: string): PairingPollResult {
    if (!deviceCode || deviceCode.trim().length === 0) {
      throw new GatewayError(400, 'invalid_request', 'deviceCode is required.');
    }
    const deviceCodeHash = sha256Hex(deviceCode.trim());
    const session = this.#store.findPairingByDeviceCodeHash(deviceCodeHash);
    if (!session || session.kind !== 'DEVICE_CODE') {
      throw new GatewayError(
        404,
        'personal_worker_pairing_not_found',
        'Pairing session was not found.',
      );
    }
    const now = this.#now();
    if (session.state === 'CONSUMED') {
      throw new GatewayError(
        409,
        'personal_worker_pairing_consumed',
        'Pairing session has already been consumed.',
      );
    }
    if (session.attemptCount >= this.#maxPairingAttempts) {
      throw new GatewayError(
        429,
        'personal_worker_pairing_rate_limited',
        'Pairing poll attempt budget exceeded.',
      );
    }
    this.#store.incrementPairingAttempt(session.pairingId, now);

    if (session.state === 'DENIED') {
      return {
        status: 'denied',
        displayName: session.displayName,
        expiresAt: session.expiresAt,
      };
    }
    if (session.state === 'EXPIRED' || session.expiresAt <= now) {
      return {
        status: 'expired',
        displayName: session.displayName,
        expiresAt: session.expiresAt,
      };
    }
    if (session.state === 'PENDING') {
      return {
        status: 'pending',
        displayName: session.displayName,
        expiresAt: session.expiresAt,
      };
    }

    if (!session.tenantId || !session.actorId) {
      throw new GatewayError(
        409,
        'personal_worker_pairing_conflict',
        'Pairing session is missing owner metadata.',
      );
    }
    const nodeId = newNodeId();
    const deviceToken = newDeviceToken(nodeId);
    const consumed = this.#store.runInTransaction(() => {
      const current = this.#store.findPairingByDeviceCodeHash(deviceCodeHash);
      if (
        !current ||
        current.kind !== 'DEVICE_CODE' ||
        current.state !== 'APPROVED' ||
        current.expiresAt <= now ||
        !current.tenantId ||
        !current.actorId
      ) {
        throw new GatewayError(
          409,
          'personal_worker_pairing_consumed',
          'Pairing session is no longer available to claim.',
        );
      }
      this.#enforceQuotas(current.tenantId, current.actorId);
      const claimed = this.#store.consumeApprovedPairing(
        deviceCodeHash,
        'DEVICE_CODE',
        nodeId,
        now,
      );
      if (!claimed || !claimed.tenantId || !claimed.actorId) {
        throw new GatewayError(
          409,
          'personal_worker_pairing_consumed',
          'Pairing session is no longer available to claim.',
        );
      }
      this.#store.insertNode({
        tenantId: claimed.tenantId,
        actorId: claimed.actorId,
        nodeId,
        displayName: claimed.displayName,
        tokenHash: sha256Hex(deviceToken),
        tokenGeneration: 1,
        status: 'ACTIVE',
        onlineState: 'OFFLINE',
        activeConnectionId: null,
        agentBootId: null,
        hostBootId: null,
        protocolVersion: claimed.protocolVersion,
        clientVersion: claimed.clientVersion,
        platform: claimed.platform,
        capabilities: [],
        allowedRoots: [],
        lastHeartbeatAt: 0,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return claimed;
    });

    return {
      status: 'approved',
      nodeId,
      deviceToken,
      displayName: consumed.displayName,
      expiresAt: consumed.expiresAt,
    };
  }

  createEnrollmentToken(
    tenantId: string,
    actorId: string,
    displayName?: string,
  ): EnrollmentTokenResult {
    requireActor(tenantId, actorId);
    this.#enforceQuotas(tenantId, actorId);
    const now = this.#now();
    const expiresAt = now + this.#enrollmentTokenTtlMs;
    const pairingId = newPairingId();
    const token = newEnrollmentToken();
    const cleanName =
      displayName && displayName.trim().length > 0
        ? sanitizeDisplayName(displayName, '')
        : '';

    this.#store.insertPairing({
      pairingId,
      kind: 'ENROLLMENT_TOKEN',
      deviceCodeHash: sha256Hex(token),
      userCodeHash: null,
      tenantId,
      actorId,
      displayName: cleanName,
      platform: '',
      clientVersion: '',
      protocolVersion: 1,
      state: 'APPROVED',
      nodeId: null,
      attemptCount: 0,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    return {
      pairingId,
      enrollmentToken: token,
      displayName: cleanName,
      expiresAt,
    };
  }

  enrollWithToken(params: {
    enrollmentToken: string;
    displayName?: string;
    platform?: string;
    clientVersion?: string;
    protocolVersion?: number;
  }): EnrollResult {
    if (!params.enrollmentToken || params.enrollmentToken.trim().length === 0) {
      throw new GatewayError(
        400,
        'invalid_request',
        'enrollmentToken is required.',
      );
    }
    const protocolVersion = params.protocolVersion ?? 1;
    this.#requireProtocolSupported(protocolVersion);
    this.#requireClientVersionSupported(params.clientVersion);

    const tokenHash = sha256Hex(params.enrollmentToken.trim());
    const now = this.#now();
    const nodeId = newNodeId();
    const deviceToken = newDeviceToken(nodeId);

    const resolvedName = this.#store.runInTransaction(() => {
      const candidate = this.#store.findPairingByDeviceCodeHash(tokenHash);
      if (
        !candidate ||
        candidate.kind !== 'ENROLLMENT_TOKEN' ||
        candidate.state !== 'APPROVED' ||
        candidate.expiresAt <= now ||
        !candidate.tenantId ||
        !candidate.actorId
      ) {
        throw new GatewayError(
          401,
          'invalid_enrollment_token',
          'Enrollment token is invalid, expired, or already used.',
        );
      }

      this.#enforceQuotas(candidate.tenantId, candidate.actorId);
      const consumed = this.#store.consumeApprovedPairing(
        tokenHash,
        'ENROLLMENT_TOKEN',
        nodeId,
        now,
      );
      if (!consumed || !consumed.tenantId || !consumed.actorId) {
        throw new GatewayError(
          401,
          'invalid_enrollment_token',
          'Enrollment token has already been used.',
        );
      }

      const name =
        consumed.displayName.length > 0
          ? consumed.displayName
          : sanitizeDisplayName(params.displayName, params.platform);
      this.#store.insertNode({
        tenantId: consumed.tenantId,
        actorId: consumed.actorId,
        nodeId,
        displayName: name,
        tokenHash: sha256Hex(deviceToken),
        tokenGeneration: 1,
        status: 'ACTIVE',
        onlineState: 'OFFLINE',
        activeConnectionId: null,
        agentBootId: null,
        hostBootId: null,
        protocolVersion,
        clientVersion: sanitizeShort(params.clientVersion, 64),
        platform: sanitizeShort(params.platform, 32),
        capabilities: [],
        allowedRoots: [],
        lastHeartbeatAt: 0,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return name;
    });

    return {
      nodeId,
      deviceToken,
      displayName: resolvedName,
    };
  }

  authenticateBearerToken(
    rawToken: string | null,
  ): AuthenticatedWorkerNode | null {
    if (!rawToken) {
      return null;
    }
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith(DEVICE_TOKEN_PREFIX)) {
      return null;
    }
    const hash = sha256Hex(trimmed);
    const node = this.#store.findActiveNodeByTokenHash(hash);
    if (!node || node.status !== 'ACTIVE') {
      return null;
    }
    if (!constantTimeEquals(hash, node.tokenHash)) {
      return null;
    }
    return {
      tenantId: node.tenantId,
      actorId: node.actorId,
      nodeId: node.nodeId,
      tokenGeneration: node.tokenGeneration,
    };
  }

  isActiveTokenGeneration(
    tenantId: string,
    nodeId: string,
    tokenGeneration: number,
  ): boolean {
    return this.#store.isTokenGenerationActive(
      tenantId,
      nodeId,
      tokenGeneration,
    );
  }

  isNodeOnline(node: WorkerNodeRecord, hasActiveStream: boolean): boolean {
    if (node.status !== 'ACTIVE' || node.lastHeartbeatAt <= 0) {
      return false;
    }
    if (this.#now() - node.lastHeartbeatAt > this.#offlineGraceMs) {
      return false;
    }
    return hasActiveStream || node.onlineState === 'ONLINE';
  }

  getResources(node: WorkerNodeRecord): WorkerResourceSnapshot | undefined {
    return node.status === 'ACTIVE'
      ? this.#resources.get(`${node.tenantId}\0${node.nodeId}`)
      : undefined;
  }

  recordHeartbeat(
    worker: AuthenticatedWorkerNode,
    command: {
      resources?: unknown;
      connectionId: string;
      agentBootId?: string;
      hostBootId?: string;
      protocolVersion?: number;
      clientVersion?: string;
      platform?: string;
      capabilities?: readonly string[];
      allowedRoots?: readonly string[];
    },
  ): WorkerNodeRecord {
    const protocolVersion = command.protocolVersion ?? 1;
    this.#requireProtocolSupported(protocolVersion);
    this.#requireClientVersionSupported(command.clientVersion);
    const connectionId = command.connectionId.trim();
    if (
      connectionId.length === 0 ||
      connectionId.length > MAX_CONNECTION_ID_LENGTH
    ) {
      throw new GatewayError(
        400,
        'invalid_connection_id',
        'Worker connectionId must be 1..64 characters.',
      );
    }
    const now = this.#now();
    const updated = this.#store.recordHeartbeat({
      tenantId: worker.tenantId,
      nodeId: worker.nodeId,
      tokenGeneration: worker.tokenGeneration,
      connectionId,
      agentBootId: sanitizeShort(command.agentBootId, 64),
      hostBootId: sanitizeShort(command.hostBootId, 128),
      protocolVersion,
      clientVersion: sanitizeShort(command.clientVersion, 64),
      platform: sanitizeShort(command.platform, 32),
      capabilities: sanitizeStringList(command.capabilities, 64, 64),
      allowedRoots: sanitizeStringList(command.allowedRoots, 128, 1024),
      now,
    });
    if (!updated) {
      throw new GatewayError(
        401,
        'worker_token_revoked',
        'Worker credential is no longer active.',
      );
    }
    const node = this.#store.findNodeById(worker.tenantId, worker.nodeId);
    if (!node) {
      throw new GatewayError(
        401,
        'worker_token_revoked',
        'Worker credential is no longer active.',
      );
    }
    const key = `${node.tenantId}\0${node.nodeId}`;
    const resources = sanitizeResources(
      command.resources,
      node.allowedRoots.length,
      now,
    );
    if (resources) this.#resources.set(key, resources);
    else this.#resources.delete(key);
    void this.#scheduleNodeShellCapabilitySync(
      node.tenantId,
      node.nodeId,
    ).catch(() => {});
    return node;
  }

  /**
   * Reconciles Java external storage `foregroundShellSupported` for all
   * bound workspaces on a node to match its latest reported `fg-shell/1`
   * capability. Uses a bounded single-flight runner + per-node dirty flag so
   * burst heartbeats coalesce and shutdown after `store.close()` never emits
   * an unhandled rejection. Driven by recordHeartbeat and bind confirmation.
   */
  #scheduleNodeShellCapabilitySync(
    tenantId: string,
    nodeId: string,
  ): Promise<boolean> {
    const updater = this.#javaClient?.updateExternalStorageCapabilities;
    if (!updater) return Promise.resolve(true);

    const key = `${tenantId}\0${nodeId}`;
    const active = this.#activeNodeCapabilitySync.get(key);
    if (active) return active;

    const sync = Promise.resolve().then(async () => {
      try {
        for (;;) {
          const node = this.#store.findNodeById(tenantId, nodeId);
          if (!node || node.status === 'REVOKED') {
            this.#syncedNodeShellCapability.delete(key);
            return false;
          }
          const desired = node.capabilities.includes('fg-shell/1');
          if (this.#syncedNodeShellCapability.get(key) === desired) return true;

          this.#bindingsChanged.delete(key);
          this.#syncedNodeShellCapability.delete(key);
          let missing = false;
          let failed = false;
          for (const ws of this.#store.listWorkspacesByNode(tenantId, nodeId)) {
            try {
              await updater.call(this.#javaClient, {
                tenantId,
                providerId: this.#providerId,
                tenantWorkspaceId: ws.workspaceId,
                foregroundShellSupported: desired,
                requestId: newRequestId(),
              });
            } catch (error) {
              // Serve can backfill a missing registration after bind. Retry
              // on the next heartbeat without spinning or caching success.
              if (error instanceof GatewayError && error.status === 404) {
                missing = true;
              } else {
                failed = true;
              }
            }
          }
          const latest = this.#store.findNodeById(tenantId, nodeId);
          if (!latest || latest.status === 'REVOKED' || failed) return false;
          if (
            this.#bindingsChanged.has(key) ||
            latest.capabilities.includes('fg-shell/1') !== desired
          ) {
            continue;
          }
          if (!missing) this.#syncedNodeShellCapability.set(key, desired);
          return true;
        }
      } catch {
        // Store may already be closed during gateway shutdown.
        this.#syncedNodeShellCapability.delete(key);
        return false;
      } finally {
        this.#bindingsChanged.delete(key);
        this.#activeNodeCapabilitySync.delete(key);
      }
    });
    this.#activeNodeCapabilitySync.set(key, sync);
    return sync;
  }

  markConnectionOffline(
    tenantId: string,
    nodeId: string,
    connectionId: string,
  ): void {
    this.#store.markNodeOffline(tenantId, nodeId, connectionId, this.#now());
  }

  getPairingNode(
    tenantId: string,
    actorId: string,
    pairingId: string,
  ): WorkerNodeRecord | null {
    requireActor(tenantId, actorId);
    const pairing = this.#store.findOwnedPairing(tenantId, actorId, pairingId);
    if (pairing?.state === 'APPROVED' && pairing.expiresAt > this.#now()) {
      return null;
    }
    if (pairing?.state === 'CONSUMED' && pairing.nodeId) {
      const node = this.#store.findNodeById(tenantId, pairing.nodeId);
      if (node && node.actorId === actorId && node.status === 'ACTIVE') {
        return node;
      }
    }
    throw new GatewayError(
      404,
      'personal_worker_pairing_not_found',
      'Pairing session was not found.',
    );
  }

  listNodes(
    tenantId: string,
    actorId: string,
    includeRevoked: boolean,
  ): WorkerNodeRecord[] {
    requireActor(tenantId, actorId);
    return this.#store.listNodesByOwner(tenantId, actorId, includeRevoked);
  }

  requireOwnedNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
  ): WorkerNodeRecord {
    requireActor(tenantId, actorId);
    const node = this.#store.findNodeById(tenantId, nodeId);
    // Fold cross-actor and cross-tenant lookups to 404 to avoid existence leaks.
    if (!node || node.actorId !== actorId) {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal worker device was not found.',
      );
    }
    return node;
  }

  renameNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
    displayName: string,
  ): WorkerNodeRecord {
    const existing = this.requireOwnedNode(tenantId, actorId, nodeId);
    if (existing.status !== 'ACTIVE') {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal worker device was not found.',
      );
    }
    const cleanName = sanitizeDisplayName(displayName, existing.platform);
    const updated = this.#store.renameNode(
      tenantId,
      actorId,
      nodeId,
      cleanName,
      this.#now(),
    );
    if (!updated) {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal worker device was not found.',
      );
    }
    return this.#store.findNodeById(tenantId, nodeId)!;
  }

  revokeNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
  ): WorkerNodeRecord {
    const existing = this.requireOwnedNode(tenantId, actorId, nodeId);
    if (existing.status === 'ACTIVE') {
      this.#store.revokeNode(tenantId, actorId, nodeId, this.#now());
      this.#notifyRevoked(tenantId, nodeId);
    }
    return this.#store.findNodeById(tenantId, nodeId)!;
  }

  rotateTokenByWorker(worker: AuthenticatedWorkerNode): {
    nodeId: string;
    deviceToken: string;
    tokenGeneration: number;
  } {
    const newToken = newDeviceToken(worker.nodeId);
    const nextGen = this.#store.rotateNodeToken(
      worker.tenantId,
      worker.nodeId,
      worker.tokenGeneration,
      sha256Hex(newToken),
      this.#now(),
    );
    if (nextGen === null) {
      throw new GatewayError(
        401,
        'worker_token_revoked',
        'Worker credential is no longer active.',
      );
    }
    this.#notifyRevoked(worker.tenantId, worker.nodeId);
    return {
      nodeId: worker.nodeId,
      deviceToken: newToken,
      tokenGeneration: nextGen,
    };
  }

  rotateTokenByOwner(
    tenantId: string,
    actorId: string,
    nodeId: string,
  ): { nodeId: string; deviceToken: string; tokenGeneration: number } {
    const existing = this.requireOwnedNode(tenantId, actorId, nodeId);
    if (existing.status !== 'ACTIVE') {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal worker device was not found.',
      );
    }
    const newToken = newDeviceToken(existing.nodeId);
    const nextGen = this.#store.rotateNodeToken(
      existing.tenantId,
      existing.nodeId,
      existing.tokenGeneration,
      sha256Hex(newToken),
      this.#now(),
    );
    if (nextGen === null) {
      throw new GatewayError(
        409,
        'personal_worker_conflict',
        'Worker token generation changed concurrently; retry rotation.',
      );
    }
    this.#notifyRevoked(existing.tenantId, existing.nodeId);
    return {
      nodeId: existing.nodeId,
      deviceToken: newToken,
      tokenGeneration: nextGen,
    };
  }

  #requireOwnedActiveNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
  ): WorkerNodeRecord {
    const node = this.requireOwnedNode(tenantId, actorId, nodeId);
    if (node.status !== 'ACTIVE') {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal worker device was not found.',
      );
    }
    return node;
  }

  #requireOnlineNode(
    tenantId: string,
    actorId: string,
    nodeId: string,
  ): WorkerNodeRecord {
    const node = this.#requireOwnedActiveNode(tenantId, actorId, nodeId);
    if (
      !this.isNodeOnline(
        node,
        this.#hasActiveStream(node.tenantId, node.nodeId),
      )
    ) {
      throw new GatewayError(
        503,
        'personal_worker_offline',
        'Personal worker device is currently offline.',
      );
    }
    return node;
  }

  async probeDirectory(
    tenantId: string,
    actorId: string,
    nodeId: string,
    targetPath: string,
  ): Promise<DirectoryProbeResult> {
    const node = this.#requireOnlineNode(tenantId, actorId, nodeId);
    const cleanPath = requireFilesystemPath(targetPath);
    const reply = await this.#relay.send(tenantId, node.nodeId, {
      kind: 'PROBE_DIR',
      method: 'POST',
      path: '/probe-directory',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: cleanPath }),
      timeoutMs: this.#controlTimeoutMs,
    });
    if (!isValidWorkerSuccessStatus(reply.status)) {
      throw new GatewayError(
        clampWorkerErrorStatus(reply.status, 502),
        reply.errorCode ?? 'personal_worker_probe_failed',
        'Personal worker failed to probe directory.',
      );
    }
    const body = parseWorkerJsonObject(reply.body);
    return {
      exists: body['exists'] === true,
      isDirectory: body['isDirectory'] === true,
      allowed: body['allowed'] === true,
      ...(typeof body['canonicalPath'] === 'string'
        ? { canonicalPath: body['canonicalPath'] }
        : {}),
      ...directorySpace(body),
      ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
    };
  }

  async listDirectory(
    tenantId: string,
    actorId: string,
    nodeId: string,
    targetPath: string,
  ): Promise<DirectoryListResult> {
    const node = this.#requireOnlineNode(tenantId, actorId, nodeId);
    if (
      node.capabilities.length > 0 &&
      !node.capabilities.includes('files/list-dir/1')
    ) {
      throw new GatewayError(
        501,
        'personal_worker_list_directory_unsupported',
        'Personal worker does not support directory listing.',
      );
    }
    const cleanPath = requireListDirectoryPath(targetPath);
    const reply = await this.#relay.send(tenantId, node.nodeId, {
      kind: 'LIST_DIR',
      method: 'POST',
      path: '/list-directory',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: cleanPath }),
      timeoutMs: this.#controlTimeoutMs,
    });
    if (!isValidWorkerSuccessStatus(reply.status)) {
      const unsupported =
        reply.status === 404 || reply.status === 405 || reply.status === 501;
      throw new GatewayError(
        clampWorkerErrorStatus(reply.status, 502),
        unsupported
          ? 'personal_worker_list_directory_unsupported'
          : (reply.errorCode ?? 'personal_worker_list_directory_failed'),
        unsupported
          ? 'Personal worker does not support directory listing.'
          : 'Personal worker failed to list directory.',
      );
    }
    const body = parseWorkerJsonObject(reply.body);
    if (
      typeof body['exists'] !== 'boolean' ||
      typeof body['isDirectory'] !== 'boolean' ||
      typeof body['allowed'] !== 'boolean'
    ) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid directory listing response.',
      );
    }
    const canonicalPath =
      typeof body['canonicalPath'] === 'string' ? body['canonicalPath'] : '';
    if (
      (body['allowed'] || canonicalPath.length > 0) &&
      !isValidCanonicalHostPath(canonicalPath)
    ) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid canonical directory path.',
      );
    }
    const rawDirectories = body['directories'];
    if (
      !Array.isArray(rawDirectories) ||
      typeof body['truncated'] !== 'boolean'
    ) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid directory listing response.',
      );
    }
    if (rawDirectories.length > MAX_DIRECTORY_LIST_ENTRIES) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned too many directory entries.',
      );
    }
    const directories = rawDirectories.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new GatewayError(
          502,
          'personal_worker_invalid_response',
          'Personal worker returned an invalid directory entry.',
        );
      }
      const name = (entry as Record<string, unknown>)['name'];
      const childPath = (entry as Record<string, unknown>)['canonicalPath'];
      if (
        typeof name !== 'string' ||
        name.length === 0 ||
        name.length > MAX_DIRECTORY_ENTRY_NAME_LENGTH ||
        name === '.' ||
        name === '..' ||
        name.includes('/') ||
        name.includes('\\') ||
        hasControlChars(name) ||
        typeof childPath !== 'string' ||
        !isValidCanonicalHostPath(childPath)
      ) {
        throw new GatewayError(
          502,
          'personal_worker_invalid_response',
          'Personal worker returned an invalid directory entry.',
        );
      }
      return { name, canonicalPath: childPath };
    });
    if (body['allowed'] && (!body['exists'] || !body['isDirectory'])) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid directory listing response.',
      );
    }
    if (!body['allowed'] && directories.length > 0) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned directory entries for a denied path.',
      );
    }
    return {
      exists: body['exists'],
      isDirectory: body['isDirectory'],
      allowed: body['allowed'],
      ...(canonicalPath ? { canonicalPath } : {}),
      ...directorySpace(body),
      ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
      directories,
      truncated: body['truncated'],
    };
  }

  async workspaceGit(
    tenantId: string,
    actorId: string,
    workspaceId: string,
    operation: 'status' | 'diff',
  ) {
    const ws = this.requireOwnedWorkspace(tenantId, actorId, workspaceId);
    const node = this.#requireOnlineNode(tenantId, actorId, ws.nodeId);
    if (!node.capabilities.includes('workspace/git/1') || !ws.markerId) {
      throw new GatewayError(
        501,
        'personal_worker_git_unsupported',
        'Workspace Git requires an updated worker and verified binding.',
      );
    }
    const reply = await this.#relay.send(tenantId, node.nodeId, {
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: ws.canonicalRoot,
        markerId: ws.markerId,
        operation,
      }),
      timeoutMs: this.#controlTimeoutMs,
    });
    const current = this.requireOwnedWorkspace(tenantId, actorId, workspaceId);
    const active = this.#requireOwnedActiveNode(
      tenantId,
      actorId,
      current.nodeId,
    );
    if (
      current.registrationRevision !== ws.registrationRevision ||
      current.markerId !== ws.markerId ||
      active.nodeId !== node.nodeId ||
      active.tokenGeneration !== node.tokenGeneration ||
      active.activeConnectionId !== node.activeConnectionId
    ) {
      throw new GatewayError(
        409,
        'workspace_changed',
        'Workspace binding or worker connection changed.',
      );
    }
    if (!isValidWorkerSuccessStatus(reply.status)) {
      throw new GatewayError(
        clampWorkerErrorStatus(reply.status, 502),
        reply.errorCode ?? 'personal_worker_git_failed',
        'Personal worker could not inspect Git.',
      );
    }
    const { branch, changed, diff, isWorktree } = parseWorkerJsonObject(
      reply.body,
    );
    if (
      (branch !== null &&
        (typeof branch !== 'string' ||
          !branch ||
          branch.length > 1024 ||
          hasControlChars(branch))) ||
      typeof changed !== 'number' ||
      !Number.isSafeInteger(changed) ||
      changed < 0 ||
      (operation === 'status' &&
        isWorktree !== undefined &&
        typeof isWorktree !== 'boolean') ||
      (operation === 'diff' &&
        (typeof diff !== 'string' || Buffer.byteLength(diff) > 512 * 1024))
    ) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Invalid workspace Git response.',
      );
    }
    return operation === 'diff'
      ? { branch, changed, diff }
      : typeof isWorktree === 'boolean'
        ? { branch, changed, isWorktree }
        : { branch, changed };
  }

  workspaceWorktree(req: WorktreeReq) {
    const online = (t: string, a: string, n: string) =>
      this.#requireOnlineNode(t, a, n);
    const c1 = { service: this, store: this.#store, relay: this.#relay };
    const c2 = { java: this.#javaClient, timeout: this.#controlTimeoutMs };
    return executeWorkspaceWorktree({ ...c1, ...c2, online }, req);
  }

  manageWorkspace(
    tenantId: string,
    actorId: string,
    workspaceId: string,
    revision: string | null,
    displayName: string | null,
  ): void {
    if (!revision || !/^[1-9]\d*$/.test(revision)) {
      throw new GatewayError(
        400,
        'invalid_revision',
        'Workspace registration revision is required.',
      );
    }
    this.#store.runInTransaction(() => {
      if (
        displayName === null &&
        !this.#store.findWorkspaceById(tenantId, workspaceId) &&
        String(
          this.#store.removedWorkspaceRevision(tenantId, actorId, workspaceId),
        ) === revision
      )
        return;
      const ws = this.requireOwnedWorkspace(tenantId, actorId, workspaceId);
      if (String(ws.registrationRevision) !== revision) {
        throw new GatewayError(
          409,
          'workspace_changed',
          'Workspace binding changed.',
        );
      }
      if (displayName === null) {
        this.#store.removeWorkspace(ws);
        return;
      }
      const name = displayName.trim();
      if (
        !name ||
        name.length > MAX_DISPLAY_NAME_LENGTH ||
        DISALLOWED_DISPLAY_CONTROL_TEST_RE.test(displayName)
      ) {
        throw new GatewayError(
          400,
          'invalid_display_name',
          'Invalid workspace display name.',
        );
      }
      this.#store.upsertWorkspace({
        ...ws,
        displayName: name,
        updatedAt: this.#now(),
      });
    });
  }

  async registerWorkspace(params: {
    tenantId: string;
    actorId: string;
    nodeId: string;
    path: string;
    displayName?: string;
    isolationClass?: WorkspaceIsolationClass;
    idempotencyKey?: string;
    worktree?: {
      sourceWorkspaceId: string;
      markerId: string;
      onBindingStart: () => void;
    };
  }): Promise<PersonalWorkspaceRecord> {
    const node = this.#requireOnlineNode(
      params.tenantId,
      params.actorId,
      params.nodeId,
    );

    const cleanPath = requireFilesystemPath(params.path);
    const cleanName = sanitizeWorkspaceDisplayName(
      params.displayName,
      cleanPath,
    );
    const isolationClass: WorkspaceIsolationClass =
      params.isolationClass === 'workspace' ? 'workspace' : 'session';

    const reply = await this.#relay.send(params.tenantId, node.nodeId, {
      kind: 'REGISTER_STORAGE',
      method: 'POST',
      path: '/register-storage',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: cleanPath, displayName: cleanName }),
      timeoutMs: this.#controlTimeoutMs,
    });
    if (!isValidWorkerSuccessStatus(reply.status)) {
      throw new GatewayError(
        clampWorkerErrorStatus(reply.status, 502),
        reply.errorCode ?? 'personal_worker_register_failed',
        'Personal worker refused directory registration.',
      );
    }

    const body = parseWorkerJsonObject(reply.body);
    if (body['allowed'] !== true) {
      throw new GatewayError(
        403,
        'local_policy_denied',
        'Local worker policy refused directory registration.',
      );
    }
    const canonicalRoot =
      typeof body['canonicalRoot'] === 'string'
        ? body['canonicalRoot'].trim()
        : '';
    if (!isValidCanonicalHostPath(canonicalRoot)) {
      throw new GatewayError(
        502,
        'personal_worker_invalid_response',
        'Personal worker returned an invalid canonicalRoot path.',
      );
    }
    const markerId =
      typeof body['markerId'] === 'string' && body['markerId'].trim().length > 0
        ? body['markerId'].trim()
        : null;

    const existing = this.#store.findWorkspaceByCanonicalRoot(
      params.tenantId,
      params.actorId,
      node.nodeId,
      canonicalRoot,
    );
    const { worktree } = params;
    if (
      worktree &&
      (existing ||
        canonicalRoot !== params.path ||
        markerId !== worktree.markerId)
    ) {
      throw new GatewayError(
        409,
        'workspace_changed',
        'Worktree changed during registration.',
      );
    }
    if (existing) {
      if (existing.markerId && markerId && existing.markerId !== markerId) {
        throw new GatewayError(
          409,
          'workspace_changed',
          'Registered directory identity changed.',
        );
      }
      // Only an explicit registration can upgrade a pre-marker binding.
      if (!existing.markerId && markerId) {
        const verified = this.#store.runInTransaction(() => {
          const current = this.#store.findWorkspaceById(
            params.tenantId,
            existing.workspaceId,
          );
          if (
            !current ||
            this.#store.removedWorkspaceRevision(
              params.tenantId,
              params.actorId,
              existing.workspaceId,
            ) !== null
          ) {
            return null;
          }
          if (current.markerId) {
            if (current.markerId !== markerId) {
              throw new GatewayError(
                409,
                'workspace_changed',
                'Registered directory identity changed.',
              );
            }
            return current;
          }
          const upgraded = { ...current, markerId, updatedAt: this.#now() };
          this.#store.upsertWorkspace(upgraded);
          return upgraded;
        });
        if (!verified) {
          throw new GatewayError(
            409,
            'workspace_changed',
            'Workspace binding changed during registration.',
          );
        }
        return this.#confirmWorkspaceBinding(verified);
      }
      return this.#confirmWorkspaceBinding(existing);
    }

    const physicalKey = computePhysicalKey(
      params.tenantId,
      params.actorId,
      node.nodeId,
      canonicalRoot,
    );
    // Only a completed removal advances the ID. Partial Java retries reuse it.
    let registrationRevision = 1;
    let workspaceId = deriveWorkspaceId(physicalKey);
    while (
      this.#store.removedWorkspaceRevision(
        params.tenantId,
        params.actorId,
        workspaceId,
      ) !== null
    ) {
      workspaceId = deriveWorkspaceId(physicalKey, ++registrationRevision);
    }
    const virtualMountRoot = buildVirtualMountRoot(workspaceId);
    const storageRef = computeExternalStorageRef(
      this.#providerId,
      physicalKey,
      registrationRevision,
    );
    // Storage and materialize must converge across client keys after partial failure.
    const storageIdempotencyKey = `pw-storage-${sha256Hex(
      `${params.tenantId}\0${physicalKey}\0${workspaceId}`,
    ).slice(0, 32)}`;
    const materializeKey = `pw-workspace-${sha256Hex(
      `${params.tenantId}\0${physicalKey}\0${workspaceId}`,
    ).slice(0, 32)}`;
    let resolvedDisplayName = cleanName;
    if (this.#javaClient) {
      await this.#javaClient.registerExternalStorage({
        tenantId: params.tenantId,
        providerId: this.#providerId,
        physicalKey,
        registrationRevision,
        tenantWorkspaceId: workspaceId,
        aliasPath: virtualMountRoot,
        mountRoot: virtualMountRoot,
        isolationClass,
        privateOwnerActorId: params.actorId,
        ownerSelfRecovery: true,
        idempotencyKey: storageIdempotencyKey,
        requestId: newRequestId(),
      });

      const input = {
        tenantId: params.tenantId,
        registeredAliasId: workspaceId,
        displayName: cleanName,
        ownerActorId: params.actorId,
        idempotencyKey: materializeKey,
        requestId: newRequestId(),
      };
      // Java can commit before the response reaches us. Replay the same receipt
      // once for a worktree, since retrying create would collide with its branch.
      worktree?.onBindingStart();
      let materialized;
      try {
        materialized =
          await this.#javaClient.materializeExternalWorkspace(input);
      } catch (error) {
        if (!worktree || (error instanceof GatewayError && error.status < 500))
          throw error;
        materialized = await this.#javaClient.materializeExternalWorkspace({
          ...input,
          requestId: newRequestId(),
        });
      }
      const returnedName = materialized['displayName'];
      if (
        typeof returnedName === 'string' &&
        returnedName.trim() &&
        returnedName.length <= 128
      ) {
        resolvedDisplayName = returnedName;
      }
    }

    const now = this.#now();
    const record: PersonalWorkspaceRecord = {
      tenantId: params.tenantId,
      actorId: params.actorId,
      workspaceId,
      nodeId: node.nodeId,
      canonicalRoot,
      virtualMountRoot,
      aliasPath: virtualMountRoot,
      providerId: this.#providerId,
      physicalKey,
      registrationRevision,
      storageRef,
      displayName: resolvedDisplayName,
      isolationClass,
      markerId,
      ...(worktree ? { sourceWorkspaceId: worktree.sourceWorkspaceId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    // A slower Java registration must not recreate a removed binding or undo a rename.
    const concurrent = this.#store.runInTransaction(() => {
      const current = this.#store.findWorkspaceByPhysicalKey(
        params.tenantId,
        physicalKey,
      );
      if (
        this.#store.removedWorkspaceRevision(
          params.tenantId,
          params.actorId,
          workspaceId,
        ) !== null ||
        (current &&
          (current.workspaceId !== workspaceId ||
            current.actorId !== params.actorId ||
            current.markerId !== markerId))
      ) {
        throw new GatewayError(
          409,
          'workspace_changed',
          'Workspace binding changed during registration.',
        );
      }
      if (current) return current;
      this.#store.upsertWorkspace(record);
      return null;
    });
    if (concurrent) return this.#confirmWorkspaceBinding(concurrent);
    const key = `${params.tenantId}\0${node.nodeId}`;
    this.#syncedNodeShellCapability.delete(key);
    if (this.#activeNodeCapabilitySync.has(key)) this.#bindingsChanged.add(key);
    return this.#confirmWorkspaceBinding(record);
  }

  async #confirmWorkspaceBinding(
    workspace: PersonalWorkspaceRecord,
  ): Promise<PersonalWorkspaceRecord> {
    if (
      !(await this.#scheduleNodeShellCapabilitySync(
        workspace.tenantId,
        workspace.nodeId,
      ))
    ) {
      throw new GatewayError(
        502,
        'capability_sync_failed',
        'Workspace is bound, but syncing worker Shell capability to the server failed. Retry binding this directory to complete setup.',
      );
    }
    return this.#workspaceForManagement(
      this.requireOwnedWorkspace(
        workspace.tenantId,
        workspace.actorId,
        workspace.workspaceId,
      ),
    );
  }

  #workspaceForManagement(
    workspace: PersonalWorkspaceRecord,
  ): PersonalWorkspaceRecord {
    if (this.#javaClient?.updateExternalStorageCapabilities) return workspace;
    const node = this.#store.findNodeById(workspace.tenantId, workspace.nodeId);
    return {
      ...workspace,
      foregroundShellSupported:
        node?.actorId === workspace.actorId &&
        node.status === 'ACTIVE' &&
        node.capabilities.includes('fg-shell/1'),
    };
  }

  listWorkspaces(tenantId: string, actorId: string): PersonalWorkspaceRecord[] {
    requireActor(tenantId, actorId);
    return this.#store
      .listWorkspacesByOwner(tenantId, actorId)
      .map((workspace) => this.#workspaceForManagement(workspace));
  }

  requireOwnedWorkspace(
    tenantId: string,
    actorId: string,
    workspaceId: string,
  ): PersonalWorkspaceRecord {
    requireActor(tenantId, actorId);
    const ws = this.#store.findWorkspaceById(tenantId, workspaceId);
    if (!ws || ws.actorId !== actorId) {
      throw new GatewayError(
        404,
        'personal_worker_not_found',
        'Personal workspace was not found.',
      );
    }
    return ws;
  }

  sweepStaleState(): number {
    const now = this.#now();
    const offlined = this.#store.markStaleNodesOffline(
      now - this.#offlineGraceMs,
      now,
    );
    const expired = this.#store.expireStalePairings(now);
    const pruned = this.#store.deleteTerminatedPairingsBefore(
      now - DEFAULT_PAIRING_RETENTION_MS,
      500,
    );
    return offlined + expired + pruned;
  }

  #notifyRevoked(tenantId: string, nodeId: string): void {
    this.#resources.delete(`${tenantId}\0${nodeId}`);
    for (const listener of this.#revocationListeners) {
      try {
        listener(tenantId, nodeId);
      } catch {
        // Best-effort live eviction.
      }
    }
  }

  #enforceQuotas(tenantId: string, actorId: string): void {
    if (
      this.#maxNodesPerActor > 0 &&
      this.#store.countActiveNodesByOwner(tenantId, actorId) >=
        this.#maxNodesPerActor
    ) {
      throw new GatewayError(
        409,
        'personal_worker_quota_exceeded',
        'Maximum active personal worker devices reached for this user.',
        { maxNodesPerActor: this.#maxNodesPerActor },
      );
    }
    if (
      this.#maxNodesPerTenant > 0 &&
      this.#store.countActiveNodesByTenant(tenantId) >= this.#maxNodesPerTenant
    ) {
      throw new GatewayError(
        409,
        'personal_worker_tenant_quota_exceeded',
        'Maximum active personal worker devices reached for this tenant.',
        { maxNodesPerTenant: this.#maxNodesPerTenant },
      );
    }
  }

  #requireProtocolSupported(protocolVersion: number): void {
    if (
      !Number.isInteger(protocolVersion) ||
      protocolVersion < this.#minProtocolVersion
    ) {
      throw new GatewayError(
        426,
        'upgrade_required',
        'Personal worker protocol version is below the gateway minimum.',
        { minProtocolVersion: this.#minProtocolVersion },
      );
    }
  }

  #requireClientVersionSupported(clientVersion?: string): void {
    if (!this.#minClientVersion) {
      return;
    }
    const reported = clientVersion?.trim() ?? '';
    if (compareSemver(reported, this.#minClientVersion) < 0) {
      throw new GatewayError(
        426,
        'upgrade_required',
        'Personal worker CLI version is below the gateway minimum.',
        {
          minClientVersion: this.#minClientVersion,
          clientVersion: reported,
        },
      );
    }
  }
}

function requireActor(tenantId: string, actorId: string): void {
  if (
    !tenantId ||
    tenantId.trim().length === 0 ||
    !actorId ||
    actorId.trim().length === 0
  ) {
    throw new GatewayError(
      401,
      'actor_required',
      'An authenticated tenant actor is required.',
    );
  }
}

function sanitizeDisplayName(
  displayName: string | undefined,
  platform: string | undefined,
): string {
  const cleaned = sanitizeShort(displayName, MAX_DISPLAY_NAME_LENGTH);
  if (cleaned.length > 0) {
    return cleaned;
  }
  const fallback = sanitizeShort(platform, MAX_DISPLAY_NAME_LENGTH);
  return fallback || 'Personal Device';
}

function sanitizeWorkspaceDisplayName(
  displayName: string | undefined,
  rawPath: string,
): string {
  const trimmed = sanitizeShort(displayName, MAX_DISPLAY_NAME_LENGTH);
  if (trimmed.length > 0) {
    return trimmed;
  }
  const stripped = rawPath.replace(/[\\/]+$/, '');
  const idx = Math.max(stripped.lastIndexOf('/'), stripped.lastIndexOf('\\'));
  const base = idx >= 0 ? stripped.slice(idx + 1) : stripped;
  const cleanedBase = sanitizeShort(base, MAX_DISPLAY_NAME_LENGTH);
  return cleanedBase || 'Local Workspace';
}

// Strips control characters, bidirectional overrides/isolates, and invisible
// format characters that can spoof UI text. ZWJ/ZWNJ (U+200C/U+200D) and the
// emoji TAG block are deliberately preserved so joined emoji and scripts survive.
// The stateful `g` variant is only for replace(); validation uses the
// stateless variant because `.test()` on a `g` regex mutates `lastIndex`.
const DISALLOWED_DISPLAY_CONTROL_SOURCE = String.raw`[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2028\u2029\uFEFF]`;
const DISALLOWED_DISPLAY_CONTROL_RE = new RegExp(
  DISALLOWED_DISPLAY_CONTROL_SOURCE,
  'gu',
);
const DISALLOWED_DISPLAY_CONTROL_TEST_RE = new RegExp(
  DISALLOWED_DISPLAY_CONTROL_SOURCE,
  'u',
);

function sanitizeShort(value: string | undefined, maxLength: number): string {
  if (!value) {
    return '';
  }
  return value
    .replace(DISALLOWED_DISPLAY_CONTROL_RE, '')
    .trim()
    .slice(0, maxLength);
}

function sanitizeStringList(
  items: readonly string[] | undefined,
  maxItems: number,
  maxItemLength: number,
): string[] {
  if (!items || items.length === 0) {
    return [];
  }
  const out: string[] = [];
  for (const item of items) {
    if (out.length >= maxItems) {
      break;
    }
    if (typeof item !== 'string' || item.includes('\0')) {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      out.push(trimmed.slice(0, maxItemLength));
    }
  }
  return out;
}

function requireListDirectoryPath(rawPath: string): string {
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim().length === 0 ||
    rawPath.length > 1024 ||
    hasControlChars(rawPath)
  ) {
    throw new GatewayError(
      400,
      'invalid_request',
      'path must be a non-empty bounded filesystem path.',
    );
  }
  return rawPath;
}

function requireFilesystemPath(rawPath: string): string {
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim().length === 0 ||
    rawPath.length > 1024 ||
    rawPath.includes('\0')
  ) {
    throw new GatewayError(
      400,
      'invalid_request',
      'path must be a non-empty bounded filesystem path.',
    );
  }
  return rawPath.trim();
}

function parseWorkerJsonObject(
  raw: string | undefined,
): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GatewayError(
      502,
      'personal_worker_invalid_response',
      'Personal worker returned invalid JSON.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayError(
      502,
      'personal_worker_invalid_response',
      'Personal worker returned a non-object JSON payload.',
    );
  }
  return parsed as Record<string, unknown>;
}

function parseSemverCore(version: string): [number, number, number] | null {
  let clean = version.trim();
  if (!clean) {
    return null;
  }
  if (clean.startsWith('v') || clean.startsWith('V')) {
    clean = clean.slice(1);
  }
  const dash = clean.indexOf('-');
  if (dash >= 0) {
    clean = clean.slice(0, dash);
  }
  const plus = clean.indexOf('+');
  if (plus >= 0) {
    clean = clean.slice(0, plus);
  }
  const parts = clean.split('.');
  if (parts.length < 2 || parts.length > 3) {
    return null;
  }
  const nums: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < parts.length; i++) {
    const parsed = Number(parts[i]);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return null;
    }
    nums[i] = parsed;
  }
  return nums;
}

function compareSemver(left: string, right: string): number {
  const a = parseSemverCore(left);
  const b = parseSemverCore(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) {
      return a[i]! < b[i]! ? -1 : 1;
    }
  }
  return 0;
}
