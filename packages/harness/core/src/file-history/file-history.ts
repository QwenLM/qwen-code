/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import { randomUUID } from 'node:crypto';
import { diffLines } from 'diff';
import {
  constants,
  linkSync,
  lstatSync,
  statSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import {
  FileWriteTargetChangedError,
  isSameRegularFileVersion,
  resolveFileDeletionPath,
  resolveFileWritePath,
  withFileWriteLock,
} from '../utils/fileWriteTarget.js';
import { runLogger } from '../utils/runLogger.js';

type BackupFileName = string | null;
type FileDeletionState = 'prepared' | 'deleted';
type SnapshotRecorder = (
  entry: FileHistorySnapshotRecord,
) => Promise<void> | void;

export interface FileHistoryBackup {
  backupFileName: BackupFileName;
  /** Capture failed; backupFileName is an unpublished backup id, never null. */
  captureFailed?: true;
  version: number;
  backupTime: Date;
  /** Physical source when capturing a snapshot in a session with Delete. */
  sourcePath?: string;
}

export interface FileHistorySnapshot {
  messageId: string;
  trackedFileBackups: Record<string, FileHistoryBackup>;
  deletions?: Record<string, FileDeletionState>;
  /** Other history keys that addressed a deleted file before unlink. */
  deletionAliases?: Record<string, string>;
  timestamp: Date;
  /** 产生快照时的运行 checkout；旧 JSONL 不含该字段。 */
  cwd?: string;
}

export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
  snapshotSequence: number;
}

export interface FileHistoryDiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  failedFiles?: FileHistoryRewindResult['failedFiles'];
}

export interface FileHistoryRewindResult {
  filesChanged: string[];
  failedFiles: Array<{ path: string; error: string }>;
}

export interface FileHistorySnapshotRecord {
  messageId: string;
  snapshot: FileHistorySnapshot;
  isSnapshotUpdate: boolean;
}

/** Existing callers can surface partial restoration without a new wire result type. */
export function formatFileHistoryRewindFailure(
  result: FileHistoryRewindResult,
): string | undefined {
  if (!result.failedFiles.length) return undefined;
  return `File rewind incomplete: ${result.filesChanged.length} file(s) restored; ${result.failedFiles.length} file(s) could not be restored: ${result.failedFiles.map((file) => file.path).join(', ')}.`;
}

interface FileHistoryManagerOptions {
  cwd: string;
  sessionId: string;
  enabled?: boolean;
  /** Worktree 会话不兼容未记录 checkout 的旧快照，避免相对路径映射到错误目录。 */
  acceptLegacySnapshots?: boolean;
  checkpointRoot?: string;
  recordSnapshot?: SnapshotRecorder;
  recordSnapshotDurably?: (entry: FileHistorySnapshotRecord) => Promise<void>;
}

const MAX_SNAPSHOTS = 100;

/**
 * Private hand-off from the daemon process to a materialized Worker. This is
 * intentionally not a Host/SDK option: the daemon owns the persistent root.
 */
export const ENV_DAEMON_FILE_CHECKPOINT_ROOT = `${BRAND_FIXED_ENV_PREFIX}INTERNAL_DAEMON_FILE_CHECKPOINT_ROOT`;

export function getFileCheckpointRoot(
  configDir = Storage.getGlobalConfigDir(),
): string {
  return path.join(configDir, 'file-history');
}

/** 当前进程的 checkpoint 根；daemon 可通过私有 env 覆盖给 Worker。 */
export function resolveFileCheckpointRoot(
  checkpointRoot?: string,
): string {
  const configured =
    checkpointRoot ?? process.env[ENV_DAEMON_FILE_CHECKPOINT_ROOT];
  return path.resolve(
    configured?.trim() ? configured : getFileCheckpointRoot(),
  );
}

export async function deleteFileCheckpointSession(
  checkpointRoot: string,
  sessionId: string,
): Promise<void> {
  const root = path.resolve(checkpointRoot);
  const target = path.resolve(root, sessionId);
  if (!sessionId || path.dirname(target) !== root) {
    throw new Error(`Invalid file checkpoint Session id: ${sessionId}`);
  }
  await rm(target, { recursive: true, force: true });
}

/**
 * Copy every backup blob referenced by `snapshots` from the source session's
 * checkpoint directory into the target session's directory. Fork creation calls
 * this up front so resuming the new session never has to write or copy again.
 */
