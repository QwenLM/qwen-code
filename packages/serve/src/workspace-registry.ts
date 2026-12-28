/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  getProjectKey,
  isSubpath,
  realpathNearestExisting,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import type { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import type { WorkspaceRuntimeCoordinator } from './workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';

export interface WorkspaceRuntimeEnvMetadata {
  readonly mode: 'parent-process' | 'runtime-overlay';
  readonly overlayKeys: readonly string[];
  readonly effectiveEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly workflowsEnabledBySettings?: boolean;
  readonly envFilePaths?: readonly string[];
  readonly envFileReadFailed?: boolean;
  readonly envFileReadFailures?: ReadonlyArray<{
    readonly path: string;
    readonly error: string;
  }>;
  readonly fallbackReason?: string;
}

export interface WorkspaceRuntime {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly sessionRuntimeBaseDir: string;
  /** Optional presentation-only name. Workspace identity remains id/cwd. */
  displayName?: string;
  readonly primary: boolean;
  readonly trusted: boolean;
  /** The runtime bridge has a cross-workspace session reference handler. */
  readonly crossWorkspaceSessionReferences?: boolean;
  /** Managed scratch trust is granted by daemon-owned path provenance. */
  readonly provenance?: WorkspaceRuntimeProvenance;
  /** Whether this runtime may be removed without restarting the daemon. */
  readonly removable?: boolean;
  /**
   * Membership in the daemon startup set: always the primary (including the
   * implicit cwd primary), plus every `--workspace` secondary.
   */
  readonly startup?: boolean;
  /** Persistent registration ids that restore this runtime on daemon startup. */
  registrationIds?: string[];
  readonly env: WorkspaceRuntimeEnvMetadata;
  readonly bridge: AcpSessionBridge;
  readonly workspaceService: DaemonWorkspaceService;
  readonly routeFileSystemFactory: WorkspaceFileSystemFactory;
  readonly clientMcpSenderRegistry: ClientMcpSenderRegistry;
  readonly generationGuard?: WorkspaceGenerationGuard;
  readonly trustMaterialization?: string;
  /**
   * Resolves once startup background branch-worktree preparation recovery has
   * settled for this workspace generation. Branch/worktree operations await
   * this barrier before creating, restoring, or sweeping worktrees.
   */
  waitForBranchWorktreeRecovery?: () => Promise<void>;
  runtimeCoordinator?: WorkspaceRuntimeCoordinator;
}

export type WorkspaceEntryState =
  | 'active'
  | 'draining'
  | 'transitioning'
  | 'blocked'
  | 'removed';

export class WorkspaceGenerationClosedError extends Error {
  readonly code = 'workspace_generation_closed';

  constructor(message = 'Workspace runtime generation is no longer active.') {
    super(message);
    this.name = 'WorkspaceGenerationClosedError';
  }
}

export class WorkspaceMemoryPathCollisionError extends Error {
  constructor() {
    super(
      'Workspace path encodes to the same project memory directory as another registered workspace. Configure a separate runtimeOutputDir or use a different workspace path.',
    );
    this.name = 'WorkspaceMemoryPathCollisionError';
  }
}

function workspaceMemoryBase(runtime: WorkspaceRuntime): string {
  return getMemoryBaseDir(
    runtime.sessionRuntimeBaseDir,
    runtime.env.effectiveEnv ??
      (runtime.env.mode === 'parent-process' ? undefined : {}),
    runtime.workspaceCwd,
  );
}

function sameRuntimeDirectory(left: string, right: string): boolean {
  const leftPath = realpathNearestExisting(left);
  const rightPath = realpathNearestExisting(right);
  return (
    path.relative(leftPath, rightPath) === '' ||
    (process.platform === 'darwin' &&
      leftPath.toLowerCase() === rightPath.toLowerCase())
  );
}

function workspaceMemoryKey(workspaceCwd: string): string {
  // Must mirror the project-memory directory name (see `getProjectKey`). The
  // key is case-sensitive except on win32, so two spellings of one directory
  // on a case-insensitive macOS volume register as separate workspaces with
  // separate memory roots. Folding case here would not make their hashes
  // match, and folding it into the key itself would orphan every directory
  // this version writes.
  return getProjectKey(workspaceCwd);
}

export interface WorkspaceGenerationGuard {
  readonly id?: string;
  readonly closed: boolean;
  assertOpen(): void;
  close(): void;
  onClose?(listener: () => void): () => void;
}

export function createWorkspaceGenerationGuard(): WorkspaceGenerationGuard {
  let closed = false;
  const listeners = new Set<() => void>();
  return {
    id: randomUUID(),
    get closed() {
      return closed;
    },
    assertOpen() {
      if (closed) throw new WorkspaceGenerationClosedError();
    },
    close() {
      if (closed) return;
      closed = true;
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Guard listeners must not interrupt workspace teardown.
        }
      }
      listeners.clear();
    },
    onClose(listener) {
      if (closed) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface WorkspaceRuntimeGeneration {
  readonly generationId: number;
  readonly policyRevision: string;
  readonly runtime: WorkspaceRuntime;
  readonly guard: WorkspaceGenerationGuard;
}

export interface WorkspaceEntry {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  displayName?: string;
  readonly primary: boolean;
  readonly removable: boolean;
  readonly startup?: boolean;
  readonly internal: boolean;
  registrationIds: readonly string[];
  lastGenerationId: number;
  state: WorkspaceEntryState;
  current?: WorkspaceRuntimeGeneration;
  configuredRevision: string;
  appliedRevision: string | null;
  applyError?: string;
}

export type WorkspaceSessionOwnerResolution =
  | { readonly kind: 'found'; readonly runtime: WorkspaceRuntime }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'ambiguous';
      readonly runtimes: readonly WorkspaceRuntime[];
    };

export type WorkspaceSessionLifecycleEvent =
  | {
      readonly type: 'registered';
      readonly sessionId: string;
      readonly workspaceCwd: string;
    }
  | {
      readonly type: 'removed';
      readonly sessionId: string;
      readonly workspaceCwd: string;
    };

export interface WorkspaceSessionOwnerIndex {
  register(sessionId: string, workspaceCwd: string): void;
  remove(sessionId: string, workspaceCwd?: string): void;
  getWorkspaceCwds(sessionId: string): readonly string[];
  markWorkspaceUnavailable(workspaceCwd: string): void;
  markWorkspaceAvailable(workspaceCwd: string): void;
  isWorkspaceUnavailable(workspaceCwd: string): boolean;
  removeWorkspace(workspaceCwd: string): void;
  handleBridgeSessionLifecycle(event: WorkspaceSessionLifecycleEvent): void;
}

export function resolveSessionAccess(
  registry: WorkspaceRegistry | undefined,
  source: string,
  directory: string,
): { root: string; generation?: string } | undefined {
  const caller = registry?.getByWorkspaceCwd(source);
  if (!registry || !caller?.trusted || caller.generationGuard?.closed) return;
  const owner = registry
    .listAllEntries()
    .filter((entry) => isSubpath(entry.workspaceCwd, directory))
    .sort((a, b) => b.workspaceCwd.length - a.workspaceCwd.length)[0];
  if (!owner) return { root: directory };
  const guard = owner.current?.guard;
  if (
    owner.internal ||
    owner.state !== 'active' ||
    !owner.current?.runtime.trusted ||
    !guard?.id ||
    guard.closed
  )
    return;
  return { root: owner.workspaceCwd, generation: guard.id };
}

export interface WorkspaceRegistry {
  readonly primary: WorkspaceRuntime;
  readonly primaryEntry: WorkspaceEntry;
  /** Monotonic counter incremented on every workspace registration, state, or metadata mutation. */
  readonly revision?: number;
  list(): readonly WorkspaceRuntime[];
  listEntries(): readonly WorkspaceEntry[];
  listAll(): readonly WorkspaceRuntime[];
  listAllEntries(): readonly WorkspaceEntry[];
  getEntryByWorkspaceCwd(workspaceCwd: string): WorkspaceEntry | undefined;
  getEntryByWorkspaceId(workspaceId: string): WorkspaceEntry | undefined;
  getManagedEntryByWorkspaceCwd(
    workspaceCwd: string,
  ): WorkspaceEntry | undefined;
  getManagedEntryByWorkspaceId(workspaceId: string): WorkspaceEntry | undefined;
  beginReplacement(entry: WorkspaceEntry, configuredRevision: string): boolean;
  activateReplacement(
    entry: WorkspaceEntry,
    runtime: WorkspaceRuntime,
    policyRevision: string,
  ): WorkspaceRuntimeGeneration;
  advancePolicyRevision(entry: WorkspaceEntry, policyRevision: string): void;
  blockReplacement(entry: WorkspaceEntry, error: string): void;
  getByWorkspaceCwd(workspaceCwd: string): WorkspaceRuntime | undefined;
  getByWorkspaceId(workspaceId: string): WorkspaceRuntime | undefined;
  resolveWorkspaceCwd(
    workspaceCwd: string | undefined,
  ): WorkspaceRuntime | undefined;
  resolveLiveSessionOwner(sessionId: string): WorkspaceSessionOwnerResolution;
  add(runtime: WorkspaceRuntime): void;
  listManaged(): readonly WorkspaceRuntime[];
  getManagedByWorkspaceCwd(workspaceCwd: string): WorkspaceRuntime | undefined;
  getManagedByWorkspaceId(workspaceId: string): WorkspaceRuntime | undefined;
  syncRuntimeMetadata(runtime: WorkspaceRuntime): void;
  beginDrain(runtime: WorkspaceRuntime): boolean;
  cancelDrain(runtime: WorkspaceRuntime): void;
  commitDrain(runtime: WorkspaceRuntime): void;
  completeDrain(runtime: WorkspaceRuntime): void;
  /**
   * Subscribe to newly activated non-internal workspace runtimes (both newly
   * added workspaces and replacement activations such as trust reconfiguration).
   * Returns an unsubscribe function.
   */
  onRuntimeActivated?(
    listener: (entry: WorkspaceEntry, runtime: WorkspaceRuntime) => void,
  ): () => void;
}

export interface WorkspaceRegistryOptions {
  readonly sessionOwnerIndex?: WorkspaceSessionOwnerIndex;
  readonly scanUnindexedOwners?: boolean;
}

export function createWorkspaceSessionOwnerIndex(): WorkspaceSessionOwnerIndex {
  const bySessionId = new Map<string, Set<string>>();
  const unavailableWorkspaces = new Set<string>();

  const register = (sessionId: string, workspaceCwd: string): void => {
    let owners = bySessionId.get(sessionId);
    if (!owners) {
      owners = new Set<string>();
      bySessionId.set(sessionId, owners);
    }
    owners.add(workspaceCwd);
  };

  const remove = (sessionId: string, workspaceCwd?: string): void => {
    if (workspaceCwd === undefined) {
      const owners = bySessionId.get(sessionId);
      if (!owners) return;
      for (const owner of owners) {
        if (!unavailableWorkspaces.has(owner)) owners.delete(owner);
      }
      if (owners.size === 0) bySessionId.delete(sessionId);
      return;
    }
    if (unavailableWorkspaces.has(workspaceCwd)) return;
    const owners = bySessionId.get(sessionId);
    if (!owners) return;
    owners.delete(workspaceCwd);
    if (owners.size === 0) {
      bySessionId.delete(sessionId);
    }
  };

  return {
    register,
    remove,
    getWorkspaceCwds: (sessionId) => [...(bySessionId.get(sessionId) ?? [])],
    markWorkspaceUnavailable: (workspaceCwd) => {
      unavailableWorkspaces.add(workspaceCwd);
    },
    markWorkspaceAvailable: (workspaceCwd) => {
      unavailableWorkspaces.delete(workspaceCwd);
    },
    isWorkspaceUnavailable: (workspaceCwd) =>
      unavailableWorkspaces.has(workspaceCwd),
    removeWorkspace: (workspaceCwd) => {
      if (unavailableWorkspaces.has(workspaceCwd)) return;
      for (const [sessionId, owners] of bySessionId) {
        owners.delete(workspaceCwd);
        if (owners.size === 0) bySessionId.delete(sessionId);
      }
    },
    handleBridgeSessionLifecycle: (event) => {
      if (event.type === 'registered') {
        register(event.sessionId, event.workspaceCwd);
      } else {
        remove(event.sessionId, event.workspaceCwd);
      }
    },
  };
}

export function getActiveWorkspaceRuntime(
  entry: ReturnType<WorkspaceRegistry['listEntries']>[number],
): WorkspaceRuntime | undefined {
  return entry.state === 'active' &&
    entry.current &&
    !entry.current.guard.closed
    ? entry.current.runtime
    : undefined;
}

export function getSessionReferenceGeneration(
  entry: WorkspaceEntry,
): string | undefined {
  const runtime = getActiveWorkspaceRuntime(entry);
  if (
    runtime?.trusted &&
    !entry.internal &&
    !isInternalWorkspaceRuntime(runtime) &&
    !runtime.routeFileSystemFactory.sshWorkspace &&
    runtime.provenance !== 'managed-scratch'
  ) {
    return entry.current?.guard.id;
  }
  return undefined;
}

export function canSearchSessionReferences(entry: WorkspaceEntry): boolean {
  return (
    entry.current?.runtime.crossWorkspaceSessionReferences === true &&
    getSessionReferenceGeneration(entry) !== undefined
  );
}

export function createWorkspaceRegistry(
  inputRuntimes: readonly WorkspaceRuntime[],
  options: WorkspaceRegistryOptions = {},
): WorkspaceRegistry {
  if (inputRuntimes.length === 0) {
    throw new Error(
      'WorkspaceRegistry requires at least one workspace runtime.',
    );
  }

  const primaryRuntimes = inputRuntimes.filter((runtime) => runtime.primary);
  if (primaryRuntimes.length !== 1) {
    throw new Error(
      'WorkspaceRegistry requires exactly one primary workspace runtime.',
    );
  }

  const byCwd = new Map<string, WorkspaceEntry>();
  const byId = new Map<string, WorkspaceEntry>();
  const runtimeActivatedListeners = new Set<
    (entry: WorkspaceEntry, runtime: WorkspaceRuntime) => void
  >();
  const notifyRuntimeActivated = (
    entry: WorkspaceEntry,
    runtime: WorkspaceRuntime,
  ): void => {
    if (entry.internal || entry.state !== 'active') return;
    for (const listener of [...runtimeActivatedListeners]) {
      try {
        listener(entry, runtime);
      } catch {
        // Lifecycle observers are best-effort and must not block activation.
      }
    }
  };
  const createEntry = (
    runtime: WorkspaceRuntime,
    generationId: number,
  ): WorkspaceEntry => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    ...(runtime.displayName !== undefined
      ? { displayName: runtime.displayName }
      : {}),
    primary: runtime.primary,
    removable: runtime.removable === true,
    startup: runtime.startup === true,
    internal: isInternalWorkspaceRuntime(runtime),
    registrationIds: Object.freeze([...(runtime.registrationIds ?? [])]),
    lastGenerationId: generationId,
    state: 'active',
    current: {
      generationId,
      policyRevision: 'boot',
      runtime,
      guard: runtime.generationGuard ?? createWorkspaceGenerationGuard(),
    },
    configuredRevision: 'boot',
    appliedRevision: 'boot',
  });
  const entries: WorkspaceEntry[] = [];
  const assertMemoryPathAvailable = (runtime: WorkspaceRuntime): void => {
    const encoded = workspaceMemoryKey(runtime.workspaceCwd);
    for (const entry of entries) {
      const existing = entry.current?.runtime;
      if (
        existing &&
        existing.workspaceCwd !== runtime.workspaceCwd &&
        workspaceMemoryKey(existing.workspaceCwd) === encoded &&
        (sameRuntimeDirectory(
          existing.sessionRuntimeBaseDir,
          runtime.sessionRuntimeBaseDir,
        ) ||
          sameRuntimeDirectory(
            workspaceMemoryBase(existing),
            workspaceMemoryBase(runtime),
          ))
      ) {
        throw new WorkspaceMemoryPathCollisionError();
      }
    }
  };
  for (const runtime of inputRuntimes) {
    if (byCwd.has(runtime.workspaceCwd)) {
      throw new Error(
        `Duplicate workspace runtime cwd ${JSON.stringify(
          runtime.workspaceCwd,
        )}.`,
      );
    }
    assertMemoryPathAvailable(runtime);
    const entry = createEntry(runtime, 1);
    byCwd.set(runtime.workspaceCwd, entry);

    if (byId.has(runtime.workspaceId)) {
      throw new Error(
        `Duplicate workspace runtime id ${JSON.stringify(
          runtime.workspaceId,
        )}.`,
      );
    }
    byId.set(runtime.workspaceId, entry);
    entries.push(entry);
  }

  const primaryEntry = entries.find((entry) => entry.primary)!;
  const entryForRuntime = (
    runtime: WorkspaceRuntime,
  ): WorkspaceEntry | undefined => {
    const entry = byId.get(runtime.workspaceId);
    return entry?.current?.runtime === runtime ? entry : undefined;
  };
  const activeRuntime = (entry: WorkspaceEntry | undefined) =>
    entry?.state === 'active' ? entry.current?.runtime : undefined;
  const requirePrimaryRuntime = (): WorkspaceRuntime => {
    const runtime =
      primaryEntry.state === 'active'
        ? primaryEntry.current?.runtime
        : undefined;
    if (!runtime) {
      throw new WorkspaceGenerationClosedError(
        'Primary workspace runtime is unavailable.',
      );
    }
    return runtime;
  };
  const sessionOwnerIndex = options.sessionOwnerIndex;
  let revision = 0;
  const scanLiveOwners = (
    sessionId: string,
  ): WorkspaceSessionOwnerResolution => {
    const matches: WorkspaceRuntime[] = [];
    let unavailable = false;
    for (const entry of entries) {
      const runtime = entry.current?.runtime;
      if (!runtime) continue;
      try {
        runtime.bridge.getSessionSummary(sessionId);
        sessionOwnerIndex?.register(sessionId, runtime.workspaceCwd);
        if (entry.state !== 'active') {
          unavailable = true;
        } else {
          matches.push(runtime);
        }
      } catch (err) {
        if (err instanceof SessionNotFoundError) continue;
        throw err;
      }
    }
    if (unavailable) return { kind: 'unavailable' };
    if (matches.length === 0) return { kind: 'not_found' };
    if (matches.length === 1) {
      return { kind: 'found', runtime: matches[0]! };
    }
    return { kind: 'ambiguous', runtimes: matches };
  };
  return {
    get primary() {
      return requirePrimaryRuntime();
    },
    primaryEntry,
    get revision() {
      return revision;
    },
    // Return a frozen snapshot: `runtimes` is mutable internally (see `add`),
    // but callers must not be able to push/splice into the registry's state.
    list: () =>
      Object.freeze(
        entries.flatMap((entry) => {
          const runtime = activeRuntime(entry);
          return runtime && !entry.internal ? [runtime] : [];
        }),
      ) as readonly WorkspaceRuntime[],
    listEntries: () =>
      Object.freeze(
        entries.filter((entry) => entry.state !== 'removed' && !entry.internal),
      ) as readonly WorkspaceEntry[],
    listAll: () =>
      Object.freeze(
        entries.flatMap((entry) => {
          const runtime = activeRuntime(entry);
          return runtime ? [runtime] : [];
        }),
      ) as readonly WorkspaceRuntime[],
    listAllEntries: () =>
      Object.freeze(
        entries.filter((entry) => entry.state !== 'removed'),
      ) as readonly WorkspaceEntry[],
    listManaged: () =>
      Object.freeze(
        entries.flatMap((entry) =>
          entry.current?.runtime ? [entry.current.runtime] : [],
        ),
      ) as readonly WorkspaceRuntime[],
    getEntryByWorkspaceCwd: (workspaceCwd) => {
      const entry = byCwd.get(workspaceCwd);
      return entry?.internal ? undefined : entry;
    },
    getEntryByWorkspaceId: (workspaceId) => {
      const entry = byId.get(workspaceId);
      return entry?.internal ? undefined : entry;
    },
    getManagedEntryByWorkspaceCwd: (workspaceCwd) => byCwd.get(workspaceCwd),
    getManagedEntryByWorkspaceId: (workspaceId) => byId.get(workspaceId),
    beginReplacement: (entry, configuredRevision) => {
      if (entry.state === 'blocked') {
        entry.configuredRevision = configuredRevision;
        entry.state = 'transitioning';
        entry.current?.guard.close();
        sessionOwnerIndex?.markWorkspaceUnavailable(entry.workspaceCwd);
        delete entry.applyError;
        revision += 1;
        return true;
      }
      if (entry.state !== 'active' || !entry.current) return false;
      entry.configuredRevision = configuredRevision;
      entry.state = 'transitioning';
      entry.current.guard.close();
      sessionOwnerIndex?.markWorkspaceUnavailable(entry.workspaceCwd);
      delete entry.applyError;
      revision += 1;
      return true;
    },
    activateReplacement: (entry, runtime, policyRevision) => {
      if (entry.state !== 'transitioning') {
        throw new Error(
          'Replacement runtime can only activate a transitioning entry.',
        );
      }
      if (
        runtime.workspaceId !== entry.workspaceId ||
        runtime.workspaceCwd !== entry.workspaceCwd ||
        runtime.primary !== entry.primary ||
        isInternalWorkspaceRuntime(runtime) !== entry.internal
      ) {
        throw new Error('Replacement runtime identity does not match entry.');
      }
      assertMemoryPathAvailable(runtime);
      if (entry.displayName === undefined) {
        delete runtime.displayName;
      } else {
        runtime.displayName = entry.displayName;
      }
      runtime.registrationIds = [...entry.registrationIds];
      const generationId = entry.lastGenerationId + 1;
      const generation: WorkspaceRuntimeGeneration = {
        generationId,
        policyRevision,
        runtime,
        guard: runtime.generationGuard ?? createWorkspaceGenerationGuard(),
      };
      sessionOwnerIndex?.markWorkspaceAvailable(entry.workspaceCwd);
      if (!entry.internal) {
        sessionOwnerIndex?.removeWorkspace(entry.workspaceCwd);
      }
      entry.lastGenerationId = generationId;
      entry.current = generation;
      entry.configuredRevision = policyRevision;
      entry.appliedRevision = policyRevision;
      entry.state = 'active';
      delete entry.applyError;
      notifyRuntimeActivated(entry, runtime);
      revision += 1;
      return generation;
    },
    advancePolicyRevision: (entry, policyRevision) => {
      entry.configuredRevision = policyRevision;
      entry.appliedRevision = policyRevision;
      if (entry.current) {
        entry.current = { ...entry.current, policyRevision };
      }
      delete entry.applyError;
      revision += 1;
    },
    blockReplacement: (entry, error) => {
      entry.current?.guard.close();
      if (!entry.current && !entry.internal) {
        sessionOwnerIndex?.markWorkspaceAvailable(entry.workspaceCwd);
        sessionOwnerIndex?.removeWorkspace(entry.workspaceCwd);
      }
      entry.state = 'blocked';
      entry.appliedRevision = null;
      entry.applyError = error;
      revision += 1;
    },
    getByWorkspaceCwd: (workspaceCwd) => {
      const entry = byCwd.get(workspaceCwd);
      return entry?.internal ? undefined : activeRuntime(entry);
    },
    getByWorkspaceId: (workspaceId) => {
      const entry = byId.get(workspaceId);
      return entry?.internal ? undefined : activeRuntime(entry);
    },
    getManagedByWorkspaceCwd: (workspaceCwd) =>
      byCwd.get(workspaceCwd)?.current?.runtime,
    getManagedByWorkspaceId: (workspaceId) =>
      byId.get(workspaceId)?.current?.runtime,
    syncRuntimeMetadata: (runtime) => {
      const entry = byCwd.get(runtime.workspaceCwd);
      if (!entry || entry.workspaceId !== runtime.workspaceId) return;
      if (runtime.displayName === undefined) {
        delete entry.displayName;
      } else {
        entry.displayName = runtime.displayName;
      }
      entry.registrationIds = Object.freeze([
        ...(runtime.registrationIds ?? []),
      ]);
      revision += 1;
      const current = entry.current?.runtime;
      if (!current || current === runtime) return;
      if (entry.displayName === undefined) {
        delete current.displayName;
      } else {
        current.displayName = entry.displayName;
      }
      current.registrationIds = [...entry.registrationIds];
    },
    resolveWorkspaceCwd: (workspaceCwd) =>
      workspaceCwd === undefined
        ? activeRuntime(primaryEntry)
        : (() => {
            const entry = byCwd.get(workspaceCwd);
            return entry?.internal ? undefined : activeRuntime(entry);
          })(),
    add: (runtime) => {
      if (byCwd.has(runtime.workspaceCwd)) {
        throw new Error(
          `Duplicate workspace runtime cwd ${JSON.stringify(runtime.workspaceCwd)}.`,
        );
      }
      if (byId.has(runtime.workspaceId)) {
        throw new Error(
          `Duplicate workspace runtime id ${JSON.stringify(runtime.workspaceId)}.`,
        );
      }
      assertMemoryPathAvailable(runtime);
      const entry = createEntry(runtime, 1);
      byCwd.set(runtime.workspaceCwd, entry);
      byId.set(runtime.workspaceId, entry);
      entries.push(entry);
      revision += 1;
      notifyRuntimeActivated(entry, runtime);
    },
    beginDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'active') return false;
      entry.state = 'draining';
      sessionOwnerIndex?.markWorkspaceUnavailable(runtime.workspaceCwd);
      revision += 1;
      return true;
    },
    cancelDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (entry?.state === 'draining' && entry.current?.guard.closed !== true) {
        entry.state = 'active';
        sessionOwnerIndex?.markWorkspaceAvailable(runtime.workspaceCwd);
        revision += 1;
      }
    },
    commitDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'draining') return;
      entry.current?.guard.close();
      sessionOwnerIndex?.markWorkspaceUnavailable(runtime.workspaceCwd);
      revision += 1;
    },
    completeDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'draining') return;
      entry.current?.guard.close();
      entry.state = 'removed';
      byCwd.delete(runtime.workspaceCwd);
      byId.delete(runtime.workspaceId);
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      if (!entry.internal) {
        sessionOwnerIndex?.markWorkspaceAvailable(runtime.workspaceCwd);
        sessionOwnerIndex?.removeWorkspace(runtime.workspaceCwd);
      }
      revision += 1;
    },
    resolveLiveSessionOwner: (sessionId) => {
      const indexedCwds = sessionOwnerIndex?.getWorkspaceCwds(sessionId) ?? [];
      if (indexedCwds.length > 0) {
        const matches: WorkspaceRuntime[] = [];
        let unavailable = false;
        for (const workspaceCwd of indexedCwds) {
          const entry = byCwd.get(workspaceCwd);
          const runtime = entry?.current?.runtime;
          if (!entry || !runtime || entry.state === 'removed') {
            if (sessionOwnerIndex?.isWorkspaceUnavailable(workspaceCwd)) {
              unavailable = true;
              continue;
            }
            sessionOwnerIndex?.remove(sessionId, workspaceCwd);
            continue;
          }
          if (entry.state !== 'active') {
            unavailable = true;
            continue;
          }
          try {
            runtime.bridge.getSessionSummary(sessionId);
            matches.push(runtime);
          } catch (err) {
            if (err instanceof SessionNotFoundError) {
              sessionOwnerIndex?.remove(sessionId, workspaceCwd);
              continue;
            }
            throw err;
          }
        }
        if (unavailable) return { kind: 'unavailable' };
        if (matches.length === 1) {
          return { kind: 'found', runtime: matches[0]! };
        }
        if (matches.length > 1) {
          return { kind: 'ambiguous', runtimes: matches };
        }
      }
      return options.scanUnindexedOwners !== false
        ? scanLiveOwners(sessionId)
        : { kind: 'not_found' };
    },
    onRuntimeActivated: (listener) => {
      runtimeActivatedListeners.add(listener);
      return () => {
        runtimeActivatedListeners.delete(listener);
      };
    },
  };
}

export function createSingleWorkspaceRegistry(
  runtime: WorkspaceRuntime,
  options: WorkspaceRegistryOptions = {},
): WorkspaceRegistry {
  return createWorkspaceRegistry([runtime], options);
}
