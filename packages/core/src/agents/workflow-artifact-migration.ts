/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants, type Dirent, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { openNoFollowWithParentIdentity } from '../utils/no-follow-open.js';
import { isWorkflowRunId } from './runtime/workflow-saved.js';
import {
  isProcessRunning,
  isWorkflowCheckpoint,
  type WorkflowCheckpoint,
} from './workflow-checkpoint.js';
import {
  isWorkflowSnapshot,
  type WorkflowSnapshot,
} from './workflow-snapshot.js';

export interface WorkflowArtifactStorage {
  getWorkflowRunsDir(): string;
  getGeneratedWorkflowsDir(): string;
  getWorkflowRunSnapshotPath(runId: string): string;
  getInlineWorkflowScriptPath(runId: string): string;
}

export interface MigrateSessionWorkflowArtifactsOptions {
  /** Runs currently active or starting in this process; never moved. */
  activeRunIds?: ReadonlySet<string>;
  /** Lease/lock assertion re-checked before each run mutation. */
  assertCleanupOwned?: () => void;
  warn?: (message: string) => void;
  isProcessRunning?: (pid: number) => boolean;
}

interface OwnedWorkflowRun {
  runId: string;
  snapshot?: WorkflowSnapshot;
  checkpoint?: WorkflowCheckpoint;
}

