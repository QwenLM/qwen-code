/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  normalizeDirectoryProbe,
  normalizeResources,
  type PersonalWorkerResources,
} from './personal-worker-resources';
import {
  createWorkerWorktreeMethods,
  type WorkerWorktreeClient,
} from './worker-worktree-client';

export function isPairingLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      hostname,
    )
  );
}

export type WorkerNodeStatus = 'ACTIVE' | 'REVOKED' | (string & {});
export type WorkerOnlineState = 'ONLINE' | 'OFFLINE' | (string & {});
export type WorkspaceIsolationClass = 'session' | 'workspace';

export interface WorkerGatewayNodeCapacity {
  readonly cpuCores?: number | null;
  readonly memoryFreeBytes?: number | null;
  readonly memoryTotalBytes?: number | null;
  readonly diskFreeBytes?: number | null;
  readonly activeSessions?: number | null;
  readonly maxSessions?: number | null;
  readonly activeTurns?: number | null;
  readonly maxTurns?: number | null;
  readonly weight?: number | null;
  readonly reportedAt?: number | null;
}

const cleanupIssues = [
  'identity',
  'access',
  'timeout',
  'local',
  'remote',
] as const;
export type CleanupIssue = (typeof cleanupIssues)[number];

export interface FleetStorage {
  mode: 'observe' | 'soft' | 'hard';
  quota: 'unknown' | 'unsupported' | 'configured';
  risk:
    | 'none'
    | 'reserve'
    | 'budget'
    | 'quota'
    | 'cleanup'
    | 'sampling'
    | 'unknown';
  driver?: string;
  filesystem?: string;
  freeBytes?: number;
  freeInodes?: number;
  peakBytes?: number;
  peakInodes?: number;
  bytes?: number;
  inodes?: number;
}

export interface WorkerGatewayNode {
  readonly resources?: PersonalWorkerResources;
  readonly fleet?: {
    enabled: boolean;
    revision?: string;
    remainingMs?: number;
    report?: {
      resources: {
        storage?: FleetStorage;
        cpuUsagePercent?: number;
        availableMemoryBytes?: number;
        usedMemoryBytes?: number;
        diskBytes?: number;
        busyRunners?: Array<{
          slot: number;
          runnerId: number;
          validMs: number;
          job?: {
            id: number;
            runId: number;
            name: string;
            pr?: number;
            branch?: string;
            elapsedMs?: number;
            validMs: number;
          };
        }>;
        budget?: {
          remaining?: number;
          windowMs?: number;
          reset?: boolean;
          cooldownMs?: number;
          cleanupFailed?: boolean;
          pendingCleanup?: number;
          cleanupIssue?: CleanupIssue;
        };
        slotUsage?: {
          busy: number;
          idle: number;
          failed: number;
          unknown: number;
          draining: number;
        };
        cpuCount: number;
        memoryBytes: number;
        freeDiskBytes: number;
        slots: number;
      };
      runner: {
        repo: string;
        poolId: string;
        labels: readonly string[];
        state: 'stopped' | 'running' | 'draining';
      };
    };
  };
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
  // Step 2b optional capacity and drain fields (normalized from nested `capacity` or flat fields)
  readonly cpuCores?: number | null;
  readonly memoryFreeBytes?: number | null;
  readonly memoryTotalBytes?: number | null;
  readonly diskFreeBytes?: number | null;
  readonly activeSessions?: number | null;
  readonly maxSessions?: number | null;
  readonly activeTurns?: number | null;
  readonly maxTurns?: number | null;
  readonly weight?: number | null;
  readonly draining?: boolean;
  readonly lastProbeAt?: number | null;
  readonly capacity?: WorkerGatewayNodeCapacity | null;
}

export interface DeviceCodeApproveRequest {
  readonly userCode: string;
  readonly displayName?: string;
}

export interface DeviceCodeApproveResponse {
  readonly pairingId: string;
  readonly displayName: string;
  readonly status: string;
}

export interface DeviceCodeDenyResponse {
  readonly status: string;
}

export interface EnrollmentTokenResponse {
  readonly gatewayOrigin?: string;
  readonly pairingId: string;
  readonly enrollmentToken: string;
  readonly displayName: string;
  readonly expiresAt: number;
}