export async function copyFileHistoryBackupFiles(options: {
  checkpointRoot: string;
  sourceSessionId: string;
  targetSessionId: string;
  snapshots: readonly FileHistorySnapshot[];
  strict?: boolean;
}): Promise<void> {
  const root = path.resolve(options.checkpointRoot);
  const targetDir = path.join(root, options.targetSessionId);
  const strict = options.strict === true;
  if (strict) {
    await rm(targetDir, { recursive: true, force: true });
  }
  await mkdir(targetDir, { recursive: true });

  const backupFileNames = new Set<string>();
  for (const snapshot of options.snapshots) {
    for (const backup of Object.values(snapshot.trackedFileBackups)) {
      // captureFailed 的 id 从未发布成 blob；跳过，避免把已知失败当成缺失。
      if (!backup.captureFailed && backup.backupFileName) {
        backupFileNames.add(backup.backupFileName);
      }
    }
  }

  const copyFailures: Array<{ backupFileName: string; error: unknown }> = [];
  await Promise.all(
    Array.from(backupFileNames, async (backupFileName) => {
      const sourcePath = path.join(
        root,
        options.sourceSessionId,
        backupFileName,
      );
      const targetPath = path.join(targetDir, backupFileName);
      try {
        await link(sourcePath, targetPath);
      } catch (error) {
        if (isErrno(error, 'EEXIST')) {
          return;
        }
        try {
          await copyFile(sourcePath, targetPath);
        } catch (copyError) {
          if (isErrno(copyError, 'EEXIST')) {
            return;
          }
          copyFailures.push({ backupFileName, error: copyError });
          runLogger.warn(
            `FileHistory: 迁移备份失败 (${backupFileName})`,
            copyError,
          );
        }
      }
    }),
  );

  if (copyFailures.length > 0) {
    runLogger.warn(
      `FileHistory: session ${options.sourceSessionId} -> ${options.targetSessionId} 迁移完成，但有 ${copyFailures.length} 个备份文件未迁移。`,
    );
    if (strict) {
      await rm(targetDir, { recursive: true, force: true });
      throw new AggregateError(
        copyFailures.map(({ error }) => error),
        `FileHistory: failed to copy ${copyFailures.length} checkpoint backup file(s) for fork ${options.targetSessionId}.`,
      );
    }
  }
}

export class FileHistoryManager {
  private cwd: string;
  private readonly checkpointRoot: string;
  private sessionId: string;
  private readonly enabled: boolean;
  private readonly acceptLegacySnapshots: boolean;
  private recordSnapshot?: SnapshotRecorder;
  private readonly recordSnapshotDurably?: FileHistoryManagerOptions['recordSnapshotDurably'];
  private readonly createdThisTurn = new Map<string, Stats>();
  private snapshotUpdates: Promise<void> = Promise.resolve();
  private state: FileHistoryState = {
    snapshots: [],
    trackedFiles: new Set<string>(),
    snapshotSequence: 0,
  };
  private persistedSnapshotMessageIds = new Set<string>();

