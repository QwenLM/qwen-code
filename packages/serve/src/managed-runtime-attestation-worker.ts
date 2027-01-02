/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { createManagedRuntimeHttpApp } from './managed-runtime-http.js';
import {
  ownedManagedRuntimeRouteGate,
  registerManagedRuntimeAttestationRoute,
  type ManagedRuntimeAttestationIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  createManagedContextReady,
  parseManagedContextBoot,
  type ManagedContextBoot,
  type ManagedContextReady,
} from './managed-context-envelope.js';
import {
  ManagedContextMount,
  prepareManagedContextDependencies,
  registerManagedContextRoutes,
} from './managed-context-worker.js';
import {
  ManagedToolExecutor,
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import {
  ManagedRuntimeLedger,
  managedRuntimeLedgerFromEnvironment,
} from './managed-runtime-ledger.js';
import type { ManagedSshRuntime } from './managed-runtime-ssh-worker.js';
import { DEFAULT_MANAGED_WORKER_CONTAINER_PORT } from './managed-runtime-worker-options.js';
import { resolveManagedExtensionPassthroughEnv } from './managed-extension-environment.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isWorkspaceToolCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import type {
  ManagedRuntimeTerminals,
  UserShellEnvironmentFactory,
} from './managed-runtime-terminal.js';
import { runPrivateRootShell } from './managed-private-root.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  MANAGED_USER_SHELL_WORKER_ROUTE,
} from './managed-runtime-route-definitions.js';
export { EXTERNAL_PUBLICATION_ROUTES };
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import { resolveManagedRuntimeWorkerRoutePlan } from './managed-runtime-worker-routes.js';
import type { ManagedRuntimePoolBoot } from './managed-runtime-pool-worker.js';
import { scrubAndReportInheritedLoaderEnv } from '@qwen-code/settings/config/shared-env-keys.js';
import { registerLazyManagedRuntimeProviderRoute } from './managed-runtime-provider-lazy.js';
import type { ManagedCsiBoot } from './managed-csi-envelope.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';
import { isCsiFilesCapability } from './managed-csi-file-profile.js';
import type { ManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import type { ManagedCsiFileWorkerHandle } from './managed-csi-file-worker.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import type { ManagedExternalPublication } from './managed-external-publication.js';
import { acquireSessionScannerWorkerLifecycle } from '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js';

const MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES = 32 * 1024;
const MANAGED_RUNTIME_WORKER_BOOT_TIMEOUT_MS = 30_000;
const EXTERNAL_PUBLICATION_PORT = 43191;
const INVALID_BOOT_MESSAGE = 'Managed Runtime worker boot payload is invalid.';
const BOOT_KEYS = Object.freeze([
  'capabilityDigest',
  'epoch',
  'isolationClass',
  'leaseId',
  'provisionRequestId',
  'runtimeIncarnation',
  'runtimeInstanceId',
  'tenantId',
  'token',
  'type',
  'version',
  'workspaceCwd',
  'workspaceGeneration',
  'workspaceId',
] as const);

export interface ManagedRuntimeWorkerBoot
  extends ManagedRuntimeAttestationIdentity {
  readonly type: 'boot';
  readonly version: 1;
}

export interface ManagedRuntimeWorkerReady {
  readonly type: 'ready';
  readonly version: 1;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly url: string;
}

export interface ManagedRuntimeExternalStorageOption {
  readonly kind: 'external';
  readonly physicalKey: string;
  readonly aliasPath: string;
  readonly mountRoot: string;
  readonly registrationRevision: number;
}

export interface ManagedRuntimeAttestationWorkerOptions
  extends ManagedRuntimeWorkerRuntimeOptions {
  readonly disableShell?: boolean;
  readonly externalStorage?: ManagedRuntimeExternalStorageOption;
  readonly createUserShellEnvironment?: UserShellEnvironmentFactory;
}

export interface ManagedRuntimeAttestationWorkerHandle {
  readonly ready: (ManagedRuntimeWorkerReady | ManagedContextReady) & {
    readonly publication?: {
      readonly url: string;
      readonly paths: readonly string[];
    };
  };
  close(): Promise<void>;
}

const EXTERNAL_STORAGE_OPTION_KEYS = Object.freeze([
  'aliasPath',
  'kind',
  'mountRoot',
  'physicalKey',
  'registrationRevision',
] as const);
const EXTERNAL_STORAGE_IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;

function isCanonicalVirtualStoragePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    value.startsWith('/') &&
    value !== '/' &&
    path.posix.normalize(value) === value &&
    value
      .slice(1)
      .split('/')
      .every(
        (part) =>
          EXTERNAL_STORAGE_IDENTIFIER.test(part) &&
          part !== '.' &&
          part !== '..',
      )
  );
}