export interface DirectoryProbeResult {
  readonly diskFreeBytes?: number;
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly allowed: boolean;
  readonly canonicalPath?: string;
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

export interface RegisterWorkspaceRequest {
  readonly nodeId: string;
  readonly path: string;
  readonly displayName?: string;
  readonly isolationClass?: WorkspaceIsolationClass;
  readonly idempotencyKey?: string;
}

export interface PersonalWorkspaceRecord {
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly workspaceId: string;
  readonly nodeId: string;
  readonly canonicalRoot: string;
  readonly virtualMountRoot: string;
  readonly aliasPath: string;
  readonly providerId?: string;
  readonly physicalKey?: string;
  readonly registrationRevision?: number;
  readonly storageRef?: string;
  readonly displayName: string;
  readonly isolationClass: WorkspaceIsolationClass;
  readonly markerId?: string | null;
  readonly sourceWorkspaceId?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface PlacementPreviewRequest {
  readonly workspaceId?: string;
  readonly nodeId?: string;
  readonly nodeIds?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly preferredNodeIds?: readonly string[];
}

export interface PlacementPreviewCandidate {
  readonly nodeId: string;
  readonly displayName?: string;
  readonly eligible?: boolean;
  readonly score?: number | null;
  readonly ineligibleReason?: string | null;
  readonly activeSessions?: number | null;
  readonly maxSessions?: number | null;
  readonly activeTurns?: number | null;
  readonly maxTurns?: number | null;
  readonly weight?: number | null;
  readonly cpuCores?: number | null;
  readonly memoryFreeBytes?: number | null;
  readonly diskFreeBytes?: number | null;
}

export interface PlacementPreviewResponse {
  readonly selectedNodeId: string | null;
  readonly selectedReason?: string | null;
  readonly candidates: readonly PlacementPreviewCandidate[];
}

export interface ListNodesResult {
  readonly supported: boolean;
  readonly nodes: readonly WorkerGatewayNode[];
}

export interface ListWorkspacesResult {
  readonly supported: boolean;
  readonly workspaces: readonly PersonalWorkspaceRecord[];
}

export type WorkerGatewayRequester = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export interface WorkerGatewayClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly request?: WorkerGatewayRequester;
  readonly credentials?: RequestCredentials;
  readonly getHeaders?: () =>
    | HeadersInit
    | undefined
    | Promise<HeadersInit | undefined>;
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly managementToken?: string;
}

export type EffectiveExternalWorkspaceMode =
  | 'files-and-shell'
  | 'files-only-server-disabled'
  | 'files-only-node-disabled'
  | 'files-only-workspace-isolation'
  | 'unknown';

export interface WorkerGatewayOpsPolicy {
  readonly externalShellEnabled: boolean | null;
}

export function resolveEffectiveNodeWorkspaceMode(
  nodeCapabilities: readonly string[] | undefined,
  externalShellEnabled: boolean | null | undefined,
  isolationClass?: WorkspaceIsolationClass,
): EffectiveExternalWorkspaceMode {
  if (isolationClass === 'workspace') {
    return 'files-only-workspace-isolation';
  }
  if (!nodeCapabilities || nodeCapabilities.length === 0) {
    return 'unknown';
  }
  const nodeSupportsShell = nodeCapabilities.includes('fg-shell/1');
  if (!nodeSupportsShell) {
    return 'files-only-node-disabled';
  }
  if (externalShellEnabled === false) {
    return 'files-only-server-disabled';
  }
  if (externalShellEnabled === true) {
    return 'files-and-shell';
  }
  return 'unknown';
}

export interface WorkerGatewayClient extends WorkerWorktreeClient {
  readonly baseUrl: string;
  // No AbortSignal: the ops-policy promise is shared across callers, so one
  // caller's abort must not cancel the others' fetch.
  getOpsPolicy?(): Promise<WorkerGatewayOpsPolicy | null>;
  approveDeviceCode(
    request: DeviceCodeApproveRequest,
    signal?: AbortSignal,
  ): Promise<DeviceCodeApproveResponse>;
  denyDeviceCode(
    userCode: string,
    signal?: AbortSignal,
  ): Promise<DeviceCodeDenyResponse>;
  getGatewayPublicUrl?(signal?: AbortSignal): Promise<string | null>;
  createEnrollmentToken(
    displayName?: string,
    signal?: AbortSignal,
    addressSource?: 'default' | 'manual',
  ): Promise<EnrollmentTokenResponse>;
  listNodes(options?: {
    includeRevoked?: boolean;
    signal?: AbortSignal;
  }): Promise<ListNodesResult>;
  getPairingNode(
    pairingId: string,
    signal: AbortSignal,
  ): Promise<WorkerGatewayNode | null>;
  getNode(nodeId: string, signal?: AbortSignal): Promise<WorkerGatewayNode>;
  renameNode(
    nodeId: string,
    displayName: string,
    signal?: AbortSignal,
  ): Promise<WorkerGatewayNode>;
  removeNode(nodeId: string, signal?: AbortSignal): Promise<WorkerGatewayNode>;
  probeNode(nodeId: string, signal?: AbortSignal): Promise<WorkerGatewayNode>;
  setRunnerEnabled(
    nodeId: string,
    body: { enabled: true; revision: string } | { enabled: false },
    signal?: AbortSignal,
  ): Promise<{ enabled: boolean }>;
  drainNode(nodeId: string, signal?: AbortSignal): Promise<WorkerGatewayNode>;
  enableNode(nodeId: string, signal?: AbortSignal): Promise<WorkerGatewayNode>;
  probeDirectory(
    nodeId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DirectoryProbeResult>;
  listDirectory(
    nodeId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DirectoryListResult>;
  createWorkspace(
    request: RegisterWorkspaceRequest,
    signal?: AbortSignal,
  ): Promise<PersonalWorkspaceRecord>;
  listWorkspaces(signal?: AbortSignal): Promise<ListWorkspacesResult>;
  readWorkspaceGit(
    workspaceId: string,
    operation: 'status' | 'diff',
    signal?: AbortSignal,
  ): Promise<{
    branch: string | null;
    changed: number;
    diff?: string;
    isWorktree?: boolean;
  }>;
  manageWorkspace(
    workspaceId: string,
    action:
      | { operation: 'rename'; displayName: string }
      | { operation: 'remove' },
    signal?: AbortSignal,
  ): Promise<void>;
  previewPlacement(
    request?: PlacementPreviewRequest,
    signal?: AbortSignal,
  ): Promise<PlacementPreviewResponse>;
}

const API_BASE_PATH = '/v1/personal-workers';

interface RawGatewayErrorEnvelope {
  error?:
    | string
    | {
        code?: unknown;
        message?: unknown;
        details?: unknown;
      };
  code?: unknown;
  message?: unknown;
}

export class WorkerGatewayClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'WorkerGatewayClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isUnsupported(): boolean {
    return this.status === 404 || this.status === 405 || this.status === 501;
  }
}

export function isWorkerGatewayClientError(
  error: unknown,
): error is WorkerGatewayClientError {
  return error instanceof WorkerGatewayClientError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(raw?: string): string {
  if (!raw) return '';
  return raw.trim().replace(/\/+$/, '');
}

function parseErrorPayload(
  status: number,
  body: unknown,
): WorkerGatewayClientError {
  if (isRecord(body)) {
    const envelope = body as RawGatewayErrorEnvelope;
    if (isRecord(envelope.error)) {
      const code =
        typeof envelope.error.code === 'string' && envelope.error.code.trim()
          ? envelope.error.code.trim()
          : `http_${status}`;
      const message =
        typeof envelope.error.message === 'string' &&
        envelope.error.message.trim()
          ? envelope.error.message.trim()
          : `Request failed (HTTP ${status})`;
      const details = isRecord(envelope.error.details)
        ? envelope.error.details
        : undefined;
      return new WorkerGatewayClientError(status, code, message, details);
    }
    if (typeof envelope.error === 'string' && envelope.error.trim()) {
      const code =
        typeof envelope.code === 'string' && envelope.code.trim()
          ? envelope.code.trim()
          : `http_${status}`;
      return new WorkerGatewayClientError(status, code, envelope.error.trim());
    }
    if (typeof envelope.message === 'string' && envelope.message.trim()) {
      const code =
        typeof envelope.code === 'string' && envelope.code.trim()
          ? envelope.code.trim()
          : `http_${status}`;
      return new WorkerGatewayClientError(
        status,
        code,
        envelope.message.trim(),
      );
    }
  }
  return new WorkerGatewayClientError(
    status,
    status === 404 ? 'not_found' : `http_${status}`,
    `Request failed (HTTP ${status})`,
  );
}

function optionalNumber(value: unknown): number | null | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (value === null) {
    return null;
  }
  return undefined;
}

function validStorage(storage: FleetStorage): boolean {
  const {
    mode,
    quota,
    risk,
    driver,
    filesystem,
    freeBytes,
    freeInodes,
    peakBytes,
    peakInodes,
    bytes,
    inodes,
  } = storage;
  const positive = (n?: number) =>
    n !== undefined && Number.isSafeInteger(n) && n > 0;
  return (
    ['observe', 'soft', 'hard'].includes(mode) &&
    ['unknown', 'unsupported', 'configured'].includes(quota) &&
    (quota !== 'configured' || mode === 'hard') &&
    [
      'none',
      'reserve',
      'budget',
      'quota',
      'cleanup',
      'sampling',
      'unknown',
    ].includes(risk) &&
    [driver, filesystem].every(
      (s) =>
        s === undefined || (typeof s === 'string' && /^[\w.-]{1,32}$/.test(s)),
    ) &&
    [freeBytes, freeInodes, peakBytes, peakInodes].every(
      (n) => n === undefined || (Number.isSafeInteger(n) && n >= 0),
    ) &&
    (mode === 'observe'
      ? bytes === undefined && inodes === undefined
      : positive(bytes) && (inodes === undefined || positive(inodes)))
  );
}

export function isSafeJobText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 160 &&
    !!value.trim() &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
  );
}

