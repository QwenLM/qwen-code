/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { SessionServiceOptions } from '@qwen-code/qwen-code-core';
import {
  isMissingSnapshotGitBackend,
  isMissingSnapshotWorkspace,
  isNonGitSnapshotAnchorError,
  worktreeSnapshotAnchorKey,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import {
  restoreDetachedSnapshotAnchorCommit,
  SnapshotAnchorRestoreError,
  WorktreeSnapshotPruneError,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import {
  getGlobalQwenDirLite,
  resolveConfigPathLite,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { resolveRuntimeWorktreeRootSetting } from './server/worktree-root.js';
import type { PersistedWorkspaceHistory } from './persisted-workspace-history.js';

export function runWithWorkspaceRuntimeStorage<T>(
  runtime: Pick<WorkspaceRuntime, 'sessionRuntimeBaseDir'>,
  fn: () => T,
): T {
  return Storage.runWithResolvedRuntimeBaseDir(
    runtime.sessionRuntimeBaseDir,
    fn,
  );
}

export function createWorkspaceRuntimeSessionService(
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  options: Omit<
    SessionServiceOptions,
    'runtimeBaseDir' | 'allowPersistedIndexCache'
  > = {},
): SessionService {
  const worktreeRoot =
    options.worktreeRoot ??
    ('env' in runtime && runtime.env !== undefined
      ? resolveRuntimeWorktreeRootSetting(runtime)
      : undefined);
  return new SessionService(runtime.workspaceCwd, {
    ...options,
    allowPersistedIndexCache: !('assertCurrent' in runtime) && runtime.trusted,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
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

export type SnapshotConsumerOperation<T> = (
  directories: readonly string[] | undefined,
  canUnanchor: () => boolean,
  repositoryState?: 'git' | 'non-git' | 'unknown',
  resolveUnassignedIntents?: () => Promise<boolean>,
) => Promise<T>;

export type WorkspaceSnapshotConsumerIntent = (() => void) & {
  repoCommonDir?: string;
  knownNonGit?: boolean;
};

const unassignedMembershipIntents = new WeakMap<WorkspaceRegistry, number>();
const repoMembershipIntents = new WeakMap<
  WorkspaceRegistry,
  Map<string, number>
>();
const unassignedIntentWaiters = new WeakMap<
  WorkspaceRegistry,
  Set<() => void>
>();

const retainedSnapshotRegistrations = new WeakMap<
  WorkspaceRegistry,
  Map<string, Map<string | undefined, Set<WorkspaceSnapshotConsumerIntent>>>
>();

function beginSnapshotMembershipIntent(registry: WorkspaceRegistry): {
  bindCommonDir(commonDir: string): void;
  release(): void;
} {
  unassignedMembershipIntents.set(
    registry,
    (unassignedMembershipIntents.get(registry) ?? 0) + 1,
  );
  let unknownReleased = false;
  const notifyIfUnknownIdle = () => {
    if (unknownReleased) return;
    unknownReleased = true;
    if ((unassignedMembershipIntents.get(registry) ?? 0) > 1) {
      unassignedMembershipIntents.set(
        registry,
        unassignedMembershipIntents.get(registry)! - 1,
      );
      return;
    }
    unassignedMembershipIntents.delete(registry);
    const waiters = unassignedIntentWaiters.get(registry);
    if (!waiters) return;
    unassignedIntentWaiters.delete(registry);
    for (const wake of waiters) wake();
  };
  let releaseKnown: (() => void) | undefined;
  let released = false;
  return {
    bindCommonDir(commonDir) {
      if (released) return;
      releaseKnown?.();
      const counts = repoMembershipIntents.get(registry) ?? new Map();
      repoMembershipIntents.set(registry, counts);
      counts.set(commonDir, (counts.get(commonDir) ?? 0) + 1);
      let knownReleased = false;
      releaseKnown = () => {
        if (knownReleased) return;
        knownReleased = true;
        if ((counts.get(commonDir) ?? 0) > 1) {
          counts.set(commonDir, counts.get(commonDir)! - 1);
        } else {
          counts.delete(commonDir);
        }
      };
      notifyIfUnknownIdle();
    },
    release() {
      if (released) return;
      released = true;
      releaseKnown?.();
      notifyIfUnknownIdle();
    },
  };
}

export async function acquireWorkspaceSnapshotConsumerIntent(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): Promise<WorkspaceSnapshotConsumerIntent> {
  const intent = beginSnapshotMembershipIntent(registry);
  const release = intent.release as WorkspaceSnapshotConsumerIntent;
  try {
    const commonDir = await worktreeSnapshotAnchorKey(workspaceCwd);
    intent.bindCommonDir(commonDir);
    release.repoCommonDir = commonDir;
  } catch (error) {
    if (isNonGitSnapshotAnchorError(error)) {
      release.knownNonGit = true;
    } else if (!isMissingSnapshotGitBackend(error)) {
      intent.release();
      throw error;
    }
  }
  return release;
}

export function retainWorkspaceSnapshotConsumerIntent(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
  intent: WorkspaceSnapshotConsumerIntent,
): boolean {
  if (intent.repoCommonDir === undefined) {
    if (!intent.knownNonGit) {
      markWorkspaceSnapshotConsumerHistoryUnavailable(registry);
    }
    return false;
  }
  let workspaces = retainedSnapshotRegistrations.get(registry);
  if (!workspaces) {
    workspaces = new Map();
    retainedSnapshotRegistrations.set(registry, workspaces);
  }
  let repos = workspaces.get(workspaceCwd);
  if (!repos) {
    repos = new Map();
    workspaces.set(workspaceCwd, repos);
  }
  const intents = repos.get(intent.repoCommonDir) ?? new Set();
  intents.add(intent);
  repos.set(intent.repoCommonDir, intents);
  return true;
}

function releaseRetainedSnapshotRegistration(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
  repoCommonDir?: string,
): void {
  const repos = retainedSnapshotRegistrations.get(registry);
  const byRepo = repos?.get(workspaceCwd);
  if (!byRepo) return;
  const matching =
    repoCommonDir === undefined
      ? [...byRepo.values()]
      : [byRepo.get(repoCommonDir)];
  if (repoCommonDir === undefined) {
    repos?.delete(workspaceCwd);
  } else if (matching[0]) {
    byRepo.delete(repoCommonDir);
  }
  for (const intents of matching) {
    for (const intent of intents ?? []) intent();
  }
}

function waitForUnassignedSnapshotIntents(
  registry: WorkspaceRegistry,
): Promise<boolean> {
  if ((unassignedMembershipIntents.get(registry) ?? 0) === 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const waiters = unassignedIntentWaiters.get(registry) ?? new Set();
    unassignedIntentWaiters.set(registry, waiters);
    waiters.add(() => resolve(true));
  });
}

const snapshotMembershipTails = new WeakMap<
  WorkspaceRegistry,
  Map<string, Promise<void>>
>();

const pendingAnchorRestores = new WeakMap<
  WorkspaceRegistry,
  Map<string, Map<string, SnapshotAnchorRestoreError>>
>();

const snapshotHistoryUnavailable = new WeakSet<WorkspaceRegistry>();

export function markWorkspaceSnapshotConsumerHistoryUnavailable(
  registry: WorkspaceRegistry,
): void {
  snapshotHistoryUnavailable.add(registry);
}

export function isWorkspaceSnapshotConsumerHistoryUnavailable(
  registry: WorkspaceRegistry,
): boolean {
  return snapshotHistoryUnavailable.has(registry);
}

async function withSnapshotMembership<T>(
  registry: WorkspaceRegistry,
  repoDir: string,
  operation: (
    repoCommonDir: string | undefined,
    backendUnavailable: boolean,
    workspaceMissing?: boolean,
  ) => Promise<T>,
  registrationMutation = false,
  resolvedRepoCommonDir?: string,
): Promise<T> {
  const intent = registrationMutation
    ? beginSnapshotMembershipIntent(registry)
    : undefined;
  let repoCommonDir = resolvedRepoCommonDir;
  try {
    repoCommonDir ??= await worktreeSnapshotAnchorKey(repoDir);
  } catch (error) {
    if (isMissingSnapshotGitBackend(error)) {
      try {
        return await operation(
          undefined,
          true,
          await isMissingSnapshotWorkspace(repoDir),
        );
      } finally {
        intent?.release();
      }
    }
    if (!isNonGitSnapshotAnchorError(error)) {
      intent?.release();
      throw error;
    }
    try {
      return await operation(undefined, false);
    } finally {
      intent?.release();
    }
  }
  intent?.bindCommonDir(repoCommonDir);
  const queues = snapshotMembershipTails.get(registry) ?? new Map();
  snapshotMembershipTails.set(registry, queues);
  const previous = queues.get(repoCommonDir) ?? Promise.resolve();
  const task = previous
    .then(async () => {
      const pending = pendingAnchorRestores.get(registry)?.get(repoCommonDir);
      for (const [ref, error] of pending ?? []) {
        try {
          await restoreDetachedSnapshotAnchorCommit(
            error.repoDir,
            error.sessionId,
            error.previousObject,
          );
        } catch (restoreError) {
          if (
            restoreError instanceof SnapshotAnchorRestoreError &&
            !restoreError.retryable
          ) {
            pending?.delete(ref);
          }
          throw restoreError;
        }
        pending?.delete(ref);
      }
      return operation(repoCommonDir, false);
    })
    .catch((error: unknown) => {
      const pendingErrors: unknown[] = [
        error instanceof WorktreeSnapshotPruneError ? error.cause : error,
      ];
      const failures: SnapshotAnchorRestoreError[] = [];
      for (let index = 0; index < pendingErrors.length; index++) {
        const candidate = pendingErrors[index];
        if (candidate instanceof SnapshotAnchorRestoreError) {
          failures.push(candidate);
        } else if (candidate instanceof WorktreeSnapshotPruneError) {
          pendingErrors.push(candidate.cause);
        } else if (candidate instanceof AggregateError) {
          pendingErrors.push(...candidate.errors);
        }
      }
      for (const failure of failures) {
        if (!(failure instanceof SnapshotAnchorRestoreError)) continue;
        if (!failure.retryable) continue;
        const byRepo = pendingAnchorRestores.get(registry) ?? new Map();
        pendingAnchorRestores.set(registry, byRepo);
        const byRef = byRepo.get(repoCommonDir) ?? new Map();
        byRepo.set(repoCommonDir, byRef);
        byRef.set(failure.ref, failure);
      }
      throw error;
    })
    .finally(() => intent?.release());
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  queues.set(repoCommonDir, tail);
  try {
    return await task;
  } finally {
    if (queues.get(repoCommonDir) === tail) queues.delete(repoCommonDir);
    intent?.release();
  }
}

// Preserve only the store; primary replacement must not depend on the active
// primary getter or retain a disposed bridge or generation guard.
const snapshotRegistrationStores = new WeakMap<
  WorkspaceRegistry,
  WorkspaceRegistrationStore
>();

export function prepareWorkspaceSnapshotRegistrationStore(
  registry: WorkspaceRegistry,
): WorkspaceRegistrationStore | undefined {
  const cached = snapshotRegistrationStores.get(registry);
  if (cached) return cached;
  if (registry.primaryEntry === undefined) {
    snapshotHistoryUnavailable.add(registry);
    return undefined;
  }
  const runtime = registry.primaryEntry.current?.runtime;
  if (!runtime) return undefined;
  const env =
    runtime.env?.effectiveEnv ??
    (runtime.env?.mode === 'parent-process' ? process.env : undefined);
  if (!env) return undefined;
  const configuredHome = env['QWEN_HOME'];
  const home = env['HOME'] ?? env['USERPROFILE'];
  const qwenHome =
    configuredHome === ''
      ? getGlobalQwenDirLite(env)
      : (configuredHome ?? (home ? path.join(home, '.qwen') : undefined));
  if (qwenHome === undefined) {
    if (runtime.env.mode !== 'parent-process') return undefined;
    const store = new WorkspaceRegistrationStore(runtime.workspaceCwd);
    snapshotRegistrationStores.set(registry, store);
    return store;
  }
  const store = new WorkspaceRegistrationStore(
    runtime.workspaceCwd,
    resolveConfigPathLite(qwenHome),
  );
  snapshotRegistrationStores.set(registry, store);
  return store;
}

export function withWorkspaceSnapshotConsumers<T>(
  registry: WorkspaceRegistry,
  repoDir: string,
  operation: SnapshotConsumerOperation<T>,
  resolvedRepoCommonDir?: string,
): Promise<T> {
  return withSnapshotMembership(
    registry,
    repoDir,
    async (repoCommonDir, backendUnavailable, workspaceMissing) => {
      if (repoCommonDir === undefined) {
        return operation(
          undefined,
          () => false,
          backendUnavailable && !workspaceMissing ? 'unknown' : 'non-git',
        );
      }
      if (snapshotHistoryUnavailable.has(registry)) {
        return operation(undefined, () => false, 'unknown');
      }
      const store = prepareWorkspaceSnapshotRegistrationStore(registry);
      if (!store) return operation(undefined, () => false, 'unknown');
      const history = await store.readSnapshotConsumerHistory();
      if (!history.complete) {
        return operation(undefined, () => false, 'unknown');
      }
      const revision = registry.revision;
      const entries = registry.listAllEntries();
      const directories = new Set<string>();
      for (const entry of entries) {
        if (entry.internal) continue;
        const runtime = entry.current?.runtime;
        if (
          runtime === undefined ||
          (entry.state !== 'active' && entry.state !== 'draining')
        ) {
          return operation(undefined, () => false, 'unknown');
        }
        let runtimeRepoKey: string | undefined = repoCommonDir;
        try {
          runtimeRepoKey =
            runtime.workspaceCwd === repoDir
              ? repoCommonDir
              : await worktreeSnapshotAnchorKey(runtime.workspaceCwd);
        } catch (error) {
          if (
            isNonGitSnapshotAnchorError(error) ||
            (isMissingSnapshotGitBackend(error) &&
              (await isMissingSnapshotWorkspace(runtime.workspaceCwd)))
          ) {
            for (const directory of workspaceChatsDirs(runtime)) {
              directories.add(directory);
            }
            continue;
          }
          throw error;
        }
        if (runtimeRepoKey !== repoCommonDir) continue;
        for (const directory of workspaceChatsDirs(runtime)) {
          directories.add(directory);
        }
      }
      for (const directory of history.directories) {
        if (directory.repoCommonDir === repoCommonDir) {
          directories.add(directory.activeDir);
          directories.add(directory.archivedDir);
        }
      }
      return operation(
        registry.revision === revision ? [...directories] : undefined,
        () =>
          !snapshotHistoryUnavailable.has(registry) &&
          (unassignedMembershipIntents.get(registry) ?? 0) === 0 &&
          (repoMembershipIntents.get(registry)?.get(repoCommonDir) ?? 0) === 0,
        'git',
        () => waitForUnassignedSnapshotIntents(registry),
      );
    },
    false,
    resolvedRepoCommonDir,
  );
}

export async function readWorkspaceSnapshotConsumerHistoryCompleteness(
  registry: WorkspaceRegistry,
  workspaceCwd: string,
): Promise<boolean | undefined> {
  if (snapshotHistoryUnavailable.has(registry)) return false;
  try {
    await worktreeSnapshotAnchorKey(workspaceCwd);
  } catch (error) {
    if (isNonGitSnapshotAnchorError(error)) return undefined;
    if (
      isMissingSnapshotGitBackend(error) &&
      (await isMissingSnapshotWorkspace(workspaceCwd))
    ) {
      return undefined;
    }
    throw error;
  }
  return (
    await prepareWorkspaceSnapshotRegistrationStore(
      registry,
    )?.readSnapshotConsumerHistory()
  )?.complete;
}

export async function withWorkspaceSnapshotConsumerMutation<T>(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  previousRuntime: WorkspaceRuntime | undefined,
  mutation: () => Promise<T> | T,
  options?: {
    throwAfterMutation?: boolean;
    registration?: boolean;
    initialHistoryProbe?: boolean;
  },
): Promise<T> {
  if (
    previousRuntime &&
    previousRuntime.workspaceCwd !== runtime.workspaceCwd
  ) {
    throw new Error('Snapshot consumer mutation requires one repository');
  }
  return withSnapshotMembership(
    registry,
    runtime.workspaceCwd,
    async (repoCommonDir, backendUnavailable, workspaceMissing) => {
      const publishMutation = async () => {
        let result: T;
        try {
          result = await mutation();
        } catch (error) {
          if (options?.registration) {
            try {
              releaseRetainedSnapshotRegistration(
                registry,
                runtime.workspaceCwd,
              );
            } catch {
              // Preserve the publication error when releasing intents fails.
            }
          }
          throw error;
        }
        if (options?.registration) {
          releaseRetainedSnapshotRegistration(registry, runtime.workspaceCwd);
        }
        return result;
      };
      if (repoCommonDir === undefined) {
        if (backendUnavailable && !workspaceMissing) {
          snapshotHistoryUnavailable.add(registry);
          const store = prepareWorkspaceSnapshotRegistrationStore(registry);
          if (store) {
            try {
              await store.recordSnapshotConsumerHistoryUnavailable();
            } catch {
              // In-memory unknown also protects refs when the marker cannot persist.
            }
          }
        }
        return publishMutation();
      }
      const store = prepareWorkspaceSnapshotRegistrationStore(registry);
      if (!store) {
        snapshotHistoryUnavailable.add(registry);
        return publishMutation();
      }
      for (const candidate of previousRuntime
        ? [previousRuntime, runtime]
        : [runtime]) {
        try {
          await store.recordSnapshotConsumerDirectories(
            repoCommonDir,
            workspaceChatsDirs(candidate),
          );
        } catch (error) {
          snapshotHistoryUnavailable.add(registry);
          if (!options?.initialHistoryProbe) {
            try {
              await store.recordSnapshotConsumerHistoryUnavailable();
            } catch {
              // In-memory unknown also protects refs when the marker cannot persist.
            }
          }
          const result = await publishMutation();
          if (options?.throwAfterMutation) throw error;
          return result;
        }
      }
      snapshotHistoryUnavailable.delete(registry);
      return publishMutation();
    },
    true,
  );
}
