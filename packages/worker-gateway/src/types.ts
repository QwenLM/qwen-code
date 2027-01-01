/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PairingKind = 'DEVICE_CODE' | 'ENROLLMENT_TOKEN';
export type PairingState =
  | 'PENDING'
  | 'APPROVED'
  | 'DENIED'
  | 'CONSUMED'
  | 'EXPIRED';

export type WorkerNodeStatus = 'ACTIVE' | 'REVOKED';
export type WorkerOnlineState = 'ONLINE' | 'OFFLINE';
export type WorkspaceIsolationClass = 'session' | 'workspace';

export type RelayKind =
  | 'PROBE_DIR'
  | 'LIST_DIR'
  | 'WORKSPACE_GIT'
  | 'WORKSPACE_WORKTREE'
  | 'WORKSPACE_FILES'
  | 'REGISTER_STORAGE'
  | 'PROVISION'
  | 'OBSERVE'
  | 'STOP'
  | 'RUNTIME_HTTP';

export type RuntimeLeaseState = 'RUNNING' | 'STOPPED';

export interface PairingSessionRecord {
  readonly pairingId: string;
  readonly kind: PairingKind;
  readonly deviceCodeHash: string;
  readonly userCodeHash: string | null;
  readonly tenantId: string | null;
  readonly actorId: string | null;
  readonly displayName: string;
  readonly platform: string;
  readonly clientVersion: string;
  readonly protocolVersion: number;
  readonly state: PairingState;
  readonly nodeId: string | null;
  readonly attemptCount: number;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkerNodeRecord {
  readonly tenantId: string;
  readonly actorId: string;
  readonly nodeId: string;
  readonly displayName: string;
  readonly tokenHash: string;
  readonly tokenGeneration: number;
  readonly status: WorkerNodeStatus;
  readonly onlineState: WorkerOnlineState;
  readonly activeConnectionId: string | null;
  readonly agentBootId: string | null;
  readonly hostBootId: string | null;
  readonly protocolVersion: number;
  readonly clientVersion: string;
  readonly platform: string;
  readonly capabilities: readonly string[];
  readonly allowedRoots: readonly string[];
  readonly lastHeartbeatAt: number;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WorkerResourceSnapshot {
  readonly sampledAt: string;
  readonly arch?: string;
  readonly cpuCount?: number;
  readonly cpuPercent?: number;
  readonly totalMemoryBytes?: number;
  readonly availableMemoryBytes?: number;
  readonly singleRootFreeBytes?: number;
}

export interface PublicWorkerNode {
  readonly resources?: WorkerResourceSnapshot;
  readonly nodeId: string;
  readonly displayName: string;
  readonly status: WorkerNodeStatus;
  readonly onlineState: WorkerOnlineState;
  readonly online: boolean;
  readonly tokenGeneration: number;
  readonly protocolVersion: number;
  readonly clientVersion: string;
  readonly platform: string;
  readonly capabilities: readonly string[];
  readonly allowedRoots: readonly string[];
  readonly lastHeartbeatAt: number;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AuthenticatedWorkerNode {
  readonly tenantId: string;
  readonly actorId: string;
  readonly nodeId: string;
  readonly tokenGeneration: number;
}

export interface PersonalWorkspaceRecord {
  readonly tenantId: string;
  readonly actorId: string;
  readonly workspaceId: string;
  readonly nodeId: string;
  readonly canonicalRoot: string;
  readonly virtualMountRoot: string;
  readonly aliasPath: string;
  readonly providerId: string;
  readonly physicalKey: string;
  readonly registrationRevision: number;
  readonly storageRef: string;
  readonly displayName: string;
  readonly isolationClass: WorkspaceIsolationClass;
  /** Live management response only, when Serve owns Java capability sync. */
  readonly foregroundShellSupported?: boolean;
  readonly markerId: string | null;
  readonly sourceWorkspaceId?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RuntimeLeaseRecord {
  readonly filesDrain?: boolean;
  readonly leaseId: string;
  readonly leaseTokenHash: string;
  readonly leaseEpoch: number;
  readonly handle: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly provisionRequestId: string;
  readonly identity: string | null;
  readonly tenantId: string;
  readonly actorId: string;
  readonly workspaceId: string;
  readonly nodeId: string;
  readonly canonicalRoot: string;
  readonly virtualMountRoot: string;
  readonly providerId: string;
  readonly physicalKey: string;
  readonly registrationRevision: number;
  readonly storageRef: string;
  readonly state: RuntimeLeaseState;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RelayedWorkerRequest {
  readonly requestId: string;
  readonly kind: RelayKind;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly expiresAt: number;
}

export interface RelayedWorkerReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly errorCode?: string;
}

export interface DirectoryProbeResult {
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly allowed: boolean;
  readonly canonicalPath?: string;
  readonly diskFreeBytes?: number;
  readonly reason?: string;
}

export interface DirectoryListEntry {
  readonly name: string;
  readonly canonicalPath: string;
}

export interface DirectoryListResult extends DirectoryProbeResult {
  readonly directories: readonly DirectoryListEntry[];
  readonly truncated: boolean;
}

export interface OperatorAuthConfig {
  readonly token: string;
  /**
   * Header name used to carry the operator credential when calling Java
   * `/internal/managed-workspaces/v1/*`. Defaults to `Authorization` with
   * `Bearer <token>`; any other header name (e.g. `X-Qwen-Operator-Token`)
   * receives the raw token value directly.
   */
  readonly headerName?: string;
}

export interface JavaWorkspaceApiConfig {
  readonly baseUrl: string;
  readonly operatorAuth: OperatorAuthConfig;
  readonly requestTimeoutMs?: number;
}

export interface WorkerGatewayConfig {
  /** SQLite database path (e.g. `/var/lib/worker-gateway/state.db` or `:memory:`). */
  readonly dbPath: string;
  /** Shared bearer token required by Java ExternalHttpRuntimeClient on `/provision`, `/observe`, `/reattach`. */
  readonly providerToken: string;
  /** External storage provider ID registered with Java (defaults to `worker-gateway`). */
  readonly providerId?: string;
  /** Optional bearer/header token required on management endpoints (`/v1/personal-workers/**`). */
  readonly managementToken?: string;
  /** Java internal workspace API client config (used when registering workspaces). */
  readonly javaWorkspaceApi?: JavaWorkspaceApiConfig;
  /** Bind address for public worker + management server (default `127.0.0.1`). */
  readonly publicHost?: string;
  /** Port for public worker + management server (`0` for ephemeral). */
  readonly publicPort?: number;
  /** Bind address for Java External Provider server (default `127.0.0.1`). */
  readonly providerHost?: string;
  /** Port for Java External Provider server (`0` for ephemeral). */
  readonly providerPort?: number;
  /** Bind address for single-port HTTP + WS lease proxy (default `127.0.0.1`). */
  readonly proxyHost?: string;
  /** Port for single-port HTTP + WS lease proxy (`0` for ephemeral). */
  readonly proxyPort?: number;
  /**
   * Public HTTP(S) origin advertised to Java as `endpoint` (strict origin,
   * no path prefix or trailing slash). Defaults to `http://<proxyHost>:<actualProxyPort>`.
   */
  readonly proxyPublicOrigin?: string;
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
  readonly relayTimeoutMs?: number;
  readonly terminalOpenTimeoutMs?: number;
  readonly maxTerminalChannelsPerNode?: number;
  readonly maxPayloadBytes?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
  readonly monotonic?: () => number;
}