function parseExternalStorageOption(
  value: unknown,
): ManagedRuntimeExternalStorageOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== EXTERNAL_STORAGE_OPTION_KEYS.length ||
    !keys.every((key, index) => key === EXTERNAL_STORAGE_OPTION_KEYS[index])
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  const storage = value as Record<string, unknown>;
  if (
    storage['kind'] !== 'external' ||
    typeof storage['physicalKey'] !== 'string' ||
    !EXTERNAL_STORAGE_IDENTIFIER.test(storage['physicalKey']) ||
    !isCanonicalVirtualStoragePath(storage['aliasPath']) ||
    !isCanonicalVirtualStoragePath(storage['mountRoot']) ||
    typeof storage['registrationRevision'] !== 'number' ||
    !Number.isSafeInteger(storage['registrationRevision']) ||
    storage['registrationRevision'] < 1
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  return Object.freeze({
    kind: 'external',
    physicalKey: storage['physicalKey'],
    aliasPath: storage['aliasPath'],
    mountRoot: storage['mountRoot'],
    registrationRevision: storage['registrationRevision'],
  });
}

function isExactBoot(value: unknown): value is ManagedRuntimeWorkerBoot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (
    keys.length !== BOOT_KEYS.length ||
    !keys.every((key, index) => key === BOOT_KEYS[index])
  ) {
    return false;
  }
  const boot = value as Record<string, unknown>;
  return boot['type'] === 'boot' && boot['version'] === 1;
}

async function collectManagedRuntimeWorkerBoot(
  input: Readable,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES) {
      throw new Error(INVALID_BOOT_MESSAGE);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function parseWorkerBoot(
  document: Buffer,
): ManagedRuntimeWorkerBoot | ManagedContextBoot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document.toString('utf8'));
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  if (isExactBoot(parsed)) {
    if (isCsiFilesCapability(parsed.capabilityDigest))
      throw new Error(INVALID_BOOT_MESSAGE);
    return parsed;
  }
  try {
    // Boot v2 is UTF-8: bytes that are not are refused, never replaced.
    new TextDecoder('utf-8', { fatal: true }).decode(document);
    const boot = parseManagedContextBoot(parsed);
    if (isCsiFilesCapability(boot.capabilityDigest))
      throw new Error(INVALID_BOOT_MESSAGE);
    return boot;
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
}

/** Reads boot v1, or boot v2 of `managed-context/1`, from standard input. */
export async function readManagedRuntimeWorkerBoot(
  input: Readable,
): Promise<ManagedRuntimeWorkerBoot | ManagedContextBoot> {
  return parseWorkerBoot(await readBootDocument(input));
}

export const MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL = Object.freeze({
  type: 'standby',
  version: 1,
} as const);

/**
 * Waits in anonymous standby until the first byte of a boot payload arrives on
 * standard input, then arms the normal boot deadline. Returns `undefined` on
 * clean 0-byte EOF or shutdown signal so an unused standby worker exits quietly.
 */
export async function readStandbyManagedRuntimeWorkerBoot(
  input: Readable,
  signal?: AbortSignal,
): Promise<ManagedRuntimeWorkerBoot | ManagedContextBoot | undefined> {
  const document = await readStandbyBootDocument(input, signal);
  if (document === undefined) return undefined;
  return parseWorkerBoot(document);
}

async function readStandbyBootDocument(
  input: Readable,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  if (signal?.aborted) {
    input.destroy();
    return undefined;
  }
  if (input.readableEnded || input.destroyed) {
    return undefined;
  }
  return await new Promise<Buffer | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timeout: NodeJS.Timeout | undefined;
    let settled = false;

    const cleanup = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      input.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (value: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const armBootTimeout = () => {
      if (timeout) return;
      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        input.destroy();
        reject(new Error(INVALID_BOOT_MESSAGE));
      }, MANAGED_RUNTIME_WORKER_BOOT_TIMEOUT_MS);
      timeout.unref();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      input.destroy();
      resolve(undefined);
    };

    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes.byteLength === 0) return;
      const nextSize = size + bytes.byteLength;
      if (nextSize > MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES) {
        settled = true;
        cleanup();
        input.destroy();
        reject(new Error(INVALID_BOOT_MESSAGE));
        return;
      }
      if (size === 0) {
        armBootTimeout();
      }
      size = nextSize;
      chunks.push(bytes);
    };

    const onEnd = () => {
      if (size === 0) {
        finishResolve(undefined);
        return;
      }
      finishResolve(Buffer.concat(chunks));
    };

    const onError = (error: Error) => {
      if (signal?.aborted) {
        finishResolve(undefined);
        return;
      }
      finishReject(error);
    };

    const onClose = () => {
      if (settled) return;
      if (signal?.aborted || size === 0) {
        finishResolve(undefined);
        return;
      }
      finishReject(new Error(INVALID_BOOT_MESSAGE));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    input.once('close', onClose);
  });
}

