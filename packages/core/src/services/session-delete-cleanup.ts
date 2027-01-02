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
import {
  resolveSessionPrLockPath,
  withSessionPrSidecarLockQueued,
  withSessionPrSidecarLocks,
} from './session-pr-service.js';
import { sessionRecencyPath } from './session-recency.js';
import {
  lockDraftForCleanup,
  removeReportDraftTemps,
  reportDraftPathIfAddressable,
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

export class ReportDraftCleanupError extends Error {
  constructor(sessionId: string, cause: unknown) {
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    super(`Could not remove report draft for ${sessionId}${detail}`, { cause });
    this.name = 'ReportDraftCleanupError';
  }
}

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
  // Transfer holds the active PR lock from the empty-bindings check through cleanup.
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

async function canCreateDirectory(dir: string): Promise<boolean> {
  for (;;) {
    try {
      await fs.promises.access(dir, fs.constants.W_OK);
      return (await fs.promises.stat(dir)).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        try {
          // access() follows symlinks; lstat() distinguishes a missing name
          // from one that exists but cannot resolve (e.g. a dangling symlink).
          await fs.promises.lstat(dir);
          return false;
        } catch (statError) {
          const reason = (statError as NodeJS.ErrnoException).code;
          if (reason === 'ENOENT') {
            const parent = path.dirname(dir);
            if (parent === dir) return false;
            dir = parent;
            continue;
          }
          if (
            reason === 'ENOTDIR' ||
            reason === 'EACCES' ||
            reason === 'EROFS' ||
            reason === 'ELOOP' ||
            reason === 'ENAMETOOLONG'
          ) {
            return false;
          }
          throw statError;
        }
      }
      if (
        code === 'ENOTDIR' ||
        code === 'EACCES' ||
        code === 'EROFS' ||
        code === 'ELOOP' ||
        code === 'ENAMETOOLONG'
      ) {
        return false;
      }
      throw error;
    }
  }
}

function isUnusablePrPathError(code: string | undefined): boolean {
  return (
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'ELOOP' ||
    code === 'ENAMETOOLONG'
  );
}

async function hasExistingPrEntry(file: string): Promise<boolean> {
  for (const target of [file, `${file}.lock`]) {
    try {
      await fs.promises.lstat(target);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!isUnusablePrPathError(code)) throw error;
    }
  }
  return false;
}

