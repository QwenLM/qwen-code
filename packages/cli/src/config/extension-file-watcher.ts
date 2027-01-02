/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeFileWatcher } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { watch as watchFs, type FSWatcher } from 'chokidar';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getExtensionContextFileNames } from '@qwen-code/qwen-code-core/extension/context-files.js';
import type { ExtensionMutationEvent } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { getWorkspaceExtensionsManifestPath } from '@qwen-code/qwen-code-core/extension/workspace-extension-manifest.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { ExtensionRefreshState } from './extension-refresh-state.js';
import { bootstrapWatchFilter } from './path-comparison.js';

const debugLogger = createDebugLogger('EXTENSION_FILE_WATCHER');

const TOP_LEVEL_FILES = new Set(['extension-enablement.json']);

const EXTENSION_FILES = new Set([
  'qwen-extension.json',
  '.qwen-extension-install.json',
]);

// Keep these sets in sync with extension directory conventions. New runtime
// directories must be classified here as either content-auto-refreshable or
// package-stale.
const AUTO_REFRESH_DIRS = new Set([
  'commands',
  'skills',
  'agents',
  'workflows',
]);
const STALE_DIRS = new Set(['hooks']);

type WatchEvent = 'add' | 'addDir' | 'change' | 'unlink' | 'unlinkDir';
type RefreshAction = 'auto' | 'stale';

export class ExtensionFileWatcher {
  private watcher?: FSWatcher;
  private bootstrapWatcher?: FSWatcher;
  private mutationListenerDisposer?: () => void;
  private mutationSuppressionEnds = new Map<number, () => void>();
  private staleFiles = new Set<string>();
  private watching = false;
  private watchGeneration = 0;
  private readonly storeStatePath: string;
  private readonly workspaceManifestPath?: string;
  private generationPoller?: ReturnType<typeof setInterval>;
  private initialGenerationRead = false;
  private observedStoreGeneration?: number;

  constructor(
    private readonly config: Config,
    private readonly extensionsDir = Storage.getUserExtensionsDir(),
    private readonly refreshState = new ExtensionRefreshState(),
    storeStatePath?: string,
  ) {
    this.storeStatePath =
      storeStatePath ??
      path.join(
        path.dirname(this.extensionsDir),
        'extension-store',
        'state.json',
      );
    const workspaceDir = this.config.getTargetDir?.();
    if (workspaceDir) {
      this.workspaceManifestPath = path.resolve(
        getWorkspaceExtensionsManifestPath(workspaceDir),
      );
    }
    this.observedStoreGeneration = this.readStoreGeneration();
    this.initialGenerationRead = this.observedStoreGeneration !== undefined;
  }

  startWatching(): void {
    this.stopWatching();
    this.watching = true;
    const generation = ++this.watchGeneration;
    this.subscribeExtensionManagerMutations();
    this.staleFiles = this.getStaleFiles();
    const roots = this.getWatchRoots();

    if (roots.length > 0) {
      this.watcher = watchFs(roots, {
        ignoreInitial: true,
        followSymlinks: false,
        awaitWriteFinish: {
          stabilityThreshold: 200,
          pollInterval: 50,
        },
        ignored: (filePath: string) => this.isIgnored(filePath),
      })
        .on('all', (event: string, changedPath: string) => {
          if (generation !== this.watchGeneration) return;
          const resolvedPath = path.resolve(changedPath);
          const action = this.getRefreshAction(
            event as WatchEvent,
            resolvedPath,
          );
          let marked = false;
          if (action === 'auto') {
            marked = this.refreshState.markExtensionContentChanged(
              'extension content files changed',
            );
          } else if (action === 'stale') {
            marked = this.refreshState.markExtensionsChanged(
              'extension files changed',
            );
          }
          debugLogger.debug('Extension file event classified', {
            event,
            path: resolvedPath,
            action,
            marked,
          });
        })
        .on('error', (error: unknown) => {
          debugLogger.warn('Extension file watcher error:', error);
        });
    }

    if (!fs.existsSync(this.extensionsDir)) {
      this.watchExtensionsParent();
    }
    this.startGenerationPolling();
  }

  stopWatching(): void {
    const watcher = this.watcher;
    const bootstrapWatcher = this.bootstrapWatcher;
    this.watcher = undefined;
    this.bootstrapWatcher = undefined;
    this.watching = false;
    this.watchGeneration++;
    if (this.generationPoller) clearInterval(this.generationPoller);
    this.generationPoller = undefined;
    this.mutationListenerDisposer?.();
    this.mutationListenerDisposer = undefined;
    this.endPendingMutationSuppressions();
    closeFileWatcher(watcher).catch((error: unknown) => {
      debugLogger.warn('Extension file watcher close error:', error);
    });
    closeFileWatcher(bootstrapWatcher).catch((error: unknown) => {
      debugLogger.warn('Extension bootstrap watcher close error:', error);
    });
  }

