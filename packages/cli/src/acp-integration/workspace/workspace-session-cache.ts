/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { containsEnvReference } from '@qwen-code/qwen-code-core/config/workspace-env-references.js';
import type {
  WorkspaceAutoMemoryIndexSnapshot,
  WorkspaceSessionCache,
  WorkspaceSessionCacheKeyDimensions,
} from '@qwen-code/qwen-code-core/config/workspace-session-cache.js';
import type {
  CompiledExtensionPin,
  SharedCompiledExtensionCatalog,
} from '@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js';
import {
  getExtensionMutationEpoch,
  type ExtensionManagerCacheSnapshot,
} from '@qwen-code/qwen-code-core/extension/workspace-extension-cache.js';
import { getWorkspaceExtensionsManifestPath } from '@qwen-code/qwen-code-core/extension/workspace-extension-manifest.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import {
  acquireSharedSkillWatcher,
  type SharedSkillWatcherLease,
  type SkillWatcherAcquirer,
} from '@qwen-code/qwen-code-core/skills/shared-skill-watcher.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  findEnvFiles,
  getProcessEnvWriteGeneration,
} from '../../config/environment.js';
import {
  computeSettingsPathsStamp,
  getLoadedSettingsFilesStamp,
  statPathStamp,
} from '../../config/settings-files-stamp.js';
import { isGeneratedUiSettingEnabled } from '../../config/generated-ui-settings.js';
import { applyHooksReload } from '../../config/hot-reload.js';
import { LoadedSettings, SettingScope } from '../../config/settings.js';
import {
  canonicalWorkspacePath,
  isDaemonOwnWorkspace,
  loadRequestSettings,
  reloadWorkspaceEnvironment,
  sessionWorkspaceRoot,
} from '../workspace-settings.js';

const debugLogger = createDebugLogger('ACP_AGENT');

const MAX_EXTENSION_CACHE_ENTRIES = 32;
const MAX_AUTO_MEMORY_CACHE_ENTRIES = 64;

export interface SessionSettingsReloadRevisions {
  readonly providerReloadRevision: number;
  readonly generatedUiReloadRevision: number;
  readonly hooksReloadRevision: number;
  readonly modelPreferencesReloadRevision: number;
}

export interface SessionSettingsSnapshotState
  extends SessionSettingsReloadRevisions {
  readonly settingsLoadDir: string;
  readonly settingsFilesStamp: string | undefined;
  readonly envGeneration: number;
  readonly ownEnvStamp: string | undefined;
  readonly hasUnappliedWorkspaceEnv: boolean;
}

function isRealLoadedSettings(settings: LoadedSettings): boolean {
  return (
    typeof LoadedSettings === 'function' && settings instanceof LoadedSettings
  );
}

function settingsObjectsForEnvScan(
  settings: LoadedSettings,
): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = [];
  if (settings.merged && typeof settings.merged === 'object') {
    objects.push(settings.merged as Record<string, unknown>);
  }
  for (const scope of [
    settings.system,
    settings.systemDefaults,
    settings.user,
    settings.workspace,
  ]) {
    if (scope?.originalSettings && typeof scope.originalSettings === 'object') {
      objects.push(scope.originalSettings as Record<string, unknown>);
    }
  }
  return objects;
}

/**
 * Settings expand environment references while loading — before a session's
 * workspace `.env` is applied — using `process.env` and home `.env` as
 * fallback. Scanning every non-`hooks` top-level key across both `merged` and
 * `originalSettings` catches unresolved placeholders and values already
 * expanded against home `.env` that workspace `.env` later overrides (models,
 * providers, `security`, `env`, or any future key) without disabling reuse for
 * shell variables inside `hooks` commands (which are handled separately below).
 */
function nonHookSettingsHaveEnvReferences(settings: LoadedSettings): boolean {
  return settingsObjectsForEnvScan(settings).some((obj) =>
    Object.entries(obj).some(
      ([key, value]) => key !== 'hooks' && containsEnvReference(value),
    ),
  );
}

function mergedNonHookSettingsHaveEnvReferences(
  settings: LoadedSettings,
): boolean {
  return Object.entries(settings.merged as Record<string, unknown>).some(
    ([key, value]) => key !== 'hooks' && containsEnvReference(value),
  );
}