function writeStdoutLine(line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    process.stdout.once('error', onError);
    process.stdout.write(line, (error) => {
      process.stdout.off('error', onError);
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function readBootDocument(input: Readable): Promise<Buffer> {
  let timeout: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      input.destroy();
      reject(new Error(INVALID_BOOT_MESSAGE));
    }, MANAGED_RUNTIME_WORKER_BOOT_TIMEOUT_MS);
    timeout.unref();
  });
  try {
    return await Promise.race([
      collectManagedRuntimeWorkerBoot(input),
      timedOut,
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export interface ManagedRuntimeWorkerRuntimeOptions {
  readonly publicationPort?: number;
  readonly passthroughEnv?: readonly string[];
}

export function startManagedRuntimeAttestationWorker(
  bootDocument: ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerPort?: number,
  sshRuntime?: ManagedSshRuntime,
  options?: ManagedRuntimeAttestationWorkerOptions,
): Promise<ManagedCsiFileWorkerHandle>;
export function startManagedRuntimeAttestationWorker(
  bootDocument: ManagedRuntimeWorkerBoot | ManagedContextBoot | ManagedCsiBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerPort?: number,
  sshRuntime?: ManagedSshRuntime,
  options?: ManagedRuntimeAttestationWorkerOptions,
): Promise<ManagedRuntimeAttestationWorkerHandle>;
export function startManagedRuntimeAttestationWorker(
  bootDocument:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerPort?: number,
  sshRuntime?: ManagedSshRuntime,
  options?: ManagedRuntimeAttestationWorkerOptions,
): Promise<ManagedRuntimeAttestationWorkerHandle | ManagedCsiFileWorkerHandle>;
export async function startManagedRuntimeAttestationWorker(
  bootDocument:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerPort?: number,
  sshRuntime?: ManagedSshRuntime,
  options?: ManagedRuntimeAttestationWorkerOptions,
): Promise<ManagedRuntimeAttestationWorkerHandle | ManagedCsiFileWorkerHandle> {
  const passthroughEnv = resolveManagedExtensionPassthroughEnv(
    options?.passthroughEnv,
    undefined,
  );
  const containerMode = containerPort !== undefined;
  const publicationPort = options?.publicationPort ?? EXTERNAL_PUBLICATION_PORT;
  if (
    !Number.isInteger(publicationPort) ||
    publicationPort < 1 ||
    publicationPort > 65535
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  const disableShell = options?.disableShell === true;
  const externalStorageOption =
    options?.externalStorage !== undefined
      ? parseExternalStorageOption(options.externalStorage)
      : undefined;
  if (
    bootDocument.version === 4 ||
    bootDocument.version === 5 ||
    bootDocument.version === 6
  ) {
    if (
      !containerMode ||
      capturePublisher ||
      remotePublishers ||
      sshRuntime ||
      disableShell ||
      externalStorageOption
    )
      throw new Error(INVALID_BOOT_MESSAGE);
    const releaseScannerWorkerMode = acquireSessionScannerWorkerLifecycle();
    try {
      const { startManagedCsiFileWorker } = await import(
        './managed-csi-file-worker.js'
      );
      const handle = await startManagedCsiFileWorker(
        bootDocument,
        containerPort,
      );
      return attachScannerWorkerCleanup(handle, releaseScannerWorkerMode);
    } catch (error) {
      await releaseScannerWorkerMode().catch(() => {});
      throw error;
    }
  }
  const resolved =
    bootDocument.version === 3
      ? (await import('./managed-csi-envelope.js')).parseManagedCsiBoot(
          bootDocument,
        )
      : bootDocument;
  const csiBoot = resolved.version === 3 ? resolved : undefined;
  const externalBoot =
    resolved.version === 2 && 'storage' in resolved
      ? (resolved as ManagedExternalContextBoot)
      : undefined;
  const boot = externalBoot
    ? parseManagedContextBoot(
        Object.fromEntries(
          Object.entries(externalBoot).filter(([key]) => key !== 'storage'),
        ),
      )
    : resolved.version === 3
      ? resolved.context
      : resolved;
  if (
    externalBoot &&
    (!containerMode ||
      containerPort === publicationPort ||
      capturePublisher ||
      (remotePublishers && !externalBoot.managedExtensions) ||
      sshRuntime ||
      externalStorageOption)
  )
    throw new Error(INVALID_BOOT_MESSAGE);
  if (
    externalStorageOption &&
    (containerMode ||
      csiBoot !== undefined ||
      boot.version !== 2 ||
      boot.privateRoot !== undefined ||
      capturePublisher !== undefined ||
      (remotePublishers !== undefined && !boot.managedExtensions) ||
      sshRuntime !== undefined ||
      (boot.isolationClass !== 'session' &&
        boot.isolationClass !== 'workspace') ||
      (boot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST &&
        boot.isolationClass !== 'session'))
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  if (
    disableShell &&
    (boot.version !== 2 ||
      boot.privateRoot !== undefined ||
      boot.managedExtensions !== undefined)
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  if (
    isCsiFilesCapability(boot.capabilityDigest) ||
    (csiBoot !== undefined && !containerMode) ||
    (containerMode &&
      csiBoot === undefined &&
      ((boot.version !== 1 && !externalBoot) ||
        // A shared resident external Workspace boots workspace-isolated; admit
        // that on the external boot path only. Plain v1 boots keep the session
        // requirement.
        (externalBoot
          ? boot.isolationClass !== 'session' &&
            boot.isolationClass !== 'workspace'
          : boot.isolationClass !== 'session')))
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  const externalStorage = externalBoot
    ? await (
        await import('./managed-external-storage.js')
      ).activateManagedExternalStorage(externalBoot)
    : undefined;
  let externalSpoolDir: string | undefined;
  let publication: ManagedExternalPublication | undefined;
  const cleanupExternalSpool = async (): Promise<void> => {
    if (publication) {
      await publication.close().catch(() => {});
    }
    if (externalSpoolDir) {
      await rm(externalSpoolDir, { recursive: true, force: true }).catch(
        () => {},
      );
    }
  };
  if (externalStorage && externalBoot) {
    const { ManagedExternalPublication } = await import(
      './managed-external-publication.js'
    );
    publication = new ManagedExternalPublication(
      await mkdtemp(path.join(externalStorage.directory, 'publication-')),
      externalBoot,
    );
  } else if (externalStorageOption && boot.version === 2) {
    try {
      externalSpoolDir = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-managed-external-pub-'),
      );
      if (process.platform !== 'win32') {
        await chmod(externalSpoolDir, 0o700);
      }
      const { ManagedExternalPublication } = await import(
        './managed-external-publication.js'
      );
      publication = new ManagedExternalPublication(externalSpoolDir, {
        ...boot,
        storage: externalStorageOption,
      });
    } catch (error) {
      await cleanupExternalSpool();
      throw error;
    }
  }
  const externalMount = externalStorage
    ? new ManagedContextMount(externalBoot!.mountRoot, externalStorage.verify)
    : undefined;
  if (externalMount && (await externalMount.resolve('')) === undefined)
    throw new Error(INVALID_BOOT_MESSAGE);
  const app = createManagedRuntimeHttpApp();
  app.disable('x-powered-by');
  let csiMount: ManagedCsiMount | undefined;
  let csiWorkerModule: typeof import('./managed-csi-worker.js') | undefined;
  if (csiBoot) {
    const [{ ManagedCsiMount }, workerMod] = await Promise.all([
      import('./managed-csi-mount.js'),
      import('./managed-csi-worker.js'),
    ]);
    csiMount = new ManagedCsiMount(
      csiBoot.context.mountRoot,
      csiBoot.storage.diskSerial,
    );
    csiWorkerModule = workerMod;
  }
  const privateRoot = boot.version === 2 ? boot.privateRoot : undefined;
  if (
    privateRoot &&
    (containerMode || sshRuntime || capturePublisher || remotePublishers)
  )
    throw new Error(INVALID_BOOT_MESSAGE);
  const confinedMount =
    privateRoot && boot.version === 2
      ? new ManagedContextMount(boot.mountRoot)
      : undefined;
  const confinedDirectory = await confinedMount?.resolve('.');
  const confinementQualified =
    !!privateRoot &&
    boot.version === 2 &&
    !!confinedDirectory &&
    confinedDirectory === boot.mountRoot &&
    (
      await runPrivateRootShell(
        privateRoot,
        confinedDirectory,
        ':',
        AbortSignal.timeout(5_000),
      )
    )?.executionStatus === 'success';
  let executor: ManagedToolExecutor;
  try {
    if (csiBoot && csiMount && csiWorkerModule) {
      await csiMount.observe();
      csiWorkerModule.registerManagedCsiAttestationRoute(
        app,
        csiBoot,
        csiMount,
      );
    }
    if (boot.version === 2) {
      const contextCapturePublisher = boot.managedExtensions
        ? capturePublisher
        : (publication ?? capturePublisher);
      const transport = sshRuntime
        ? 'ssh'
        : externalBoot || externalStorageOption
          ? 'external'
          : undefined;
      const preloadedContextDeps = await prepareManagedContextDependencies(
        boot,
        {
          capturePublisher: contextCapturePublisher !== undefined,
          remotePublishers: remotePublishers !== undefined,
          transport,
        },
      );
      const ledger =
        publication && !boot.managedExtensions
          ? ManagedRuntimeLedger.create({
              workFile: path.join(publication.directory, 'worker-ledger.json'),
              worker: {
                pid: process.pid,
                pgid: process.pid,
                hostPid: process.ppid,
                incarnation: boot.runtimeIncarnation,
                startedAt: Date.now(),
              },
            })
          : (sshRuntime?.ledger ??
            managedRuntimeLedgerFromEnvironment(boot.runtimeIncarnation));
      ledger?.watch();
      executor = registerManagedContextRoutes(
        app,
        boot,
        contextCapturePublisher,
        remotePublishers,
        sshRuntime
          ? new ManagedContextMount(boot.mountRoot, () =>
              sshRuntime.verifyStorage(),
            )
          : (confinedMount ?? externalMount ?? csiMount),
        ledger,
        transport,
        boot.managedExtensions ? publication : undefined,
        confinementQualified,
        preloadedContextDeps,
        {
          passthroughEnv,
          disableShell,
          executionEnvironment: csiBoot ? 'container' : 'local',
        },
      );
      sshRuntime?.register(app, boot, executor);
      // The main listener mounts the same publication channels as the
      // dedicated listener; the route plan gates them from the same
      // `publication` flag (#15685's shared-channel contract).
      publication?.register(app, executor);
    } else {
      registerManagedRuntimeAttestationRoute(app, boot);
      // A Managed session's host names one ledger per worker incarnation and
      // sweeps it if the worker dies; a worker that cannot keep it must not
      // answer a Shell, so a failure here fails the boot.
      const ledger = managedRuntimeLedgerFromEnvironment(
        boot.runtimeIncarnation,
      );
      ledger?.watch();
      executor = ManagedToolExecutor.forWorkspace(
        boot.workspaceCwd,
        boot.runtimeInstanceId,
        { ledger },
      );
      registerManagedRuntimeToolRoutes(app, boot, executor);
      const mount = new ManagedContextMount(boot.workspaceCwd);
      registerLazyManagedRuntimeProviderRoute(app, boot, executor, async () => {
        const directory = await mount.resolve('');
        return directory === undefined
          ? undefined
          : { directory, workspaceRoot: directory, preapproved: false };
      });
    }
    if (csiBoot && csiWorkerModule) {
      csiWorkerModule.registerManagedCsiDrainRoute(app, csiBoot, executor);
      csiWorkerModule.registerManagedCsiAckRoute(app, csiBoot, executor);
    }
  } catch (error) {
    await cleanupExternalSpool();
    return closeCsiMountAfterError(csiMount, error);
  }
  const routePlan = resolveManagedRuntimeWorkerRoutePlan({
    bootVersion: boot.version === 2 ? 2 : 1,
    capabilityDigest: boot.capabilityDigest,
    managedExtensions:
      boot.version === 2 && boot.managedExtensions !== undefined,
    csi: csiBoot !== undefined,
    sshRoute: sshRuntime?.route,
    capturePublisher: capturePublisher !== undefined,
    remotePublishers: remotePublishers !== undefined,
    publication: publication !== undefined,
    confinementQualified,
    disableShell,
  });
  const server = createServer(
    ownedManagedRuntimeRouteGate(app, routePlan.routes),
  );
  server.maxHeadersCount = 32;
  // On Node >= 22, headersTimeout/requestTimeout govern active requests only
  // (with headersTimeout <= requestTimeout), while keepAliveTimeout governs
  // idle sockets between turns so cross-turn LLM pauses reuse connections.
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 60_000;
  const interactiveTerminal =
    !disableShell &&
    (boot.capabilityDigest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST ||
      boot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST ||
      boot.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
  let terminals: ManagedRuntimeTerminals | undefined;
  let drainUserShell: (() => Promise<void>) | undefined;
  try {
    if (routePlan.routes.includes(MANAGED_USER_SHELL_WORKER_ROUTE)) {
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
        boot,
        boot.version === 2
          ? { mountRoot: boot.mountRoot, executor }
          : boot.workspaceCwd,
        process.env,
      );
      if (interactiveTerminal) {
        terminals.register(server);
      }
      publication?.attachTerminals(terminals);
      registerManagedTerminalRoutes(app, boot, terminals);
      drainUserShell = registerManagedUserShellRoutes(
        app,
        boot,
        terminals,
        options?.createUserShellEnvironment,
      );
    }
  } catch (error) {
    terminals?.dispose();
    await executor.close().catch(() => {});
    await cleanupExternalSpool();
    return closeCsiMountAfterError(csiMount, error);
  }

  const releaseScannerWorkerMode = acquireSessionScannerWorkerLifecycle();
  try {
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
        server.listen(
          containerPort ?? 0,
          containerMode ? '0.0.0.0' : '127.0.0.1',
        );
      });
    } catch (error) {
      terminals?.dispose();
      if (publication) {
        await executor.close().catch(() => {});
        await cleanupExternalSpool();
        throw new Error(INVALID_BOOT_MESSAGE);
      }
      await executor.close().catch(() => {});
      return await closeCsiMountAfterError(csiMount, error);
    }

    const address = server.address() as AddressInfo | null;
    if (!address) {
      terminals?.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await executor.close().catch(() => {});
      await cleanupExternalSpool();
      return await closeCsiMountAfterError(
        csiMount,
        new Error('Managed Runtime worker listener is unavailable.'),
      );
    }
    const publicationServer =
      publication && externalBoot && containerMode
        ? createServer(
            ownedManagedRuntimeRouteGate(
              (() => {
                const publicationApp = createManagedRuntimeHttpApp();
                publicationApp.disable('x-powered-by');
                publication.register(publicationApp, executor);
                return publicationApp;
              })(),
              EXTERNAL_PUBLICATION_ROUTES,
            ),
          )
        : undefined;
    if (publicationServer) {
      publicationServer.maxHeadersCount = 32;
      publicationServer.headersTimeout = 5_000;
      publicationServer.requestTimeout = 5_000;
      publicationServer.keepAliveTimeout = 60_000;
      try {
        await new Promise<void>((resolve, reject) => {
          publicationServer.once('error', reject);
          publicationServer.listen(publicationPort, '0.0.0.0', resolve);
        });
      } catch {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await executor.close();
        await cleanupExternalSpool();
        throw new Error(INVALID_BOOT_MESSAGE);
      }
    }
    const ready =
      boot.version === 2
        ? createManagedContextReady(boot, address.port)
        : Object.freeze({
            type: 'ready',
            version: 1,
            runtimeInstanceId: boot.runtimeInstanceId,
            runtimeIncarnation: boot.runtimeIncarnation,
            leaseId: boot.leaseId,
            epoch: boot.epoch,
            url: `http://127.0.0.1:${address.port}`,
          } satisfies ManagedRuntimeWorkerReady);
    let closing: Promise<void> | undefined;

    return {
      ready: publicationServer
        ? {
            ...ready,
            publication: {
              url: `http://127.0.0.1:${(publicationServer.address() as AddressInfo).port}`,
              paths: EXTERNAL_PUBLICATION_ROUTES.map((route) => route.path),
            },
          }
        : publication
          ? {
              ...ready,
              publication: {
                url: ready.url,
                paths: EXTERNAL_PUBLICATION_ROUTES.map((route) => route.path),
              },
            }
          : ready,
      close: () => {
        closing ??= (async () => {
          const errors: unknown[] = [];
          terminals?.dispose();
          try {
            await executor.close();
          } catch (error) {
            errors.push(error);
          }
          const cleanup = await Promise.allSettled([
            new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeAllConnections();
            }),
            drainUserShell?.(),
            csiMount?.close(),
            publication?.close(),
            publicationServer &&
              new Promise<void>((resolve, reject) => {
                publicationServer.close((error) =>
                  error ? reject(error) : resolve(),
                );
                publicationServer.closeAllConnections();
              }),
            releaseScannerWorkerMode(),
          ]);
          errors.push(
            ...cleanup.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            ),
          );
          if (externalSpoolDir) {
            try {
              await rm(externalSpoolDir, { recursive: true, force: true });
            } catch (error) {
              errors.push(error);
            }
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1)
            throw new AggregateError(
              errors,
              errors[0] instanceof Error
                ? errors[0].message
                : 'Managed Runtime worker shutdown failed.',
              { cause: errors[0] },
            );
        })();
        return closing;
      },
    };
  } catch (error) {
    await releaseScannerWorkerMode().catch(() => {});
    throw error;
  }
}