  restartWatching(): void {
    this.startWatching();
  }

  private getWatchRoots(): string[] {
    const roots = new Set<string>();
    if (fs.existsSync(this.extensionsDir)) {
      roots.add(this.extensionsDir);
    }
    roots.add(this.storeStatePath);
    if (this.workspaceManifestPath) {
      roots.add(this.workspaceManifestPath);
    }
    for (const extension of this.config.getActiveExtensions()) {
      if (extension.installMetadata?.type === 'link') {
        const rawSource = extension.installMetadata.source;
        const source = rawSource ? path.resolve(rawSource) : undefined;
        if (source && fs.existsSync(source)) {
          roots.add(source);
        }
      }
    }
    return [...roots];
  }

  private getStaleFiles(): Set<string> {
    const files = new Set<string>();
    for (const extension of this.config.getActiveExtensions()) {
      for (const filePath of extension.contextFiles) {
        files.add(path.resolve(filePath));
      }
      for (const name of getExtensionContextFileNames(extension)) {
        files.add(path.resolve(extension.path, name));
      }
      this.addManifestFileReference(
        files,
        extension.path,
        extension.config.hooks,
      );
      this.addManifestFileReference(
        files,
        extension.path,
        extension.config.lspServers,
      );
    }
    return files;
  }

  private addManifestFileReference(
    files: Set<string>,
    extensionPath: string,
    value: unknown,
  ): void {
    if (typeof value !== 'string') return;
    files.add(
      path.isAbsolute(value)
        ? path.resolve(value)
        : path.resolve(extensionPath, value),
    );
  }

  private watchExtensionsParent(): void {
    this.closeBootstrapWatcher();
    const parentDir = path.dirname(this.extensionsDir);
    const dirBasename = path.basename(this.extensionsDir);
    const generation = this.watchGeneration;
    this.bootstrapWatcher = watchFs(parentDir, {
      ignoreInitial: true,
      followSymlinks: false,
      depth: 0,
      ignored: bootstrapWatchFilter(parentDir, dirBasename),
    })
      .on('all', (_event: string, changedPath: string) => {
        if (generation !== this.watchGeneration) return;
        if (path.basename(changedPath) !== dirBasename) return;
        if (!fs.existsSync(this.extensionsDir)) return;
        this.refreshState.markExtensionsChanged('extension directory created');
        queueMicrotask(() => {
          if (this.watching) {
            this.restartWatching();
          }
        });
      })
      .on('error', (error: unknown) => {
        debugLogger.warn('Extension bootstrap watcher error:', error);
      });
  }

  private getRefreshAction(
    event: WatchEvent,
    changedPath: string,
  ): RefreshAction | false {
    if (changedPath === path.resolve(this.storeStatePath)) {
      const generation = this.readStoreGeneration();
      if (generation !== undefined) {
        this.markStoreGenerationChanged(generation, true);
      } else {
        this.refreshState.markExtensionsChanged(
          'extension store generation changed',
        );
      }
      return false;
    }
    if (
      this.workspaceManifestPath &&
      changedPath === this.workspaceManifestPath
    ) {
      return 'stale';
    }
    if (this.staleFiles.has(changedPath)) {
      return 'stale';
    }
    if (changedPath === path.resolve(this.extensionsDir)) {
      if (event === 'unlinkDir') {
        this.watchExtensionsParent();
        return 'stale';
      }
      return false;
    }
    if (isSubpath(this.extensionsDir, changedPath)) {
      return this.getUserExtensionRefreshAction(event, changedPath);
    }
    return this.getLinkedExtensionRefreshAction(changedPath);
  }

  private getUserExtensionRefreshAction(
    event: WatchEvent,
    changedPath: string,
  ): RefreshAction | false {
    const relative = path.relative(this.extensionsDir, changedPath);
    const parts = relative.split(path.sep).filter(Boolean);
    if (parts.length === 1) {
      if (TOP_LEVEL_FILES.has(parts[0])) return 'stale';
      if (event === 'addDir' || event === 'unlinkDir') return 'stale';
      return false;
    }
    if (
      !fs.existsSync(
        path.join(this.extensionsDir, parts[0], 'qwen-extension.json'),
      )
    ) {
      return 'stale';
    }
    const runtimePath = parts.slice(1);
    return this.getRuntimePathRefreshAction(runtimePath);
  }

