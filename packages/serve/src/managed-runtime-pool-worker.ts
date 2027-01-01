/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import { acquireSessionScannerWorkerLifecycle } from '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js';
import { WorkerOutboxBudget } from './managed-background-delivery.js';
import type { ManagedExternalPublication } from './managed-external-publication.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import { createManagedRuntimeHttpApp } from './managed-runtime-http.js';
import {
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  ownedManagedRuntimeRouteGate,
} from './managed-runtime-attestation-contract.js';
import {
  parseManagedContextBoot,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { registerManagedContextRoutes } from './managed-context-worker.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isWorkspaceToolCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  MANAGED_USER_SHELL_WORKER_ROUTE,
} from './managed-runtime-route-definitions.js';
import type { ManagedRuntimeTerminals } from './managed-runtime-terminal.js';
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import { resolveManagedRuntimeWorkerRoutePlan } from './managed-runtime-worker-routes.js';

export const MANAGED_RUNTIME_POOL_ATTEST_PATH =
  '/internal/managed-runtime-pool/v1/attest';
export const MANAGED_RUNTIME_POOL_REGISTER_PATH =
  '/internal/managed-runtime-pool/v1/contexts/register';
export const MANAGED_RUNTIME_POOL_UNREGISTER_PATH =
  '/internal/managed-runtime-pool/v1/contexts/unregister';
export const MAX_MANAGED_RUNTIME_POOL_SLOTS = 16;

const POOL_CONTROL_BODY_LIMIT_BYTES = 32 * 1024;
const POOL_BOOT_KEYS = Object.freeze([
  'physicalWorkerId',
  'physicalWorkerIncarnation',
  'token',
  'type',
  'version',
]);
const EXTERNAL_POOL_BOOT_KEYS = Object.freeze(
  [...POOL_BOOT_KEYS, 'tenantId'].sort(),
);
const ATTEST_REQUEST_KEYS = Object.freeze([
  'physicalWorkerId',
  'physicalWorkerIncarnation',
  'protocolVersion',
]);
const REGISTER_REQUEST_KEYS = Object.freeze(['boot', 'protocolVersion']);
const EXTERNAL_REGISTER_REQUEST_KEYS = Object.freeze([
  'context',
  'protocolVersion',
]);
/** Names a directory beside the pool boot file; never a path. */
const EXTERNAL_CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STOP_DRAINED_PATH = EXTERNAL_PUBLICATION_ROUTES.find(
  (route) => route.key === 'stop-drained',
)?.path;
const UNREGISTER_REQUEST_KEYS = Object.freeze([
  'epoch',
  'leaseId',
  'protocolVersion',
  'runtimeIncarnation',
  'runtimeInstanceId',
]);
const RETIRE_REQUEST_KEYS = ['closeIfEmpty', ...UNREGISTER_REQUEST_KEYS];
const POOL_CONTROL_PATHS = new Set<string>([
  MANAGED_RUNTIME_POOL_ATTEST_PATH,
  MANAGED_RUNTIME_POOL_REGISTER_PATH,
  MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
]);
const INVALID_POOL_BOOT =
  'Managed Runtime pool worker boot payload is invalid.';
const INVALID_POOL_REQUEST = 'Managed Runtime pool request is invalid.';

export interface ManagedRuntimePoolBoot {
  readonly type: 'pool-boot';
  readonly version: 1;
  readonly token: string;
  readonly physicalWorkerId: string;
  readonly physicalWorkerIncarnation: string;
  /** Only a pool of external bindings has one; it serves no other tenant. */
  readonly tenantId?: string;
}

export interface ManagedRuntimePoolReady {
  readonly type: 'pool-ready';
  readonly version: 1;
  readonly physicalWorkerId: string;
  readonly physicalWorkerIncarnation: string;
  readonly url: string;
}

export interface ManagedRuntimePoolWorkerHandle {
  readonly ready: ManagedRuntimePoolReady;
  readonly close: () => Promise<void>;
}

