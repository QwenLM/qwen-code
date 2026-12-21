/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  GitWorktreeService,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
  worktreeHasPopulatedGitlink,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  pruneWorktreeSnapshots,
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
  type WorktreeSnapshotPaths,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { WorktreeSnapshotPruneError } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { SessionStorageEntryError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  createSessionRuntimeBaseIndex,
  inspectSessionRuntimeLiveness,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  type SessionRuntimeBaseIndex,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import { invalidateWorkspaceSessionListCache } from './session-list.js';
import {
  buildWorktreeSidecarIndex,
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  acquireWorktreeCleanupLock,
  logWorktreeCleanupPreserve,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import { releaseDetachedSnapshotAnchorIfUnused } from './worktree-snapshot-anchor-cleanup.js';
import {
  WorkspaceRetentionIdleGuard,
  computeWorkspaceRetentionFsFingerprint,
  withIdleGuardReset,
} from './worktree-retention-idle-guard.js';
import { registerWorkspaceRetention } from './worktree-retention-scheduler.js';
import { selectWorktreeEvictionOrder } from './worktree-retention-priority.js';
import { hasOpenOwnedSessionPr } from './worktree-retention-pr-guard.js';
import {
  isRetentionSweepEnabled,
  readRetentionSettings,
} from './worktree-retention-settings.js';
import {
  boundSessionIdsAcrossHolders,
  collectRepoHistorySidecarDirs,
  createPinnedAcrossHoldersChecker,
  evaluateSharedRootCoordination,
  formatRetentionScopeLogSignature,
  freshUniqueSiblingSidecars,
  hasRegisteredWorkspaceInsideCheckout,
  isClaimWorkspaceLive,
  isSessionLiveAcrossHolders,
  isSessionRetirementFencedAcrossHolders,
  mergeRepoSiblingDirs,
  refreshSiblingRetentionSettings,
  repoSiblingsSweepable,
  resolveLiveRepoSiblings,
  rootHoldersSweepable,
  verifyCoordinatedSharedRootUnchanged,
  type CoordinatedSharedRootContext,
  type UniqueSiblingSidecars,
  type RetentionScopeDescriptor,
  type SharedRootCoordinationOptions,
} from './worktree-retention-shared-root.js';

import {
  reconcileUnrecordedRemovedWorktree,
  resolveManagedWorktreePath,
} from './worktree-snapshot-binding.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumers,
  type SnapshotConsumerOperation,
} from '../workspace-runtime-storage.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';

const RETENTION_INTERVAL_MS = 30_000;
const REPO_TOP_CACHE_TTL_MS = 5 * 60 * 1000;
const SNAPSHOT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const RETENTION_FAILURE_BACKOFF_BASE_MS = 60_000;
const RETENTION_FAILURE_BACKOFF_MAX_MS = 30 * 60_000;

interface CachedRepoTopEntry {
  repoTop: string | undefined;
  expiresAt: number;
}

const repoTopCacheByRegistry = new WeakMap<
  WorkspaceRegistry,
  Map<string, CachedRepoTopEntry>
>();

function getRepoTopCache(
  registry: WorkspaceRegistry,
): Map<string, CachedRepoTopEntry> {
  let cache = repoTopCacheByRegistry.get(registry);
  if (!cache) {
    cache = new Map();
    repoTopCacheByRegistry.set(registry, cache);
  }
  return cache;
}

function invalidateRetentionRepoTopCache(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): void {
  repoTopCacheByRegistry.get(registry)?.delete(workspaceCwd);
}

function pruneRepoTopCache(
  registry: WorkspaceRegistry,
  presentCwds: ReadonlySet<string>,
): void {
  const cache = repoTopCacheByRegistry.get(registry);
  if (!cache) return;
  for (const cwd of cache.keys()) {
    if (!presentCwds.has(cwd)) {
      cache.delete(cwd);
    }
  }
}

/**
 * Per-session backoff state for candidates whose removal attempt errored
 * (typically a snapshot capture or guard failure). Without it a persistently
 * failing checkout is re-captured in full on every 30 s tick.
 */
export interface RetentionFailureBackoff {
  failures: number;
  retryAt: number;
}

export interface RetentionScope {
  runtime: WorkspaceRuntime;
  repoTop: string | undefined;
  repoSiblings?: readonly RetentionScopeDescriptor[];
  nonActiveRepoSiblings?: readonly WorkspaceRuntime[];
  root: string | undefined;
  worktreeRoot: ParsedWorktreeRoot;
  /**
   * Managed worktree directories belonging to this runtime: the repository
   * top-level root (shared-root collision key) plus the workspace cwd root
   * when registered at a monorepo subdirectory.
   */
  managedRoots: ReadonlySet<string>;
  limit: number;
  cleanArchived: boolean;
  /** An attested root with unreadable settings blocks only that root. */
  settingsError?: string;
  /** A non-active, non-removed sibling workspace (transitioning/blocked/draining) shares this root. */
  sharedWithNonActive?: boolean;
}

export interface WorktreeRetentionReport {
  removed: string[];
  skipped: string[];
  issues: string[];
}

async function canonicalPathAsync(candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch {
    return candidate;
  }
}

async function resolveManagedWorktreePathAsync(
  candidate: string,
): Promise<string> {
  if (candidate.length === 0) return candidate;
  const resolved = path.resolve(candidate);
  try {
    return await fs.realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return resolved;
    }
  }
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    trailing.push(path.basename(current));
    current = parent;
    try {
      const realAncestor = await fs.realpath(current);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return resolved;
      }
    }
  }
}

async function hasAncestorGitMetadata(
  workspaceCwd: string,
  ancestorCache?: Map<string, boolean>,
): Promise<boolean> {
  let directory = await resolveManagedWorktreePathAsync(workspaceCwd);
  const visited: string[] = [];
  for (;;) {
    const cached = ancestorCache?.get(directory);
    if (cached !== undefined) {
      for (const visitedDir of visited) {
        ancestorCache?.set(visitedDir, cached);
      }
      return cached;
    }
    try {
      await fs.lstat(path.join(directory, '.git'));
      if (ancestorCache) {
        ancestorCache.set(directory, true);
        for (const visitedDir of visited) {
          ancestorCache.set(visitedDir, true);
        }
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    visited.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) {
      if (ancestorCache) {
        for (const visitedDir of visited) {
          ancestorCache.set(visitedDir, false);
        }
      }
      return false;
    }
    directory = parent;
  }
}

async function retentionRepoTop(
  workspaceCwd: string,
  ancestorCache?: Map<string, boolean>,
): Promise<string | undefined> {
  // GitWorktreeService runs under gitEnv(), which scrubs GIT_DIR and
  // GIT_WORK_TREE, so git can only resolve a repository when a `.git` entry
  // exists in workspaceCwd or an ancestor directory.
  if (!(await hasAncestorGitMetadata(workspaceCwd, ancestorCache))) {
    return undefined;
  }
  const service = new GitWorktreeService(workspaceCwd);
  const repoTop = await service.getRepoTopLevel();
  if (repoTop === null) {
    throw new Error(
      `Git metadata exists but the repository root is unavailable: ${workspaceCwd}`,
    );
  }
  return canonicalPathAsync(repoTop);
}

async function resolveRetentionRepoTop(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
  options?: {
    cacheMode?: 'use' | 'refresh';
    ancestorCache?: Map<string, boolean>;
  },
): Promise<string | undefined> {
  const cacheMode = options?.cacheMode;
  if (cacheMode === undefined) {
    return retentionRepoTop(workspaceCwd, options?.ancestorCache);
  }
  const cache = getRepoTopCache(registry);
  if (cacheMode === 'use') {
    const cached = cache.get(workspaceCwd);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return cached.repoTop;
    }
  }
  try {
    const repoTop = await retentionRepoTop(
      workspaceCwd,
      options?.ancestorCache,
    );
    cache.set(workspaceCwd, {
      repoTop,
      expiresAt: Date.now() + REPO_TOP_CACHE_TTL_MS,
    });
    return repoTop;
  } catch (error) {
    cache.delete(workspaceCwd);
    throw error;
  }
}

