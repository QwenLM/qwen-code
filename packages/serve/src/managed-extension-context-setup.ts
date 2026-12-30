/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Application, Request, Response } from 'express';
import { isContainedRelative } from '@qwen-code/settings/utils/path-containment.js';
import {
  compileManagedExtensionPackage,
  hydrateManagedPackageContributions,
  type CompiledManagedPackage,
  type ManagedPackageContributions,
} from '@qwen-code/qwen-code-core/extension/managed-package.js';
import {
  MANAGED_SHELL_ENVIRONMENT_FIELD,
  withManagedShellEnvironment,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import { parseManagedExtensionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import type { ManagedExtensionRuntimeConfiguration } from './managed-extension-profile.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedExtensionCommandRuntime,
  registerManagedExtensionCommandRoute,
} from './managed-extension-command-runtime.js';
import { managedExtensionEnvironment } from './managed-extension-environment.js';
import { stageManagedExtensionManifests } from './managed-extension-manifests.js';
import { preflightManagedExtensionPackage } from './managed-extension-preflight.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import {
  ManagedExtensionRuntime,
  registerManagedExtensionRuntimeRoutes,
} from './managed-extension-runtime.js';
import { runManagedExtensionShell } from './managed-extension-shell.js';
import { MANAGED_EXTENSION_RETIRE_ROUTE } from './managed-runtime-route-definitions.js';
import type {
  ManagedToolExecutor,
  ManagedToolReference,
  ManagedToolSet,
} from './managed-runtime-tool-executor.js';
import type { ManagedToolSetCache } from './managed-tool-set-cache.js';
import type { ManagedHookRuntime } from './managed-hook-runtime.js';
import type { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import type { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import {
  computeManagedContextDigest,
  normalizeWorkspaceRelativePath,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';

export type ManagedExtensionToolSetBuilder = (
  reference: ManagedToolReference,
  invocation: {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
  },
  baseActive: () => boolean,
  createBaseToolSet: () => Promise<ManagedToolSet>,
) => Promise<ManagedToolSet>;

export interface ManagedExtensionSetupParams {
  readonly app: Application;
  readonly boot: ManagedContextBoot;
  readonly extensionConfiguration: ManagedExtensionRuntimeConfiguration;
  readonly extensionProcesses: ManagedExtensionProcessOwners;
  readonly mcp: ManagedMcpRuntime;
  readonly hooks: ManagedHookRuntime;
  readonly executor: ManagedToolExecutor;
  readonly mount: {
    resolve(cwdRelative: string): Promise<string | undefined>;
  };
  readonly ensureDirectory?: (
    cwdRelative: string,
  ) => Promise<string | undefined>;
  readonly installations: {
    installed(sessionId: string): ManagedContextBinding | undefined;
  };
  readonly activations: {
    isActive(sessionId: string): boolean;
  };
  readonly requiresActivation: boolean;
  readonly transport: 'ssh' | 'external' | undefined;
  readonly passthroughEnv?: readonly string[];
  readonly admissionOpen: () => boolean;
  readonly runtimeSessionKey: (
    runtimeInstanceId: string,
    sessionId: string,
  ) => string;
  readonly getHostEnv: () => NodeJS.ProcessEnv;
  readonly acquireToolSetCache: () => Promise<ManagedToolSetCache | undefined>;
  readonly trackExtensionAssetKey: (
    sessionId: string,
    assetKey: string,
  ) => void;
}

export function createManagedExtensionProcessOwners(
  mode: 'linux-cgroup' | 'developer-process-group',
  options: {
    readonly ledger?: ManagedRuntimeLedger;
    readonly cgroupRoot?: string;
    readonly directory?: string;
  },
): ManagedExtensionProcessOwners {
  return new ManagedExtensionProcessOwners(mode, options);
}

export function setupManagedExtensionContext(
  params: ManagedExtensionSetupParams,
): {
  readonly extensionRuntime: ManagedExtensionRuntime;
  readonly extensionToolSet: ManagedExtensionToolSetBuilder;
} {
  const {
    app,
    boot,
    extensionConfiguration,
    extensionProcesses,
    mcp,
    hooks,
    executor,
    mount,
    ensureDirectory,
    installations,
    activations,
    requiresActivation,
    transport,
    passthroughEnv,
    admissionOpen,
    runtimeSessionKey,
    getHostEnv,
    acquireToolSetCache,
    trackExtensionAssetKey,
  } = params;

  const configurationDirectory = path.join(
    extensionConfiguration.cacheDirectory,
    createHash('sha256')
      .update(
        `${boot.tenantId}\0${boot.workspaceId}\0${boot.workspaceGeneration}`,
      )
      .digest('hex'),
  );
  const relativeCache = path.relative(
    path.resolve(boot.mountRoot),
    configurationDirectory,
  );
  if (isContainedRelative(relativeCache))
    throw new Error('Extension cache must stay outside the Workspace.');
  const contexts = new Map<string, ManagedContextBinding>();
  const hydrated = new Map<
    string,
    {
      contributions: ManagedPackageContributions;
      environment: Readonly<Record<string, string>>;
    }
  >();
  const hydratedKey = (
    sessionId: string,
    extensionId: string,
    assetRoot: string,
  ) => `${sessionId}\0${extensionId}\0${assetRoot}`;
  const clearSessionHydrated = (sessionId: string) => {
    const prefix = `${sessionId}\0`;
    for (const key of [...hydrated.keys()]) {
      if (key.startsWith(prefix)) hydrated.delete(key);
    }
  };
  const staged = new Map<
    string,
    ReturnType<typeof stageManagedExtensionManifests>
  >();
  const MAX_COMPILED_RAW_PACKAGES = 64;
  const compiledRawPackages = new Map<string, CompiledManagedPackage>();
  const resolveExtensionTarget = () => {
    if (
      !['linux', 'darwin'].includes(process.platform) ||
      !['x64', 'arm64'].includes(process.arch)
    ) {
      return undefined;
    }
    return {
      platform: process.platform as 'linux' | 'darwin',
      arch: process.arch as 'x64' | 'arm64',
    };
  };
  const compilingRawPackages = new Map<
    string,
    Promise<CompiledManagedPackage>
  >();
  const getOrCompileRawPackage = async (
    directory: string,
    digest: string,
    target: { platform: 'linux' | 'darwin'; arch: 'x64' | 'arm64' },
  ): Promise<CompiledManagedPackage> => {
    const cacheKey = `${digest}:${target.platform}:${target.arch}`;
    const cached = compiledRawPackages.get(cacheKey);
    if (cached) {
      // Refresh LRU recency.
      compiledRawPackages.delete(cacheKey);
      compiledRawPackages.set(cacheKey, cached);
      return cached;
    }
    const inFlight = compilingRawPackages.get(cacheKey);
    if (inFlight) {
      return await inFlight;
    }
    const run = (async () => {
      const raw = await compileManagedExtensionPackage(directory, {
        target,
        resolveRecipes: false,
      });
      if (
        Buffer.byteLength(JSON.stringify(raw.contributions)) >
        2 * 1024 * 1024
      )
        throw new Error('Extension contributions exceed their size limit.');
      compiledRawPackages.set(cacheKey, raw);
      if (compiledRawPackages.size > MAX_COMPILED_RAW_PACKAGES) {
        const oldest = compiledRawPackages.keys().next().value;
        if (oldest !== undefined) compiledRawPackages.delete(oldest);
      }
      return raw;
    })();
    compilingRawPackages.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (compilingRawPackages.get(cacheKey) === run) {
        compilingRawPackages.delete(cacheKey);
      }
    }
  };

  const extensionRuntime: ManagedExtensionRuntime = new ManagedExtensionRuntime(
    {
      agentsEnabled:
        transport === 'external' &&
        extensionConfiguration.mode === 'developer-process-group'
          ? boot.isolationClass === 'workspace' && 'authorized-session'
          : true,
      directory: configurationDirectory,
      executionMode: extensionConfiguration.mode,
      ownerJournalId: extensionProcesses.journalId,
      bindContext: async (sessionId, value, options) => {
        const binding = value as ManagedContextBinding;
        computeManagedContextDigest(binding);
        if (
          binding.tenantId !== boot.tenantId ||
          binding.workspaceId !== boot.workspaceId ||
          binding.workspaceGeneration !== boot.workspaceGeneration ||
          binding.storageId !== boot.storageId
        )
          throw new Error('Extension context scope conflicts.');
        const bind = async () => {
          const existing = contexts.get(sessionId);
          if (
            existing &&
            computeManagedContextDigest(existing) !==
              computeManagedContextDigest(binding)
          )
            throw new Error('Extension context changed.');
          const canCreate = Boolean(
            !existing && options?.allowCreateDirectory && ensureDirectory,
          );
          const resolved =
            (await mount.resolve(binding.cwdRelative)) ??
            (canCreate && admissionOpen()
              ? await ensureDirectory!(binding.cwdRelative)
              : undefined);
          if (!resolved || (canCreate && !admissionOpen()))
            throw new Error('Extension context scope conflicts.');
          const current = contexts.get(sessionId);
          if (
            current &&
            computeManagedContextDigest(current) !==
              computeManagedContextDigest(binding)
          )
            throw new Error('Extension context changed.');
          contexts.set(sessionId, { ...binding });
        };
        if (options?.allowCreateDirectory && ensureDirectory) {
          await executor.serializeContextInstall(bind);
        } else {
          await bind();
        }
      },
      admitted: async (sessionId) => {
        const binding = contexts.get(sessionId);
        return (
          admissionOpen() &&
          binding !== undefined &&
          (await mount.resolve(binding.cwdRelative)) !== undefined
        );
      },
      idle: (sessionId) =>
        !mcp.hasExtensionPendingOperations(sessionId) &&
        !hooks.hasExtensionHolds(sessionId) &&
        executor.isSessionConfigurationIdle(
          extensionRuntime?.runtimeSessionId(sessionId) ?? sessionId,
        ),
      skillSource: async (sessionId) => {
        const binding = contexts.get(sessionId);
        const directory = binding && (await mount.resolve(binding.cwdRelative));
        if (!binding || !directory || !admissionOpen())
          throw new Error('skill_source_unavailable');
        const real = await fs.realpath(directory);
        return {
          directory: real,
          origin: {
            workspaceId: boot.workspaceId,
            workspaceGeneration: boot.workspaceGeneration,
            cwdRelative: binding.cwdRelative,
          },
          admits: async (file) =>
            admissionOpen() &&
            (await mount.resolve(binding.cwdRelative)) === directory &&
            executor.admitsProjectSkillPath(
              extensionRuntime?.runtimeSessionId(sessionId) ?? sessionId,
              file,
              real,
            ),
        };
      },
      warmCompile: async (directory, digest) => {
        const target = resolveExtensionTarget();
        if (!target) return;
        await getOrCompileRawPackage(directory, digest, target);
      },
      compile: async (
        directory,
        pin,
        environment,
        sessionId,
        publishedManifest,
        childMcpServers,
      ) => {
        const binding = contexts.get(sessionId);
        const workspaceDirectory =
          binding && (await mount.resolve(binding.cwdRelative));
        const target = resolveExtensionTarget();
        if (!workspaceDirectory || !target)
          throw new Error('Extension target is unavailable.');
        const raw = await getOrCompileRawPackage(
          directory,
          pin.packageDigest,
          target,
        );
        if (
          publishedManifest === undefined ||
          !isDeepStrictEqual(raw.manifest, publishedManifest)
        )
          throw new Error('Extension published manifest conflicts.');
        const project = (contributions: ManagedPackageContributions) => {
          if (!childMcpServers) return contributions;
          const mcpServers = Object.fromEntries(
            childMcpServers.map((name) => {
              if (!Object.hasOwn(contributions.mcpServers, name))
                throw new Error(
                  'External child MCP server is not in its package.',
                );
              return [name, contributions.mcpServers[name]];
            }),
          );
          return {
            skills: contributions.skills,
            commands: [],
            agents: [],
            context: [],
            mcpServers,
            hooks: {},
            settings: contributions.settings,
          };
        };
        const projectedContributions = project(raw.contributions);
        const hydratedContributions = hydrateManagedPackageContributions(
          projectedContributions,
          {
            extensionPath: directory,
            workspaceDirectory,
            environment,
          },
        );
        await preflightManagedExtensionPackage(
          hydratedContributions,
          directory,
          workspaceDirectory,
          managedExtensionEnvironment(
            getHostEnv(),
            workspaceDirectory,
            environment,
            {
              preserveHome: transport === 'external',
              ...(passthroughEnv ? { passthroughEnv } : {}),
            },
          ),
        );
        hydrated.set(hydratedKey(sessionId, pin.extensionId, directory), {
          contributions: hydratedContributions,
          environment,
        });
        return projectedContributions;
      },
      stage: async (sessionId, command, packages, base) => {
        try {
          await extensionProcesses.coverSession(
            sessionId,
            command.expectedRevision + 1,
          );
          const manifests = stageManagedExtensionManifests({
            tenantId: boot.tenantId,
            workspaceId: boot.workspaceId,
            runtimeSessionId: sessionId,
            command,
            packages,
            ...base,
            mcp,
            hooks,
            hydrated: (directory, extensionId) => {
              const value = hydrated.get(
                hydratedKey(sessionId, extensionId, directory),
              );
              if (!value) throw new Error('Extension recipes are unavailable.');
              return value;
            },
          });
          staged.set(`${sessionId}\0${command.operationId}`, manifests);
          const hookCatalogSnapshot = manifests.hookCatalog
            ? await hooks.describeManifestCatalog(
                manifests.hookManifest,
                manifests.hookCatalog,
              )
            : undefined;
          return {
            ...manifests,
            ...(hookCatalogSnapshot ? { hookCatalogSnapshot } : {}),
          };
        } finally {
          clearSessionHydrated(sessionId);
        }
      },
      drain: async (sessionId, command) => {
        const next = staged.get(`${sessionId}\0${command.operationId}`);
        if (!next) throw new Error('Extension configuration is not staged.');
        const retained = mcp.retainedExtensionOwnerIds(
          sessionId,
          next.mcpManifest,
        );
        await mcp.drainExtensionSession(sessionId, next.mcpManifest);
        if (hooks.hasExtensionHolds(sessionId))
          throw new Error('Original extension Hook outcome is unknown.');
        const receipts = await extensionProcesses.stopSession(
          sessionId,
          retained,
        );
        if (receipts.some((receipt) => receipt.state !== 'stopped'))
          throw new Error('Original extension process stop is unknown.');
      },
      reconcile: async (sessionId) => {
        await mcp.drainExtensionSession(sessionId);
        if (hooks.hasExtensionHolds(sessionId))
          throw new Error('Original Hook execution outcome is unknown.');
        return extensionProcesses.stopSession(sessionId);
      },
      install: async (sessionId, _packages, command) => {
        const manifests = staged.get(`${sessionId}\0${command.operationId}`);
        if (!manifests)
          throw new Error('Extension configuration is not prepared.');
        const retained = mcp.retainedExtensionOwnerIds(
          sessionId,
          manifests.mcpManifest,
        );
        if (await extensionProcesses.hasLiveSessionOwners(sessionId, retained))
          throw new Error('Original extension owners require reconciliation.');
        mcp.installSessionDefinitions(sessionId, manifests.mcpManifest);
        hooks.installSessionManifest(sessionId, manifests.hookManifest);
      },
      onSuperseded: (sessionId, operationIds, _removedAssetRoots) => {
        for (const operationId of operationIds) {
          staged.delete(`${sessionId}\0${operationId}`);
        }
        clearSessionHydrated(sessionId);
      },
    },
  );

  executor.attachExtensionLifecycle({
    mode: extensionConfiguration.mode,
    drain: async () => {
      if (
        mcp.hasUnsettledExtensionOperations() ||
        hooks.hasUnsettledExtensionOperations()
      )
        throw new Error('Original extension operations are unsettled.');
      const receipts = await extensionProcesses.stopAll();
      if (receipts.some((entry) => entry.state !== 'stopped'))
        throw new Error('Original extension owners are not stopped.');
      await extensionRuntime?.closeSkillSnapshots();
    },
  });

  app.post(
    MANAGED_EXTENSION_RETIRE_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot),
    managedRuntimeJsonBody(4096),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as Record<string, unknown>;
        if (
          !body ||
          Object.keys(body).sort().join(',') !==
            'protocolVersion,retirementId' ||
          body['protocolVersion'] !== 1 ||
          typeof body['retirementId'] !== 'string'
        )
          throw new Error('Invalid extension retirement.');
        await executor.retireSsh(body['retirementId']);
        res.json({
          protocolVersion: 1,
          retirementId: body['retirementId'],
          executionMode: extensionConfiguration.mode,
          scope:
            extensionConfiguration.mode === 'linux-cgroup'
              ? 'process_tree'
              : 'process_group',
          state: 'stopped',
          runtimeInstanceId: boot.runtimeInstanceId,
          runtimeIncarnation: boot.runtimeIncarnation,
          leaseId: boot.leaseId,
          epoch: boot.epoch,
        });
      } catch {
        res.status(409).json({ code: 'managed_extension_stop_unverified' });
      }
    },
    handleManagedRuntimeJsonError,
  );

  const extensionToolSet: ManagedExtensionToolSetBuilder = async (
    reference,
    invocation,
    baseActive,
    createBaseToolSet,
  ) => {
    const value = invocation.input['managedExtension'];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid extension tool context.');
    const context = value as Record<string, unknown>;
    if (
      Object.keys(context).sort().join(',') !==
        'configRevision,harnessSessionId,pin' ||
      typeof context['harnessSessionId'] !== 'string' ||
      !Number.isSafeInteger(context['configRevision']) ||
      Number(context['configRevision']) < 1
    )
      throw new Error('Invalid extension tool context.');
    const logicalId = context['harnessSessionId'];
    const installed = installations.installed(reference.sessionId);
    const logical = contexts.get(logicalId);
    if (
      !installed ||
      !logical ||
      computeManagedContextDigest(installed) !==
        computeManagedContextDigest(logical)
    )
      throw new Error('Extension tool Session binding conflicts.');
    const runtime = extensionRuntime!;
    const pin = parseManagedExtensionPin(context['pin']);
    const selected = await runtime.getToolContext(
      logicalId,
      Number(context['configRevision']),
      pin,
    );
    const active = () => baseActive() && !runtime.isChanging(logicalId);
    const refused = (): ManagedToolSet => ({
      sessionId: runtimeSessionKey(boot.runtimeInstanceId, reference.sessionId),
      admitsDirectory: () => false,
      tools: new Map(),
      isActive: active,
    });
    if (!active()) {
      return refused();
    }
    if (invocation.toolName === 'read_file' || invocation.toolName === 'glob') {
      const assetKey = runtimeSessionKey(
        boot.runtimeInstanceId,
        logicalId + '/' + pin.extensionId,
      );
      const cache = await acquireToolSetCache();
      if (!cache || !active()) {
        return refused();
      }
      const assetTools = cache.getOrCreate({
        sessionId: assetKey,
        directory: selected.assetRoot,
        workspaceRoot: selected.assetRoot,
        resident: false,
      });
      trackExtensionAssetKey(reference.sessionId, assetKey);
      const { pickManagedToolSet } = await import(
        './managed-tool-set-cache.js'
      );
      return {
        ...pickManagedToolSet(assetTools, invocation.toolName),
        extensionAssets: true,
        isActive: active,
        revalidate: async () => {
          if (!active()) return false;
          try {
            await runtime.cache.verifyMaterialized(
              pin.packageDigest,
              selected.assetRoot,
            );
            return active();
          } catch {
            return false;
          }
        },
      };
    }
    if (invocation.toolName !== 'run_shell_command')
      throw new Error('Extension assets are read-only.');
    const original = await createBaseToolSet();
    return {
      ...original,
      isActive: active,
      runShell: (input, signal, capture) =>
        runManagedExtensionShell(extensionProcesses, {
          sessionId: logicalId,
          configRevision: Number(context['configRevision']),
          command: String(input['command']),
          cwd: original.directory!,
          environment: withManagedShellEnvironment(
            managedExtensionEnvironment(
              getHostEnv(),
              original.directory!,
              selected.environment,
              {
                preserveHome: transport === 'external',
                ...(passthroughEnv ? { passthroughEnv } : {}),
              },
            ),
          ),
          signal,
          capture,
          timeoutMs:
            typeof input['timeout'] === 'number' ? input['timeout'] : undefined,
        }),
    };
  };

  registerManagedExtensionRuntimeRoutes(app, boot, extensionRuntime);
  registerManagedExtensionCommandRoute(
    app,
    boot,
    new ManagedExtensionCommandRuntime({
      directory: path.join(configurationDirectory, 'command-receipts'),
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      prepareInput: async (runtimeSessionId, operation) => {
        const logicalId = operation.grant.sessionKey.sessionId;
        const installed = installations.installed(runtimeSessionId);
        const logical = contexts.get(logicalId);
        if (
          !admissionOpen() ||
          !installed ||
          !logical ||
          (requiresActivation && !activations.isActive(runtimeSessionId)) ||
          computeManagedContextDigest(installed) !==
            computeManagedContextDigest(logical)
        )
          throw new Error('Command Session context conflicts.');
        const runtime = extensionRuntime!;
        const active = await runtime.status(logicalId);
        const pin = active.extensions.find(
          (entry) => entry.extensionId === operation.extensionId,
        );
        if (
          active.state !== 'active' ||
          active.pendingOperationId ||
          active.revision !== operation.revision ||
          !pin
        )
          throw new Error('Command configuration is unavailable.');
        await runtime.getToolContext(logicalId, operation.revision, pin);
        const input = structuredClone(operation.input);
        const context = {
          harnessSessionId: logicalId,
          configRevision: operation.revision,
          pin,
        };
        if (operation.toolName === 'shell') {
          if (
            Object.keys(input).some(
              (key) =>
                ![
                  'command',
                  'timeout',
                  MANAGED_SHELL_ENVIRONMENT_FIELD,
                ].includes(key),
            ) ||
            typeof input['command'] !== 'string'
          )
            throw new Error('Invalid command Shell input.');
          return { ...input, managedExtension: context };
        }
        if (
          Object.keys(input).some(
            (key) => !['file_path', 'offset', 'limit', 'pages'].includes(key),
          ) ||
          typeof input['file_path'] !== 'string'
        )
          throw new Error('Invalid command file input.');
        const prefix = `extension://${operation.extensionId}/`;
        if (input['file_path'].startsWith(prefix)) {
          input['file_path'] = normalizeWorkspaceRelativePath(
            input['file_path'].slice(prefix.length),
          );
          return { ...input, managedExtension: context };
        }
        if (input['file_path'].startsWith('extension://'))
          throw new Error('Command asset belongs to another extension.');
        input['file_path'] = normalizeWorkspaceRelativePath(input['file_path']);
        return input;
      },
      execute: (reference, toolName, input) =>
        executor.execute(reference, toolName, input),
      acknowledge: (reference) => {
        executor.acknowledge(reference);
      },
      cancel: (reference) => executor.cancel(reference),
    }),
  );

  return { extensionRuntime, extensionToolSet };
}