function hookSettingsHaveEnvReferences(settings: LoadedSettings): boolean {
  return settingsObjectsForEnvScan(settings).some((obj) =>
    containsEnvReference(obj['hooks']),
  );
}

function settingsFilePathsForLoad(
  settings: LoadedSettings,
  loadDir: string,
): string[] | undefined {
  if (
    !isRealLoadedSettings(settings) ||
    !settings.system?.path ||
    !settings.systemDefaults?.path ||
    !settings.user?.path
  ) {
    return undefined;
  }
  return [
    settings.system.path,
    settings.systemDefaults.path,
    settings.user.path,
    new Storage(loadDir).getWorkspaceSettingsPath(),
  ];
}

function computeSettingsFilesStamp(
  settings: LoadedSettings,
): string | undefined {
  if (!isRealLoadedSettings(settings)) {
    return undefined;
  }
  const filesStamp = computeSettingsPathsStamp([
    settings.system.path,
    settings.systemDefaults.path,
    settings.user.path,
    settings.workspace.path,
  ]);
  if (filesStamp === undefined) return undefined;
  const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
  return `${filesStamp}|trusted=${String(settings.isTrusted)}|ideTrust=${String(ideTrust)}`;
}

function setBoundedLru<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Per-`AcpAgent` coordinator for workspace-scoped cross-session reuse:
 * - Stat-validated ExtensionManager snapshots partitioned by canonical cwd and
 *   security dimensions (safeMode, bareMode, runtimeBaseDir, isTrustedFolder).
 * - Stat-validated auto-memory index snapshots (project & user `MEMORY.md`).
 * - Ref-counted skill watcher leases delegating to the canonical shared skill
 *   watcher registry, with deterministic teardown on agent disposal.
 * - Lightweight stat stamps for settings and `.env` files so `session_register`
 *   skips redundant disk reloads and hook re-initialization when nothing moved.
 */
export class AcpWorkspaceSessionCache implements WorkspaceSessionCache {
  private readonly extensionSnapshots = new Map<
    string,
    ExtensionManagerCacheSnapshot
  >();
  private readonly autoMemorySnapshots = new Map<
    string,
    WorkspaceAutoMemoryIndexSnapshot
  >();
  private appliedOwnWorkspaceEnv:
    | { key: string; stamp: string; envGeneration: number }
    | undefined;
  private noopEnvGenerationRange: { from: number; to: number } | undefined;
  private readonly activeWatcherLeases = new Set<SharedSkillWatcherLease>();
  private readonly watcherAcquirer: SkillWatcherAcquirer;
  private compiledCatalog: SharedCompiledExtensionCatalog | undefined;
  private compiledExtensionPins: readonly CompiledExtensionPin[] | undefined;
  private compiledBoundWorkspaceCwd: string | undefined;
  private compiledCatalogLocale: (() => string | undefined) | undefined;
  private compiledBaselineMutationEpoch: number | undefined;

  constructor(
    watcherAcquirer: SkillWatcherAcquirer = acquireSharedSkillWatcher,
  ) {
    this.watcherAcquirer = watcherAcquirer;
  }

  configureCompiledExtensionCatalog(
    catalog: SharedCompiledExtensionCatalog,
    pins?: readonly CompiledExtensionPin[],
    boundWorkspaceCwd?: string,
    options?: { readonly getLocale?: () => string | undefined },
  ): void {
    const hadCatalog = this.compiledCatalog !== undefined;
    this.compiledCatalog = catalog;
    this.compiledExtensionPins = pins ? [...pins] : undefined;
    this.compiledBoundWorkspaceCwd = boundWorkspaceCwd
      ? canonicalWorkspacePath(boundWorkspaceCwd)
      : undefined;
    this.compiledCatalogLocale = options?.getLocale;
    this.compiledBaselineMutationEpoch = getExtensionMutationEpoch();
    if (hadCatalog || (pins && pins.length > 0) || catalog.getSnapshot()) {
      this.invalidateExtensions();
    }
  }

