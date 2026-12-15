/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import { collectBoundSessionIds } from '../scheduled-task-keepalive.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { sessionLiveOnBridge } from './session-archive.js';
import { isBridgeSessionRetirementFenced } from './session-list.js';
import { resolveManagedWorktreePath } from './worktree-snapshot-binding.js';

export interface RetentionScopeDescriptor {
  readonly runtime: WorkspaceRuntime;
  readonly repoTop: string | undefined;
  readonly root: string | undefined;
  readonly limit: number;
  readonly settingsError?: string;
  readonly sharedWithNonActive?: boolean;
  readonly nonActiveRepoSiblings?: readonly WorkspaceRuntime[];
}

export interface SharedRootCoordinationOptions {
  readonly coordinatedRoots: ReadonlySet<string>;
  readonly isCoordinatedHoldersRegistered: (
    root: string,
    holders: readonly RetentionScopeDescriptor[],
  ) => boolean;
}

export interface CoordinatedSharedRootContext {
  readonly root: string;
  readonly repoTop: string;
  readonly holders: readonly RetentionScopeDescriptor[];
  readonly repoSiblings: readonly RetentionScopeDescriptor[];
  readonly siblingSidecarDirs: readonly string[];
}

/**
 * Single-line refusal reason for the trust veto. Kept distinct from the
 * shared-root reason so an operator paged on "retention stopped" is not sent
 * chasing a root collision that does not exist.
 */
export const UNTRUSTED_REPO_SIBLING_REASON =
  'a sibling workspace in this repository is not trusted';

export type SharedRootEvaluation =
  | { readonly kind: 'unique' }
  | {
      readonly kind: 'coordinated';
      readonly context: CoordinatedSharedRootContext;
    }
  | { readonly kind: 'settings-error'; readonly error: string }
  | { readonly kind: 'refused'; readonly reason: string };

