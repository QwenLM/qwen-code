/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { computePhysicalKey, newHandleId, sha256Hex } from './crypto-utils.js';
import { GatewayError, isGatewayError } from './errors.js';
import {
  clampWorkerErrorStatus,
  isValidWorkerSuccessStatus,
  requireStrictOrigin,
} from './http-utils.js';
import { translateBootForWorker } from './path-mapping.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import { FILES_DIGEST } from './drain-receipt.js';
import type { GatewayStore } from './store.js';
import type { WorkerStreamRegistry } from './stream-registry.js';
import type { PersonalWorkspaceRecord, RuntimeLeaseRecord } from './types.js';
import type { WorkerService } from './worker-service.js';

const EXTERNAL_SHELL_CAPABILITY_DIGEST = `sha256:${sha256Hex(
  'managed-workspace-execution/1;external-shell/1',
)}`;

export type ProviderRuntimeState = 'RUNNING' | 'STARTING' | 'GONE' | 'UNKNOWN';
export type StorageContinuity = 'confirms' | 'denies' | 'unknown';
export type ExternalProviderHandle = string | Record<string, unknown>;

export interface ExternalProviderStorageEvidence {
  readonly storageRef: string;
  readonly mountRoot: string;
  readonly continuity: StorageContinuity;
}

export interface ExternalProviderResponse {
  readonly protocolVersion: 1;
  readonly handle: ExternalProviderHandle;
  readonly state: ProviderRuntimeState;
  readonly endpoint?: string;
  readonly storage?: ExternalProviderStorageEvidence;
}

export interface ProviderServiceOptions {
  readonly store: GatewayStore;
  readonly relay: RelayCoordinator;
  readonly streams: WorkerStreamRegistry;
  readonly workerService: WorkerService;
  readonly getProxyOrigin: () => string;
  readonly controlTimeoutMs?: number;
  readonly now?: () => number;
}

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const WORKSPACE_GIT_READ_OPERATIONS = new Set([
  'capabilities',
  'status',
  'diff',
  'diffFile',
  'log',
]);

function isValidWorkspaceRelativePath(value: string): boolean {
  if (value === '.') {
    return true;
  }
  if (
    value.length === 0 ||
    value.length > 1024 ||
    /^[a-zA-Z]:/.test(value) ||
    /[\\\p{Cc}\p{Cs}]/u.test(value)
  ) {
    return false;
  }
  return value.split('/').every((segment) => {
    const lower = segment.toLowerCase();
    return (
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      lower !== '.git' &&
      lower !== '.qwen-child-workspaces' &&
      !lower.startsWith('.qwen-managed-')
    );
  });
}