export function isSafeRunnerRepo(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(value)
  );
}

function normalizeFleet(value: unknown): WorkerGatewayNode['fleet'] {
  const fleet = value as WorkerGatewayNode['fleet'];
  if (typeof fleet?.enabled !== 'boolean') return undefined;
  const { runner, resources } = fleet.report ?? {};
  if (
    typeof fleet.revision !== 'string' ||
    !fleet.revision ||
    !runner ||
    !isSafeRunnerRepo(runner.repo) ||
    typeof runner.poolId !== 'string' ||
    !/^[a-zA-Z0-9][\w.-]{0,39}$/.test(runner.poolId) ||
    !Array.isArray(runner.labels) ||
    !runner.labels.length ||
    runner.labels.length > 100 ||
    !runner.labels.every(
      (label) => typeof label === 'string' && /^[\w-]{1,63}$/.test(label),
    ) ||
    !['running', 'draining', 'stopped'].includes(runner.state) ||
    !resources ||
    !Number.isSafeInteger(resources.cpuCount) ||
    resources.cpuCount < 1 ||
    !Number.isSafeInteger(resources.memoryBytes) ||
    resources.memoryBytes < 1 ||
    !Number.isSafeInteger(resources.freeDiskBytes) ||
    resources.freeDiskBytes < 0 ||
    !Number.isSafeInteger(resources.slots) ||
    resources.slots < 1 ||
    resources.slots > 64
  ) {
    return fleet.enabled ? { enabled: true } : undefined;
  }
  const { remainingMs } = fleet;
  if (
    remainingMs !== undefined &&
    (!Number.isSafeInteger(remainingMs) ||
      remainingMs <= 0 ||
      remainingMs > 30_000)
  )
    return fleet.enabled ? { enabled: true } : undefined;
  if (
    resources.storage !== undefined &&
    (!resources.storage || !validStorage(resources.storage))
  )
    delete resources.storage;
  const {
    slotUsage: usage,
    slots,
    cpuUsagePercent,
    usedMemoryBytes,
    availableMemoryBytes,
    diskBytes,
  } = resources;
  if (
    usage !== undefined &&
    (!usage ||
      ![usage.busy, usage.idle, usage.failed, usage.unknown].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      usage.busy + usage.idle + usage.failed + usage.unknown !== slots ||
      usage.draining !== (runner.state === 'draining' ? slots : 0) ||
      (runner.state === 'stopped' && usage.idle !== slots))
  )
    delete resources.slotUsage;
  if (
    cpuUsagePercent !== undefined &&
    (!Number.isFinite(cpuUsagePercent) ||
      cpuUsagePercent < 0 ||
      cpuUsagePercent > 100)
  )
    delete resources.cpuUsagePercent;
  if (
    diskBytes !== undefined &&
    (!Number.isSafeInteger(diskBytes) ||
      diskBytes < resources.freeDiskBytes ||
      diskBytes <= 0)
  )
    delete resources.diskBytes;
  if (
    [usedMemoryBytes, availableMemoryBytes].some(
      (n) =>
        n !== undefined &&
        (!Number.isSafeInteger(n) || n < 0 || n > resources.memoryBytes),
    ) ||
    (usedMemoryBytes !== undefined &&
      availableMemoryBytes !== undefined &&
      usedMemoryBytes + availableMemoryBytes !== resources.memoryBytes)
  ) {
    delete resources.usedMemoryBytes;
    delete resources.availableMemoryBytes;
  }
  if (
    resources.busyRunners !== undefined &&
    (!Array.isArray(resources.busyRunners) ||
      resources.busyRunners.length > slots)
  ) {
    delete resources.busyRunners;
  }
  const { budget } = resources;
  if (budget) {
    const { pendingCleanup, cleanupIssue } = cleanupStatus(fleet.report!);
    if (!pendingCleanup) delete budget.pendingCleanup;
    if (!cleanupIssue) delete budget.cleanupIssue;
  }
  return {
    enabled: fleet.enabled,
    revision: fleet.revision,
    ...(remainingMs !== undefined ? { remainingMs } : {}),
    report: {
      runner: {
        repo: runner.repo,
        poolId: runner.poolId,
        labels: [...runner.labels],
        state: runner.state,
      },
      resources: {
        cpuCount: resources.cpuCount,
        memoryBytes: resources.memoryBytes,
        freeDiskBytes: resources.freeDiskBytes,
        slots,
        ...(resources.cpuUsagePercent !== undefined
          ? { cpuUsagePercent: resources.cpuUsagePercent }
          : {}),
        ...(resources.usedMemoryBytes !== undefined
          ? { usedMemoryBytes: resources.usedMemoryBytes }
          : {}),
        ...(resources.availableMemoryBytes !== undefined
          ? { availableMemoryBytes: resources.availableMemoryBytes }
          : {}),
        ...(resources.diskBytes !== undefined
          ? { diskBytes: resources.diskBytes }
          : {}),
        ...(resources.slotUsage !== undefined
          ? { slotUsage: resources.slotUsage }
          : {}),
        ...(resources.storage !== undefined
          ? { storage: resources.storage }
          : {}),
        ...(resources.busyRunners !== undefined
          ? { busyRunners: resources.busyRunners }
          : {}),
        ...(resources.budget !== undefined ? { budget: resources.budget } : {}),
      },
    },
  };
}