/** What one slot runs, apart from the identity that it serves. */
interface SlotRuntime {
  readonly handler: RequestListener;
  readonly terminals?: ManagedRuntimeTerminals;
  readonly publication?: ManagedExternalPublication;
  /** The slot is known, but this process could not bring it back. */
  readonly unavailable?: boolean;
  readonly close: () => Promise<void>;
}

interface PoolSlot extends SlotRuntime {
  readonly boot: ManagedContextBoot;
  readonly canonicalBoot: string;
  readonly identityKey: string;
  readonly tokenHash: string;
  readonly tokenBytes: Buffer;
  closed?: boolean;
}

interface PoolAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function refusal(status: number, code: string, error: string): PoolAnswer {
  return { status, body: { code, error } };
}

const INVALID_REQUEST = refusal(
  400,
  'managed_runtime_attestation_invalid',
  INVALID_POOL_REQUEST,
);
const POOL_CLOSING = refusal(
  503,
  'managed_runtime_pool_closing',
  'Managed Runtime pool worker is closing.',
);
const POOL_FULL = refusal(
  503,
  'managed_runtime_pool_full',
  'Managed Runtime pool worker has reached its maximum slot capacity.',
);
const IDENTITY_CLOSING = refusal(
  503,
  'managed_runtime_pool_identity_closing',
  'Managed Runtime pool slot identity is closing and cannot be replayed.',
);
const BINDING_DRAINED = refusal(
  409,
  'managed_runtime_pool_drained',
  'This binding was drained and cannot be served again.',
);