function extractWorkerErrorCode(reply: {
  readonly errorCode?: string;
  readonly body?: string;
}): string | null {
  if (typeof reply.errorCode === 'string' && reply.errorCode.length > 0) {
    return reply.errorCode;
  }
  if (reply.body) {
    try {
      const parsed = parseJsonObject(reply.body);
      if (typeof parsed['code'] === 'string' && parsed['code'].length > 0) {
        return parsed['code'];
      }
      const nested = asObject(parsed['error']);
      if (
        nested &&
        typeof nested['code'] === 'string' &&
        nested['code'].length > 0
      ) {
        return nested['code'];
      }
    } catch {
      return null;
    }
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

const MAX_HANDLE_DEPTH = 16;

function canonicalizeValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_HANDLE_DEPTH) {
    throw new GatewayError(
      400,
      'invalid_handle',
      'External runtime handle nesting exceeds maximum depth.',
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      Object.defineProperty(sorted, key, {
        value: canonicalizeValue(
          (value as Record<string, unknown>)[key],
          depth + 1,
        ),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

function normalizeHandle(
  value: unknown,
): { readonly key: string; readonly raw: ExternalProviderHandle } | null {
  const str = asNonEmptyString(value);
  if (str !== null) {
    return { key: `str:${str}`, raw: str };
  }
  const obj = asObject(value);
  if (obj !== null && Object.keys(obj).length > 0) {
    const canonical = canonicalizeValue(obj) as Record<string, unknown>;
    return { key: `json:${JSON.stringify(canonical)}`, raw: canonical };
  }
  return null;
}

function normalizeStoredHandleKey(stored: string): string {
  if (stored.startsWith('str:') || stored.startsWith('json:')) {
    return stored;
  }
  return `str:${stored}`;
}

function decodeStoredHandle(stored: string): ExternalProviderHandle {
  if (stored.startsWith('str:')) {
    return stored.slice('str:'.length);
  }
  if (stored.startsWith('json:')) {
    try {
      const parsed: unknown = JSON.parse(stored.slice('json:'.length));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to literal string if unparseable.
    }
  }
  return stored;
}

function requireProtocolVersionOne(body: Record<string, unknown>): void {
  if (body['protocolVersion'] !== 1) {
    throw new GatewayError(
      400,
      'invalid_protocol_version',
      'External provider requests must declare protocolVersion: 1.',
    );
  }
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to 502 error.
  }
  throw new GatewayError(
    502,
    'personal_worker_invalid_response',
    'Personal worker returned invalid JSON.',
  );
}

/**
 * Implements the Java `ExternalHttpRuntimeClient` contract (`/provision`,
 * `/observe`, `/reattach`) on top of Personal NAT Workers and translates
 * synthetic virtual `mountRoot` values (`/personal/<workspaceId>`) to real
 * host canonical paths.
 */
export class ExternalProviderService {
  readonly #store: GatewayStore;
  readonly #relay: RelayCoordinator;
  readonly #streams: WorkerStreamRegistry;
  readonly #workerService: WorkerService;
  readonly #getProxyOrigin: () => string;
  readonly #controlTimeoutMs: number;
  readonly #now: () => number;

  constructor(options: ProviderServiceOptions) {
    this.#store = options.store;
    this.#relay = options.relay;
    this.#streams = options.streams;
    this.#workerService = options.workerService;
    this.#getProxyOrigin = options.getProxyOrigin;
    this.#controlTimeoutMs =
      options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  async provision(
    body: Record<string, unknown>,
  ): Promise<ExternalProviderResponse> {
    requireProtocolVersionOne(body);
    const proxyOrigin = requireStrictOrigin(this.#getProxyOrigin());

    const scope = asObject(body['scope']);
    const bootObj = asObject(body['boot']);
    const bootContext =
      bootObj && bootObj['type'] !== 'boot'
        ? asObject(bootObj['context'])
        : null;
    const bootStorage =
      asObject(body['storage']) ??
      (bootObj ? asObject(bootObj['storage']) : null);

    const tenantId =
      asNonEmptyString(scope?.['tenantId']) ??
      asNonEmptyString(bootContext?.['tenantId']) ??
      asNonEmptyString(bootObj?.['tenantId']);
    const workspaceId =
      asNonEmptyString(scope?.['workspaceId']) ??
      asNonEmptyString(bootContext?.['workspaceId']) ??
      asNonEmptyString(bootObj?.['workspaceId']);
    const physicalKey = asNonEmptyString(bootStorage?.['physicalKey']);
    const storageProviderId = asNonEmptyString(bootStorage?.['providerId']);
    const rawRegistrationRevision = bootStorage?.['registrationRevision'];
    const scopeWorkspaceCwd = asNonEmptyString(scope?.['workspaceCwd']);

    if (!tenantId || (!workspaceId && !physicalKey)) {
      throw new GatewayError(
        400,
        'invalid_provision_request',
        'Provision request must identify tenantId and workspaceId or storage.physicalKey.',
      );
    }

    const workspace = this.#resolveWorkspace(
      tenantId,
      workspaceId,
      physicalKey,
    );
    if (!workspace) {
      throw new GatewayError(
        404,
        'external_storage_registration_not_found',
        'No registered personal workspace matches this provision request.',
      );
    }
    if (physicalKey && workspace.physicalKey !== physicalKey) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Provision storage physicalKey does not match the registered personal workspace.',
      );
    }
    if (storageProviderId && workspace.providerId !== storageProviderId) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Provision storage providerId does not match the registered personal workspace.',
      );
    }
    if (
      rawRegistrationRevision !== undefined &&
      rawRegistrationRevision !== workspace.registrationRevision
    ) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Provision storage registrationRevision does not match the registered personal workspace.',
      );
    }
    if (scopeWorkspaceCwd && scopeWorkspaceCwd !== workspace.virtualMountRoot) {
      throw new GatewayError(
        409,
        'external_storage_scope_mismatch',
        'Provision scope workspaceCwd does not match the registered virtual mountRoot.',
      );
    }

    const node = this.#store.findNodeById(workspace.tenantId, workspace.nodeId);
    if (
      !node ||
      node.status !== 'ACTIVE' ||
      node.actorId !== workspace.actorId
    ) {
      throw new GatewayError(
        409,
        'personal_worker_inactive',
        'Owning personal worker device is no longer active.',
      );
    }
    const online = this.#workerService.isNodeOnline(
      node,
      this.#streams.hasActiveStream(node.tenantId, node.nodeId),
    );
    if (!online) {
      throw new GatewayError(
        503,
        'personal_worker_offline',
        'Personal worker device is currently offline.',
      );
    }

    const requestedCapabilityDigest =
      asNonEmptyString(bootObj?.['capabilityDigest']) ??
      asNonEmptyString(scope?.['capabilityDigest']) ??
      asNonEmptyString(bootContext?.['capabilityDigest']);
    if (
      requestedCapabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST &&
      !node.capabilities.includes('fg-shell/1')
    ) {
      throw new GatewayError(
        409,
        'personal_worker_shell_disabled',
        'Owning personal worker does not allow foreground Shell (--no-shell).',
      );
    }

    const translated = translateBootForWorker(
      body['boot'],
      workspace.virtualMountRoot,
      workspace.canonicalRoot,
    );
    if (
      translated.tenantId !== workspace.tenantId ||
      translated.workspaceId !== workspace.workspaceId
    ) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Boot tenantId/workspaceId does not match the registered personal workspace.',
      );
    }

    const normalizedHandle = normalizeHandle(body['handle']);
    const generatedHandle = newHandleId();
    const handleKey = normalizedHandle
      ? normalizedHandle.key
      : `str:${generatedHandle}`;
    const handleValue: ExternalProviderHandle = normalizedHandle
      ? normalizedHandle.raw
      : generatedHandle;
    const existingByHandle = normalizedHandle
      ? this.#findLeaseByNormalizedHandle(normalizedHandle)
      : this.#store.findLeaseByHandle(handleKey);
    if (
      existingByHandle &&
      (existingByHandle.leaseId !== translated.leaseId ||
        existingByHandle.tenantId !== workspace.tenantId ||
        existingByHandle.workspaceId !== workspace.workspaceId)
    ) {
      throw new GatewayError(
        409,
        'handle_conflict',
        'Provision handle is already bound to a different runtime lease or workspace.',
      );
    }
    const provisionRequestId =
      asNonEmptyString(body['provisionRequestId']) ??
      translated.provisionRequestId;
    const identity = asNonEmptyString(body['identity']);

    const existingByLeaseId = this.#store.findLeaseById(translated.leaseId);
    if (
      existingByLeaseId &&
      (existingByLeaseId.tenantId !== workspace.tenantId ||
        existingByLeaseId.identity !== identity ||
        existingByLeaseId.leaseEpoch !== translated.leaseEpoch ||
        existingByLeaseId.runtimeIncarnation !==
          translated.runtimeIncarnation ||
        existingByLeaseId.runtimeInstanceId !== translated.runtimeInstanceId ||
        existingByLeaseId.leaseTokenHash !== sha256Hex(translated.leaseToken) ||
        existingByLeaseId.provisionRequestId !== provisionRequestId ||
        existingByLeaseId.storageRef !== workspace.storageRef ||
        existingByLeaseId.registrationRevision !==
          workspace.registrationRevision ||
        existingByLeaseId.nodeId !== workspace.nodeId ||
        existingByLeaseId.actorId !== workspace.actorId ||
        existingByLeaseId.state === 'STOPPED' ||
        existingByLeaseId.workspaceId !== workspace.workspaceId ||
        normalizeStoredHandleKey(existingByLeaseId.handle) !== handleKey)
    ) {
      throw new GatewayError(
        409,
        'lease_conflict',
        'Lease ID is already bound to a different workspace or provision handle.',
      );
    }
    const reply = await this.#relay.send(node.tenantId, node.nodeId, {
      kind: 'PROVISION',
      method: 'POST',
      path: '/provision',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canonicalRoot: workspace.canonicalRoot,
        boot: translated.workerBoot,
        externalStorage: {
          kind: 'external',
          physicalKey: workspace.physicalKey,
          aliasPath: workspace.virtualMountRoot,
          mountRoot: workspace.virtualMountRoot,
          registrationRevision: workspace.registrationRevision,
        },
      }),
      timeoutMs: this.#controlTimeoutMs,
    });
    if (!isValidWorkerSuccessStatus(reply.status)) {
      throw new GatewayError(
        clampWorkerErrorStatus(reply.status, 503),
        reply.errorCode ?? 'personal_worker_provision_failed',
        'Personal worker failed to start local runtime worker.',
      );
    }

    const ready = parseJsonObject(reply.body);
    if (
      ready['runtimeInstanceId'] !== translated.runtimeInstanceId ||
      ready['runtimeIncarnation'] !== translated.runtimeIncarnation ||
      ready['leaseId'] !== translated.leaseId ||
      (ready['epoch'] !== undefined && ready['epoch'] !== translated.leaseEpoch)
    ) {
      throw new GatewayError(
        502,
        'personal_worker_attestation_mismatch',
        'Personal worker ready envelope did not match the provisioned boot document.',
      );
    }

    const now = this.#now();
    const leaseRecord: RuntimeLeaseRecord = {
      filesDrain:
        requestedCapabilityDigest === FILES_DIGEST &&
        workspace.isolationClass === 'session' &&
        scope?.['isolationClass'] === 'session' &&
        (scope?.['capabilityDigest'] === undefined ||
          scope['capabilityDigest'] === FILES_DIGEST),
      leaseId: translated.leaseId,
      leaseTokenHash: sha256Hex(translated.leaseToken),
      leaseEpoch: translated.leaseEpoch,
      handle: handleKey,
      runtimeInstanceId: translated.runtimeInstanceId,
      runtimeIncarnation: translated.runtimeIncarnation,
      provisionRequestId,
      identity,
      tenantId: workspace.tenantId,
      actorId: workspace.actorId,
      workspaceId: workspace.workspaceId,
      nodeId: workspace.nodeId,
      canonicalRoot: workspace.canonicalRoot,
      virtualMountRoot: workspace.virtualMountRoot,
      providerId: workspace.providerId,
      physicalKey: workspace.physicalKey,
      registrationRevision: workspace.registrationRevision,
      storageRef: workspace.storageRef,
      state: 'RUNNING',
      createdAt: now,
      updatedAt: now,
    };
    let bindingCurrent = false;
    this.#store.runInTransaction(() => {
      bindingCurrent = this.#bindingIsCurrent(leaseRecord);
      if (bindingCurrent) {
        this.#store.upsertLease(leaseRecord);
      }
    });
    if (!bindingCurrent) {
      try {
        await this.#relay.send(node.tenantId, node.nodeId, {
          kind: 'STOP',
          method: 'POST',
          path: '/stop',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            runtimeInstanceId: translated.runtimeInstanceId,
          }),
          timeoutMs: this.#controlTimeoutMs,
        });
      } catch {
        // Best-effort stop compensation; the lease was never persisted.
      }
      throw new GatewayError(
        409,
        'workspace_changed',
        'Workspace binding changed during provision.',
      );
    }

    return {
      protocolVersion: 1,
      handle: handleValue,
      state: 'RUNNING',
      endpoint: proxyOrigin,
      storage: {
        storageRef: workspace.storageRef,
        mountRoot: workspace.virtualMountRoot,
        continuity: 'confirms',
      },
    };
  }

  async observe(
    body: Record<string, unknown>,
  ): Promise<ExternalProviderResponse> {
    requireProtocolVersionOne(body);
    const normalizedHandle = normalizeHandle(body['handle']);
    const provisionRequestId = asNonEmptyString(body['provisionRequestId']);
    if (!normalizedHandle && !provisionRequestId) {
      throw new GatewayError(
        400,
        'invalid_observe_request',
        'Observe request requires handle or provisionRequestId.',
      );
    }

    const lease =
      (normalizedHandle
        ? this.#findLeaseByNormalizedHandle(normalizedHandle)
        : null) ??
      (provisionRequestId
        ? this.#store.findLeaseByProvisionRequestId(provisionRequestId)
        : null);
    if (!lease) {
      return {
        protocolVersion: 1,
        handle: normalizedHandle ? normalizedHandle.raw : provisionRequestId!,
        state: 'GONE',
      };
    }

    const identity = asNonEmptyString(body['identity']);
    if (identity && lease.identity && identity !== lease.identity) {
      return {
        protocolVersion: 1,
        handle: decodeStoredHandle(lease.handle),
        state: 'GONE',
      };
    }

    return this.#observeLease(lease);
  }

  async reattach(
    body: Record<string, unknown>,
  ): Promise<ExternalProviderResponse> {
    requireProtocolVersionOne(body);
    const normalizedHandle = normalizeHandle(body['handle']);
    const provisionRequestId = asNonEmptyString(body['provisionRequestId']);
    if (!normalizedHandle) {
      throw new GatewayError(
        400,
        'invalid_reattach_request',
        'Reattach request requires handle.',
      );
    }

    const lease =
      this.#findLeaseByNormalizedHandle(normalizedHandle) ??
      (provisionRequestId
        ? this.#store.findLeaseByProvisionRequestId(provisionRequestId)
        : null);
    if (!lease) {
      return {
        protocolVersion: 1,
        handle: normalizedHandle.raw,
        state: 'GONE',
      };
    }

    const identity = asNonEmptyString(body['identity']);
    if (identity && lease.identity && identity !== lease.identity) {
      return {
        protocolVersion: 1,
        handle: decodeStoredHandle(lease.handle),
        state: 'GONE',
      };
    }

    const requestedEndpoint = asNonEmptyString(body['endpoint']);
    const proxyOrigin = requireStrictOrigin(this.#getProxyOrigin());
    if (requestedEndpoint) {
      const normalizedRequested = requireStrictOrigin(requestedEndpoint);
      if (normalizedRequested !== proxyOrigin) {
        // Endpoint identity changed beyond this gateway origin; do not forge adoption.
        return {
          protocolVersion: 1,
          handle: decodeStoredHandle(lease.handle),
          state: 'GONE',
        };
      }
    }

    // Reattach only adopts the exact original live runtime; it never replaces a GONE runtime.
    return this.#observeLease(lease);
  }

  #bindingIsCurrent(lease: RuntimeLeaseRecord): boolean {
    const workspace = this.#store.findWorkspaceById(
      lease.tenantId,
      lease.workspaceId,
    );
    return (
      workspace?.registrationRevision === lease.registrationRevision &&
      workspace.storageRef === lease.storageRef
    );
  }

  async #observeLease(
    lease: RuntimeLeaseRecord,
  ): Promise<ExternalProviderResponse> {
    const publicHandle = decodeStoredHandle(lease.handle);
    if (lease.state === 'STOPPED') {
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'GONE',
      };
    }

    const node = this.#store.findNodeById(lease.tenantId, lease.nodeId);
    if (
      !this.#bindingIsCurrent(lease) ||
      !node ||
      node.status !== 'ACTIVE' ||
      node.actorId !== lease.actorId
    ) {
      this.#store.updateLeaseState(lease.leaseId, 'STOPPED', this.#now());
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'GONE',
      };
    }

    const online = this.#workerService.isNodeOnline(
      node,
      this.#streams.hasActiveStream(node.tenantId, node.nodeId),
    );
    if (!online) {
      // Worker is offline: report UNKNOWN without `storage` so Java keeps ownership
      // adoptable while waiting for the personal machine to reconnect.
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'UNKNOWN',
      };
    }

    let reply;
    try {
      reply = await this.#relay.send(node.tenantId, node.nodeId, {
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtimeInstanceId: lease.runtimeInstanceId,
          runtimeIncarnation: lease.runtimeIncarnation,
        }),
        timeoutMs: this.#controlTimeoutMs,
      });
    } catch (error) {
      if (isGatewayError(error) && error.status === 503) {
        return {
          protocolVersion: 1,
          handle: publicHandle,
          state: 'UNKNOWN',
        };
      }
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'UNKNOWN',
      };
    }

    if (!isValidWorkerSuccessStatus(reply.status)) {
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'UNKNOWN',
      };
    }

    let observed: Record<string, unknown>;
    try {
      observed = parseJsonObject(reply.body);
    } catch {
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'UNKNOWN',
      };
    }

    const workerState = asNonEmptyString(observed['state']) ?? 'unknown';
    const observedRuntimeId = asNonEmptyString(observed['runtimeInstanceId']);
    const observedIncarnation = asNonEmptyString(
      observed['runtimeIncarnation'],
    );

    if (workerState === 'absent') {
      this.#store.updateLeaseState(lease.leaseId, 'STOPPED', this.#now());
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'GONE',
      };
    }

    if (workerState === 'alive') {
      if (
        !this.#bindingIsCurrent(lease) ||
        observedRuntimeId !== lease.runtimeInstanceId ||
        observedIncarnation !== lease.runtimeIncarnation
      ) {
        this.#store.updateLeaseState(lease.leaseId, 'STOPPED', this.#now());
        return {
          protocolVersion: 1,
          handle: publicHandle,
          state: 'GONE',
        };
      }
      const proxyOrigin = requireStrictOrigin(this.#getProxyOrigin());
      return {
        protocolVersion: 1,
        handle: publicHandle,
        state: 'RUNNING',
        endpoint: proxyOrigin,
        storage: {
          storageRef: lease.storageRef,
          mountRoot: lease.virtualMountRoot,
          continuity: 'confirms',
        },
      };
    }

    return {
      protocolVersion: 1,
      handle: publicHandle,
      state: 'UNKNOWN',
    };
  }

  async #relayWorkspaceRead(
    body: Record<string, unknown>,
    kind: 'files' | 'git',
  ) {
    requireProtocolVersionOne(body);

    const scope = asObject(body['scope']);
    const storage = asObject(body['storage']);
    const request = asObject(body[kind]);
    const files = kind === 'files';

    const field = (value: unknown) => {
      const text = asNonEmptyString(value);
      return files && value !== text ? null : text;
    };
    const tenantId = field(scope?.['tenantId']);
    const workspaceId = field(scope?.['workspaceId']);
    const cwdRelative =
      typeof scope?.['cwdRelative'] === 'string' ? scope['cwdRelative'] : null;
    const storageProviderId = field(storage?.['providerId']);
    const physicalKey = field(storage?.['physicalKey']);
    const rawRegistrationRevision = storage?.['registrationRevision'];
    const storageMountRoot = field(storage?.['mountRoot']);
    const operation = field(request?.['operation']);
    const target =
      operation === 'query' ? request?.['directory'] : request?.['path'];

    if (
      !tenantId ||
      !workspaceId ||
      !cwdRelative ||
      !isValidWorkspaceRelativePath(cwdRelative) ||
      !storageProviderId ||
      !physicalKey ||
      typeof rawRegistrationRevision !== 'number' ||
      !Number.isSafeInteger(rawRegistrationRevision) ||
      rawRegistrationRevision < 1 ||
      !storageMountRoot ||
      !request ||
      request['protocolVersion'] !== 1 ||
      !operation ||
      (files
        ? !asNonEmptyString(scope?.['actorId']) ||
          typeof target !== 'string' ||
          !isValidWorkspaceRelativePath(target) ||
          !(
            operation === 'read' ||
            (operation === 'query' && request['query'] === '')
          )
        : !WORKSPACE_GIT_READ_OPERATIONS.has(operation))
    ) {
      throw new GatewayError(
        400,
        'invalid_request',
        'Workspace read request is invalid.',
      );
    }

    const workspace = this.#store.findWorkspaceById(tenantId, workspaceId);
    if (!workspace || (files && workspace.actorId !== scope?.['actorId'])) {
      throw new GatewayError(
        404,
        'external_storage_registration_not_found',
        'No registered personal workspace matches this workspace read.',
      );
    }
    if (
      workspace.physicalKey !== physicalKey ||
      workspace.providerId !== storageProviderId ||
      workspace.registrationRevision !== rawRegistrationRevision ||
      (files &&
        computePhysicalKey(
          tenantId,
          workspace.actorId,
          workspace.nodeId,
          workspace.canonicalRoot,
        ) !== physicalKey)
    ) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Workspace storage registration does not match the registered personal workspace.',
      );
    }
    if (workspace.virtualMountRoot !== storageMountRoot) {
      throw new GatewayError(
        409,
        'external_storage_scope_mismatch',
        'Workspace mountRoot does not match the registered virtual mountRoot.',
      );
    }

    const node = this.#store.findNodeById(workspace.tenantId, workspace.nodeId);
    if (
      !node ||
      node.status !== 'ACTIVE' ||
      node.actorId !== workspace.actorId
    ) {
      throw new GatewayError(
        409,
        'personal_worker_inactive',
        'Owning personal worker device is no longer active.',
      );
    }
    const online = this.#workerService.isNodeOnline(
      node,
      this.#streams.hasActiveStream(node.tenantId, node.nodeId),
    );
    if (!online) {
      throw new GatewayError(
        503,
        'personal_worker_offline',
        'Personal worker device is currently offline.',
      );
    }
    if (
      files &&
      (!workspace.markerId || !node.capabilities.includes('workspace/files/1'))
    ) {
      throw new GatewayError(
        409,
        'workspace_files_unsupported',
        'Worker does not support file previews.',
      );
    }
    if (!files && !node.capabilities.includes('workspace/git/1')) {
      throw new GatewayError(
        409,
        'workspace_git_unsupported',
        'Owning personal worker does not support Workspace Git read.',
      );
    }

    const reply = await this.#relay.send(node.tenantId, node.nodeId, {
      kind: files ? 'WORKSPACE_FILES' : 'WORKSPACE_GIT',
      method: 'POST',
      path: `/workspace-${kind}`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        canonicalRoot: workspace.canonicalRoot,
        ...(files && { markerId: workspace.markerId }),
        cwdRelative,
        [kind]: request,
      }),
      timeoutMs: this.#controlTimeoutMs,
    });

    const latestWorkspace = this.#store.findWorkspaceById(
      workspace.tenantId,
      workspace.workspaceId,
    );
    if (
      !latestWorkspace ||
      latestWorkspace.physicalKey !== workspace.physicalKey ||
      latestWorkspace.providerId !== workspace.providerId ||
      latestWorkspace.registrationRevision !== workspace.registrationRevision ||
      latestWorkspace.virtualMountRoot !== workspace.virtualMountRoot ||
      (files && latestWorkspace.markerId !== workspace.markerId) ||
      latestWorkspace.canonicalRoot !== workspace.canonicalRoot ||
      latestWorkspace.nodeId !== workspace.nodeId ||
      latestWorkspace.actorId !== workspace.actorId
    ) {
      throw new GatewayError(
        409,
        'external_storage_registration_mismatch',
        'Personal workspace registration changed during workspace read.',
      );
    }
    const latestNode = this.#store.findNodeById(
      workspace.tenantId,
      workspace.nodeId,
    );
    if (
      !latestNode ||
      latestNode.status !== 'ACTIVE' ||
      latestNode.actorId !== workspace.actorId ||
      (files &&
        (latestNode.tokenGeneration !== node.tokenGeneration ||
          latestNode.agentBootId !== node.agentBootId ||
          latestNode.activeConnectionId !== node.activeConnectionId ||
          !latestNode.capabilities.includes('workspace/files/1') ||
          !this.#workerService.isNodeOnline(
            latestNode,
            this.#streams.hasActiveStream(node.tenantId, node.nodeId),
          )))
    ) {
      throw new GatewayError(
        409,
        'personal_worker_inactive',
        'Owning personal worker device is no longer active.',
      );
    }
    return reply;
  }

  async workspaceFiles(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reply = await this.#relayWorkspaceRead(body, 'files');
    if (
      reply.status === 200 &&
      reply.body &&
      Buffer.byteLength(reply.body) <= 64 * 1024
    ) {
      const files = asObject(parseJsonObject(reply.body)['files']);
      if (files?.['protocolVersion'] === 1) {
        delete files['maxUploadBytes'];
        delete files['maxEditBytes'];
        return { files };
      }
    }
    if (reply.status === 404 || reply.status === 501) {
      throw new GatewayError(
        409,
        'workspace_files_unsupported',
        'Worker does not support file previews.',
      );
    }
    const status = [400, 409, 503].includes(reply.status) ? reply.status : 502;
    throw new GatewayError(
      status,
      'workspace_file_unavailable',
      'Worker file preview is unavailable.',
    );
  }

  async workspaceGit(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reply = await this.#relayWorkspaceRead(body, 'git');
    if (reply.status === 200) {
      try {
        return parseJsonObject(reply.body);
      } catch {
        throw new GatewayError(
          502,
          'workspace_git_unavailable',
          'Personal worker returned an invalid Workspace Git response.',
        );
      }
    }
    if (reply.status === 400) {
      throw new GatewayError(
        400,
        'invalid_request',
        'Personal worker rejected the Workspace Git request.',
      );
    }
    if (reply.status === 404 || reply.status === 501) {
      throw new GatewayError(
        409,
        'workspace_git_unsupported',
        'Owning personal worker does not support Workspace Git read.',
      );
    }
    if (reply.status === 409) {
      const workerCode = extractWorkerErrorCode(reply);
      if (workerCode === 'workspace_git_scope_invalid') {
        throw new GatewayError(
          409,
          'workspace_git_scope_invalid',
          'Personal worker Workspace Git scope is invalid.',
        );
      }
      throw new GatewayError(
        409,
        'workspace_git_unsupported',
        'Owning personal worker does not support Workspace Git read.',
      );
    }
    if (reply.status === 503) {
      throw new GatewayError(
        503,
        reply.errorCode ?? 'workspace_git_unavailable',
        'Personal worker Workspace Git access is temporarily unavailable.',
      );
    }
    throw new GatewayError(
      502,
      'workspace_git_unavailable',
      'Personal worker Workspace Git request failed.',
    );
  }

  #findLeaseByNormalizedHandle(normalized: {
    readonly key: string;
    readonly raw: ExternalProviderHandle;
  }): RuntimeLeaseRecord | null {
    const byKey = this.#store.findLeaseByHandle(normalized.key);
    if (byKey) {
      return byKey;
    }
    if (
      typeof normalized.raw === 'string' &&
      !normalized.raw.startsWith('json:') &&
      !normalized.raw.startsWith('str:')
    ) {
      return this.#store.findLeaseByHandle(normalized.raw);
    }
    return null;
  }

  #resolveWorkspace(
    tenantId: string,
    workspaceId: string | null,
    physicalKey: string | null,
  ): PersonalWorkspaceRecord | null {
    if (workspaceId) {
      return this.#store.findWorkspaceById(tenantId, workspaceId);
    }
    if (physicalKey) {
      return this.#store.findWorkspaceByPhysicalKey(tenantId, physicalKey);
    }
    return null;
  }
}
