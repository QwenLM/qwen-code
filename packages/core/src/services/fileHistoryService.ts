/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  diffLines,
  structuredPatch,
  type StructuredPatchHunk as Hunk,
} from 'diff';
import {
  describeEdit,
  planFileRewind,
  type RecordFileEdit,
  type TurnEdits,
} from './file-rewind.js';
import { Storage } from '../config/storage.js';
import { atomicWriteFile, renameWithRetry } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { MAX_DIFF_SIZE_BYTES } from '../utils/gitDiff.js';
import { canonicalWorkingDirectory } from '../utils/file-history-snapshots.js';
import {
  digestFileReadSource,
  readFileHandleBytes,
  type DescriptorFileReadSource,
} from '../utils/file-read-source.js';
import { MAX_SNAPSHOTS } from './file-history-limits.js';
import {
  canTrustVerifiedStatEntry,
  FILE_HISTORY_SNAPSHOT_CONCURRENCY,
  FileHistoryStatCache,
  isSafeForStatFastPath,
  runWithConcurrencyLimit,
} from './file-history-stat-cache.js';

export { MAX_SNAPSHOTS } from './file-history-limits.js';

const debugLogger = createDebugLogger('FILE_HISTORY');

type BackupFileName = string | null;

export interface FileHistoryBackup {
  backupFileName: BackupFileName;
  version: number;
  backupTime: Date;
  // Set when makeSnapshot's per-file backup attempt threw. Distinguishes
  // "we have a confirmed backup of this file at this snapshot" from
  // "we tried to capture this file at this snapshot but failed (so the
  // attached backup, if any, is older than this turn)". Rewind / diff
  // surface failed paths via filesFailed instead of silently restoring
  // stale content as if it were current.
  failed?: boolean;
}

export interface RetainedFileHistoryStorage {
  withWorkingFile<T>(
    path: string,
    operation: (source: DescriptorFileReadSource | null) => Promise<T>,
  ): Promise<T>;
  withBackupFile<T>(
    name: string,
    operation: (source: DescriptorFileReadSource) => Promise<T>,
  ): Promise<T>;
  createBackup(path: string, version: number): Promise<FileHistoryBackup>;
}

async function readRetainedText(
  source: DescriptorFileReadSource | null,
): Promise<EndpointRead> {
  if (!source) return { kind: 'ok', content: '', exists: false };
  if (source.stats.size > MAX_DIFF_SIZE_BYTES)
    return { kind: 'oversized', exists: true };
  const bytes = await readFileHandleBytes(source.fileHandle, source.stats.size);
  if (bytes.length !== source.stats.size)
    throw new Error('Retained file changed while reading.');
  return { kind: 'ok', content: bytes.toString('utf8'), exists: true };
}

type CodeRewinds = Record<
  string,
  { targetPromptId: string; resultHash: string | null }
>;

export interface FileHistorySnapshot {
  promptId: string;
  /** Missing on legacy checkpoints. An empty map means no successful writes. */
  edits?: TurnEdits;
  /** Separate from tool edits so /diff retains the original turn. */
  rewinds?: CodeRewinds;
  trackedFileBackups: Record<string, FileHistoryBackup>;
  /** Recorded local output or retained endpoint of a deleted successor. */
  diffAfterBackups?: Record<string, FileHistoryBackup>;
  timestamp: Date;
  /**
   * Working directory the snapshot was captured under. Relative tracked
   * paths expand against the service cwd, so a snapshot from another
   * directory must not have its files applied here — `rewind` refuses it.
   * Older payloads lack it; those keep restoring as before.
   */
  cwd?: string;
}

export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
}

type FileHistorySnapshotRecorder = (snapshot: FileHistorySnapshot) => void;

