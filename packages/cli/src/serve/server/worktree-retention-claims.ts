/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSessionStrict,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import { runGit } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  buildWorktreeSidecarIndex,
  canonicalPath,
} from './worktree-sidecar-index.js';

export const REMOVED_WORKSPACE_CLAIM_DIR = 'qwen-retention-claims';

const SIDECAR_SUFFIX = '.worktree.json';
const MAX_CLAIM_BYTES = 64 * 1024;

interface RemovedWorkspaceClaim {
  version: 1;
  nonce: string;
  workspaceCwd: string;
  sessionId: string;
  worktreePath: string;
  sidecarDirs: string[];
}

export interface RemovedWorkspaceRetentionDrain {
  rollback(): Promise<void>;
}

function isClaim(value: unknown): value is RemovedWorkspaceClaim {
  if (value === null || typeof value !== 'object') return false;
  const claim = value as Record<string, unknown>;
  return (
    claim['version'] === 1 &&
    typeof claim['nonce'] === 'string' &&
    typeof claim['workspaceCwd'] === 'string' &&
    typeof claim['sessionId'] === 'string' &&
    typeof claim['worktreePath'] === 'string' &&
    Array.isArray(claim['sidecarDirs']) &&
    claim['sidecarDirs'].every((dir) => typeof dir === 'string')
  );
}

async function resolveCheckoutGitDir(worktreePath: string): Promise<string> {
  const [topLevel, gitDir] = await Promise.all([
    runGit(worktreePath, [...NO_EXEC_CONFIG, 'rev-parse', '--show-toplevel']),
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      'rev-parse',
      '--absolute-git-dir',
    ]),
  ]);
  if (
    (await fs.realpath(topLevel.trim())) !== (await fs.realpath(worktreePath))
  ) {
    throw new Error(`retention claim checkout is not a worktree root`);
  }
  return fs.realpath(gitDir.trim());
}

function markerPath(
  gitDir: string,
  workspaceCwd: string,
  sessionId: string,
  nonce: string,
): string {
  const key = createHash('sha256')
    .update(workspaceCwd)
    .update('\0')
    .update(sessionId)
    .update('\0')
    .update(nonce)
    .digest('hex');
  return path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR, `${key}.json`);
}

async function readClaim(filePath: string): Promise<RemovedWorkspaceClaim> {
  const before = await fs.lstat(filePath, { bigint: true });
  if (
    before.isSymbolicLink() ||
    !before.isFile() ||
    before.nlink !== 1n ||
    before.ino === 0n ||
    before.size > BigInt(MAX_CLAIM_BYTES)
  ) {
    throw new Error(`unsafe retention claim ${filePath}`);
  }
  const handle = await openNoFollow(filePath);
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw new Error(`retention claim changed before read`);
    }
    const buffer = Buffer.alloc(MAX_CLAIM_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > MAX_CLAIM_BYTES) {
      throw new Error(`retention claim exceeds ${MAX_CLAIM_BYTES} bytes`);
    }
    const after = await handle.stat({ bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino) {
      throw new Error(`retention claim changed during read`);
    }
    const parsed: unknown = JSON.parse(
      buffer.subarray(0, bytesRead).toString('utf8'),
    );
    if (!isClaim(parsed)) throw new Error(`invalid retention claim`);
    return parsed;
  } finally {
    await handle.close();
  }
}

async function rollbackMarkers(
  nonce: string,
  paths: readonly string[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const filePath of paths) {
    try {
      const claim = await readClaim(filePath);
      if (claim.nonce === nonce) await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'rollback left retention claims protected for manual recovery',
    );
  }
}

