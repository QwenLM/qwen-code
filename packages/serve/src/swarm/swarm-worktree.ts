/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SUB_SESSION_SOURCE_TYPE } from '@qwen-code/acp-bridge/sessionSource';
import {
  removeWorktreeNoExec,
  runWorktreeGitNoExec,
  runWorktreeStatusNoExec,
} from '@qwen-code/qwen-code-core/services/git-worktree-safe-git.js';
import {
  GitWorktreeService,
  worktreeHasWork,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import * as wtInit from '../routes/worktree-initial-cwd.js';
import {
  readRuntimeWorktreeRootForRoute,
  resolveContainedWorktreeRoot,
} from '../server/worktree-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { SwarmReasoningEffort } from './types.js';

type WorkerWorktree = ReturnType<typeof workerWorktree>;

export interface SwarmWorktreeOperations {
  createWorktree(options: WorkerWorktree): Promise<void>;
  removeWorktree(
    options: WorkerWorktree & { discard?: boolean },
  ): Promise<void>;
}

export const defaultWorktreeOps: SwarmWorktreeOperations = {
  async createWorktree({ workspaceCwd, git, slug, branchName }) {
    // A worker owns a shell in this checkout and the repository config it
    // shares with the daemon, so every git call here must run with
    // repository-configured programs disabled and a scrubbed environment.
    try {
      await runWorktreeStatusNoExec(workspaceCwd, [
        'rev-parse',
        '--is-inside-work-tree',
      ]);
    } catch {
      throw new Error(
        `Isolated workspace mode requires a Git repository at "${workspaceCwd}". Use workspace: "inherit" for non-Git workspaces.`,
      );
    }
    const created = await git.createUserWorktree(slug, 'HEAD', {
      branchName,
      carryDirtyState: false,
      safeGitExecution: true,
    });
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'Failed to create Swarm worktree.');
    }
  },
  async removeWorktree({
    workspaceCwd,
    worktreePath,
    branchName,
    discard,
    git,
    slug,
  }) {
    // A worker owns a shell in this checkout and the repository config it
    // shares with the daemon, so every git call here must run with
    // repository-configured programs disabled and a scrubbed environment.
    const { stdout } = await runWorktreeStatusNoExec(worktreePath, [
      'symbolic-ref',
      'HEAD',
    ]);
    if (stdout.trim() !== 'refs/heads/' + branchName) {
      throw new Error(
        'Worker checkout changed branches. Keeping the worktree.',
      );
    }
    if (!discard) {
      // A normal stop must preserve a worker's edits and unmerged commits.
      await runWorktreeGitNoExec(workspaceCwd, [
        'merge-base',
        '--is-ancestor',
        branchName,
        'HEAD',
      ]);
      // `git worktree remove` refuses on tracked and untracked changes only,
      // so an ignored hand-written file would be deleted without a word.
      if (await worktreeHasWork(worktreePath)) {
        throw new Error('Worker checkout has work. Keeping the worktree.');
      }
    }
    await removeWorktreeNoExec(workspaceCwd, worktreePath, discard === true);
    await git.removeCustomWorktreeExcludeRule(slug);
    await runWorktreeGitNoExec(workspaceCwd, [
      'branch',
      discard ? '-D' : '-d',
      branchName,
    ]);
  },
};

export function workerWorktree(
  runtime: WorkspaceRuntime,
  swarmId: string,
  name: string,
) {
  // Transcript ownership is inferred from the recorded cwd even after removal.
  const root = readRuntimeWorktreeRootForRoute(runtime);
  const directory = resolveContainedWorktreeRoot(runtime.workspaceCwd, root);
  const key = createHash('sha256').update(swarmId).digest('hex').slice(0, 12);
  const slug = `swarm-${key}-${name}`;
  return {
    workspaceCwd: runtime.workspaceCwd,
    git: new GitWorktreeService(runtime.workspaceCwd, {
      worktreeRoot: root.normalized,
    }),
    slug,
    worktreePath: path.join(directory, slug),
    branchName: `swarm/${swarmId}/${name}`,
  };
}

