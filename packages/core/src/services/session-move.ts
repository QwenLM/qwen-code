/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { advanceSessionArchiveGeneration } from './session-archive-write-fence.js';
import { SessionMoveError } from './session-errors.js';

export interface SessionMove {
  sessionId: string;
  sourcePath: string;
  targetPath: string;
  tempPath: string;
  /** True until rollback actually removes the published transcript. */
  targetPublished?: boolean;
  /** Shared-directory relocation sidecar applied with the transcript. */
  worktreeSidecar?: { targetPath: string; stagedPath?: string };
}

/**
 * Publish the whole group before removing any source. A crash can leave
 * duplicates, but every transcript has at least one durable copy.
 */
export async function publishSessionMoves(
  moves: readonly SessionMove[],
  syncAndValidate: () => Promise<void>,
  assertCleanupOwned: () => void,
  warn: (message: string) => void,
): Promise<void> {
  const published: SessionMove[] = [];
  const backups: string[] = [];
  let removed = 0;
  try {
    for (const move of moves) {
      try {
        fs.linkSync(move.tempPath, move.targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new SessionMoveError(move.sessionId, 'target_exists');
        }
        throw error;
      }
      move.targetPublished = true;
      published.push(move);
      fs.unlinkSync(move.tempPath);
    }
    await syncAndValidate();
    for (const { sourcePath } of moves) {
      advanceSessionArchiveGeneration(sourcePath);
    }
    // Keep the original bytes until the last unlink succeeds. A rewritten
    // target copy no longer contains the source's original cwd.
    for (const { sourcePath } of moves.slice(0, -1)) {
      const backup = `${sourcePath}.move-${randomUUID()}.tmp`;
      fs.linkSync(sourcePath, backup);
      backups.push(backup);
    }
    for (const { sourcePath } of moves) {
      try {
        fs.unlinkSync(sourcePath);
        removed++;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
        throw new Error(`Failed to move session file: ${code}`);
      }
    }
  } catch (error) {
    if (published.length) assertCleanupOwned();
    for (const [index, move] of published.entries()) {
      const { sourcePath, targetPath } = move;
      try {
        if (index < removed) fs.linkSync(backups[index]!, sourcePath);
        // Fence a legacy recorder that observed the briefly published copy.
        advanceSessionArchiveGeneration(targetPath);
        fs.unlinkSync(targetPath);
        move.targetPublished = false;
      } catch (rollbackError) {
        warn(
          `Failed to roll back session move to ${targetPath}: ${rollbackError}`,
        );
      }
    }
    throw error;
  } finally {
    for (const backup of backups) {
      try {
        fs.unlinkSync(backup);
      } catch (error) {
        warn(`Failed to remove session move backup ${backup}: ${error}`);
      }
    }
  }
}