async function readStableSnapshotCandidates(
  sidecarDirs: readonly string[],
): Promise<Map<string, WorktreeSession>> {
  const snapshot = new Map<string, WorktreeSession>();
  for (const directory of sidecarDirs) {
    let entries: string[];
    try {
      entries = (await fs.readdir(directory)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
      const sidecarPath = path.join(directory, entry);
      const record = await readWorktreeSessionStrict(sidecarPath);
      if (record.state === 'missing') continue;
      if (record.state !== 'valid') {
        throw new Error(`unreadable worktree record: ${record.reason}`);
      }
      snapshot.set(sidecarPath, record.session);
    }
  }
  return snapshot;
}

function snapshotSignature(snapshot: Map<string, WorktreeSession>): string {
  return JSON.stringify([...snapshot]);
}

/**
 * Before a workspace can be removed, preserve every worktree reference from
 * both archive states in the referenced checkout's own gitdir. The async
 * removal routes finish this write before completing the registry drain.
 */
export async function persistRemovedWorkspaceRetentionClaims(
  runtime: WorkspaceRuntime,
): Promise<RemovedWorkspaceRetentionDrain> {
  const nonce = randomUUID();
  const paths: string[] = [];
  const rollback = () => rollbackMarkers(nonce, paths);
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const sidecarDirs = (['active', 'archived'] as const).map((archiveState) =>
    path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    ),
  );
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await readStableSnapshotCandidates(sidecarDirs);
      for (const [sidecarPath, session] of snapshot) {
        const entry = path.basename(sidecarPath);
        const sessionId = entry.slice(0, -SIDECAR_SUFFIX.length);
        const worktreePath = session.worktreePath;
        let gitDir: string;
        try {
          gitDir = await resolveCheckoutGitDir(worktreePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const directoryPath = path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
        await fs.mkdir(directoryPath, { recursive: true });
        const directoryStats = await fs.lstat(directoryPath);
        if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
          throw new Error(`retention claim directory is unsafe`);
        }
        if (
          (await fs.realpath(directoryPath)) !==
          path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR)
        ) {
          throw new Error(`retention claim directory escapes the gitdir`);
        }
        const filePath = markerPath(
          gitDir,
          runtime.workspaceCwd,
          sessionId,
          nonce,
        );
        await atomicWriteJSON(
          filePath,
          {
            version: 1,
            nonce,
            workspaceCwd: runtime.workspaceCwd,
            sessionId,
            worktreePath: await fs.realpath(worktreePath),
            sidecarDirs,
          } satisfies RemovedWorkspaceClaim,
          { mode: 0o600, noFollow: true },
        );
        paths.push(filePath);
      }
      const confirmed = await readStableSnapshotCandidates(sidecarDirs);
      if (snapshotSignature(snapshot) === snapshotSignature(confirmed)) {
        return { rollback };
      }
    }
    // An archive move between directory reads must not vanish into a false
    // empty capture. Continuing churn blocks the removal instead.
    throw new Error('worktree records changed during claim capture');
  } catch (error) {
    await rollback().catch((rollbackError: unknown) => {
      if (error instanceof Error && error.cause === undefined) {
        error.cause = rollbackError;
      }
    });
    throw error;
  }
  return { rollback };
}

/**
 * A fully stale claim is collectible. Every source directory is foreign, so
 * even a supersession tombstone continues to protect rather than being
 * discounted as a direct predecessor of the current workspace.
 */
export async function evaluateRemovedWorkspaceRetentionClaim(
  worktreePath: string,
): Promise<string | undefined> {
  let gitDir: string;
  try {
    gitDir = await resolveCheckoutGitDir(worktreePath);
  } catch (error) {
    return `retention claims unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const directory = path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
  let entries: string[];
  try {
    const stats = await fs.lstat(directory);
    if (
      !stats.isDirectory() ||
      stats.isSymbolicLink() ||
      (await fs.realpath(directory)) !== directory
    ) {
      return `retention claim directory is unsafe`;
    }
    entries = (await fs.readdir(directory)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return `retention claims unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = path.join(directory, entry);
    let claim: RemovedWorkspaceClaim;
    try {
      claim = await readClaim(filePath);
    } catch (error) {
      return `unreadable removed-workspace claim: ${error instanceof Error ? error.message : String(error)}`;
    }
    const index = await buildWorktreeSidecarIndex(claim.sidecarDirs);
    if (index.scanErrors.size > 0 || index.invalidFiles.size > 0) {
      return `removed-workspace claim has unreadable sidecars`;
    }
    const others = index.byLockKey.get(canonicalPath(claim.worktreePath)) ?? [];
    if (others.length > 0) {
      return `checkout retained by removed workspace ${claim.workspaceCwd}`;
    }
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return `stale removed-workspace claim cannot be cleared`;
      }
    }
  }
  return undefined;
}