  private tryBuildCompiledExtensionSnapshot(
    dimensions: WorkspaceSessionCacheKeyDimensions,
  ): ExtensionManagerCacheSnapshot | undefined {
    const catalog = this.compiledCatalog;
    const pins = this.compiledExtensionPins;
    if (
      !catalog ||
      !pins ||
      pins.length === 0 ||
      dimensions.safeMode ||
      dimensions.bareMode ||
      (this.compiledBaselineMutationEpoch !== undefined &&
        getExtensionMutationEpoch() !== this.compiledBaselineMutationEpoch)
    ) {
      return undefined;
    }
    try {
      if (
        this.compiledBoundWorkspaceCwd !== undefined &&
        canonicalWorkspacePath(dimensions.cwd) !==
          this.compiledBoundWorkspaceCwd
      ) {
        return undefined;
      }
      if (dimensions.isTrustedFolder) {
        try {
          fs.lstatSync(getWorkspaceExtensionsManifestPath(dimensions.cwd));
          return undefined;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            return undefined;
          }
        }
      }
      const snapshot = catalog.getSnapshot();
      const matched = catalog.matchPins(pins);
      if (!snapshot || !matched) return undefined;
      return (
        catalog.buildExtensionCacheSnapshot({
          matched,
          snapshot,
          workspaceDir: dimensions.cwd,
          isWorkspaceTrusted: dimensions.isTrustedFolder,
          locale: this.compiledCatalogLocale?.(),
        }) ?? undefined
      );
    } catch {
      return undefined;
    }
  }

  private buildExtensionKey(
    dimensions: WorkspaceSessionCacheKeyDimensions,
  ): string {
    return JSON.stringify([
      canonicalWorkspacePath(dimensions.cwd),
      dimensions.safeMode,
      dimensions.bareMode,
      path.resolve(dimensions.runtimeBaseDir),
      dimensions.isTrustedFolder,
    ]);
  }

  getExtensionSnapshot(
    dimensions: WorkspaceSessionCacheKeyDimensions,
  ): ExtensionManagerCacheSnapshot | undefined {
    const key = this.buildExtensionKey(dimensions);
    const snapshot = this.extensionSnapshots.get(key);
    if (snapshot) {
      setBoundedLru(
        this.extensionSnapshots,
        key,
        snapshot,
        MAX_EXTENSION_CACHE_ENTRIES,
      );
      return snapshot;
    }
    const compiled = this.tryBuildCompiledExtensionSnapshot(dimensions);
    if (compiled) {
      setBoundedLru(
        this.extensionSnapshots,
        key,
        compiled,
        MAX_EXTENSION_CACHE_ENTRIES,
      );
    }
    return compiled;
  }

  setExtensionSnapshot(
    dimensions: WorkspaceSessionCacheKeyDimensions,
    snapshot: ExtensionManagerCacheSnapshot,
  ): void {
    setBoundedLru(
      this.extensionSnapshots,
      this.buildExtensionKey(dimensions),
      snapshot,
      MAX_EXTENSION_CACHE_ENTRIES,
    );
  }

  getAutoMemoryIndexSnapshot(
    key: string,
  ): WorkspaceAutoMemoryIndexSnapshot | undefined {
    const snapshot = this.autoMemorySnapshots.get(key);
    if (!snapshot) return undefined;
    setBoundedLru(
      this.autoMemorySnapshots,
      key,
      snapshot,
      MAX_AUTO_MEMORY_CACHE_ENTRIES,
    );
    return snapshot;
  }

  setAutoMemoryIndexSnapshot(
    key: string,
    snapshot: WorkspaceAutoMemoryIndexSnapshot,
  ): void {
    setBoundedLru(
      this.autoMemorySnapshots,
      key,
      snapshot,
      MAX_AUTO_MEMORY_CACHE_ENTRIES,
    );
  }

  readonly acquireSkillWatcher: SkillWatcherAcquirer = (
    watchPath,
    onChange,
    createWatcher,
  ) => {
    const inner = this.watcherAcquirer(watchPath, onChange, createWatcher);
    if (!inner) return undefined;
    let released = false;
    const tracked: SharedSkillWatcherLease = {
      ...(inner.ready ? { ready: inner.ready } : {}),
      release: () => {
        if (released) return;
        released = true;
        this.activeWatcherLeases.delete(tracked);
        inner.release();
      },
    };
    this.activeWatcherLeases.add(tracked);
    return tracked;
  };

  getActiveSkillWatcherLeaseCount(): number {
    return this.activeWatcherLeases.size;
  }

  private hasUnappliedWorkspaceEnvForSnapshot(
    settings: LoadedSettings,
    settingsLoadDir: string,
    ownEnvStamp: string | undefined,
  ): boolean {
    if (!isRealLoadedSettings(settings)) {
      return true;
    }
    if (
      ownEnvStamp !== undefined &&
      this.isOwnWorkspaceEnvApplied(settingsLoadDir, ownEnvStamp)
    ) {
      return false;
    }
    if (this.appliedOwnWorkspaceEnv !== undefined) {
      return true;
    }
    if (
      (settings.merged.env && Object.keys(settings.merged.env).length > 0) ||
      (settings.isTrusted &&
        settings.workspace?.settings?.env &&
        Object.keys(settings.workspace.settings.env).length > 0)
    ) {
      return true;
    }
    let envFiles: string[];
    try {
      envFiles = findEnvFiles(settings.merged, settingsLoadDir);
    } catch {
      return true;
    }
    return envFiles.length > 0;
  }

  private isSameEnvGeneration(captured: number): boolean {
    const current = getProcessEnvWriteGeneration();
    if (current === captured) return true;
    const range = this.noopEnvGenerationRange;
    return (
      range !== undefined && current === range.to && captured >= range.from
    );
  }

  recordNoopEnvGenerationAdvance(from: number, to: number): void {
    if (to !== from + 1) return;
    if (this.noopEnvGenerationRange?.to === from) {
      this.noopEnvGenerationRange = {
        from: this.noopEnvGenerationRange.from,
        to,
      };
      return;
    }
    this.noopEnvGenerationRange = { from, to };
  }

  captureSettingsSnapshot(
    settings: LoadedSettings,
    settingsLoadDir: string,
    revisions: SessionSettingsReloadRevisions,
  ): SessionSettingsSnapshotState {
    let settingsFilesStamp = computeSettingsFilesStamp(settings);
    const recorded = getLoadedSettingsFilesStamp(settings);
    if (recorded.recorded) {
      const currentPaths = settingsFilePathsForLoad(settings, settingsLoadDir);
      const currentStamp =
        currentPaths === undefined
          ? undefined
          : computeSettingsPathsStamp(currentPaths);
      if (
        recorded.stamp === undefined ||
        currentStamp === undefined ||
        currentStamp !== recorded.stamp
      ) {
        settingsFilesStamp = undefined;
      }
    }
    const ownEnvStamp = this.computeOwnWorkspaceEnvStamp(
      settingsLoadDir,
      settings,
    );
    return {
      ...revisions,
      settingsLoadDir: path.resolve(settingsLoadDir),
      settingsFilesStamp,
      envGeneration: getProcessEnvWriteGeneration(),
      ownEnvStamp,
      hasUnappliedWorkspaceEnv: this.hasUnappliedWorkspaceEnvForSnapshot(
        settings,
        settingsLoadDir,
        ownEnvStamp,
      ),
    };
  }

  isSettingsFilesUnchanged(
    settings: LoadedSettings,
    snapshot: SessionSettingsSnapshotState | undefined,
  ): boolean {
    if (!snapshot || snapshot.settingsFilesStamp === undefined) {
      return false;
    }
    if (computeSettingsFilesStamp(settings) !== snapshot.settingsFilesStamp) {
      return false;
    }
    // Settings expand environment references while loading, before a session's
    // workspace `.env` is applied. Allow reuse when no workspace env source is
    // pending application and neither `process.env` writes nor env file stamps
    // have changed since the snapshot was captured.
    if (nonHookSettingsHaveEnvReferences(settings)) {
      // A literal placeholder still in the merged view cannot prove it matches
      // the environment that will be in effect, so file stamps alone must not
      // enable reuse.
      if (
        mergedNonHookSettingsHaveEnvReferences(settings) ||
        snapshot.hasUnappliedWorkspaceEnv ||
        !this.isSameEnvGeneration(snapshot.envGeneration) ||
        snapshot.ownEnvStamp === undefined ||
        this.computeOwnWorkspaceEnvStamp(snapshot.settingsLoadDir, settings) !==
          snapshot.ownEnvStamp
      ) {
        return false;
      }
    }
    return true;
  }

  getSettingsFilesStamp(settings: LoadedSettings): string | undefined {
    return computeSettingsFilesStamp(settings);
  }

  getSettingsFilesStampForLoad(
    settings: LoadedSettings,
    loadDir: string,
  ): string | undefined {
    const paths = settingsFilePathsForLoad(settings, loadDir);
    return paths === undefined ? undefined : computeSettingsPathsStamp(paths);
  }

  computeOwnWorkspaceEnvStamp(
    workspaceDir: string,
    settings: LoadedSettings,
  ): string | undefined {
    if (!isRealLoadedSettings(settings)) {
      return undefined;
    }
    let envFiles: string[];
    try {
      envFiles = findEnvFiles(settings.merged, workspaceDir);
    } catch {
      return undefined;
    }
    const parts: string[] = [];
    for (const filePath of envFiles) {
      const stamp = statPathStamp(filePath);
      if (stamp === undefined) {
        return undefined;
      }
      parts.push(`${path.resolve(filePath)}=${stamp}`);
    }
    parts.push(
      `trusted=${String(settings.isTrusted)}`,
      `mergedEnv=${JSON.stringify(settings.merged.env ?? null)}`,
      `workspaceEnv=${JSON.stringify(settings.isTrusted ? (settings.workspace.settings?.env ?? null) : null)}`,
      // reloadEnvironment() filters .env keys through this list, so changing it
      // changes the applied environment without touching any env file.
      `excludedEnvVars=${JSON.stringify(settings.merged.advanced?.excludedEnvVars ?? null)}`,
    );
    return parts.join('|');
  }

  isOwnWorkspaceEnvApplied(workspaceDir: string, stamp: string): boolean {
    const key = canonicalWorkspacePath(workspaceDir);
    return (
      this.appliedOwnWorkspaceEnv?.key === key &&
      this.appliedOwnWorkspaceEnv.stamp === stamp &&
      this.appliedOwnWorkspaceEnv.envGeneration ===
        getProcessEnvWriteGeneration()
    );
  }

  markOwnWorkspaceEnvApplied(workspaceDir: string, stamp: string): void {
    // reloadEnvironment owns one process-wide applied-env snapshot, so applying
    // a workspace's env replaces every previously applied stamp.
    this.appliedOwnWorkspaceEnv = {
      key: canonicalWorkspacePath(workspaceDir),
      stamp,
      envGeneration: getProcessEnvWriteGeneration(),
    };
  }

  invalidateExtensions(): void {
    this.extensionSnapshots.clear();
  }

  invalidateMemory(): void {
    this.autoMemorySnapshots.clear();
  }

  invalidateOwnWorkspaceEnv(): void {
    this.appliedOwnWorkspaceEnv = undefined;
  }

  invalidateAll(): void {
    this.invalidateExtensions();
    this.invalidateMemory();
    this.invalidateOwnWorkspaceEnv();
  }

  dispose(): void {
    this.invalidateAll();
    for (const lease of [...this.activeWatcherLeases]) {
      lease.release();
    }
    this.activeWatcherLeases.clear();
  }
}