export interface DiffStats {
  lineCountsUnavailable?: boolean;
  conflicts?: string[];
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

export interface RewindResult {
  filesChanged: string[];
  filesFailed: string[];
}

export interface TurnFileDiff {
  filePath: string;
  hunks: Hunk[];
  isNewFile: boolean;
  isDeleted: boolean;
  linesAdded: number;
  linesRemoved: number;
  /** True when the before/after content exceeded `MAX_DIFF_SIZE_BYTES` and
   *  hunk generation was skipped to keep dialog memory bounded. The stats
   *  remain a best-effort line-count delta. */
  oversized: boolean;
  /** True when either endpoint's content contains NUL bytes (the standard
   *  binary sniff). Hunks are empty in that case — rendering them as text
   *  would corrupt the terminal or freeze the renderer. */
  isBinary: boolean;
}

export interface TurnDiff {
  promptId: string;
  timestamp: Date;
  files: TurnFileDiff[];
  stats: {
    filesChanged: number;
    linesAdded: number;
    linesRemoved: number;
    /** Upper bound on candidate files dropped because the turn touched
     *  more than `MAX_TURN_DIFF_FILES`. It is intentionally counted at
     *  the candidate layer (pre-diff) rather than the diff layer (post-
     *  filter for unchanged), so a turn editing 600 files with cap 500
     *  reports `filesOmitted = 100` regardless of how many of the
     *  processed 500 turn out to have no actual change. Some of the
     *  100 may also have had no change — we can't know without paying
     *  the read the cap was specifically meant to avoid. Treat it as
     *  "up to N more files were not surfaced". */
    filesOmitted: number;
  };
}

export const FILE_HISTORY_DIR = 'file-history';

// ---------------------------------------------------------------------------
// Serialization types for JSONL persistence
// ---------------------------------------------------------------------------

export interface SerializedFileHistorySnapshot {
  promptId: string;
  /** Missing on legacy checkpoints. An empty map means no successful writes. */
  edits?: TurnEdits;
  rewinds?: CodeRewinds;
  trackedFileBackups: Record<string, SerializedFileHistoryBackup>;
  diffAfterBackups?: Record<string, SerializedFileHistoryBackup>;
  timestamp: string;
  cwd?: string;
}

export interface SerializedFileHistoryBackup {
  backupFileName: string | null;
  version: number;
  backupTime: string;
  failed?: boolean;
}

function serializeBackups(backups: Record<string, FileHistoryBackup>) {
  return Object.fromEntries(
    Object.entries(backups).map(([path, backup]) => [
      path,
      {
        backupFileName: backup.backupFileName,
        version: backup.version,
        backupTime: backup.backupTime.toISOString(),
        failed: backup.failed || undefined,
      },
    ]),
  );
}

export function serializeSnapshot(
  s: FileHistorySnapshot,
): SerializedFileHistorySnapshot {
  return {
    promptId: s.promptId,
    ...(s.edits && { edits: { ...s.edits } }),
    ...(s.rewinds && { rewinds: { ...s.rewinds } }),
    timestamp: s.timestamp.toISOString(),
    trackedFileBackups: serializeBackups(s.trackedFileBackups),
    ...(s.diffAfterBackups
      ? { diffAfterBackups: serializeBackups(s.diffAfterBackups) }
      : {}),
    ...(s.cwd ? { cwd: s.cwd } : {}),
  };
}

function safeParseDate(iso: string): Date {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function deserializeBackups(
  backups: Record<string, SerializedFileHistoryBackup>,
) {
  return Object.fromEntries(
    Object.entries(backups).map(([path, backup]) => [
      path,
      {
        backupFileName: backup.backupFileName,
        version: backup.version,
        backupTime: safeParseDate(backup.backupTime),
        failed: backup.failed,
      },
    ]),
  );
}

export function deserializeSnapshots(
  arr: SerializedFileHistorySnapshot[],
): FileHistorySnapshot[] {
  return arr.map((s) => ({
    promptId: s.promptId,
    ...(s.edits && { edits: { ...s.edits } }),
    ...(s.rewinds && { rewinds: { ...s.rewinds } }),
    timestamp: safeParseDate(s.timestamp),
    trackedFileBackups: deserializeBackups(s.trackedFileBackups),
    ...(s.diffAfterBackups
      ? { diffAfterBackups: deserializeBackups(s.diffAfterBackups) }
      : {}),
    ...(s.cwd ? { cwd: s.cwd } : {}),
  }));
}
/** Per-turn read-fanout cap. Each candidate file may read up to two backups,
 *  so 500 files ≈ 1000 concurrent opens — safely under the typical 4096 fd
 *  ceiling and well below `ulimit -n` defaults on Linux/macOS. */
const MAX_TURN_DIFF_FILES = 500;
/** How many bytes to scan for NUL when sniffing binary content. Matches
 *  git's heuristic and is enough to catch the common cases (PNG/JPEG/PDF
 *  headers, ELF/Mach-O magic) without re-scanning the entire file. */
const BINARY_SNIFF_BYTES = 8 * 1024;

function isENOENT(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    (e as { code: string }).code === 'ENOENT'
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function getBackupFileName(filePath: string, version: number): string {
  const fileNameHash = createHash('sha256')
    .update(filePath)
    .digest('hex')
    .slice(0, 16);
  return `${fileNameHash}@v${version}`;
}

function resolveBackupPath(backupFileName: string, sessionId: string): string {
  const baseDir = resolve(
    Storage.getGlobalQwenDir(),
    FILE_HISTORY_DIR,
    sessionId,
  );
  const backupPath = resolve(baseDir, backupFileName);
  if (!backupPath.startsWith(baseDir + sep)) {
    throw new Error(`backupFileName escapes base directory: ${backupFileName}`);
  }
  return backupPath;
}

// Copy `src` to `dst`, creating the destination directory if it doesn't exist.
// Returns 'src-missing' if the source file is gone (e.g. deleted between an
// earlier `stat` and this call) so callers can distinguish that from a real
// I/O failure instead of treating every ENOENT as a missing target dir.
async function safeCopyFile(
  src: string,
  dst: string,
  mode = 0,
): Promise<'ok' | 'src-missing'> {
  try {
    await copyFile(src, dst, mode);
    return 'ok';
  } catch (e: unknown) {
    if (!isENOENT(e)) throw e;
    if (!(await pathExists(src))) return 'src-missing';
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst, mode);
    return 'ok';
  }
}

interface StatCacheTarget {
  cache: FileHistoryStatCache;
  trackingPath: string;
}

async function createBackup(
  filePath: string,
  version: number,
  sessionId: string,
  statCacheTarget?: StatCacheTarget,
): Promise<FileHistoryBackup> {
  const backupFileName = getBackupFileName(filePath, version);
  const backupPath = resolveBackupPath(backupFileName, sessionId);
  const statStartMs = Date.now();
  const verificationToken = statCacheTarget?.cache.captureToken(
    statCacheTarget.trackingPath,
  );

  let srcStats: Stats;
  try {
    srcStats = await stat(filePath);
  } catch (e: unknown) {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    if (isENOENT(e)) {
      return { backupFileName: null, version, backupTime: new Date() };
    }
    throw e;
  }

  // Publish only complete backups: a crash mid-copy must never leave a
  // truncated blob at the final path, which later reads would treat as a
  // valid checkpoint. The temporary suffix is unique per call because
  // concurrent captures share the deterministic final path (see trackEdit);
  // a shared name would collide on COPYFILE_EXCL and let one call's failure
  // cleanup delete another's in-progress copy.
  const temporaryPath = `${backupPath}.${randomUUID()}.tmp`;
  try {
    const result = await safeCopyFile(
      filePath,
      temporaryPath,
      constants.COPYFILE_EXCL,
    );
    if (result === 'src-missing') {
      // The copy may have created the temporary file before the source
      // vanished (Windows can interrupt an open-file copy); leave nothing
      // behind. Best-effort: a failed unlink is swept with the session.
      await unlink(temporaryPath).catch(() => undefined);
      statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
      return { backupFileName: null, version, backupTime: new Date() };
    }
    // copyFile carries the source's mode onto the temporary, which may be
    // read-only; make it writable for the flush, then re-apply the exact
    // source mode before publication (checkOriginFileChanged compares it).
    await chmod(temporaryPath, (srcStats.mode & 0o7777) | 0o600);
    // Flush the copied bytes before publication: rename is atomic in the
    // metadata sense, but without fsync a host crash could still expose a
    // zero-filled backup (atomicWriteFile's flush contract, issue #16896
    // triage note 1). A sync failure routes through the cleanup below.
    const handle = await open(temporaryPath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporaryPath, srcStats.mode);
    // Same publication step as atomicWriteFile / mods store: transient
    // EPERM/EACCES (Windows concurrent access, AV scans) retry with backoff;
    // any other error rethrows into the caller's failed-entry semantics.
    await renameWithRetry(temporaryPath, backupPath, 3, 50);
  } catch (e: unknown) {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    await unlink(temporaryPath).catch((cleanupError: unknown) => {
      if (!isENOENT(cleanupError)) {
        debugLogger.warn(
          `FileHistory: failed to remove incomplete backup ${temporaryPath}: ${cleanupError}`,
        );
      }
    });
    throw e;
  }

  if (statCacheTarget) {
    if (isSafeForStatFastPath(srcStats, statStartMs)) {
      try {
        const backupStats = await stat(backupPath);
        statCacheTarget.cache.record(
          statCacheTarget.trackingPath,
          backupFileName,
          srcStats,
          backupStats,
          statStartMs,
          verificationToken,
        );
      } catch {
        statCacheTarget.cache.invalidatePath(statCacheTarget.trackingPath);
      }
    } else {
      statCacheTarget.cache.invalidatePath(statCacheTarget.trackingPath);
    }
  }

  return { backupFileName, version, backupTime: new Date() };
}

async function restoreBackup(
  filePath: string,
  backupFileName: string,
  sessionId: string,
): Promise<boolean> {
  const backupPath = resolveBackupPath(backupFileName, sessionId);

  let backupStats: Stats;
  try {
    backupStats = await stat(backupPath);
  } catch (e: unknown) {
    if (isENOENT(e)) {
      debugLogger.error(`FileHistory: Backup file not found: ${backupPath}`);
      return false;
    }
    throw e;
  }

  const result = await safeCopyFile(backupPath, filePath);
  if (result === 'src-missing') {
    debugLogger.error(
      `FileHistory: Backup file disappeared during restore: ${backupPath}`,
    );
    return false;
  }

  await chmod(filePath, backupStats.mode);
  return true;
}

async function checkOriginFileChanged(
  originalFile: string,
  backupFileName: string,
  sessionId: string,
  originalStatsHint?: Stats,
  retainedStorage?: RetainedFileHistoryStorage,
  statCacheTarget?: StatCacheTarget,
): Promise<boolean> {
  if (retainedStorage)
    return retainedStorage.withBackupFile(backupFileName, async (backup) =>
      retainedStorage.withWorkingFile(
        originalFile,
        async (original) =>
          !original ||
          original.stats.mode !== backup.stats.mode ||
          original.stats.size !== backup.stats.size ||
          (await digestFileReadSource(original)) !==
            (await digestFileReadSource(backup)),
      ),
    );
  const backupPath = resolveBackupPath(backupFileName, sessionId);

  let originalStats: Stats | null = originalStatsHint ?? null;
  if (!originalStats) {
    try {
      originalStats = await stat(originalFile);
    } catch (e: unknown) {
      if (!isENOENT(e)) {
        statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
        return true;
      }
    }
  }

  // Treat any failure to stat the backup (including ENOENT) as "changed" so
  // callers attempt the restore: applySnapshot will surface the missing
  // backup via restoreBackup → filesFailed, and makeSnapshot will create a
  // fresh backup. The previous ENOENT branch silently reported "unchanged"
  // when both the working file and the backup had been deleted, which let
  // rewind report success even though the snapshot expected the file to
  // exist.
  let backupStats: Stats;
  try {
    backupStats = await stat(backupPath);
  } catch {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    return true;
  }

  if (originalStats === null) {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    return true;
  }

  if (
    originalStats.mode !== backupStats.mode ||
    originalStats.size !== backupStats.size
  ) {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    return true;
  }

  const cached = statCacheTarget?.cache.get(statCacheTarget.trackingPath);
  if (
    cached &&
    canTrustVerifiedStatEntry(
      cached,
      backupFileName,
      originalStats,
      backupStats,
      Date.now(),
    )
  ) {
    return false;
  }

  const readStartMs = Date.now();
  const verificationToken = statCacheTarget?.cache.captureToken(
    statCacheTarget.trackingPath,
  );
  try {
    const [originalContent, backupContent] = await Promise.all([
      readFile(originalFile),
      readFile(backupPath),
    ]);
    const unchanged = originalContent.equals(backupContent);
    if (statCacheTarget) {
      if (unchanged) {
        statCacheTarget.cache.record(
          statCacheTarget.trackingPath,
          backupFileName,
          originalStats,
          backupStats,
          readStartMs,
          verificationToken,
        );
      } else {
        statCacheTarget.cache.invalidatePath(statCacheTarget.trackingPath);
      }
    }
    return !unchanged;
  } catch {
    statCacheTarget?.cache.invalidatePath(statCacheTarget.trackingPath);
    return true;
  }
}

async function computeDiffStatsForFile(
  originalFile: string,
  backupFileName: string | undefined,
  sessionId: string,
  retainedStorage?: RetainedFileHistoryStorage,
): Promise<DiffStats> {
  const filesChanged: string[] = [];
  let insertions = 0;
  let deletions = 0;

  try {
    let originalContent: string | null;
    let backupContent: string | null;
    if (retainedStorage) {
      const original = await retainedStorage.withWorkingFile(
        originalFile,
        readRetainedText,
      );
      const backup = backupFileName
        ? await retainedStorage.withBackupFile(backupFileName, readRetainedText)
        : { kind: 'ok' as const, content: '', exists: false };
      if (original.kind !== 'ok' || backup.kind !== 'ok')
        throw new Error('Retained diff stats exceed the content limit.');
      originalContent = original.exists ? original.content : null;
      backupContent = backup.exists ? backup.content : null;
    } else {
      const backupPath = backupFileName
        ? resolveBackupPath(backupFileName, sessionId)
        : undefined;
      [originalContent, backupContent] = await Promise.all([
        readFileOrNull(originalFile),
        backupPath ? readFileOrNull(backupPath) : null,
      ]);
    }

    if (originalContent === null && backupContent === null) {
      return { filesChanged, insertions, deletions };
    }

    filesChanged.push(originalFile);

    const changes = diffLines(backupContent ?? '', originalContent ?? '');
    for (const c of changes) {
      if (c.added) insertions += c.count || 0;
      if (c.removed) deletions += c.count || 0;
    }
  } catch (error) {
    if (retainedStorage) throw error;
    debugLogger.error(`FileHistory: Error generating diffStats: ${error}`);
  }

  return { filesChanged, insertions, deletions };
}

/** Discriminated-union outcome of an endpoint read. Adding an explicit
 *  `kind` to every variant lets the compiler enforce branch coverage and
 *  removes the manual `as` casts the previous shape forced on callers. */
interface EndpointReadOk {
  kind: 'ok';
  content: string;
  exists: boolean;
}

interface EndpointReadUnreadable {
  kind: 'unreadable';
}

/** Sentinel returned when the underlying file is too large to read into memory
 *  safely. Caller treats the row as oversized without ever holding the bytes. */
interface EndpointReadOversized {
  kind: 'oversized';
  /** True when the path exists (only meaningful for the worktree branch — a
   *  backup record with a real `backupFileName` always implies the file existed
   *  at snapshot time). */
  exists: boolean;
}

type EndpointRead =
  | EndpointReadOk
  | EndpointReadUnreadable
  | EndpointReadOversized;

/**
 * Read one endpoint of a turn diff (either a snapshot backup or, when the
 * "after" endpoint is the live worktree, the file on disk).
 *
 * Returns `'unreadable'` when the underlying file exists but cannot be
 * read (permission flip, EBUSY, decoding failure, etc.). `getTurnDiff`
 * skips rows for which either endpoint is unreadable, so the dialog
 * never fabricates phantom hunks against an empty string we never
 * actually had. ENOENT is treated as a genuine absence — for the live
 * worktree that means the file was deleted; for a backup with a real
 * `backupFileName` it means the snapshot is corrupt and is reported
 * as unreadable.
 *
 * Returns `{ kind: 'oversized' }` when the on-disk file is larger than
 * `MAX_DIFF_SIZE_BYTES`. We `stat()` first and bail before allocating —
 * otherwise a 2 GB `write_file` blob would be slurped into the Node heap
 * just for the downstream `Buffer.byteLength` check to reject it, OOM-ing
 * the dialog before the cap can fire. The dialog renders these rows as
 * "(oversized — diff omitted)" without ever holding the bytes.
 */
async function readEndpointContent(
  backup: FileHistoryBackup | undefined,
  worktreePath: string | undefined,
  sessionId: string,
  retainedStorage?: RetainedFileHistoryStorage,
): Promise<EndpointRead> {
  if (retainedStorage) {
    if (backup?.failed) throw new Error('Retained backup is unavailable.');
    if (worktreePath !== undefined)
      return retainedStorage.withWorkingFile(worktreePath, readRetainedText);
    if (!backup || backup.backupFileName === null)
      return { kind: 'ok', content: '', exists: false };
    return retainedStorage.withBackupFile(
      backup.backupFileName,
      readRetainedText,
    );
  }
  if (worktreePath !== undefined) {
    return readPathWithSizeGuard(worktreePath, 'worktree');
  }
  if (!backup) return { kind: 'ok', content: '', exists: false };
  if (backup.backupFileName === null) {
    return { kind: 'ok', content: '', exists: false };
  }
  const backupPath = resolveBackupPath(backup.backupFileName, sessionId);
  return readPathWithSizeGuard(backupPath, 'backup');
}

/**
 * Stat-then-read against a single open file descriptor. Using `open()` +
 * `fstat()` + `readFile({ fd })` closes the TOCTOU window that a separate
 * `stat()` + `readFile()` pair would leave open: a concurrent `write_file`
 * appending to the same path between the two syscalls would otherwise grow
 * past `MAX_DIFF_SIZE_BYTES` and slip the OOM guard.
 *
 * Operating on the same inode also means the size we check matches the
 * bytes we read — Node's `readFile(fd)` reads the underlying file from
 * offset 0 regardless of how the path entry shifts in the meantime.
 */
async function readPathWithSizeGuard(
  path: string,
  kind: 'worktree' | 'backup',
): Promise<EndpointRead> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, 'r');
  } catch (e: unknown) {
    if (isENOENT(e)) {
      // Worktree: genuine deletion → absence. Backup: snapshot recorded a
      // file we can no longer find → unreadable (lying about an empty
      // before-state would synthesize a fake every-line-added hunk).
      if (kind === 'worktree') {
        return { kind: 'ok', content: '', exists: false };
      }
      return { kind: 'unreadable' };
    }
    debugLogger.error(`FileHistory: ${kind} open failed for ${path}: ${e}`);
    return { kind: 'unreadable' };
  }
  try {
    const st = await fh.stat();
    if (st.size > MAX_DIFF_SIZE_BYTES) {
      return { kind: 'oversized', exists: true };
    }
    try {
      const text = await fh.readFile('utf-8');
      return { kind: 'ok', content: text, exists: true };
    } catch (e: unknown) {
      debugLogger.error(`FileHistory: ${kind} read failed for ${path}: ${e}`);
      return { kind: 'unreadable' };
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Binary sniff. Scans both the head and the tail of the string so a long
 * text prefix can't bury a binary payload past the head window — git's
 * heuristic only looks at the head, which is sufficient when invoked on
 * file open but not when an attacker / faulty generator can craft mixed
 * inputs. Content past MAX_DIFF_SIZE_BYTES is already short-circuited as
 * `oversized` upstream, so this stays cheap.
 */
function looksBinary(content: string): boolean {
  const len = content.length;
  if (len === 0) return false;
  const headEnd = Math.min(len, BINARY_SNIFF_BYTES);
  for (let i = 0; i < headEnd; i++) {
    if (content.charCodeAt(i) === 0) return true;
  }
  if (len > BINARY_SNIFF_BYTES) {
    const tailStart = Math.max(headEnd, len - BINARY_SNIFF_BYTES);
    for (let i = tailStart; i < len; i++) {
      if (content.charCodeAt(i) === 0) return true;
    }
  }
  return false;
}

function countLines(text: string): number {
  if (text === '') return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) count++;
  }
  // A trailing newline already accounted for the final empty token; don't
  // double-count it as an extra line.
  if (text.charCodeAt(text.length - 1) === 10) count--;
  return count;
}