async function retentionRootForRepoTop(
  canonicalRepoTop: string,
  parsedRoot: ParsedWorktreeRoot,
): Promise<string> {
  const managedRootService = new GitWorktreeService(canonicalRepoTop, {
    worktreeRoot: parsedRoot.normalized,
  });
  const dir = managedRootService.getUserWorktreesDir();
  await assertWorktreeRootContainment(
    canonicalRepoTop,
    dir,
    parsedRoot,
    path.join(canonicalRepoTop, '.git'),
  );
  return resolveManagedWorktreePathAsync(dir);
}

/**
 * A live owner outside this daemon (for example a TUI that resumed the same
 * session) never appears on this runtime's bridge, but its runtime record
 * names the checkout it is working in. Search only the runtime bases (not the
 * arbitrary repository source tree, which would stall retention on large repos
 * or unreadable source subdirectories): `missing` is what daemon-created chats
 * return, while `active` or `unknown` (an unreadable, corrupt, newer-schema,
 * or foreign-host/namespace record) preserves the checkout.
 */
async function ownerProcessActive(
  sessionId: string,
  sidecar: { originalCwd: string; worktreePath: string; workspaceCwd?: string },
  runtimeBaseIndex?: SessionRuntimeBaseIndex,
): Promise<boolean> {
  try {
    const roots = [
      sidecar.originalCwd,
      sidecar.worktreePath,
      ...(sidecar.workspaceCwd ? [sidecar.workspaceCwd] : []),
    ];
    const normalized = normalizeSessionIdForLookup(sessionId);
    const ids =
      normalized === sessionId ? [sessionId] : [sessionId, normalized];
    const effectiveIndex =
      runtimeBaseIndex ??
      (ids.length > 1 ? createSessionRuntimeBaseIndex() : undefined);
    for (const candidateId of ids) {
      const inspected = await inspectSessionRuntimeLiveness(
        candidateId,
        roots,
        {
          scanProjectRoots: false,
          ...(effectiveIndex ? { runtimeBaseIndex: effectiveIndex } : {}),
        },
      );
      if (inspected === 'active' || inspected === 'unknown') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * A linked worktree (or a subdirectory inside it) can be registered as its own
 * daemon workspace. Its own `git rev-parse --show-toplevel` names the linked
 * worktree rather than the primary repository, so root equality does not detect
 * it. Never sweep a checkout that contains any registered workspace.
 */
function assertCurrentRuntime(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  canContinue: () => boolean,
): boolean {
  if (!canContinue()) return false;
  const entry = registry.getManagedEntryByWorkspaceId(runtime.workspaceId);
  if (
    entry?.state !== 'active' ||
    entry.current?.runtime !== runtime ||
    entry.current.guard.closed
  ) {
    return false;
  }
  try {
    entry.current.guard.assertOpen();
    return true;
  } catch {
    return false;
  }
}

async function discoverRegistryRetentionScopes(
  registry: WorkspaceRegistry,
  options?: { cacheMode?: 'use' | 'refresh' },
): Promise<{ scopes: RetentionScope[]; logSignature: string }> {
  const cacheMode = options?.cacheMode;
  const ancestorCache =
    cacheMode !== undefined ? new Map<string, boolean>() : undefined;
  const presentCwds = new Set<string>();
  const scopes: RetentionScope[] = [];
  const erroredRepoTops = new Map<string, string>();
  for (const candidate of registry.list()) {
    presentCwds.add(candidate.workspaceCwd);
    // Root discovery also covers maxRetained=0: conflicts still block all
    // automatic reclamation shared by more than one runtime.
    const repoTop = await resolveRetentionRepoTop(
      registry,
      candidate.workspaceCwd,
      { cacheMode, ancestorCache },
    );
    if (repoTop === undefined) continue;
    // Untrusted scopes are never swept, but their roots still count in the
    // collision proof; their separately managed records must not be ignored.
    let limit = 0;
    let cleanArchived = false;
    let worktreeRoot: ParsedWorktreeRoot = parseWorktreeRoot(undefined);
    let root: string | undefined;
    let settingsError: string | undefined;
    try {
      const parsed = readRetentionSettings(candidate);
      limit = parsed.limit;
      cleanArchived = parsed.cleanArchived;
      worktreeRoot = parsed.worktreeRoot;
      root = await retentionRootForRepoTop(repoTop, worktreeRoot);
    } catch (error) {
      settingsError = error instanceof Error ? error.message : String(error);
      erroredRepoTops.set(repoTop, settingsError);
    }
    const workspaceManagedRoot = await resolveManagedWorktreePathAsync(
      new GitWorktreeService(await canonicalPathAsync(candidate.workspaceCwd), {
        worktreeRoot: worktreeRoot.normalized,
      }).getUserWorktreesDir(),
    );
    scopes.push({
      runtime: candidate,
      repoTop,
      root,
      worktreeRoot,
      managedRoots: new Set(
        root !== undefined
          ? [root, workspaceManagedRoot]
          : [workspaceManagedRoot],
      ),
      limit,
      cleanArchived,
      ...(settingsError === undefined ? {} : { settingsError }),
    });
  }
  for (const scope of scopes) {
    if (
      scope.settingsError === undefined &&
      scope.repoTop !== undefined &&
      erroredRepoTops.has(scope.repoTop)
    ) {
      scope.settingsError = erroredRepoTops.get(scope.repoTop);
    }
  }
  // Registered siblings in transitioning/blocked/draining states are omitted
  // from registry.list() but still claim their repository until removed.
  const nonActiveRepoTops = new Set<string>();
  const nonActiveRepoWorkspaces = new Map<string, WorkspaceRuntime[]>();
  for (const entry of registry.listEntries()) {
    presentCwds.add(entry.workspaceCwd);
    if (entry.state === 'active') continue;
    const repoTop = await resolveRetentionRepoTop(
      registry,
      entry.workspaceCwd,
      { cacheMode, ancestorCache },
    );
    if (repoTop !== undefined) {
      nonActiveRepoTops.add(repoTop);
      if (entry.current) {
        const siblings = nonActiveRepoWorkspaces.get(repoTop) ?? [];
        siblings.push(entry.current.runtime);
        nonActiveRepoWorkspaces.set(repoTop, siblings);
      }
    }
  }
  if (cacheMode !== undefined) {
    pruneRepoTopCache(registry, presentCwds);
  }
  for (const scope of scopes) {
    if (scope.repoTop === undefined) continue;
    scope.sharedWithNonActive = nonActiveRepoTops.has(scope.repoTop);
    scope.nonActiveRepoSiblings =
      nonActiveRepoWorkspaces.get(scope.repoTop) ?? [];
  }
  const repoScopes = new Map<string, RetentionScope[]>();
  for (const scope of scopes) {
    if (scope.repoTop === undefined) continue;
    const siblings = repoScopes.get(scope.repoTop) ?? [];
    siblings.push(scope);
    scope.repoSiblings = siblings;
    repoScopes.set(scope.repoTop, siblings);
  }
  return {
    scopes,
    logSignature: formatRetentionScopeLogSignature(scopes),
  };
}

async function loadScopes(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  options?: { silent?: boolean },
): Promise<RetentionScope[] | undefined> {
  if (!isRetentionSweepEnabled(readRetentionSettings(runtime)))
    return undefined;
  const { scopes, logSignature } =
    await discoverRegistryRetentionScopes(registry);
  if (!options?.silent) {
    writeStderrLine(`qwen serve: retention scopes=${logSignature}`);
  }
  return scopes;
}

class InvalidPersistedSessionTimestampError extends Error {}

async function candidateActivityNs(
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  plan: WorktreeCleanupPlan,
): Promise<bigint> {
  const archiveState =
    plan.sidecarPath === service.getWorktreeSessionPath(plan.sessionId)
      ? 'active'
      : 'archived';
  const promptTime = await service.getLastUserPromptAt(
    plan.sessionId,
    archiveState,
  );
  if (promptTime !== undefined) {
    const milliseconds = Date.parse(promptTime);
    if (!Number.isFinite(milliseconds)) {
      throw new InvalidPersistedSessionTimestampError(
        'invalid persisted session timestamp',
      );
    }
    return BigInt(milliseconds) * 1_000_000n;
  }
  const transcriptPath = path.join(
    path.dirname(plan.sidecarPath),
    `${plan.sessionId}.jsonl`,
  );
  try {
    return (await fs.lstat(transcriptPath, { bigint: true })).mtimeNs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return (await fs.lstat(plan.sidecarPath, { bigint: true })).mtimeNs;
  }
}

function isSessionBound(
  boundSessions: ReadonlySet<string>,
  sessionId: string,
): boolean {
  return (
    boundSessions.has(sessionId) ||
    boundSessions.has(normalizeSessionIdForLookup(sessionId))
  );
}

const SINGLE_ENTRY_FS_ERROR_CODES = new Set([
  'ELOOP',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'EIO',
]);

function isSingleEntrySessionError(error: unknown): boolean {
  if (error instanceof SessionStorageEntryError) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && SINGLE_ENTRY_FS_ERROR_CODES.has(code);
}

async function collectEligible(
  scope: RetentionScope,
  registry: WorkspaceRegistry,
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  coordinator: SessionArchiveCoordinator,
  report: WorktreeRetentionReport,
  coordinated?: CoordinatedSharedRootContext,
  runtimeBaseIndex?: SessionRuntimeBaseIndex,
): Promise<{
  candidates: WorktreeCleanupPlan[];
  presentSessionIds: ReadonlySet<string>;
  referencedArchiveKeys: ReadonlySet<string>;
  scannedDirectories: Array<{
    dir: string;
    archiveState: 'active' | 'archived';
  }>;
  protectedBridgeIds: string[];
  protectedBridgeCheckedStates: ReadonlyMap<string, string>;
}> {
  const effectiveHolders: readonly RetentionScopeDescriptor[] = coordinated
    ? coordinated.repoSiblings
    : [scope];
  const siblingSidecarDirs = coordinated?.siblingSidecarDirs ?? [];
  const effectiveRuntimeBaseIndex =
    runtimeBaseIndex ?? createSessionRuntimeBaseIndex();
  const runtimeRoots = scope.repoTop
    ? [scope.runtime.workspaceCwd, scope.repoTop]
    : [scope.runtime.workspaceCwd];
  const isSessionLive = (id: string) =>
    isSessionLiveAcrossHolders(effectiveHolders, id);
  const isSessionPinned = createPinnedAcrossHoldersChecker(effectiveHolders);
  const boundSessions = await boundSessionIdsAcrossHolders(effectiveHolders);
  const protectedBridgeCheckedStates = new Map<string, string>();
  const recordProtectedBridge = (
    id: string,
    live: boolean,
    fenced: boolean,
  ): void => {
    protectedBridgeCheckedStates.set(
      id,
      `${live ? '1' : '0'}:${fenced ? '1' : '0'}`,
    );
  };
  const candidates: Array<{
    plan: WorktreeCleanupPlan;
    lockKey: string;
    activityNs: bigint;
    archiveState: 'active' | 'archived';
  }> = [];
  const seen = new Set<string>();
  const archiveStates = ['active', 'archived'] as const;
  const entriesByState = new Map<(typeof archiveStates)[number], string[]>();
  const locationsByLowerId = new Map<string, Set<string>>();
  const scannedDirectories: Array<{
    dir: string;
    archiveState: 'active' | 'archived';
  }> = [];
  for (const archiveState of archiveStates) {
    const directory = path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    );
    let entries: string[];
    try {
      entries = (await fs.readdir(directory)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    scannedDirectories.push({ dir: directory, archiveState });
    entriesByState.set(archiveState, entries);
    if (archiveState === 'active') {
      effectiveRuntimeBaseIndex.seedChatsDirectory(directory, entries);
    }
    for (const entry of entries) {
      let id: string | undefined;
      if (entry.endsWith('.worktree.json')) {
        id = entry.slice(0, -'.worktree.json'.length);
      } else if (entry.endsWith('.jsonl')) {
        id = entry.slice(0, -'.jsonl'.length);
      }
      if (!id) continue;
      const lower = id.toLowerCase();
      let set = locationsByLowerId.get(lower);
      if (!set) {
        set = new Set<string>();
        locationsByLowerId.set(lower, set);
      }
      set.add(`${archiveState}:${id}`);
    }
  }
  const ownSidecarDirs = archiveStates.map((archiveState) =>
    path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    ),
  );
  const sidecarIndex = await buildWorktreeSidecarIndex([
    ...ownSidecarDirs,
    ...siblingSidecarDirs,
  ]);
  for (const archiveState of archiveStates) {
    const entries = entriesByState.get(archiveState);
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry.endsWith('.worktree.json')) continue;
      const sessionId = entry.slice(0, -'.worktree.json'.length);
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const caseVariants = locationsByLowerId.get(sessionId.toLowerCase());
      let location: Awaited<
        ReturnType<typeof service.getMaintainableSessionLocation>
      >;
      try {
        location = await service.getMaintainableSessionLocation(sessionId);
      } catch (error) {
        if (isSingleEntrySessionError(error)) {
          report.skipped.push(
            error instanceof Error ? error.message : String(error),
          );
          continue;
        }
        throw error;
      }
      const otherState = archiveState === 'active' ? 'archived' : 'active';
      let otherSidecar: Awaited<ReturnType<typeof fs.lstat>> | null;
      try {
        otherSidecar = await fs.lstat(
          service.getWorktreeSessionPathForArchiveState(sessionId, otherState),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          otherSidecar = null;
        } else if (isSingleEntrySessionError(error)) {
          report.skipped.push(
            `unreadable worktree sidecar for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        } else {
          throw error;
        }
      }
      if (
        (caseVariants?.size ?? 0) > 1 ||
        location !== archiveState ||
        otherSidecar !== null
      ) {
        report.skipped.push(
          `session archive location is not unique: ${sessionId}`,
        );
        continue;
      }
      const plan = await preclassifyWorktreeCleanup(
        service,
        sessionId,
        scope.runtime.workspaceCwd,
        {
          runtimeRoots,
          worktreeRoot: scope.worktreeRoot.normalized,
        },
      );
      if (!plan || plan.sidecar.worktreeRemoved !== undefined) continue;
      const planRoot = resolveManagedWorktreePath(
        new GitWorktreeService(plan.sidecar.originalCwd, {
          worktreeRoot: scope.worktreeRoot.normalized,
        }).getUserWorktreesDir(),
      );
      if (!scope.managedRoots.has(planRoot)) {
        throw new Error('management root is not attested to this runtime');
      }
      if (isSessionLive(sessionId)) {
        recordProtectedBridge(
          sessionId,
          true,
          isSessionRetirementFencedAcrossHolders(effectiveHolders, sessionId),
        );
        continue;
      }
      if (isSessionRetirementFencedAcrossHolders(effectiveHolders, sessionId)) {
        recordProtectedBridge(sessionId, false, true);
        continue;
      }
      if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey)) {
        continue;
      }
      if (
        await ownerProcessActive(
          sessionId,
          plan.sidecar,
          effectiveRuntimeBaseIndex,
        )
      ) {
        continue;
      }
      if (await isSessionPinned(sessionId)) continue;
      const release = await acquireWorktreeCleanupLock(plan);
      try {
        const eligibility = await coordinator.runExclusiveMany(
          [sessionId],
          async () => {
            const ownership = await verifyWorktreeCleanupOwnership(
              plan,
              isSessionLive,
              sidecarIndex,
              siblingSidecarDirs,
              isClaimWorkspaceLive.bind(undefined, registry),
            );
            const liveNow = isSessionLive(sessionId);
            if (liveNow) {
              recordProtectedBridge(
                sessionId,
                true,
                isSessionRetirementFencedAcrossHolders(
                  effectiveHolders,
                  sessionId,
                ),
              );
            }
            const claimed = liveNow || isSessionBound(boundSessions, sessionId);
            if (!claimed && ownership.ok) return 'eligible';
            if (claimed) return 'ineligible';
            return (await reconcileUnrecordedRemovedWorktree(
              service,
              plan.sessionId,
              plan.sidecarPath,
              plan.lockKey,
              planRoot,
              isSessionLive,
              scope.worktreeRoot.normalized,
              siblingSidecarDirs,
            ))
              ? 'reconciled'
              : 'ineligible';
          },
        );
        if (eligibility === 'ineligible') continue;
        if (eligibility === 'reconciled') {
          report.skipped.push(
            `worktree removal record reconciled from snapshot: ${sessionId}`,
          );
          continue;
        }
      } catch {
        // A moved sidecar or an archive transition only makes this advisory
        // candidate ineligible; the locked deletion check remains decisive.
        continue;
      } finally {
        release();
      }
      let activityNs: bigint;
      try {
        activityNs = await candidateActivityNs(service, plan);
      } catch (error) {
        if (
          isSingleEntrySessionError(error) ||
          error instanceof InvalidPersistedSessionTimestampError
        ) {
          report.skipped.push(
            `session activity timestamp unavailable for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        throw error;
      }
      candidates.push({
        plan,
        lockKey: plan.lockKey,
        activityNs,
        archiveState,
      });
    }
  }
  const ordered = await selectWorktreeEvictionOrder(candidates, scope.limit, {
    cleanArchived: scope.cleanArchived,
  });
  return {
    candidates: ordered.map((entry) => entry.plan),
    presentSessionIds: seen,
    referencedArchiveKeys: sidecarIndex.referencedArchiveKeys,
    scannedDirectories,
    protectedBridgeIds: [...protectedBridgeCheckedStates.keys()].sort(),
    protectedBridgeCheckedStates,
  };
}

async function discardPreservedAttemptSnapshot(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  plan: WorktreeCleanupPlan,
  snapshot: NonNullable<
    Awaited<ReturnType<typeof executeWorktreeCleanup>>['snapshot']
  >,
  canContinue: () => boolean,
  isSessionLive: (sessionId: string) => boolean,
  siblingSidecarDirs: readonly string[],
): Promise<void> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const current = await preclassifyWorktreeCleanup(
    service,
    plan.sessionId,
    runtime.workspaceCwd,
    { worktreeRoot: plan.worktreeRoot },
  );
  if (!current || current.sidecar.worktreeRemoved !== undefined) return;
  const ownership = await verifyWorktreeCleanupOwnership(
    current,
    isSessionLive,
    undefined,
    siblingSidecarDirs,
    isClaimWorkspaceLive.bind(undefined, registry),
  );
  if (!ownership.ok) return;
  if (!assertCurrentRuntime(registry, runtime, canContinue)) {
    return;
  }
  // Restrict deletion to the pair created by this attempt. Pre-existing or
  // other-session archives are never promoted or pruned as orphans.
  const selected = await selectWorktreeSnapshot({
    directory: path.dirname(plan.sidecarPath),
    sessionId: plan.sessionId,
    slug: plan.sidecar.slug,
    archiveKey: path.basename(snapshot.snapshotPath),
  });
  if (
    !selected ||
    selected.snapshotPath !== snapshot.snapshotPath ||
    selected.metaPath !== snapshot.metaPath
  ) {
    return;
  }
  const [hiddenIndex, pending, populatedGitlink] = await Promise.all([
    hasHiddenIndexBit(current.lockKey),
    worktreeHasPendingGitOperation(current.lockKey),
    worktreeHasPopulatedGitlink(current.lockKey),
  ]);
  if (hiddenIndex || pending || populatedGitlink) return;
  if (
    !(await verifyRestoredWorktreeSnapshot({
      worktreePath: current.lockKey,
      snapshotPath: selected.snapshotPath,
      meta: selected.meta,
      worktreeRoot: current.worktreeRoot,
    }))
  ) {
    return;
  }
  // Pin/liveness vetoes checkout removal. It does not require keeping an
  // already redundant pair once ownership and the intact checkout are proven.
  if (
    !assertCurrentRuntime(registry, runtime, canContinue) ||
    !(
      await verifyWorktreeCleanupOwnership(
        current,
        isSessionLive,
        undefined,
        siblingSidecarDirs,
        isClaimWorkspaceLive.bind(undefined, registry),
      )
    ).ok
  ) {
    return;
  }
  await fs.unlink(selected.metaPath);
  await fs.unlink(selected.snapshotPath);
  await releaseDetachedSnapshotAnchorIfUnused({
    service,
    sessionId: plan.sessionId,
    runtimeWorkspaceCwd: runtime.workspaceCwd,
    withSnapshotConsumers: <T>(
      repoDir: string,
      operation: SnapshotConsumerOperation<T>,
      resolvedRepoCommonDir?: string,
    ): Promise<T> =>
      withWorkspaceSnapshotConsumers(
        registry,
        repoDir,
        operation,
        resolvedRepoCommonDir,
      ),
    logPreserve: logWorktreeCleanupPreserve,
  });
}

async function persistRetainedAttemptBinding(
  plan: WorktreeCleanupPlan,
  snapshot: WorktreeSnapshotPaths,
): Promise<void> {
  const archiveKey = path.basename(snapshot.snapshotPath);
  const selected = await selectWorktreeSnapshot({
    directory: path.dirname(plan.sidecarPath),
    sessionId: plan.sessionId,
    slug: plan.sidecar.slug,
    archiveKey,
  });
  if (
    !selected ||
    selected.snapshotPath !== snapshot.snapshotPath ||
    selected.metaPath !== snapshot.metaPath
  ) {
    throw new Error('The retained snapshot pair is incomplete');
  }
  if (
    !(await verifyRestoredWorktreeSnapshot({
      worktreePath: plan.lockKey,
      snapshotPath: selected.snapshotPath,
      meta: selected.meta,
      worktreeRoot: plan.worktreeRoot,
    }))
  ) {
    throw new Error('The checkout no longer matches the retained snapshot');
  }
  const current = await readWorktreeSessionStrict(plan.sidecarPath);
  // This binding must be durable before the destructive operation. A failed
  // write therefore abandons the removal rather than losing recovery state.
  if (
    current.state !== 'valid' ||
    (current.session.worktreeRemoved !== undefined &&
      current.session.worktreeRemoved.archiveKey !== archiveKey)
  ) {
    throw new Error('The worktree record changed before retention binding');
  }
  await writeWorktreeSession(plan.sidecarPath, {
    ...current.session,
    worktreeRemoved: { archiveKey },
  });
  const persisted = await readWorktreeSessionStrict(plan.sidecarPath);
  if (
    persisted.state !== 'valid' ||
    persisted.session.worktreeRemoved?.archiveKey !== archiveKey
  ) {
    throw new Error('The retained snapshot binding could not be persisted');
  }
}

async function clearRejectedAttemptBinding(
  plan: WorktreeCleanupPlan,
  snapshot: WorktreeSnapshotPaths,
  removalAttempted: boolean,
  isSessionLive: (sessionId: string) => boolean,
  siblingSidecarDirs: readonly string[],
  isClaimWorkspaceLive: (workspaceCwd: string) => boolean = () => false,
): Promise<boolean> {
  const archiveKey = path.basename(snapshot.snapshotPath);
  const current = await readWorktreeSessionStrict(plan.sidecarPath);
  if (
    current.state !== 'valid' ||
    current.session.worktreeRemoved?.archiveKey !== archiveKey ||
    !(
      await verifyWorktreeCleanupOwnership(
        plan,
        isSessionLive,
        undefined,
        siblingSidecarDirs,
        isClaimWorkspaceLive,
      )
    ).ok
  ) {
    return false;
  }
  // A late prune or branch cleanup might have partly removed the checkout.
  if (removalAttempted) {
    const selected = await selectWorktreeSnapshot({
      directory: path.dirname(plan.sidecarPath),
      sessionId: plan.sessionId,
      slug: plan.sidecar.slug,
      archiveKey,
    });
    if (
      !selected ||
      selected.snapshotPath !== snapshot.snapshotPath ||
      selected.metaPath !== snapshot.metaPath ||
      !(await verifyRestoredWorktreeSnapshot({
        worktreePath: plan.lockKey,
        snapshotPath: snapshot.snapshotPath,
        meta: selected.meta,
        worktreeRoot: plan.worktreeRoot,
      }))
    ) {
      return false;
    }
  }
  const restored = { ...current.session };
  delete restored.worktreeRemoved;
  await writeWorktreeSession(plan.sidecarPath, restored);
  const persisted = await readWorktreeSessionStrict(plan.sidecarPath);
  return (
    persisted.state === 'valid' &&
    persisted.session.worktreeRemoved === undefined
  );
}

type RetainedCheckoutRemovalOutcome =
  | 'removed'
  | 'skipped'
  | 'failed'
  | 'disabled'
  | 'limit-changed'
  | 'root-changed';

async function removeRetainedCheckout(
  scope: RetentionScope,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  plan: WorktreeCleanupPlan,
  canContinue: () => boolean,
  onBindingPersisted?: () => void,
  coordinated?: CoordinatedSharedRootContext,
  coordination?: SharedRootCoordinationOptions,
  admittedEntries?: ReadonlyMap<string, WorkspaceRuntime | undefined>,
): Promise<RetainedCheckoutRemovalOutcome> {
  const runtime = scope.runtime;
  const expectedRoot = scope.root;
  const expectedRepoTop = scope.repoTop;
  const expectedWorktreeRoot = scope.worktreeRoot.normalized;
  const expectedLimit = scope.limit;
  let fresh: UniqueSiblingSidecars | undefined;
  let scopeDiscovery: 'unread' | 'uncertain' | 'complete' | 'disabled' =
    'unread';
  const effectiveHolders: readonly RetentionScopeDescriptor[] = coordinated
    ? coordinated.repoSiblings
    : [scope];
  let siblingSidecarDirs =
    coordinated?.siblingSidecarDirs ??
    collectRepoHistorySidecarDirs(scope, runtime);
  const isSessionLive = (id: string) =>
    isSessionLiveAcrossHolders(effectiveHolders, id);
  const isSessionPinned = createPinnedAcrossHoldersChecker(effectiveHolders);
  const release = await acquireWorktreeCleanupLock(plan);
  try {
    return await coordinator.runExclusiveMany([plan.sessionId], async () => {
      const ownership = await verifyWorktreeCleanupOwnership(
        plan,
        isSessionLive,
        undefined,
        siblingSidecarDirs,
        isClaimWorkspaceLive.bind(undefined, registry),
      );
      if (!ownership.ok || plan.sidecar.worktreeRemoved !== undefined) {
        return 'skipped';
      }
      if (await isSessionPinned(plan.sessionId)) {
        return 'skipped';
      }
      if (await hasOpenOwnedSessionPr(plan.sidecarPath, plan.sessionId)) {
        return 'skipped';
      }
      if (
        isSessionRetirementFencedAcrossHolders(effectiveHolders, plan.sessionId)
      ) {
        return 'skipped';
      }
      // Re-read the configured retention limit and root after acquiring the
      // ownership and session locks, before starting snapshot capture: settings
      // may have been disabled (`0`), raised, or retargeted while waiting.
      const locked = readRetentionSettings(runtime);
      if (
        locked.limit === 0 &&
        !(
          locked.cleanArchived &&
          plan.sidecarPath !==
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getWorktreeSessionPath(plan.sessionId)
        )
      ) {
        return 'disabled';
      }
      if (locked.worktreeRoot.normalized !== expectedWorktreeRoot) {
        return 'root-changed';
      }
      if (locked.limit !== expectedLimit) {
        return 'limit-changed';
      }
      if (coordinated !== undefined) {
        // Early veto only: this re-reads live trust and limits, not roots. A
        // retargeted `worktree.root` is caught by the fresh scope discovery in
        // beforePhysicalRemoval, which runs after binding persistence.
        // Trust must come from the registry: production revokes it by activating
        // a replacement runtime, so the admission-time descriptor would keep
        // reporting the old object's `trusted: true`.
        const liveSiblings = resolveLiveRepoSiblings(
          coordinated.repoSiblings,
          registry,
        );
        if (!liveSiblings) {
          return 'skipped';
        }
        const freshSiblings = refreshSiblingRetentionSettings(
          liveSiblings,
          readRetentionSettings,
        );
        const holderIds = new Set(
          coordinated.holders.map((holder) => holder.runtime.workspaceId),
        );
        const freshHolders = freshSiblings.filter((sibling) =>
          holderIds.has(sibling.runtime.workspaceId),
        );
        if (
          !repoSiblingsSweepable(freshSiblings) ||
          !rootHoldersSweepable(freshHolders, coordinated.repoTop)
        ) {
          return 'skipped';
        }
      }
      let attemptSnapshot: WorktreeSnapshotPaths | undefined;
      let physicalRemovalEntered = false;
      let outcome: Awaited<ReturnType<typeof executeWorktreeCleanup>>;
      try {
        outcome = await executeWorktreeCleanup(plan, {
          requireSnapshot: true,
          beforeRemoval: async (snapshot) => {
            if (!assertCurrentRuntime(registry, runtime, canContinue)) {
              return false;
            }
            if (await isSessionPinned(plan.sessionId)) {
              return false;
            }
            if (await hasOpenOwnedSessionPr(plan.sidecarPath, plan.sessionId)) {
              return false;
            }
            if (isSessionLive(plan.sessionId)) return false;
            if (
              isSessionRetirementFencedAcrossHolders(
                effectiveHolders,
                plan.sessionId,
              )
            ) {
              return false;
            }
            if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey))
              return false;
            if (await ownerProcessActive(plan.sessionId, plan.sidecar))
              return false;
            if (
              isSessionBound(
                await boundSessionIdsAcrossHolders(effectiveHolders),
                plan.sessionId,
              )
            ) {
              return false;
            }
            if (snapshot) {
              attemptSnapshot = snapshot;
              await persistRetainedAttemptBinding(plan, snapshot);
              onBindingPersisted?.();
            }
            return true;
          },
          beforePhysicalRemoval: async () => {
            if (
              !runtime.trusted ||
              expectedRoot === undefined ||
              expectedRepoTop === undefined ||
              !assertCurrentRuntime(registry, runtime, canContinue)
            ) {
              return false;
            }
            scopeDiscovery = 'uncertain';
            fresh = undefined;
            const scopes = await loadScopes(runtime, registry, {
              silent: true,
            });
            if (!scopes) {
              // loadScopes returns undefined only when sweeping is disabled
              // (maxRetained: 0 without cleanArchived). That is a
              // deterministic opt-out only while the registry topology has
              // not changed since scope admission; any joined, replaced,
              // draining, or departed workspace keeps discovery uncertain so
              // the contested attempt pair and binding stay protected.
              const entries = registry.listEntries();
              // Compare against the registry entry set captured at admission,
              // not the scope-derived runtime set: retention scopes omit every
              // workspace with no Git root, so a plain-directory workspace
              // would otherwise make this equality permanently false and keep
              // the rejected attempt binding forever.
              const topologyUnchanged =
                admittedEntries !== undefined &&
                entries.length === admittedEntries.size &&
                entries.every(
                  (entry) =>
                    entry.state === 'active' &&
                    entry.current !== undefined &&
                    admittedEntries.get(entry.workspaceId) ===
                      entry.current.runtime,
                );
              scopeDiscovery = topologyUnchanged ? 'disabled' : 'uncertain';
              return false;
            }
            scopeDiscovery = 'complete';
            fresh = freshUniqueSiblingSidecars(coordinated, scope, scopes);
            // Union, never replace: the admission-time set includes
            // non-active siblings, and a sibling that completes its drain
            // mid-removal leaves `listEntries()` — its sidecars must stay in
            // the scan that governs the final ownership gate.
            siblingSidecarDirs = mergeRepoSiblingDirs(
              scopes,
              [...siblingSidecarDirs, ...(fresh?.dirs ?? [])],
              expectedRepoTop,
              runtime,
            );
            const current = scopes.find(
              (candidate) => candidate.runtime === runtime,
            );
            if (
              current?.root !== expectedRoot ||
              current.worktreeRoot.normalized !== expectedWorktreeRoot ||
              current.sharedWithNonActive
            ) {
              return false;
            }
            const evaluated = new Set(
              scopes.map((candidate) => candidate.runtime.workspaceId),
            );
            for (const entry of registry.listEntries()) {
              if (
                entry.state === 'active' &&
                evaluated.has(entry.workspaceId)
              ) {
                continue;
              }
              if (entry.workspaceId === runtime.workspaceId) {
                if (entry.state !== 'active') return false;
                continue;
              }
              const entryRepoTop = await retentionRepoTop(entry.workspaceCwd);
              if (
                entryRepoTop !== undefined &&
                entryRepoTop === expectedRepoTop
              ) {
                return false;
              }
              // Plain non-Git workspaces are excluded only after the full ancestor
              // probe proves that absence, never when Git discovery is unreadable.
              evaluated.add(entry.workspaceId);
            }
            const latestEntries = registry.listEntries();
            if (
              latestEntries.some((entry) => !evaluated.has(entry.workspaceId))
            ) {
              return false;
            }
            if (
              !registry.list().includes(runtime) ||
              !assertCurrentRuntime(registry, runtime, canContinue)
            ) {
              return false;
            }
            if (coordinated !== undefined) {
              if (
                !verifyCoordinatedSharedRootUnchanged(
                  coordinated,
                  scopes,
                  coordination,
                )
              ) {
                return false;
              }
              const freshOwnership = await verifyWorktreeCleanupOwnership(
                plan,
                isSessionLive,
                undefined,
                siblingSidecarDirs,
                isClaimWorkspaceLive.bind(undefined, registry),
              );
              if (!freshOwnership.ok) {
                return false;
              }
            } else {
              const holders = scopes.filter(
                (candidate) => candidate.root === expectedRoot,
              );
              if (
                holders.length !== 1 ||
                holders[0]?.runtime !== runtime ||
                holders.some(
                  (candidate) =>
                    candidate.settingsError !== undefined ||
                    candidate.sharedWithNonActive,
                )
              ) {
                return false;
              }
              if (fresh !== undefined) {
                if (!fresh.unchanged || !fresh.trusted) {
                  return false;
                }
                const freshOwnership = await verifyWorktreeCleanupOwnership(
                  plan,
                  isSessionLive,
                  undefined,
                  siblingSidecarDirs,
                  isClaimWorkspaceLive.bind(undefined, registry),
                );
                if (!freshOwnership.ok) {
                  return false;
                }
              }
            }
            // These reads intentionally follow the current scope discovery, rather
            // than repeating the stale state seen before binding persistence.
            if (await isSessionPinned(plan.sessionId)) {
              return false;
            }
            if (await hasOpenOwnedSessionPr(plan.sidecarPath, plan.sessionId)) {
              return false;
            }
            if (isSessionLive(plan.sessionId)) return false;
            if (
              isSessionRetirementFencedAcrossHolders(
                effectiveHolders,
                plan.sessionId,
              )
            ) {
              return false;
            }
            if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey))
              return false;
            if (await ownerProcessActive(plan.sessionId, plan.sidecar))
              return false;
            if (
              isSessionBound(
                await boundSessionIdsAcrossHolders(effectiveHolders),
                plan.sessionId,
              )
            ) {
              return false;
            }
            const allowed = runtime.trusted && canContinue();
            // Only the post-binding pass (after beforeRemoval assigned
            // attemptSnapshot) precedes removeUserWorktree.
            if (allowed && attemptSnapshot !== undefined) {
              physicalRemovalEntered = true;
            }
            return allowed;
          },
        });
      } catch (error) {
        if (attemptSnapshot && !physicalRemovalEntered) {
          await clearRejectedAttemptBinding(
            plan,
            attemptSnapshot,
            false,
            isSessionLive,
            siblingSidecarDirs,
            isClaimWorkspaceLive.bind(undefined, registry),
          ).catch(() => undefined);
        }
        throw error;
      }
      if (outcome.removed) {
        return outcome.snapshot !== undefined ? 'removed' : 'skipped';
      }
      if (scopeDiscovery === 'disabled') {
        // Retention is off, so no sweep will ever prune this pair: discarding
        // it here is the only chance to reclaim the disk. Mirror the generic
        // path's order — the binding must be gone before the pair is dropped.
        // The pair is captured in the first guard pass, before `beforeRemoval`
        // assigns `attemptSnapshot`, so "no binding written yet" is already
        // cleared; requiring a binding here would strand the pair forever.
        // `discardPreservedAttemptSnapshot` still refuses a pair whose sidecar
        // carries a binding and re-verifies ownership.
        const cleared =
          attemptSnapshot === undefined ||
          (await clearRejectedAttemptBinding(
            plan,
            attemptSnapshot,
            outcome.removal !== undefined,
            isSessionLive,
            siblingSidecarDirs,
            isClaimWorkspaceLive.bind(undefined, registry),
          ).catch(() => false));
        if (
          cleared &&
          outcome.failed !== true &&
          outcome.snapshot?.checkoutMatchesCapture &&
          assertCurrentRuntime(registry, runtime, canContinue)
        ) {
          await discardPreservedAttemptSnapshot(
            runtime,
            registry,
            plan,
            outcome.snapshot,
            canContinue,
            isSessionLive,
            siblingSidecarDirs,
          );
        }
        return outcome.failed === true ? 'failed' : 'skipped';
      }
      if (scopeDiscovery === 'uncertain') {
        return outcome.failed === true ? 'failed' : 'skipped';
      }
      if (
        attemptSnapshot &&
        !(await clearRejectedAttemptBinding(
          plan,
          attemptSnapshot,
          outcome.removal !== undefined,
          isSessionLive,
          siblingSidecarDirs,
          isClaimWorkspaceLive.bind(undefined, registry),
        )) &&
        outcome.failed !== true
      ) {
        return 'skipped';
      }
      if (
        outcome.snapshot?.checkoutMatchesCapture &&
        assertCurrentRuntime(registry, runtime, canContinue)
      ) {
        await discardPreservedAttemptSnapshot(
          runtime,
          registry,
          plan,
          outcome.snapshot,
          canContinue,
          isSessionLive,
          siblingSidecarDirs,
        );
      }
      return outcome.failed === true ? 'failed' : 'skipped';
    });
  } finally {
    release();
  }
}