export function cleanupStatus(
  report: NonNullable<NonNullable<WorkerGatewayNode['fleet']>['report']>,
) {
  const { pendingCleanup, cleanupIssue } = report.resources.budget ?? {};
  if (report.runner.state === 'stopped') return {};
  return {
    pendingCleanup:
      pendingCleanup &&
      Number.isSafeInteger(pendingCleanup) &&
      pendingCleanup > 0 &&
      pendingCleanup <= 64
        ? pendingCleanup
        : undefined,
    cleanupIssue:
      cleanupIssue && cleanupIssues.includes(cleanupIssue)
        ? cleanupIssue
        : undefined,
  };
}

function normalizeWorkerNode(raw: Record<string, unknown>): WorkerGatewayNode {
  const readString = (key: string): string =>
    typeof raw[key] === 'string' ? (raw[key] as string) : '';
  const readStringArray = (key: string): string[] =>
    Array.isArray(raw[key])
      ? (raw[key] as unknown[]).filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [];
  const cap = isRecord(raw['capacity']) ? raw['capacity'] : undefined;
  const pick = (key: string): number | null | undefined => {
    const flat = optionalNumber(raw[key]);
    if (flat !== undefined) {
      return flat;
    }
    return cap ? optionalNumber(cap[key]) : undefined;
  };
  const cpuCores = pick('cpuCores');
  const memoryFreeBytes = pick('memoryFreeBytes');
  const memoryTotalBytes = pick('memoryTotalBytes');
  const diskFreeBytes = pick('diskFreeBytes');
  const activeSessions = pick('activeSessions');
  const maxSessions = pick('maxSessions');
  const activeTurns = pick('activeTurns');
  const maxTurns = pick('maxTurns');
  const weight = pick('weight');
  const nodeId = readString('nodeId');
  const rawOnline = raw['online'];
  const rawOnlineState = readString('onlineState');
  const onlineState =
    rawOnlineState || (rawOnline === true ? 'ONLINE' : 'OFFLINE');
  const online =
    typeof rawOnline === 'boolean' ? rawOnline : onlineState === 'ONLINE';
  return {
    ...(raw as unknown as WorkerGatewayNode),
    fleet: normalizeFleet(raw['fleet']),
    resources: normalizeResources(raw['resources']),
    nodeId,
    displayName: readString('displayName') || nodeId,
    status: readString('status') || 'ACTIVE',
    onlineState,
    online,
    tokenGeneration: optionalNumber(raw['tokenGeneration']) ?? 0,
    protocolVersion: optionalNumber(raw['protocolVersion']) ?? 1,
    clientVersion: readString('clientVersion'),
    platform: readString('platform'),
    capabilities: readStringArray('capabilities'),
    allowedRoots: readStringArray('allowedRoots'),
    lastHeartbeatAt: optionalNumber(raw['lastHeartbeatAt']) ?? 0,
    revokedAt: optionalNumber(raw['revokedAt']) ?? null,
    createdAt: optionalNumber(raw['createdAt']) ?? 0,
    updatedAt: optionalNumber(raw['updatedAt']) ?? 0,
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryFreeBytes !== undefined ? { memoryFreeBytes } : {}),
    ...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {}),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
    ...(activeSessions !== undefined ? { activeSessions } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(activeTurns !== undefined ? { activeTurns } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(weight !== undefined ? { weight } : {}),
  };
}