/**
 * Tool backups provide checkpoint contents. Local rewind also records the
 * outputs actually written by edit, write_file, notebook_edit and supported
 * sed edits. Other writers' changes are excluded.
 */
export class FileHistoryService {
  private state: FileHistoryState = {
    snapshots: [],
    trackedFiles: new Set(),
  };

  private readonly verifiedStatCache = new FileHistoryStatCache();
  private readonly sessionId: string;
  private readonly enabled: boolean;
  private readonly cwd: string;
  /**
   * The directory `cwd` actually names: resolved here, again whenever a
   * snapshot is captured, before an edit is tracked and whenever the timeline
   * is checked for foreign checkpoints, because `cwd` may be a link that was
   * retargeted. Snapshot labels are compared against it by exact string.
   */
  private canonicalCwd: string;
  private readonly onSnapshotUpdated?: FileHistorySnapshotRecorder;

  constructor(
    sessionId: string,
    enabled: boolean,
    cwd: string,
    onSnapshotUpdated?: FileHistorySnapshotRecorder,
    private readonly retainedStorage?: RetainedFileHistoryStorage,
    // Managed hosts own a separate fingerprint and conflict protocol.
    private readonly restoreMode: 'checkpoint' | 'edits' = 'checkpoint',
  ) {
    this.sessionId = sessionId;
    this.enabled = enabled;
    this.cwd = cwd;
    this.canonicalCwd = canonicalWorkingDirectory(cwd);
    this.onSnapshotUpdated = onSnapshotUpdated;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getSnapshots(): FileHistorySnapshot[] {
    return this.state.snapshots;
  }

  /**
   * Working directories recorded on timeline snapshots that were captured
   * under a root other than this service's. File rewind expands tracked
   * paths and first-version backups from every snapshot against this cwd,
   * so any foreign entry makes file restoration unsafe (see `rewind`).
   * Legacy snapshots without a recorded cwd never count as foreign.
   */
  getForeignSnapshotCwds(): string[] {
    // Called from the rewind surfaces, outside tool execution: resolve the
    // current directory now, so a link retargeted since the last capture is
    // noticed before any file is applied.
    this.canonicalCwd = canonicalWorkingDirectory(this.cwd);
    const foreign = new Set<string>();
    for (const snapshot of this.state.snapshots) {
      if (snapshot.cwd && snapshot.cwd !== this.canonicalCwd) {
        foreign.add(snapshot.cwd);
      }
    }
    return [...foreign];
  }

  private recordSnapshotUpdate(snapshot: FileHistorySnapshot): void {
    try {
      this.onSnapshotUpdated?.(snapshot);
    } catch (error) {
      if (this.retainedStorage) throw error;
      debugLogger.error(`FileHistory: recordSnapshotUpdate failed: ${error}`);
    }
  }

  restoreFromSnapshots(snapshots: FileHistorySnapshot[]): void {
    if (this.retainedStorage && snapshots.length > MAX_SNAPSHOTS)
      throw new Error('Retained history exceeds its snapshot limit.');
    const trackedFiles = new Set<string>();
    const migrated: FileHistorySnapshot[] = [];
    // Foreign-cwd snapshots are deliberately kept: every rewind surface
    // resolves turns through this array's positions (conversation-only rewind
    // included), so filtering here would corrupt turn-index mapping. The
    // cross-directory guard lives in `rewind`, at file-application time.
    for (const snapshot of snapshots) {
      const trackedFileBackups: Record<string, FileHistoryBackup> =
        Object.create(null);
      for (const [p, backup] of Object.entries(snapshot.trackedFileBackups)) {
        const trackingPath = this.maybeShortenFilePath(p);
        trackedFiles.add(trackingPath);
        trackedFileBackups[trackingPath] = backup;
      }
      migrated.push({
        ...snapshot,
        ...(snapshot.rewinds && {
          rewinds: Object.assign(Object.create(null), snapshot.rewinds),
        }),
        ...(snapshot.edits && {
          edits: Object.assign(Object.create(null), snapshot.edits),
        }),
        trackedFileBackups,
        // Labels are canonical by construction: stored as the real path when
        // captured, and resolved again when a timeline is loaded, so that
        // every later comparison is an exact string comparison.
        ...(snapshot.cwd
          ? { cwd: canonicalWorkingDirectory(snapshot.cwd) }
          : {}),
        ...(snapshot.diffAfterBackups
          ? {
              diffAfterBackups: Object.fromEntries(
                Object.entries(snapshot.diffAfterBackups).map(([p, backup]) => {
                  const trackingPath = this.maybeShortenFilePath(p);
                  trackedFiles.add(trackingPath);
                  return [trackingPath, backup];
                }),
              ),
            }
          : {}),
      });
    }
    this.state = {
      snapshots: migrated,
      trackedFiles,
    };
    this.verifiedStatCache.clear();
  }

  async validateRestoredSnapshots(): Promise<void> {
    // Collect unique backup file names to stat (dedup: many snapshots share
    // the same backup file via the inheritance optimization in makeSnapshot).
    const uniqueNames = new Set<string>();
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (this.retainedStorage && backup.failed)
          throw new Error('Retained backup is unavailable.');
        if (backup.backupFileName !== null && !backup.failed) {
          uniqueNames.add(backup.backupFileName);
        }
      }
    }
    if (uniqueNames.size === 0) return;

