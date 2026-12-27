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
  let isClosing = false;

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
        res.status(503).json({
          code: 'managed_runtime_pool_closing',
          error: 'Managed Runtime pool worker is closing.',
        });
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
          res.status(200).json(registrationReceipt(poolBoot, slotBoot));
          return;
        }
        res.status(409).json({
          code: 'managed_runtime_pool_conflict',
          error: 'Managed Runtime pool slot identity conflicts.',
        });
        return;
      }

      let executor: ManagedToolExecutor | undefined;
      let terminals: ManagedRuntimeTerminals | undefined;
      let handler: RequestListener;
      try {
        const subApp = createManagedRuntimeHttpApp();
        subApp.disable('x-powered-by');
        const capturePublisher =
          isWorkspaceToolCapability(slotBoot.capabilityDigest) ||
          slotBoot.managedExtensions !== undefined
            ? new ManagedShellPublisherRegistry({
                enabled: observationEnabled,
                workspaceId: slotBoot.workspaceId,
              })
            : undefined;
        executor = registerManagedContextRoutes(
          subApp,
          slotBoot,
          capturePublisher,
        );
        const routePlan = resolveManagedRuntimeWorkerRoutePlan({
          bootVersion: 2,
          capabilityDigest: slotBoot.capabilityDigest,
          managedExtensions: slotBoot.managedExtensions !== undefined,
          csi: false,
          capturePublisher: capturePublisher !== undefined,
          remotePublishers: false,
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
            slotBoot.mountRoot,
            workerEnv,
          );
          registerManagedTerminalRoutes(subApp, slotBoot, terminals);
          if (routePlan.routes.includes(MANAGED_USER_SHELL_WORKER_ROUTE)) {
            registerManagedUserShellRoutes(subApp, slotBoot, terminals);
          }
        }
        handler = ownedManagedRuntimeRouteGate(subApp, routePlan.routes);
      } catch {
        terminals?.dispose();
        if (executor) {
          void executor.close().catch(() => {});
        }
        res.status(400).json({
          code: 'managed_runtime_attestation_invalid',
          error: INVALID_POOL_REQUEST,
        });
        return;
      }
      if (isClosing) {
        terminals?.dispose();
        void executor.close().catch(() => {});
        res.status(503).json({
          code: 'managed_runtime_pool_closing',
          error: 'Managed Runtime pool worker is closing.',
        });
        return;
      }
      const racedByIdentity = slotsByIdentity.get(identityKey);
      if (racedByIdentity) {
        terminals?.dispose();
        void executor.close().catch(() => {});
        if (racedByIdentity.canonicalBoot === canonicalBoot) {
          res.status(200).json(registrationReceipt(poolBoot, slotBoot));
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
        terminals?.dispose();
        void executor.close().catch(() => {});
        res.status(409).json({
          code: 'managed_runtime_identity_conflict',
          error:
            'A different managed context is already registered with this bearer token.',
        });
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
      res.status(200).json(registrationReceipt(poolBoot, slotBoot));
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
        !hasExactKeys(req.body, UNREGISTER_REQUEST_KEYS) ||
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
      const slot = slotsByIdentity.get(identityKey);
      if (slot) {
        slotsByTokenHash.delete(slot.tokenHash);
        slot.terminals?.dispose();
        try {
          await slot.executor.close();
        } catch {
          res.status(503).json({
            code: 'managed_runtime_pool_unregister_failed',
            error: 'Workspace slot failed to close cleanly.',
          });
          return;
        }
        slotsByIdentity.delete(identityKey);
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

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
  return {
    ready,
    close: () => {
      closing ??= (async () => {
        isClosing = true;
        const slots = [...slotsByIdentity.values()];
        slotsByTokenHash.clear();
        slotsByIdentity.clear();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const errors: unknown[] = [];
        await Promise.all(
          slots.map(async (slot) => {
            slot.terminals?.dispose();
            try {
              await slot.executor.close();
            } catch (error) {
              errors.push(error);
            }
          }),
        );
        if (errors.length > 0) throw errors[0];
      })();
      return closing;
    },
  };
}
