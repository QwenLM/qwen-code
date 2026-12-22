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
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import type { logWorktreeCleanupPreserve } from './worktree-orphan-cleanup.js';

import type { SnapshotConsumerOperation } from '../workspace-runtime-storage.js';

type SnapshotAnchorCleanupLogger = typeof logWorktreeCleanupPreserve;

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