function attachScannerWorkerCleanup<
  T extends { readonly close: () => Promise<void> },
>(handle: T, releaseScannerWorkerMode: () => Promise<void>): T {
  let closing: Promise<void> | undefined;
  return {
    ...handle,
    close: () => {
      closing ??= (async () => {
        const errors: unknown[] = [];
        try {
          await handle.close();
        } catch (error) {
          errors.push(error);
        }
        try {
          await releaseScannerWorkerMode();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(
            errors,
            errors[0] instanceof Error
              ? errors[0].message
              : 'Managed Runtime worker shutdown failed.',
            { cause: errors[0] },
          );
      })();
      return closing;
    },
  };
}

async function closeCsiMountAfterError(
  mount: ManagedCsiMount | undefined,
  error: unknown,
): Promise<never> {
  try {
    await mount?.close();
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      error instanceof Error
        ? error.message
        : 'Managed Runtime worker startup failed.',
      { cause: error },
    );
  }
  throw error;
}

export async function readManagedRuntimeContainerBoot(
  bootPath: string,
): Promise<
  | ManagedRuntimeWorkerBoot
  | ManagedExternalContextBoot
  | ManagedCsiBoot
  | ManagedCsiFileBoot
  | ManagedRuntimePoolBoot
> {
  if (!path.isAbsolute(bootPath)) throw new Error(INVALID_BOOT_MESSAGE);
  const input = createReadStream(bootPath);
  try {
    const document = await readBootDocument(input);
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(document),
    );
    if (
      parsed &&
      typeof parsed === 'object' &&
      'type' in parsed &&
      parsed.type === 'pool-boot'
    ) {
      const [{ parseManagedRuntimePoolBoot }, { privateDirectory }] =
        await Promise.all([
          import('./managed-runtime-pool-worker.js'),
          import('./managed-external-storage.js'),
        ]);
      await privateDirectory(path.dirname(bootPath));
      return parseManagedRuntimePoolBoot(parsed);
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      (parsed.version === 4 || parsed.version === 5 || parsed.version === 6)
    ) {
      const { parseManagedCsiFileBoot, parseManagedCsiFileJson } = await import(
        './managed-csi-file-envelope.js'
      );
      return parseManagedCsiFileBoot(
        parseManagedCsiFileJson(
          document,
          MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES,
        ),
      );
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === 3
    ) {
      const { parseManagedCsiBoot } = await import('./managed-csi-envelope.js');
      const boot = parseManagedCsiBoot(parsed);
      if (isCsiFilesCapability(boot.context.capabilityDigest))
        throw new Error(INVALID_BOOT_MESSAGE);
      return boot;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === 2
    ) {
      const { readManagedExternalBoot } = await import(
        './managed-external-storage.js'
      );
      return await readManagedExternalBoot(parsed, bootPath);
    }
    const boot = parseWorkerBoot(document);
    if (boot.version !== 1 || boot.isolationClass !== 'session') {
      throw new Error(INVALID_BOOT_MESSAGE);
    }
    return boot;
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  } finally {
    input.destroy();
  }
}