type CheckpointInspectResult =
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'loaded'; checkpoint: WorkflowCheckpoint };

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function lstatOptional(
  targetPath: string,
): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if (isMissingError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function readRegularJsonFile(
  filePath: string,
): Promise<unknown | undefined> {
  let handle: Awaited<ReturnType<typeof openNoFollowWithParentIdentity>>;
  try {
    handle = await openNoFollowWithParentIdentity(filePath, {
      nonBlocking: true,
    });
  } catch (error) {
    if (isMissingError(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return undefined;
    }
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function inspectCheckpoint(
  checkpointPath: string,
  runId: string,
): Promise<CheckpointInspectResult> {
  try {
    const parsed = await readRegularJsonFile(checkpointPath);
    if (parsed === undefined) {
      return (await lstatOptional(checkpointPath)) === undefined
        ? { kind: 'missing' }
        : { kind: 'unreadable', reason: 'checkpoint is not a regular file' };
    }
    if (!isWorkflowCheckpoint(parsed) || parsed.runId !== runId) {
      return { kind: 'unreadable', reason: 'invalid checkpoint payload' };
    }
    return { kind: 'loaded', checkpoint: parsed };
  } catch (error) {
    return { kind: 'unreadable', reason: String(error) };
  }
}

function isCheckpointExited(
  checkpoint: WorkflowCheckpoint,
  checkRunning: (pid: number) => boolean,
): boolean {
  return (
    checkpoint.hostname === os.hostname() &&
    checkpoint.pid !== process.pid &&
    !checkRunning(checkpoint.pid)
  );
}

async function moveFileNoClobber(from: string, to: string): Promise<void> {
  try {
    await fs.link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') {
      throw error;
    }
    await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL);
    try {
      await fs.chmod(to, 0o600);
    } catch {
      // Best-effort permission alignment on cross-device fallback.
    }
  }
  try {
    await fs.unlink(from);
  } catch (error) {
    await fs.unlink(to).catch(() => {});
    throw error;
  }
}

async function writeFileNoClobber(
  to: string,
  tempPath: string,
  content: string,
): Promise<void> {
  await fs.writeFile(tempPath, content, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  try {
    await moveFileNoClobber(tempPath, to);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function moveDirNoClobber(from: string, to: string): Promise<void> {
  if ((await lstatOptional(to)) !== undefined) {
    const err = new Error(
      `Target directory already exists: ${to}`,
    ) as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    throw err;
  }
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EXDEV') {
      throw error;
    }
    await fs.cp(from, to, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
    try {
      await fs.rm(from, { recursive: true, force: true });
    } catch (rmError) {
      await fs.rm(to, { recursive: true, force: true }).catch(() => {});
      throw rmError;
    }
  }
}

async function ensureRealDirectory(dir: string): Promise<boolean> {
  const existing = await lstatOptional(dir);
  if (existing !== undefined) {
    return existing.isDirectory();
  }
  await fs.mkdir(dir, { recursive: true });
  const created = await lstatOptional(dir);
  return created !== undefined && created.isDirectory();
}

async function checkNonSymlinkSubdirs(
  dirs: readonly string[],
): Promise<boolean> {
  for (const dir of dirs) {
    const stat = await lstatOptional(dir);
    if (stat !== undefined && !stat.isDirectory()) {
      return false;
    }
  }
  return true;
}

/**
 * Migrate persisted workflow artifacts owned by `sessionIds` from
 * `sourceStorage` to `targetStorage`:
 * - `<projectDir>/workflows/<runId>.json` (settled snapshots whose
 *   `parentSessionId` is in `sessionIds`)
 * - `<projectDir>/workflows/<runId>/` (journal dir, plus unclaimed dead-process
 *   checkpoints whose `sessionId` is in `sessionIds`)
 * - `<projectDir>/workflows/generated/inline/<runId>.js` (inline persisted
 *   scripts, updating `scriptPath` inside moved snapshots/checkpoints)
 *
 * Fail-closed against symlinks, active/unverifiable checkpoints, and existing
 * target collisions.
 */
export async function migrateSessionWorkflowArtifacts(
  sourceStorage: WorkflowArtifactStorage,
  targetStorage: WorkflowArtifactStorage,
  sessionIds: readonly string[],
  options: MigrateSessionWorkflowArtifactsOptions = {},
): Promise<void> {
  if (sessionIds.length === 0) {
    return;
  }
  const sourceRunsDir = sourceStorage.getWorkflowRunsDir();
  const targetRunsDir = targetStorage.getWorkflowRunsDir();
  if (sourceRunsDir === targetRunsDir) {
    return;
  }

  const warn = options.warn;
  const checkRunning = options.isProcessRunning ?? isProcessRunning;

  const sourceStat = await lstatOptional(sourceRunsDir);
  if (!sourceStat) {
    return;
  }
  if (!sourceStat.isDirectory()) {
    warn?.(`skipped workflow migration: source runs dir is not a directory`);
    return;
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(sourceRunsDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return;
    }
    throw error;
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    return;
  }

  const ownedSessionIds = new Set(sessionIds);
  const ownedRuns = new Map<string, OwnedWorkflowRun>();
  const foreignSnapshotRunIds = new Set<string>();

  // Phase 1: settled snapshots (`<runId>.json`).
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) {
      continue;
    }
    const runId = entry.name.slice(0, -'.json'.length);
    if (!isWorkflowRunId(runId)) {
      continue;
    }
    try {
      const parsed = await readRegularJsonFile(
        sourceStorage.getWorkflowRunSnapshotPath(runId),
      );
      if (parsed === undefined || !isWorkflowSnapshot(parsed)) {
        continue;
      }
      if (parsed.runId !== runId) {
        continue;
      }
      if (
        parsed.parentSessionId !== undefined &&
        ownedSessionIds.has(parsed.parentSessionId)
      ) {
        ownedRuns.set(runId, { runId, snapshot: parsed });
      } else {
        foreignSnapshotRunIds.add(runId);
      }
    } catch (error) {
      warn?.(`failed to inspect workflow snapshot ${runId}: ${error}`);
    }
  }

  // Phase 2: unclaimed interrupted runs (`<runId>/checkpoint.json`) without a
  // snapshot yet. Skip any run whose snapshot belongs to another/legacy owner.
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !isWorkflowRunId(entry.name) ||
      ownedRuns.has(entry.name) ||
      foreignSnapshotRunIds.has(entry.name)
    ) {
      continue;
    }
    const runId = entry.name;
    const checkpointFile = path.join(sourceRunsDir, runId, 'checkpoint.json');
    const inspected = await inspectCheckpoint(checkpointFile, runId);
    if (
      inspected.kind === 'loaded' &&
      ownedSessionIds.has(inspected.checkpoint.sessionId)
    ) {
      ownedRuns.set(runId, { runId, checkpoint: inspected.checkpoint });
    }
  }

  if (ownedRuns.size === 0) {
    return;
  }

  options.assertCleanupOwned?.();
  if (!(await ensureRealDirectory(targetRunsDir))) {
    warn?.(`skipped workflow migration: target runs dir is not a directory`);
    return;
  }

  const sourceGeneratedDir = sourceStorage.getGeneratedWorkflowsDir();
  const targetGeneratedDir = targetStorage.getGeneratedWorkflowsDir();
  const sourceInlineDir = path.dirname(
    sourceStorage.getInlineWorkflowScriptPath('wf_0'),
  );
  const targetInlineDir = path.dirname(
    targetStorage.getInlineWorkflowScriptPath('wf_0'),
  );

  for (const runId of [...ownedRuns.keys()].sort()) {
    const owned = ownedRuns.get(runId)!;
    options.assertCleanupOwned?.();
    if (options.activeRunIds?.has(runId)) {
      continue;
    }

    const sourceSnapshot = sourceStorage.getWorkflowRunSnapshotPath(runId);
    const targetSnapshot = targetStorage.getWorkflowRunSnapshotPath(runId);
    const sourceRunDir = path.join(sourceRunsDir, runId);
    const targetRunDir = path.join(targetRunsDir, runId);
    const sourceInline = sourceStorage.getInlineWorkflowScriptPath(runId);
    const targetInline = targetStorage.getInlineWorkflowScriptPath(runId);

    try {
      const runDirStat = await lstatOptional(sourceRunDir);
      if (runDirStat !== undefined && !runDirStat.isDirectory()) {
        warn?.(`skipped workflow ${runId}: source run dir is not a directory`);
        continue;
      }
      const hasRunDir = runDirStat !== undefined;

      let checkpointForRewrite = owned.checkpoint;
      if (hasRunDir) {
        const inspected = await inspectCheckpoint(
          path.join(sourceRunDir, 'checkpoint.json'),
          runId,
        );
        if (inspected.kind === 'unreadable') {
          warn?.(
            `skipped workflow ${runId}: unreadable checkpoint (${inspected.reason})`,
          );
          continue;
        }
        if (inspected.kind === 'loaded') {
          if (!isCheckpointExited(inspected.checkpoint, checkRunning)) {
            continue;
          }
          checkpointForRewrite = inspected.checkpoint;
        }
      }

      let hasInlineScript = false;
      const sourceInlineDirsValid = await checkNonSymlinkSubdirs([
        sourceGeneratedDir,
        sourceInlineDir,
      ]);
      if (!sourceInlineDirsValid) {
        if (
          owned.snapshot?.scriptPath === sourceInline ||
          checkpointForRewrite?.scriptPath === sourceInline
        ) {
          warn?.(
            `skipped workflow ${runId}: source inline directory is not a directory`,
          );
          continue;
        }
      } else {
        const inlineStat = await lstatOptional(sourceInline);
        if (inlineStat !== undefined) {
          if (!inlineStat.isFile()) {
            warn?.(
              `skipped workflow ${runId}: inline script is not a regular file`,
            );
            continue;
          }
          hasInlineScript = true;
        }
      }

      const hasSnapshot = owned.snapshot !== undefined;
      if (
        (hasSnapshot && (await lstatOptional(targetSnapshot)) !== undefined) ||
        (hasRunDir && (await lstatOptional(targetRunDir)) !== undefined) ||
        (hasInlineScript && (await lstatOptional(targetInline)) !== undefined)
      ) {
        warn?.(`skipped workflow ${runId}: destination already exists`);
        continue;
      }

      if (
        hasInlineScript &&
        !(await checkNonSymlinkSubdirs([targetGeneratedDir, targetInlineDir]))
      ) {
        warn?.(
          `skipped workflow ${runId}: target inline directory is not a directory`,
        );
        continue;
      }

      let movedInline = false;
      let movedRunDir = false;
      try {
        if (hasInlineScript) {
          if (
            !(await ensureRealDirectory(targetGeneratedDir)) ||
            !(await ensureRealDirectory(targetInlineDir))
          ) {
            warn?.(
              `skipped workflow ${runId}: could not prepare target inline directory`,
            );
            continue;
          }
          await moveFileNoClobber(sourceInline, targetInline);
          movedInline = true;
        }

        if (hasRunDir) {
          await moveDirNoClobber(sourceRunDir, targetRunDir);
          movedRunDir = true;
        }

        if (hasSnapshot && owned.snapshot !== undefined) {
          if (hasInlineScript && owned.snapshot.scriptPath === sourceInline) {
            const tempPath = path.join(
              targetRunsDir,
              `${runId}.json.${randomBytes(4).toString('hex')}.tmp`,
            );
            await writeFileNoClobber(
              targetSnapshot,
              tempPath,
              JSON.stringify(
                { ...owned.snapshot, scriptPath: targetInline },
                null,
                2,
              ),
            );
            try {
              await fs.unlink(sourceSnapshot);
            } catch (unlinkError) {
              await fs.unlink(targetSnapshot).catch(() => {});
              throw unlinkError;
            }
          } else {
            await moveFileNoClobber(sourceSnapshot, targetSnapshot);
          }
        }

        if (
          !hasSnapshot &&
          movedRunDir &&
          hasInlineScript &&
          checkpointForRewrite !== undefined &&
          checkpointForRewrite.scriptPath === sourceInline
        ) {
          await atomicWriteFile(
            path.join(targetRunDir, 'checkpoint.json'),
            JSON.stringify({
              ...checkpointForRewrite,
              scriptPath: targetInline,
            }),
            {
              encoding: 'utf8',
              mode: 0o600,
              forceMode: true,
              noFollow: true,
            },
          );
        }
      } catch (moveError) {
        if (movedRunDir) {
          await moveDirNoClobber(targetRunDir, sourceRunDir).catch(() => {});
        }
        if (movedInline) {
          await moveFileNoClobber(targetInline, sourceInline).catch(() => {});
        }
        throw moveError;
      }
    } catch (error) {
      options.assertCleanupOwned?.();
      warn?.(`failed to move workflow artifacts for ${runId}: ${error}`);
    }
  }
}
