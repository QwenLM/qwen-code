/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  hasWorktreeSnapshotFileForSession,
  unanchorDetachedSnapshotCommitWithRestore,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import {
  isNonGitSnapshotAnchorError,
  withWorktreeSnapshotAnchorOp,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import type { logWorktreeCleanupPreserve } from './worktree-orphan-cleanup.js';

import type { SnapshotConsumerOperation } from '../workspace-runtime-storage.js';

type SnapshotAnchorCleanupLogger = typeof logWorktreeCleanupPreserve;

export async function releaseDetachedSnapshotAnchorIfUnused(params: {
  service: Pick<SessionService, 'getWorktreeSessionPathForArchiveState'>;
  sessionId: string;
  runtimeWorkspaceCwd?: string;
  repoDir?: string;
  withSnapshotConsumers: <T>(
    repoDir: string,
    operation: SnapshotConsumerOperation<T>,
  ) => Promise<T>;
  logPreserve: SnapshotAnchorCleanupLogger;
}): Promise<void> {
  const {
    service,
    sessionId,
    runtimeWorkspaceCwd,
    repoDir,
    withSnapshotConsumers,
    logPreserve,
  } = params;
  const inspectSnapshotDirs = async (
    sharedDirs: readonly string[],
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
            return await hasWorktreeSnapshotFileForSession(
              directory,
              sessionId,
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
    if (!(await inspectSnapshotDirs([]))) {
      logPreserve(
        sessionId,
        'runtime workspace cwd is unavailable',
        'snapshot anchor',
      );
    }
    return;
  }
  const authorizedRepo = repoDir ?? runtimeWorkspaceCwd;
  for (;;) {
    let resolveUnassignedIntents: (() => Promise<boolean>) | undefined;
    let retryForUnassignedIntent = false;
    try {
      await withWorktreeSnapshotAnchorOp(authorizedRepo, async () => {
        await withSnapshotConsumers(
          authorizedRepo,
          async (sharedDirs, canUnanchor, repositoryState, resolve) => {
            resolveUnassignedIntents = resolve;
            if (repositoryState === 'non-git') return;
            if (sharedDirs === undefined) {
              logPreserve(
                sessionId,
                'shared snapshot directories cannot be enumerated',
                'snapshot anchor',
              );
              return;
            }
            if (!(await inspectSnapshotDirs(sharedDirs))) {
              if (!canUnanchor()) {
                retryForUnassignedIntent = true;
                return;
              }
              await unanchorDetachedSnapshotCommitWithRestore(
                authorizedRepo,
                sessionId,
                canUnanchor,
              );
            }
          },
        );
      });
      if (retryForUnassignedIntent) {
        if (await resolveUnassignedIntents?.()) continue;
        logPreserve(
          sessionId,
          'workspace registration or removal is pending',
          'snapshot anchor',
        );
      }
    } catch (error) {
      if (isNonGitSnapshotAnchorError(error)) return;
      logPreserve(sessionId, 'snapshot state is unknown', 'snapshot anchor', {
        directory: authorizedRepo,
        error: errorMessage(error),
      });
    }
    return;
  }
}

function errorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error instanceof Error ? error.message : String(error);
  return `${code ? `${code}: ` : ''}${message}`;
}
