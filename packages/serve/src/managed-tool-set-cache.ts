/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { FileDiscoveryService } from '@qwen-code/qwen-code-core/services/fileDiscoveryService.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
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
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';
import {
  ALL_MANAGED_TOOL_NAMES,
  LazyManagedToolMap,
  loadManagedToolFactory,
  MANAGED_WORKER_MODEL,
  ManagedWorkerToolConfig,
  RESIDENT_MANAGED_TOOL_NAMES,
  SHELL_CAPABLE_MANAGED_TOOL_NAMES,
} from './managed-worker-tool-config.js';

export { RESIDENT_MANAGED_TOOL_NAMES } from './managed-worker-tool-config.js';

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

/**
 * Restricts a `ManagedToolSet` (both `tools` map and async `resolveTool`) to a
 * single admitted tool name without eagerly loading or instantiating others.
 */
export function pickManagedToolSet(
  toolSet: ManagedToolSet,
  toolName: string,
): ManagedToolSet {
  const pickedTools = pickManagedToolMap(toolSet.tools, toolName);
  const baseResolve = toolSet.resolveTool;
  return {
    ...toolSet,
    tools: pickedTools,
    resolveTool: baseResolve
      ? async (name) =>
          name === toolName && pickedTools.has(name)
            ? baseResolve(name)
            : undefined
      : undefined,
  };
}

/**
 * Restricts a `ManagedToolSet` (both `tools` map and async `resolveTool`) to
 * the resident file-only subset without loading non-resident tools.
 */
export function restrictManagedToolSetToResident(
  toolSet: ManagedToolSet,
): ManagedToolSet {
  const restrictedTools = restrictManagedToolMapToResident(toolSet.tools);
  const baseResolve = toolSet.resolveTool;
  return {
    ...toolSet,
    tools: restrictedTools,
    resolveTool: baseResolve
      ? async (name) =>
          RESIDENT_MANAGED_TOOL_NAME_SET.has(name) && restrictedTools.has(name)
            ? baseResolve(name)
            : undefined
      : undefined,
  };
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
 * Caches per-session managed worker `Config` instances and dynamically loads
 * and instantiates each admitted tool only on first use. Callers must still
 * verify the live session directory before consulting the cache; a changed
 * `directory`, `workspaceRoot`, or `resident` flag automatically evicts the
 * stale entry and rebuilds it.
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
    const allowedSet = new Set(allowedNames);

    // `tools.has`/`keys`/`size` expose the admitted tool names synchronously,
    // while `tools.get()` only returns tools already materialized by
    // `resolveTool()` — callers must use `resolveTool()` to load a tool on
    // first invocation rather than assuming `get()` is eager.
    const tools = new LazyManagedToolMap(allowedNames, (toolName) =>
      instantiatedTools.get(toolName),
    );

    const resolveTool = async (
      toolName: string,
    ): Promise<AnyDeclarativeTool | undefined> => {
      if (!allowedSet.has(toolName)) return undefined;
      const cached = instantiatedTools.get(toolName);
      if (cached !== undefined) return cached;
      const factory = await loadManagedToolFactory(toolName);
      if (factory === undefined) return undefined;
      const again = instantiatedTools.get(toolName);
      if (again !== undefined) return again;
      const created = sessionIdContext.run(sessionId, () =>
        factory(config, directory),
      );
      instantiatedTools.set(toolName, created);
      return created;
    };

    const admittedRoots = config.getWorkspaceContext().getDirectories();
    const projectDir = config.storage.getProjectDir();
    const toolSet: ManagedToolSet = {
      sessionId,
      sessionRegistrationKeys: [sessionId],
      directory,
      workspaceRoot,
      projectDir,
      sessionModel: {
        model: MANAGED_WORKER_MODEL,
        identity: MANAGED_WORKER_MODEL,
      },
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
      resolveTool,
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