    // Parallel stat with bounded concurrency to avoid fd exhaustion.
    const BATCH_SIZE = 200;
    const missing = new Set<string>();
    const names = [...uniqueNames];
    for (let i = 0; i < names.length; i += BATCH_SIZE) {
      const batch = names.slice(i, i + BATCH_SIZE);
      const results = await this.joinOperations(
        batch.map(async (name) => {
          if (this.retainedStorage) {
            await this.retainedStorage.withBackupFile(name, async () => {});
            return true;
          }
          let backupPath: string;
          try {
            backupPath = resolveBackupPath(name, this.sessionId);
          } catch (e) {
            debugLogger.error(
              `FileHistory: rejected backupFileName during validation: ${name}: ${e}`,
            );
            return false;
          }
          try {
            await stat(backupPath);
            return true;
          } catch (error) {
            if (isENOENT(error)) return false;
            throw error;
          }
        }),
      );
      for (let j = 0; j < batch.length; j++) {
        if (!results[j]) missing.add(batch[j]);
      }
    }

    if (missing.size === 0) return;
    this.verifiedStatCache.invalidateBackupNames(missing);

    // Single synchronous pass to mark failures — minimizes the mutation
    // window so concurrent makeSnapshot/trackEdit see a consistent state.
    const affectedSnapshots = new Set<FileHistorySnapshot>();
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (backup.backupFileName && missing.has(backup.backupFileName)) {
          backup.failed = true;
          affectedSnapshots.add(snapshot);
        }
      }
    }
    for (const snapshot of affectedSnapshots) {
      this.recordSnapshotUpdate(snapshot);
    }

    debugLogger.warn(
      `FileHistory: ${missing.size} restored backup file(s) missing on disk`,
    );
  }

  private async saveOutput(
    filePath: string,
    key: string,
    bytes: Buffer,
  ): Promise<FileHistoryBackup> {
    const version = this.getMaxVersion(key) + 1;
    const backupFileName = getBackupFileName(filePath, version);
    const path = resolveBackupPath(backupFileName, this.sessionId);
    await mkdir(dirname(path), { recursive: true });
    await atomicWriteFile(path, bytes, {
      mode: (await stat(filePath)).mode & 0o777,
      noFollow: true,
    });
    return { backupFileName, version, backupTime: new Date() };
  }

  async trackEdit(filePath: string): Promise<RecordFileEdit | undefined> {
    if (!this.enabled) return;

    const trackingPath = this.maybeShortenFilePath(filePath);
    this.verifiedStatCache.invalidatePath(trackingPath);
    const mostRecent = this.state.snapshots.at(-1);

    if (!mostRecent) {
      if (this.retainedStorage)
        throw new Error('Retained history requires a current snapshot.');
      debugLogger.error('FileHistory: Missing most recent snapshot');
      return;
    }

    // Capture the turn before doing any I/O. A rejected or cancelled write
    // never calls this completion hook, even when its backup succeeded.
    let backupFailed = false;
    const edits = this.restoreMode === 'edits' ? mostRecent.edits : undefined;
    const record: RecordFileEdit | undefined = edits
      ? async (before, after, meta) => {
          if (
            edits !== mostRecent.edits ||
            !this.state.snapshots.includes(mostRecent)
          )
            return;
          const backup = mostRecent.trackedFileBackups[trackingPath];
          const previous = edits[trackingPath];
          try {
            if (backupFailed || !backup || backup.failed)
              throw new Error('Missing file backup');
            const { edit, output } = await describeEdit(
              filePath,
              before,
              after,
              meta,
              previous,
              backup.backupFileName === null
                ? null
                : resolveBackupPath(backup.backupFileName, this.sessionId),
            );
            const endpoint =
              edit.before === edit.after
                ? backup
                : await this.saveOutput(filePath, trackingPath, output);
            if (edits[trackingPath] !== previous)
              throw new Error('Overlapping file edits');
            const replaced = mostRecent.diffAfterBackups?.[trackingPath];
            mostRecent.diffAfterBackups ??= Object.create(null) as Record<
              string,
              FileHistoryBackup
            >;
            mostRecent.diffAfterBackups[trackingPath] = endpoint;
            edits[trackingPath] = edit;
            if (replaced && replaced !== backup)
              await this.cleanupOrphanedBackups([], [replaced]);
          } catch (error) {
            edits[trackingPath] = null;
            debugLogger.error(`FileHistory: cannot record edit: ${error}`);
          }
          this.recordSnapshotUpdate(mostRecent);
        }
      : undefined;
    const existing = mostRecent.trackedFileBackups[trackingPath];
    if (this.retainedStorage && existing?.failed)
      throw new Error('Retained backup is unavailable.');
    // A turn checkpoint can predate an external save or an approved /restore
    // replay. Only refresh before the first successful write in this turn.
    if (existing && !existing.failed) {
      if (this.retainedStorage && existing.backupFileName !== null)
        await this.retainedStorage.withBackupFile(
          existing.backupFileName,
          async () => {},
        );
      if (!record || mostRecent.edits?.[trackingPath] !== undefined)
        return record;
      const changed =
        existing.backupFileName === null
          ? await pathExists(filePath)
          : await checkOriginFileChanged(
              filePath,
              existing.backupFileName,
              this.sessionId,
            );
      if (!changed) return record;
    }
    // `cwd` may be a link that was retargeted since the last capture.
    this.canonicalCwd = canonicalWorkingDirectory(this.cwd);
    if (mostRecent.cwd && mostRecent.cwd !== this.canonicalCwd) {
      // Folding a backup captured under this cwd into a snapshot labeled
      // with another directory would give that snapshot mixed provenance:
      // reloading it in the labeled directory would then pass the
      // cross-directory guard and restore this capture into an unrelated
      // file. Skip the write; the next makeSnapshot opens a snapshot
      // labeled with the current cwd.
      debugLogger.warn(
        `FileHistory: Skipping trackEdit for ${trackingPath}: snapshot ${mostRecent.promptId} was captured in ${mostRecent.cwd}`,
      );
      return;
    }

    const maxVersion = this.getMaxVersion(trackingPath);

    let backup: FileHistoryBackup;
    try {
      backup = this.retainedStorage
        ? await this.retainedStorage.createBackup(filePath, maxVersion + 1)
        : await createBackup(filePath, maxVersion + 1, this.sessionId);
    } catch (error) {
      if (this.retainedStorage) throw error;
      backupFailed = true;
      debugLogger.error(`FileHistory: trackEdit failed: ${error}`);
      return record;
    }

    // Re-check after async backup — concurrent calls write the same
    // deterministic path, so the second overwrites the first harmlessly.
    if (!this.state.snapshots.includes(mostRecent)) {
      return;
    }

    if (mostRecent.trackedFileBackups[trackingPath] === existing) {
      mostRecent.trackedFileBackups[trackingPath] = backup;
      this.state.trackedFiles.add(trackingPath);
      this.verifiedStatCache.invalidatePath(trackingPath);
      if (!record) this.recordSnapshotUpdate(mostRecent);
      debugLogger.debug(
        `FileHistory: Tracked file modification for ${filePath}`,
      );
    }
    return record;
  }

  /**
   * Creates the next turn snapshot. Callers that need session persistence must
   * record `getSnapshots().at(-1)` after this resolves.
   */
  async makeSnapshot(promptId: string): Promise<void> {
    if (!this.enabled) return;
    if (this.retainedStorage && this.state.snapshots.length >= MAX_SNAPSHOTS)
      throw new Error('Retained history has reached its snapshot limit.');

    const trackedFileBackups: Record<string, FileHistoryBackup> =
      Object.create(null);
    const mostRecent = this.state.snapshots.at(-1);

    if (mostRecent) {
      await runWithConcurrencyLimit(
        Array.from(this.state.trackedFiles),
        FILE_HISTORY_SNAPSHOT_CONCURRENCY,
        async (trackingPath) => {
          try {
            const filePath = this.maybeExpandFilePath(trackingPath);
            const latestBackup =
              (this.restoreMode === 'edits'
                ? mostRecent.diffAfterBackups?.[trackingPath]
                : undefined) ?? mostRecent.trackedFileBackups[trackingPath];
            const nextVersion = this.getMaxVersion(trackingPath) + 1;
            if (this.retainedStorage) {
              if (latestBackup?.failed)
                throw new Error('Retained backup is unavailable.');
              if (
                latestBackup &&
                latestBackup.backupFileName !== null &&
                !(await checkOriginFileChanged(
                  filePath,
                  latestBackup.backupFileName,
                  this.sessionId,
                  undefined,
                  this.retainedStorage,
                ))
              ) {
                trackedFileBackups[trackingPath] = latestBackup;
              } else {
                trackedFileBackups[trackingPath] =
                  await this.retainedStorage.createBackup(
                    filePath,
                    nextVersion,
                  );
              }
              return;
            }

            let fileStats: Stats | undefined;
            try {
              fileStats = await stat(filePath);
            } catch (e: unknown) {
              if (!isENOENT(e)) throw e;
            }

            if (!fileStats) {
              this.verifiedStatCache.invalidatePath(trackingPath);
              trackedFileBackups[trackingPath] = {
                backupFileName: null,
                version: nextVersion,
                backupTime: new Date(),
              };
              return;
            }

            const statCacheTarget: StatCacheTarget = {
              cache: this.verifiedStatCache,
              trackingPath,
            };

            if (
              latestBackup &&
              !latestBackup.failed &&
              latestBackup.backupFileName !== null &&
              !(await checkOriginFileChanged(
                filePath,
                latestBackup.backupFileName,
                this.sessionId,
                fileStats,
                undefined,
                statCacheTarget,
              ))
            ) {
              // The previous snapshot has a confirmed (non-failed) backup of
              // an unchanged file — reuse it. We must NOT reach this branch
              // when `latestBackup.failed` is set: copying that entry forward
              // would carry the `failed` flag into every subsequent snapshot
              // for as long as the file stays unchanged, permanently
              // poisoning rewind for that file. Instead we fall through and
              // retry `createBackup`, which either heals (transient I/O
              // recovered) or honestly records another failed entry.
              trackedFileBackups[trackingPath] = latestBackup;
              return;
            }

            trackedFileBackups[trackingPath] = await createBackup(
              filePath,
              nextVersion,
              this.sessionId,
              statCacheTarget,
            );
          } catch (error) {
            if (this.retainedStorage) throw error;
            this.verifiedStatCache.invalidatePath(trackingPath);
            debugLogger.error(
              `FileHistory: Failed to backup file ${trackingPath}: ${error}`,
            );
            // Record the failure rather than letting the inheritance loop
            // silently copy the previous snapshot's backup — that would
            // make a rewind to this snapshot restore the file to its
            // pre-failure content as if it were the captured state of
            // this turn.
            const previous = mostRecent?.trackedFileBackups[trackingPath];
            trackedFileBackups[trackingPath] = {
              backupFileName: previous?.backupFileName ?? null,
              version: this.getMaxVersion(trackingPath) + 1,
              backupTime: new Date(),
              failed: true,
            };
          }
        },
        Boolean(this.retainedStorage),
      );
    }

    for (const trackingPath of this.state.trackedFiles) {
      if (trackingPath in trackedFileBackups) continue;
      const inherited = mostRecent?.trackedFileBackups[trackingPath];
      if (inherited) trackedFileBackups[trackingPath] = inherited;
    }

    const newSnapshot: FileHistorySnapshot = {
      ...(this.restoreMode === 'edits' && { edits: Object.create(null) }),
      promptId,
      trackedFileBackups,
      timestamp: new Date(),
      cwd: (this.canonicalCwd = canonicalWorkingDirectory(this.cwd)),
    };

    this.state.snapshots.push(newSnapshot);
    if (this.state.snapshots.length > MAX_SNAPSHOTS) {
      const overflow = this.state.snapshots.length - MAX_SNAPSHOTS;
      const removed = this.state.snapshots.slice(0, overflow);
      this.state.snapshots = this.state.snapshots.slice(overflow);
      await this.cleanupOrphanedBackups(removed);
    }

    debugLogger.debug(
      `FileHistory: Added snapshot for ${promptId}, tracking ${this.state.trackedFiles.size} files`,
    );
  }

  async rewind(
    promptId: string,
    truncateHistory = true,
  ): Promise<RewindResult> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot rewind.');
    if (!this.enabled) return { filesChanged: [], filesFailed: [] };

    // File application consumes tracked paths and first-version backups from
    // every snapshot in the timeline, so a single foreign-cwd checkpoint
    // makes the whole applied set unsafe — not just the selected one.
    // Refuse before any file is touched or history truncated; conversation
    // rewind does not go through here, so refusing only blocks file restore.
    const foreignCwds = this.getForeignSnapshotCwds();
    if (foreignCwds.length > 0) {
      throw new Error(
        `The session timeline contains checkpoints captured in a different working directory (${foreignCwds.join(', ')}) and cannot restore files from ${this.cwd}. Nothing was changed; conversation-only rewind is still available`,
      );
    }

    // Refuse a shared key before truncation can prune the wrong backups.
    let matches = 0;
    for (const snapshot of this.state.snapshots) {
      if (snapshot.promptId === promptId) matches++;
    }
    if (matches > 1) {
      throw new Error(
        'The selected snapshot shares its checkpoint identity with another turn',
      );
    }

    const targetSnapshot = this.findSnapshot(promptId);
    if (!targetSnapshot) {
      throw new Error('The selected snapshot was not found');
    }

    debugLogger.debug(`FileHistory: Rewinding to snapshot for ${promptId}`);
    const result =
      this.restoreMode === 'edits'
        ? await this.restoreEdits(targetSnapshot, truncateHistory)
        : await this.applySnapshot(targetSnapshot);

    if (truncateHistory && result.filesFailed.length === 0) {
      const targetIdx = this.state.snapshots.indexOf(targetSnapshot);
      if (targetIdx >= 0) {
        const removed = this.state.snapshots.slice(targetIdx + 1);
        this.state.snapshots = this.state.snapshots.slice(0, targetIdx + 1);
        this.state.trackedFiles = new Set(
          this.state.snapshots.flatMap((s) => [
            ...Object.keys(s.trackedFileBackups),
            ...Object.keys(s.diffAfterBackups ?? {}),
          ]),
        );
        await this.cleanupOrphanedBackups(removed);
      }
    }

    debugLogger.debug(`FileHistory: Finished rewinding to ${promptId}`);
    return result;
  }

  // Follow both positions back to their common checkpoint. Crossing a
  // code-only restore skips the writes it undid, including older restores.
  private traceRewinds(key: string, to: number, cut = false) {
    const turns = this.state.snapshots;
    let from = turns.length;
    const undo: FileHistorySnapshot[] = [];
    const redo: FileHistorySnapshot[] = [];
    while (from !== to) {
      const forward = from < to;
      let i = Math.max(from, to) - 1;
      const turn = turns[i];
      const mark = turn.rewinds?.[key];
      if (mark) {
        const target = turns.findIndex(
          (t) => t.promptId === mark.targetPromptId,
        );
        if (cut && target < to) return { undo, redo, mark };
        if (target < 0 || target > i) throw new Error('Missing rewind target');
        i = target;
      } else if (turn.edits?.[key] !== undefined) {
        (forward ? redo : undo).push(turn);
      }
      if (forward) to = i;
      else from = i;
    }
    return { undo, redo };
  }

  // Only carry restores which cross the conversation cut. Discarded tool
  // writes stay outside the surviving session.
  retainSnapshots(retained: FileHistorySnapshot[]): void {
    const latest = retained.at(-1);
    const turns = this.state.snapshots;
    if (latest?.edits && this.restoreMode === 'edits') {
      const keys = new Set(
        turns
          .slice(retained.length)
          .flatMap((t) => Object.keys(t.rewinds ?? {})),
      );
      for (const key of keys) {
        if (!latest.trackedFileBackups[key]) continue;
        const { mark } = this.traceRewinds(key, retained.length, true);
        if (mark) {
          latest.rewinds ??= Object.create(null) as CodeRewinds;
          latest.rewinds[key] = mark;
        }
      }
    }
    this.restoreFromSnapshots(retained);
  }

  private rewindSteps(key: string, index: number) {
    const { undo, redo } = this.traceRewinds(key, index);
    const path = (backup: FileHistoryBackup | undefined) => {
      if (!backup || backup.failed) throw new Error('Missing backup');
      return backup.backupFileName === null
        ? null
        : resolveBackupPath(backup.backupFileName, this.sessionId);
    };
    return [...undo, ...redo.reverse()].map((turn, i) => {
      const edit = turn.edits?.[key];
      if (!edit) throw new Error('Missing edit');
      const before = turn.trackedFileBackups[key];
      const after = turn.diffAfterBackups?.[key];
      const forward = i >= undo.length;
      return {
        edit: forward ? { before: edit.after, after: edit.before } : edit,
        backupPath: path(forward ? after : before),
        afterPath: path(forward ? before : after),
      };
    });
  }

  private async planEdits(target: FileHistorySnapshot) {
    const turns = this.state.snapshots;
    const index = turns.indexOf(target);
    const latest = turns[turns.length - 1];
    const keys = new Set<string>();
    const conflicts = new Set<string>();
    for (const turn of turns.slice(index)) {
      if (!turn.edits) {
        for (const key of Object.keys(turn.trackedFileBackups))
          conflicts.add(this.maybeExpandFilePath(key));
        continue;
      }
      for (const key of Object.keys(turn.edits)) keys.add(key);
      for (const key of Object.keys(turn.rewinds ?? {})) keys.add(key);
    }
    const plans = [];
    for (const key of keys) {
      const path = this.maybeExpandFilePath(key);
      try {
        const steps = this.rewindSteps(key, index);
        if (!steps.length) continue;
        const plan = await planFileRewind(path, steps);
        if (plan) plans.push({ key, ...plan });
      } catch (error) {
        debugLogger.error(`FileHistory: rewind refused for ${path}: ${error}`);
        conflicts.add(path);
      }
    }
    return { latest, plans, conflicts: [...conflicts] };
  }

  private async restoreEdits(
    target: FileHistorySnapshot,
    truncateHistory: boolean,
  ): Promise<RewindResult> {
    const { latest, plans, conflicts } = await this.planEdits(target);
    const filesChanged: string[] = [];
    if (conflicts.length) return { filesChanged, filesFailed: conflicts };
    this.verifiedStatCache.clear();
    for (const plan of plans) {
      try {
        await plan.apply();
        filesChanged.push(plan.filePath);
        latest.rewinds ??= Object.create(null) as CodeRewinds;
        latest.rewinds[plan.key] = {
          targetPromptId: target.promptId,
          resultHash: plan.resultHash,
        };
      } catch (error) {
        debugLogger.error(`FileHistory: restore failed: ${error}`);
        if (filesChanged.length) this.recordSnapshotUpdate(latest);
        return { filesChanged, filesFailed: [plan.filePath] };
      }
    }
    if (truncateHistory && target.edits) {
      // /restore can now replay the tool in the selected turn.
      const replaced = Object.values(target.diffAfterBackups ?? {});
      target.edits = Object.create(null);
      delete target.rewinds;
      delete target.diffAfterBackups;
      this.recordSnapshotUpdate(target);
      if (replaced.length) await this.cleanupOrphanedBackups([], replaced);
    } else if (filesChanged.length) {
      this.recordSnapshotUpdate(latest);
    }
    return { filesChanged, filesFailed: [] };
  }

  async getDiffStats(promptId: string): Promise<DiffStats | undefined> {
    if (!this.enabled) return undefined;

    const targetSnapshot = this.findSnapshot(promptId);
    if (!targetSnapshot) return undefined;
    if (this.restoreMode === 'edits') {
      const { plans, conflicts } = await this.planEdits(targetSnapshot);
      if (conflicts.length)
        return {
          filesChanged: [],
          insertions: 0,
          deletions: 0,
          conflicts: conflicts.map((path) => this.maybeShortenFilePath(path)),
        };
      const filesChanged = plans.map((plan) => plan.filePath);
      let insertions = 0;
      let deletions = 0;
      for (const plan of plans) {
        const changes = plan.diff();
        if (!changes)
          return {
            filesChanged,
            insertions: 0,
            deletions: 0,
            lineCountsUnavailable: true,
          };
        for (const change of changes) {
          if (change.added) insertions += change.count;
          if (change.removed) deletions += change.count;
        }
      }
      return { filesChanged, insertions, deletions };
    }

    const results = await this.joinOperations(
      Array.from(this.state.trackedFiles, async (trackingPath) => {
        try {
          const filePath = this.maybeExpandFilePath(trackingPath);
          const targetBackup = targetSnapshot.trackedFileBackups[trackingPath];

          // The backup attempt failed at the target snapshot; we cannot
          // produce a meaningful diff against a content we never captured,
          // so omit this file from the preview rather than show a diff
          // versus an older inherited backup.
          if (targetBackup?.failed) {
            if (this.retainedStorage)
              throw new Error('Retained backup is unavailable.');
            return null;
          }

          const backupFileName: BackupFileName | undefined = targetBackup
            ? targetBackup.backupFileName
            : this.getBackupFileNameFirstVersion(trackingPath);

          if (backupFileName === undefined) return null;

          const stats = await computeDiffStatsForFile(
            filePath,
            backupFileName === null ? undefined : backupFileName,
            this.sessionId,
            this.retainedStorage,
          );
          if (stats?.insertions || stats?.deletions) {
            return { filePath, stats };
          }
          if (
            backupFileName === null &&
            (this.retainedStorage
              ? await this.retainedStorage.withWorkingFile(
                  filePath,
                  async (source) => source !== null,
                )
              : await pathExists(filePath))
          ) {
            return { filePath, stats };
          }
          return null;
        } catch (error) {
          if (this.retainedStorage) throw error;
          debugLogger.error(
            `FileHistory: Error computing diff stats: ${error}`,
          );
          return null;
        }
      }),
    );

    const filesChanged: string[] = [];
    let insertions = 0;
    let deletions = 0;
    for (const r of results) {
      if (!r) continue;
      filesChanged.push(r.filePath);
      insertions += r.stats?.insertions || 0;
      deletions += r.stats?.deletions || 0;
    }
    return { filesChanged, insertions, deletions };
  }

  /**
   * Compute the file-level diff produced *during* the turn identified by
   * `promptId`. The turn's snapshot captures the workspace state at the
   * start of that turn (before any of its tool-driven edits), so:
   *   - "before" = this snapshot's backups
   *   - "after"  = the next snapshot's backups, or the live worktree if this
   *               is the most recent turn
   *
   * Only files whose backup pointer differs between the two endpoints (or
   * whose content differs in the most-recent-turn case) are returned.
   * Files that the snapshotter failed to capture are silently skipped:
   * we can't produce a meaningful per-turn diff without a known "before",
   * and surfacing a wrong hunk is worse than hiding the row.
   */
  async getTurnDiff(promptId: string): Promise<TurnDiff | undefined> {
    if (!this.enabled) return undefined;

    // `findSnapshotIndex` mirrors `findSnapshot`'s last-occurrence-wins
    // tie-break so `/rewind` and `/diff` agree on which snapshot a reused
    // promptId resolves to. In normal sessions promptIds are unique per
    // submission, so this is defensive.
    const targetIdx = this.findSnapshotIndex(promptId);
    if (targetIdx < 0) return undefined;

    const target = this.state.snapshots[targetIdx]!;
    const nextSnapshot = target.diffAfterBackups
      ? { ...target, trackedFileBackups: target.diffAfterBackups }
      : targetIdx + 1 < this.state.snapshots.length
        ? this.state.snapshots[targetIdx + 1]
        : undefined;

    // Candidates are restricted to files that target's snapshot actually
    // tracked. A file that first shows up in the *next* snapshot's backups
    // (because trackEdit added it during turn N+1) didn't change during
    // turn N — including it would either fast-path to no-op or, worse,
    // produce a phantom "new file" hunk attributed to the wrong turn.
    // `trackEdit` mutates `mostRecent` in place, so by the time we read
    // target.trackedFileBackups it already contains every file touched
    // during target's turn, including newly created or deleted ones.
    // Sort so the cap below is deterministic. `Object.keys` order is
    // spec-defined as insertion order for string keys, but sorting makes
    // the kept-vs-dropped split reproducible across runs that may insert
    // in different orders (e.g. a session resumed from disk vs. one that
    // grew live), which matters for both reviewer reproducibility and
    // for the truncation log line below.
    const candidatePaths = Object.keys(target.trackedFileBackups)
      .filter((key) => !target.edits || !!target.edits[key])
      .sort((a, b) => a.localeCompare(b));

    // Cap concurrent file reads. Each candidate reads up to two backups,
    // so a 250-file turn would issue ~500 simultaneous opens — enough to
    // hit ulimit -n on common CI configurations. The cap is bounded by
    // the same constant the git path uses (MAX_FILES_FOR_DETAILS = 500
    // files total), with two reads each → 1000 open()s worst case, still
    // comfortably below the typical 4096 fd ceiling.
    const filesOmitted = Math.max(
      0,
      candidatePaths.length - MAX_TURN_DIFF_FILES,
    );
    if (filesOmitted > 0) {
      debugLogger.warn(
        `FileHistory: getTurnDiff truncating ${filesOmitted} files for prompt ${promptId} (cap: ${MAX_TURN_DIFF_FILES})`,
      );
    }
    const cappedPaths = candidatePaths.slice(0, MAX_TURN_DIFF_FILES);
    const results = await this.joinOperations(
      cappedPaths.map((trackingPath) =>
        this.computeTurnFileDiff(trackingPath, target, nextSnapshot),
      ),
    );

    const files: TurnFileDiff[] = [];
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const r of results) {
      if (!r) continue;
      files.push(r);
      totalAdded += r.linesAdded;
      totalRemoved += r.linesRemoved;
    }
    files.sort((a, b) => a.filePath.localeCompare(b.filePath));

    return {
      promptId,
      timestamp: target.timestamp,
      files,
      stats: {
        filesChanged: files.length,
        linesAdded: totalAdded,
        linesRemoved: totalRemoved,
        filesOmitted,
      },
    };
  }

  private async computeTurnFileDiff(
    trackingPath: string,
    before: FileHistorySnapshot,
    after: FileHistorySnapshot | undefined,
  ): Promise<TurnFileDiff | null> {
    try {
      return await this.computeTurnFileDiffUnsafe(trackingPath, before, after);
    } catch (e) {
      if (this.retainedStorage) throw e;
      // Per-file isolation: a structuredPatch crash, a transient read
      // error, anything thrown from a single candidate must not poison
      // the whole turn's Promise.all and silently erase every row.
      // Log + drop the row, surface the rest.
      debugLogger.error(
        `FileHistory: computeTurnFileDiff failed for ${trackingPath}: ${e}`,
      );
      return null;
    }
  }

  private async computeTurnFileDiffUnsafe(
    trackingPath: string,
    before: FileHistorySnapshot,
    after: FileHistorySnapshot | undefined,
  ): Promise<TurnFileDiff | null> {
    // `trackingPath` is repo-relative (or absolute for files outside cwd)
    // per `maybeShortenFilePath`; matches the convention `fetchGitDiff` uses
    // for the Current source so the dialog renders both consistently.
    // `absoluteFilePath` is used only for live-worktree I/O below.
    const absoluteFilePath = this.maybeExpandFilePath(trackingPath);

    const beforeBackup = before.trackedFileBackups[trackingPath];
    if (beforeBackup?.failed) {
      if (this.retainedStorage)
        throw new Error('Retained backup is unavailable.');
      return null;
    }

    let afterBackup: FileHistoryBackup | undefined;
    let afterFromWorktree = false;
    if (after) {
      afterBackup = after.trackedFileBackups[trackingPath];
      if (afterBackup?.failed) {
        if (this.retainedStorage)
          throw new Error('Retained backup is unavailable.');
        return null;
      }
    } else {
      afterFromWorktree = true;
    }

    // Fast path: when both endpoints point at the exact same backup file,
    // we know without reading anything that the file did not change during
    // this turn. `makeSnapshot` reuses unchanged backups verbatim, so this
    // skips the bulk of files in any long-running session.
    //
    // Guard: require `beforeBackup !== undefined`. With the current
    // candidatePaths construction (keys(target.trackedFileBackups) only)
    // both endpoints can never both be undefined for a real input, but
    // future refactors that broaden the candidate set should not let an
    // `undefined === undefined` match silently swallow a newly created
    // file as "unchanged".
    if (
      !afterFromWorktree &&
      beforeBackup !== undefined &&
      beforeBackup.backupFileName === afterBackup?.backupFileName &&
      beforeBackup.version === afterBackup?.version
    ) {
      if (this.retainedStorage && beforeBackup.backupFileName !== null)
        await this.retainedStorage.withBackupFile(
          beforeBackup.backupFileName,
          async () => {},
        );
      return null;
    }

    const beforeRead = await readEndpointContent(
      beforeBackup,
      undefined,
      this.sessionId,
      this.retainedStorage,
    );
    // A non-null backup name that fails to read means we cannot produce a
    // trustworthy "before" content — fabricating an empty string would
    // present every line as a fresh addition. Skip the row instead, but
    // log so a missing/permission-flipped backup leaves a trace.
    if (beforeRead.kind === 'unreadable') {
      debugLogger.warn(
        `FileHistory: skipping turn diff for ${trackingPath}: before backup unreadable`,
      );
      return null;
    }

    const afterRead = afterFromWorktree
      ? await readEndpointContent(
          undefined,
          absoluteFilePath,
          this.sessionId,
          this.retainedStorage,
        )
      : await readEndpointContent(
          afterBackup,
          undefined,
          this.sessionId,
          this.retainedStorage,
        );
    if (afterRead.kind === 'unreadable') {
      debugLogger.warn(
        `FileHistory: skipping turn diff for ${trackingPath}: after ${afterFromWorktree ? 'worktree' : 'backup'} unreadable`,
      );
      return null;
    }

    // Pre-read size guard tripped — either endpoint sits above the cap.
    // Bail before any content work so a 2 GB blob never lands in the heap;
    // we cannot compute precise +N/-M stats without reading, but the row
    // still shows up with the oversized badge and is treated correctly by
    // the dialog (Enter is gated, hint surfaces "use git diff"). The
    // discriminated union (.kind) lets tsc narrow `.exists` access without
    // any manual casts.
    if (beforeRead.kind === 'oversized' || afterRead.kind === 'oversized') {
      const beforeExists = beforeRead.exists;
      const afterExists = afterRead.exists;
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: 0,
        linesRemoved: 0,
        oversized: true,
        isBinary: false,
      };
    }

    // Both endpoints now narrow to EndpointReadOk.
    const { content: beforeContent, exists: beforeExists } = beforeRead;
    const { content: afterContent, exists: afterExists } = afterRead;

    if (beforeContent === afterContent && beforeExists === afterExists) {
      return null;
    }

    // Binary sniff: scanning either endpoint catches changes against a
    // text→binary or binary→text flip. Feeding NUL-laced strings into
    // `structuredPatch` and then through `DiffRenderer` can produce
    // garbage output or hang the terminal, so surface them as a binary
    // row with no hunks (mirrors the git path's binary handling).
    const isBinary = looksBinary(beforeContent) || looksBinary(afterContent);
    if (isBinary) {
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: 0,
        linesRemoved: 0,
        oversized: false,
        isBinary: true,
      };
    }

    // Cap the patch input to keep dialog memory bounded: a single 50MB
    // generated file should not allocate hundreds of MB of hunk strings
    // when `/diff` opens. Report the file with stats but no hunks; the
    // dialog renders an "(oversized — diff omitted)" tag for these.
    const oversized =
      Buffer.byteLength(beforeContent, 'utf8') > MAX_DIFF_SIZE_BYTES ||
      Buffer.byteLength(afterContent, 'utf8') > MAX_DIFF_SIZE_BYTES;

    if (oversized) {
      // Coarse line-count delta so the file row still shows a meaningful
      // `+N -M` summary. Counting newlines is O(n) but allocates nothing
      // extra past the strings we already hold.
      const beforeLines = beforeExists ? countLines(beforeContent) : 0;
      const afterLines = afterExists ? countLines(afterContent) : 0;
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: Math.max(0, afterLines - beforeLines),
        linesRemoved: Math.max(0, beforeLines - afterLines),
        oversized: true,
        isBinary: false,
      };
    }

    const patch = structuredPatch(
      trackingPath,
      trackingPath,
      beforeContent,
      afterContent,
      '',
      '',
      { context: 3 },
    );

    let linesAdded = 0;
    let linesRemoved = 0;
    for (const h of patch.hunks) {
      for (const line of h.lines) {
        if (line.startsWith('+')) linesAdded++;
        else if (line.startsWith('-')) linesRemoved++;
      }
    }

    if (patch.hunks.length === 0 && linesAdded === 0 && linesRemoved === 0) {
      return null;
    }

    return {
      filePath: trackingPath,
      hunks: patch.hunks,
      isNewFile: !beforeExists && afterExists,
      isDeleted: beforeExists && !afterExists,
      linesAdded,
      linesRemoved,
      oversized: false,
      isBinary: false,
    };
  }

  private findSnapshot(promptId: string): FileHistorySnapshot | undefined {
    return this.state.snapshots[this.findSnapshotIndex(promptId)];
  }

  /** Same matching rule as `findSnapshot` (last occurrence wins) but
   *  returns the slot index so callers that need the neighbour snapshot
   *  (e.g. `getTurnDiff`) don't have to re-scan. Returns -1 on miss. */
  private findSnapshotIndex(promptId: string): number {
    for (let i = this.state.snapshots.length - 1; i >= 0; i--) {
      if (this.state.snapshots[i]!.promptId === promptId) {
        return i;
      }
    }
    return -1;
  }

  private async applySnapshot(
    targetSnapshot: FileHistorySnapshot,
  ): Promise<RewindResult> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot restore.');
    const filesChanged: string[] = [];
    const filesFailed: string[] = [];
    try {
      for (const trackingPath of this.state.trackedFiles) {
        try {
          const filePath = this.maybeExpandFilePath(trackingPath);
          const targetBackup = targetSnapshot.trackedFileBackups[trackingPath];

          // makeSnapshot couldn't capture this file at the target turn.
          // Surface it as failed instead of restoring the carried-over
          // (older) backup as if it were the captured state.
          if (targetBackup?.failed) {
            filesFailed.push(filePath);
            continue;
          }

          const backupFileName: BackupFileName | undefined = targetBackup
            ? targetBackup.backupFileName
            : this.getBackupFileNameFirstVersion(trackingPath);

          if (backupFileName === undefined) {
            debugLogger.error(
              'FileHistory: Error finding the backup file to apply',
            );
            filesFailed.push(filePath);
            continue;
          }

          if (backupFileName === null) {
            try {
              await unlink(filePath);
              debugLogger.debug(`FileHistory: Deleted ${filePath}`);
              filesChanged.push(filePath);
            } catch (e: unknown) {
              if (!isENOENT(e)) throw e;
            }
            continue;
          }

          if (
            await checkOriginFileChanged(
              filePath,
              backupFileName,
              this.sessionId,
            )
          ) {
            const restored = await restoreBackup(
              filePath,
              backupFileName,
              this.sessionId,
            );
            if (restored) {
              debugLogger.debug(
                `FileHistory: Restored ${filePath} from ${backupFileName}`,
              );
              filesChanged.push(filePath);
            } else {
              filesFailed.push(filePath);
            }
          }
        } catch (error) {
          debugLogger.error(
            `FileHistory: Error restoring file ${trackingPath}: ${error}`,
          );
          filesFailed.push(this.maybeExpandFilePath(trackingPath));
        }
      }
      return { filesChanged, filesFailed };
    } finally {
      this.verifiedStatCache.clear();
    }
  }

  private getBackupFileNameFirstVersion(
    trackingPath: string,
  ): BackupFileName | undefined {
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        snapshot.trackedFileBackups[trackingPath],
        snapshot.diffAfterBackups?.[trackingPath],
      ]) {
        if (backup !== undefined && backup.version === 1)
          return backup.backupFileName;
      }
    }
    return undefined;
  }

  private getMaxVersion(trackingPath: string): number {
    let maxVersion = 0;
    for (const snapshot of this.state.snapshots) {
      for (const existing of [
        snapshot.trackedFileBackups[trackingPath],
        snapshot.diffAfterBackups?.[trackingPath],
      ]) {
        if (existing && existing.version > maxVersion)
          maxVersion = existing.version;
      }
    }
    return maxVersion;
  }

  // Best-effort: delete on-disk backup files referenced only by `removedSnapshots`
  // and not by any surviving snapshot. Backup files are content-deduplicated
  // across snapshots (see makeSnapshot's reuse of latestBackup), so we must
  // skip any name still in the live set.
  private async cleanupOrphanedBackups(
    removedSnapshots: FileHistorySnapshot[],
    replaced: FileHistoryBackup[] = [],
  ): Promise<void> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot delete backups.');
    const liveBackups = new Set<string>();
    for (const s of this.state.snapshots) {
      for (const b of [
        ...Object.values(s.trackedFileBackups),
        ...Object.values(s.diffAfterBackups ?? {}),
      ]) {
        if (b.backupFileName !== null) liveBackups.add(b.backupFileName);
      }
    }

    const toDelete = new Set<string>();
    for (const s of removedSnapshots) {
      replaced.push(
        ...Object.values(s.trackedFileBackups),
        ...Object.values(s.diffAfterBackups ?? {}),
      );
    }
    for (const b of replaced) {
      if (b.backupFileName !== null && !liveBackups.has(b.backupFileName))
        toDelete.add(b.backupFileName);
    }

    this.verifiedStatCache.invalidateBackupNames(toDelete);

    await Promise.all(
      Array.from(toDelete, async (name) => {
        try {
          await unlink(resolveBackupPath(name, this.sessionId));
        } catch (e: unknown) {
          if (!isENOENT(e)) {
            debugLogger.error(`FileHistory: cleanup failed for ${name}: ${e}`);
          }
        }
      }),
    );
  }

  private async joinOperations<T>(operations: Array<Promise<T>>): Promise<T[]> {
    if (!this.retainedStorage) return Promise.all(operations);
    const results = await Promise.allSettled(operations);
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length)
      throw new AggregateError(errors, 'Retained history operation failed.');
    return results.map((result) => {
      if (result.status !== 'fulfilled')
        throw new Error('Retained operation did not complete.');
      return result.value;
    });
  }

  private maybeShortenFilePath(filePath: string): string {
    if (!isAbsolute(filePath)) return filePath;
    if (filePath.startsWith(this.cwd + sep) || filePath === this.cwd) {
      return relative(this.cwd, filePath);
    }
    return filePath;
  }

  private maybeExpandFilePath(filePath: string): string {
    if (isAbsolute(filePath)) return filePath;
    return join(this.cwd, filePath);
  }
}