  constructor(options: FileHistoryManagerOptions) {
    this.cwd = path.resolve(options.cwd);
    this.checkpointRoot = resolveFileCheckpointRoot(options.checkpointRoot);
    this.sessionId = options.sessionId;
    this.enabled = options.enabled ?? true;
    this.acceptLegacySnapshots = options.acceptLegacySnapshots ?? true;
    this.recordSnapshot = options.recordSnapshot;
    this.recordSnapshotDurably = options.recordSnapshotDurably;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  setSessionId(sessionId: string): void {
    if (sessionId !== this.sessionId) this.createdThisTurn.clear();
    this.sessionId = sessionId;
  }

  setRecorder(recordSnapshot: SnapshotRecorder | undefined): void {
    this.recordSnapshot = recordSnapshot;
  }

  getState(): Readonly<FileHistoryState> {
    return this.state;
  }

  getSnapshots(): FileHistorySnapshot[] {
    return [...this.state.snapshots];
  }

  reset(): void {
    this.state = {
      snapshots: [],
      trackedFiles: new Set<string>(),
      snapshotSequence: 0,
    };
    this.persistedSnapshotMessageIds.clear();
    this.createdThisTurn.clear();
  }

  /** 切换运行 checkout 时不允许复用旧 checkout 的相对路径快照。 */
  rebaseCwd(cwd: string): void {
    const nextCwd = path.resolve(cwd);
    if (nextCwd === this.cwd) {
      return;
    }
    const messageId = this.state.snapshots.at(-1)?.messageId;
    this.cwd = nextCwd;
    this.reset();
    if (messageId) {
      // Enter/Exit 可以发生在同一轮工具调用中；保留消息锚点，首次编辑时
      // 为新 checkout 创建备份，不继承旧 checkout 的任何文件或备份。
      this.state.snapshots.push({
        messageId,
        cwd: nextCwd,
        timestamp: new Date(),
        trackedFileBackups: {},
      });
      this.state.snapshotSequence = 1;
    }
  }

  restoreStateFromSnapshots(snapshots: readonly FileHistorySnapshot[]): void {
    if (!this.enabled) {
      this.reset();
      return;
    }

    const normalizedSnapshots: FileHistorySnapshot[] = [];
    const trackedFiles = new Set<string>();
    for (const snapshot of snapshots) {
      if (!this.isSnapshotCompatible(snapshot)) {
        continue;
      }
      const snapshotCwd = snapshot.cwd ? path.resolve(snapshot.cwd) : undefined;
      const backups = new Map<string, FileHistoryBackup>();
      for (const [filePath, backup] of Object.entries(
        snapshot.trackedFileBackups,
      )) {
        const trackingPath = this.normalizeTrackingPath(filePath);
        trackedFiles.add(trackingPath);
        backups.set(trackingPath, {
          ...backup,
          backupTime: new Date(backup.backupTime),
        });
      }
      const deletions =
        snapshotCwd && snapshot.deletions
          ? Object.fromEntries(
              Object.entries(snapshot.deletions)
                .map(
                  ([file, state]) =>
                    [this.normalizeTrackingPath(file), state] as const,
                )
                .filter(
                  ([file, state]) =>
                    backups.has(file) &&
                    (state === 'prepared' || state === 'deleted'),
                ),
            )
          : undefined;
      normalizedSnapshots.push({
        ...snapshot,
        ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
        timestamp: new Date(snapshot.timestamp),
        trackedFileBackups: Object.fromEntries(backups),
        deletions,
        deletionAliases: deletions
          ? Object.fromEntries(
              Object.entries(snapshot.deletionAliases ?? {}).flatMap(
                ([alias, target]) => {
                  if (typeof target !== 'string') return [];
                  const trackingPath = this.normalizeTrackingPath(target);
                  return Object.hasOwn(deletions, trackingPath)
                    ? [[this.normalizeTrackingPath(alias), trackingPath]]
                    : [];
                },
              ),
            )
          : undefined,
      });
    }

    this.state = {
      snapshots: normalizedSnapshots,
      trackedFiles,
      snapshotSequence: normalizedSnapshots.length,
    };
    this.createdThisTurn.clear();
    this.persistedSnapshotMessageIds = new Set(
      normalizedSnapshots.map((snapshot) => snapshot.messageId),
    );
  }

  async rehydrateFromResume(options: {
    sourceSessionId: string;
    snapshots: readonly FileHistorySnapshot[];
    persistToTranscript?: boolean;
    /** Fork creation already copied every blob; resume only restores memory. */
    copyBackupFiles?: boolean;
    strictBackupCopy?: boolean;
  }): Promise<void> {
    if (!this.enabled) {
      this.reset();
      return;
    }

    const {
      sourceSessionId,
      snapshots,
      persistToTranscript = false,
      copyBackupFiles = true,
      strictBackupCopy = false,
    } = options;
    const compatibleSnapshots = snapshots.filter((snapshot) =>
      this.isSnapshotCompatible(snapshot),
    );
    if (copyBackupFiles && sourceSessionId !== this.sessionId) {
      await copyFileHistoryBackupFiles({
        checkpointRoot: this.checkpointRoot,
        sourceSessionId,
        targetSessionId: this.sessionId,
        snapshots: compatibleSnapshots,
        strict: strictBackupCopy,
      });
    }

    this.restoreStateFromSnapshots(compatibleSnapshots);

    if (!persistToTranscript || !this.recordSnapshot) {
      return;
    }

    for (const snapshot of this.state.snapshots) {
      await this.recordSnapshot({
        messageId: snapshot.messageId,
        snapshot,
        isSnapshotUpdate: false,
      });
      this.persistedSnapshotMessageIds.add(snapshot.messageId);
    }
  }

  makeSnapshot(messageId: string): Promise<void> {
    return this.enqueueSnapshotUpdate(() => this.captureSnapshot(messageId));
  }

  private async captureSnapshot(messageId: string): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const captured = this.state;
    const backups = new Map<string, FileHistoryBackup>();
    const mostRecentSnapshot = captured.snapshots.at(-1);

    if (mostRecentSnapshot) {
      await Promise.all(
        Array.from(captured.trackedFiles, async (trackingPath) => {
          const filePath = this.toAbsolutePath(trackingPath);
          const latestBackup = Object.hasOwn(
            mostRecentSnapshot.trackedFileBackups,
            trackingPath,
          )
            ? mostRecentSnapshot.trackedFileBackups[trackingPath]
            : undefined;
          const nextVersion = latestBackup ? latestBackup.version + 1 : 1;
          const sourcePath = this.recordSnapshotDurably
            ? await resolveCheckpointPath(filePath)
            : undefined;
          const source = sourcePath ?? filePath;
          try {
            const fileStats = await this.tryStat(source);

            if (!fileStats) {
              backups.set(trackingPath, {
                backupFileName: null,
                version: nextVersion,
                backupTime: new Date(),
              });
              return;
            }

            if (
              latestBackup &&
              !latestBackup.captureFailed &&
              typeof latestBackup.backupFileName === 'string' &&
              !(await this.checkOriginFileChanged(
                source,
                latestBackup.backupFileName,
                fileStats,
                !!this.recordSnapshotDurably,
              ))
            ) {
              backups.set(
                trackingPath,
                sourcePath ? { ...latestBackup, sourcePath } : latestBackup,
              );
              return;
            }

            backups.set(
              trackingPath,
              await this.createBackup(source, nextVersion),
            );
          } catch (error) {
            backups.set(
              trackingPath,
              this.unavailableBackup(filePath, nextVersion, error),
            );
          }
        }),
      );
    }

    if (this.state !== captured) return;

    this.createdThisTurn.clear();
    // A later turn can still checkpoint the absence caused by Delete. Keep
    // the no-overwrite guard until a snapshot records a file at that path.
    const deletions = Object.fromEntries(
      Object.entries(mostRecentSnapshot?.deletions ?? {}).filter(
        ([file]) => backups.get(file)?.backupFileName === null,
      ),
    );
    const newSnapshot: FileHistorySnapshot = {
      messageId,
      trackedFileBackups: Object.fromEntries(backups),
      timestamp: new Date(),
      cwd: this.cwd,
      ...(Object.keys(deletions).length > 0 && {
        deletions,
        deletionAliases: Object.fromEntries(
          Object.entries(mostRecentSnapshot?.deletionAliases ?? {}).filter(
            ([, file]) => Object.hasOwn(deletions, file),
          ),
        ),
      }),
    };
    const snapshots = [...this.state.snapshots, newSnapshot];
    this.state = {
      ...this.state,
      snapshots:
        snapshots.length > MAX_SNAPSHOTS
          ? snapshots.slice(-MAX_SNAPSHOTS)
          : snapshots,
      snapshotSequence: this.state.snapshotSequence + 1,
    };

    if (Object.keys(newSnapshot.trackedFileBackups).length > 0) {
      await this.persistSnapshot(newSnapshot, false);
    }
  }