const UNAVAILABLE_SLOT: SlotRuntime = {
  unavailable: true,
  // The Broker takes a 401 or 409 of an attestation for another identity and
  // blocks the binding. A 503 is retried, and for every other route this 409
  // proves that the call did not start.
  handler: (req, res) =>
    req.url?.endsWith('/attest')
      ? writeJson(res, 503, {
          code: 'managed_runtime_unavailable',
          error: 'Managed Runtime slot is unavailable.',
        })
      : writeJson(res, 409, {
          code: 'managed_context_unavailable',
          error: 'Managed Runtime slot is unavailable.',
        }),
  close: async () => {},
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  record: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(record).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, index) => key === expected[index])
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hashSecret(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function constantTimeEqual(expected: Buffer, presented: string): boolean {
  const actual = Buffer.from(presented, 'utf8');
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers['authorization'];
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice('Bearer '.length);
  return token.length > 0 ? token : null;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function slotIdentityKey(
  runtimeInstanceId: string,
  runtimeIncarnation: string,
  leaseId: string,
  epoch: number,
): string {
  return `${runtimeInstanceId}\0${runtimeIncarnation}\0${leaseId}\0${epoch}`;
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function parseManagedRuntimePoolBoot(
  value: unknown,
): ManagedRuntimePoolBoot {
  if (
    !isPlainObject(value) ||
    !hasExactKeys(
      value,
      Object.hasOwn(value, 'tenantId')
        ? EXTERNAL_POOL_BOOT_KEYS
        : POOL_BOOT_KEYS,
    )
  ) {
    throw new Error(INVALID_POOL_BOOT);
  }
  if (
    value['type'] !== 'pool-boot' ||
    value['version'] !== 1 ||
    !isValidToken(value['token']) ||
    !isNonEmptyString(value['physicalWorkerId']) ||
    !isNonEmptyString(value['physicalWorkerIncarnation']) ||
    (Object.hasOwn(value, 'tenantId') && !isNonEmptyString(value['tenantId']))
  ) {
    throw new Error(INVALID_POOL_BOOT);
  }
  return Object.freeze({
    type: 'pool-boot',
    version: 1,
    token: value['token'],
    physicalWorkerId: value['physicalWorkerId'],
    physicalWorkerIncarnation: value['physicalWorkerIncarnation'],
    ...(isNonEmptyString(value['tenantId'])
      ? { tenantId: value['tenantId'] }
      : {}),
  });
}

function registrationReceipt(
  pool: ManagedRuntimePoolBoot,
  boot: ManagedContextBoot,
  liveContextCount: number,
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    physicalWorkerId: pool.physicalWorkerId,
    physicalWorkerIncarnation: pool.physicalWorkerIncarnation,
    runtimeInstanceId: boot.runtimeInstanceId,
    runtimeIncarnation: boot.runtimeIncarnation,
    leaseId: boot.leaseId,
    epoch: boot.epoch,
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    workspaceGeneration: boot.workspaceGeneration,
    mountRoot: boot.mountRoot,
    capabilityDigest: boot.capabilityDigest,
    isolationClass: boot.isolationClass,
    contextCount: liveContextCount,
  };
}

/** Whether one directory is the other one or contains it. */
function directoriesOverlap(left: string, right: string): boolean {
  return (
    `${left}/`.startsWith(`${right}/`) || `${right}/`.startsWith(`${left}/`)
  );
}

export interface ManagedRuntimeExternalPool {
  readonly port: number;
  /** Holds one private directory for each binding, named by the provider. */
  readonly contextsDirectory: string;
  readonly readBoot: (bootPath: string) => Promise<ManagedExternalContextBoot>;
  readonly passthroughEnv?: readonly string[];
}

export async function startManagedRuntimePoolWorker(
  rawBoot: ManagedRuntimePoolBoot,
  options?: {
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly observationEnabled?: boolean;
    readonly external?: ManagedRuntimeExternalPool;
  },
): Promise<ManagedRuntimePoolWorkerHandle> {
  const poolBoot = parseManagedRuntimePoolBoot(rawBoot);
  const external = options?.external;
  if ((external === undefined) !== (poolBoot.tenantId === undefined)) {
    throw new Error(INVALID_POOL_BOOT);
  }
  const workerEnv = options?.env ?? {};
  const observationEnabled = options?.observationEnabled === true;
  const poolTokenBytes = Buffer.from(poolBoot.token, 'utf8');
  const poolTokenHash = hashSecret(poolBoot.token);
  const slotsByTokenHash = new Map<string, PoolSlot>();
  const slotsByIdentity = new Map<string, PoolSlot>();
  // Slots removed from the live maps whose close() has not yet succeeded stay
  // here so a register replay can never receive a receipt for a fenced slot.
  const closingSlots = new Map<string, PoolSlot>();
  const closingPromises = new Map<string, Promise<void>>();
  const registering = new Map<string, Promise<void>>();
  const registeringMounts = new Set<string>();
  let isClosing = false;

  const closeSlot = async (slot: PoolSlot): Promise<void> => {
    if (slot.closed) {
      return;
    }
    await slot.close();
    slot.closed = true;
  };

  /** A drained or unavailable slot runs nothing, so it takes no place. */
  const liveSlots = (): PoolSlot[] =>
    [...slotsByIdentity.values()].filter(
      (slot) => !slot.unavailable && !slot.publication?.isDrained,
    );

  const commitSlot = (
    boot: ManagedContextBoot,
    runtime: SlotRuntime,
  ): PoolAnswer => {
    const slot: PoolSlot = {
      ...runtime,
      boot,
      canonicalBoot: JSON.stringify(canonicalize(boot)),
      identityKey: slotIdentityKey(
        boot.runtimeInstanceId,
        boot.runtimeIncarnation,
        boot.leaseId,
        boot.epoch,
      ),
      tokenHash: hashSecret(boot.token),
      tokenBytes: Buffer.from(boot.token, 'utf8'),
    };
    const replaced = slotsByIdentity.get(slot.identityKey);
    if (replaced) slotsByTokenHash.delete(replaced.tokenHash);
    slotsByIdentity.set(slot.identityKey, slot);
    slotsByTokenHash.set(slot.tokenHash, slot);
    return {
      status: 200,
      body: registrationReceipt(poolBoot, boot, liveSlots().length),
    };
  };

  const requirePoolAuth: RequestHandler = (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token || !constantTimeEqual(poolTokenBytes, token)) {
      res.status(401).json({
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime pool authorization failed.',
      });
      return;
    }
    if (req.headers['cache-control'] !== 'no-store') {
      res.status(400).json({
        code: 'managed_runtime_attestation_invalid',
        error: INVALID_POOL_REQUEST,
      });
      return;
    }
    next();
  };

  const controlApp = createManagedRuntimeHttpApp();
  controlApp.disable('x-powered-by');
  const bodyParser = managedRuntimeJsonBody(POOL_CONTROL_BODY_LIMIT_BYTES);

  controlApp.post(
    MANAGED_RUNTIME_POOL_ATTEST_PATH,
    managedRuntimeNoStore,
    requirePoolAuth,
    bodyParser,
    (req: Request, res: Response) => {
      if (
        !isPlainObject(req.body) ||
        !hasExactKeys(req.body, ATTEST_REQUEST_KEYS) ||
        req.body['protocolVersion'] !== 1 ||
        !isNonEmptyString(req.body['physicalWorkerId']) ||
        !isNonEmptyString(req.body['physicalWorkerIncarnation'])
      ) {
        res.status(400).json({
          code: 'managed_runtime_attestation_invalid',
          error: INVALID_POOL_REQUEST,
        });
        return;
      }
      if (
        req.body['physicalWorkerId'] !== poolBoot.physicalWorkerId ||
        req.body['physicalWorkerIncarnation'] !==
          poolBoot.physicalWorkerIncarnation
      ) {
        res.status(409).json({
          code: 'managed_runtime_identity_conflict',
          error: 'Managed Runtime pool identity conflicts.',
        });
        return;
      }
      res.status(200).json({
        protocolVersion: 1,
        physicalWorkerId: poolBoot.physicalWorkerId,
        physicalWorkerIncarnation: poolBoot.physicalWorkerIncarnation,
        contextCount: liveSlots().length,
      });
    },
    handleManagedRuntimeJsonError,
  );

  const buildLocalSlot = async (
    slotBoot: ManagedContextBoot,
  ): Promise<SlotRuntime> => {
    const subApp = createManagedRuntimeHttpApp();
    subApp.disable('x-powered-by');
    const remotePublishers = isWorkspaceToolCapability(
      slotBoot.capabilityDigest,
    )
      ? new ManagedShellPublisherRegistry({
          enabled: observationEnabled,
          workspaceId: slotBoot.workspaceId,
        })
      : undefined;
    const executor = registerManagedContextRoutes(
      subApp,
      slotBoot,
      undefined,
      remotePublishers,
    );
    let terminals: ManagedRuntimeTerminals | undefined;
    const close = async (): Promise<void> => {
      terminals?.dispose();
      await executor.close();
    };
    try {
      const routePlan = resolveManagedRuntimeWorkerRoutePlan({
        bootVersion: 2,
        capabilityDigest: slotBoot.capabilityDigest,
        managedExtensions: false,
        csi: false,
        capturePublisher: false,
        remotePublishers: remotePublishers !== undefined,
        publication: false,
      });
      const interactiveTerminal =
        slotBoot.capabilityDigest ===
          MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST ||
        slotBoot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST ||
        slotBoot.capabilityDigest ===
          MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
      if (
        interactiveTerminal ||
        routePlan.routes.includes(MANAGED_USER_SHELL_WORKER_ROUTE)
      ) {
        const [
          { ManagedRuntimeTerminals },
          { registerManagedTerminalRoutes },
          { registerManagedUserShellRoutes },
        ] = await Promise.all([
          import('./managed-runtime-terminal.js'),
          import('./managed-terminal-routes.js'),
          import('./managed-user-shell-routes.js'),
        ]);
        terminals = new ManagedRuntimeTerminals(
          slotBoot,
          { mountRoot: slotBoot.mountRoot, executor },
          workerEnv,
        );
        registerManagedTerminalRoutes(subApp, slotBoot, terminals);
        if (routePlan.routes.includes(MANAGED_USER_SHELL_WORKER_ROUTE)) {
          registerManagedUserShellRoutes(subApp, slotBoot, terminals);
        }
      }
      return {
        handler: ownedManagedRuntimeRouteGate(subApp, routePlan.routes),
        terminals,
        close,
      };
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
  };

  const addSlot = async (
    slotBoot: ManagedContextBoot,
    build: () => Promise<SlotRuntime>,
  ): Promise<PoolAnswer> => {
    const tokenHash = hashSecret(slotBoot.token);
    if (tokenHash === poolTokenHash) {
      return refusal(
        409,
        'managed_runtime_pool_conflict',
        'Workspace slot token cannot match pool control token.',
      );
    }
    const identityKey = slotIdentityKey(
      slotBoot.runtimeInstanceId,
      slotBoot.runtimeIncarnation,
      slotBoot.leaseId,
      slotBoot.epoch,
    );
    const canonicalBoot = JSON.stringify(canonicalize(slotBoot));
    // A second build of one identity would take the process ledger of the
    // first for that of an exited worker, and stop its commands.
    while (registering.has(identityKey)) {
      await registering.get(identityKey);
    }
    const findConflict = (): PoolAnswer | undefined => {
      if (isClosing) return POOL_CLOSING;
      if (slotsByIdentity.get(identityKey)?.publication?.isDrained) {
        return BINDING_DRAINED;
      }
      const known = [
        slotsByIdentity.get(identityKey),
        slotsByTokenHash.get(tokenHash),
      ].filter(
        (slot) =>
          slot && !(slot.unavailable && slot.identityKey === identityKey),
      );
      if (known.length > 0) {
        return known.every((slot) => slot?.canonicalBoot === canonicalBoot)
          ? {
              status: 200,
              body: registrationReceipt(poolBoot, slotBoot, liveSlots().length),
            }
          : refusal(
              409,
              'managed_runtime_pool_conflict',
              'Managed Runtime pool slot identity conflicts.',
            );
      }
      if (closingSlots.has(identityKey)) return IDENTITY_CLOSING;
      if (liveSlots().length >= MAX_MANAGED_RUNTIME_POOL_SLOTS) {
        return POOL_FULL;
      }
      return undefined;
    };
    const conflict = findConflict();
    if (conflict) return conflict;
    if (
      external &&
      [
        ...registeringMounts,
        ...[...liveSlots(), ...closingSlots.values()].map(
          (slot) => slot.boot.mountRoot,
        ),
      ].some((mountRoot) => directoriesOverlap(mountRoot, slotBoot.mountRoot))
    ) {
      return refusal(
        409,
        'managed_runtime_pool_mount_conflict',
        'Another slot already serves this directory.',
      );
    }

    let finishRegistration!: () => void;
    registering.set(
      identityKey,
      new Promise<void>((resolve) => {
        finishRegistration = resolve;
      }),
    );
    registeringMounts.add(slotBoot.mountRoot);
    try {
      let runtime: SlotRuntime;
      try {
        runtime = await build();
      } catch {
        return INVALID_REQUEST;
      }
      // Another identity can have taken the token or the last place meanwhile.
      const raced = findConflict();
      if (raced) {
        // It never became routable; ignore close failures.
        await runtime.close().catch(() => {});
        return raced;
      }
      return commitSlot(slotBoot, runtime);
    } finally {
      registering.delete(identityKey);
      registeringMounts.delete(slotBoot.mountRoot);
      finishRegistration();
    }
  };

  const registerLocal = async (
    body: Record<string, unknown>,
  ): Promise<PoolAnswer> => {
    let slotBoot: ManagedContextBoot;
    try {
      slotBoot = parseManagedContextBoot(body['boot']);
    } catch {
      return INVALID_REQUEST;
    }
    if (slotBoot.managedExtensions !== undefined) {
      return refusal(
        400,
        'managed_runtime_pool_profile_unsupported',
        'Managed extension workers are not supported in a shared local pool.',
      );
    }
    return addSlot(slotBoot, () => buildLocalSlot(slotBoot));
  };

  const outboxBudget = new WorkerOutboxBudget();
  const registerExternal = async (
    pool: ManagedRuntimeExternalPool,
    boot: ManagedExternalContextBoot,
  ): Promise<PoolAnswer> => {
    if (boot.tenantId !== poolBoot.tenantId) {
      return refusal(
        409,
        'managed_runtime_identity_conflict',
        'Managed Runtime pool serves another tenant.',
      );
    }
    if (
      boot.managedExtensions?.mode !== 'developer-process-group' ||
      boot.isolationClass !== 'workspace' ||
      boot.privateRoot !== undefined
    ) {
      return refusal(
        400,
        'managed_runtime_pool_profile_unsupported',
        'This Managed Runtime profile requires a dedicated worker.',
      );
    }
    return addSlot(boot, async () => {
      const { buildManagedExternalPoolSlot } = await import(
        './managed-external-pool-slot.js'
      );
      return buildManagedExternalPoolSlot(boot, {
        env: workerEnv,
        backgroundWork: observationEnabled,
        outboxBudget,
        passthroughEnv: pool.passthroughEnv,
      });
    });
  };

  const registerContext = async (
    pool: ManagedRuntimeExternalPool,
    name: unknown,
  ): Promise<PoolAnswer> => {
    if (typeof name !== 'string' || !EXTERNAL_CONTEXT_NAME.test(name)) {
      return INVALID_REQUEST;
    }
    const directory = path.join(pool.contextsDirectory, name);
    try {
      const boot = await pool.readBoot(path.join(directory, 'boot.json'));
      const { readManagedExternalDrained } = await import(
        './managed-external-pool-slot.js'
      );
      return (await readManagedExternalDrained(directory))
        ? BINDING_DRAINED
        : await registerExternal(pool, boot);
    } catch {
      return INVALID_REQUEST;
    }
  };

  /** Brings back every binding that an earlier process of this pool served. */
  const restoreContexts = async (
    pool: ManagedRuntimeExternalPool,
  ): Promise<void> => {
    await mkdir(pool.contextsDirectory, { recursive: true, mode: 0o700 });
    const { drainedManagedExternalPoolSlot, readManagedExternalDrained } =
      await import('./managed-external-pool-slot.js');
    const notRestored = (
      name: string,
      boot: ManagedExternalContextBoot | undefined,
      answer: PoolAnswer,
    ): void => {
      process.stderr.write(
        `qwen managed-runtime-worker: binding ${name} was not restored: ${answer.body['code']}\n`,
      );
      // Another directory with the same identity or token keeps its slot.
      if (
        boot &&
        !slotsByTokenHash.has(hashSecret(boot.token)) &&
        !slotsByIdentity.has(
          slotIdentityKey(
            boot.runtimeInstanceId,
            boot.runtimeIncarnation,
            boot.leaseId,
            boot.epoch,
          ),
        )
      ) {
        commitSlot(boot, UNAVAILABLE_SLOT);
      }
    };
    // All drained bindings come first, so that no other directory with the
    // identity of one starts it again.
    const undrained: Array<[string, ManagedExternalContextBoot]> = [];
    for (const name of (await readdir(pool.contextsDirectory)).sort()) {
      if (!EXTERNAL_CONTEXT_NAME.test(name)) continue;
      const directory = path.join(pool.contextsDirectory, name);
      let boot: ManagedExternalContextBoot | undefined;
      try {
        boot = await pool.readBoot(path.join(directory, 'boot.json'));
        const drained = await readManagedExternalDrained(directory);
        if (drained) {
          commitSlot(
            boot,
            drainedManagedExternalPoolSlot(directory, boot, drained),
          );
        } else {
          undrained.push([name, boot]);
        }
      } catch {
        notRestored(name, boot, INVALID_REQUEST);
      }
    }
    for (const [name, boot] of undrained) {
      const answer = await registerExternal(pool, boot);
      if (answer.status !== 200) notRestored(name, boot, answer);
    }
  };

  controlApp.post(
    MANAGED_RUNTIME_POOL_REGISTER_PATH,
    managedRuntimeNoStore,
    requirePoolAuth,
    bodyParser,
    async (req: Request, res: Response) => {
      const answer = isClosing
        ? POOL_CLOSING
        : !isPlainObject(req.body) ||
            !hasExactKeys(
              req.body,
              external ? EXTERNAL_REGISTER_REQUEST_KEYS : REGISTER_REQUEST_KEYS,
            ) ||
            req.body['protocolVersion'] !== 1
          ? INVALID_REQUEST
          : external
            ? await registerContext(external, req.body['context'])
            : await registerLocal(req.body);
      res.status(answer.status).json(answer.body);
    },
    handleManagedRuntimeJsonError,
  );

  controlApp.post(
    MANAGED_RUNTIME_POOL_UNREGISTER_PATH,
    managedRuntimeNoStore,
    requirePoolAuth,
    bodyParser,
    async (req: Request, res: Response) => {
      if (
        !isPlainObject(req.body) ||
        !hasExactKeys(
          req.body,
          req.body['closeIfEmpty'] === true
            ? RETIRE_REQUEST_KEYS
            : UNREGISTER_REQUEST_KEYS,
        ) ||
        req.body['protocolVersion'] !== 1 ||
        !isNonEmptyString(req.body['runtimeInstanceId']) ||
        !isNonEmptyString(req.body['runtimeIncarnation']) ||
        !isNonEmptyString(req.body['leaseId']) ||
        !isNonNegativeSafeInteger(req.body['epoch'])
      ) {
        res.status(400).json({
          code: 'managed_runtime_attestation_invalid',
          error: INVALID_POOL_REQUEST,
        });
        return;
      }
      const runtimeInstanceId = req.body['runtimeInstanceId'];
      const runtimeIncarnation = req.body['runtimeIncarnation'];
      const leaseId = req.body['leaseId'];
      const epoch = req.body['epoch'];
      const identityKey = slotIdentityKey(
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId,
        epoch,
      );
      while (registering.has(identityKey)) {
        await registering.get(identityKey);
      }
      const slotInLive = slotsByIdentity.get(identityKey);
      let slot: PoolSlot | undefined;
      if (slotInLive) {
        slotsByIdentity.delete(identityKey);
        if (slotsByTokenHash.get(slotInLive.tokenHash) === slotInLive) {
          slotsByTokenHash.delete(slotInLive.tokenHash);
        }
        closingSlots.set(identityKey, slotInLive);
        slot = slotInLive;
      } else {
        slot = closingSlots.get(identityKey);
      }
      if (slot) {
        let closePromise = closingPromises.get(identityKey);
        if (!closePromise) {
          const activeClose: Promise<void> = closeSlot(slot).finally(() => {
            if (closingPromises.get(identityKey) === activeClose) {
              closingPromises.delete(identityKey);
            }
          });
          closePromise = activeClose;
          closingPromises.set(identityKey, activeClose);
        }
        try {
          await closePromise;
        } catch {
          res.status(503).json({
            code: 'managed_runtime_pool_unregister_failed',
            error: 'Workspace slot failed to close cleanly.',
          });
          return;
        }
        if (closingSlots.get(identityKey) === slot) {
          closingSlots.delete(identityKey);
        }
      }
      if (
        req.body['closeIfEmpty'] === true &&
        !slotsByIdentity.size &&
        !closingSlots.size &&
        !registering.size
      ) {
        isClosing = true;
        res.once('finish', () => void handle.close());
      }
      res.status(200).json({
        protocolVersion: 1,
        physicalWorkerId: poolBoot.physicalWorkerId,
        physicalWorkerIncarnation: poolBoot.physicalWorkerIncarnation,
        stopped: true,
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId,
        epoch,
        remainingContexts: liveSlots().length,
      });
    },
    handleManagedRuntimeJsonError,
  );

  const server = createServer((req, res) => {
    const rawUrl = req.url ?? '';
    if (POOL_CONTROL_PATHS.has(rawUrl)) {
      if (req.method !== 'POST') {
        writeJson(res, 405, {
          code: 'managed_runtime_method_not_allowed',
          error: 'Managed Runtime pool route accepts only POST.',
        });
        return;
      }
      controlApp(req, res);
      return;
    }
    const token = extractBearerToken(req);
    if (!token) {
      writeJson(res, 401, {
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime authorization failed.',
      });
      return;
    }
    const hash = hashSecret(token);
    const slot = slotsByTokenHash.get(hash);
    if (
      !slot ||
      !constantTimeEqual(slot.tokenBytes, token) ||
      (slot.publication?.isDrained && rawUrl !== STOP_DRAINED_PATH)
    ) {
      writeJson(res, 401, {
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime authorization failed.',
      });
      return;
    }
    slot.handler(req, res);
  });

  server.maxHeadersCount = 32;
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 60_000;

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const token = extractBearerToken(req);
    const slot = token ? slotsByTokenHash.get(hashSecret(token)) : undefined;
    if (
      !token ||
      !slot ||
      !constantTimeEqual(slot.tokenBytes, token) ||
      slot.publication?.isDrained ||
      !slot.terminals
    ) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    slot.terminals.handleUpgrade(req, socket, head);
  });

  const releaseScannerWorkerMode = acquireSessionScannerWorkerLifecycle();
  try {
    // Before it listens: a call for a slot that is not back yet has to fail to
    // connect, which proves to the Broker that it never started.
    if (external) await restoreContexts(external);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(external?.port ?? 0, external ? '0.0.0.0' : '127.0.0.1');
    });
  } catch (error) {
    await Promise.allSettled([...slotsByIdentity.values()].map(closeSlot));
    await releaseScannerWorkerMode().catch(() => {});
    throw error;
  }

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseScannerWorkerMode().catch(() => {});
    throw new Error('Managed Runtime pool worker listener is unavailable.');
  }

  const ready: ManagedRuntimePoolReady = Object.freeze({
    type: 'pool-ready',
    version: 1,
    physicalWorkerId: poolBoot.physicalWorkerId,
    physicalWorkerIncarnation: poolBoot.physicalWorkerIncarnation,
    url: `http://127.0.0.1:${address.port}`,
  });

  let closing: Promise<void> | undefined;
  const handle: ManagedRuntimePoolWorkerHandle = {
    ready,
    close: () => {
      closing ??= (async () => {
        isClosing = true;
        const slots = [
          ...new Set([...slotsByIdentity.values(), ...closingSlots.values()]),
        ];
        slotsByTokenHash.clear();
        slotsByIdentity.clear();
        closingSlots.clear();
        const stopped = new Promise<void>((resolve) =>
          server.close(() => resolve()),
        );
        server.closeAllConnections();
        const results = await Promise.allSettled([
          stopped,
          ...slots.map(
            (slot) => closingPromises.get(slot.identityKey) ?? closeSlot(slot),
          ),
        ]);
        await releaseScannerWorkerMode();
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
        }
      })();
      return closing;
    },
  };
  return handle;
}
