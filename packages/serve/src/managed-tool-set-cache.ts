/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { FileDiscoveryService } from '@qwen-code/qwen-code-core/services/fileDiscoveryService.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { RecordArtifactTool } from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import { TodoWriteTool } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { WebFetchTool } from '@qwen-code/qwen-code-core/tools/web-fetch.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import {
  registerSessionProjectDir,
  sessionIdContext,
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  isPathWithinRoot,
  resolveWorkspacePath,
} from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { ManagedAutomationGateTool } from './managed-automation-gate-tool.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';
import { ManagedWorkerToolConfig } from './managed-runtime-toolset.js';

type ManagedToolFactory = (
  config: Config,
  directory: string,
) => AnyDeclarativeTool;

const MANAGED_TOOL_FACTORIES: ReadonlyMap<string, ManagedToolFactory> = new Map<
  string,
  ManagedToolFactory
>([
  [ReadFileTool.Name, (config) => new ReadFileTool(config)],
  [WriteFileTool.Name, (config) => new WriteFileTool(config)],
  [EditTool.Name, (config) => new EditTool(config)],
  [WebFetchTool.Name, (config) => new WebFetchTool(config, 'managed')],
  [
    GlobTool.Name,
    (config, directory) =>
      new GlobTool(config, {
        containmentRoot: directory,
        executionTimeoutMs: 5_000,
      }),
  ],
  [ShellTool.Name, (config) => new ShellTool(config)],
  [TodoWriteTool.Name, (config) => new TodoWriteTool(config)],
  [RecordArtifactTool.Name, (config) => new RecordArtifactTool(config)],
  [
    ManagedAutomationGateTool.Name,
    (config) => new ManagedAutomationGateTool(config),
  ],
]);

const ALL_MANAGED_TOOL_NAMES: readonly string[] = [
  ...MANAGED_TOOL_FACTORIES.keys(),
];

const SHELL_CAPABLE_MANAGED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ShellTool.Name,
  ManagedAutomationGateTool.Name,
]);

export const RESIDENT_MANAGED_TOOL_NAMES: readonly string[] = [
  ReadFileTool.Name,
  WriteFileTool.Name,
  EditTool.Name,
];

const RESIDENT_MANAGED_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  RESIDENT_MANAGED_TOOL_NAMES,
);

const DEFAULT_MAX_CACHED_TOOL_SETS = 64;

export interface ManagedToolSetCacheKey {
  readonly sessionId: string;
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly resident: boolean;
  readonly disableShell?: boolean;
}

export interface ManagedToolSetCacheOptions {
  readonly maxEntries?: number;
  readonly onEvict?: (sessionId: string) => void;
}

/**
 * Builds an `onEvict` callback that prunes evicted cache keys from a
 * per-session tracking map and drops empty session sets so shadowed tracking
 * maps stay bounded by the cache's `maxEntries`.
 */
export function createAssetKeyPruner(
  trackedBySession: Map<string, Set<string>>,
): (evictedKey: string) => void {
  return (evictedKey) => {
    for (const [sid, keys] of trackedBySession) {
      if (keys.delete(evictedKey) && keys.size === 0) {
        trackedBySession.delete(sid);
      }
    }
  };
}

class LazyManagedToolMap implements ReadonlyMap<string, AnyDeclarativeTool> {
  private readonly allowedSet: ReadonlySet<string>;

  constructor(
    private readonly allowedNames: readonly string[],
    private readonly resolveTool: (
      toolName: string,
    ) => AnyDeclarativeTool | undefined,
  ) {
    this.allowedSet = new Set(allowedNames);
  }

  get size(): number {
    return this.allowedNames.length;
  }

  has(key: string): boolean {
    return this.allowedSet.has(key);
  }

  get(key: string): AnyDeclarativeTool | undefined {
    if (!this.allowedSet.has(key)) return undefined;
    return this.resolveTool(key);
  }

  keys(): MapIterator<string> {
    return this.allowedNames.values();
  }