  private getLinkedExtensionRefreshAction(
    changedPath: string,
  ): RefreshAction | false {
    for (const extension of this.config.getActiveExtensions()) {
      if (extension.installMetadata?.type !== 'link') continue;
      const rawSource = extension.installMetadata.source;
      const source = rawSource ? path.resolve(rawSource) : undefined;
      if (!source || !isSubpath(source, changedPath)) continue;
      const relative = path.relative(source, changedPath);
      const parts = relative.split(path.sep).filter(Boolean);
      return parts.length === 0
        ? 'stale'
        : this.getRuntimePathRefreshAction(parts);
    }
    return false;
  }

  private getRuntimePathRefreshAction(parts: string[]): RefreshAction | false {
    if (EXTENSION_FILES.has(parts[0]) || STALE_DIRS.has(parts[0])) {
      return 'stale';
    }
    if (AUTO_REFRESH_DIRS.has(parts[0])) {
      return 'auto';
    }
    return false;
  }

  private isIgnored(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/');
    const searchablePath = `/${normalized}/`;
    if (
      searchablePath.includes('/node_modules/') ||
      searchablePath.includes('/.git/')
    ) {
      return true;
    }
    const basename = normalized.split('/').pop() ?? '';
    return (
      basename === '.DS_Store' ||
      basename.endsWith('~') ||
      basename.endsWith('.swp') ||
      basename.endsWith('.tmp')
    );
  }

  private subscribeExtensionManagerMutations(): void {
    const manager = this.config.getExtensionManager();
    this.mutationListenerDisposer = manager.addMutationListener(
      (event: ExtensionMutationEvent) => {
        if (event.phase === 'start') {
          this.mutationSuppressionEnds.set(
            event.id,
            this.refreshState.beginSuppression(() =>
              this.restartAfterMutation(),
            ),
          );
          return;
        }
        const endSuppression = this.mutationSuppressionEnds.get(event.id);
        if (!endSuppression) {
          return;
        }
        this.mutationSuppressionEnds.delete(event.id);
        endSuppression();
      },
    );
  }

  private endPendingMutationSuppressions(): void {
    const endSuppressions = [...this.mutationSuppressionEnds.values()];
    this.mutationSuppressionEnds.clear();
    for (const endSuppression of endSuppressions) {
      endSuppression();
    }
  }

  private restartAfterMutation(): void {
    if (this.watching) {
      this.restartWatching();
    }
  }

  private closeBootstrapWatcher(): void {
    const bootstrapWatcher = this.bootstrapWatcher;
    this.bootstrapWatcher = undefined;
    closeFileWatcher(bootstrapWatcher).catch((error: unknown) => {
      debugLogger.warn('Extension bootstrap watcher close error:', error);
    });
  }

  private startGenerationPolling(): void {
    if (this.generationPoller) clearInterval(this.generationPoller);
    if (this.initialGenerationRead) {
      this.initialGenerationRead = false;
    } else {
      this.pollStoreGeneration();
    }
    this.generationPoller = setInterval(
      () => this.pollStoreGeneration(),
      30_000,
    );
    this.generationPoller.unref?.();
  }

  private pollStoreGeneration(): void {
    const generation = this.readStoreGeneration();
    if (generation === undefined) return;
    this.markStoreGenerationChanged(generation);
  }

  private markStoreGenerationChanged(generation: number, force = false): void {
    const previous = this.observedStoreGeneration;
    // First observed generation — establish baseline without firing a change
    // notification. On a fresh install, state.json doesn't exist yet so the
    // baseline is undefined; the store then writes generation:0 and the next
    // poll sees undefined→0. That transition is baseline establishment, not
    // a real extension change (see #7029).
    if (previous === undefined) {
      this.observedStoreGeneration = generation;
      return;
    }
    if (!force && previous === generation) return;
    if (this.refreshState.isSuppressed()) return;
    const marked = this.refreshState.markExtensionsChanged(
      'extension store generation changed',
    );
    if (marked || this.refreshState.needsExtensionRefresh()) {
      this.observedStoreGeneration = generation;
    }
  }

  private readStoreGeneration(): number | undefined {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.storeStatePath, 'utf8'),
      ) as { generation?: unknown };
      return typeof parsed.generation === 'number'
        ? parsed.generation
        : undefined;
    } catch {
      return undefined;
    }
  }
}
