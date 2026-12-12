/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  SessionService,
  Storage,
  type SessionServiceOptions,
} from '@qwen-code/qwen-code-core';
import {
  isNonGitSnapshotAnchorError,
  worktreeSnapshotAnchorKey,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import { resolveConfigPathLite } from '../config/storage-paths-lite.js';
import {
  WorkspaceRegistrationStore,
  WorkspaceRegistrationStoreError,
} from './workspace-registration-store.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { resolveRuntimeWorktreeRootSetting } from './server/worktree-root.js';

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
  runtime: WorkspaceRuntime,
  options: Omit<
    SessionServiceOptions,
    'runtimeBaseDir' | 'allowPersistedIndexCache'
  > = {},
): SessionService {
  const worktreeRoot =
    options.worktreeRoot ??
    (runtime.env !== undefined
      ? resolveRuntimeWorktreeRootSetting(runtime)
      : undefined);
  return new SessionService(runtime.workspaceCwd, {
    ...options,
    allowPersistedIndexCache: runtime.trusted,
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
) => Promise<T>;

const snapshotMembershipIntents = new WeakMap<WorkspaceRegistry, number>();

const snapshotMembershipTails = new WeakMap<
  WorkspaceRegistry,
  Map<string, Promise<void>>
>();

const snapshotHistoryUnavailable = new WeakSet<WorkspaceRegistry>();

export function markWorkspaceSnapshotConsumerHistoryUnavailable(
  registry: WorkspaceRegistry,
): void {
  snapshotHistoryUnavailable.add(registry);
}

function isMissingSnapshotGitBackend(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    syscall?: unknown;
    path?: unknown;
  };
  const executable =
    typeof candidate.path === 'string' ? path.basename(candidate.path) : 'git';
  return (
    candidate.code === 'ENOENT' &&
    typeof candidate.syscall === 'string' &&
    candidate.syscall.startsWith('spawn') &&
    (executable === 'git' || executable === 'git.exe')
  );
}

async function withSnapshotMembership<T>(
  registry: WorkspaceRegistry,
  repoDir: string,
  operation: (
    repoCommonDir: string | undefined,
    backendUnavailable: boolean,
  ) => Promise<T>,
): Promise<T> {
  let repoCommonDir: string | undefined;
  try {
    repoCommonDir = await worktreeSnapshotAnchorKey(repoDir);
  } catch (error) {
    if (isMissingSnapshotGitBackend(error)) {
      return operation(undefined, true);
    }
    if (!isNonGitSnapshotAnchorError(error)) throw error;
    return operation(undefined, false);
  }
  const queues = snapshotMembershipTails.get(registry) ?? new Map();
  snapshotMembershipTails.set(registry, queues);
  const previous = queues.get(repoCommonDir) ?? Promise.resolve();
  const task = previous.then(() => operation(repoCommonDir, false));
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  queues.set(repoCommonDir, tail);
  try {
    return await task;
  } finally {
    if (queues.get(repoCommonDir) === tail) queues.delete(repoCommonDir);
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
  const env = runtime.env?.effectiveEnv;
  if (!env) return undefined;
  const configuredHome = env['QWEN_HOME'];
  const home = env['HOME'] ?? env['USERPROFILE'];
  const qwenHome =
    configuredHome ?? (home ? path.join(home, '.qwen') : undefined);
  if (qwenHome === undefined) {
    if (runtime.env.mode !== 'parent-process') return undefined;
    const store = new WorkspaceRegistrationStore(runtime.workspaceCwd);
    snapshotRegistrationStores.set(registry, store);
    return store;
  }
  const store = new WorkspaceRegistrationStore(
    runtime.workspaceCwd,
    resolveConfigPathLite(qwenHome, runtime.workspaceCwd),
  );
  snapshotRegistrationStores.set(registry, store);
  return store;
}

export function withWorkspaceSnapshotConsumers<T>(
  registry: WorkspaceRegistry,
  repoDir: string,
  operation: SnapshotConsumerOperation<T>,
): Promise<T> {
  if (snapshotHistoryUnavailable.has(registry)) {
    return operation(undefined, () => false);
  }
  return withSnapshotMembership(registry, repoDir, async (repoCommonDir) => {
    if (repoCommonDir === undefined) return operation(undefined, () => false);
    const store = prepareWorkspaceSnapshotRegistrationStore(registry);
    if (!store) return operation(undefined, () => false);
    const history = await store.readSnapshotConsumerHistory();
    if (!history.complete) return operation(undefined, () => false);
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
        return operation(undefined, () => false);
      }
      let runtimeRepoKey: string;
      try {
        runtimeRepoKey = await worktreeSnapshotAnchorKey(runtime.workspaceCwd);
      } catch (error) {
        if (isNonGitSnapshotAnchorError(error)) continue;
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
        (snapshotMembershipIntents.get(registry) ?? 0) === 0,
    );
  });
}

export async function withWorkspaceSnapshotConsumerMutation<T>(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  previousRuntime: WorkspaceRuntime | undefined,
  mutation: () => Promise<T> | T,
): Promise<T> {
  if (
    previousRuntime &&
    previousRuntime.workspaceCwd !== runtime.workspaceCwd
  ) {
    throw new Error('Snapshot consumer mutation requires one repository');
  }
  snapshotMembershipIntents.set(
    registry,
    (snapshotMembershipIntents.get(registry) ?? 0) + 1,
  );
  try {
    return await withSnapshotMembership(
      registry,
      runtime.workspaceCwd,
      async (repoCommonDir, backendUnavailable) => {
        if (repoCommonDir === undefined) {
          if (backendUnavailable) {
            snapshotHistoryUnavailable.add(registry);
            const store = prepareWorkspaceSnapshotRegistrationStore(registry);
            if (store) {
              await store.recordSnapshotConsumerHistoryUnavailable();
            }
          }
          return mutation();
        }
        const store = prepareWorkspaceSnapshotRegistrationStore(registry);
        if (!store) {
          if (registry.primaryEntry === undefined) {
            return mutation();
          }
          throw new WorkspaceRegistrationStoreError(
            'Snapshot consumer history storage is unavailable',
          );
        }
        for (const candidate of previousRuntime
          ? [previousRuntime, runtime]
          : [runtime]) {
          await store.recordSnapshotConsumerDirectories(
            repoCommonDir,
            workspaceChatsDirs(candidate),
          );
        }
        return mutation();
      },
    );
  } finally {
    const remaining = snapshotMembershipIntents.get(registry) ?? 0;
    if (remaining > 1) {
      snapshotMembershipIntents.set(registry, remaining - 1);
    } else {
      snapshotMembershipIntents.delete(registry);
    }
  }
}