async function canHostLockPath(file: string): Promise<boolean> {
  try {
    const lockTarget = await resolveSessionPrLockPath(file);
    try {
      await fs.promises.lstat(`${lockTarget}.lock`);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return true;
      if (!isUnusablePrPathError(code)) throw error;
      return hasExistingPrEntry(file);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (isUnusablePrPathError(code)) return hasExistingPrEntry(file);
    throw error;
  }
}

async function canHostPr(file: string): Promise<boolean> {
  const dir = path.dirname(file);
  try {
    await fs.promises.access(dir, fs.constants.W_OK);
    if (!(await fs.promises.stat(dir)).isDirectory()) return false;
    return canHostLockPath(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') {
      return false;
    }
    if (code === 'ENOENT') {
      return (await canCreateDirectory(dir)) && (await canHostLockPath(file));
    }
    if (code !== 'EACCES' && code !== 'EROFS') throw error;
    // An empty, read-only directory cannot accept a writer. Never skip a live lock.
    // Broken symlinks are not usable bindings or locks; only live entries count.
    for (const target of [file, `${file}.lock`]) {
      try {
        const info = await fs.promises.lstat(target);
        if (info.isSymbolicLink()) {
          try {
            await fs.promises.stat(target);
          } catch (targetError) {
            const reason = (targetError as NodeJS.ErrnoException).code;
            if (
              reason === 'ENOENT' ||
              reason === 'ENOTDIR' ||
              reason === 'ELOOP' ||
              reason === 'ENAMETOOLONG'
            ) {
              continue;
            }
            throw targetError;
          }
        }
        return true;
      } catch (statError) {
        const reason = (statError as NodeJS.ErrnoException).code;
        if (
          reason !== 'ENOENT' &&
          reason !== 'ENOTDIR' &&
          reason !== 'ELOOP' &&
          reason !== 'ENAMETOOLONG'
        ) {
          throw statError;
        }
      }
    }
    return false;
  }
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

export async function cleanupRemovedSessionFiles(
  {
    sessionId,
    chatsDirs,
    harnessDir,
    projectDir,
    runtimeBaseDir,
    warn,
    assertOwned,
    batch,
  }: CleanupRemovedSessionFilesParams,
  deletion?: {
    commitTranscripts: () => Promise<boolean>;
    releaseArtifacts: () => Promise<void>;
  },
): Promise<void> {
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
          code !== 'ENAMETOOLONG' &&
          code !== 'ELOOP'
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
  let committed = false;
  const deferredPrunes: Array<() => Promise<number>> = [];
  let deferredDraftError: ReportDraftCleanupError | undefined;
  try {
    if (batch && !deletion) assertOwned?.();
    const snapshotIndex = batch ? await batch.getSnapshotIndex() : undefined;
    const prPath = (s: (typeof states)[number]) =>
      path.join(chatsDirs[s], `${sessionId}.pr.json`);
    const [active, archived] = states.map(prPath);
    const [useActive, useArchived] = await Promise.all([
      canHostPr(active),
      canHostPr(archived),
    ]);
    const commit = async (lockedPaths: string[]) => {
      assertOwned?.();
      const draftFile = reportDraftPathIfAddressable(projectDir, sessionId);
      let draftLock:
        | Awaited<ReturnType<typeof lockDraftForCleanup>>
        | undefined;
      let draftStat: fs.Stats | undefined;
      try {
        if (draftFile) {
          try {
            draftLock = await lockDraftForCleanup(draftFile);
            draftLock.assertHeld();
            draftStat = fs.lstatSync(draftFile, { throwIfNoEntry: false });
            if (draftStat && !draftStat.isFile() && !draftStat.isSymbolicLink())
              throw new Error('Invalid report draft');
          } catch (error) {
            assertOwned?.();
            const code = (error as NodeJS.ErrnoException).code;
            throw new Error(
              `Could not remove report draft for ${sessionId}${code ? ` (${code})` : ''}`,
            );
          }
        }
        if (deletion && !(await deletion.commitTranscripts())) return;
        committed = true;
        assertOwned?.();
        if (draftFile && draftLock) {
          try {
            draftLock.assertHeld();
            if (draftStat) unlinkFileIfPresent(draftFile);
            await removeReportDraftTemps(draftFile, () => {
              assertOwned?.();
              draftLock?.assertHeld();
            });
          } catch (error) {
            deferredDraftError = new ReportDraftCleanupError(sessionId, error);
            warn(`Could not remove report draft for ${sessionId}`);
          }
        }
        await removeWorktreeSidecarsAndSnapshots(
          states.map((s) =>
            path.join(chatsDirs[s], `${sessionId}.worktree.json`),
          ),
          sessionId,
          warn,
          snapshotIndex,
          {
            deferPrune: (prune) => deferredPrunes.push(prune),
            ...(batch ? {} : { syncSidecarUnlink: true }),
            ...(assertOwned ? { assertCleanupOwned: assertOwned } : {}),
          },
        );
        for (const file of lockedPaths) {
          assertOwned?.();
          await unlinkFile(file);
        }
      } finally {
        if (draftLock) await draftLock.release();
      }
    };
    const commitBoth = () =>
      withSessionPrSidecarLocks(active, archived, () =>
        commit([active, archived]),
      );
    if (useActive && useArchived) {
      await commitBoth();
    } else if (useActive || useArchived) {
      const only = useActive ? active : archived;
      const skipped = useActive ? archived : active;
      let needsBoth = false;
      await withSessionPrSidecarLockQueued(only, async () => {
        needsBoth = await canHostPr(skipped);
        if (!needsBoth) await commit([only]);
      });
      // A move may have populated the skipped path while we waited. Release
      // the single lock first because the skipped path may sort before it.
      if (needsBoth) await commitBoth();
    } else {
      await commit([]);
    }
  } catch (error) {
    // Lost ownership must win over prechecks and retryable lock failures.
    if (!committed) assertOwned?.();
    throw error;
  } finally {
    try {
      if (committed) await deletion?.releaseArtifacts();
    } finally {
      for (const prune of deferredPrunes) await prune();
    }
  }
  if (!committed) return;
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
        if (
          code !== 'ENOENT' &&
          code !== 'ENOTDIR' &&
          code !== 'ENAMETOOLONG' &&
          code !== 'ELOOP'
        ) {
          throw error;
        }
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
        if (
          code !== 'ENOENT' &&
          code !== 'ENOTDIR' &&
          code !== 'ENAMETOOLONG' &&
          code !== 'ELOOP'
        ) {
          throw error;
        }
        hasHarnessSessionDir = false;
      }
    }
    if (hasHarnessSessionDir) {
      assertOwned?.();
      await rmDir(harnessSessionDir);
    }
  }
  if (deferredDraftError) throw deferredDraftError;
}