  *values(): MapIterator<AnyDeclarativeTool> {
    for (const name of this.allowedNames) {
      const tool = this.resolveTool(name);
      if (tool !== undefined) yield tool;
    }
  }

  *entries(): MapIterator<[string, AnyDeclarativeTool]> {
    for (const name of this.allowedNames) {
      const tool = this.resolveTool(name);
      if (tool !== undefined) yield [name, tool];
    }
  }

  [Symbol.iterator](): MapIterator<[string, AnyDeclarativeTool]> {
    return this.entries();
  }

  forEach(
    callbackfn: (
      value: AnyDeclarativeTool,
      key: string,
      map: ReadonlyMap<string, AnyDeclarativeTool>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }
}

/**
 * Returns a lazy map view containing only `toolName` when admitted by `tools`,
 * avoiding eager instantiation of every other tool in `tools`.
 */
export function pickManagedToolMap(
  tools: ReadonlyMap<string, AnyDeclarativeTool>,
  toolName: string,
): ReadonlyMap<string, AnyDeclarativeTool> {
  const names = tools.has(toolName) ? [toolName] : [];
  return new LazyManagedToolMap(names, (name) => tools.get(name));
}

/**
 * Restricts a tool map to the resident file-only subset without eagerly
 * instantiating tools that are not called.
 */
export function restrictManagedToolMapToResident(
  tools: ReadonlyMap<string, AnyDeclarativeTool>,
): ReadonlyMap<string, AnyDeclarativeTool> {
  const allowed: string[] = [];
  for (const name of tools.keys()) {
    if (RESIDENT_MANAGED_TOOL_NAME_SET.has(name)) {
      allowed.push(name);
    }
  }
  if (allowed.length === tools.size) {
    return tools;
  }
  return new LazyManagedToolMap(allowed, (name) => tools.get(name));
}

interface CachedToolSetEntry {
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly resident: boolean;
  readonly disableShell: boolean;
  readonly instantiatedTools: Map<string, AnyDeclarativeTool>;
  readonly toolSet: ManagedToolSet;
}

/**
 * Caches per-session managed worker `Config` instances and lazily instantiates
 * each admitted tool on first use. Callers must still verify the live session
 * directory before consulting the cache; a changed `directory`, `workspaceRoot`,
 * or `resident` flag automatically evicts the stale entry and rebuilds it.
 */
export class ManagedToolSetCache {
  private readonly maxEntries: number;
  private readonly onEvict?: (sessionId: string) => void;
  private readonly entries = new Map<string, CachedToolSetEntry>();

  constructor(options?: ManagedToolSetCacheOptions) {
    const maxEntries = options?.maxEntries ?? DEFAULT_MAX_CACHED_TOOL_SETS;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer.');
    }
    this.maxEntries = maxEntries;
    this.onEvict = options?.onEvict;
  }

  get size(): number {
    return this.entries.size;
  }

  getInstantiatedToolNames(sessionId: string): readonly string[] {
    const entry = this.entries.get(sessionId);
    return entry ? [...entry.instantiatedTools.keys()] : [];
  }

  getOrCreate(key: ManagedToolSetCacheKey): ManagedToolSet {
    const disableShell = key.disableShell === true;
    const existing = this.entries.get(key.sessionId);
    if (existing) {
      if (
        existing.directory === key.directory &&
        existing.workspaceRoot === key.workspaceRoot &&
        existing.resident === key.resident &&
        existing.disableShell === disableShell
      ) {
        this.entries.delete(key.sessionId);
        this.entries.set(key.sessionId, existing);
        return existing.toolSet;
      }
      this.dropEntry(key.sessionId);
    }

    const entry = this.buildEntry(key);
    this.entries.set(key.sessionId, entry);
    if (this.entries.size > this.maxEntries) {
      const oldestSessionId = this.entries.keys().next().value;
      if (oldestSessionId !== undefined) {
        this.dropEntry(oldestSessionId);
      }
    }
    return entry.toolSet;
  }

