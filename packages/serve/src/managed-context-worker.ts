/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { isCsiFilesCapability } from './managed-csi-file-profile.js';
import {
  ManagedToolExecutor,
  realpathDeepestExisting,
  type ManagedShellCapturePublisher,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';
import type { ManagedExtensionToolSetBuilder } from './managed-extension-context-setup.js';
import type { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import { readCurrentProcessGroupId } from './managed-process-group.js';
import type { ManagedToolSetCache } from './managed-tool-set-cache.js';
import { normalizeWorkspaceRelativePath } from './managed-workspace-binding.js';

import {
  constants,
  promises as fs,
  mkdirSync,
  readdirSync,
  type BigIntStats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import type { Application, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  MANAGED_BACKGROUND_WORK_HEADER,
} from './managed-runtime-attestation-contract.js';
import {
  checkManagedContextAttestation,
  MANAGED_CONTEXT_ROUTES,
  ManagedContextInstallations,
  parseManagedContextBoot,
  type ManagedContextBoot,
  type ManagedContextOutcome,
  type WorkerEnvironment,
} from './managed-context-envelope.js';
import { ManagedChildRunSupervisor } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { RemoteShellResultPublisher } from './remote-shell-result-publication.js';
import type { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import {
  ManagedRuntimeLedger,
  processNamespace,
} from './managed-runtime-ledger.js';
import {
  registerManagedRuntimeFenceRoute,
  registerManagedRuntimeToolRoutes,
} from './managed-runtime-tool-routes.js';
import { registerManagedRuntimeToolV3Routes } from './managed-runtime-tool-v3-routes.js';
import { registerManagedRuntimeToolV4Routes } from './managed-runtime-tool-v4-routes.js';
import {
  CONFINED_CONTEXT_WORKER_ROUTES,
  MANAGED_CONTEXT_WORKER_ROUTES,
  MANAGED_HOOK_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MONITOR_WORKER_ROUTE,
  MANAGED_SHELL_WORKER_ROUTE,
  ManagedRuntimeProviderProtocolError,
} from './managed-runtime-route-definitions.js';
import { registerLazyManagedRuntimeProviderRoute } from './managed-runtime-provider-lazy.js';
import {
  WorkspaceActivations,
  WORKSPACE_CONTEXT_CONFIG_REF,
  resolveManagedShellPublisherMode,
} from './managed-workspace-activation.js';
import {
  createLazyManagedHookRuntime,
  registerLazyManagedHookRoutes,
  type ManagedHookExecutorHandle,
} from './managed-hook-lazy.js';
import type {
  ManagedHookManifest,
  ManagedHookRuntime,
} from './managed-hook-runtime.js';
import {
  createLazyManagedMcpRuntime,
  registerLazyManagedMcpRoutes,
  type ManagedMcpExecutorHandle,
} from './managed-mcp-lazy.js';
import type {
  ManagedMcpManifest,
  ManagedMcpRuntime,
} from './managed-mcp-runtime.js';
import { ManagedProcessGroupSupervisor } from './managed-process-group-supervisor.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import { ManagedShellRuntime } from './managed-shell-runtime.js';
import { registerManagedShellRoutes } from './managed-shell-routes.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import { ManagedMonitorRuntime } from './managed-monitor-runtime.js';
import { registerManagedMonitorRoutes } from './managed-monitor-routes.js';
import {
  CONFINEMENT_DENIED,
  CONFINEMENT_UNAVAILABLE,
  runPrivateRootShell,
} from './managed-private-root.js';
export { CONFINED_CONTEXT_WORKER_ROUTES, MANAGED_CONTEXT_WORKER_ROUTES };

type ToolSetCacheModule = typeof import('./managed-tool-set-cache.js');
type ExtensionSetupModule =
  typeof import('./managed-extension-context-setup.js');
type McpRuntimeModule = typeof import('./managed-mcp-runtime.js');
type HookRuntimeModule = typeof import('./managed-hook-runtime.js');

let toolSetCacheModulePromise: Promise<ToolSetCacheModule> | undefined;
function loadManagedToolSetCacheModule(): Promise<ToolSetCacheModule> {
  if (!toolSetCacheModulePromise) {
    toolSetCacheModulePromise = import('./managed-tool-set-cache.js').catch(
      (error) => {
        toolSetCacheModulePromise = undefined;
        throw error;
      },
    );
  }
  return toolSetCacheModulePromise;
}

export interface ManagedContextPreloadedDependencies {
  readonly extensionModule?: ExtensionSetupModule;
  readonly mcpModule?: McpRuntimeModule;
  readonly hookModule?: HookRuntimeModule;
  readonly mcpManifest?: ManagedMcpManifest;
  readonly hookManifest?: ManagedHookManifest;
  readonly mcpManifestPath?: string;
  readonly hookManifestPath?: string;
}

function readManagedManifestEnvPaths(resident: boolean): {
  readonly mcpManifestPath: string | undefined;
  readonly hookManifestPath: string | undefined;
} {
  return {
    mcpManifestPath: resident
      ? undefined
      : process.env['QWEN_MANAGED_MCP_CONFIG'],
    hookManifestPath: resident
      ? undefined
      : process.env['QWEN_MANAGED_HOOK_CONFIG'],
  };
}

/**
 * Preloads only the optional context-worker subsystems actually enabled by
 * `bootDocument` and deployment manifest environment variables. Keeps
 * extensions, MCP SDK, and Hook runner out of the worker's initial static
 * closure on the common cold-boot path.
 */
export async function prepareManagedContextDependencies(
  bootDocument: ManagedContextBoot,
  options?: {
    readonly capturePublisher?: boolean;
    readonly remotePublishers?: boolean;
    readonly transport?: 'ssh' | 'external';
  },
): Promise<ManagedContextPreloadedDependencies> {
  const boot = parseManagedContextBoot(bootDocument);
  if (isCsiFilesCapability(boot.capabilityDigest)) {
    throw new Error('Private CSI file profile requires its dedicated worker.');
  }
  const extensionConfiguration = boot.managedExtensions;
  const foregroundOnly =
    options?.transport !== undefined && !extensionConfiguration;
  if (boot.privateRoot || foregroundOnly) {
    return {};
  }
  const publisherMode = resolveManagedShellPublisherMode({
    capabilityDigest: boot.capabilityDigest,
    managedExtensions: extensionConfiguration !== undefined,
    capturePublisher: options?.capturePublisher === true,
    remotePublishers: options?.remotePublishers === true,
  });
  const resident = publisherMode.resident;
  const { mcpManifestPath, hookManifestPath } =
    readManagedManifestEnvPaths(resident);
  const needExtension = extensionConfiguration !== undefined;
  const needMcp = needExtension || Boolean(mcpManifestPath);
  const needHook = needExtension || Boolean(hookManifestPath);
  if (!needExtension && !needMcp && !needHook) {
    return { mcpManifestPath, hookManifestPath };
  }
  const [extensionModule, mcpModule, hookModule] = await Promise.all([
    needExtension
      ? import('./managed-extension-context-setup.js')
      : Promise.resolve(undefined),
    needMcp ? import('./managed-mcp-runtime.js') : Promise.resolve(undefined),
    needHook ? import('./managed-hook-runtime.js') : Promise.resolve(undefined),
  ]);
  const mcpManifest = mcpModule
    ? mcpModule.loadManagedMcpManifest(mcpManifestPath)
    : undefined;
  const hookManifest = hookModule
    ? hookModule.loadManagedHookManifest(hookManifestPath)
    : undefined;
  return {
    extensionModule,
    mcpModule,
    hookModule,
    mcpManifest,
    hookManifest,
    mcpManifestPath,
    hookManifestPath,
  };
}

const debugLogger = createDebugLogger('MANAGED_CONTEXT_WORKER');

/** `ledger.json` is the name that workers used before they kept one each. */
const WORKER_LEDGER_FILE = /^ledger(-[0-9a-f-]+)?\.json$/u;

const REFUSAL_MESSAGES = Object.freeze({
  managed_runtime_attestation_invalid:
    'Managed Runtime attestation request is invalid.',
  managed_runtime_identity_conflict:
    'Managed Runtime immutable identity conflicts.',
  managed_context_conflict:
    'Managed context conflicts with an earlier installation.',
  managed_context_unavailable: 'Managed context directory is unavailable.',
});

/**
 * The Workspace mount of a boot v2 Runtime. The mount root stays data until
 * a directory below it is verified; the root's device and inode are then
 * pinned for the Runtime's lifetime, so a replaced or remounted root is
 * refused rather than followed.
 */
export class ManagedContextMount {
  readonly #mountRoot: string;
  #root: { readonly dev: bigint; readonly ino: bigint } | undefined;

  constructor(
    mountRoot: string,
    private readonly verifyStorage?: () => Promise<void>,
  ) {
    this.#mountRoot = mountRoot;
  }

  get isAvailable(): boolean {
    return true;
  }

  /**
   * The effective directory of a Workspace-relative directory in W0a's
   * normal form, or undefined when it is not a readable directory at exactly
   * that path below the pinned root, with no symbolic link on the way.
   */
  async resolve(cwdRelative: string): Promise<string | undefined> {
    return this.resolveDirectory(cwdRelative, true);
  }

  /**
   * Re-check a previously resolved directory after an asynchronous lazy tool
   * load without repeating the storage verification already performed at entry
   * (and without adding an extra O(N) mount verification to the hot path).
   */
  async revalidateDirectory(cwdRelative: string): Promise<boolean> {
    return (await this.resolveDirectory(cwdRelative, false)) !== undefined;
  }

  private async resolveDirectory(
    cwdRelative: string,
    verifyStorage: boolean,
  ): Promise<string | undefined> {
    if (!isHostAbsolute(this.#mountRoot)) {
      return undefined;
    }
    if (cwdRelative !== '') {
      try {
        normalizeWorkspaceRelativePath(cwdRelative);
      } catch {
        return undefined;
      }
    }
    let rootStats: BigIntStats;
    let directory: string;
    try {
      if (verifyStorage) await this.verifyStorage?.();
      const root = await fs.realpath(this.#mountRoot);
      rootStats = await fs.stat(root, { bigint: true });
      directory = path.join(root, ...cwdRelative.split('/'));
      if (
        (await fs.realpath(directory)) !== directory ||
        !(await fs.stat(directory)).isDirectory()
      ) {
        return undefined;
      }
      await fs.access(directory, constants.R_OK | constants.X_OK);
    } catch {
      return undefined;
    }
    const pinned = this.#root;
    if (pinned === undefined) {
      this.#root = { dev: rootStats.dev, ino: rootStats.ino };
    } else if (pinned.dev !== rootStats.dev || pinned.ino !== rootStats.ino) {
      return undefined;
    }
    return directory;
  }

  /**
   * Ensures a validated Workspace-relative directory exists below the pinned
   * mount root without traversing or creating through any symbolic link, then
   * returns the same canonical verified path as `resolve`. Used only during
   * context installation on shared external workspaces.
   */
  async ensureDirectory(cwdRelative: string): Promise<string | undefined> {
    try {
      if (normalizeWorkspaceRelativePath(cwdRelative) !== cwdRelative) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    if (cwdRelative === '.') {
      return this.resolve('.');
    }
    const existing = await this.resolve(cwdRelative);
    if (existing !== undefined) {
      return existing;
    }
    if (process.platform !== 'linux') return undefined;
    const root = await this.resolve('.');
    const pinned = this.#root;
    if (!root || !pinned) return undefined;
    const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let parent;
    try {
      parent = await fs.open(root, flags);
      const stats = await parent.stat({ bigint: true });
      if (stats.dev !== pinned.dev || stats.ino !== pinned.ino)
        return undefined;
      let current = root;
      for (const segment of cwdRelative.split('/')) {
        // Keep the parent open so renaming an ancestor cannot redirect mkdir.
        const address = `/proc/self/fd/${parent.fd}`;
        const next = `${address}/${segment}`;
        let child;
        try {
          child = await fs.open(next, flags);
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
            (await this.rootDirectory()) !== root ||
            (await fs.realpath(address)) !== current
          )
            return undefined;
          try {
            await fs.mkdir(next, { mode: 0o700 });
          } catch (mkdirError) {
            if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST')
              return undefined;
          }
          child = await fs.open(next, flags);
        }
        const previous = parent;
        parent = child;
        await previous.close();
        current = path.join(current, segment);
      }
    } catch {
      return undefined;
    } finally {
      await parent?.close();
    }
    return this.resolve(cwdRelative);
  }

  /**
   * The canonical mount root, or undefined when it is unreadable or its
   * device and inode no longer match the pinned ones. A binding whose own
   * directory stopped resolving is still judged against the location it
   * occupied, which needs the same root `resolve` would have joined onto.
   */
  async rootDirectory(): Promise<string | undefined> {
    if (!isHostAbsolute(this.#mountRoot)) {
      return undefined;
    }
    try {
      await this.verifyStorage?.();
      const root = await fs.realpath(this.#mountRoot);
      const stats = await fs.stat(root, { bigint: true });
      const pinned = this.#root;
      if (
        pinned !== undefined &&
        (pinned.dev !== stats.dev || pinned.ino !== stats.ino)
      ) {
        return undefined;
      }
      return root;
    } catch {
      return undefined;
    }
  }
}

/**
 * Where an installed sibling Session's directory is now. `mount.resolve`
 * answers only for a canonical, readable directory; a binding that was
 * removed, or replaced by a symlink, still has a knowable location. A
 * resolvable redirect retains ownership of its target; a resolution error
 * retains the occupied path without vetoing unrelated shared reads.
 */
const DEFAULT_MOUNT_RESOLVE = ManagedContextMount.prototype.resolve;
const DEFAULT_MOUNT_ROOT_DIRECTORY =
  ManagedContextMount.prototype.rootDirectory;
const FAST_SIBLING_CONCURRENCY = 16;
const CUSTOM_MOUNT_SIBLING_CONCURRENCY = 8;

async function resolveSiblingPathUnderRoot(
  root: string,
  cwdRelative: string,
): Promise<string> {
  const occupied = path.join(root, ...cwdRelative.split('/'));
  try {
    return await realpathDeepestExisting(occupied);
  } catch {
    return occupied;
  }
}

async function siblingDirectory(
  mount: ManagedContextMount,
  cwdRelative: string,
): Promise<string | undefined> {
  const resolved = await mount.resolve(cwdRelative);
  if (resolved !== undefined) return resolved;
  const root = await mount.rootDirectory();
  if (root === undefined) return undefined;
  return resolveSiblingPathUnderRoot(root, cwdRelative);
}

/**
 * Whether a mount root is absolute on this host. The boot rule also admits
 * the other platform's forms, which would otherwise resolve against the
 * process's working directory or drive.
 */
function isHostAbsolute(mountRoot: string): boolean {
  return process.platform === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(mountRoot)
    : mountRoot.startsWith('/');
}

/**
 * Picks the capture funnel of one prepare by the capture's own identity. A
 * background Shell or Monitor capture belongs to the record funnel of its
 * Session; a foreground result belongs to its own publication grant, and
 * the same Session owning both at once is a legal, ordinary topology — a
 * Session-level mixed-mode check can never tell the two apart.
 */
export function selectShellCapturePublisher(
  remotePublishers: ManagedShellPublisherRegistry,
  remotePublisher: RemoteShellResultPublisher,
  brokerPullsBackground = false,
): ManagedShellCapturePublisher {
  return {
    // The retirement gate reads this flag — the selector owns both funnels'
    // installed state, exactly like the inline composite it replaced.
    get hasInstalledPublication() {
      return (
        remotePublishers.hasInstalledPublication ||
        remotePublisher.hasInstalledPublication
      );
    },
    async prepare(request) {
      if (request.capture.background === true) {
        // The detached handle carries no result manifest, so an
        // unregistered Session funnel is the one place the record could
        // never settle — admission refuses it instead of silently parking
        // the capture on the publication. An external worker has no such
        // funnel: the Broker pulls the run.
        if (
          !brokerPullsBackground &&
          !remotePublishers.hasSession(request.reference.sessionId)
        )
          throw new Error(
            'Background captures require their Session publisher.',
          );
        return {
          ...(await remotePublishers.prepare(request)),
          publisher: remotePublishers,
        };
      }
      if (remotePublisher.hasExecution(request.capture.executionCallId)) {
        // The foreground result's own funnel; the Session's background
        // lane registered beside it is not a conflict.
        return {
          ...(await remotePublisher.prepare(request)),
          publisher: remotePublisher,
        };
      }
      const selected = remotePublishers.hasSession(request.reference.sessionId)
        ? remotePublishers
        : remotePublisher;
      return {
        ...(await selected.prepare(request)),
        publisher: selected,
      };
    },
    discardWorkerRun(executionCallId) {
      remotePublishers.discardWorkerRun?.(executionCallId);
    },
    releaseExecution(executionCallId) {
      remotePublishers.releaseExecution(executionCallId);
    },
  };
}

export interface ManagedExternalCapturePublisher
  extends ManagedShellCapturePublisher {
  hasExecution(executionCallId: string): boolean;
}

function wrapExternalPublicationPublisher(
  externalPublication: ManagedExternalCapturePublisher,
  fallback?: ManagedShellCapturePublisher,
): ManagedShellCapturePublisher {
  if (!fallback) return externalPublication;
  return {
    get hasInstalledPublication() {
      return fallback.hasInstalledPublication;
    },
    get retiresOnDrainProof() {
      return (
        externalPublication.retiresOnDrainProof === true ||
        fallback.retiresOnDrainProof === true
      );
    },
    async prepare(request) {
      if (
        !request.capture.background &&
        !request.capture.monitoring &&
        externalPublication.hasExecution(request.capture.executionCallId)
      ) {
        return {
          ...(await externalPublication.prepare(request)),
          publisher: externalPublication,
        };
      }
      const prepared = await fallback.prepare(request);
      return {
        ...prepared,
        publisher: prepared.publisher ?? fallback,
      };
    },
    async discardWorkerRun(executionCallId) {
      if (externalPublication.hasExecution(executionCallId)) {
        await externalPublication.discardWorkerRun?.(executionCallId);
        return;
      }
      await fallback.discardWorkerRun?.(executionCallId);
    },
    releaseExecution(executionCallId) {
      externalPublication.releaseExecution?.(executionCallId);
      fallback.releaseExecution?.(executionCallId);
    },
  };
}

/**
 * Mounts attestation v3, context installation and the Tool v2 routes for a
 * boot v2 document. A tool call runs only for a Session with an installed
 * context, in its effective directory, verified again for every call.
 */
export function registerManagedContextRoutes(
  app: Application,
  bootDocument: ManagedContextBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  mount = new ManagedContextMount(bootDocument.mountRoot),
  ledger?: ManagedRuntimeLedger,
  transport?: 'ssh' | 'external',
  externalPublication?: ManagedExternalCapturePublisher,
  confinementQualified = false,
  preloaded?: ManagedContextPreloadedDependencies,
  runtimeOptions?: {
    readonly passthroughEnv?: readonly string[];
    readonly disableShell?: boolean;
    readonly executionEnvironment?: 'container' | 'local';
  },
): ManagedToolExecutor {
  const boot = parseManagedContextBoot(bootDocument);
  const passthroughEnv = runtimeOptions?.passthroughEnv;
  const extensionEnvironmentOptions = passthroughEnv?.length
    ? { passthroughEnv }
    : undefined;
  if (isCsiFilesCapability(boot.capabilityDigest))
    throw new Error('Private CSI file profile requires its dedicated worker.');
  const shellDisabled = runtimeOptions?.disableShell === true;
  if (shellDisabled && boot.managedExtensions !== undefined) {
    throw new Error('Managed extensions require shell execution.');
  }
  const installations = new ManagedContextInstallations(boot);
  let extensionRuntime: ManagedExtensionRuntime | undefined;
  let extensionToolSet: ManagedExtensionToolSetBuilder | undefined;
  const extensionConfiguration = boot.managedExtensions;
  const processDirectory = extensionConfiguration
    ? path.join(
        extensionConfiguration.cacheDirectory,
        'owners',
        createHash('sha256')
          .update(
            `${boot.tenantId}\0${boot.workspaceId}\0${boot.runtimeInstanceId}\0${boot.epoch}`,
          )
          .digest('hex'),
      )
    : undefined;
  // An external worker can be restarted in place on the same boot document, so
  // each of its processes keeps a ledger that the next one can account for.
  const restartable = transport === 'external';
  // Background commands run in units that the ledger does not name.
  const accountable =
    restartable && !process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
  let predecessors: string[] = [];
  if (extensionConfiguration && !ledger && processDirectory) {
    mkdirSync(processDirectory, { recursive: true, mode: 0o700 });
    if (restartable)
      predecessors = readdirSync(processDirectory)
        .filter((file) => WORKER_LEDGER_FILE.test(file))
        .map((file) => path.join(processDirectory, file));
    const pgid = readCurrentProcessGroupId();
    if (!Number.isSafeInteger(pgid) || pgid < 2)
      throw new Error('Worker process group is unavailable.');
    ledger = ManagedRuntimeLedger.create({
      workFile: path.join(
        processDirectory,
        restartable ? `ledger-${randomUUID()}.json` : 'ledger.json',
      ),
      worker: {
        pid: process.pid,
        pgid,
        groupOwned: false,
        incarnation: boot.runtimeIncarnation,
        startedAt: Date.now(),
        ...(accountable
          ? { uptimeMs: os.uptime() * 1000, namespace: processNamespace() }
          : {}),
      },
    });
  }

  const extensionProcesses =
    extensionConfiguration && preloaded?.extensionModule
      ? preloaded.extensionModule.createManagedExtensionProcessOwners(
          extensionConfiguration.mode,
          {
            ledger,
            cgroupRoot: extensionConfiguration.cgroupRoot,
            directory: processDirectory,
          },
        )
      : undefined;
  if (extensionConfiguration && !extensionProcesses) {
    throw new Error(
      'Managed extension runtime requires preloaded extension dependencies.',
    );
  }
  const foregroundOnly =
    shellDisabled || (transport !== undefined && !extensionConfiguration);
  const shellForegroundOnly =
    shellDisabled || transport === 'ssh' || foregroundOnly;
  const extensionAssetKeysBySession = new Map<string, Set<string>>();
  let toolSetCache: ManagedToolSetCache | undefined;
  let toolSetCacheClosed = false;
  // The cache module statically reaches the admitted tool classes, so it stays
  // out of the worker's first-frame closure and loads on the first tool call.
  const ensureToolSetCache = async (): Promise<
    ManagedToolSetCache | undefined
  > => {
    const { ManagedToolSetCache: Cache, createAssetKeyPruner } =
      await loadManagedToolSetCacheModule();
    if (toolSetCacheClosed) return undefined;
    toolSetCache ??= new Cache({
      onEvict: createAssetKeyPruner(extensionAssetKeysBySession),
    });
    return toolSetCache;
  };
  const activations = new WorkspaceActivations({
    onRelease: (sessionId) => {
      toolSetCache?.evict(runtimeSessionKey(boot.runtimeInstanceId, sessionId));
      const assetKeys = extensionAssetKeysBySession.get(sessionId);
      if (!assetKeys) return;
      extensionAssetKeysBySession.delete(sessionId);
      for (const assetKey of assetKeys) {
        const stillReferenced = [...extensionAssetKeysBySession.values()].some(
          (keys) => keys.has(assetKey),
        );
        if (!stillReferenced) {
          toolSetCache?.evict(assetKey);
        }
      }
    },
  });
  const publisherMode = resolveManagedShellPublisherMode({
    capabilityDigest: boot.capabilityDigest,
    managedExtensions: extensionConfiguration !== undefined,
    capturePublisher: capturePublisher !== undefined,
    remotePublishers: remotePublishers !== undefined,
  });
  // Without a cgroup, a restarted worker must be able to prove from the ledger
  // that the background commands of this one are gone.
  const processGroups =
    restartable &&
    !foregroundOnly &&
    extensionConfiguration?.mode === 'developer-process-group' &&
    ledger?.accountable &&
    remotePublishers?.ownsBackgroundCaptures
      ? new ManagedProcessGroupSupervisor(ledger)
      : undefined;
  const declareBackgroundWork: express.RequestHandler = (_req, res, next) => {
    if (processGroups) res.setHeader(MANAGED_BACKGROUND_WORK_HEADER, '1');
    next();
  };
  const resident = publisherMode.resident;
  if (resident && boot.isolationClass !== 'workspace')
    throw new Error('Resident Workspace requires Workspace isolation.');
  const requiresActivation = publisherMode.requiresActivation;
  let executor: ManagedToolExecutor;
  const admissionOpen = (): boolean => executor.isAdmissionOpen;
  const remotePublisher = publisherMode.remotePublisher
    ? new RemoteShellResultPublisher()
    : undefined;
  const basePublisher: ManagedShellCapturePublisher | undefined =
    capturePublisher ??
    (remotePublishers && remotePublisher
      ? selectShellCapturePublisher(
          remotePublishers,
          remotePublisher,
          processGroups !== undefined,
        )
      : (remotePublishers ?? remotePublisher));
  const publisher: ManagedShellCapturePublisher | undefined =
    externalPublication && basePublisher !== externalPublication
      ? wrapExternalPublicationPublisher(externalPublication, basePublisher)
      : basePublisher;
  remotePublisher?.registerInstallRoute(app, boot, admissionOpen);
  const [attestRoute, contextRoute] = MANAGED_CONTEXT_ROUTES;

  const observeEnvironment = () =>
    readWorkerEnvironment(
      transport ?? runtimeOptions?.executionEnvironment ?? 'local',
      boot.privateRoot
        ? 'sh'
        : shellDisabled || resident
          ? 'none'
          : 'configured',
    );

  app.post(
    attestRoute.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot),
    declareBackgroundWork,
    managedRuntimeJsonBody(attestRoute.requestBodyLimitBytes),
    async (req: express.Request, res: express.Response) => {
      const outcome = checkManagedContextAttestation(req.body, boot);
      if (outcome.status === 200 && boot.privateRoot && !confinementQualified) {
        res.status(409).json({ code: CONFINEMENT_UNAVAILABLE });
        return;
      }
      if (
        outcome.status === 200 &&
        req.get('X-Qwen-Managed-Worker-Environment') === '1' &&
        admissionOpen()
      ) {
        const workerEnvironment = await observeEnvironment();
        res.json({ ...outcome.body, workerEnvironment });
        return;
      }
      send(res, outcome);
    },
    handleManagedRuntimeJsonError,
  );
  const allowMissingInstallDirectory =
    transport === 'external' &&
    boot.isolationClass === 'workspace' &&
    !boot.privateRoot;
  app.post(
    contextRoute.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot),
    declareBackgroundWork,
    managedRuntimeJsonBody(contextRoute.requestBodyLimitBytes),
    async (req: express.Request, res: express.Response) => {
      if (
        boot.privateRoot &&
        (!confinementQualified || req.body?.binding?.cwdRelative !== '.')
      ) {
        res.status(409).json({
          code: confinementQualified
            ? CONFINEMENT_DENIED
            : CONFINEMENT_UNAVAILABLE,
        });
        return;
      }
      const install = () =>
        installations.install(
          req.body,
          async (binding) =>
            (allowMissingInstallDirectory
              ? await mount.ensureDirectory(binding.cwdRelative)
              : await mount.resolve(binding.cwdRelative)) !== undefined,
          admissionOpen,
        );
      const outcome = await (allowMissingInstallDirectory
        ? executor.serializeContextInstall(install)
        : install());
      if (
        outcome.status !== 200 ||
        req.get('X-Qwen-Managed-Worker-Environment') !== '1'
      ) {
        send(res, outcome);
        return;
      }
      const workerEnvironment = await observeEnvironment();
      res.json({ ...outcome.body, workerEnvironment });
    },
    handleManagedRuntimeJsonError,
  );

  if (boot.privateRoot) {
    const recipe = boot.privateRoot;
    executor = new ManagedToolExecutor(
      async (reference) => {
        const isActive = () =>
          confinementQualified && activations.isActive(reference.sessionId);
        if (
          !isActive() ||
          installations.installed(reference.sessionId)?.cwdRelative !== '.'
        )
          return undefined;
        const directory = await mount.resolve('.');
        if (directory === undefined || directory !== boot.mountRoot)
          return undefined;
        return {
          sessionId: reference.sessionId,
          directory,
          isActive,
          admitsDirectory: () => false,
          tools: new Map(),
        };
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        confinedShell: (directory, command, signal) =>
          runPrivateRootShell(recipe, directory, command, signal),
      },
    );
    if (confinementQualified) {
      activations.register(app, boot, installations, executor);
      registerManagedRuntimeToolRoutes(app, boot, executor);
    }
    return executor;
  }

  const manifestEnv =
    preloaded &&
    ('mcpManifestPath' in preloaded || 'hookManifestPath' in preloaded)
      ? {
          mcpManifestPath: preloaded.mcpManifestPath,
          hookManifestPath: preloaded.hookManifestPath,
        }
      : readManagedManifestEnvPaths(resident);
  const resolveRuntimeDirectory = async (runtimeSessionId: string) => {
    if (
      !admissionOpen() ||
      !mount.isAvailable ||
      resident ||
      !requiresActivation ||
      !activations.isActive(runtimeSessionId) ||
      extensionRuntime?.isChanging(runtimeSessionId) === true
    )
      return undefined;
    const binding = installations.installed(runtimeSessionId);
    const directory = binding && (await mount.resolve(binding.cwdRelative));
    return admissionOpen() &&
      mount.isAvailable &&
      activations.isActive(runtimeSessionId)
      ? directory
      : undefined;
  };

  let eagerMcp: ManagedMcpRuntime | undefined;
  let mcp: ManagedMcpExecutorHandle | undefined;
  if (!foregroundOnly) {
    if (preloaded?.mcpModule && extensionProcesses) {
      eagerMcp = new preloaded.mcpModule.ManagedMcpRuntime(
        boot,
        resolveRuntimeDirectory,
        preloaded.mcpManifest ??
          preloaded.mcpModule.loadManagedMcpManifest(
            manifestEnv.mcpManifestPath,
          ),
        extensionProcesses,
        extensionEnvironmentOptions,
      );
      mcp = eagerMcp;
      registerLazyManagedMcpRoutes(app, boot, eagerMcp);
    } else {
      const lazyMcp = createLazyManagedMcpRuntime(
        boot,
        resolveRuntimeDirectory,
        {
          manifestPath: manifestEnv.mcpManifestPath,
          manifest: preloaded?.mcpManifest,
        },
      );
      mcp = lazyMcp;
      registerLazyManagedMcpRoutes(app, boot, lazyMcp);
    }
  }

  let eagerHooks: ManagedHookRuntime | undefined;
  let hooks: ManagedHookExecutorHandle | undefined;
  if (!foregroundOnly) {
    if (preloaded?.hookModule && extensionProcesses) {
      eagerHooks = new preloaded.hookModule.ManagedHookRuntime(
        boot,
        resolveRuntimeDirectory,
        preloaded.hookManifest ??
          preloaded.hookModule.loadManagedHookManifest(
            manifestEnv.hookManifestPath,
          ),
        extensionProcesses,
        extensionEnvironmentOptions,
      );
      hooks = eagerHooks;
      registerLazyManagedHookRoutes(app, boot, eagerHooks);
    } else {
      const lazyHooks = createLazyManagedHookRuntime(
        boot,
        resolveRuntimeDirectory,
        {
          manifestPath: manifestEnv.hookManifestPath,
          manifest: preloaded?.hookManifest,
        },
      );
      hooks = lazyHooks;
      registerLazyManagedHookRoutes(app, boot, lazyHooks);
    }
  }
  // H3 background Shells share the delegation the Hook commands already use;
  // unset or empty both mean no delegation, and the executor keeps its
  // committed refusal then.
  const cgroupRoot = resident
    ? undefined
    : process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
  const backgroundSupervisor =
    !foregroundOnly && cgroupRoot
      ? ManagedChildRunSupervisor.create({ cgroupRoot })
      : processGroups;
  const backgroundRegistry = new ManagedBackgroundShellRegistry();
  // One monitor registry shared by executor and maintenance routes: a
  // private second instance could only ever answer unknown.
  const monitorRegistry = new ManagedMonitorRegistry();
  const resolveSessionDirectory = async (sessionId: string) => {
    const isActive = () =>
      extensionRuntime?.isChanging(sessionId) !== true &&
      admissionOpen() &&
      mount.isAvailable &&
      (!requiresActivation || activations.isActive(sessionId));
    if (!isActive()) {
      return undefined;
    }
    const binding = installations.installed(sessionId);
    if (!binding) return undefined;
    const directory = await mount.resolve(binding.cwdRelative);
    if (directory === undefined || !isActive()) {
      return undefined;
    }
    return { directory, isActive, cwdRelative: binding.cwdRelative };
  };
  executor = new ManagedToolExecutor(
    async (reference, invocation) => {
      const resolved = await resolveSessionDirectory(reference.sessionId);
      if (!resolved) {
        return undefined;
      }
      const { directory, isActive, cwdRelative } = resolved;
      // Built lazily so failed extension admission or read-only asset tools
      // never register an orphaned base sessionProjectDir / sessionModel entry.
      const sessionId = runtimeSessionKey(
        boot.runtimeInstanceId,
        reference.sessionId,
      );
      const cache = await ensureToolSetCache();
      // Dynamic import yields to the event loop; re-check liveness before
      // building so a close() during module load cannot resurrect the cache.
      if (!cache || !isActive()) {
        return undefined;
      }
      const revalidate = async () => {
        if (!isActive()) return false;
        const binding = installations.installed(reference.sessionId);
        if (!binding || binding.cwdRelative !== cwdRelative) return false;
        if (!(await mount.revalidateDirectory(cwdRelative))) return false;
        const current = installations.installed(reference.sessionId);
        return (
          isActive() &&
          current !== undefined &&
          current.cwdRelative === cwdRelative
        );
      };
      const createBaseToolSet = async (): Promise<ManagedToolSet> => ({
        ...cache.getOrCreate({
          sessionId,
          directory,
          workspaceRoot: requiresActivation ? boot.mountRoot : directory,
          resident,
          disableShell: shellDisabled,
        }),
        isActive,
        revalidate,
      });
      let toolSet: ManagedToolSet;
      if (invocation) {
        if (!extensionToolSet)
          throw new Error('Extension tool context is unavailable.');
        toolSet = await extensionToolSet(
          reference,
          invocation,
          isActive,
          createBaseToolSet,
        );
        if (resident) {
          const { restrictManagedToolSetToResident } =
            await loadManagedToolSetCacheModule();
          toolSet = restrictManagedToolSetToResident(toolSet);
        }
      } else {
        toolSet = await createBaseToolSet();
      }
      return {
        ...toolSet,
        isActive: toolSet.isActive ?? isActive,
        revalidate: toolSet.revalidate ?? revalidate,
      };
    },
    publisher,
    mcp,
    hooks,
    async (sessionId, realPath, ownDirectory) => {
      const targets = typeof realPath === 'string' ? [realPath] : realPath;
      if (targets.length === 0) return false;
      // A stale binding still owns its missing or symlinked location, but
      // must not veto targets in unrelated shared directories.
      const contains = (directory: string, target: string): boolean => {
        const relative = path.relative(directory, target);
        return (
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      };
      const root = await mount.rootDirectory();
      if (root === undefined) return true;
      const candidateCwds = new Set<string>();
      for (const [otherId, binding] of installations.bindings()) {
        if (otherId === sessionId) continue;
        if (resident && !activations.isActive(otherId)) continue;
        // Only a binding AT the mount root exempts: the shared Workspace
        // itself owns nothing. Skipping '.' avoids redundant resolve calls
        // once the mount root itself has been verified above.
        if (binding.cwdRelative !== '.') {
          candidateCwds.add(binding.cwdRelative);
        }
      }
      // A target inside the caller's own directory is the caller's business
      // only when that directory is private: a Session bound at the mount
      // root (`'.'`, a Workspace selection without `cwd_relative`) delimits
      // no private area, so its targets stay subject to sibling ownership.
      const allOwnEstate =
        ownDirectory !== root &&
        targets.every((target) => contains(ownDirectory, target));
      const claimsAnyTarget = (directory: string): boolean => {
        if (directory === root) return false;
        // Ownership runs in both directions. Inside the caller's own estate
        // only a Session installed strictly below it owns the target: one at
        // the same directory shares it, and one above it leaves it intact, or
        // the caller could not read its own files.
        const strictSubdirOfOwn =
          directory !== ownDirectory && contains(ownDirectory, directory);
        for (const target of targets) {
          if (!contains(directory, target)) continue;
          const targetOwnEstate =
            ownDirectory !== root && contains(ownDirectory, target);
          if (!targetOwnEstate || strictSubdirOfOwn) {
            return true;
          }
        }
        return false;
      };
      const uniqueCwds = [...candidateCwds];
      // Standard ManagedContextMount shares a single verified root across all
      // siblings; subclasses (e.g. ManagedCsiMount) and spied mounts keep
      // per-sibling resolve() so their fencing hooks observe every candidate.
      const useFastPath =
        mount.resolve === DEFAULT_MOUNT_RESOLVE &&
        mount.rootDirectory === DEFAULT_MOUNT_ROOT_DIRECTORY;
      const concurrency = useFastPath
        ? FAST_SIBLING_CONCURRENCY
        : CUSTOM_MOUNT_SIBLING_CONCURRENCY;
      for (let offset = 0; offset < uniqueCwds.length; offset += concurrency) {
        const batch = uniqueCwds.slice(offset, offset + concurrency);
        const directories = await Promise.all(
          batch.map((cwdRelative) =>
            useFastPath
              ? resolveSiblingPathUnderRoot(root, cwdRelative)
              : siblingDirectory(mount, cwdRelative),
          ),
        );
        for (const directory of directories) {
          // A binding that cannot be located at all cannot prove the outside
          // target is shared — and it cannot veto the caller's own estate
          // either, which is the caller's business by the test above. The
          // exemption holds only while the root that granted it is still the
          // live one: a mount that fenced between the read above and this
          // sibling's resolution made the sibling unlocatable, and excusing it
          // then would flip the veto from deny to allow.
          if (directory === undefined) {
            if (allOwnEstate && (await mount.rootDirectory()) === root) {
              continue;
            }
            return true;
          }
          if (claimsAnyTarget(directory)) {
            return true;
          }
        }
      }
      // Confirm the mount remained intact across concurrent sibling lookups.
      if (useFastPath && (await mount.rootDirectory()) !== root) {
        return true;
      }
      return false;
    },
    backgroundSupervisor,
    backgroundRegistry,
    monitorRegistry,
    {
      ledger,
      sshForegroundOnly: shellForegroundOnly,
      directoryForSession: resolveSessionDirectory,
      onClose: () => {
        toolSetCacheClosed = true;
        extensionAssetKeysBySession.clear();
        toolSetCache?.clear();
      },
    },
  );
  if (!shellForegroundOnly) {
    registerManagedShellRoutes(
      app,
      boot,
      new ManagedShellRuntime(backgroundRegistry),
    );
    registerManagedMonitorRoutes(
      app,
      boot,
      new ManagedMonitorRuntime(monitorRegistry),
    );
  } else {
    for (const route of [
      MANAGED_MCP_WORKER_ROUTE,
      MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
      MANAGED_MCP_RECLAIM_WORKER_ROUTE,
      MANAGED_HOOK_WORKER_ROUTE,
      MANAGED_SHELL_WORKER_ROUTE,
      MANAGED_MONITOR_WORKER_ROUTE,
    ]) {
      app.post(
        route.path,
        managedRuntimeNoStore,
        authorizeManagedRuntime(boot),
        (_req, res) => {
          res.status(501).json({ code: 'managed_runtime_profile_unsupported' });
        },
      );
    }
  }
  registerLazyManagedRuntimeProviderRoute(
    app,
    boot,
    executor,
    async (sessionId) => {
      const binding = installations.installed(sessionId);
      if (
        !requiresActivation ||
        (binding !== undefined &&
          binding.contextConfigRef !== WORKSPACE_CONTEXT_CONFIG_REF)
      ) {
        throw new ManagedRuntimeProviderProtocolError(
          'Managed Runtime provider configuration is unsupported.',
          501,
          'managed_runtime_provider_unsupported',
        );
      }
      const isActive = () =>
        extensionRuntime?.isChanging(sessionId) !== true &&
        !executor.isAdmissionSealed &&
        mount.isAvailable &&
        activations.isActive(sessionId);
      if (!isActive()) return undefined;
      const directory = binding && (await mount.resolve(binding.cwdRelative));
      return directory === undefined
        ? undefined
        : {
            directory,
            workspaceRoot: boot.mountRoot,
            preapproved: true,
            filesOnly: resident || shellDisabled,
            isActive,
          };
    },
    shellForegroundOnly,
  );

  if (
    extensionConfiguration &&
    preloaded?.extensionModule &&
    eagerMcp &&
    eagerHooks &&
    extensionProcesses
  ) {
    const extensionSetup =
      preloaded.extensionModule.setupManagedExtensionContext({
        app,
        boot,
        extensionConfiguration,
        extensionProcesses,
        mcp: eagerMcp,
        hooks: eagerHooks,
        executor,
        mount,
        ...(allowMissingInstallDirectory
          ? {
              ensureDirectory: (cwdRelative: string) =>
                mount.ensureDirectory(cwdRelative),
            }
          : {}),
        installations,
        activations,
        requiresActivation,
        transport,
        ...(passthroughEnv ? { passthroughEnv } : {}),
        admissionOpen,
        runtimeSessionKey,
        getHostEnv: () => process.env,
        acquireToolSetCache: ensureToolSetCache,
        trackExtensionAssetKey: (sessionId, assetKey) => {
          let trackedKeys = extensionAssetKeysBySession.get(sessionId);
          if (!trackedKeys) {
            trackedKeys = new Set();
            extensionAssetKeysBySession.set(sessionId, trackedKeys);
          }
          trackedKeys.add(assetKey);
        },
      });
    extensionRuntime = extensionSetup.extensionRuntime;
    extensionToolSet = extensionSetup.extensionToolSet;
  }

  activations.register(app, boot, installations, executor);
  registerManagedRuntimeToolRoutes(app, boot, executor);
  registerManagedRuntimeToolV4Routes(app, boot, executor);
  if (publisher) {
    registerManagedRuntimeToolV3Routes(app, boot, executor);
  }
  if (restartable && extensionProcesses) {
    registerManagedRuntimeFenceRoute(
      app,
      boot,
      executor,
      settlePredecessors(predecessors, extensionProcesses),
    );
  }
  remotePublishers?.register(
    app,
    boot,
    (sessionId) =>
      admissionOpen() &&
      mount.isAvailable &&
      requiresActivation &&
      activations.isActive(sessionId) &&
      installations.installed(sessionId) !== undefined,
  );
  return executor;
}

/**
 * Stops what earlier processes of this worker left running. Resolves to the
 * identity of that evidence, or to undefined when there was no earlier process
 * or something of it may still run.
 */
async function settlePredecessors(
  ledgers: readonly string[],
  owners: ManagedExtensionProcessOwners,
): Promise<string | undefined> {
  if (ledgers.length === 0) return undefined;
  try {
    const settled = await Promise.all(
      ledgers.map((ledger) => ManagedRuntimeLedger.settlePredecessor(ledger)),
    );
    // Extension processes have their own records, so an unproven ledger does not
    // keep them running, unless its worker may still use them.
    const exited = ledgers.every(
      (ledger, index) =>
        settled[index] || ManagedRuntimeLedger.predecessorExited(ledger),
    );
    if (exited && (await owners.stopRecovered()) && settled.every(Boolean))
      return `external-worker-restart:${randomUUID()}`;
  } catch (error) {
    debugLogger.warn(
      `Managed Runtime worker could not settle its predecessor: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return undefined;
}

/**
 * The session that a Runtime Session's calls run as, so that each Session's
 * shells get its own project directory. Core uses a session id in file names,
 * so the Runtime Session ID, which may hold any character, is hashed.
 */
function runtimeSessionKey(runtimeInstanceId: string, sessionId: string) {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return `${runtimeInstanceId}.${digest.slice(0, 32)}`;
}

async function readWorkerEnvironment(
  executionEnvironment: string,
  shellMode: 'configured' | 'sh' | 'none',
): Promise<WorkerEnvironment> {
  let osVersion: string | undefined;
  try {
    const version = `${os.type()} ${os.release()}`;
    if (/^[A-Za-z_]{1,32} [0-9][A-Za-z0-9._+-]{0,95}$/.test(version))
      osVersion = version;
  } catch {
    // A failed OS lookup must not fail an already recorded installation.
  }
  let shell = shellMode === 'sh' ? 'sh' : undefined;
  if (shellMode === 'configured') {
    try {
      const { getShellConfiguration } = await import(
        '@qwen-code/qwen-code-core/utils/shell-utils.js'
      );
      const name = path
        .basename(getShellConfiguration().executable)
        .toLowerCase()
        .replace(/\.exe$/, '');
      if (['bash', 'sh', 'cmd', 'powershell', 'pwsh'].includes(name))
        shell = name;
    } catch {
      // Shell configuration is optional and loaded lazily by the executor.
    }
  }
  return {
    platform: process.platform,
    arch: process.arch,
    osVersion,
    shell,
    executionEnvironment,
  };
}

function send<Body>(res: Response, outcome: ManagedContextOutcome<Body>): void {
  if (outcome.status === 200) {
    res.status(200).json(outcome.body);
    return;
  }
  res.status(outcome.status).json({
    code: outcome.code,
    error: REFUSAL_MESSAGES[outcome.code],
  });
}