function normalizeChatsDirKey(dir: string): string {
  const resolved = resolveManagedWorktreePath(dir);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

export function workspaceChatsDirs(
  runtime: WorkspaceRuntime,
): readonly [string, string] {
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  return [
    path.dirname(service.getWorktreeSessionPathForArchiveState('', 'active')),
    path.dirname(service.getWorktreeSessionPathForArchiveState('', 'archived')),
  ] as const;
}

export function hasDistinctWorkspaceChatsDirs(
  scopes: readonly RetentionScopeDescriptor[],
): boolean {
  const seen = new Set<string>();
  for (const scope of scopes) {
    const [activeDir, archivedDir] = workspaceChatsDirs(scope.runtime);
    const activeKey = normalizeChatsDirKey(activeDir);
    const archivedKey = normalizeChatsDirKey(archivedDir);
    if (
      seen.has(activeKey) ||
      seen.has(archivedKey) ||
      activeKey === archivedKey
    ) {
      return false;
    }
    seen.add(activeKey);
    seen.add(archivedKey);
  }
  return true;
}

export function isClaimWorkspaceLive(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): boolean {
  return registry.getByWorkspaceCwd(workspaceCwd) !== undefined;
}

/** A registered workspace inside the checkout blocks destructive cleanup. */
export function hasRegisteredWorkspaceInsideCheckout(
  registry: WorkspaceRegistry,
  checkoutPath: string,
): boolean {
  const foldsCase =
    process.platform === 'win32' || process.platform === 'darwin';
  const normalizePath = (value: string) =>
    foldsCase ? value.toLowerCase() : value;
  const realCheckout = normalizePath(resolveManagedWorktreePath(checkoutPath));
  for (const entry of registry.listEntries()) {
    const realWorkspace = normalizePath(
      resolveManagedWorktreePath(entry.workspaceCwd),
    );
    if (
      realWorkspace === realCheckout ||
      realWorkspace.startsWith(realCheckout + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

export function collectSiblingSidecarDirs(
  siblingHolders: ReadonlyArray<RetentionScopeDescriptor | WorkspaceRuntime>,
): string[] {
  const dirs: string[] = [];
  for (const holder of siblingHolders) {
    const runtime = 'runtime' in holder ? holder.runtime : holder;
    const [activeDir, archivedDir] = workspaceChatsDirs(runtime);
    dirs.push(activeDir, archivedDir);
  }
  return dirs;
}

/** Includes non-active registry entries whose records remain on disk. */
export function collectRepoHistorySidecarDirs(
  scope: RetentionScopeDescriptor & {
    repoSiblings?: readonly RetentionScopeDescriptor[];
  },
  runtime: WorkspaceRuntime,
): string[] {
  return [
    ...new Set(
      collectSiblingSidecarDirs([
        ...(scope.repoSiblings ?? [scope]).filter(
          (sibling) => sibling.runtime !== runtime,
        ),
        ...(scope.nonActiveRepoSiblings ?? []),
      ]),
    ),
  ];
}

export function mergeRepoSiblingDirs(
  freshScopes: readonly RetentionScopeDescriptor[],
  existingDirs: readonly string[],
  repoTop: string,
  runtime: WorkspaceRuntime,
): string[] {
  const repoSiblings = freshScopes.filter(
    (candidate) => candidate.repoTop === repoTop,
  );
  const holders = [
    ...repoSiblings,
    ...repoSiblings.flatMap(
      (candidate) => candidate.nonActiveRepoSiblings ?? [],
    ),
  ];
  return [
    ...new Set([
      ...existingDirs,
      ...collectSiblingSidecarDirs(
        holders.filter(
          (holder) =>
            ('runtime' in holder ? holder.runtime : holder) !== runtime,
        ),
      ),
    ]),
  ];
}

export function formatRetentionScopeLogSignature(
  scopes: readonly RetentionScopeDescriptor[],
): string {
  return JSON.stringify(
    scopes.map((scope) => ({
      id: scope.runtime.workspaceId,
      primary: scope.runtime.primary,
      trusted: scope.runtime.trusted,
      root: scope.root,
      limit: scope.limit,
      ...(scope.settingsError !== undefined
        ? { settingsError: scope.settingsError }
        : {}),
    })),
  );
}

/**
 * A removed sibling disappears from fresh scopes but leaves its chats on disk.
 * Keep both admission and fresh sidecar directories visible, and separately
 * report whether fresh discovery still contains the exact admitted id set.
 */
export interface UniqueSiblingSidecars {
  unchanged: boolean;
  trusted: boolean;
  dirs: string[];
}

export function resolveUniqueSiblingSidecars(
  admitted: readonly RetentionScopeDescriptor[],
  fresh: readonly RetentionScopeDescriptor[],
  runtime: WorkspaceRuntime,
): UniqueSiblingSidecars {
  const admittedIds = new Set(
    admitted.map((sibling) => sibling.runtime.workspaceId),
  );
  const unchanged =
    admitted.length === fresh.length &&
    fresh.every((sibling) => admittedIds.has(sibling.runtime.workspaceId));
  const dirs = [
    ...new Set([
      ...collectSiblingSidecarDirs(
        admitted.filter((sibling) => sibling.runtime !== runtime),
      ),
      ...collectSiblingSidecarDirs(
        fresh.filter((sibling) => sibling.runtime !== runtime),
      ),
    ]),
  ];
  return { unchanged, trusted: repoSiblingsTrusted(fresh), dirs };
}

export function freshUniqueSiblingSidecars(
  coordinated: CoordinatedSharedRootContext | undefined,
  scope: RetentionScopeDescriptor & {
    repoSiblings?: readonly RetentionScopeDescriptor[];
  },
  freshScopes: readonly RetentionScopeDescriptor[],
): UniqueSiblingSidecars | undefined {
  if (coordinated !== undefined || scope.repoTop === undefined) {
    return undefined;
  }
  const result = resolveUniqueSiblingSidecars(
    scope.repoSiblings ?? [scope],
    freshScopes.filter((candidate) => candidate.repoTop === scope.repoTop),
    scope.runtime,
  );
  return {
    ...result,
    dirs: mergeRepoSiblingDirs(
      freshScopes,
      result.dirs,
      scope.repoTop,
      scope.runtime,
    ),
  };
}

/**
 * Trust arm of the shared fence, named so the unique-root classification and the
 * full predicate below cannot drift apart: a sibling that lost trust drops its
 * workspace settings layer, so its effective root can fall back to the default
 * while its sidecars still name checkouts under a custom root.
 */
export function repoSiblingsTrusted(
  repoSiblings: readonly RetentionScopeDescriptor[],
): boolean {
  return repoSiblings.every((sibling) => sibling.runtime.trusted);
}

/**
 * Single fail-closed fence for every shared-root admission path: scheduler
 * pre-computation, per-scope evaluation, pre-removal re-verification, and the
 * locked pre-capture sibling re-check all delegate here, so a new fence cannot
 * be added to one path and silently missed by the others.
 */
export function repoSiblingsSweepable(
  repoSiblings: readonly RetentionScopeDescriptor[],
): boolean {
  return (
    repoSiblingsTrusted(repoSiblings) &&
    repoSiblings.every(
      (sibling) =>
        sibling.settingsError === undefined &&
        !sibling.sharedWithNonActive &&
        sibling.root !== undefined,
    )
  );
}

/** Every holder of a shared root must belong to the repo and opt in. */
export function rootHoldersSweepable(
  holders: readonly RetentionScopeDescriptor[],
  repoTop: string,
): boolean {
  return (
    holders.length > 0 &&
    holders.every((holder) => holder.repoTop === repoTop && holder.limit > 0)
  );
}

/**
 * Resolves each sibling's live runtime from the registry before a fence reads
 * `trusted`. Production revokes trust by activating a replacement runtime
 * (`trusted` is readonly), so an admission-time descriptor keeps reporting the
 * old object's `trusted: true` forever. Returns undefined when any sibling is
 * gone, no longer active, or guarded closed — all of which must veto.
 */
export function resolveLiveRepoSiblings(
  siblings: readonly RetentionScopeDescriptor[],
  registry: WorkspaceRegistry,
): RetentionScopeDescriptor[] | undefined {
  const live: RetentionScopeDescriptor[] = [];
  for (const sibling of siblings) {
    const entry = registry.getManagedEntryByWorkspaceId(
      sibling.runtime.workspaceId,
    );
    const generation = entry?.current;
    const liveRuntime = generation?.runtime;
    if (
      entry?.state !== 'active' ||
      !generation ||
      !liveRuntime ||
      generation.guard.closed
    ) {
      return undefined;
    }
    live.push({ ...sibling, runtime: liveRuntime });
  }
  return live;
}

/**
 * Re-reads sibling retention settings under the caller's lock so an opt-out or
 * unreadable configuration appearing after capture began still vetoes removal.
 * `readSettings` is injected because the settings reader lives in the retention
 * module that imports this one.
 */
export function refreshSiblingRetentionSettings(
  siblings: readonly RetentionScopeDescriptor[],
  readSettings: (runtime: WorkspaceRuntime) => { limit: number },
): RetentionScopeDescriptor[] {
  return siblings.map((sibling) => {
    try {
      const { limit } = readSettings(sibling.runtime);
      return { ...sibling, limit, settingsError: undefined };
    } catch (error) {
      return {
        ...sibling,
        settingsError: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/**
 * Determines which shared management roots are eligible for coordinated serial
 * sweeping by the shared retention scheduler. Every sibling sharing the same
 * repository must be active, trusted, and have valid settings, and every
 * sibling sharing the management root must be registered in the scheduler with
 * `limit > 0` and distinct `chats/` storage directories.
 */
export function computeCoordinatedSharedRoots(
  scopes: readonly RetentionScopeDescriptor[],
  isRegisteredActiveRuntime: (runtime: WorkspaceRuntime) => boolean,
): Set<string> {
  const byRoot = new Map<string, RetentionScopeDescriptor[]>();
  const byRepoTop = new Map<string, RetentionScopeDescriptor[]>();
  for (const scope of scopes) {
    if (scope.repoTop !== undefined) {
      let repoList = byRepoTop.get(scope.repoTop);
      if (!repoList) {
        repoList = [];
        byRepoTop.set(scope.repoTop, repoList);
      }
      repoList.push(scope);
    }
    if (scope.root !== undefined) {
      let rootList = byRoot.get(scope.root);
      if (!rootList) {
        rootList = [];
        byRoot.set(scope.root, rootList);
      }
      rootList.push(scope);
    }
  }

  const coordinated = new Set<string>();
  for (const [root, holders] of byRoot) {
    if (holders.length <= 1) continue;
    const repoTop = holders[0]?.repoTop;
    if (
      repoTop === undefined ||
      holders.some((holder) => holder.repoTop !== repoTop)
    ) {
      continue;
    }
    const repoSiblings = byRepoTop.get(repoTop) ?? [];
    if (!repoSiblingsSweepable(repoSiblings)) {
      continue;
    }
    if (
      !rootHoldersSweepable(holders, repoTop) ||
      holders.some((holder) => !isRegisteredActiveRuntime(holder.runtime))
    ) {
      continue;
    }
    if (!hasDistinctWorkspaceChatsDirs(repoSiblings)) {
      continue;
    }
    coordinated.add(root);
  }
  return coordinated;
}

export function evaluateSharedRootCoordination(
  scope: RetentionScopeDescriptor,
  allScopes: readonly RetentionScopeDescriptor[],
  coordination?: SharedRootCoordinationOptions,
): SharedRootEvaluation {
  if (scope.root === undefined) {
    return {
      kind: 'refused',
      reason: 'management root cannot be uniquely attested',
    };
  }
  const holders = allScopes.filter(
    (candidate) => candidate.root === scope.root,
  );
  const holderSettingsError = holders.find(
    (candidate) => candidate.settingsError !== undefined,
  )?.settingsError;
  if (holderSettingsError !== undefined) {
    return { kind: 'settings-error', error: holderSettingsError };
  }
  if (
    holders.length === 1 &&
    holders[0]?.runtime === scope.runtime &&
    !scope.sharedWithNonActive
  ) {
    // A sibling that lost trust drops its workspace settings layer, so its
    // effective root can fall back to the default and leave this holder
    // "unique" while its sidecars still name checkouts under the custom root.
    if (
      scope.repoTop !== undefined &&
      !repoSiblingsTrusted(
        allScopes.filter((candidate) => candidate.repoTop === scope.repoTop),
      )
    ) {
      return { kind: 'refused', reason: UNTRUSTED_REPO_SIBLING_REASON };
    }
    return { kind: 'unique' };
  }
  if (
    coordination === undefined ||
    !coordination.coordinatedRoots.has(scope.root) ||
    scope.sharedWithNonActive ||
    scope.repoTop === undefined
  ) {
    return { kind: 'refused', reason: 'management root is shared' };
  }
  const repoSiblings = allScopes.filter(
    (candidate) => candidate.repoTop === scope.repoTop,
  );
  const repoSettingsError = repoSiblings.find(
    (candidate) => candidate.settingsError !== undefined,
  )?.settingsError;
  if (repoSettingsError !== undefined) {
    return { kind: 'settings-error', error: repoSettingsError };
  }
  if (
    holders.length <= 1 ||
    !holders.some((candidate) => candidate.runtime === scope.runtime) ||
    !rootHoldersSweepable(holders, scope.repoTop) ||
    !repoSiblingsSweepable(repoSiblings) ||
    !hasDistinctWorkspaceChatsDirs(repoSiblings) ||
    !coordination.isCoordinatedHoldersRegistered(scope.root, holders)
  ) {
    return { kind: 'refused', reason: 'management root is shared' };
  }
  const siblingHolders = repoSiblings.filter(
    (sibling) => sibling.runtime !== scope.runtime,
  );
  return {
    kind: 'coordinated',
    context: {
      root: scope.root,
      repoTop: scope.repoTop,
      holders,
      repoSiblings,
      siblingSidecarDirs: collectSiblingSidecarDirs(siblingHolders),
    },
  };
}

export function verifyCoordinatedSharedRootUnchanged(
  expected: CoordinatedSharedRootContext,
  freshScopes: readonly RetentionScopeDescriptor[],
  coordination?: SharedRootCoordinationOptions,
): boolean {
  if (coordination === undefined) return false;
  const repoSiblings = freshScopes.filter(
    (candidate) => candidate.repoTop === expected.repoTop,
  );
  const expectedRepoRuntimes = new Set(
    expected.repoSiblings.map((sibling) => sibling.runtime),
  );
  if (
    repoSiblings.length !== expected.repoSiblings.length ||
    repoSiblings.some(
      (sibling) => !expectedRepoRuntimes.has(sibling.runtime),
    ) ||
    !repoSiblingsSweepable(repoSiblings)
  ) {
    return false;
  }
  const freshHolders = freshScopes.filter(
    (candidate) => candidate.root === expected.root,
  );
  if (freshHolders.length !== expected.holders.length) {
    return false;
  }
  const expectedRuntimes = new Set(expected.holders.map((h) => h.runtime));
  if (
    !rootHoldersSweepable(freshHolders, expected.repoTop) ||
    freshHolders.some((holder) => !expectedRuntimes.has(holder.runtime))
  ) {
    return false;
  }
  if (!hasDistinctWorkspaceChatsDirs(repoSiblings)) {
    return false;
  }
  return coordination.isCoordinatedHoldersRegistered(
    expected.root,
    freshHolders,
  );
}

export function isSessionLiveAcrossHolders(
  holders: readonly RetentionScopeDescriptor[],
  sessionId: string,
): boolean {
  return holders.some((holder) =>
    sessionLiveOnBridge(holder.runtime.bridge, sessionId),
  );
}

export function isSessionRetirementFencedAcrossHolders(
  holders: readonly RetentionScopeDescriptor[],
  sessionId: string,
): boolean {
  return holders.some((holder) =>
    isBridgeSessionRetirementFenced(holder.runtime.bridge, sessionId),
  );
}

export function createPinnedAcrossHoldersChecker(
  holders: readonly RetentionScopeDescriptor[],
): (sessionId: string) => Promise<boolean> {
  const organizations = holders.map((holder) => ({
    runtime: holder.runtime,
    organization: runWithWorkspaceRuntimeStorage(
      holder.runtime,
      () => new SessionOrganizationService(holder.runtime.workspaceCwd),
    ),
  }));
  return async (sessionId: string): Promise<boolean> => {
    for (const { runtime, organization } of organizations) {
      const pinned = await runWithWorkspaceRuntimeStorage(runtime, () =>
        organization.isSessionPinnedStrict(sessionId),
      );
      if (pinned) return true;
    }
    return false;
  };
}

export async function boundSessionIdsAcrossHolders(
  holders: readonly RetentionScopeDescriptor[],
): Promise<ReadonlySet<string>> {
  const bound = new Set<string>();
  for (const holder of holders) {
    const tasks = await runWithWorkspaceRuntimeStorage(holder.runtime, () =>
      readCronTasks(holder.runtime.workspaceCwd),
    );
    for (const id of collectBoundSessionIds(tasks)) {
      bound.add(id);
      bound.add(normalizeSessionIdForLookup(id));
    }
  }
  return bound;
}