export function readGeneratedUiStartupSettingWithCache(params: {
  cwd: string;
  workspaceTrusted: boolean;
  settings: LoadedSettings;
  mergedGeneratedUi: unknown;
  settingsSnapshot: SessionSettingsSnapshotState | undefined;
  currentGeneratedUiReloadRevision: number;
  workspaceSessionCache: AcpWorkspaceSessionCache;
  readFromDisk: (cwd: string, workspaceTrusted: boolean) => unknown;
}): unknown {
  const {
    cwd,
    workspaceTrusted,
    settings,
    mergedGeneratedUi,
    settingsSnapshot,
    currentGeneratedUiReloadRevision,
    workspaceSessionCache,
    readFromDisk,
  } = params;
  if (
    settingsSnapshot !== undefined &&
    currentGeneratedUiReloadRevision ===
      settingsSnapshot.generatedUiReloadRevision &&
    workspaceTrusted === settings.isTrusted &&
    canonicalWorkspacePath(cwd) ===
      canonicalWorkspacePath(settingsSnapshot.settingsLoadDir) &&
    workspaceSessionCache.isSettingsFilesUnchanged(settings, settingsSnapshot)
  ) {
    return mergedGeneratedUi;
  }
  try {
    return readFromDisk(cwd, workspaceTrusted);
  } catch {
    return mergedGeneratedUi;
  }
}