export async function spawnSwarmWorker(
  runtime: WorkspaceRuntime,
  ops: SwarmWorktreeOperations,
  options: {
    worktree?: WorkerWorktree;
    model?: string;
    reasoningEffort?: SwarmReasoningEffort;
    parentSessionId: string;
    swarmId: string;
    displayName?: string;
    forkFromSessionId?: string;
  },
  register: (sessionId: string) => Promise<void>,
): Promise<string> {
  const { bridge, workspaceCwd } = runtime;
  const { worktree, forkFromSessionId } = options;
  if (forkFromSessionId && typeof bridge.branchSession !== 'function') {
    throw new Error(
      'Warm context forking is not supported by the active ACP bridge.',
    );
  }
  const worktreeMeta = worktree && {
    slug: worktree.slug,
    path: worktree.worktreePath,
    branch: worktree.branchName,
  };
  const failedSpawnTeardowns: Array<Promise<boolean>> = [];
  if (worktree) await ops.createWorktree(worktree);
  let sessionId: string | undefined;
  try {
    const canonicalPath =
      worktreeMeta && (await fs.realpath(worktreeMeta.path));
    const allowedRoots = canonicalPath ? [canonicalPath] : undefined;
    const trimmedModel = options.model?.trim() || undefined;
    if (options.reasoningEffort !== undefined && !trimmedModel) {
      throw new Error(
        'Swarm worker reasoningEffort requires a resolved modelServiceId.',
      );
    }

    let session: {
      sessionId: string;
      currentCwd?: string;
      workspaceCwd?: string;
      modelApplied?: boolean;
    };

    if (forkFromSessionId) {
      const branched = await bridge.branchSession(forkFromSessionId, {
        ...(options.displayName ? { name: options.displayName } : {}),
        sourceType: 'side_task',
        sourceId: forkFromSessionId,
        replayInheritedHistory: false,
      });
      session = branched;
      sessionId = branched.sessionId;
      if (trimmedModel) {
        await bridge.setSessionModel(sessionId, {
          sessionId,
          modelId: trimmedModel,
        });
      }
      if (
        options.reasoningEffort !== undefined &&
        typeof bridge.setSessionConfigOption === 'function'
      ) {
        await bridge.setSessionConfigOption(sessionId, {
          sessionId,
          configId: 'reasoning_effort',
          value: options.reasoningEffort,
        });
      }
    } else {
      const modelSpawnFields =
        options.reasoningEffort !== undefined && trimmedModel
          ? {
              startupConfig: {
                modelServiceId: trimmedModel,
                reasoningEffort: options.reasoningEffort,
              },
            }
          : trimmedModel
            ? { modelServiceId: trimmedModel }
            : {};
      session = await bridge.spawnOrAttach({
        workspaceCwd,
        sessionScope: 'thread',
        parentSessionId: options.parentSessionId,
        sourceType: SUB_SESSION_SOURCE_TYPE,
        sourceId: options.swarmId,
        ...modelSpawnFields,
        ...wtInit.buildWorktreeSpawnFields(
          worktreeMeta,
          allowedRoots,
          failedSpawnTeardowns,
        ),
      });
      sessionId = session.sessionId;
      if (trimmedModel && session.modelApplied === false) {
        throw new Error('Could not apply the requested Swarm worker model.');
      }
    }

    if (worktreeMeta && canonicalPath) {
      await wtInit.ensureSessionInWorktree({
        bridge,
        session,
        workspaceCwd,
        allowedRoots,
        targetPath: worktreeMeta.path,
        expectedCanonicalPath: canonicalPath,
        mismatchMessage:
          'Swarm worker entered an unexpected working directory.',
      });
      if (
        forkFromSessionId &&
        typeof bridge.setSessionWorktree === 'function'
      ) {
        bridge.setSessionWorktree(sessionId, {
          slug: worktreeMeta.slug,
          path: canonicalPath,
          branch: worktreeMeta.branch,
        });
      }
    }
    await register(sessionId);
    if (options.displayName) {
      try {
        bridge.updateSessionMetadata?.(sessionId, {
          displayName: options.displayName,
          titleSource: 'auto',
        });
      } catch {
        // Best-effort initial label; the worker session still works without it.
      }
    }
    return sessionId;
  } catch (err) {
    if (sessionId) {
      try {
        await bridge.closeSession(sessionId);
      } catch {
        // An unconfirmed close can leave a child using the checkout.
        throw err;
      }
    }
    if (worktree && worktreeMeta) {
      await wtInit.cleanupWorktreeAfterFailedSpawn({
        err,
        worktreeMeta,
        failedSpawnTeardowns,
        removeWorktree: () => ops.removeWorktree(worktree),
        startupConfigRemoved: undefined,
        removalFailureMessage: 'Unable to remove failed Swarm worker checkout',
        daemonLog: undefined,
      });
    }
    throw err;
  }
}

/**
 * Spawns a fresh ACP session in a worker's existing workspace/worktree for
 * `fork_reset` without creating or modifying the Git worktree on disk.
 */