export async function sweepWorktreeRetentionOnce(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  canContinue: () => boolean = () => true,
  failureBackoff?: Map<string, RetentionFailureBackoff>,
  options?: {
    preloadedScopes?: RetentionScope[];
    pruneSnapshots?: boolean;
    coordination?: SharedRootCoordinationOptions;
    runtimeBaseIndex?: SessionRuntimeBaseIndex;
    idleGuard?: WorkspaceRetentionIdleGuard;
    forceRescan?: boolean;
  },
): Promise<
  WorktreeRetentionReport & {
    prunedSnapshots?: boolean;
    idleSkipped?: boolean;
  }
> {
  return withIdleGuardReset(options?.idleGuard, () =>
    runWithWorkspaceRuntimeStorage(runtime, () =>
      sweepWorktreeRetentionOnceInStorage(
        runtime,
        registry,
        coordinator,
        canContinue,
        failureBackoff,
        options,
      ),
    ),
  );
}

async function sweepWorktreeRetentionOnceInStorage(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  canContinue: () => boolean,
  failureBackoff?: Map<string, RetentionFailureBackoff>,
  options?: {
    preloadedScopes?: RetentionScope[];
    pruneSnapshots?: boolean;
    coordination?: SharedRootCoordinationOptions;
    runtimeBaseIndex?: SessionRuntimeBaseIndex;
    idleGuard?: WorkspaceRetentionIdleGuard;
    forceRescan?: boolean;
  },
): Promise<
  WorktreeRetentionReport & {
    prunedSnapshots?: boolean;
    idleSkipped?: boolean;
  }