async function readSlotBoot(
  bootPath: string,
): Promise<ManagedExternalContextBoot> {
  const boot = await readManagedRuntimeContainerBoot(bootPath);
  if (boot.version === 2 && 'storage' in boot) return boot;
  throw new Error(INVALID_BOOT_MESSAGE);
}

export async function runManagedRuntimeAttestationWorker(
  containerBootPath?: string,
  containerPort = DEFAULT_MANAGED_WORKER_CONTAINER_PORT,
  options?: {
    readonly standby?: boolean;
    readonly publicationPort?: number;
    readonly passthroughEnv?: readonly string[];
  },
): Promise<void> {
  // A Managed session's host starts its worker over an IPC channel, with the
  // loader vars that only boot this process; the commands it runs must not
  // inherit them. Other launchers choose the worker's environment themselves.
  const workerEnv = process.env;
  if (typeof process.send === 'function') {
    scrubAndReportInheritedLoaderEnv(
      workerEnv,
      'qwen',
      'Managed Runtime worker',
    );
  }
  const passthroughEnv = resolveManagedExtensionPassthroughEnv(
    options?.passthroughEnv,
    process.env['QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV'],
  );
  const standby = options?.standby === true;
  if (standby && containerBootPath !== undefined) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  let boot:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot
    | ManagedRuntimePoolBoot;
  if (standby) {
    const abortController = new AbortController();
    const onShutdownSignal = () => {
      abortController.abort();
    };
    process.on('SIGINT', onShutdownSignal);
    process.on('SIGTERM', onShutdownSignal);
    try {
      await writeStdoutLine(
        `${JSON.stringify(MANAGED_RUNTIME_WORKER_STANDBY_SIGNAL)}\n`,
      );
      if (abortController.signal.aborted) {
        process.stdin.destroy();
        if (process.connected) process.disconnect();
        return;
      }
      const standbyBoot = await readStandbyManagedRuntimeWorkerBoot(
        process.stdin,
        abortController.signal,
      );
      if (standbyBoot === undefined) {
        if (process.connected) process.disconnect();
        return;
      }
      boot = standbyBoot;
    } catch (error) {
      if (abortController.signal.aborted) {
        process.stdin.destroy();
        if (process.connected) process.disconnect();
        return;
      }
      throw error;
    } finally {
      process.off('SIGINT', onShutdownSignal);
      process.off('SIGTERM', onShutdownSignal);
    }
  } else {
    try {
      if (containerBootPath !== undefined) {
        boot = await readManagedRuntimeContainerBoot(containerBootPath);
      } else {
        const rawDocument = await readBootDocument(process.stdin);
        let rawParsed: unknown;
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(rawDocument);
          rawParsed = JSON.parse(rawDocument.toString('utf8'));
        } catch {
          throw new Error(INVALID_BOOT_MESSAGE);
        }
        if (
          rawParsed !== null &&
          typeof rawParsed === 'object' &&
          !Array.isArray(rawParsed) &&
          (rawParsed as Record<string, unknown>)['type'] === 'pool-boot'
        ) {
          const { parseManagedRuntimePoolBoot } = await import(
            './managed-runtime-pool-worker.js'
          );
          boot = parseManagedRuntimePoolBoot(rawParsed);
        } else {
          boot = parseWorkerBoot(rawDocument);
        }
      }
    } catch (error) {
      if (containerBootPath === undefined) throw error;
      process.stderr.write(`${INVALID_BOOT_MESSAGE}\n`);
      process.exitCode = 1;
      return;
    }
  }
  const observation = process.env['QWEN_MANAGED_RUNTIME_OBSERVATION'];
  const observationEnabled = observation === '1';
  const worker =
    boot.type === 'pool-boot'
      ? await (
          await import('./managed-runtime-pool-worker.js')
        ).startManagedRuntimePoolWorker(boot, {
          env: workerEnv,
          // As for a dedicated external worker, see below.
          observationEnabled:
            observationEnabled ||
            (containerBootPath !== undefined && observation === undefined),
          ...(containerBootPath === undefined
            ? {}
            : {
                external: {
                  port: containerPort,
                  contextsDirectory: path.join(
                    path.dirname(containerBootPath),
                    'contexts',
                  ),
                  readBoot: readSlotBoot,
                  passthroughEnv,
                },
              }),
        })
      : await (() => {
          const contextBoot =
            boot.version === 3 ||
            boot.version === 4 ||
            boot.version === 5 ||
            boot.version === 6
              ? boot.context
              : boot;
          return startManagedRuntimeAttestationWorker(
            boot,
            undefined,
            contextBoot.version === 2 &&
              (!('storage' in contextBoot) ||
                contextBoot.managedExtensions !== undefined) &&
              (isWorkspaceToolCapability(contextBoot.capabilityDigest) ||
                contextBoot.managedExtensions !== undefined)
              ? new ManagedShellPublisherRegistry({
                  // Phase 3b: a worker owns its background captures only if the
                  // operator opts in, until the registration chain and
                  // characterization prove resident equivalence. An external
                  // worker has no other way to run background work, so it needs
                  // no opt-in, and any value but '1' turns it off there.
                  enabled:
                    observationEnabled ||
                    (observation === undefined &&
                      'storage' in contextBoot &&
                      contextBoot.managedExtensions?.mode ===
                        'developer-process-group'),
                  workspaceId: (contextBoot as { workspaceId?: string })
                    .workspaceId,
                })
              : undefined,
            containerBootPath === undefined ? undefined : containerPort,
            undefined,
            passthroughEnv || options?.publicationPort !== undefined
              ? {
                  ...(passthroughEnv ? { passthroughEnv } : {}),
                  ...(options?.publicationPort === undefined
                    ? {}
                    : { publicationPort: options.publicationPort }),
                }
              : undefined,
          ).catch((error: unknown) => {
            if ('storage' in contextBoot) throw new Error(INVALID_BOOT_MESSAGE);
            throw error;
          });
        })();

  await new Promise<void>((resolve, reject) => {
    let closing = false;
    const removeSignalListeners = () => {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
    };
    const close = () => {
      if (closing) return;
      closing = true;
      void worker.close().then(
        () => {
          removeSignalListeners();
          // The parent's channel would otherwise keep this process alive.
          if (process.connected) process.disconnect();
          resolve();
        },
        (error: unknown) => {
          removeSignalListeners();
          reject(error);
        },
      );
    };
    const closeAfterOutputFailure = () => {
      process.exitCode = 1;
      close();
    };
    // Keep the signal handlers registered throughout async `worker.close()`
    // (guarded by `closing`) so a lazily imported `proper-lockfile` /
    // `signal-exit` listener registered after startup never sees zero
    // non-signal-exit listeners and re-sends the signal mid-shutdown.
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    // A parent that starts the worker with an IPC channel, such as a Managed
    // session's host, owns its lifetime: however the parent ends, the channel
    // closes and the worker stops its calls and exits.
    if (typeof process.send === 'function') {
      process.channel?.unref();
      process.once('disconnect', close);
      if (!process.connected) close();
    }
    process.stdout.once('error', closeAfterOutputFailure);
    process.stdout.write(`${JSON.stringify(worker.ready)}\n`, (error) => {
      if (error) closeAfterOutputFailure();
    });
  });
}