export async function resetSwarmWorkerSession(
  runtime: WorkspaceRuntime,
  options: {
    worktree?: WorkerWorktree;
    model?: string;
    reasoningEffort?: SwarmReasoningEffort;
    parentSessionId: string;
    swarmId: string;
    displayName?: string;
  },
): Promise<{ sessionId: string }> {
  const { bridge, workspaceCwd } = runtime;
  const trimmedModel = options.model?.trim() || undefined;
  if (options.reasoningEffort !== undefined && !trimmedModel) {
    throw new Error(
      'Swarm worker reasoningEffort requires a resolved modelServiceId.',
    );
  }
  const modelSpawnFields =
    options.reasoningEffort !== undefined && trimmedModel
      ? {
          startupConfig: {
            modelServiceId: trimmedModel,
            reasoningEffort: options.reasoningEffort,
          },
        }
      : trimmedModel
        ? { modelServiceId: trimmedModel }
        : {};

  let worktreeMeta: { slug: string; path: string; branch: string } | undefined;
  let canonicalPath: string | undefined;
  if (options.worktree) {
    canonicalPath = await fs
      .realpath(options.worktree.worktreePath)
      .catch(() => undefined);
    if (!canonicalPath) {
      throw new Error(
        `Isolated worktree "${options.worktree.worktreePath}" no longer exists on disk.`,
      );
    }
    worktreeMeta = {
      slug: options.worktree.slug,
      path: options.worktree.worktreePath,
      branch: options.worktree.branchName,
    };
  }
  const allowedRoots = canonicalPath ? [canonicalPath] : undefined;
  const failedSpawnTeardowns: Array<Promise<boolean>> = [];
  let sessionId: string | undefined;
  try {
    const session = await bridge.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
      parentSessionId: options.parentSessionId,
      sourceType: SUB_SESSION_SOURCE_TYPE,
      sourceId: options.swarmId,
      ...modelSpawnFields,
      ...(worktreeMeta
        ? wtInit.buildWorktreeSpawnFields(
            worktreeMeta,
            allowedRoots,
            failedSpawnTeardowns,
          )
        : {}),
    });
    sessionId = session.sessionId;
    if (trimmedModel && session.modelApplied === false) {
      throw new Error('Could not apply the requested Swarm worker model.');
    }
    if (worktreeMeta && canonicalPath) {
      await wtInit.ensureSessionInWorktree({
        bridge,
        session,
        workspaceCwd,
        allowedRoots,
        targetPath: worktreeMeta.path,
        expectedCanonicalPath: canonicalPath,
        mismatchMessage:
          'Swarm worker entered an unexpected working directory.',
      });
    }
    if (options.displayName) {
      try {
        bridge.updateSessionMetadata?.(sessionId, {
          displayName: options.displayName,
          titleSource: 'auto',
        });
      } catch {
        // Best-effort initial label; the worker session still works without it.
      }
    }
    return { sessionId };
  } catch (err) {
    if (sessionId) {
      await bridge.closeSession(sessionId).catch(() => {});
    }
    throw err;
  }
}

export async function resumeSwarmWorker(
  runtime: WorkspaceRuntime,
  options: {
    sessionId: string;
    worktree?: WorkerWorktree;
    model?: string;
    reasoningEffort?: SwarmReasoningEffort;
  },
): Promise<{ sessionId: string }> {
  const { bridge, workspaceCwd } = runtime;
  const trimmedModel = options.model?.trim() || undefined;
  if (options.reasoningEffort !== undefined && !trimmedModel) {
    throw new Error(
      'Swarm worker reasoningEffort requires a resolved modelServiceId.',
    );
  }
  const modelSpawnFields =
    options.reasoningEffort !== undefined && trimmedModel
      ? {
          startupConfig: {
            modelServiceId: trimmedModel,
            reasoningEffort: options.reasoningEffort,
          },
        }
      : trimmedModel
        ? { modelServiceId: trimmedModel }
        : {};

  let worktreeMeta: { slug: string; path: string; branch: string } | undefined;
  let canonicalPath: string | undefined;
  if (options.worktree) {
    canonicalPath = await fs
      .realpath(options.worktree.worktreePath)
      .catch(() => undefined);
    if (!canonicalPath) {
      throw new Error(
        `Isolated worktree "${options.worktree.worktreePath}" no longer exists on disk.`,
      );
    }
    worktreeMeta = {
      slug: options.worktree.slug,
      path: options.worktree.worktreePath,
      branch: options.worktree.branchName,
    };
  }
  const allowedRoots = canonicalPath ? [canonicalPath] : undefined;
  const failedSpawnTeardowns: Array<Promise<boolean>> = [];
  let sessionId: string | undefined;
  try {
    const session = await bridge.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
      sessionId: options.sessionId,
      ...modelSpawnFields,
      ...(worktreeMeta
        ? wtInit.buildWorktreeSpawnFields(
            worktreeMeta,
            allowedRoots,
            failedSpawnTeardowns,
          )
        : {}),
    });
    sessionId = session.sessionId;
    if (trimmedModel && session.modelApplied === false) {
      throw new Error('Could not apply the requested Swarm worker model.');
    }
    if (worktreeMeta && canonicalPath) {
      await wtInit.ensureSessionInWorktree({
        bridge,
        session,
        workspaceCwd,
        allowedRoots,
        targetPath: worktreeMeta.path,
        expectedCanonicalPath: canonicalPath,
        mismatchMessage:
          'Swarm worker entered an unexpected working directory.',
      });
    }
    return { sessionId };
  } catch (err) {
    if (sessionId) {
      await bridge.closeSession(sessionId).catch(() => {});
    }
    throw err;
  }
}