  trackEdit(filePath: string, messageId: string): Promise<void> {
    return this.enqueueSnapshotUpdate(() =>
      this.captureEdit(filePath, messageId),
    );
  }

  /** Carry creation forward only across writes to the last managed version. */
  recordFileWrite(
    ioPath: string,
    messageId: string,
    before: Stats | undefined,
    after: Stats,
  ): void {
    if (
      !this.enabled ||
      !this.recordSnapshotDurably ||
      this.state.snapshots.at(-1)?.messageId !== messageId ||
      !after.isFile()
    ) {
      return;
    }
    const created = this.createdThisTurn.get(ioPath);
    if (!before || (created && isSameRegularFileVersion(created, before))) {
      this.createdThisTurn.set(ioPath, after);
    } else {
      this.createdThisTurn.delete(ioPath);
    }
  }

  private async captureEdit(
    filePath: string,
    messageId: string,
  ): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const absoluteFilePath = path.resolve(filePath);
    const trackingPath = this.toTrackingPath(absoluteFilePath);
    const mostRecent = this.state.snapshots.at(-1);

    if (!mostRecent || mostRecent.messageId !== messageId) {
      return;
    }

    if (Object.hasOwn(mostRecent.trackedFileBackups, trackingPath)) {
      return;
    }

    const backup = await this.createBackup(absoluteFilePath, 1);
    if (this.state.snapshots.at(-1) !== mostRecent) {
      return;
    }