> {
  const report: WorktreeRetentionReport & {
    prunedSnapshots?: boolean;
    idleSkipped?: boolean;
  } = {
    removed: [],
    skipped: [],
    issues: [],
  };
  const idleGuard = options?.idleGuard;
  const resetIdle = (): typeof report => {
    idleGuard?.reset();
    return report;
  };
  if (!runtime.trusted) {
    report.skipped.push('runtime is not trusted');
    return resetIdle();
  }
  await runtime.waitForBranchWorktreeRecovery?.();
  if (!assertCurrentRuntime(registry, runtime, canContinue)) {
    const entry = registry.getManagedEntryByWorkspaceId(runtime.workspaceId);
    writeStderrLine(
      `qwen serve: retention inactive workspace=${safeLogValue(runtime.workspaceCwd)} id=${safeLogValue(runtime.workspaceId)} state=${safeLogValue(entry?.state)} identityMatch=${safeLogValue(entry?.current?.runtime === runtime)} guardClosed=${safeLogValue(entry?.current?.guard.closed)}`,
    );
    report.skipped.push('runtime is not active');
    return resetIdle();
  }
  let scopes: RetentionScope[] | undefined;
  if (options?.preloadedScopes !== undefined) {
    if (!isRetentionSweepEnabled(readRetentionSettings(runtime))) {
      return resetIdle();
    }
    scopes = options.preloadedScopes;
  } else {
    scopes = await loadScopes(runtime, registry);
  }
  if (!scopes) return resetIdle();
  const admittedEntries = new Map(
    registry
      .listEntries()
      .map((entry) => [entry.workspaceId, entry.current?.runtime] as const),
  );
  const scope = scopes.find((candidate) => candidate.runtime === runtime);
  if (scope?.settingsError !== undefined) {
    report.skipped.push(
      `retention settings cannot be read for this root: ${scope.settingsError}`,
    );
    return resetIdle();
  }
  if (
    !scope?.root ||
    scopes.some(
      (candidate) =>
        !candidate.root &&
        (candidate.repoTop === undefined ||
          candidate.repoTop === scope.repoTop),
    )
  ) {
    report.skipped.push('management root cannot be uniquely attested');
    return resetIdle();
  }
  const sharedRoot = evaluateSharedRootCoordination(
    scope,
    scopes,
    options?.coordination,
  );
  if (sharedRoot.kind === 'settings-error') {
    report.skipped.push(
      `retention settings cannot be read for this root: ${sharedRoot.error}`,
    );
    return resetIdle();
  }
  if (sharedRoot.kind === 'refused') {
    report.skipped.push(sharedRoot.reason);
    return resetIdle();
  }
  const coordinated =
    sharedRoot.kind === 'coordinated' ? sharedRoot.context : undefined;
  const effectiveHolders: readonly RetentionScopeDescriptor[] = coordinated
    ? coordinated.repoSiblings
    : [scope];
  if (idleGuard && options?.forceRescan) {
    idleGuard.reset();
  }
  const preFsFingerprint = idleGuard
    ? await computeWorkspaceRetentionFsFingerprint({
        scope,
        registry,
        coordinated,
      })
    : undefined;
  if (
    idleGuard &&
    !options?.forceRescan &&
    !options?.pruneSnapshots &&
    (failureBackoff === undefined || failureBackoff.size === 0) &&
    preFsFingerprint !== undefined &&
    idleGuard.shouldSkip(preFsFingerprint, effectiveHolders, Date.now())
  ) {
    report.idleSkipped = true;
    return report;
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  let candidates: WorktreeCleanupPlan[];
  let presentSessionIds: ReadonlySet<string>;
  let referencedArchiveKeys: ReadonlySet<string>;
  let scannedDirectories: Array<{
    dir: string;
    archiveState: 'active' | 'archived';
  }>;
  let protectedBridgeIds: string[];
  let protectedBridgeCheckedStates: ReadonlyMap<string, string>;
  let bindingPersisted = false;
  let snapshotPruneChanged = false;
  try {
    try {
      const collected = await collectEligible(
        scope,
        registry,
        service,
        coordinator,
        report,
        coordinated,
        options?.runtimeBaseIndex,
      );
      candidates = collected.candidates;
      presentSessionIds = collected.presentSessionIds;
      referencedArchiveKeys = collected.referencedArchiveKeys;
      scannedDirectories = collected.scannedDirectories;
      protectedBridgeIds = collected.protectedBridgeIds;
      protectedBridgeCheckedStates = collected.protectedBridgeCheckedStates;
    } catch (error) {
      idleGuard?.reset();
      report.issues.push(
        error instanceof Error ? error.message : String(error),
      );
      return report;
    }
    writeStderrLine(
      `qwen serve: retention candidates workspace=${safeLogValue(runtime.workspaceCwd)} count=${candidates.length}`,
    );
    if (failureBackoff) {
      // Shed entries only for sessions that are really gone (their sidecar is
      // absent) or whose backoff is far past the maximum window. A session
      // merely absent from this sweep's candidates (pinned, live owner,
      // registered workspace) keeps its accumulated failure count.
      for (const [sessionId, entry] of failureBackoff) {
        const sidecarAbsent = !presentSessionIds.has(sessionId);
        const stale =
          Date.now() >= entry.retryAt + RETENTION_FAILURE_BACKOFF_MAX_MS;
        if (sidecarAbsent || stale) failureBackoff.delete(sessionId);
      }
    }
    const recordFailure = (sessionId: string) => {
      if (!failureBackoff) return;
      const failures = (failureBackoff.get(sessionId)?.failures ?? 0) + 1;
      const delay = Math.min(
        RETENTION_FAILURE_BACKOFF_BASE_MS * 2 ** (failures - 1),
        RETENTION_FAILURE_BACKOFF_MAX_MS,
      );
      failureBackoff.set(sessionId, {
        failures,
        retryAt: Date.now() + delay,
      });
      // The suppressed sweep is otherwise silent (it pushes nothing into
      // report.skipped/issues), so log each escalation once here — not per
      // tick — to keep "backed off, still over limit" distinguishable from
      // "converged".
      writeStderrLine(
        `qwen serve: worktree retention backed off session=${safeLogValue(sessionId)} failures=${failures} nextRetryMs=${delay}`,
      );
    };
    for (const plan of candidates) {
      if (!assertCurrentRuntime(registry, runtime, canContinue)) {
        report.skipped.push(`${plan.sessionId}: runtime drained`);
        continue;
      }
      // Re-read the limit for every candidate: a capture is minutes of work
      // on a large checkout, so retention may have been disabled
      // (`worktree.maxRetained: 0`) or raised since this sweep started.
      // Without this re-check the sweep kept capturing and removing remaining
      // candidates against a stale plan.
      let sweepSettings: ReturnType<typeof readRetentionSettings>;
      try {
        sweepSettings = readRetentionSettings(runtime);
      } catch (error) {
        report.issues.push(
          error instanceof Error ? error.message : String(error),
        );
        break;
      }
      if (!isRetentionSweepEnabled(sweepSettings)) {
        report.skipped.push('retention disabled during sweep');
        break;
      }
      if (
        sweepSettings.worktreeRoot.normalized !== scope.worktreeRoot.normalized
      ) {
        report.skipped.push('worktree.root retargeted during sweep');
        break;
      }
      if (sweepSettings.limit !== scope.limit) {
        report.skipped.push('retention limit changed during sweep');
        break;
      }
      const backoff = failureBackoff?.get(plan.sessionId);
      if (backoff !== undefined && Date.now() < backoff.retryAt) {
        continue;
      }
      try {
        const outcome = await removeRetainedCheckout(
          scope,
          registry,
          coordinator,
          plan,
          canContinue,
          () => {
            bindingPersisted = true;
          },
          coordinated,
          options?.coordination,
          admittedEntries,
        );
        if (outcome === 'removed') {
          failureBackoff?.delete(plan.sessionId);
          report.removed.push(plan.sessionId);
        } else if (outcome === 'disabled') {
          report.skipped.push('retention disabled during sweep');
          break;
        } else if (outcome === 'root-changed') {
          report.skipped.push('worktree.root retargeted during sweep');
          break;
        } else if (outcome === 'limit-changed') {
          report.skipped.push('retention limit changed during sweep');
          break;
        } else {
          if (outcome === 'failed') recordFailure(plan.sessionId);
          report.skipped.push(plan.sessionId);
        }
      } catch (error) {
        report.issues.push(
          `${plan.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        recordFailure(plan.sessionId);
      }
    }
    if (
      options?.pruneSnapshots &&
      scannedDirectories.length > 0 &&
      assertCurrentRuntime(registry, runtime, canContinue)
    ) {
      try {
        const pruned = await pruneWorktreeSnapshots({
          directories: scannedDirectories,
          referencedArchiveKeys,
          repoDir: scope.repoTop,
          withSnapshotConsumers: scope.repoTop
            ? (operation, resolvedRepoCommonDir) =>
                withWorkspaceSnapshotConsumers(
                  registry,
                  scope.repoTop!,
                  operation,
                  resolvedRepoCommonDir,
                )
            : undefined,
        });
        report.prunedSnapshots = true;
        if (pruned.removedFiles > 0) {
          snapshotPruneChanged = true;
          writeStderrLine(
            `qwen serve: worktree snapshot prune workspace=${safeLogValue(runtime.workspaceCwd)} removedGroups=${pruned.removedGroups} freedBytes=${pruned.freedBytes}`,
          );
        }
      } catch (error) {
        if (error instanceof WorktreeSnapshotPruneError) {
          if (error.partialReport.removedFiles > 0) {
            snapshotPruneChanged = true;
          }
          const { removedGroups, removedFiles, freedBytes } =
            error.partialReport;
          writeStderrLine(
            `qwen serve: worktree snapshot prune partial=true workspace=${safeLogValue(runtime.workspaceCwd)} removedGroups=${removedGroups} removedFiles=${removedFiles} freedBytes=${freedBytes}`,
          );
        }
        report.issues.push(
          `snapshot prune failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (idleGuard) {
      await idleGuard.finalizeAfterSweep({
        canEnterIdle:
          candidates.length === 0 &&
          report.removed.length === 0 &&
          report.issues.length === 0 &&
          !bindingPersisted &&
          !snapshotPruneChanged &&
          (failureBackoff === undefined || failureBackoff.size === 0),
        preFsFingerprint,
        fingerprintInput: { scope, registry, coordinated },
        effectiveHolders,
        protectedBridgeIds,
        protectedBridgeCheckedStates,
      });
    }
    return report;
  } finally {
    const catalogChanged =
      bindingPersisted ||
      snapshotPruneChanged ||
      report.removed.length > 0 ||
      report.skipped.some((entry) =>
        entry.startsWith('worktree removal record reconciled from snapshot: '),
      );
    if (catalogChanged) {
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      if (assertCurrentRuntime(registry, runtime, canContinue)) {
        runtime.bridge.markSessionCatalogChanged?.();
      }
    }
  }
}

export const DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS = 30_000;

export interface StartWorktreeRetentionOptions {
  initialDelayMs?: number;
}

export interface WorktreeRetentionController {
  stop: () => Promise<void>;
  readonly activeWork: boolean;
}

export function startWorktreeRetention(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  intervalMsOrOptions:
    | number
    | StartWorktreeRetentionOptions = RETENTION_INTERVAL_MS,
): WorktreeRetentionController {
  const intervalMs =
    typeof intervalMsOrOptions === 'number'
      ? intervalMsOrOptions
      : RETENTION_INTERVAL_MS;
  const resolvedOptions =
    intervalMsOrOptions !== null && typeof intervalMsOrOptions === 'object'
      ? intervalMsOrOptions
      : undefined;
  writeStderrLine(
    `qwen serve: worktree retention scheduler start workspace=${safeLogValue(runtime.workspaceCwd)}`,
  );
  invalidateRetentionRepoTopCache(registry, runtime.workspaceCwd);
  const idleGuard = new WorkspaceRetentionIdleGuard(intervalMs);
  const controller = registerWorkspaceRetention<
    RetentionScope,
    RetentionFailureBackoff,
    SessionRuntimeBaseIndex
  >(
    registry,
    {
      runtime,
      coordinator,
      intervalMs,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => isRetentionSweepEnabled(readRetentionSettings(runtime)),
      runSweep: async (
        preloadedScopes,
        canContinue,
        failureBackoff,
        shouldPruneSnapshots,
        coordination,
        cycleOptions,
      ) => {
        const result = await sweepWorktreeRetentionOnce(
          runtime,
          registry,
          coordinator,
          canContinue,
          failureBackoff,
          {
            preloadedScopes,
            pruneSnapshots: shouldPruneSnapshots,
            coordination,
            runtimeBaseIndex: cycleOptions?.cycleContext,
            idleGuard,
            forceRescan: cycleOptions?.freshDiscovery === true,
          },
        );
        return {
          skipped: result.skipped,
          issues: result.issues,
          prunedSnapshots: result.prunedSnapshots === true,
          idleSkipped: result.idleSkipped === true,
        };
      },
    },
    {
      discoverScopes: (targetRegistry, options) =>
        discoverRegistryRetentionScopes(targetRegistry, {
          cacheMode: options?.fresh ? 'refresh' : 'use',
        }),
      snapshotPruneIntervalMs: SNAPSHOT_PRUNE_INTERVAL_MS,
      createCycleContext: () => createSessionRuntimeBaseIndex(),
    },
    resolvedOptions,
  );
  return {
    get activeWork() {
      return controller.activeWork;
    },
    stop: async () => {
      try {
        await controller.stop();
      } finally {
        invalidateRetentionRepoTopCache(registry, runtime.workspaceCwd);
      }
    },
  };
}