function normalizePlacementCandidate(
  raw: unknown,
): PlacementPreviewCandidate | null {
  if (!isRecord(raw) || typeof raw['nodeId'] !== 'string') {
    return null;
  }
  const cap = isRecord(raw['capacity']) ? raw['capacity'] : undefined;
  const pick = (key: string): number | null | undefined => {
    const flat = optionalNumber(raw[key]);
    if (flat !== undefined) {
      return flat;
    }
    return cap ? optionalNumber(cap[key]) : undefined;
  };
  const cpuCores = pick('cpuCores');
  const memoryFreeBytes = pick('memoryFreeBytes');
  const diskFreeBytes = pick('diskFreeBytes');
  const activeSessions = pick('activeSessions');
  const maxSessions = pick('maxSessions');
  const activeTurns = pick('activeTurns');
  const maxTurns = pick('maxTurns');
  const weight = pick('weight');
  return {
    ...(raw as unknown as PlacementPreviewCandidate),
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryFreeBytes !== undefined ? { memoryFreeBytes } : {}),
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
    ...(activeSessions !== undefined ? { activeSessions } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(activeTurns !== undefined ? { activeTurns } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(weight !== undefined ? { weight } : {}),
  };
}

function unwrapNodePayload(payload: unknown): WorkerGatewayNode {
  if (isRecord(payload)) {
    if (
      isRecord(payload['node']) &&
      typeof payload['node']['nodeId'] === 'string'
    ) {
      return normalizeWorkerNode(payload['node']);
    }
    if (typeof payload['nodeId'] === 'string') {
      return normalizeWorkerNode(payload);
    }
  }
  throw new WorkerGatewayClientError(
    502,
    'invalid_response',
    'Worker gateway returned an invalid node payload.',
  );
}

export function isCandidateEligible(
  candidate: PlacementPreviewCandidate,
): boolean {
  if (typeof candidate.eligible === 'boolean') {
    return candidate.eligible;
  }
  if (candidate.ineligibleReason) {
    return false;
  }
  return (
    typeof candidate.score === 'number' && Number.isFinite(candidate.score)
  );
}

export function formatCapacityBytes(
  bytes: number | null | undefined,
): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KiB`;
  }
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) {
    return `${mib >= 100 ? mib.toFixed(0) : mib.toFixed(1)} MiB`;
  }
  const gib = mib / 1024;
  return `${gib >= 100 ? gib.toFixed(0) : gib.toFixed(1)} GiB`;
}

export function formatCountdownMmSs(expiresAt: number, now: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const WINDOWS_ROOT_PATTERN = /^(?:[a-z]:[\\/]|\\\\)/i;
// Strict fail-closed ASCII charset for Windows tokens: rejects Unicode smart
// quotes (U+2018-U+201B) and cmd.exe/PowerShell metacharacters (& | > < ^ % " ' ` $ ;).
const WINDOWS_SAFE_TOKEN_CHARS = /^[a-zA-Z0-9_.-]+$/;
// Leading letter/underscore prevents PowerShell from parsing barewords like
// 00123, 1e5, or 1.50 as numeric literals when passed to `echo` (Write-Output).
const WINDOWS_SAFE_ECHO_TOKEN = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/;

export function hasEnrollControlChars(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0xd800 && code <= 0xdfff)
    );
  });
}

export interface LoopbackTunnelGuidance {
  readonly host: string;
  readonly port: number;
  readonly command: string;
}