    const updatedSnapshot: FileHistorySnapshot = {
      ...mostRecent,
      cwd: this.cwd,
      trackedFileBackups: {
        ...mostRecent.trackedFileBackups,
        [trackingPath]: backup,
      },
    };
    this.updateLatestSnapshot(updatedSnapshot, trackingPath);
    await this.persistSnapshot(
      updatedSnapshot,
      this.persistedSnapshotMessageIds.has(messageId),
    );
  }

  /** Commit the original bytes and their transcript reference before deleting. */
  deleteWithCheckpoint(
    filePath: string,
    messageId: string,
    recheckTarget: () => void,
  ): Promise<void> {
    return this.enqueueSnapshotUpdate(async () => {
      const record = this.recordSnapshotDurably;
      const before = this.state;
      const snapshot = before.snapshots.at(-1);
      const sessionId = this.sessionId;
      if (!this.enabled || !record || snapshot?.messageId !== messageId) {
        throw new Error('A persisted file checkpoint is required to delete.');
      }
      const assertCurrent = (expected: FileHistorySnapshot) => {
        if (
          this.state.snapshots.at(-1) !== expected ||
          this.sessionId !== sessionId
        ) {
          throw new Error('The session checkpoint changed before deletion.');
        }
      };

      const source = resolveFileDeletionPath(this.cwd, filePath);
      recheckTarget();
      const [current, physicalFile, physicalCwd] = await Promise.all([
        lstat(source),
        realpath(source),
        realpath(this.cwd),
      ]);
      if (!current.isFile()) {
        throw new Error('Delete requires an existing regular file.');
      }
      const trackingPath = path.relative(physicalCwd, physicalFile);
      const aliases = new Set(
        (
          await Promise.all(
            Array.from(before.trackedFiles, async (trackedPath) =>
              trackedPath !== trackingPath &&
              (await resolveCheckpointPath(
                this.toAbsolutePath(trackedPath),
              )) === physicalFile
                ? trackedPath
                : undefined,
            ),
          )
        ).filter((alias) => alias !== undefined),
      );
      recheckTarget();
      const existing = this.getSnapshotBackup(
        snapshot,
        trackingPath,
        aliases,
        physicalFile,
      );
      const created = this.createdThisTurn.get(physicalFile);
      const canReuse =
        existing &&
        (existing.backupFileName !== null ||
          (created && isSameRegularFileVersion(created, current)));
      const backup = canReuse
        ? existing
        : await this.createBackup(physicalFile, existing?.version ?? 1, true);
      if (
        backup.captureFailed ||
        (!canReuse && backup.backupFileName === null)
      ) {
        throw new Error('The file could not be backed up before deletion.');
      }
      if (backup.backupFileName !== null) {
        const backupFile = await this.getDeletionBackup(backup.backupFileName);
        await access(backupFile.path, constants.R_OK);
      }
      assertCurrent(snapshot);
      recheckTarget();

      const prepared: FileHistorySnapshot = {
        ...snapshot,
        cwd: this.cwd,
        trackedFileBackups: {
          ...snapshot.trackedFileBackups,
          [trackingPath]: backup,
        },
        deletions: { ...snapshot.deletions, [trackingPath]: 'prepared' },
        ...(aliases.size > 0 && {
          deletionAliases: {
            ...snapshot.deletionAliases,
            ...Object.fromEntries(
              Array.from(aliases, (alias) => [alias, trackingPath]),
            ),
          },
        }),
      };
      const recordUpdate = (value: FileHistorySnapshot) =>
        record({
          messageId,
          snapshot: value,
          isSnapshotUpdate: this.persistedSnapshotMessageIds.has(messageId),
        });
      await recordUpdate(prepared);
      assertCurrent(snapshot);
      this.updateLatestSnapshot(prepared, trackingPath);
      this.persistedSnapshotMessageIds.add(messageId);

      try {
        recheckTarget();
        unlinkSync(source);
      } catch (error) {
        try {
          await recordUpdate(snapshot);
          assertCurrent(prepared);
          this.state = before;
        } catch (rollbackError) {
          runLogger.warn(
            'FileHistory: Could not roll back prepared deletion.',
            rollbackError,
          );
        }
        throw error;
      }
      const deleted: FileHistorySnapshot = {
        ...prepared,
        deletions: { ...prepared.deletions, [trackingPath]: 'deleted' },
      };
      this.createdThisTurn.delete(physicalFile);
      try {
        await recordUpdate(deleted);
        assertCurrent(prepared);
        this.updateLatestSnapshot(deleted, trackingPath);
      } catch (error) {
        runLogger.warn(
          'FileHistory: Could not confirm deletion checkpoint.',
          error,
        );
      }
    });
  }

  private enqueueSnapshotUpdate(operation: () => Promise<void>): Promise<void> {
    const run = this.snapshotUpdates.then(operation);
    this.snapshotUpdates = run.catch(() => {});
    return run;
  }

  private updateLatestSnapshot(
    snapshot: FileHistorySnapshot,
    trackingPath: string,
  ): void {
    const snapshots = [...this.state.snapshots.slice(0, -1), snapshot];
    const trackedFiles = new Set(this.state.trackedFiles).add(trackingPath);
    this.state = { ...this.state, snapshots, trackedFiles };
  }

  async rewind(messageId: string): Promise<string[]> {
    return (await this.rewindDetailed(messageId)).filesChanged;
  }

  async rewindDetailed(messageId: string): Promise<FileHistoryRewindResult> {
    if (!this.enabled) {
      return { filesChanged: [], failedFiles: [] };
    }

    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      throw new Error(`未找到 messageId=${messageId} 对应的文件快照。`);
    }

    const files = await this.getRewindFiles(targetSnapshot);
    const guardedPaths = files
      .filter(({ isDeletion }) => isDeletion)
      .map(({ filePath }) => filePath);
    const filesChanged: string[] = [];
    const rewindFailures: Array<{ filePath: string; error: unknown }> = [];
    for (const { filePath, backup: targetBackup, isDeletion } of files) {
      try {
        const backupFileName = targetBackup?.backupFileName;

        if (backupFileName === undefined || targetBackup?.captureFailed) {
          throw new Error('No usable backup was captured for this checkpoint.');
        }

        if (isDeletion) {
          const restored = await withFileWriteLock(filePath, undefined, () =>
            this.restoreDeletedFile(filePath, backupFileName),
          );
          if (restored) filesChanged.push(filePath);
          continue;
        }

        if (backupFileName === null) {
          try {
            if (guardedPaths.length) {
              // An absent alias may become resolvable during this rewind.
              if (hasFileIdentity(guardedPaths, lstatSync(filePath), lstatSync)) {
                continue;
              }
              unlinkSync(filePath);
            } else {
              await unlink(filePath);
            }
            filesChanged.push(filePath);
          } catch (error) {
            if (!isErrno(error, 'ENOENT')) {
              throw error;
            }
          }
          continue;
        }

        // A missing source and missing backup are not proof of a valid restore.
        if (!(await this.tryStat(this.resolveBackupPath(backupFileName)))) {
          throw new Error('The checkpoint backup is missing.');
        }
        if (
          (await this.checkOriginFileChanged(filePath, backupFileName)) &&
          (await this.restoreBackup(filePath, backupFileName, guardedPaths))
        ) {
          filesChanged.push(filePath);
        }
      } catch (error) {
        rewindFailures.push({ filePath, error });
        runLogger.warn(`FileHistory: 回退文件失败 (${filePath})`, error);
      }
    }

    if (rewindFailures.length > 0) {
      runLogger.warn(
        `FileHistory: messageId=${messageId} 回退完成，但有 ${rewindFailures.length} 个文件恢复失败。`,
      );
    }

    return {
      filesChanged,
      failedFiles: rewindFailures.map(({ filePath, error }) => ({
        path: filePath,
        error: error instanceof Error ? error.message : String(error),
      })),
    };
  }

  canRewind(messageId: string): boolean {
    return this.state.snapshots.some(
      (snapshot) => snapshot.messageId === messageId,
    );
  }

  async hasAnyChanges(messageId: string): Promise<boolean> {
    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      return false;
    }

    for (const {
      filePath,
      backup: targetBackup,
      isDeletion,
    } of await this.getRewindFiles(targetSnapshot)) {
      const backupFileName = targetBackup?.backupFileName;

      if (backupFileName === undefined || targetBackup?.captureFailed) {
        return true; // Keep the checkpoint visible so its failure can be explained.
      }
      if (isDeletion) {
        try {
          if (await this.inspectDeletedFile(filePath, backupFileName))
            return true;
        } catch {
          return true;
        }
        continue;
      }
      if (backupFileName === null) {
        if (await pathExists(filePath)) {
          return true;
        }
        continue;
      }
      if (await this.checkOriginFileChanged(filePath, backupFileName)) {
        return true;
      }
    }

    return false;
  }

  async getDiffStats(
    messageId: string,
  ): Promise<FileHistoryDiffStats | undefined> {
    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      return undefined;
    }

    const filesChanged: string[] = [];
    const failedFiles: FileHistoryRewindResult['failedFiles'] = [];
    let insertions = 0;
    let deletions = 0;

    for (const {
      filePath,
      backup: targetBackup,
      isDeletion,
    } of await this.getRewindFiles(targetSnapshot)) {
      const backupFileName = targetBackup?.backupFileName;

      let stats: FileHistoryDiffStats;
      try {
        if (backupFileName === undefined || targetBackup?.captureFailed) {
          throw new Error('No usable backup was captured for this checkpoint.');
        }
        if (
          isDeletion &&
          !(await this.inspectDeletedFile(filePath, backupFileName))
        ) {
          continue;
        }
        stats = await this.computeDiffStatsForFile(
          filePath,
          backupFileName === null ? undefined : backupFileName,
          isDeletion,
        );
        if (isDeletion) filesChanged.push(filePath);
      } catch (error) {
        failedFiles.push({
          path: filePath,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (
        (stats.insertions > 0 || stats.deletions > 0) &&
        !filesChanged.includes(filePath)
      ) {
        filesChanged.push(filePath);
      } else if (backupFileName === null && (await pathExists(filePath))) {
        filesChanged.push(filePath);
      }

      insertions += stats.insertions;
      deletions += stats.deletions;
    }

    return {
      filesChanged,
      insertions,
      deletions,
      ...(failedFiles.length ? { failedFiles } : {}),
    };
  }

  async checkOriginFileChanged(
    originalFile: string,
    backupFileName: string,
    originalStatsHint?: Stats,
    verifyContents = false,
  ): Promise<boolean> {
    const backupPath = this.resolveBackupPath(backupFileName);

    let originalStats: Stats | null = originalStatsHint ?? null;
    if (!originalStats) {
      originalStats = await this.tryStat(originalFile);
    }
    const backupStats = await this.tryStat(backupPath);

    if (originalStats === null || backupStats === null) {
      return true;
    }
    if (
      originalStats.mode !== backupStats.mode ||
      originalStats.size !== backupStats.size
    ) {
      return true;
    }
    if (!verifyContents && originalStats.mtimeMs < backupStats.mtimeMs) {
      return false;
    }

    try {
      const [originalContent, backupContent] = await Promise.all([
        readFile(originalFile),
        readFile(backupPath),
      ]);
      return !originalContent.equals(backupContent);
    } catch {
      return true;
    }
  }

  private async persistSnapshot(
    snapshot: FileHistorySnapshot,
    isSnapshotUpdate: boolean,
  ): Promise<void> {
    if (!this.recordSnapshot) {
      return;
    }
    try {
      await this.recordSnapshot({
        messageId: snapshot.messageId,
        snapshot,
        isSnapshotUpdate,
      });
      this.persistedSnapshotMessageIds.add(snapshot.messageId);
    } catch (error) {
      runLogger.warn(
        'FileHistory: Failed to persist checkpoint; it is only available in this process.',
        error,
      );
    }
  }


  private unavailableBackup(
    filePath: string,
    version: number,
    error: unknown,
    backupFileName = `${randomUUID()}@v${version}`,
  ): FileHistoryBackup {
    runLogger.warn(
      `FileHistory: Failed to capture ${filePath}; editing may continue, but this file cannot be restored to this checkpoint.`,
      error,
    );
    return {
      backupFileName,
      captureFailed: true,
      version,
      backupTime: new Date(),
    };
  }

  private async createBackup(
    filePath: string,
    version: number,
    requireRegularFile = false,
  ): Promise<FileHistoryBackup> {
    // checkout 切换或重启后版本号可能重用，备份标识必须独立，不能覆盖旧 JSONL 引用的内容。
    const backupFileName = `${randomUUID()}@v${version}`;
    const backupPath = this.resolveBackupPath(backupFileName);

    // Publish only a complete backup. Older readers ignore captureFailed and
    // safely see a missing final file; they must never read a partial copy.
    const temporaryPath = `${backupPath}.tmp`;
    let sourcePath: string | undefined;
    try {
      let sourceStats: Stats;
      try {
        if (this.recordSnapshotDurably) {
          sourcePath = requireRegularFile ? filePath : await realpath(filePath);
        }
        sourceStats = await (requireRegularFile ? lstat : stat)(
          sourcePath ?? filePath,
        );
        if (requireRegularFile && !sourceStats.isFile()) {
          throw new Error('Delete requires an existing regular file.');
        }
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          return { backupFileName: null, version, backupTime: new Date() };
        }
        throw error;
      }
      try {
        await copyFile(
          sourcePath ?? filePath,
          temporaryPath,
          constants.COPYFILE_EXCL,
        );
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
        await mkdir(path.dirname(temporaryPath), { recursive: true });
        await copyFile(
          sourcePath ?? filePath,
          temporaryPath,
          constants.COPYFILE_EXCL,
        );
      }
      await chmod(
        temporaryPath,
        requireRegularFile ? sourceStats.mode & 0o777 : sourceStats.mode,
      );
      await rename(temporaryPath, backupPath);
      return {
        backupFileName,
        version,
        backupTime: new Date(),
        ...(sourcePath && { sourcePath }),
      };
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch((cleanupError) => {
        runLogger.warn(
          'FileHistory: Failed to remove incomplete backup.',
          cleanupError,
        );
      });
      return {
        ...this.unavailableBackup(filePath, version, error, backupFileName),
        ...(sourcePath && { sourcePath }),
      };
    }
  }

  private async restoreBackup(
    filePath: string,
    backupFileName: string,
    guardedPaths: readonly string[],
  ): Promise<boolean> {
    const backupPath = this.resolveBackupPath(backupFileName);
    const backupStats = await stat(backupPath);

    const copy = async (): Promise<boolean> => {
      let flags = 0;
      if (guardedPaths.length) {
        try {
          if (hasFileIdentity(guardedPaths, statSync(filePath), statSync)) {
            return false;
          }
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) throw error;
          flags = constants.COPYFILE_EXCL;
        }
      }
      await copyFile(backupPath, filePath, flags);
      return true;
    };
    try {
      if (!(await copy())) return false;
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw error;
      }
      await mkdir(path.dirname(filePath), { recursive: true });
      if (!(await copy())) return false;
    }

    await chmod(filePath, backupStats.mode);
    return true;
  }

  private async computeDiffStatsForFile(
    filePath: string,
    backupFileName?: string,
    currentMissing = false,
  ): Promise<FileHistoryDiffStats> {
    const [currentContent, backupContent] = await Promise.all([
      currentMissing ? Promise.resolve(null) : readFileOrNull(filePath),
      backupFileName
        ? readFileOrNull(this.resolveBackupPath(backupFileName))
        : Promise.resolve(null),
    ]);

    if (backupFileName && backupContent === null) {
      throw new Error('The checkpoint backup is missing.');
    }
    if (currentContent === null && backupContent === null) {
      return { filesChanged: [], insertions: 0, deletions: 0 };
    }

    const changes = diffLines(
      currentContent?.toString('utf8') ?? '',
      backupContent?.toString('utf8') ?? '',
    );
    let insertions = 0;
    let deletions = 0;
    for (const change of changes) {
      if (change.added) {
        insertions += change.count ?? 0;
      }
      if (change.removed) {
        deletions += change.count ?? 0;
      }
    }

    return {
      filesChanged: [filePath],
      insertions,
      deletions,
    };
  }

  private resolveBackupPath(
    backupFileName: string,
    sessionId = this.sessionId,
  ): string {
    return path.join(this.getSessionBackupDir(sessionId), backupFileName);
  }

  private getSessionBackupDir(sessionId = this.sessionId): string {
    return path.join(this.checkpointRoot, sessionId);
  }

  private getSnapshotBackup(
    snapshot: FileHistorySnapshot,
    trackingPath: string,
    aliases?: ReadonlySet<string>,
    physicalFile?: string,
  ): FileHistoryBackup | undefined {
    if (
      aliases?.size &&
      !Object.hasOwn(snapshot.deletions ?? {}, trackingPath)
    ) {
      // Only reuse alias bytes if it pointed here when they were captured.
      return Object.entries(snapshot.trackedFileBackups).find(
        ([file, backup]) =>
          file === trackingPath
            ? !backup.sourcePath || backup.sourcePath === physicalFile
            : physicalFile !== undefined &&
              aliases.has(file) &&
              backup.sourcePath === physicalFile,
      )?.[1];
    }
    const backup = Object.hasOwn(snapshot.trackedFileBackups, trackingPath)
      ? snapshot.trackedFileBackups[trackingPath]
      : undefined;
    return physicalFile &&
      backup?.sourcePath &&
      backup.sourcePath !== physicalFile
      ? undefined
      : backup;
  }

  private getTargetBackup(
    snapshot: FileHistorySnapshot,
    trackingPath: string,
    aliases?: ReadonlySet<string>,
    physicalFile?: string,
  ): FileHistoryBackup | undefined {
    const checkpoint = this.getSnapshotBackup(
      snapshot,
      trackingPath,
      aliases,
      physicalFile,
    );
    if (
      checkpoint ||
      Object.hasOwn(snapshot.trackedFileBackups, trackingPath) ||
      (aliases &&
        [...aliases].some((alias) =>
          Object.hasOwn(snapshot.trackedFileBackups, alias),
        ))
    ) {
      return checkpoint;
    }
    for (const before of this.state.snapshots) {
      const backup = this.getSnapshotBackup(
        before,
        trackingPath,
        aliases,
        physicalFile,
      );
      if (backup?.version === 1) return backup;
    }
    return undefined;
  }

  private async getRewindFiles(snapshot: FileHistorySnapshot) {
    const snapshots = this.state.snapshots.slice(
      this.state.snapshots.indexOf(snapshot),
    );
    const guarded = new Map(
      snapshots.flatMap((value) =>
        Object.keys(value.deletions ?? {}).map(
          (file) => [file, new Set<string>()] as const,
        ),
      ),
    );
    const aliasPaths = new Set<string>();
    for (const value of snapshots) {
      for (const [alias, file] of Object.entries(value.deletionAliases ?? {})) {
        if (guarded.has(file) && !guarded.has(alias)) {
          guarded.get(file)!.add(alias);
          aliasPaths.add(alias);
        }
      }
    }
    if (guarded.size) {
      const physicalPaths = new Map(
        await Promise.all(
          Array.from(
            guarded.keys(),
            async (file) =>
              [
                await resolveCheckpointPath(this.toAbsolutePath(file)),
                file,
              ] as const,
          ),
        ),
      );
      await Promise.all(
        Array.from(this.state.trackedFiles, async (file) => {
          if (guarded.has(file) || aliasPaths.has(file)) return;
          const resolved = await resolveCheckpointPath(
            this.toAbsolutePath(file),
          );
          const target = resolved && physicalPaths.get(resolved);
          if (target) {
            guarded.get(target)!.add(file);
            aliasPaths.add(file);
          }
        }),
      );
    }
    const physicalCwd = guarded.size
      ? await resolveCheckpointPath(this.cwd)
      : undefined;
    return Array.from(this.state.trackedFiles)
      .filter((file) => !aliasPaths.has(file))
      .map((file) => ({
        filePath: this.toAbsolutePath(file),
        backup: this.getTargetBackup(
          snapshot,
          file,
          guarded.get(file),
          physicalCwd && guarded.has(file)
            ? path.resolve(physicalCwd, file)
            : undefined,
        ),
        isDeletion: guarded.has(file),
      }));
  }

  private async getDeletionBackup(backupFileName: string) {
    if (path.basename(backupFileName) !== backupFileName || !backupFileName) {
      throw new Error('Invalid checkpoint backup reference.');
    }
    const backupPath = this.resolveBackupPath(backupFileName);
    const stats = await lstatOrNull(backupPath);
    if (!stats?.isFile()) throw new Error('The checkpoint backup is missing.');
    return { path: backupPath, mode: stats.mode & 0o777 };
  }

  /** Return a restore plan only when the target is absent and needs a backup. */
  private async inspectDeletedFile(
    filePath: string,
    backupFileName: BackupFileName,
  ) {
    const ioPath = resolveFileDeletionPath(this.cwd, filePath);
    const current = await lstatOrNull(ioPath);
    const backup =
      backupFileName === null
        ? undefined
        : await this.getDeletionBackup(backupFileName);
    if (!current) return backup && { ioPath, backup };
    if (backup && current.isFile() && (current.mode & 0o777) === backup.mode) {
      const [content, original] = await Promise.all([
        readFile(ioPath),
        readFile(backup.path),
      ]);
      if (content.equals(original)) return undefined;
    }
    throw new Error('A different file now exists at the deleted path.');
  }

  private async restoreDeletedFile(
    filePath: string,
    backupFileName: BackupFileName,
  ): Promise<boolean> {
    const plan = await this.inspectDeletedFile(filePath, backupFileName);
    if (!plan) return false;
    const { ioPath, backup } = plan;
    const temporaryPath = path.join(
      path.dirname(ioPath),
      `.qoder-restore-${randomUUID()}.tmp`,
    );
    await copyFile(backup.path, temporaryPath, constants.COPYFILE_EXCL);
    try {
      await chmod(temporaryPath, backup.mode);
      if (resolveFileDeletionPath(this.cwd, filePath) !== ioPath) {
        throw new Error(
          'The checkout changed before restoring the deleted file.',
        );
      }
      linkSync(temporaryPath, ioPath);
      return true;
    } catch (error) {
      if (isErrno(error, 'EEXIST')) {
        throw new Error('A different file now exists at the deleted path.');
      }
      throw error;
    } finally {
      await rm(temporaryPath, { force: true }).catch((error) => {
        runLogger.warn(
          'FileHistory: Could not remove temporary restore file.',
          error,
        );
      });
    }
  }

  private toTrackingPath(filePath: string): string {
    const absolutePath = path.resolve(filePath);
    if (
      absolutePath.startsWith(this.cwd + path.sep) ||
      absolutePath === this.cwd
    ) {
      return path.relative(this.cwd, absolutePath) || '.';
    }
    return absolutePath;
  }

  private normalizeTrackingPath(trackingPath: string): string {
    if (path.isAbsolute(trackingPath)) {
      return this.toTrackingPath(trackingPath);
    }
    return path.normalize(trackingPath) || '.';
  }

  private isSnapshotCompatible(snapshot: FileHistorySnapshot): boolean {
    if (!snapshot.cwd) {
      return this.acceptLegacySnapshots;
    }
    return path.resolve(snapshot.cwd) === this.cwd;
  }

  private toAbsolutePath(trackingPath: string): string {
    return path.isAbsolute(trackingPath)
      ? trackingPath
      : path.resolve(this.cwd, trackingPath);
  }

  private async tryStat(filePath: string): Promise<Stats | null> {
    try {
      return await stat(filePath);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return null;
      }
      throw error;
    }
  }
}

function hasFileIdentity(
  paths: readonly string[],
  target: Stats,
  readStats: (filePath: string) => Stats,
): boolean {
  return paths.some((filePath) => {
    try {
      const stats = readStats(filePath);
      return stats.dev === target.dev && stats.ino === target.ino;
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return false;
      throw error;
    }
  });
}

/** Resolve live aliases and dangling links without creating a file. */
async function resolveCheckpointPath(
  filePath: string,
): Promise<string | undefined> {
  try {
    return await realpath(filePath);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) return undefined;
  }
  let candidate = filePath;
  const visited = new Set<string>();
  while (!visited.has(candidate)) {
    visited.add(candidate);
    try {
      return resolveFileWritePath(candidate);
    } catch (error) {
      if (!(error instanceof FileWriteTargetChangedError)) return undefined;
      try {
        const target = await readlink(candidate);
        candidate = path.resolve(path.dirname(candidate), target);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

async function lstatOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
}

async function readFileOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return null;
    }
    throw error;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return false;
    }
    throw error;
  }
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
