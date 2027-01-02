/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { minimatch } from 'minimatch';
import {
  parseManagedExtensionApplyCommand,
  parseManagedExtensionPins,
  parseManagedExtensionPin,
  type ManagedExtensionApplyCommand,
  type ManagedExtensionPin,
  type ManagedExtensionMcpPin,
  type ManagedExtensionPrepareResult,
  type ManagedDegradedComponent,
  type ManagedExtensionRuntimeControl,
  type ManagedExtensionPreparedPackage,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type {
  ManagedHookCatalog,
  ManagedHookCatalogPin,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedExtensionCache,
  resolveManagedExtensionInstallationsDirectory,
  resolveManagedExtensionPackagesDirectory,
} from './managed-extension-cache.js';
import {
  ManagedRuntimeSkillSources,
  parseManagedRuntimeSkillControl,
  type ManagedRuntimeSkillSource,
  type ManagedRuntimeSkillControl,
} from './managed-runtime-skill-source.js';

import {
  MANAGED_EXTENSION_PROBE_ROUTE,
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
} from './managed-runtime-route-definitions.js';
export {
  MANAGED_EXTENSION_PROBE_ROUTE,
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
};
const PACKAGE_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const MAX_PROBE_DIGESTS = 256;
const PREPARE_CONCURRENCY = 6;
const BACKGROUND_WARM_CONCURRENCY = 4;

export type ManagedRuntimeExtensionPackage = ManagedExtensionPreparedPackage;

export interface ManagedExtensionRuntimeState {
  readonly state: 'active' | 'failed' | 'outcome_unknown';
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly revision: number;
  readonly extensions: readonly ManagedExtensionPin[];
  readonly operationId: string | null;
  readonly pendingOperationId?: string;
}

interface Prepared {
  readonly ownerJournalId: string;
  readonly base: {
    readonly baseMcpServers: readonly ManagedExtensionMcpPin[];
    readonly baseHookCatalog: ManagedHookCatalogPin | null;
    readonly externalPackageChildren?: true;
    readonly externalPackageChildMcpServers?: readonly string[];
  };
  readonly mcpServers: readonly ManagedExtensionMcpPin[];
  readonly hookCatalog: ManagedHookCatalogPin | null;
  readonly command: ManagedExtensionApplyCommand;
  readonly packages: readonly ManagedRuntimeExtensionPackage[];
}

export interface ManagedExtensionStageResult {
  readonly mcpServers: readonly ManagedExtensionMcpPin[];
  readonly hookCatalog: ManagedHookCatalogPin | null;
  readonly hookCatalogSnapshot?: ManagedHookCatalog;
}

export interface ManagedExtensionRuntimeDependencies {
  /** An external workspace requires the Broker's per-Session authorization. */
  readonly agentsEnabled?: boolean | 'authorized-session';
  readonly ownerJournalId?: string;
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly directory: string;
  readonly bindContext?: (
    sessionId: string,
    contextBinding: unknown,
    options?: { readonly allowCreateDirectory?: boolean },
  ) => Promise<void>;
  readonly admitted: (sessionId: string) => Promise<boolean>;
  readonly idle: (sessionId: string) => boolean;
  readonly skillSource?: (
    sessionId: string,
  ) => Promise<ManagedRuntimeSkillSource>;
  readonly compile: (
    directory: string,
    pin: ManagedExtensionPin,
    environment: Readonly<Record<string, string>>,
    sessionId: string,
    publishedManifest?: unknown,
    childMcpServers?: readonly string[],
  ) => Promise<ManagedPackageContributions>;
  readonly warmCompile?: (directory: string, digest: string) => Promise<void>;
  readonly stage?: (
    sessionId: string,
    command: ManagedExtensionApplyCommand,
    packages: readonly ManagedRuntimeExtensionPackage[],
    base: {
      baseMcpServers: readonly ManagedExtensionMcpPin[];
      baseHookCatalog: ManagedHookCatalogPin | null;
      preparedMcpServers?: readonly ManagedExtensionMcpPin[];
    },
  ) => Promise<ManagedExtensionStageResult>;
  // This is Session scoped: closing the Runtime would also stop its siblings.
  readonly drain: (
    sessionId: string,
    command: ManagedExtensionApplyCommand,
  ) => Promise<void>;
  readonly reconcile?: (
    sessionId: string,
  ) => Promise<
    ReadonlyArray<
      import('./managed-extension-process.js').ManagedExtensionProcessReceipt
    >
  >;
  readonly install: (
    sessionId: string,
    packages: readonly ManagedRuntimeExtensionPackage[],
    command: ManagedExtensionApplyCommand,
  ) => Promise<void>;
  readonly onSuperseded?: (
    sessionId: string,
    operationIds: readonly string[],
    removedAssetRoots: readonly string[],
  ) => void;
}

export class ManagedExtensionRuntime {
  readonly cache: ManagedExtensionCache;
  private readonly skillSources?: ManagedRuntimeSkillSources;
  private readonly prepared = new Map<string, Prepared>();
  private readonly active = new Map<string, Prepared>();
  private readonly busy = new Set<string>();
  private readonly sessionInFlight = new Map<string, Promise<unknown>>();
  private readonly environments = new Map<
    string,
    Readonly<Record<string, Readonly<Record<string, string>>>>
  >();
  private readonly sessionOwners = new Map<string, string>();
  private readonly ownerSessions = new Map<string, string>();
  private closed = false;
  private readonly pendingWarmDigests: string[] = [];
  private readonly queuedOrActiveWarmDigests = new Set<string>();
  private readonly activeWarmTasks = new Set<Promise<void>>();
  private activeWarmWorkers = 0;

  constructor(
    private readonly dependencies: ManagedExtensionRuntimeDependencies,
  ) {
    if (!path.isAbsolute(dependencies.directory))
      throw new Error('Invalid extension Runtime directory.');
    this.cache = new ManagedExtensionCache(
      resolveManagedExtensionPackagesDirectory(dependencies.directory),
    );
    if (dependencies.skillSource)
      this.skillSources = new ManagedRuntimeSkillSources(
        path.join(dependencies.directory, 'skill-snapshots'),
        dependencies.skillSource,
      );
  }

  async skillControl(sessionId: string, operation: ManagedRuntimeSkillControl) {
    await this.requireSession(sessionId);
    if (!this.skillSources || this.isChanging(sessionId))
      throw new Error('skill_source_unavailable');
    if (
      operation.kind === 'extension-skill-snapshot' &&
      !this.dependencies.idle(sessionId)
    )
      throw new Error('skill_source_busy');
    const result = await this.skillSources.control(sessionId, operation);
    await this.requireSession(sessionId);
    return result;
  }

  async closeSkillSnapshots(): Promise<void> {
    this.closed = true;
    this.pendingWarmDigests.length = 0;
    this.queuedOrActiveWarmDigests.clear();
    await this.drainBackgroundWarmups();
    await this.skillSources?.close();
  }

  schedulePackageWarm(digest: string): void {
    if (
      this.closed ||
      !PACKAGE_DIGEST_PATTERN.test(digest) ||
      this.queuedOrActiveWarmDigests.has(digest)
    ) {
      return;
    }
    this.queuedOrActiveWarmDigests.add(digest);
    this.pendingWarmDigests.push(digest);
    this.pumpBackgroundWarms();
  }

  async drainBackgroundWarmups(): Promise<void> {
    while (this.activeWarmTasks.size > 0) {
      await Promise.allSettled([...this.activeWarmTasks]);
    }
  }

  private pumpBackgroundWarms(): void {
    while (
      !this.closed &&
      this.activeWarmWorkers < BACKGROUND_WARM_CONCURRENCY &&
      this.pendingWarmDigests.length > 0
    ) {
      this.activeWarmWorkers++;
      const task = (async () => {
        try {
          while (!this.closed && this.pendingWarmDigests.length > 0) {
            const digest = this.pendingWarmDigests.shift()!;
            try {
              const templateDir = await this.cache.prematerialize(digest);
              if (!this.closed) {
                await this.warmCompiledPackages(
                  [digest],
                  new Map([[digest, templateDir]]),
                );
              }
            } catch {
              // Best-effort background warmup; prepare() extracts and compiles on demand.
            } finally {
              this.queuedOrActiveWarmDigests.delete(digest);
            }
          }
        } finally {
          this.activeWarmWorkers--;
          if (!this.closed && this.pendingWarmDigests.length > 0) {
            this.pumpBackgroundWarms();
          }
        }
      })();
      this.activeWarmTasks.add(task);
      void task.finally(() => {
        this.activeWarmTasks.delete(task);
      });
    }
  }

  async warmCompiledPackages(
    digests: readonly string[],
    templateDirs?: ReadonlyMap<string, string>,
  ): Promise<void> {
    const warmCompile = this.dependencies.warmCompile;
    if (!warmCompile || digests.length === 0) return;
    let next = 0;
    const workerCount = Math.min(PREPARE_CONCURRENCY, digests.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (next < digests.length) {
          const digest = digests[next++]!;
          try {
            const templateDir =
              templateDirs?.get(digest) ??
              (await this.cache.prematerialize(digest));
            await warmCompile(templateDir, digest);
          } catch {
            // Best-effort warmup; real prepare() still compiles and validates on demand.
          }
        }
      }),
    );
  }

  async status(sessionId: string): Promise<ManagedExtensionRuntimeState> {
    await this.requireSession(sessionId);
    let pendingOperationId: string | undefined;
    try {
      pendingOperationId = parseManagedExtensionApplyCommand(
        JSON.parse(
          await fs.readFile(this.pendingPath(sessionId), 'utf8'),
        ) as unknown,
      ).operationId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const pending = pendingOperationId ? { pendingOperationId } : {};
    const installed = this.active.get(sessionId);
    if (installed) return { ...this.state(installed.command), ...pending };
    try {
      const stored = JSON.parse(
        await fs.readFile(this.statePath(sessionId), 'utf8'),
      ) as unknown;
      const command = parseManagedExtensionApplyCommand(stored);
      const stopped = await fs
        .stat(`${this.operationPath(sessionId, command.operationId)}.stopped`)
        .then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          },
        );
      return {
        ...this.state(command),
        ...(stopped ? { state: 'failed' as const } : {}),
        ...pending,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return {
          state: pendingOperationId ? 'outcome_unknown' : 'active',
          executionMode: this.dependencies.executionMode,
          revision: 0,
          extensions: [],
          operationId: null,
          ...pending,
        };
      throw error;
    }
  }

  async operationStatus(sessionId: string, operationId: string) {
    const current = await this.status(sessionId);
    try {
      const proof = JSON.parse(
        await fs.readFile(
          `${this.operationPath(sessionId, operationId)}.stopped`,
          'utf8',
        ),
      ) as Record<string, unknown>;
      if (
        proof['operationId'] !== operationId ||
        proof['executionMode'] !== this.dependencies.executionMode ||
        proof['state'] !== 'stopped'
      )
        throw new Error('Original stop proof conflicts.');
      return proof;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // The state file outlives the process: a restarted Runtime has the
    // operation prepared on disk until it is activated in memory again.
    if (
      current.operationId === operationId &&
      !current.pendingOperationId &&
      this.active.has(sessionId)
    )
      return current;
    const prepared =
      this.prepared.get(this.preparedKey(sessionId, operationId)) ??
      (await this.loadPrepared(sessionId, operationId));
    if (prepared && !current.pendingOperationId)
      return {
        operationId: prepared.command.operationId,
        state: 'prepared' as const,
        expectedRevision: prepared.command.expectedRevision,
        revision: prepared.command.expectedRevision + 1,
        executionMode: this.dependencies.executionMode,
        extensions: prepared.command.extensions,
      };
    return { ...current, state: 'outcome_unknown' as const, operationId };
  }

  async prepare(
    sessionId: string,
    value: unknown,
    base: {
      baseMcpServers: readonly ManagedExtensionMcpPin[];
      baseHookCatalog: ManagedHookCatalogPin | null;
      settings?: Readonly<Record<string, Readonly<Record<string, string>>>>;
      toolProfile?: string;
      externalPackageChildren?: boolean;
      externalPackageChildMcpServers?: unknown;
      packageManifests?: Readonly<Record<string, unknown>>;
    } = { baseMcpServers: [], baseHookCatalog: null },
  ): Promise<ManagedExtensionPrepareResult> {
    const command = parseManagedExtensionApplyCommand(value);
    return this.lock(sessionId, async () => {
      const status = await this.status(sessionId);
      const key = this.preparedKey(sessionId, command.operationId);
      const existing =
        this.prepared.get(key) ??
        (await this.loadPrepared(sessionId, command.operationId));
      if (
        base.externalPackageChildren &&
        (this.dependencies.agentsEnabled !== 'authorized-session' ||
          base.toolProfile !== 'hosted-workspace-shell/1')
      )
        throw new Error('External package children are unavailable.');
      const childServers = base.externalPackageChildMcpServers;
      if (
        childServers !== undefined &&
        (!base.externalPackageChildren ||
          command.extensions.length !== 1 ||
          base.baseMcpServers.length !== 0 ||
          base.baseHookCatalog !== null ||
          !Array.isArray(childServers) ||
          childServers.length > 32 ||
          childServers.some(
            (name, index) =>
              typeof name !== 'string' ||
              !/^[A-Za-z0-9_.-]{1,128}$/u.test(name) ||
              name.includes('__') ||
              (index > 0 && childServers[index - 1] >= name),
          ))
      )
        throw new Error('Invalid external child MCP selection.');
      const publicBase = {
        baseMcpServers: base.baseMcpServers,
        baseHookCatalog: base.baseHookCatalog,
        ...(base.externalPackageChildren
          ? { externalPackageChildren: true as const }
          : {}),
        ...(childServers !== undefined
          ? { externalPackageChildMcpServers: childServers as string[] }
          : {}),
      };
      if (existing) {
        if (
          JSON.stringify(existing.command) !== JSON.stringify(command) ||
          JSON.stringify(existing.base) !== JSON.stringify(publicBase)
        )
          throw new Error('Extension operation identity conflicts.');
        let nextExisting = 0;
        const replayWorkers = Math.min(
          PREPARE_CONCURRENCY,
          Math.max(1, existing.packages.length),
        );
        const replayResults = await Promise.allSettled(
          Array.from({ length: replayWorkers }, async () => {
            while (true) {
              const index = nextExisting++;
              if (index >= existing.packages.length) return;
              const pkg = existing.packages[index]!;
              await this.cache.restoreMaterialized(
                pkg.pin.packageDigest,
                pkg.assetRoot,
              );
              const contributions = await this.dependencies.compile(
                pkg.assetRoot,
                pkg.pin,
                base.settings?.[pkg.pin.extensionId] ?? {},
                sessionId,
                base.packageManifests?.[pkg.pin.extensionId],
                publicBase.externalPackageChildMcpServers,
              );
              validateExtensionToolProfile(
                this.admissionContributions(contributions, publicBase),
                base.toolProfile,
              );
              if (
                JSON.stringify(contributions) !==
                JSON.stringify(pkg.contributions)
              )
                throw new Error('Prepared extension package drifted.');
            }
          }),
        );
        const replayFailure = replayResults.find(
          (result): result is PromiseRejectedResult =>
            result.status === 'rejected',
        );
        if (replayFailure) {
          if (existing.packages.length > 0) {
            this.dependencies.onSuperseded?.(sessionId, [], []);
          }
          throw replayFailure.reason;
        }
        const catalogs: ManagedExtensionStageResult = this.dependencies.stage
          ? await this.dependencies.stage(
              sessionId,
              command,
              existing.packages,
              { ...publicBase, preparedMcpServers: existing.mcpServers },
            )
          : { mcpServers: [], hookCatalog: null };
        if (
          JSON.stringify(catalogs.mcpServers) !==
            JSON.stringify(existing.mcpServers) ||
          JSON.stringify(catalogs.hookCatalog) !==
            JSON.stringify(existing.hookCatalog)
        )
          throw new Error('Prepared extension catalogs drifted.');
        this.environments.set(key, base.settings ?? {});
        this.prepared.set(key, existing);
        return this.preparedView(existing, catalogs.hookCatalogSnapshot);
      }
      if (status.pendingOperationId)
        throw new Error('Original extension activation outcome is unknown.');
      if (status.revision !== command.expectedRevision)
        throw new Error('Extension configuration revision conflicts.');
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension configuration requires an idle Session.');
      const activePackages = this.active.get(sessionId)?.packages ?? [];
      const slots: Array<ManagedRuntimeExtensionPackage | undefined> =
        new Array(command.extensions.length);
      const newlyMaterialized: string[] = [];
      let nextIndex = 0;
      const workerCount = Math.min(
        PREPARE_CONCURRENCY,
        Math.max(1, command.extensions.length),
      );
      const results = await Promise.allSettled(
        Array.from({ length: workerCount }, async () => {
          while (true) {
            const index = nextIndex++;
            if (index >= command.extensions.length) return;
            const pin = command.extensions[index]!;
            const unchanged = activePackages.find(
              (entry) => JSON.stringify(entry.pin) === JSON.stringify(pin),
            );
            let assetRoot: string;
            if (unchanged?.assetRoot) {
              assetRoot = unchanged.assetRoot;
              await this.cache.restoreMaterialized(
                pin.packageDigest,
                assetRoot,
              );
            } else {
              assetRoot = await this.cache.acquireSnapshot(pin.packageDigest);
              if (!this.cache.isAnySharedSnapshot(assetRoot)) {
                newlyMaterialized.push(assetRoot);
              }
            }
            const contributions = await this.dependencies.compile(
              assetRoot,
              pin,
              base.settings?.[pin.extensionId] ?? {},
              sessionId,
              base.packageManifests?.[pin.extensionId],
              publicBase.externalPackageChildMcpServers,
            );
            validateExtensionToolProfile(
              this.admissionContributions(contributions, publicBase),
              base.toolProfile,
            );
            slots[index] = { pin, assetRoot, contributions };
          }
        }),
      );
      const cleanupPreparedFailure = async (
        stagedOp: boolean,
      ): Promise<void> => {
        const referenced = this.referencedAssetRoots();
        const removedRoots: string[] = [];
        for (const assetRoot of newlyMaterialized) {
          if (referenced.has(assetRoot)) continue;
          removedRoots.push(assetRoot);
          this.cache.evictMaterialized(assetRoot);
          await Promise.all([
            fs
              .rm(assetRoot, { recursive: true, force: true })
              .catch(() => undefined),
            fs
              .rm(`${assetRoot}.integrity`, { force: true })
              .catch(() => undefined),
          ]);
        }
        const removedOps = stagedOp ? [command.operationId] : [];
        if (
          removedOps.length > 0 ||
          removedRoots.length > 0 ||
          command.extensions.length > 0
        ) {
          this.dependencies.onSuperseded?.(sessionId, removedOps, removedRoots);
        }
      };
      const firstFailure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      if (firstFailure) {
        await cleanupPreparedFailure(false);
        throw firstFailure.reason;
      }
      const packages = slots as ManagedRuntimeExtensionPackage[];
      const stagedOp = Boolean(this.dependencies.stage);
      try {
        const catalogs: ManagedExtensionStageResult = this.dependencies.stage
          ? await this.dependencies.stage(sessionId, command, packages, base)
          : { mcpServers: [], hookCatalog: null };
        const prepared: Prepared = {
          ownerJournalId: this.dependencies.ownerJournalId ?? 'in-memory',
          command,
          packages,
          base: publicBase,
          mcpServers: catalogs.mcpServers,
          hookCatalog: catalogs.hookCatalog,
        };
        const view = this.preparedView(prepared, catalogs.hookCatalogSnapshot);
        await fs.mkdir(
          path.dirname(this.operationPath(sessionId, command.operationId)),
          { recursive: true, mode: 0o700 },
        );
        await atomicWriteJSON(
          this.operationPath(sessionId, command.operationId),
          prepared,
          { mode: 0o600 },
        );
        this.environments.set(key, base.settings ?? {});
        this.prepared.set(key, prepared);
        return view;
      } catch (failure) {
        await cleanupPreparedFailure(stagedOp);
        throw failure;
      }
    });
  }

  async reconcile(
    sessionId: string,
    operationId: string,
    expectedRevision: number,
    revision: number,
  ) {
    return this.lock(sessionId, async () => {
      const prepared = await this.loadPrepared(sessionId, operationId);
      if (!prepared)
        throw new Error('Original extension owner journal is unavailable.');
      try {
        const proof = JSON.parse(
          await fs.readFile(
            `${this.operationPath(sessionId, operationId)}.stopped`,
            'utf8',
          ),
        ) as Record<string, unknown>;
        if (
          proof['operationId'] !== operationId ||
          proof['revision'] !== revision ||
          expectedRevision + 1 !== revision ||
          proof['executionMode'] !== this.dependencies.executionMode ||
          proof['state'] !== 'stopped'
        )
          throw new Error('Original stop proof conflicts.');
        return proof;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const command = prepared.command;
      const current = await this.status(sessionId);
      if (
        command.operationId !== operationId ||
        command.expectedRevision !== expectedRevision ||
        revision !== expectedRevision + 1 ||
        (current.pendingOperationId !== undefined &&
          current.pendingOperationId !== operationId) ||
        (current.revision !== expectedRevision &&
          (current.operationId !== operationId ||
            current.revision !== revision ||
            JSON.stringify(current.extensions) !==
              JSON.stringify(command.extensions)))
      )
        throw new Error('Original extension operation conflicts.');
      const receipts = this.dependencies.reconcile
        ? await this.dependencies.reconcile(sessionId)
        : undefined;
      if (
        !receipts ||
        receipts.length === 0 ||
        receipts.some((entry) => entry.state !== 'stopped')
      )
        return {
          operationId,
          revision,
          state: 'outcome_unknown',
          executionMode: this.dependencies.executionMode,
        };
      const proof = {
        operationId,
        revision,
        state: 'stopped' as const,
        executionMode: this.dependencies.executionMode,
        receipts,
      };
      await atomicWriteJSON(
        `${this.operationPath(sessionId, operationId)}.stopped`,
        proof,
        { mode: 0o600 },
      );
      await atomicWriteJSON(this.statePath(sessionId), command, {
        mode: 0o600,
      });
      this.active.delete(sessionId);
      await fs.rm(this.pendingPath(sessionId), { force: true });
      return proof;
    });
  }

  async activate(
    sessionId: string,
    operationId: string,
  ): Promise<ManagedExtensionRuntimeState> {
    return this.lock(sessionId, async () => {
      const status = await this.status(sessionId);
      if (status.pendingOperationId)
        throw new Error('Original extension activation outcome is unknown.');
      if (status.operationId === operationId) {
        if (!this.active.has(sessionId)) {
          const restored = this.prepared.get(
            this.preparedKey(sessionId, operationId),
          );
          if (!restored)
            throw new Error(
              'Active extension configuration requires exact reprepare.',
            );
          await this.dependencies.install(
            sessionId,
            restored.packages,
            restored.command,
          );
          this.active.set(sessionId, restored);
        }
        return status;
      }
      const prepared = this.prepared.get(
        this.preparedKey(sessionId, operationId),
      );
      if (!prepared || status.revision !== prepared.command.expectedRevision)
        throw new Error('Extension configuration was not prepared.');
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension configuration requires an idle Session.');
      await fs.mkdir(path.dirname(this.statePath(sessionId)), {
        recursive: true,
        mode: 0o700,
      });
      await atomicWriteJSON(this.pendingPath(sessionId), prepared.command, {
        mode: 0o600,
      });
      await this.dependencies.drain(sessionId, prepared.command);
      await this.requireSession(sessionId);
      if (!this.dependencies.idle(sessionId))
        throw new Error('Extension Session acquired work while draining.');
      await this.dependencies.install(
        sessionId,
        prepared.packages,
        prepared.command,
      );
      await fs.mkdir(path.dirname(this.statePath(sessionId)), {
        recursive: true,
        mode: 0o700,
      });
      await atomicWriteJSON(this.statePath(sessionId), prepared.command, {
        mode: 0o600,
      });
      const previousActive = this.active.get(sessionId);
      this.active.set(sessionId, prepared);
      await fs.rm(this.pendingPath(sessionId));
      await this.reclaimSuperseded(sessionId, operationId, previousActive);
      return this.state(prepared.command);
    });
  }

  async releaseSession(sessionId: string): Promise<void> {
    if (!sessionId) {
      return;
    }
    while (this.busy.has(sessionId)) {
      const pending = this.sessionInFlight.get(sessionId);
      if (!pending) {
        return;
      }
      await pending.catch(() => undefined);
    }
    this.busy.add(sessionId);
    const work = (async () => {
      const previousActive = this.active.get(sessionId);
      this.active.delete(sessionId);
      const owner = this.sessionOwners.get(sessionId);
      this.sessionOwners.delete(sessionId);
      if (owner && this.ownerSessions.get(owner) === sessionId) {
        this.ownerSessions.delete(owner);
      }
      const stateFile = this.statePath(sessionId);
      await fs.rm(stateFile, { force: true }).catch(() => undefined);
      await fs
        .rm(this.pendingPath(sessionId), { force: true })
        .catch(() => undefined);
      const sessionsDir = path.dirname(stateFile);
      const opPrefix = `${path.basename(stateFile)}.`;
      const entries = await fs.readdir(sessionsDir).catch(() => []);
      for (const entry of entries) {
        if (
          entry.startsWith(opPrefix) &&
          (entry.endsWith('.prepared') || entry.endsWith('.stopped'))
        ) {
          await fs
            .rm(path.join(sessionsDir, entry), { force: true })
            .catch(() => undefined);
        }
      }
      await this.reclaimSuperseded(sessionId, undefined, previousActive);
    })();
    this.sessionInFlight.set(sessionId, work);
    try {
      await work;
    } finally {
      if (this.sessionInFlight.get(sessionId) === work) {
        this.sessionInFlight.delete(sessionId);
      }
      this.busy.delete(sessionId);
    }
  }

  private referencedAssetRoots(): Set<string> {
    const roots = new Set<string>();
    for (const entry of this.active.values()) {
      for (const pkg of entry.packages) roots.add(pkg.assetRoot);
    }
    for (const entry of this.prepared.values()) {
      for (const pkg of entry.packages) roots.add(pkg.assetRoot);
    }
    return roots;
  }

  private async reclaimSuperseded(
    sessionId: string,
    keepOperationId: string | undefined,
    previousActive: Prepared | undefined,
  ): Promise<void> {
    const prefix = `${sessionId}\0`;
    const keepKey =
      keepOperationId === undefined
        ? undefined
        : this.preparedKey(sessionId, keepOperationId);
    const removedOps: string[] = [];
    const candidateRoots = new Set<string>();
    if (previousActive) {
      for (const pkg of previousActive.packages) {
        candidateRoots.add(pkg.assetRoot);
      }
    }
    for (const [key, entry] of [...this.prepared.entries()]) {
      if (!key.startsWith(prefix) || key === keepKey) continue;
      this.prepared.delete(key);
      this.environments.delete(key);
      removedOps.push(entry.command.operationId);
      for (const pkg of entry.packages) {
        candidateRoots.add(pkg.assetRoot);
      }
      if (keepOperationId === undefined) {
        await fs
          .rm(this.operationPath(sessionId, entry.command.operationId), {
            force: true,
          })
          .catch(() => undefined);
      }
    }
    for (const key of [...this.environments.keys()]) {
      if (key.startsWith(prefix) && key !== keepKey) {
        this.environments.delete(key);
      }
    }
    const referenced = this.referencedAssetRoots();
    const removedRoots: string[] = [];
    for (const assetRoot of candidateRoots) {
      if (referenced.has(assetRoot)) continue;
      if (this.cache.isAnySharedSnapshot(assetRoot)) continue;
      removedRoots.push(assetRoot);
      this.cache.evictMaterialized(assetRoot);
      await Promise.all([
        fs
          .rm(assetRoot, { recursive: true, force: true })
          .catch(() => undefined),
        fs.rm(`${assetRoot}.integrity`, { force: true }).catch(() => undefined),
      ]);
    }
    if (removedOps.length > 0 || removedRoots.length > 0) {
      this.dependencies.onSuperseded?.(sessionId, removedOps, removedRoots);
    }
  }

  async getToolContext(
    sessionId: string,
    configRevision: number,
    value: unknown,
  ): Promise<{
    assetRoot: string;
    environment: Readonly<Record<string, string>>;
  }> {
    await this.requireSession(sessionId);
    if (this.busy.has(sessionId))
      throw new Error('Extension configuration is changing.');
    const status = await this.status(sessionId);
    const active = this.active.get(sessionId);
    const pin = parseManagedExtensionPin(value);
    const pkg = active?.packages.find(
      (entry) => JSON.stringify(entry.pin) === JSON.stringify(pin),
    );
    if (
      !active ||
      !pkg ||
      status.pendingOperationId ||
      status.revision !== configRevision
    )
      throw new Error('Extension tool configuration is unavailable.');
    const environment = this.environments.get(
      this.preparedKey(sessionId, active.command.operationId),
    );
    if (!environment)
      throw new Error('Extension settings require exact reprepare.');
    await this.cache.verifyMaterialized(pin.packageDigest, pkg.assetRoot);
    return {
      assetRoot: pkg.assetRoot,
      environment: {
        ...environment[pin.extensionId],
        QWEN_EXTENSION_ROOT: pkg.assetRoot,
      },
    };
  }

  async bindSession(
    sessionId: string,
    runtimeSessionId: string | undefined,
    contextBinding: unknown,
    options?: { readonly allowCreateDirectory?: boolean },
  ): Promise<void> {
    if (this.dependencies.bindContext)
      await this.dependencies.bindContext(sessionId, contextBinding, options);
    if (runtimeSessionId === undefined) return;
    const existing = this.ownerSessions.get(runtimeSessionId);
    if (existing && existing !== sessionId)
      throw new Error('Extension Runtime owner conflicts.');
    this.ownerSessions.set(runtimeSessionId, sessionId);
    this.sessionOwners.set(sessionId, runtimeSessionId);
  }

  runtimeSessionId(sessionId: string): string {
    return this.sessionOwners.get(sessionId) ?? sessionId;
  }

  isChanging(sessionId: string): boolean {
    return this.busy.has(this.ownerSessions.get(sessionId) ?? sessionId);
  }

  async readAsset(
    sessionId: string,
    revision: number,
    extensionId: string,
    relativePath: string,
  ) {
    const root = await this.assetRoot(sessionId, revision, extensionId);
    const file = await this.contained(root, relativePath);
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 256 * 1024)
        throw new Error('Extension asset exceeds the read limit.');
      return { path: relativePath, content: await handle.readFile('utf8') };
    } finally {
      await handle.close();
    }
  }

  async globAssets(
    sessionId: string,
    revision: number,
    extensionId: string,
    pattern: string,
  ) {
    const root = await this.assetRoot(sessionId, revision, extensionId);
    if (pattern.length > 1024 || pattern.includes('\0'))
      throw new Error('Invalid extension glob.');
    const paths: string[] = [];
    const visit = async (directory: string) => {
      for (const entry of await fs.readdir(directory, {
        withFileTypes: true,
      })) {
        const filename = path.join(directory, entry.name);
        const relative = path
          .relative(root, filename)
          .split(path.sep)
          .join('/');
        if (entry.isSymbolicLink())
          throw new Error('Extension assets contain a link.');
        if (entry.isDirectory()) await visit(filename);
        else if (
          entry.isFile() &&
          minimatch(relative, pattern, { dot: true })
        ) {
          if (paths.length === 2048)
            throw new Error('Extension glob exceeds its result limit.');
          paths.push(relative);
        }
      }
    };
    await visit(root);
    return paths.sort();
  }

  private async assetRoot(
    sessionId: string,
    revision: number,
    extensionId: string,
  ): Promise<string> {
    const status = await this.status(sessionId);
    const active = this.active.get(sessionId);
    if (this.isChanging(sessionId) || !active || status.revision !== revision)
      throw new Error('Extension configuration is unavailable.');
    const entry = active.packages.find(
      (item) => item.pin.extensionId === extensionId,
    );
    if (!entry)
      throw new Error('Extension package is not active in this Session.');
    if (status.pendingOperationId)
      throw new Error('Extension activation outcome is unknown.');
    await this.cache.verifyMaterialized(
      entry.pin.packageDigest,
      entry.assetRoot,
    );
    return fs.realpath(entry.assetRoot);
  }

  private async contained(root: string, relative: string): Promise<string> {
    if (
      !relative ||
      relative.includes('\\') ||
      relative.includes('\0') ||
      path.isAbsolute(relative)
    )
      throw new Error('Invalid extension asset path.');
    const filename = await fs.realpath(path.resolve(root, relative));
    const resolved = path.relative(root, filename);
    if (
      resolved === '..' ||
      resolved.startsWith(`..${path.sep}`) ||
      path.isAbsolute(resolved)
    )
      throw new Error('Extension asset path escapes its package.');
    return filename;
  }

  private admitsAgents(base: Prepared['base']): boolean {
    return this.dependencies.agentsEnabled === 'authorized-session'
      ? base.externalPackageChildren === true
      : this.dependencies.agentsEnabled !== false;
  }

  // Content-only runtimes never activate MCP or hooks, so the profile gate
  // must judge the content that will actually be served, not the inert
  // process components (#17714). Staged runtimes keep the full gate.
  private admissionContributions(
    contributions: ManagedPackageContributions,
    base: Prepared['base'],
  ): ManagedPackageContributions {
    const admitted = this.admitsAgents(base)
      ? contributions
      : { ...contributions, agents: [] };
    if (this.dependencies.stage) return admitted;
    return { ...admitted, mcpServers: {}, hooks: {} };
  }

  private preparedView(
    value: Prepared,
    hookCatalogSnapshot?: ManagedHookCatalog,
  ): ManagedExtensionPrepareResult {
    const result: ManagedExtensionPrepareResult = {
      operationId: value.command.operationId,
      state: 'prepared',
      expectedRevision: value.command.expectedRevision,
      revision: value.command.expectedRevision + 1,
      executionMode: this.dependencies.executionMode,
      ...(value.base.externalPackageChildren && this.admitsAgents(value.base)
        ? { externalPackageChildren: true }
        : {}),
      ...(value.base.externalPackageChildMcpServers !== undefined
        ? {
            externalPackageChildMcpServers:
              value.base.externalPackageChildMcpServers,
          }
        : {}),
      packages: value.packages.map((pkg) => {
        const degradedComponents: ManagedDegradedComponent[] = [];
        const agentsUnavailable =
          !this.admitsAgents(value.base) && pkg.contributions.agents.length > 0;
        if (agentsUnavailable) degradedComponents.push('agents');
        if (!this.dependencies.stage)
          degradedComponents.push(
            ...(['mcp', 'hooks'] as const).filter(
              (component) =>
                Object.keys(
                  component === 'mcp'
                    ? pkg.contributions.mcpServers
                    : pkg.contributions.hooks,
                ).length > 0,
            ),
          );
        if (pkg.contributions.workflows) degradedComponents.push('workflows');
        return degradedComponents.length
          ? {
              ...pkg,
              ...(agentsUnavailable
                ? { contributions: { ...pkg.contributions, agents: [] } }
                : {}),
              degradedComponents,
            }
          : pkg;
      }),
      mcpServers: value.mcpServers,
      hookCatalog: value.hookCatalog,
    };
    if (hookCatalogSnapshot !== undefined && value.hookCatalog !== null) {
      const withSnapshot: ManagedExtensionPrepareResult = {
        ...result,
        hookCatalogSnapshot,
      };
      if (Buffer.byteLength(JSON.stringify(withSnapshot)) <= 8 * 1024 * 1024) {
        return withSnapshot;
      }
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024)
      throw new Error('Extension prepare response exceeds its size limit.');
    return result;
  }

  private state(
    command: ManagedExtensionApplyCommand,
  ): ManagedExtensionRuntimeState {
    return {
      state: 'active',
      executionMode: this.dependencies.executionMode,
      revision: command.expectedRevision + 1,
      extensions: command.extensions,
      operationId: command.operationId,
    };
  }

  private async loadPrepared(
    sessionId: string,
    operationId: string,
  ): Promise<Prepared | undefined> {
    try {
      const value = JSON.parse(
        await fs.readFile(this.operationPath(sessionId, operationId), 'utf8'),
      ) as Prepared;
      if (
        value.ownerJournalId !==
        (this.dependencies.ownerJournalId ?? 'in-memory')
      )
        throw new Error('Original extension owner journal is unavailable.');
      const command = parseManagedExtensionApplyCommand(value.command);
      if (
        command.operationId !== operationId ||
        !Array.isArray(value.packages) ||
        value.packages.length !== command.extensions.length
      )
        throw new Error('Invalid prepared extension receipt.');
      const pins = parseManagedExtensionPins(
        value.packages.map((pkg) => pkg.pin),
      );
      if (JSON.stringify(pins) !== JSON.stringify(command.extensions))
        throw new Error('Prepared extension pins conflict.');
      for (const pkg of value.packages) {
        if (
          typeof pkg.assetRoot !== 'string' ||
          !this.cache.isMaterializedPath(pkg.pin.packageDigest, pkg.assetRoot)
        )
          throw new Error('Invalid prepared extension asset root.');
      }
      this.preparedView(value);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private operationPath(sessionId: string, operationId: string): string {
    return `${this.statePath(sessionId)}.${createHash('sha256').update(operationId).digest('hex')}.prepared`;
  }

  private statePath(sessionId: string): string {
    return path.join(
      resolveManagedExtensionInstallationsDirectory(
        this.dependencies.directory,
      ),
      `${createHash('sha256').update(sessionId).digest('hex')}.json`,
    );
  }

  private pendingPath(sessionId: string): string {
    return `${this.statePath(sessionId)}.pending`;
  }

  private preparedKey(sessionId: string, operationId: string): string {
    return `${sessionId}\0${operationId}`;
  }

  private async requireSession(sessionId: string): Promise<void> {
    if (!sessionId || !(await this.dependencies.admitted(sessionId)))
      throw new Error('Extension Session is unavailable.');
  }

  private async lock<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(sessionId))
      throw new Error('Extension Session configuration is changing.');
    this.busy.add(sessionId);
    const task = (async () => {
      await this.requireSession(sessionId);
      return await work();
    })();
    this.sessionInFlight.set(sessionId, task);
    try {
      return await task;
    } finally {
      if (this.sessionInFlight.get(sessionId) === task) {
        this.sessionInFlight.delete(sessionId);
      }
      this.busy.delete(sessionId);
    }
  }
}

export function registerManagedExtensionRuntimeRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity & {
    readonly tenantId: string;
    readonly workspaceId: string;
  },
  runtime: ManagedExtensionRuntime,
): void {
  app.post(
    MANAGED_EXTENSION_PROBE_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(64 * 1024),
    async (req: Request, res: Response) => {
      let digests: string[];
      let prematerialize: boolean;
      try {
        const body = req.body as Record<string, unknown>;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error('Invalid probe request.');
        }
        const keys = Object.keys(body).sort().join(',');
        if (
          ![
            'digests,protocolVersion',
            'digests,prematerialize,protocolVersion',
          ].includes(keys) ||
          body['protocolVersion'] !== 1 ||
          !Array.isArray(body['digests']) ||
          body['digests'].length > MAX_PROBE_DIGESTS ||
          (body['prematerialize'] !== undefined &&
            typeof body['prematerialize'] !== 'boolean')
        ) {
          throw new Error('Invalid probe request.');
        }
        digests = [];
        for (const item of body['digests']) {
          if (typeof item !== 'string' || !PACKAGE_DIGEST_PATTERN.test(item)) {
            throw new Error('Invalid probe digest.');
          }
          digests.push(item);
        }
        prematerialize = body['prematerialize'] === true;
      } catch {
        res.status(400).json({ code: 'managed_extension_probe_invalid' });
        return;
      }
      try {
        const templateDirs = prematerialize
          ? new Map<string, string>()
          : undefined;
        const result = await runtime.cache.probe(digests, {
          prematerialize,
          onTemplate: templateDirs
            ? (digest, dir) => {
                templateDirs.set(digest, dir);
              }
            : undefined,
        });
        if (prematerialize && result.present.length > 0) {
          await runtime.warmCompiledPackages(result.present, templateDirs);
        }
        res.json({
          protocolVersion: 1,
          present: result.present,
          missing: result.missing,
        });
      } catch {
        res.status(503).json({ code: 'managed_extension_probe_failed' });
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.put(
    MANAGED_EXTENSION_UPLOAD_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    async (req, res) => {
      try {
        if (req.headers['content-type'] !== 'application/gzip')
          throw new Error('Invalid package content type.');
        const digest = String(req.params['digest']);
        await runtime.cache.upload(digest, req);
        runtime.schedulePackageWarm(digest);
        res.json({ protocolVersion: 1, packageDigest: digest });
      } catch {
        res.status(400).json({ code: 'managed_extension_package_invalid' });
      }
    },
  );
  app.post(
    MANAGED_EXTENSION_RUNTIME_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(512 * 1024),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as Record<string, unknown>;
        if (
          !body ||
          ![
            'contextBinding,operation,protocolVersion,sessionKey',
            'contextBinding,operation,protocolVersion,runtimeSessionId,sessionKey',
          ].includes(Object.keys(body).sort().join(',')) ||
          body['protocolVersion'] !== 1 ||
          (body['runtimeSessionId'] !== undefined &&
            typeof body['runtimeSessionId'] !== 'string')
        )
          throw new Error('Invalid extension request.');
        const runtimeSessionId = body['runtimeSessionId'] as string | undefined;
        const sessionKey = body['sessionKey'] as Record<string, unknown>;
        if (
          !sessionKey ||
          Object.keys(sessionKey).sort().join(',') !==
            'sessionId,tenantId,workspaceId' ||
          sessionKey['tenantId'] !== identity.tenantId ||
          sessionKey['workspaceId'] !== identity.workspaceId ||
          typeof sessionKey['sessionId'] !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,128}$/u.test(sessionKey['sessionId'])
        )
          throw new Error('Extension Session scope conflicts.');
        const sessionId = sessionKey['sessionId'];
        const operation = body['operation'] as Record<string, unknown>;
        const allowCreateDirectory =
          operation !== null &&
          typeof operation === 'object' &&
          !Array.isArray(operation) &&
          (operation['kind'] === 'prepare' ||
            operation['kind'] === 'extension-prepare');
        await runtime.bindSession(
          sessionId,
          runtimeSessionId,
          body['contextBinding'],
          allowCreateDirectory ? { allowCreateDirectory: true } : undefined,
        );
        let result: unknown;
        if (
          operation['kind'] === 'prepare' ||
          operation['kind'] === 'extension-prepare'
        ) {
          const control = operation as unknown as Extract<
            ManagedExtensionRuntimeControl,
            { kind: 'extension-prepare' }
          >;
          const parsed = parseManagedExtensionApplyCommand(control.command);
          if (
            control.kind === 'extension-prepare' &&
            (control.operationId !== parsed.operationId ||
              control.expectedRevision !== parsed.expectedRevision ||
              JSON.stringify(control.extensions) !==
                JSON.stringify(parsed.extensions))
          )
            throw new Error('Extension prepare identity conflicts.');
          result = await runtime.prepare(
            sessionId,
            parsed,
            control.kind === 'extension-prepare'
              ? {
                  toolProfile:
                    typeof operation['toolProfile'] === 'string'
                      ? operation['toolProfile']
                      : undefined,
                  externalPackageChildren:
                    operation['externalPackageChildren'] === true,
                  externalPackageChildMcpServers:
                    operation['externalPackageChildMcpServers'],
                  packageManifests: operation['packageManifests'] as
                    | Readonly<Record<string, unknown>>
                    | undefined,
                  baseMcpServers: control.baseMcpServers,
                  baseHookCatalog: control.baseHookCatalog,
                  settings: operation['settings'] as
                    | Readonly<Record<string, Readonly<Record<string, string>>>>
                    | undefined,
                }
              : undefined,
          );
        } else if (
          typeof operation['kind'] === 'string' &&
          operation['kind'].startsWith('extension-skill-')
        ) {
          result = await runtime.skillControl(
            sessionId,
            parseManagedRuntimeSkillControl(operation),
          );
        } else if (
          (operation['kind'] === 'activate' ||
            operation['kind'] === 'extension-activate') &&
          typeof operation['operationId'] === 'string'
        )
          result = await runtime.activate(sessionId, operation['operationId']);
        else if (
          operation['kind'] === 'extension-reconcile' &&
          typeof operation['operationId'] === 'string' &&
          Number.isSafeInteger(operation['expectedRevision']) &&
          Number.isSafeInteger(operation['revision'])
        )
          result = await runtime.reconcile(
            sessionId,
            operation['operationId'],
            Number(operation['expectedRevision']),
            Number(operation['revision']),
          );
        else if (
          operation['kind'] === 'status' ||
          operation['kind'] === 'extension-status'
        )
          result =
            typeof operation['operationId'] === 'string'
              ? await runtime.operationStatus(
                  sessionId,
                  operation['operationId'],
                )
              : await runtime.status(sessionId);
        else if (
          (operation['kind'] === 'asset-read' ||
            operation['kind'] === 'extension-asset-read') &&
          Number.isSafeInteger(operation['revision']) &&
          typeof operation['extensionId'] === 'string' &&
          typeof operation['path'] === 'string'
        )
          result = await runtime.readAsset(
            sessionId,
            Number(operation['revision']),
            operation['extensionId'],
            operation['path'],
          );
        else if (
          (operation['kind'] === 'asset-glob' ||
            operation['kind'] === 'extension-asset-glob') &&
          Number.isSafeInteger(operation['revision']) &&
          typeof operation['extensionId'] === 'string' &&
          typeof operation['pattern'] === 'string'
        )
          result = await runtime.globAssets(
            sessionId,
            Number(operation['revision']),
            operation['extensionId'],
            operation['pattern'],
          );
        else throw new Error('Invalid extension operation.');
        if (
          typeof operation['operationId'] === 'string' &&
          String(operation['kind']).includes('asset-')
        )
          result = Array.isArray(result)
            ? { operationId: operation['operationId'], paths: result }
            : { ...(result as object), operationId: operation['operationId'] };
        res.json({
          protocolVersion: 1,
          sessionKey,
          ...(runtimeSessionId ? { runtimeSessionId } : {}),
          result,
        });
      } catch (error) {
        res.status(409).json({
          code:
            error instanceof Error &&
            [
              'source_changed',
              'skill_source_unavailable',
              'skill_source_busy',
              'skill_snapshot_unavailable',
              'skill_snapshot_capacity',
              'skill_snapshot_pending',
              'skill_snapshot_conflict',
              'skill_source_limit',
              'skill_candidate_limit',
            ].includes(error.message)
              ? error.message
              : 'managed_extension_configuration_unavailable',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
}

function validateExtensionToolProfile(
  value: ManagedPackageContributions,
  profile: string | undefined,
): void {
  if (profile === undefined) return;
  const shell =
    profile === 'hosted-workspace-shell/1' ||
    profile === 'hosted-workspace-shell/3' ||
    profile === 'hosted-workspace-shell/4' ||
    profile === 'hosted-workspace-team-lead/1' ||
    profile === 'hosted-workspace-team-lead/2';
  const mcp = shell || profile === 'hosted-workspace-mcp/1';
  if (!mcp && Object.keys(value.mcpServers).length)
    throw new Error('Session profile does not admit extension MCP.');
  if (
    !shell &&
    (JSON.stringify(value.hooks).includes('"type":"command"') ||
      Object.values(value.mcpServers).some(
        (recipe) => recipe && typeof recipe === 'object' && 'command' in recipe,
      ) ||
      value.commands.some((command) => /!\{|!`/u.test(command.prompt)))
  )
    throw new Error(
      'Session profile does not admit extension Shell execution.',
    );
  const base = ['read_file', 'glob'];
  if (profile !== 'hosted-workspace-read/1')
    base.push(
      'write_file',
      'edit',
      'list_directory',
      'grep_search',
      'todo_write',
    );
  if (shell) base.push('run_shell_command');
  for (const agent of value.agents)
    if (
      agent.tools?.some(
        (tool) => !base.includes(tool) && !(mcp && tool.startsWith('mcp__')),
      )
    )
      throw new Error('Extension agent tools exceed the Session profile.');
}