export interface ReconcileSessionSettingsParams {
  readonly daemonRoot: string;
  readonly config: Config;
  readonly settings: LoadedSettings;
  readonly workspaceSessionCache: AcpWorkspaceSessionCache;
  readonly settingsSnapshot: SessionSettingsSnapshotState | undefined;
  readonly configProviderRevision: number | undefined;
  readonly deferWorkspaceActivation: boolean;
  readonly signal: AbortSignal | undefined;
  readonly getProviderReloadRevision: () => number;
  readonly getGeneratedUiReloadRevision: () => number;
  readonly syncHostBaseUrlLayers: () => void;
  readonly ensureAuthenticated: () => Promise<void>;
}

export async function reconcileSessionSettingsBeforePublish(
  params: ReconcileSessionSettingsParams,
): Promise<void> {
  const {
    daemonRoot,
    config,
    settings,
    workspaceSessionCache,
    settingsSnapshot,
    configProviderRevision,
    deferWorkspaceActivation,
    signal,
    getProviderReloadRevision,
    getGeneratedUiReloadRevision,
    syncHostBaseUrlLayers,
    ensureAuthenticated,
  } = params;
  let forceAuthenticationRefresh =
    !deferWorkspaceActivation &&
    configProviderRevision !== getProviderReloadRevision();
  const generatedUiStartedEnabled =
    config.getBundledGeneratedUiStatus?.().enabled === true;

  while (true) {
    const providerReloadRevision = getProviderReloadRevision();
    const generatedUiReloadRevision = getGeneratedUiReloadRevision();
    const canReuseRequestSettings =
      settingsSnapshot !== undefined &&
      providerReloadRevision === settingsSnapshot.providerReloadRevision &&
      generatedUiReloadRevision ===
        settingsSnapshot.generatedUiReloadRevision &&
      workspaceSessionCache.isSettingsFilesUnchanged(
        settings,
        settingsSnapshot,
      );
    if (canReuseRequestSettings) {
      syncHostBaseUrlLayers();
      if (!deferWorkspaceActivation) {
        let envChanged = false;
        if (isDaemonOwnWorkspace(daemonRoot, config.getTargetDir())) {
          const ownEnvStamp = workspaceSessionCache.computeOwnWorkspaceEnvStamp(
            config.getTargetDir(),
            settings,
          );
          if (
            ownEnvStamp === undefined ||
            !workspaceSessionCache.isOwnWorkspaceEnvApplied(
              config.getTargetDir(),
              ownEnvStamp,
            )
          ) {
            const envGenBefore = getProcessEnvWriteGeneration();
            const envReload = reloadWorkspaceEnvironment(
              daemonRoot,
              config.getTargetDir(),
              settings.merged,
              settings.isTrusted
                ? settings.workspace?.settings?.env
                : undefined,
            );
            if (ownEnvStamp !== undefined && !envReload.envFileReadFailed) {
              workspaceSessionCache.markOwnWorkspaceEnvApplied(
                config.getTargetDir(),
                ownEnvStamp,
              );
            } else {
              workspaceSessionCache.invalidateOwnWorkspaceEnv();
            }
            envChanged =
              envReload.updatedKeys.length > 0 ||
              envReload.removedKeys.length > 0;
            if (envChanged) {
              workspaceSessionCache.invalidateExtensions();
            } else if (!envReload.envFileReadFailed) {
              workspaceSessionCache.recordNoopEnvGenerationAdvance(
                envGenBefore,
                getProcessEnvWriteGeneration(),
              );
            }
          }
        }
        if (envChanged && nonHookSettingsHaveEnvReferences(settings)) {
          forceAuthenticationRefresh = true;
          continue;
        }
        if (forceAuthenticationRefresh || envChanged) {
          await ensureAuthenticated();
        }
      }
      if (providerReloadRevision !== getProviderReloadRevision()) {
        forceAuthenticationRefresh = true;
        continue;
      }
      if (
        !generatedUiStartedEnabled ||
        generatedUiReloadRevision === getGeneratedUiReloadRevision()
      ) {
        break;
      }
      continue;
    }

    const previousModelProviders = settings.merged.modelProviders;
    const previousProviderProtocol = settings.merged.providerProtocol;
    const settingsReloaded =
      settings.reloadScopesFromDiskAtomically?.([
        SettingScope.User,
        SettingScope.Workspace,
      ]) !== false;
    if (!settingsReloaded) {
      if (providerReloadRevision !== configProviderRevision) {
        throw new Error('Unable to reload model-provider settings from disk.');
      }
      debugLogger.warn(
        'Final model-provider settings reload failed; keeping current settings',
      );
    }
    config.reloadModelProvidersConfig?.(
      settings.merged.modelProviders,
      settings.merged.providerProtocol ?? {},
    );
    syncHostBaseUrlLayers();
    config.setFastModel?.(settings.merged.fastModel);
    config.setCompactionModel?.(settings.merged.compactionModel);
    config.setVisionModel?.(settings.merged.visionModel);
    await config.setImageModel(settings.merged.imageModel);
    await config.setVideoModel?.(settings.merged.videoModel);
    if (!deferWorkspaceActivation) {
      const isOwnWorkspace = isDaemonOwnWorkspace(
        daemonRoot,
        config.getTargetDir(),
      );
      const ownEnvStamp = isOwnWorkspace
        ? workspaceSessionCache.computeOwnWorkspaceEnvStamp(
            config.getTargetDir(),
            settings,
          )
        : undefined;
      const envReload = reloadWorkspaceEnvironment(
        daemonRoot,
        config.getTargetDir(),
        settings.merged,
        settings.isTrusted ? settings.workspace?.settings?.env : undefined,
      );
      if (ownEnvStamp !== undefined && !envReload.envFileReadFailed) {
        workspaceSessionCache.markOwnWorkspaceEnvApplied(
          config.getTargetDir(),
          ownEnvStamp,
        );
      } else if (isOwnWorkspace) {
        workspaceSessionCache.invalidateOwnWorkspaceEnv();
      }
      if (
        envReload.updatedKeys.length > 0 ||
        envReload.removedKeys.length > 0
      ) {
        workspaceSessionCache.invalidateExtensions();
      }
      const providerSettingsChanged =
        !isDeepStrictEqual(
          previousModelProviders,
          settings.merged.modelProviders,
        ) ||
        !isDeepStrictEqual(
          previousProviderProtocol,
          settings.merged.providerProtocol,
        );
      if (
        forceAuthenticationRefresh ||
        providerSettingsChanged ||
        envReload.updatedKeys.length > 0 ||
        envReload.removedKeys.length > 0
      ) {
        await ensureAuthenticated();
      }
    }
    if (generatedUiStartedEnabled && settingsReloaded) {
      const enabled = isGeneratedUiSettingEnabled(
        settings.merged.experimental?.generatedUi,
      );
      if (config.getBundledGeneratedUiStatus().enabled !== enabled) {
        // Publish without waiting for unrelated MCP servers to finish discovery.
        const { changed } = await config.applyGeneratedUiSetting(enabled, {
          deferMcpReconcile: true,
        });
        if (changed) await config.getLlmClient().setTools();
        signal?.throwIfAborted();
      }
    }
    if (providerReloadRevision !== getProviderReloadRevision()) {
      forceAuthenticationRefresh = true;
      continue;
    }
    // A concurrent reload cannot update this session until it is published.
    if (
      !generatedUiStartedEnabled ||
      generatedUiReloadRevision === getGeneratedUiReloadRevision()
    ) {
      break;
    }
  }
}