export function buildLoopbackReverseTunnelCommand(
  gatewayUrl: string,
): LoopbackTunnelGuidance | null {
  const trimmed = gatewayUrl.trim();
  if (!trimmed || hasEnrollControlChars(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !isPairingLoopbackHost(parsed.hostname)
  ) {
    return null;
  }
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const rawHost = parsed.hostname.toLowerCase();
  const bindHost =
    rawHost === '::1' || rawHost === '[::1]'
      ? '[::1]'
      : rawHost === 'localhost'
        ? '127.0.0.1'
        : rawHost;
  return {
    host: bindHost,
    port,
    command: `ssh -N -o ExitOnForwardFailure=yes -R "${bindHost}:${port}:${bindHost}:${port}" user@remote-host`,
  };
}

export function hasWindowsEnrollShellSpecials(
  root: string,
  server?: string,
): boolean {
  if (!WINDOWS_ROOT_PATTERN.test(root)) return false;
  const special = /["$%`]/;
  return special.test(root) || (server !== undefined && special.test(server));
}

export class WorkerEnrollCommandError extends Error {
  readonly reason: 'token' | 'arguments';

  constructor(reason: 'token' | 'arguments', message: string) {
    super(message);
    this.name = 'WorkerEnrollCommandError';
    this.reason = reason;
  }
}

export function isWorkerEnrollCommandError(
  error: unknown,
): error is WorkerEnrollCommandError {
  return error instanceof WorkerEnrollCommandError;
}

export function buildWorkerEnrollCommand(
  enrollmentToken: string,
  gatewayOrigin: string,
  root: string,
): string {
  const token = enrollmentToken.trim();
  if (!token || hasEnrollControlChars(enrollmentToken)) {
    throw new WorkerEnrollCommandError(
      'token',
      'Enrollment token must be non-empty and cannot contain control characters',
    );
  }
  if (hasEnrollControlChars(gatewayOrigin) || hasEnrollControlChars(root)) {
    throw new WorkerEnrollCommandError(
      'arguments',
      'Enrollment arguments cannot contain control characters',
    );
  }
  const normalizedOrigin = normalizeBaseUrl(gatewayOrigin);
  const quotePosixSingle = (arg: string) => `'${arg.replaceAll("'", `'"'"'`)}'`;
  const quotePosix = (arg: string) =>
    /^[a-zA-Z0-9_./:@-]+$/.test(arg) ? arg : quotePosixSingle(arg);
  if (WINDOWS_ROOT_PATTERN.test(root)) {
    if (hasWindowsEnrollShellSpecials(root, gatewayOrigin)) {
      throw new WorkerEnrollCommandError(
        'arguments',
        'Windows enrollment arguments cannot contain quotes, $, % or backtick characters',
      );
    }
    if (!WINDOWS_SAFE_TOKEN_CHARS.test(token)) {
      throw new WorkerEnrollCommandError(
        'token',
        'Windows enrollment token contains unsupported shell characters',
      );
    }
    const quoteWindows = (arg: string) =>
      `"${arg.replace(/\\+$/, (m) => m.repeat(2)).replaceAll('"', '\\"')}"`;
    const serverArg = quoteWindows(normalizedOrigin);
    const lowerToken = token.toLowerCase();
    const tokenPipe =
      WINDOWS_SAFE_ECHO_TOKEN.test(token) &&
      lowerToken !== 'on' &&
      lowerToken !== 'off'
        ? `echo ${token}`
        : `powershell -NoProfile -Command "'${token}'"`;
    return `${tokenPipe} | qwen worker connect --server ${serverArg} --root ${quoteWindows(root)} --token-stdin --start`;
  }
  return `printf '%s' ${quotePosixSingle(token)} | qwen worker connect --server ${quotePosix(normalizedOrigin)} --root ${quotePosix(root)} --token-stdin --start`;
}

export function createWorkerGatewayClient(
  options: WorkerGatewayClientOptions = {},
): WorkerGatewayClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

  const performFetch = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(await options.getHeaders?.());
    if (options.tenantId && !headers.has('X-Qwen-Tenant-Id')) {
      headers.set('X-Qwen-Tenant-Id', options.tenantId);
    }
    if (options.actorId && !headers.has('X-Qwen-Actor-Id')) {
      headers.set('X-Qwen-Actor-Id', options.actorId);
    }
    if (options.managementToken && !headers.has('X-Qwen-Management-Token')) {
      headers.set('X-Qwen-Management-Token', options.managementToken);
    }
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }

    const requestInit: RequestInit = {
      ...init,
      headers,
      cache: 'no-store',
      ...(options.credentials !== undefined
        ? { credentials: options.credentials }
        : {}),
    };

    try {
      if (options.request) {
        return await options.request(path, requestInit);
      }
      return await fetchImpl(`${baseUrl}${path}`, requestInit);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      throw new WorkerGatewayClientError(
        0,
        'network_error',
        error instanceof Error ? error.message : 'Network request failed',
      );
    }
  };

  const readJsonSafe = async (response: Response): Promise<unknown> => {
    try {
      return await response.json();
    } catch {
      return null;
    }
  };

  const requestJson = async <T>(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      body?: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<T> => {
    const hasBody = init.body !== undefined;
    const response = await performFetch(path, {
      method: init.method,
      headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
      body: hasBody ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
    const parsed = await readJsonSafe(response);
    if (!response.ok) {
      throw parseErrorPayload(response.status, parsed);
    }
    return parsed as T;
  };

  const encodeNodePath = (nodeId: string, suffix = ''): string =>
    `${API_BASE_PATH}/nodes/${encodeURIComponent(nodeId)}${suffix}`;

  // A non-null policy is cached for this client's lifetime; a remount (new
  // client instance) refreshes it. A null result clears the cache so it retries.
  let opsPolicyCache: Promise<WorkerGatewayOpsPolicy | null> | undefined;

  const resolveManagedLocalGatewayOrigin = async (
    signal?: AbortSignal,
    hasManualAddress = false,
  ): Promise<string | undefined> => {
    if (!options.request || baseUrl) {
      return undefined;
    }
    let status: {
      workerGateway?: { enabled: boolean; publicUrl: string };
    } | null = null;
    try {
      status = await requestJson<{
        workerGateway?: { enabled: boolean; publicUrl: string };
      }>('/managed/local/ops/status', { method: 'GET', signal });
    } catch (error) {
      if (
        isWorkerGatewayClientError(error) &&
        (error.isUnsupported || (hasManualAddress && error.status === 503))
      ) {
        return undefined;
      }
      throw error;
    }
    const gateway = status?.workerGateway;
    if (!gateway?.enabled) {
      return undefined;
    }
    const url = URL.canParse(gateway.publicUrl)
      ? new URL(gateway.publicUrl)
      : null;
    if (
      !url ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && isPairingLoopbackHost(url.hostname))) ||
      !/^[\w.:[\]-]+$/.test(url.host) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      throw new Error('Worker gateway address unavailable');
    }
    return url.origin;
  };

  return {
    baseUrl,

    getOpsPolicy() {
      if (!options.request || baseUrl) {
        return Promise.resolve(null);
      }
      if (opsPolicyCache) {
        return opsPolicyCache;
      }
      const load = (async (): Promise<WorkerGatewayOpsPolicy | null> => {
        let status: {
          workerGateway?: {
            enabled?: boolean;
            externalShellEnabled?: boolean;
          };
        } | null = null;
        try {
          status = await requestJson<{
            workerGateway?: {
              enabled?: boolean;
              externalShellEnabled?: boolean;
            };
          }>('/managed/local/ops/status', { method: 'GET' });
        } catch {
          return null;
        }
        const gateway = status?.workerGateway;
        if (!gateway?.enabled) {
          return null;
        }
        const externalShellEnabled =
          typeof gateway.externalShellEnabled === 'boolean'
            ? gateway.externalShellEnabled
            : null;
        return { externalShellEnabled };
      })();
      opsPolicyCache = load;
      void load.then((value) => {
        if (value === null && opsPolicyCache === load) {
          opsPolicyCache = undefined;
        }
      });
      return load;
    },

    async approveDeviceCode(request, signal) {
      return requestJson<DeviceCodeApproveResponse>(
        `${API_BASE_PATH}/device-codes/approve`,
        {
          method: 'POST',
          body: {
            userCode: request.userCode,
            ...(request.displayName
              ? { displayName: request.displayName }
              : {}),
          },
          signal,
        },
      );
    },

    async denyDeviceCode(userCode, signal) {
      return requestJson<DeviceCodeDenyResponse>(
        `${API_BASE_PATH}/device-codes/deny`,
        {
          method: 'POST',
          body: { userCode },
          signal,
        },
      );
    },

    async getGatewayPublicUrl(signal) {
      return (await resolveManagedLocalGatewayOrigin(signal)) ?? null;
    },

    async createEnrollmentToken(displayName, signal, addressSource) {
      signal?.throwIfAborted();
      const gatewayOrigin = await resolveManagedLocalGatewayOrigin(
        signal,
        addressSource === 'manual',
      );
      signal?.throwIfAborted();
      const issued = await requestJson<EnrollmentTokenResponse>(
        `${API_BASE_PATH}/enrollment-tokens`,
        {
          method: 'POST',
          body: displayName?.trim() ? { displayName: displayName.trim() } : {},
          signal,
        },
      );
      return { ...issued, gatewayOrigin };
    },

    async listNodes(listOptions = {}) {
      const query = listOptions.includeRevoked ? '?includeRevoked=true' : '';
      const response = await performFetch(`${API_BASE_PATH}/nodes${query}`, {
        method: 'GET',
        signal: listOptions.signal,
      });
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status === 501
      ) {
        return { supported: false, nodes: [] };
      }
      const parsed = await readJsonSafe(response);
      if (!response.ok) {
        throw parseErrorPayload(response.status, parsed);
      }
      if (!isRecord(parsed) || !Array.isArray(parsed['nodes'])) {
        return { supported: false, nodes: [] };
      }
      if (
        !parsed['nodes'].every(
          (item) => isRecord(item) && typeof item['nodeId'] === 'string',
        )
      ) {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid node list.',
        );
      }
      return {
        supported: true,
        nodes: parsed['nodes'].map(normalizeWorkerNode),
      };
    },

    async getPairingNode(pairingId, signal) {
      const payload = await requestJson<unknown>(
        `${API_BASE_PATH}/pairings/${encodeURIComponent(pairingId)}/node`,
        { method: 'GET', signal },
      );
      return isRecord(payload) && payload['node'] === null
        ? null
        : unwrapNodePayload(payload);
    },

    async getNode(nodeId, signal) {
      const parsed = await requestJson<unknown>(encodeNodePath(nodeId), {
        method: 'GET',
        signal,
      });
      return unwrapNodePayload(parsed);
    },

    async renameNode(nodeId, displayName, signal) {
      const parsed = await requestJson<unknown>(encodeNodePath(nodeId), {
        method: 'PATCH',
        body: { displayName },
        signal,
      });
      return unwrapNodePayload(parsed);
    },

    async removeNode(nodeId, signal) {
      const parsed = await requestJson<unknown>(encodeNodePath(nodeId), {
        method: 'DELETE',
        signal,
      });
      return unwrapNodePayload(parsed);
    },

    async probeNode(nodeId, signal) {
      const parsed = await requestJson<unknown>(
        encodeNodePath(nodeId, '/probe'),
        {
          method: 'POST',
          body: {},
          signal,
        },
      );
      return unwrapNodePayload(parsed);
    },

    async setRunnerEnabled(nodeId, body, signal) {
      const parsed = await requestJson<unknown>(
        encodeNodePath(nodeId, '/runner'),
        {
          method: 'POST',
          body,
          signal,
        },
      );
      if (!isRecord(parsed) || typeof parsed['enabled'] !== 'boolean') {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid runner payload.',
        );
      }
      return { enabled: parsed['enabled'] };
    },

    async drainNode(nodeId, signal) {
      const parsed = await requestJson<unknown>(
        encodeNodePath(nodeId, '/drain'),
        {
          method: 'POST',
          body: {},
          signal,
        },
      );
      return unwrapNodePayload(parsed);
    },

    async enableNode(nodeId, signal) {
      const parsed = await requestJson<unknown>(
        encodeNodePath(nodeId, '/enable'),
        {
          method: 'POST',
          body: {},
          signal,
        },
      );
      return unwrapNodePayload(parsed);
    },

    async probeDirectory(nodeId, path, signal) {
      const result = await requestJson<unknown>(
        `${API_BASE_PATH}/probe-directory`,
        {
          method: 'POST',
          body: { nodeId, path },
          signal,
        },
      );
      if (!isRecord(result))
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid directory probe.',
        );
      return normalizeDirectoryProbe(result);
    },

    async listDirectory(nodeId, path, signal) {
      const result = await requestJson<unknown>(
        `${API_BASE_PATH}/list-directory`,
        {
          method: 'POST',
          body: { nodeId, path },
          signal,
        },
      );
      if (!isRecord(result) || !Array.isArray(result['directories'])) {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid directory listing.',
        );
      }
      const directories = result['directories']
        .filter(isRecord)
        .filter((item) => {
          const name = item['name'];
          const canonicalPath = item['canonicalPath'];
          return (
            typeof name === 'string' &&
            name.length > 0 &&
            name.length <= 255 &&
            name !== '.' &&
            name !== '..' &&
            !name.includes('/') &&
            !name.includes('\\') &&
            !Array.from(name).some((ch) => {
              const code = ch.charCodeAt(0);
              return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
            }) &&
            typeof canonicalPath === 'string' &&
            canonicalPath.length > 0
          );
        })
        .map((item) => ({
          name: item['name'] as string,
          canonicalPath: item['canonicalPath'] as string,
        }));
      return {
        ...normalizeDirectoryProbe(result),
        directories,
        truncated: result['truncated'] === true,
      };
    },

    async createWorkspace(request, signal) {
      return requestJson<PersonalWorkspaceRecord>(
        `${API_BASE_PATH}/workspaces`,
        {
          method: 'POST',
          body: {
            nodeId: request.nodeId,
            path: request.path,
            ...(request.displayName?.trim()
              ? { displayName: request.displayName.trim() }
              : {}),
            ...(request.isolationClass
              ? { isolationClass: request.isolationClass }
              : {}),
            ...(request.idempotencyKey
              ? { idempotencyKey: request.idempotencyKey }
              : {}),
          },
          signal,
        },
      );
    },

    async listWorkspaces(signal) {
      const response = await performFetch(`${API_BASE_PATH}/workspaces`, {
        method: 'GET',
        signal,
      });
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status === 501
      ) {
        return { supported: false, workspaces: [] };
      }
      const parsed = await readJsonSafe(response);
      if (!response.ok) {
        throw parseErrorPayload(response.status, parsed);
      }
      if (!isRecord(parsed) || !Array.isArray(parsed['workspaces'])) {
        return { supported: false, workspaces: [] };
      }
      return {
        supported: true,
        workspaces: parsed['workspaces'] as PersonalWorkspaceRecord[],
      };
    },

    async readWorkspaceGit(workspaceId, operation, signal) {
      const result = await requestJson<unknown>(
        `${API_BASE_PATH}/workspaces/${encodeURIComponent(workspaceId)}/git`,
        { method: 'POST', body: { operation }, signal },
      );
      const { branch, changed, diff, isWorktree } = isRecord(result)
        ? result
        : {};
      if (
        (branch !== null && (typeof branch !== 'string' || !branch)) ||
        typeof changed !== 'number' ||
        !Number.isSafeInteger(changed) ||
        changed < 0 ||
        (operation === 'status' &&
          isWorktree !== undefined &&
          typeof isWorktree !== 'boolean') ||
        (operation === 'diff' && typeof diff !== 'string')
      ) {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid Git result.',
        );
      }
      return {
        branch,
        changed,
        ...(operation === 'status' && typeof isWorktree === 'boolean'
          ? { isWorktree }
          : {}),
        ...(operation === 'diff' && typeof diff === 'string' ? { diff } : {}),
      };
    },

    ...createWorkerWorktreeMethods({
      postWorktree: (workspaceId, body, signal) =>
        requestJson<unknown>(
          `${API_BASE_PATH}/workspaces/${encodeURIComponent(workspaceId)}/worktree`,
          { method: 'POST', body, signal },
        ),
      invalidResponse: (message) =>
        new WorkerGatewayClientError(502, 'invalid_response', message),
    }),

    async manageWorkspace(workspaceId, action, signal) {
      const result = await requestJson<unknown>(
        `${API_BASE_PATH}/workspaces/${encodeURIComponent(workspaceId)}/manage`,
        { method: 'POST', body: action, signal },
      );
      if (!isRecord(result) || result['ok'] !== true) {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway did not confirm the workspace update.',
        );
      }
    },

    async previewPlacement(request = {}, signal) {
      const body: Record<string, unknown> = {};
      if (request.workspaceId?.trim()) {
        body['workspaceId'] = request.workspaceId.trim();
      }
      if (request.nodeId?.trim()) {
        body['nodeId'] = request.nodeId.trim();
      }
      if (
        request.requiredCapabilities &&
        request.requiredCapabilities.length > 0
      ) {
        body['requiredCapabilities'] = [...request.requiredCapabilities];
      }
      const requestedNodeIds =
        request.nodeIds && request.nodeIds.length > 0
          ? request.nodeIds
          : request.preferredNodeIds && request.preferredNodeIds.length > 0
            ? request.preferredNodeIds
            : undefined;
      if (requestedNodeIds) {
        body['nodeIds'] = [...requestedNodeIds];
      }
      const parsed = await requestJson<unknown>(
        `${API_BASE_PATH}/placement:preview`,
        {
          method: 'POST',
          body,
          signal,
        },
      );
      if (!isRecord(parsed)) {
        throw new WorkerGatewayClientError(
          502,
          'invalid_response',
          'Worker gateway returned an invalid placement preview payload.',
        );
      }
      const candidates = Array.isArray(parsed['candidates'])
        ? parsed['candidates']
            .map(normalizePlacementCandidate)
            .filter((item): item is PlacementPreviewCandidate => item !== null)
        : [];
      const selectedNodeId =
        typeof parsed['selectedNodeId'] === 'string' &&
        parsed['selectedNodeId'].trim()
          ? parsed['selectedNodeId']
          : null;
      const selectedReason =
        typeof parsed['selectedReason'] === 'string'
          ? parsed['selectedReason']
          : null;
      return {
        selectedNodeId,
        selectedReason,
        candidates,
      };
    },
  };
}
