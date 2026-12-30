/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import { managedSessionResourceRoot } from '../utils/sessionStorageUtils.js';
import { FILE_HISTORY_DIR } from './fileHistoryService.js';
import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';
import {
  removeSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
} from './session-artifact-summary-sidecar.js';
import {
  removeSessionAttributionSidecar,
  sessionAttributionSidecarPath,
} from './session-attribution-sidecar.js';
import {
  removeSessionBookmarksSidecar,
  sessionBookmarksSidecarPath,
} from './session-bookmarks-sidecar.js';
import {
  removeSessionBranchSidecar,
  sessionBranchSidecarPath,
} from './session-branch-sidecar.js';
import {
  removeSessionCwdSidecar,
  sessionCwdSidecarPath,
} from './session-cwd-sidecar.js';
import {
  removeSessionFollowupSidecar,
  sessionFollowupSidecarPath,
} from './session-followup-sidecar.js';
import {
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
} from './session-prompt-time-sidecar.js';
import { sessionRecencyPath } from './session-recency.js';
import {
  lockDraftForCleanup,
  removeReportDraftTemps,
  reportDirectory,
  reportDraftPath,
} from './session-report-storage.js';
import {
  removeSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import {
  removeSessionTitleSidecar,
  sessionTitleSidecarPath,
} from './session-title-sidecar.js';
import {
  buildWorktreeSnapshotDirIndex,
  removeWorktreeSidecarsAndSnapshots,
  type WorktreeSnapshotDirIndex,
} from './worktree-snapshot-prune.js';

export const PROMPT_LEDGER_SUFFIX = '.ledger.jsonl';
const ARCHIVE_GENERATION_SUFFIX = '.jsonl.archive-generation';

type SidecarOp = [
  (dir: string, sessionId: string) => string,
  (file: string) => void,
];
const SESSION_SIDECAR_GROUPS: ReadonlyArray<readonly SidecarOp[]> = [
  [[sessionTitleSidecarPath, removeSessionTitleSidecar]],
  [
    [sessionBranchSidecarPath, removeSessionBranchSidecar],
    [sessionRecencyPath, removeSessionBranchSidecar],
  ],
  [[sessionArtifactSummarySidecarPath, removeSessionArtifactSummarySidecar]],
  [[sessionPromptTimeSidecarPath, removeSessionPromptTimeSidecar]],
  [[sessionAttributionSidecarPath, removeSessionAttributionSidecar]],
  [[sessionTelemetrySidecarPath, removeSessionTelemetrySidecar]],
  [[sessionCwdSidecarPath, removeSessionCwdSidecar]],
  [[sessionFollowupSidecarPath, removeSessionFollowupSidecar]],
  [[sessionBookmarksSidecarPath, removeSessionBookmarksSidecar]],
];

export function unlinkFileIfPresent(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function cleanupTransferredSessionFiles(
  sessionId: string,
  chatsDir: string,
  runtimeStatusPath: string,
  assertOwned?: () => void,
): void {
  const unlinkSidecar = (suffix: string) => {
    assertOwned?.();
    const file = path.join(chatsDir, sessionId + suffix);
    if (fs.existsSync(file)) unlinkFileIfPresent(file);
  };
  unlinkSidecar('.pr.json');
  unlinkSidecar('.goal.json');
  for (const group of SESSION_SIDECAR_GROUPS) {
    assertOwned?.();
    for (const [toPath, syncRm] of group) {
      syncRm(toPath(chatsDir, sessionId));
    }
  }
  unlinkSidecar(PROMPT_LEDGER_SUFFIX);
  assertOwned?.();
  unlinkFileIfPresent(runtimeStatusPath);
}

export interface SessionDeleteBatchContext {
  getSnapshotIndex(): Promise<WorktreeSnapshotDirIndex>;
}

export function createSessionDeleteBatchContext(
  activeChatsDir: string,
  archivedChatsDir: string,
): SessionDeleteBatchContext {
  let indexPromise: Promise<WorktreeSnapshotDirIndex> | undefined;
  return {
    getSnapshotIndex: () =>
      (indexPromise ??= buildWorktreeSnapshotDirIndex([
        activeChatsDir,
        archivedChatsDir,
      ])),
  };
}

export interface CleanupRemovedSessionFilesParams {
  sessionId: string;
  chatsDirs: Readonly<Record<'active' | 'archived', string>>;
  harnessDir?: string;
  projectDir: string;
  runtimeBaseDir: string;
  warn: (message: string) => void;
  assertOwned?: () => void;
  batch?: SessionDeleteBatchContext;
}

export async function cleanupRemovedSessionFiles({
  sessionId,
  chatsDirs,
  harnessDir,
  projectDir,
  runtimeBaseDir,
  warn,
  assertOwned,
  batch,
}: CleanupRemovedSessionFilesParams): Promise<Error | undefined> {
  const snapshotIndex = batch
    ? (assertOwned?.(), await batch.getSnapshotIndex())
    : undefined;
  const states = ['active', 'archived'] as const;
  const unlinkFile = async (p: string) => {
    if (batch) {
      try {
        await fs.promises.unlink(p);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code !== 'ENOENT' &&
          code !== 'ENOTDIR' &&
          code !== 'ENAMETOOLONG'
        ) {
          throw error;
        }
      }
      assertOwned?.();
    } else if (fs.existsSync(p)) {
      unlinkFileIfPresent(p);
    }
  };
  const unlinkBoth = async (
    pathFor: (s: (typeof states)[number]) => string,
  ) => {
    assertOwned?.();
    for (const s of states) {
      await unlinkFile(pathFor(s));
    }
  };
  const rmDir = (p: string) =>
    batch
      ? fs.promises.rm(p, { recursive: true, force: true })
      : fs.rmSync(p, { recursive: true, force: true });
  assertOwned?.();
  let reportDraftError: Error | undefined;
  try {
    const file = reportDraftPath(projectDir, sessionId);
    let directory;
    try {
      directory = reportDirectory(file);
    } catch {
      warn(`Could not remove report draft for ${sessionId}`);
    }
    if (directory) {
      const lock = await lockDraftForCleanup(file);
      try {
        assertOwned?.();
        lock.assertHeld();
        unlinkFileIfPresent(file);
        removeReportDraftTemps(file);
      } finally {
        await lock.release();
      }
    }
  } catch (error) {
    assertOwned?.();
    const code = (error as NodeJS.ErrnoException).code;
    reportDraftError = new Error(
      `Could not remove report draft for ${sessionId}${code ? ` (${code})` : ''}`,
    );
  }
  await removeWorktreeSidecarsAndSnapshots(
    states.map((s) => path.join(chatsDirs[s], `${sessionId}.worktree.json`)),
    sessionId,
    warn,
    snapshotIndex,
    {
      ...(batch ? {} : { syncSidecarUnlink: true }),
      ...(assertOwned ? { assertCleanupOwned: assertOwned } : {}),
    },
  );
  await unlinkBoth((s) => path.join(chatsDirs[s], `${sessionId}.pr.json`));
  await unlinkBoth((s) => path.join(chatsDirs[s], `${sessionId}.goal.json`));
  // removeSessionTelemetrySidecar also clears its in-process cache, so it
  // stays on the synchronous helper while batch cleanup uses fs.promises.rm.
  for (const group of SESSION_SIDECAR_GROUPS) {
    assertOwned?.();
    for (const s of states) {
      const d = chatsDirs[s];
      for (const [toPath, syncRm] of group) {
        const p = toPath(d, sessionId);
        if (batch && syncRm !== removeSessionTelemetrySidecar) {
          try {
            await fs.promises.rm(p, { force: true });
          } catch {
            // Sidecar cleanup is best-effort.
          }
          assertOwned?.();
        } else syncRm(p);
      }
    }
  }
  await unlinkBoth((s) =>
    path.join(chatsDirs[s], `${sessionId}${PROMPT_LEDGER_SUFFIX}`),
  );
  assertOwned?.();
  await rmDir(
    path.join(Storage.getGlobalQwenDir(), FILE_HISTORY_DIR, sessionId),
  );
  assertOwned?.();
  const videoRoot = path.join(projectDir, 'video-tasks');
  let hasVideoRoot: boolean;
  if (batch) {
    try {
      hasVideoRoot = (await fs.promises.lstat(videoRoot)).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hasVideoRoot = false;
    }
    assertOwned?.();
  } else {
    hasVideoRoot =
      fs.lstatSync(videoRoot, { throwIfNoEntry: false })?.isDirectory() ??
      false;
  }
  if (hasVideoRoot) {
    const videoJobs = path.join(
      videoRoot,
      Storage.sanitizePlanSessionId(sessionId),
    );
    Storage.assertPathWithinDirectory(
      videoJobs,
      videoRoot,
      'Invalid video task directory.',
    );
    await rmDir(videoJobs);
  }
  assertOwned?.();
  await rmDir(managedSessionResourceRoot(runtimeBaseDir, sessionId));
  if (harnessDir && SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
    const harnessArchiveGenPath = path.join(
      harnessDir,
      `${sessionId}${ARCHIVE_GENERATION_SUFFIX}`,
    );
    if (batch || fs.existsSync(harnessArchiveGenPath)) {
      assertOwned?.();
      await unlinkFile(harnessArchiveGenPath);
    }
    const harnessSessionDir = path.join(harnessDir, sessionId);
    let hasHarnessSessionDir: boolean;
    if (batch) {
      try {
        hasHarnessSessionDir = (
          await fs.promises.lstat(harnessSessionDir)
        ).isDirectory();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG')
          throw error;
        hasHarnessSessionDir = false;
      }
      assertOwned?.();
    } else {
      try {
        hasHarnessSessionDir =
          fs
            .lstatSync(harnessSessionDir, { throwIfNoEntry: false })
            ?.isDirectory() ?? false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG')
          throw error;
        hasHarnessSessionDir = false;
      }
    }
    if (hasHarnessSessionDir) {
      assertOwned?.();
      await rmDir(harnessSessionDir);
    }
  }
  return reportDraftError;
}