export interface PostConfigSessionSettingsHandle {
  readonly applyModelPreferences: (
    reloadPreferences: (model: LoadedSettings['merged']['model']) => void,
  ) => void;
}

export async function reconcileSessionHooksBeforePublish(params: {
  config: Config;
  settings: LoadedSettings;
  workspaceSessionCache: AcpWorkspaceSessionCache;
  settingsSnapshot: SessionSettingsSnapshotState | undefined;
  currentHooksReloadRevision: number;
  getModelPreferencesReloadRevision: () => number;
}): Promise<PostConfigSessionSettingsHandle> {
  const {
    config,
    settings,
    workspaceSessionCache,
    settingsSnapshot,
    currentHooksReloadRevision,
    getModelPreferencesReloadRevision,
  } = params;
  const workspaceRoot = sessionWorkspaceRoot(config);
  const canReusePostConfigSettings =
    settingsSnapshot !== undefined &&
    canonicalWorkspacePath(workspaceRoot) ===
      canonicalWorkspacePath(settingsSnapshot.settingsLoadDir) &&
    workspaceSessionCache.isSettingsFilesUnchanged(settings, settingsSnapshot);
  const areSettingsFilesStillUnchanged = () =>
    canReusePostConfigSettings &&
    workspaceSessionCache.isSettingsFilesUnchanged(settings, settingsSnapshot);
  let postConfigRequestSettings:
    | {
        settings: LoadedSettings;
        modelPreferencesRevision: number;
        filesValidAtRead: boolean;
        readStamp: string | undefined;
      }
    | undefined;
  const getPostConfigRequestSettings = (): LoadedSettings => {
    const revision = getModelPreferencesReloadRevision();
    const filesValid = areSettingsFilesStillUnchanged();
    const readStampStale =
      postConfigRequestSettings === undefined ||
      postConfigRequestSettings.readStamp === undefined ||
      workspaceSessionCache.getSettingsFilesStamp(
        postConfigRequestSettings.settings,
      ) !== postConfigRequestSettings.readStamp;
    if (
      postConfigRequestSettings === undefined ||
      postConfigRequestSettings.modelPreferencesRevision !== revision ||
      (postConfigRequestSettings.filesValidAtRead && !filesValid) ||
      readStampStale
    ) {
      // Sign before and after the read: a save landing between the read and a
      // post-read stamp must not let stale settings pass as verified.
      const stampBefore = workspaceSessionCache.getSettingsFilesStampForLoad(
        settings,
        workspaceRoot,
      );
      const loaded = loadRequestSettings(workspaceRoot);
      const loadedStamp = workspaceSessionCache.getSettingsFilesStamp(loaded);
      const stampAfter = workspaceSessionCache.getSettingsFilesStampForLoad(
        settings,
        workspaceRoot,
      );
      postConfigRequestSettings = {
        settings: loaded,
        modelPreferencesRevision: revision,
        filesValidAtRead: filesValid,
        readStamp:
          stampBefore !== undefined &&
          stampBefore === stampAfter &&
          loadedStamp !== undefined
            ? loadedStamp
            : undefined,
      };
    }
    return postConfigRequestSettings.settings;
  };
  const hooksUnchanged =
    canReusePostConfigSettings &&
    currentHooksReloadRevision === settingsSnapshot.hooksReloadRevision;
  const desiredDisableAllHooks = settings.merged.disableAllHooks ?? false;
  const hooksAlreadyInitializedWithSameSettings =
    hooksUnchanged &&
    config.getDisableAllHooks?.() === desiredDisableAllHooks &&
    (Boolean(config.getHookSystem?.()) ||
      config.isHookSystemInitializing?.() === true ||
      desiredDisableAllHooks ||
      config.getBareMode?.() === true ||
      config.isSafeMode?.() === true ||
      config.getShellExecutionSandbox?.() !== undefined);
  if (!hooksAlreadyInitializedWithSameSettings) {
    await applyHooksReload(
      config,
      hooksUnchanged && !hookSettingsHaveEnvReferences(settings)
        ? settings
        : getPostConfigRequestSettings(),
    );
  }
  return {
    applyModelPreferences: (reloadPreferences) => {
      if (!config.usesWorkspaceModelPreferences?.()) {
        return;
      }
      // Recheck the file stamp after the awaited hook reload: a direct save can
      // precede any reload revision increment.
      const modelSettings =
        settingsSnapshot !== undefined &&
        areSettingsFilesStillUnchanged() &&
        getModelPreferencesReloadRevision() ===
          settingsSnapshot.modelPreferencesReloadRevision
          ? settings
          : getPostConfigRequestSettings();
      reloadPreferences(modelSettings.merged.model);
    },
  };
}
