/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  hasSnapshotFileForSessionInEntries,
  readSnapshotDirectoryEntries,
  SnapshotAnchorRestoreError,
  unanchorDetachedSnapshotCommitWithRestore,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import {
  isNonGitSnapshotAnchorError,
  withWorktreeSnapshotAnchorOp,
  worktreeSnapshotAnchorKey,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import type {
  logWorktreeCleanupPreserve,
  WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';

import type { SnapshotConsumerOperation } from '../workspace-runtime-storage.js';

type SnapshotAnchorCleanupLogger = typeof logWorktreeCleanupPreserve;

export interface SnapshotAnchorRepoIdentity {
  repoCommonDir: string | undefined;
  unresolved: boolean;
}

export function resolveSnapshotAnchorRepoKey(
  cache: Map<string | undefined, Promise<SnapshotAnchorRepoIdentity>>,
  runtimeWorkspaceCwd: string | undefined,
  repoDir: string | undefined,
): Promise<SnapshotAnchorRepoIdentity> {
  const authorizedRepo = repoDir ?? runtimeWorkspaceCwd;
  if (!authorizedRepo) {
    return Promise.resolve({ repoCommonDir: undefined, unresolved: false });
  }
  let key = cache.get(authorizedRepo);
  if (!key) {
    key = worktreeSnapshotAnchorKey(authorizedRepo).then(
      (repoCommonDir) => ({ repoCommonDir, unresolved: false }),
      () => ({ repoCommonDir: undefined, unresolved: true }),
    );
    cache.set(authorizedRepo, key);
  }
  return key;
}

export interface WorktreeAnchorReleaseGroup {
  repoDir: string | undefined;
  expectedRepoCommonDir: string | undefined;
  repositoryIdentityUnresolved: boolean;
  sessions: string[];
  locks: Map<string, () => void>;
}

interface WorktreeAnchorReleaseCoordinatorOptions {
  service: SnapshotAnchorCleanupParams['service'];
  runtimeWorkspaceCwd?: string;
  withSnapshotConsumers: SnapshotAnchorCleanupParams['withSnapshotConsumers'];
  logPreserve: SnapshotAnchorCleanupLogger;
  acquireCleanupLock: (plan: WorktreeCleanupPlan) => Promise<() => void>;
  releaseSessionAnchor: typeof releaseDetachedSnapshotAnchorIfUnused;
  releaseGroupAnchors: typeof releaseDetachedSnapshotAnchorsIfUnused;
  isDrainingError: (error: unknown) => boolean;
  onReleaseError: (sessionId: string, error: unknown) => void;
}

const sharedCleanupLockWaiters = new Map<string, number>();
const sharedDeferredCleanupReleases = new Map<string, () => Promise<void>>();

export class WorktreeAnchorReleaseCoordinator {
  private readonly groups = new Map<string, WorktreeAnchorReleaseGroup>();
  private readonly repoKeys = new Map<
    string | undefined,
    Promise<SnapshotAnchorRepoIdentity>
  >();
  private readonly deferredReleases = new Map<string, () => Promise<void>>();
  private readonly inFlightSingleReleases = new Set<Promise<void>>();

  constructor(
    private readonly options: WorktreeAnchorReleaseCoordinatorOptions,
  ) {}

  private makeGroup(
    repoDir: string | undefined,
    identity: SnapshotAnchorRepoIdentity,
  ): WorktreeAnchorReleaseGroup {
    return {
      repoDir,
      expectedRepoCommonDir: identity.repoCommonDir,
      repositoryIdentityUnresolved: identity.unresolved,
      sessions: [],
      locks: new Map(),
    };
  }

  private repoKey(
    identity: SnapshotAnchorRepoIdentity,
    repoDir: string | undefined,
  ): string {
    return (
      identity.repoCommonDir ??
      `unresolved:${repoDir ?? this.options.runtimeWorkspaceCwd ?? 'unknown'}`
    );
  }

  private resolveIdentity(
    repoDir: string | undefined,
  ): Promise<SnapshotAnchorRepoIdentity> {
    return resolveSnapshotAnchorRepoKey(
      this.repoKeys,
      this.options.runtimeWorkspaceCwd,
      repoDir,
    );
  }

  private removeSession(
    group: WorktreeAnchorReleaseGroup,
    sessionId: string,
  ): void {
    group.sessions = group.sessions.filter((id) => id !== sessionId);
    group.locks.delete(sessionId);
    if (group.sessions.length === 0) {
      for (const [repoKey, candidate] of this.groups) {
        if (candidate === group) this.groups.delete(repoKey);
      }
    }
  }

  private async releaseSession(
    sessionId: string,
    group: WorktreeAnchorReleaseGroup,
    releaseLock?: () => void,
  ): Promise<void> {
    this.removeSession(group, sessionId);
    try {
      await this.options.releaseSessionAnchor({
        service: this.options.service,
        sessionId,
        runtimeWorkspaceCwd: this.options.runtimeWorkspaceCwd,
        repoDir: group.repoDir,
        expectedRepoCommonDir: group.expectedRepoCommonDir,
        repositoryIdentityUnresolved: group.repositoryIdentityUnresolved,
        withSnapshotConsumers: this.options.withSnapshotConsumers,
        logPreserve: this.options.logPreserve,
      });
    } catch (error) {
      if (this.options.isDrainingError(error)) throw error;
      this.options.onReleaseError(sessionId, error);
    } finally {
      releaseLock?.();
    }
  }

  private startSingleRelease(
    sessionId: string,
    group: WorktreeAnchorReleaseGroup,
    releaseLock: () => void,
  ): Promise<void> {
    const task = this.releaseSession(sessionId, group, releaseLock);
    this.inFlightSingleReleases.add(task);
    const cleanup = (): void => {
      this.inFlightSingleReleases.delete(task);
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  async acquireCleanupLock(plan: WorktreeCleanupPlan): Promise<() => void> {
    const deferred = sharedDeferredCleanupReleases.get(plan.lockKey);
    if (deferred) {
      sharedDeferredCleanupReleases.delete(plan.lockKey);
      await deferred();
    }
    const waiting = (sharedCleanupLockWaiters.get(plan.lockKey) ?? 0) + 1;
    sharedCleanupLockWaiters.set(plan.lockKey, waiting);
    try {
      return await this.options.acquireCleanupLock(plan);
    } finally {
      const remaining = (sharedCleanupLockWaiters.get(plan.lockKey) ?? 1) - 1;
      if (remaining > 0) sharedCleanupLockWaiters.set(plan.lockKey, remaining);
      else sharedCleanupLockWaiters.delete(plan.lockKey);
    }
  }

  async releaseOrDeferLockedSession(
    sessionId: string,
    lockKey: string,
    repoDir: string | undefined,
    releaseLock: () => void,
  ): Promise<boolean> {
    const identity = await this.resolveIdentity(repoDir);
    const baseGroup = this.makeGroup(repoDir, identity);
    if ((sharedCleanupLockWaiters.get(lockKey) ?? 0) > 0) {
      await this.releaseSession(sessionId, baseGroup);
      return false;
    }
    const repoKey = this.repoKey(identity, repoDir);
    const group = this.groups.get(repoKey) ?? baseGroup;
    group.sessions.push(sessionId);
    group.locks.set(sessionId, releaseLock);
    this.groups.set(repoKey, group);
    const flush = (): Promise<void> =>
      this.startSingleRelease(sessionId, group, releaseLock);
    this.deferredReleases.set(lockKey, flush);
    sharedDeferredCleanupReleases.set(lockKey, flush);
    return true;
  }

  async queueAnchorRelease(
    sessionId: string,
    repoDir: string | undefined,
  ): Promise<void> {
    const identity = await this.resolveIdentity(repoDir);
    const repoKey = this.repoKey(identity, repoDir);
    const group = this.groups.get(repoKey) ?? this.makeGroup(repoDir, identity);
    group.sessions.push(sessionId);
    this.groups.set(repoKey, group);
  }

  pendingReleaseGroups(): WorktreeAnchorReleaseGroup[] {
    return [...this.groups.values()];
  }

  releaseGroupAnchors(group: WorktreeAnchorReleaseGroup): Promise<void> {
    return this.options.releaseGroupAnchors({
      service: this.options.service,
      sessionIds: group.sessions,
      runtimeWorkspaceCwd: this.options.runtimeWorkspaceCwd,
      repoDir: group.repoDir,
      expectedRepoCommonDir: group.expectedRepoCommonDir,
      repositoryIdentityUnresolved: group.repositoryIdentityUnresolved,
      withSnapshotConsumers: this.options.withSnapshotConsumers,
      logPreserve: this.options.logPreserve,
    });
  }

  revokeSharedDeferredReleases(): void {
    for (const [lockKey, flush] of this.deferredReleases) {
      if (sharedDeferredCleanupReleases.get(lockKey) === flush) {
        sharedDeferredCleanupReleases.delete(lockKey);
      }
    }
    this.deferredReleases.clear();
  }

  async waitForStartedSingleReleases(): Promise<
    Array<PromiseSettledResult<void>>
  > {
    return Promise.allSettled([...this.inFlightSingleReleases]);
  }

  releasePendingLocks(): void {
    this.revokeSharedDeferredReleases();
    for (const group of this.groups.values()) {
      for (const release of group.locks.values()) release();
      group.locks.clear();
    }
  }
}

interface SnapshotAnchorCleanupParams {
  service: Pick<SessionService, 'getWorktreeSessionPathForArchiveState'>;
  runtimeWorkspaceCwd?: string;
  repoDir?: string;
  expectedRepoCommonDir?: string;
  repositoryIdentityUnresolved?: boolean;
  withSnapshotConsumers: <T>(
    repoDir: string,
    operation: SnapshotConsumerOperation<T>,
    resolvedRepoCommonDir?: string,
  ) => Promise<T>;
  logPreserve: SnapshotAnchorCleanupLogger;
}

export async function releaseDetachedSnapshotAnchorIfUnused(
  params: SnapshotAnchorCleanupParams & { sessionId: string },
): Promise<void> {
  const { sessionId, ...rest } = params;
  await releaseDetachedSnapshotAnchorsIfUnused({
    ...rest,
    sessionIds: [sessionId],
  });
}

export async function releaseDetachedSnapshotAnchorsIfUnused(
  params: SnapshotAnchorCleanupParams & { sessionIds: readonly string[] },
): Promise<void> {
  const {
    service,
    sessionIds,
    runtimeWorkspaceCwd,
    repoDir,
    expectedRepoCommonDir,
    repositoryIdentityUnresolved,
    withSnapshotConsumers,
    logPreserve,
  } = params;
  const entriesByDir = new Map<string, Promise<readonly string[]>>();
  const inspectSnapshotDirs = async (
    sharedDirs: readonly string[],
    sessionId: string,
  ): Promise<boolean> => {
    const snapshotDirs = new Set([
      ...(['active', 'archived'] as const).map((state) =>
        path.dirname(
          service.getWorktreeSessionPathForArchiveState(sessionId, state),
        ),
      ),
      ...sharedDirs,
    ]);
    return (
      await Promise.all(
        [...snapshotDirs].map(async (directory) => {
          try {
            let entries = entriesByDir.get(directory);
            if (!entries) {
              entries = readSnapshotDirectoryEntries(directory);
              entriesByDir.set(directory, entries);
            }
            return await hasSnapshotFileForSessionInEntries(
              directory,
              sessionId,
              await entries,
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return false;
            }
            logPreserve(
              sessionId,
              'snapshot state is unknown',
              'snapshot anchor',
              {
                directory,
                error: errorMessage(error),
              },
            );
            return true;
          }
        }),
      )
    ).some(Boolean);
  };
  if (!runtimeWorkspaceCwd) {
    for (const sessionId of sessionIds) {
      if (!(await inspectSnapshotDirs([], sessionId))) {
        logPreserve(
          sessionId,
          'runtime workspace cwd is unavailable',
          'snapshot anchor',
        );
      }
    }
    return;
  }
  const authorizedRepo = repoDir ?? runtimeWorkspaceCwd;
  for (;;) {
    entriesByDir.clear();
    let resolveUnassignedIntents: (() => Promise<boolean>) | undefined;
    const pendingSessions = new Set<string>();
    try {
      await withWorktreeSnapshotAnchorOp(
        authorizedRepo,
        async (repoCommonDir) => {
          if (
            (repositoryIdentityUnresolved === true &&
              repoCommonDir !== undefined) ||
            (expectedRepoCommonDir !== undefined &&
              repoCommonDir !== expectedRepoCommonDir)
          ) {
            for (const sessionId of sessionIds) {
              logPreserve(
                sessionId,
                repositoryIdentityUnresolved
                  ? 'snapshot repository identity could not be confirmed'
                  : 'snapshot repository identity changed',
                'snapshot anchor',
              );
            }
            return;
          }
          await withSnapshotConsumers(
            authorizedRepo,
            async (sharedDirs, canUnanchor, repositoryState, resolve) => {
              resolveUnassignedIntents = resolve;
              if (repositoryState === 'non-git') return;
              if (sharedDirs === undefined) {
                for (const sessionId of sessionIds) {
                  logPreserve(
                    sessionId,
                    'shared snapshot directories cannot be enumerated',
                    'snapshot anchor',
                  );
                }
                return;
              }
              for (const sessionId of sessionIds) {
                if (await inspectSnapshotDirs(sharedDirs, sessionId)) continue;
                if (!canUnanchor()) {
                  pendingSessions.add(sessionId);
                  continue;
                }
                await unanchorDetachedSnapshotCommitWithRestore(
                  authorizedRepo,
                  sessionId,
                  canUnanchor,
                );
              }
            },
            repoCommonDir,
          );
        },
      );
      if (pendingSessions.size > 0) {
        if (await resolveUnassignedIntents?.()) continue;
        for (const sessionId of pendingSessions) {
          logPreserve(
            sessionId,
            'workspace registration or removal is pending',
            'snapshot anchor',
          );
        }
      }
    } catch (error) {
      if (isNonGitSnapshotAnchorError(error)) return;
      // The consumer queue retains an owed restore for the next operation.
      if (error instanceof SnapshotAnchorRestoreError) throw error;
      for (const sessionId of sessionIds) {
        logPreserve(sessionId, 'snapshot state is unknown', 'snapshot anchor', {
          directory: authorizedRepo,
          error: errorMessage(error),
        });
      }
    }
    return;
  }
}

function errorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error instanceof Error ? error.message : String(error);
  return `${code ? `${code}: ` : ''}${message}`;
}