  evict(sessionId: string): boolean {
    return this.dropEntry(sessionId);
  }

  clear(): void {
    for (const sessionId of [...this.entries.keys()]) {
      this.dropEntry(sessionId);
    }
  }

  private dropEntry(sessionId: string): boolean {
    const removed = this.entries.delete(sessionId);
    if (removed) {
      unregisterSessionProjectDir(sessionId);
      unregisterSessionModel(sessionId);
      this.onEvict?.(sessionId);
    }
    return removed;
  }

  private buildEntry(key: ManagedToolSetCacheKey): CachedToolSetEntry {
    const { sessionId, directory, workspaceRoot, resident } = key;
    const config = sessionIdContext.run(sessionId, () => {
      const built = new ManagedWorkerToolConfig(
        directory,
        sessionId,
        workspaceRoot,
      ) as unknown as Config;
      // Managed workers run no agent loop, commit-attribution consumer, or
      // in-worker file-read cache; neutralize these mutators on cached worker
      // Configs so repeated todo_write / write_file / edit calls across turns
      // do not retain unbounded per-prompt or per-file state. The todo
      // mutators are already no-ops on ManagedWorkerToolConfig.
      built.getCommitAttributionService().recordEdit = () => {};
      built.getFileReadCache().recordWrite = (absPath, stats) => ({
        inodeKey: `${stats.dev}:${stats.ino}`,
        realPath: absPath,
        mtimeMs: stats.mtimeMs,
        sizeBytes: stats.size,
        lastReadWasFull: false,
        lastReadCacheable: false,
        readBaselineNeedsRefresh: false,
        readResidentInHistory: false,
        lastReadRangeResident: false,
      });
      // Ignore parsers load .qwenignore/.gitignore rules lazily and cache them
      // for the life of FileDiscoveryService; create a fresh service on each
      // tool lookup so mid-session rule edits or deletions apply immediately.
      built.getFileService = () =>
        new FileDiscoveryService(built.getTargetDir());
      registerSessionProjectDir(sessionId, built.storage.getProjectDir());
      return built;
    });

    const disableShell = key.disableShell === true;
    const instantiatedTools = new Map<string, AnyDeclarativeTool>();
    const allowedNames = resident
      ? RESIDENT_MANAGED_TOOL_NAMES
      : disableShell
        ? ALL_MANAGED_TOOL_NAMES.filter(
            (name) => !SHELL_CAPABLE_MANAGED_TOOL_NAMES.has(name),
          )
        : ALL_MANAGED_TOOL_NAMES;

    const tools = new LazyManagedToolMap(allowedNames, (toolName) => {
      const cached = instantiatedTools.get(toolName);
      if (cached !== undefined) return cached;
      const factory = MANAGED_TOOL_FACTORIES.get(toolName);
      if (factory === undefined) return undefined;
      const created = sessionIdContext.run(sessionId, () =>
        factory(config, directory),
      );
      instantiatedTools.set(toolName, created);
      return created;
    });

    const admittedRoots = config.getWorkspaceContext().getDirectories();
    const projectDir = config.storage.getProjectDir();
    const toolSet: ManagedToolSet = {
      sessionId,
      sessionRegistrationKeys: [sessionId],
      directory,
      workspaceRoot,
      projectDir,
      // Resolve live rather than via WorkspaceContext.isPathWithinWorkspace(),
      // whose resolvedPathCache would stay stale if a directory is replaced by
      // an out-of-workspace symlink between calls in the same cached session.
      admitsDirectory: (candidate) => {
        try {
          const resolved = resolveWorkspacePath(candidate);
          return admittedRoots.some((root) => isPathWithinRoot(resolved, root));
        } catch {
          return false;
        }
      },
      tools,
    };

    return {
      directory,
      workspaceRoot,
      resident,
      disableShell,
      instantiatedTools,
      toolSet,
    };
  }
}
