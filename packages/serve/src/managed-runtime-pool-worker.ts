/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import { acquireSessionScannerWorkerLifecycle } from '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js';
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
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isWorkspaceToolCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { MANAGED_USER_SHELL_WORKER_ROUTE } from './managed-runtime-route-definitions.js';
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
const ATTEST_REQUEST_KEYS = Object.freeze([
  'physicalWorkerId',
  'physicalWorkerIncarnation',
  'protocolVersion',
]);
const REGISTER_REQUEST_KEYS = Object.freeze(['boot', 'protocolVersion']);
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

interface PoolSlot {
  readonly boot: ManagedContextBoot;
  readonly canonicalBoot: string;
  readonly identityKey: string;
  readonly tokenHash: string;
  readonly tokenBytes: Buffer;
  readonly handler: RequestListener;
  readonly executor: ManagedToolExecutor;
  readonly terminals?: ManagedRuntimeTerminals;
  closed?: boolean;
}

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
  if (!isPlainObject(value) || !hasExactKeys(value, POOL_BOOT_KEYS)) {
    throw new Error(INVALID_POOL_BOOT);
  }
  if (
    value['type'] !== 'pool-boot' ||
    value['version'] !== 1 ||
    !isValidToken(value['token']) ||
    !isNonEmptyString(value['physicalWorkerId']) ||
    !isNonEmptyString(value['physicalWorkerIncarnation'])
  ) {
    throw new Error(INVALID_POOL_BOOT);
  }
  return Object.freeze({
    type: 'pool-boot',
    version: 1,
    token: value['token'],
    physicalWorkerId: value['physicalWorkerId'],
    physicalWorkerIncarnation: value['physicalWorkerIncarnation'],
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

export async function startManagedRuntimePoolWorker(
  rawBoot: ManagedRuntimePoolBoot,
  options?: {
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly observationEnabled?: boolean;
  },
): Promise<ManagedRuntimePoolWorkerHandle> {
  const poolBoot = parseManagedRuntimePoolBoot(rawBoot);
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
  let isClosing = false;

  const discardUncommitted = async (
    executor: ManagedToolExecutor,
    terminals: ManagedRuntimeTerminals | undefined,
  ): Promise<void> => {
    terminals?.dispose();
    try {
      await executor.close();
    } catch {
      // Uncommitted executors never became routable; ignore close failures.
    }
  };

  const rejectPoolClosing = (res: Response): void => {
    res.status(503).json({
      code: 'managed_runtime_pool_closing',
      error: 'Managed Runtime pool worker is closing.',
    });
  };

  const closeSlot = async (slot: PoolSlot): Promise<void> => {
    if (slot.closed) {
      return;
    }
    slot.terminals?.dispose();
    await slot.executor.close();
    slot.closed = true;
  };

  const rejectPoolFull = (res: Response): void => {
    res.status(503).json({
      code: 'managed_runtime_pool_full',
      error:
        'Managed Runtime pool worker has reached its maximum slot capacity.',
    });
  };

  const rejectIdentityClosing = (res: Response): void => {
    res.status(503).json({
      code: 'managed_runtime_pool_identity_closing',
      error:
        'Managed Runtime pool slot identity is closing and cannot be replayed.',
    });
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
        contextCount: slotsByIdentity.size,
      });
    },
    handleManagedRuntimeJsonError,
  );

  controlApp.post(
    MANAGED_RUNTIME_POOL_REGISTER_PATH,
    managedRuntimeNoStore,
    requirePoolAuth,
    bodyParser,
    async (req: Request, res: Response) => {
      if (isClosing) {
        rejectPoolClosing(res);
        return;
      }
      if (
        !isPlainObject(req.body) ||
        !hasExactKeys(req.body, REGISTER_REQUEST_KEYS) ||
        req.body['protocolVersion'] !== 1
      ) {
        res.status(400).json({
          code: 'managed_runtime_attestation_invalid',
          error: INVALID_POOL_REQUEST,
        });
        return;
      }
      let slotBoot: ManagedContextBoot;
      try {
        slotBoot = parseManagedContextBoot(req.body['boot']);
      } catch {
        res.status(400).json({
          code: 'managed_runtime_attestation_invalid',
          error: INVALID_POOL_REQUEST,
        });
        return;
      }
      if (slotBoot.managedExtensions !== undefined) {
        res.status(400).json({
          code: 'managed_runtime_pool_profile_unsupported',
          error:
            'Managed extension workers are not supported in a shared local pool.',
        });
        return;
      }
      const tokenHash = hashSecret(slotBoot.token);
      if (tokenHash === poolTokenHash) {
        res.status(409).json({
          code: 'managed_runtime_pool_conflict',
          error: 'Workspace slot token cannot match pool control token.',
        });
        return;
      }
      const identityKey = slotIdentityKey(
        slotBoot.runtimeInstanceId,
        slotBoot.runtimeIncarnation,
        slotBoot.leaseId,
        slotBoot.epoch,
      );
      const canonicalBoot = JSON.stringify(canonicalize(slotBoot));
      const existingByIdentity = slotsByIdentity.get(identityKey);
      const existingByToken = slotsByTokenHash.get(tokenHash);
      if (existingByIdentity || existingByToken) {
        if (
          existingByIdentity &&
          existingByIdentity === existingByToken &&
          existingByIdentity.canonicalBoot === canonicalBoot
        ) {
          res
            .status(200)
            .json(
              registrationReceipt(poolBoot, slotBoot, slotsByIdentity.size),
            );
          return;
        }
        res.status(409).json({
          code: 'managed_runtime_pool_conflict',
          error: 'Managed Runtime pool slot identity conflicts.',
        });
        return;
      }
      if (closingSlots.has(identityKey)) {
        rejectIdentityClosing(res);
        return;
      }
      if (slotsByIdentity.size >= MAX_MANAGED_RUNTIME_POOL_SLOTS) {
        rejectPoolFull(res);
        return;
      }

      let finishRegistration!: () => void;
      const registrationDone = new Promise<void>((resolve) => {
        finishRegistration = resolve;
      });
      // Chain on any prior in-flight registration for this identity so unregister
      // cannot observe stopped: true while an earlier register is still suspended.
      const trackedRegistration = (
        registering.get(identityKey) ?? Promise.resolve()
      ).then(() => registrationDone);
      registering.set(identityKey, trackedRegistration);
      try {
        let executor: ManagedToolExecutor | undefined;
        let terminals: ManagedRuntimeTerminals | undefined;
        let handler: RequestListener;
        try {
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
          executor = registerManagedContextRoutes(
            subApp,
            slotBoot,
            undefined,
            remotePublishers,
          );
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
          handler = ownedManagedRuntimeRouteGate(subApp, routePlan.routes);
        } catch {
          if (executor) {
            await discardUncommitted(executor, terminals);
          } else {
            terminals?.dispose();
          }
          res.status(400).json({
            code: 'managed_runtime_attestation_invalid',
            error: INVALID_POOL_REQUEST,
          });
          return;
        }
        if (isClosing) {
          await discardUncommitted(executor, terminals);
          rejectPoolClosing(res);
          return;
        }
        if (closingSlots.has(identityKey)) {
          await discardUncommitted(executor, terminals);
          rejectIdentityClosing(res);
          return;
        }
        const racedByIdentity = slotsByIdentity.get(identityKey);
        if (racedByIdentity) {
          await discardUncommitted(executor, terminals);
          if (racedByIdentity.canonicalBoot === canonicalBoot) {
            res
              .status(200)
              .json(
                registrationReceipt(poolBoot, slotBoot, slotsByIdentity.size),
              );
          } else {
            res.status(409).json({
              code: 'managed_runtime_identity_conflict',
              error:
                'A different managed context is already registered under this lease identity.',
            });
          }
          return;
        }
        if (slotsByTokenHash.has(tokenHash)) {
          await discardUncommitted(executor, terminals);
          res.status(409).json({
            code: 'managed_runtime_identity_conflict',
            error:
              'A different managed context is already registered with this bearer token.',
          });
          return;
        }
        if (slotsByIdentity.size >= MAX_MANAGED_RUNTIME_POOL_SLOTS) {
          await discardUncommitted(executor, terminals);
          rejectPoolFull(res);
          return;
        }
        const slot: PoolSlot = {
          boot: slotBoot,
          canonicalBoot,
          identityKey,
          tokenHash,
          tokenBytes: Buffer.from(slotBoot.token, 'utf8'),
          handler,
          executor,
          terminals,
        };
        slotsByIdentity.set(identityKey, slot);
        slotsByTokenHash.set(tokenHash, slot);
        res
          .status(200)
          .json(registrationReceipt(poolBoot, slotBoot, slotsByIdentity.size));
      } finally {
        if (registering.get(identityKey) === trackedRegistration) {
          registering.delete(identityKey);
        }
        finishRegistration();
      }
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
        remainingContexts: slotsByIdentity.size,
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
    if (!slot || !constantTimeEqual(slot.tokenBytes, token)) {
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
      server.listen(0, '127.0.0.1');
    });
  } catch (error) {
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
