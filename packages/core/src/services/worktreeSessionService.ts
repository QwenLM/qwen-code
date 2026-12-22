/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { isNodeError } from '../utils/errors.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { readRuntimeStatus } from '../utils/runtimeStatus.js';
import {
  isZombie,
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import {
  readWorktreeSessionMarker,
  writeWorktreeSessionMarker,
  type CarriedEntry,
} from './gitWorktreeService.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  assertWorktreeRootContainmentSync,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '../utils/worktree-root.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKTREE_SESSION_SERVICE');

const RUNTIME_STATUS_SCAN_MAX_DIRS = 5000;
const WORKTREE_SESSION_SIDECAR_MAX_BYTES = 64 * 1024;
const RUNTIME_BASE_CACHE_MAX_BASES = 32;
const RUNTIME_BASE_DIR_MAX_ENTRIES = 50_000;
let runtimeBaseCacheMaxBases = RUNTIME_BASE_CACHE_MAX_BASES;
let runtimeBaseDirMaxEntries = RUNTIME_BASE_DIR_MAX_ENTRIES;
const RUNTIME_DIR_SETTLE_NS = 2_000_000_000n;
const RUNTIME_BASE_SCAN_CONCURRENCY = 32;
const RUNTIME_STATUS_SUFFIX = '.runtime.json';
const RUNTIME_STATUS_SCAN_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
]);

/**
 * Persisted state for an active user worktree session. Written when the
 * `EnterWorktreeTool` succeeds, cleared when `ExitWorktreeTool` succeeds,
 * and read on `--resume` so the CLI can restore worktree context.
 *
 * Stored as a sidecar JSON file alongside the session's JSONL transcript at
 * `<chatsDir>/<sessionId>.worktree.json`.
 */
export interface WorktreeRemovalState {
  /** Basename of the owned snapshot archive, never its filesystem path. */
  archiveKey: string;
}

export interface WorktreeSession {
  slug: string;
  worktreePath: string;
  worktreeBranch: string;
  /**
   * The root used by the worktree service that created this checkout.
   *
   * Named `originalCwd` for on-disk back-compat with sidecars written
   * by earlier Phase C builds. Tool and startup flows store the Git repo
   * top-level here, while legacy daemon-created worktrees may store the
   * registered workspace root. Consumers should use it only to resolve the
   * worktree service, not as proof of daemon workspace ownership.
   *
   * Consumers expecting `process.cwd()` semantics should NOT use this
   * field; capture cwd separately at the time of need.
   */
  originalCwd: string;
  /** Registered daemon workspace root for route-owned worktree attestation. */
  workspaceCwd?: string;
  originalBranch: string;
  /**
   * HEAD commit SHA captured at the moment the worktree was created.
   * Used by `WorktreeExitDialog` to count new commits inside the worktree.
   * Empty string when capture failed (rev-parse error) — consumers must
   * treat empty as "unknown" and skip the commit-count display.
   */
  originalHeadCommit: string;
  /**
   * The commit the worktree itself was created at (its detached base or
   * branch tip). Distinct from `originalHeadCommit`, which is the HEAD of
   * the checkout named by `originalCwd`: when a branch worktree is created
   * from a session living in a sibling managed worktree, the two differ.
   * The beyond-base promotion test, exit_worktree and the orphan reaper
   * read this (falling back to `originalHeadCommit` when absent, for
   * sidecars written before the field existed). The handoff's
   * `local_head_moved` gate keeps reading `originalHeadCommit`.
   */
  worktreeBase?: string;
  /**
   * Read-only stack metadata recorded at creation: the sessions this one
   * builds on (a `baseSessionId` upstream and any explicitly declared ids).
   * The session list lifts it onto the summary so a stacked sub-session keeps
   * its dependency links across a daemon restart. It never orders execution.
   * Absent on sidecars written before the field existed.
   */
  dependsOnSessionIds?: string[];
  /**
   * Set on the superseded session's sidecar by a worktree reset: the
   * replacement session this session's worktree ownership moved to. Readers
   * redirect to it (and self-heal their registry) instead of restoring the
   * superseded session.
   */
  supersededBy?: string;
  /**
   * Set on the replacement session's sidecar by a worktree reset: the
   * session it took the worktree from. Cross-checked against the old
   * session's `supersededBy` to classify an interrupted transfer.
   */
  supersedes?: string;
  /**
   * The dirty overlay carried into this worktree at creation
   * (`createUserWorktree` with `carryDirtyState`), each path with its
   * carry-time content identity. The orphan reaper's has-work gate waives a
   * carried path only while its current state still matches that identity,
   * so a checkout whose only content is the pristine carried copy is
   * collected rather than preserved forever, while a session that stages,
   * deletes, or further edits a carried file is snapshotted (R9-6). Absent
   * for sidecars written before the field existed and for worktrees created
   * without carry — readers treat absent as "no recorded overlay" and the
   * gate behaves as if no exemption were passed.
   */
  carriedEntries?: CarriedEntry[];
  /**
   * The checkout the dirty overlay was carried FROM, when it differs from
   * `originalCwd` (a session /cd'd into a sibling checkout: the creation
   * routes pass `dirtyStateSource` while `originalCwd` stays the workspace
   * root for the ownership-checked routes). The reaper's source-side check
   * for the no-archive collection reads this, falling back to `originalCwd`
   * when absent — verifying the wrong checkout could authorize deleting the
   * overlay's last copy (R5-14). Absent when the carry source IS
   * `originalCwd` and on sidecars written before the field existed.
   */
  carriedFrom?: string;
  /** Snapshot-backed removal binding for a pending or completed checkout removal. */
  worktreeRemoved?: WorktreeRemovalState;
}

export type StrictWorktreeSession =
  | { state: 'missing' }
  | { state: 'valid'; session: WorktreeSession }
  | { state: 'invalid'; reason: string };

/**
 * Runtime shape check for a parsed sidecar object. Returns true only when
 * every required string field is present and is a string. We treat any
 * missing or wrong-typed field as a corrupted sidecar (could happen if
 * the file was partially written before a crash, truncated by `ENOSPC`,
 * or manually edited).
 */
function isValidWorktreeSession(value: unknown): value is WorktreeSession {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['slug'] === 'string' &&
    typeof v['worktreePath'] === 'string' &&
    typeof v['worktreeBranch'] === 'string' &&
    typeof v['originalCwd'] === 'string' &&
    (v['workspaceCwd'] === undefined ||
      typeof v['workspaceCwd'] === 'string') &&
    typeof v['originalBranch'] === 'string' &&
    typeof v['originalHeadCommit'] === 'string' &&
    (v['worktreeBase'] === undefined ||
      typeof v['worktreeBase'] === 'string') &&
    (v['dependsOnSessionIds'] === undefined ||
      (Array.isArray(v['dependsOnSessionIds']) &&
        v['dependsOnSessionIds'].every((id) => typeof id === 'string'))) &&
    (v['supersededBy'] === undefined ||
      typeof v['supersededBy'] === 'string') &&
    (v['supersedes'] === undefined || typeof v['supersedes'] === 'string') &&
    (v['carriedEntries'] === undefined ||
      (Array.isArray(v['carriedEntries']) &&
        v['carriedEntries'].every(isValidCarriedEntry))) &&
    (v['carriedFrom'] === undefined || typeof v['carriedFrom'] === 'string') &&
    (v['worktreeRemoved'] === undefined ||
      isValidWorktreeRemoval(v['worktreeRemoved']))
  );
}

function isValidWorktreeRemoval(value: unknown): value is WorktreeRemovalState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const state = value as Record<string, unknown>;
  const key = state['archiveKey'];
  return (
    Object.keys(state).every((field) => field === 'archiveKey') &&
    typeof key === 'string' &&
    key.length > 0 &&
    !key.includes('..') &&
    !key.includes('/') &&
    !key.includes('\\') &&
    key.endsWith('.worktree-snapshot.tar.gz')
  );
}

function isValidCarriedEntry(value: unknown): value is CarriedEntry {
  if (value === null || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e['path'] === 'string' &&
    (e['hash'] === null || typeof e['hash'] === 'string') &&
    typeof e['executable'] === 'boolean'
  );
}

/**
 * Keep a sidecar within the read cap. A large carried overlay (paths plus
 * content identities) can serialize past {@link WORKTREE_SESSION_SIDECAR_MAX_BYTES};
 * the reader would then refuse the whole record, orphaning the worktree
 * binding (the reaper could never scan it again). Drop the exemption metadata
 * in that case — the reaper then treats the overlay as work and snapshots it,
 * the safe direction — rather than write a record no reader can parse. The
 * carry itself (the files in the worktree) is untouched.
 */
function fitSidecarToReadCap(session: WorktreeSession): WorktreeSession {
  if (session.carriedEntries === undefined) return session;
  const bytes = Buffer.byteLength(
    `${JSON.stringify(session, null, 2)}\n`,
    'utf8',
  );
  if (bytes <= WORKTREE_SESSION_SIDECAR_MAX_BYTES) return session;
  debugLogger.warn(
    `worktree sidecar carriedEntries too large (${bytes} bytes > ` +
      `${WORKTREE_SESSION_SIDECAR_MAX_BYTES}); dropping the overlay exemption ` +
      `(the reaper will snapshot the work)`,
  );
  const { carriedEntries: _drop, ...rest } = session;
  return rest;
}

/**
 * Thrown by {@link readWorktreeSession} when the sidecar's identity changed
 * on two consecutive read attempts. Distinct from corruption: the file on
 * disk holds a complete document written by a concurrent atomic rewrite, so
 * consumers that delete corrupt sidecars ({@link restoreWorktreeContext})
 * must preserve it instead.
 */
export class WorktreeSessionReadInconclusiveError extends Error {
  constructor(filePath: string) {
    super(
      `Worktree session sidecar at ${filePath} changed identity while being read`,
    );
    this.name = 'WorktreeSessionReadInconclusiveError';
  }
}

/**
 * Passed to {@link restoreWorktreeContext}'s `onWarn` when the marker
 * ownership gate refuses the restore: the session still loads, but its
 * worktree binding is silently lost — the model is never told the worktree
 * exists, so later edits land in the original checkout. Distinct from
 * benign restore warnings (stale sidecar cleanup) so entry points can
 * surface it as a user-visible warning instead of a debug log line.
 */
export class WorktreeRestoreRefusedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorktreeRestoreRefusedError';
  }
}

/** Internal sentinel: the sidecar's identity changed mid-read — retry. */
const READ_IDENTITY_CHANGED = Symbol('read-identity-changed');

/**
 * Read the sidecar. Returns null when:
 * - file does not exist (ENOENT)
 * - file content is invalid JSON
 * - parsed object does not match {@link WorktreeSession} shape
 *
 * The validation check guards against partial writes and manual edits
 * that would otherwise propagate `undefined` paths into consumers
 * (`removeUserWorktree(undefined)`, `git status` with `cwd: undefined`,
 * Footer rendering `⎇ undefined (undefined)`).
 *
 * A sidecar whose identity changes mid-read (a concurrent
 * `writeWorktreeSession` renaming over the same path) is retried once and,
 * if still unstable, reported via {@link WorktreeSessionReadInconclusiveError}
 * rather than collapsed into the corrupt-sidecar null — never into a state
 * a consumer would delete.
 *
 * Throws only on unexpected I/O errors (permission, EIO, etc.) so the
 * caller can log them; benign ENOENT / parse failures are silenced into
 * a null return. `onInvalid` distinguishes an unusable present record from
 * ENOENT without exposing parse traces or weakening the lenient link policy.
 */
export async function readWorktreeSession(
  filePath: string,
  options: { signal?: AbortSignal; onInvalid?: () => void } = {},
): Promise<WorktreeSession | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await readWorktreeSessionOnce(filePath, options);
    if (outcome !== READ_IDENTITY_CHANGED) return outcome;
  }
  throw new WorktreeSessionReadInconclusiveError(filePath);
}

async function readWorktreeSessionOnce(
  filePath: string,
  options: { signal?: AbortSignal; onInvalid?: () => void },
): Promise<WorktreeSession | null | typeof READ_IDENTITY_CHANGED> {
  const invalid = (): null => {
    options.onInvalid?.();
    return null;
  };
  let raw: string;
  let handle: fs.FileHandle | undefined;
  try {
    options.signal?.throwIfAborted();
    const pathStat = await fs.lstat(filePath);
    // Deliberately no nlink check (unlike readWorktreeSessionStrict):
    // createWorktreeSession's link-then-unlink publish leaves a complete,
    // fsync'd sidecar at nlink === 2 inside its window and after a crash,
    // and restoreWorktreeContext deletes whatever this read rejects.
    if (!pathStat.isFile()) return invalid();
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const openedStat = await handle.stat();
    if (openedStat.size > WORKTREE_SESSION_SIDECAR_MAX_BYTES) return invalid();
    if (
      !openedStat.isFile() ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino
    ) {
      return READ_IDENTITY_CHANGED;
    }
    // Looped bounded read: POSIX permits short reads on regular files
    // (FUSE/NFS), and a truncated document must not be misread as corrupt
    // JSON — restoreWorktreeContext deletes what this read rejects.
    const buffer = Buffer.alloc(WORKTREE_SESSION_SIDECAR_MAX_BYTES + 1);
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
    if (bytesRead > WORKTREE_SESSION_SIDECAR_MAX_BYTES) return invalid();
    options.signal?.throwIfAborted();
    const finalStat = await fs.lstat(filePath);
    if (
      !finalStat.isFile() ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      return READ_IDENTITY_CHANGED;
    }
    raw = buffer.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
  options.signal?.throwIfAborted();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid();
  }
  options.signal?.throwIfAborted();
  if (!isValidWorktreeSession(parsed)) return invalid();
  return parsed;
}

/** Strict daemon-only sidecar read that preserves corruption for recovery. */
export async function readWorktreeSessionStrict(
  filePath: string,
): Promise<StrictWorktreeSession> {
  let handle: fs.FileHandle | undefined;
  let observedSidecar = false;
  try {
    const flags =
      nodeFs.constants.O_RDONLY |
      (nodeFs.constants.O_NOFOLLOW ?? 0) |
      (nodeFs.constants.O_NONBLOCK ?? 0);
    const before = await fs.lstat(filePath, { bigint: true });
    observedSidecar = true;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) {
      return { state: 'invalid', reason: 'unsafe sidecar file type' };
    }
    if (
      before.ino === 0n ||
      before.size > BigInt(WORKTREE_SESSION_SIDECAR_MAX_BYTES)
    ) {
      return { state: 'invalid', reason: 'unsafe sidecar size or identity' };
    }
    handle = await fs.open(filePath, flags);
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      return {
        state: 'invalid',
        reason: 'sidecar identity changed before read',
      };
    }
    const buffer = Buffer.alloc(WORKTREE_SESSION_SIDECAR_MAX_BYTES + 1);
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
    if (bytesRead > WORKTREE_SESSION_SIDECAR_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe sidecar size or identity' };
    }
    const after = await handle.stat({ bigint: true });
    const pathStats = await fs.lstat(filePath, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.size !== BigInt(bytesRead) ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      !pathStats.isFile() ||
      pathStats.nlink !== 1n ||
      pathStats.dev !== after.dev ||
      pathStats.ino !== after.ino
    ) {
      return {
        state: 'invalid',
        reason: 'sidecar identity changed during read',
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } catch {
      return { state: 'invalid', reason: 'invalid sidecar JSON' };
    }
    if (!isValidWorktreeSession(parsed)) {
      return { state: 'invalid', reason: 'invalid sidecar contents' };
    }
    return { state: 'valid', session: parsed };
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return observedSidecar
        ? { state: 'invalid', reason: 'sidecar disappeared during read' }
        : { state: 'missing' };
    }
    return {
      state: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Writes the worktree session sidecar via `atomicWriteJSON`. */
export async function writeWorktreeSession(
  filePath: string,
  session: WorktreeSession,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  // atomicWriteJSON pretty-prints with 2-space indent by default.
  await atomicWriteJSON(filePath, fitSidecarToReadCap(session));
}

async function fsyncParentDirectory(filePath: string): Promise<void> {
  try {
    const handle = await fs.open(path.dirname(filePath), 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
      process.platform !== 'win32'
    ) {
      throw error;
    }
  }
}

/** Creates a new sidecar without replacing an existing session binding. */
export async function createWorktreeSession(
  filePath: string,
  session: WorktreeSession,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const stagedPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(
    stagedPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let openedStat: Awaited<ReturnType<typeof handle.stat>> | undefined;
  try {
    openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      openedStat.nlink !== 1 ||
      openedStat.ino === 0
    ) {
      throw new Error('Worktree session sidecar must be a regular file');
    }
    await handle.writeFile(
      `${JSON.stringify(fitSidecarToReadCap(session), null, 2)}\n`,
      'utf8',
    );
    await handle.sync();
    const pathStat = await fs.lstat(stagedPath);
    if (
      !pathStat.isFile() ||
      pathStat.nlink !== 1 ||
      pathStat.dev !== openedStat.dev ||
      pathStat.ino !== openedStat.ino
    ) {
      throw new Error('Worktree session sidecar path changed');
    }
    await handle.close();
    await fs.link(stagedPath, filePath);
  } catch (error) {
    await handle.close().catch(() => {});
    if (openedStat) {
      try {
        const current = await fs.lstat(stagedPath);
        if (current.dev === openedStat.dev && current.ino === openedStat.ino) {
          await fs.unlink(stagedPath);
        }
      } catch {
        // Leave any path whose identity cannot be verified untouched.
      }
    }
    throw error;
  }
  await fs.unlink(stagedPath);
  await fsyncParentDirectory(filePath);
}

export async function clearWorktreeSession(filePath: string): Promise<void> {
  let stagingDirectory: string | undefined;
  let moved = false;
  try {
    const pathType = await fs.lstat(filePath);
    if (pathType.isDirectory()) {
      // Preserve the original EISDIR behavior without moving a directory.
      await fs.unlink(filePath);
      return;
    }
    const existing = await readWorktreeSession(filePath);
    if (existing?.worktreeRemoved !== undefined) {
      throw new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Ordinary clearing is refused; restore it through the snapshot restore flow.',
      );
    }
    stagingDirectory = await fs.mkdtemp(`${filePath}.clear-`);
    const stagedPath = path.join(stagingDirectory, path.basename(filePath));
    await fs.rename(filePath, stagedPath);
    moved = true;
    const latest = await readWorktreeSession(stagedPath);
    if (latest?.worktreeRemoved !== undefined) {
      // link() never overwrites a newer record published while this handoff
      // was in progress. A failed restore leaves the staging copy intact.
      await fs.link(stagedPath, filePath);
      await fs.unlink(stagedPath);
      moved = false;
      throw new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Ordinary clearing is refused; restore it through the snapshot restore flow.',
      );
    }
    // A binding published at filePath after the rename is not this stale
    // staging entry. Only the record that this operation moved may be unlinked.
    await fs.unlink(stagedPath);
    moved = false;
  } catch (error) {
    if (!moved && isNodeError(error) && error.code === 'ENOENT') {
      return;
    }
    const stagedPath = stagingDirectory
      ? path.join(stagingDirectory, path.basename(filePath))
      : undefined;
    if (stagedPath && moved) {
      // Best-effort recovery must not overwrite a replacement published by
      // another writer. Only unlink the staging copy once the restore link
      // succeeds so the surviving record keeps nlink === 1.
      const restored = await fs.link(stagedPath, filePath).then(
        () => true,
        () => false,
      );
      if (restored) {
        await fs.unlink(stagedPath).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (stagingDirectory) {
      // Only remove the private directory when it is empty; never discard a
      // retained record merely to clean up its staging namespace.
      await fs.rmdir(stagingDirectory).catch(() => undefined);
    }
  }
}

export async function clearWorktreeSessionDurable(
  filePath: string,
): Promise<void> {
  await clearWorktreeSession(filePath);
  await fsyncParentDirectory(filePath);
}

export async function isSessionRuntimeActive(
  sessionId: string,
  projectRoots: string | readonly string[],
): Promise<boolean> {
  return (
    (await getSessionRuntimeLiveness(sessionId, projectRoots)) !== 'inactive'
  );
}

export type SessionRuntimeLiveness = 'active' | 'inactive' | 'unknown';
export type SessionRuntimeLivenessInspection =
  | SessionRuntimeLiveness
  | 'missing';

interface RuntimeBaseSnapshot {
  readonly pathsBySessionKey: ReadonlyMap<string, readonly string[]>;
  readonly hasUnreadableDir: boolean;
}

/**
 * Per-sweep shared snapshot of `*.runtime.json` locations across runtime
 * bases. Reusing one instance across multiple `inspectSessionRuntimeLiveness`
 * calls scans each runtime base's `projects/` tree once instead of once per
 * sidecar, while still verifying live PID status on every matched file.
 */
export interface SessionRuntimeBaseIndex {
  getBaseSnapshot(runtimeBase: string): Promise<RuntimeBaseSnapshot>;
  /**
   * Supplies an already-read `chats/` directory listing from the current sweep
   * so snapshot construction avoids redundantly re-reading that directory.
   */
  seedChatsDirectory(chatsDir: string, entries: readonly string[]): void;
}

interface CachedProjectDirEntry {
  kind: 'chats' | 'project-no-chats';
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  verifiedAtMonoNs: bigint;
  settled: boolean;
  runtimeFiles: readonly string[];
}

interface CachedRuntimeBase {
  entries: Map<string, CachedProjectDirEntry>;
}

const runtimeBaseDirCache = new Map<string, CachedRuntimeBase>();

export function clearRuntimeBaseCacheForTesting(): void {
  runtimeBaseDirCache.clear();
}

export function setRuntimeBaseCacheBoundsForTesting(bounds?: {
  maxBases?: number;
  maxEntriesPerBase?: number;
}): void {
  runtimeBaseCacheMaxBases = bounds?.maxBases ?? RUNTIME_BASE_CACHE_MAX_BASES;
  runtimeBaseDirMaxEntries =
    bounds?.maxEntriesPerBase ?? RUNTIME_BASE_DIR_MAX_ENTRIES;
}

export function createSessionRuntimeBaseIndex(): SessionRuntimeBaseIndex {
  const snapshots = new Map<string, Promise<RuntimeBaseSnapshot>>();
  const seededChatsDirs = new Map<string, readonly string[]>();
  return {
    seedChatsDirectory(chatsDir: string, entries: readonly string[]): void {
      const resolved = path.resolve(chatsDir);
      seededChatsDirs.set(resolved, entries);
      const real = resolveExistingOrAncestor(resolved);
      if (real !== resolved) {
        seededChatsDirs.set(real, entries);
      }
    },
    getBaseSnapshot(runtimeBase: string): Promise<RuntimeBaseSnapshot> {
      const key = canonicalRuntimeBaseDir(runtimeBase);
      let pending = snapshots.get(key);
      if (!pending) {
        pending = syncRuntimeBaseSnapshot(key, seededChatsDirs).catch(
          (error) => {
            snapshots.delete(key);
            throw error;
          },
        );
        snapshots.set(key, pending);
      }
      return pending;
    },
  };
}

export async function inspectSessionRuntimeLiveness(
  sessionId: string,
  projectRoots: string | readonly string[],
  options?: {
    scanProjectRoots?: boolean;
    runtimeBaseIndex?: SessionRuntimeBaseIndex;
  },
): Promise<SessionRuntimeLivenessInspection> {
  const roots = uniquePaths(
    (Array.isArray(projectRoots) ? projectRoots : [projectRoots]).map((root) =>
      path.resolve(root),
    ),
  );
  const runtimeBases = getRuntimeBaseCandidates(roots);
  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;

  for (const runtimeBase of runtimeBases) {
    for (const projectRoot of roots) {
      // Pass runtimeBase directly instead of Storage.runWithRuntimeBaseDir,
      // which is intentionally a no-op inside pinned workspace storage scopes.
      const statusPath = path.resolve(
        new Storage(projectRoot, runtimeBase).getRuntimeStatusPath(sessionId),
      );
      const statusState = await getRuntimeStatusPathState(
        statusPath,
        sessionId,
      );
      if (statusState === 'active') {
        return 'active';
      }
      sawDeadRuntimeStatus ||= statusState === 'dead';
      sawUnknownRuntimeStatus ||= statusState === 'unknown';
    }

    const baseState = await getRuntimeStatusStateInBase(
      runtimeBase,
      sessionId,
      options?.runtimeBaseIndex,
    );
    if (baseState === 'active') {
      return 'active';
    }
    sawDeadRuntimeStatus ||= baseState === 'dead';
    sawUnknownRuntimeStatus ||= baseState === 'unknown';
  }

  if (options?.scanProjectRoots !== false) {
    const scanResult = await scanRuntimeStatusUnderRoots(
      roots,
      sessionId,
      options?.runtimeBaseIndex,
    );
    if (scanResult === 'active') {
      return 'active';
    }
    sawUnknownRuntimeStatus ||= scanResult === 'unknown';
  }

  if (sawUnknownRuntimeStatus) return 'unknown';
  if (sawDeadRuntimeStatus) return 'inactive';
  return 'missing';
}

export async function getSessionRuntimeLiveness(
  sessionId: string,
  projectRoots: string | readonly string[],
): Promise<SessionRuntimeLiveness> {
  const inspected = await inspectSessionRuntimeLiveness(
    sessionId,
    projectRoots,
  );
  return inspected === 'missing' ? 'unknown' : inspected;
}

function resolveExistingOrAncestor(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return nodeFs.realpathSync(resolved);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      return resolved;
    }
  }
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    trailing.push(path.basename(current));
    current = parent;
    try {
      const realAncestor = nodeFs.realpathSync(current);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        return resolved;
      }
    }
  }
}

function canonicalRuntimeBaseDir(runtimeBase: string): string {
  return resolveExistingOrAncestor(path.resolve(runtimeBase));
}

function getRuntimeBaseCandidates(projectRoots: readonly string[]): string[] {
  const currentBase = path.resolve(Storage.getRuntimeBaseDir());
  const realCurrentBase = resolveExistingOrAncestor(currentBase);
  const baseVariants = uniquePaths([currentBase, realCurrentBase]);
  const rootVariants = uniquePaths(
    projectRoots.flatMap((root) => [
      path.resolve(root),
      resolveExistingOrAncestor(root),
    ]),
  );
  const candidates = [...baseVariants];

  for (const baseVariant of baseVariants) {
    for (const root of rootVariants) {
      const rel = path.relative(root, baseVariant);
      if (
        rel === '' ||
        rel === '..' ||
        rel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(rel)
      ) {
        continue;
      }
      for (const candidateRoot of rootVariants) {
        candidates.push(path.resolve(candidateRoot, rel));
      }
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const canonical = resolveExistingOrAncestor(candidate);
    const key =
      process.platform === 'win32' || process.platform === 'darwin'
        ? canonical.toLowerCase()
        : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(path.resolve(candidate));
  }
  return deduped;
}

type RuntimeStatusState = 'active' | 'dead' | 'unknown' | 'missing';

function runtimeSessionLookupKey(sessionId: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? sessionId.toLowerCase()
    : sessionId;
}

function sameStatFingerprint(
  cached: Pick<CachedProjectDirEntry, 'dev' | 'ino' | 'mtimeNs' | 'ctimeNs'>,
  stat: nodeFs.BigIntStats,
): boolean {
  return (
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs
  );
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function setCachedProjectEntry(
  baseCache: CachedRuntimeBase,
  projectName: string,
  entry: CachedProjectDirEntry,
): void {
  baseCache.entries.set(projectName, entry);
  if (baseCache.entries.size > runtimeBaseDirMaxEntries) {
    const oldestKey = baseCache.entries.keys().next().value;
    if (oldestKey !== undefined) {
      baseCache.entries.delete(oldestKey);
    }
  }
}

function getOrCreateRuntimeBaseCache(resolvedBase: string): CachedRuntimeBase {
  let cache = runtimeBaseDirCache.get(resolvedBase);
  if (cache) {
    runtimeBaseDirCache.delete(resolvedBase);
    runtimeBaseDirCache.set(resolvedBase, cache);
    return cache;
  }
  if (runtimeBaseDirCache.size >= runtimeBaseCacheMaxBases) {
    const oldestKey = runtimeBaseDirCache.keys().next().value;
    if (oldestKey !== undefined) {
      runtimeBaseDirCache.delete(oldestKey);
    }
  }
  cache = { entries: new Map() };
  runtimeBaseDirCache.set(resolvedBase, cache);
  return cache;
}

type MissingChatsEntryState = 'absent' | 'entry-exists' | 'unreadable';

async function inspectMissingChatsEntry(
  chatsDir: string,
): Promise<MissingChatsEntryState> {
  try {
    await fs.lstat(chatsDir);
    return 'entry-exists';
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return 'absent';
    return 'unreadable';
  }
}

async function refreshProjectRuntimeEntry(
  projectsDir: string,
  projectName: string,
  baseCache: CachedRuntimeBase,
): Promise<{ files: readonly string[]; unreadable: boolean }> {
  const projDir = path.join(projectsDir, projectName);
  const chatsDir = path.join(projDir, 'chats');
  const cached = baseCache.entries.get(projectName);
  const checkMonoNs = process.hrtime.bigint();

  if (cached?.kind === 'project-no-chats') {
    let projStat: nodeFs.BigIntStats;
    try {
      projStat = await fs.lstat(projDir, { bigint: true });
    } catch (error) {
      baseCache.entries.delete(projectName);
      if (isNodeError(error) && error.code === 'ENOENT') {
        return { files: [], unreadable: false };
      }
      return { files: [], unreadable: true };
    }
    if (!projStat.isDirectory()) {
      baseCache.entries.delete(projectName);
      return { files: [], unreadable: false };
    }
    if (cached.settled && sameStatFingerprint(cached, projStat)) {
      return { files: [], unreadable: false };
    }
    try {
      const chatsStat = await fs.stat(chatsDir, { bigint: true });
      if (!chatsStat.isDirectory()) {
        baseCache.entries.delete(projectName);
        return { files: [], unreadable: true };
      }
      return await readAndCacheChatsDir(
        chatsDir,
        projectName,
        chatsStat,
        undefined,
        checkMonoNs,
        baseCache,
      );
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        const chatsEntry = await inspectMissingChatsEntry(chatsDir);
        if (chatsEntry !== 'absent') {
          baseCache.entries.delete(projectName);
          return { files: [], unreadable: chatsEntry === 'unreadable' };
        }
        const same = sameStatFingerprint(cached, projStat);
        const settled =
          same &&
          checkMonoNs - cached.verifiedAtMonoNs >= RUNTIME_DIR_SETTLE_NS;
        setCachedProjectEntry(baseCache, projectName, {
          kind: 'project-no-chats',
          dev: projStat.dev,
          ino: projStat.ino,
          mtimeNs: projStat.mtimeNs,
          ctimeNs: projStat.ctimeNs,
          verifiedAtMonoNs: same
            ? cached.verifiedAtMonoNs
            : process.hrtime.bigint(),
          settled,
          runtimeFiles: [],
        });
        return { files: [], unreadable: false };
      }
      baseCache.entries.delete(projectName);
      return { files: [], unreadable: true };
    }
  }

  let chatsStat: nodeFs.BigIntStats;
  try {
    chatsStat = await fs.stat(chatsDir, { bigint: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      const chatsEntry = await inspectMissingChatsEntry(chatsDir);
      if (chatsEntry !== 'absent') {
        baseCache.entries.delete(projectName);
        return { files: [], unreadable: chatsEntry === 'unreadable' };
      }
      try {
        const projStat = await fs.lstat(projDir, { bigint: true });
        if (projStat.isDirectory()) {
          setCachedProjectEntry(baseCache, projectName, {
            kind: 'project-no-chats',
            dev: projStat.dev,
            ino: projStat.ino,
            mtimeNs: projStat.mtimeNs,
            ctimeNs: projStat.ctimeNs,
            verifiedAtMonoNs: process.hrtime.bigint(),
            settled: false,
            runtimeFiles: [],
          });
        } else {
          baseCache.entries.delete(projectName);
        }
        return { files: [], unreadable: false };
      } catch (projError) {
        baseCache.entries.delete(projectName);
        if (isNodeError(projError) && projError.code === 'ENOENT') {
          return { files: [], unreadable: false };
        }
        return { files: [], unreadable: true };
      }
    }
    baseCache.entries.delete(projectName);
    return { files: [], unreadable: true };
  }

  if (!chatsStat.isDirectory()) {
    baseCache.entries.delete(projectName);
    return { files: [], unreadable: true };
  }

  if (
    cached?.kind === 'chats' &&
    cached.settled &&
    sameStatFingerprint(cached, chatsStat)
  ) {
    return { files: cached.runtimeFiles, unreadable: false };
  }

  return readAndCacheChatsDir(
    chatsDir,
    projectName,
    chatsStat,
    cached?.kind === 'chats' ? cached : undefined,
    checkMonoNs,
    baseCache,
  );
}

async function readAndCacheChatsDir(
  chatsDir: string,
  projectName: string,
  chatsStat: nodeFs.BigIntStats,
  previousChatsEntry: CachedProjectDirEntry | undefined,
  checkMonoNs: bigint,
  baseCache: CachedRuntimeBase,
): Promise<{ files: readonly string[]; unreadable: boolean }> {
  let names: string[];
  try {
    names = await fs.readdir(chatsDir);
  } catch (error) {
    baseCache.entries.delete(projectName);
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { files: [], unreadable: false };
    }
    return { files: [], unreadable: true };
  }

  const runtimeFiles = names
    .filter((name) => name.endsWith(RUNTIME_STATUS_SUFFIX))
    .sort();
  const same =
    previousChatsEntry !== undefined &&
    sameStatFingerprint(previousChatsEntry, chatsStat) &&
    sameStringArray(previousChatsEntry.runtimeFiles, runtimeFiles);
  const settled =
    same &&
    checkMonoNs - previousChatsEntry.verifiedAtMonoNs >= RUNTIME_DIR_SETTLE_NS;
  setCachedProjectEntry(baseCache, projectName, {
    kind: 'chats',
    dev: chatsStat.dev,
    ino: chatsStat.ino,
    mtimeNs: chatsStat.mtimeNs,
    ctimeNs: chatsStat.ctimeNs,
    verifiedAtMonoNs: same
      ? previousChatsEntry.verifiedAtMonoNs
      : process.hrtime.bigint(),
    settled,
    runtimeFiles,
  });
  return { files: runtimeFiles, unreadable: false };
}

async function syncRuntimeBaseSnapshot(
  runtimeBase: string,
  seededChatsDirs?: ReadonlyMap<string, readonly string[]>,
): Promise<RuntimeBaseSnapshot> {
  const resolvedBase = canonicalRuntimeBaseDir(runtimeBase);
  const projectsDir = path.join(resolvedBase, 'projects');
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    runtimeBaseDirCache.delete(resolvedBase);
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { pathsBySessionKey: new Map(), hasUnreadableDir: false };
    }
    throw error;
  }

  const projectNames: string[] = [];
  const presentNames = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    projectNames.push(entry.name);
    presentNames.add(entry.name);
  }

  const baseCache = getOrCreateRuntimeBaseCache(resolvedBase);
  for (const cachedName of baseCache.entries.keys()) {
    if (!presentNames.has(cachedName)) {
      baseCache.entries.delete(cachedName);
    }
  }

  const results = new Array<{
    files: readonly string[];
    unreadable: boolean;
  }>(projectNames.length);
  let cursor = 0;
  const workerCount = Math.min(
    RUNTIME_BASE_SCAN_CONCURRENCY,
    projectNames.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < projectNames.length) {
        const index = cursor++;
        const projectName = projectNames[index]!;
        const seeded = seededChatsDirs?.get(
          path.resolve(projectsDir, projectName, 'chats'),
        );
        if (seeded !== undefined) {
          results[index] = {
            files: seeded
              .filter((name) => name.endsWith(RUNTIME_STATUS_SUFFIX))
              .sort(),
            unreadable: false,
          };
          continue;
        }
        results[index] = await refreshProjectRuntimeEntry(
          projectsDir,
          projectName,
          baseCache,
        );
      }
    }),
  );

  const pathsBySessionKey = new Map<string, string[]>();
  let hasUnreadableDir = false;
  for (let i = 0; i < projectNames.length; i++) {
    const result = results[i];
    if (!result) continue;
    if (result.unreadable) {
      hasUnreadableDir = true;
    }
    if (result.files.length === 0) continue;
    const chatsDir = path.join(projectsDir, projectNames[i]!, 'chats');
    for (const fileName of result.files) {
      const id = fileName.slice(0, -RUNTIME_STATUS_SUFFIX.length);
      if (!id) continue;
      const key = runtimeSessionLookupKey(id);
      let list = pathsBySessionKey.get(key);
      if (!list) {
        list = [];
        pathsBySessionKey.set(key, list);
      }
      list.push(path.join(chatsDir, fileName));
    }
  }

  return { pathsBySessionKey, hasUnreadableDir };
}

async function getRuntimeStatusStateInBase(
  runtimeBase: string,
  sessionId: string,
  runtimeBaseIndex?: SessionRuntimeBaseIndex,
): Promise<RuntimeStatusState> {
  const resolvedBase = path.resolve(runtimeBase);
  const snapshot = runtimeBaseIndex
    ? await runtimeBaseIndex.getBaseSnapshot(resolvedBase)
    : await syncRuntimeBaseSnapshot(resolvedBase);

  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = snapshot.hasUnreadableDir;
  const matchedPaths =
    snapshot.pathsBySessionKey.get(runtimeSessionLookupKey(sessionId)) ?? [];
  for (const statusPath of matchedPaths) {
    const statusState = await getRuntimeStatusPathState(statusPath, sessionId);
    if (statusState === 'active') {
      return 'active';
    }
    sawDeadRuntimeStatus ||= statusState === 'dead';
    sawUnknownRuntimeStatus ||= statusState === 'unknown';
  }
  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'missing';
}

type RuntimeStatusScanResult = 'active' | 'dead' | 'unknown' | 'not-found';

async function scanRuntimeStatusUnderRoots(
  roots: readonly string[],
  sessionId: string,
  runtimeBaseIndex?: SessionRuntimeBaseIndex,
): Promise<RuntimeStatusScanResult> {
  const seen = new Set<string>();
  const state = { dirs: 0 };
  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;
  for (const root of roots) {
    const result = await scanRuntimeStatusDir(
      root,
      sessionId,
      seen,
      state,
      runtimeBaseIndex,
    );
    if (result === 'active') {
      return result;
    }
    sawDeadRuntimeStatus ||= result === 'dead';
    sawUnknownRuntimeStatus ||= result === 'unknown';
  }
  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'not-found';
}

async function scanRuntimeStatusDir(
  dir: string,
  sessionId: string,
  seen: Set<string>,
  state: { dirs: number },
  runtimeBaseIndex?: SessionRuntimeBaseIndex,
): Promise<RuntimeStatusScanResult> {
  if (state.dirs >= RUNTIME_STATUS_SCAN_MAX_DIRS) {
    return 'unknown';
  }
  state.dirs++;

  const realDir = await fs.realpath(dir).catch(() => path.resolve(dir));
  if (seen.has(realDir)) {
    return 'not-found';
  }
  seen.add(realDir);

  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return 'not-found';
    }
    throw error;
  }

  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const child = path.join(dir, entry.name);
    if (entry.name === 'projects') {
      const baseState = await getRuntimeStatusStateInBase(
        dir,
        sessionId,
        runtimeBaseIndex,
      );
      if (baseState === 'active') {
        return 'active';
      }
      sawDeadRuntimeStatus ||= baseState === 'dead';
      sawUnknownRuntimeStatus ||= baseState === 'unknown';
      continue;
    }
    if (shouldSkipRuntimeStatusScanDir(entry.name, dir)) {
      continue;
    }
    const result = await scanRuntimeStatusDir(
      child,
      sessionId,
      seen,
      state,
      runtimeBaseIndex,
    );
    if (result === 'active') return 'active';
    sawDeadRuntimeStatus ||= result === 'dead';
    sawUnknownRuntimeStatus ||= result === 'unknown';
  }

  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'not-found';
}

function shouldSkipRuntimeStatusScanDir(name: string, parent: string): boolean {
  if (RUNTIME_STATUS_SCAN_SKIP_DIRS.has(name)) {
    return true;
  }
  return name === 'worktrees' && path.basename(parent) === '.qwen';
}

async function getRuntimeStatusPathState(
  statusPath: string,
  sessionId: string,
): Promise<RuntimeStatusState> {
  try {
    await fs.lstat(statusPath);
  } catch (error) {
    return isNodeError(error) && error.code === 'ENOENT'
      ? 'missing'
      : 'unknown';
  }
  const status = await readRuntimeStatus(statusPath);
  if (!status) {
    // Distinguish genuine absence (ENOENT from a concurrent unlink) from an
    // unreadable, corrupt, or newer-schema record so callers that allow work
    // on 'missing' stay fail-closed whenever a record file exists or cannot
    // be inspected.
    try {
      await fs.lstat(statusPath);
      return 'unknown';
    } catch (error) {
      return isNodeError(error) && error.code === 'ENOENT'
        ? 'missing'
        : 'unknown';
    }
  }
  if (status.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
    return 'unknown';
  }

  if (status.hostname !== os.hostname()) {
    return 'unknown';
  }

  // A PID number and its proc_start token only identify a process within the
  // namespace that assigned them. A record written in a different PID
  // namespace (host + devcontainer with a mounted home, sibling CI containers)
  // names a PID that resolves to nothing — or to a different process — here,
  // so comparing proc_start would judge a live foreign session 'dead' and let
  // its worktree be taken over or deleted. 'unknown' is the safe direction:
  // isSessionRuntimeActive treats it as active. Records without pid_ns (older
  // writers, non-Linux) fall through to the proc_start comparison below.
  if (status.pidNs !== null && status.pidNs !== readPidNamespaceId()) {
    return 'unknown';
  }

  const procStartMatches = (): boolean => {
    if (status.procStart === null) return true;
    const current = readProcStartToken(status.pid);
    // An unreadable token degrades to plain liveness rather than declaring a
    // live session dead; within the same PID namespace (guaranteed by the
    // pid_ns guard above), only a readable mismatch proves the PID was reused.
    return current === null || current === status.procStart;
  };

  try {
    process.kill(status.pid, 0);
    if (!procStartMatches()) {
      // The PID was recycled by an unrelated process after this record was
      // written. Liveness alone cannot distinguish that from the original
      // session (#14288).
      return 'dead';
    }
    // A zombie answers `kill(pid, 0)` — the pid still occupies a process-table
    // slot — but the process has exited and will never act again. Reporting
    // it as 'active' keeps a dead session listed as live for as long as its
    // parent stays around unreaped, which is how a 48-day-old `[node]
    // <defunct>` was read back as an active session (#14288).
    return isZombie(status.pid) ? 'dead' : 'active';
  } catch (error) {
    if (isNodeError(error) && error.code === 'ESRCH') {
      return 'dead';
    }
    if (isNodeError(error) && error.code === 'EPERM') {
      // Owned by another user. The kernel permission-checks signal 0
      // regardless of the target's state, so a cross-user zombie lands here
      // too and needs the same exclusion.
      return !procStartMatches() || isZombie(status.pid) ? 'dead' : 'active';
    }
    // Any other errno establishes nothing about the pid, and folding it into
    // 'dead' would be the destructive direction: it feeds
    // `sawDeadRuntimeStatus` and can flip the aggregate to 'inactive' for a
    // session that is in fact alive.
    return 'unknown';
  }
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((value) => path.resolve(value)))];
}

export interface WorktreeRestoreResult {
  /**
   * When non-null, the worktree directory is still alive — callers should
   * surface this one-line context message so the model continues using
   * the worktree path for file operations after a `--resume`.
   *
   * Each entry point chooses its own injection mechanism:
   * - TUI: `historyManager.addItem({ type: INFO, text })`
   * - Headless: prepend as a `<system-reminder>` block to the user prompt
   * - ACP: emit as a `system` message and prepend to the next prompt
   */
  contextMessage: string | null;
  /** Active worktree session, or null when no sidecar / sidecar was stale. */
  session: WorktreeSession | null;
}

/**
 * Reads the WorktreeSession sidecar for the current session, validates
 * that the worktree directory still exists on disk, and either:
 *
 * - returns a context message + the live session, or
 * - deletes the stale sidecar and returns nulls.
 *
 * "Stale" cases produce sidecar cleanup so future `--resume` calls
 * don't keep tripping on the same broken state:
 * 1. ENOENT-followed-by-malformed-JSON (handled inside readWorktreeSession,
 *    which returns null without throwing for parse errors).
 * 2. The worktree directory referenced by a valid sidecar no longer exists.
 * 3. The sidecar exists but `readWorktreeSession` threw a non-ENOENT I/O
 *    error (e.g. permission, EIO) — we still attempt cleanup so the next
 *    resume isn't stuck reading the same broken file.
 *
 * A missing worktree marker is NOT stale: the sidecar passed the
 * containment check, so the binding is healed (the marker is re-created
 * for the resuming session) and the restore proceeds. Restore is refused
 * only when a present marker names a different session.
 *
 * A sidecar carrying `supersededBy` is refused the same way but deliberately
 * NOT cleared: a worktree reset moved ownership of that checkout to the
 * replacement session, and the daemon's reset route still reads this sidecar's
 * `supersededBy` to redirect and to classify an interrupted transfer. Restoring
 * here would point a live session at a checkout another session owns.
 *
 * Shared by TUI / headless / ACP entry points so all three behave
 * consistently on `--resume`. Failures are logged via the supplied
 * `onWarn` callback but never thrown — worktree restore is best-effort,
 * the session itself must still load.
 */
export async function restoreWorktreeContext(
  sidecarPath: string,
  onWarn?: (error: unknown) => void,
  expectedSessionId?: string,
  worktreeRoot?: string,
): Promise<WorktreeRestoreResult> {
  let session: WorktreeSession | null = null;
  try {
    session = await readWorktreeSession(sidecarPath);
  } catch (error) {
    onWarn?.(error);
    if (error instanceof WorktreeSessionReadInconclusiveError) {
      // A concurrent atomic rewrite kept the sidecar's identity unstable
      // across both read attempts. The document on disk is complete, not
      // corrupt — preserve it for the next resume.
      return { contextMessage: null, session: null };
    }
    // Sidecar exists but we can't read it (permission, EIO, …). Try to
    // clear it so subsequent --resume calls don't keep hitting the same
    // error. If the clear also fails, surface that too but don't throw.
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (clearErr) {
      onWarn?.(clearErr);
    }
    return { contextMessage: null, session: null };
  }
  if (!session) {
    // readWorktreeSession returned null. This is either ENOENT (no
    // sidecar, common) or a malformed-JSON / shape-mismatch case. The
    // latter is also worth cleaning up so the same file doesn't bounce
    // off every resume forever. Best-effort: skip cleanup if the file
    // genuinely doesn't exist (clearWorktreeSession is already a
    // ENOENT-tolerant no-op so this is safe to call unconditionally).
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (clearErr) {
      onWarn?.(clearErr);
    }
    return { contextMessage: null, session: null };
  }

  if (session.supersededBy !== undefined) {
    // A worktree reset moved ownership of this checkout to
    // `session.supersededBy`. Refuse the restore — resuming here would direct
    // a live session into a worktree another session now owns — but leave the
    // sidecar alone: the daemon's reset route still reads this link to
    // redirect and to classify an interrupted transfer.
    onWarn?.(
      new Error(
        `worktree session was superseded by ${session.supersededBy}; ` +
          `not restoring its worktree context.`,
      ),
    );
    return { contextMessage: null, session: null };
  }

  // Structural sanity check: the worktreePath MUST live under
  // `<originalCwd>/<worktree.root>` (default `<originalCwd>/.qwen/worktrees`).
  // Schema validation (readWorktreeSession) already ensures the fields are
  // strings, but a manually-edited or copy-pasted sidecar could still point
  // worktreePath at an arbitrary existing directory — the model would then be
  // directed to operate there. Restrict to the Qwen-managed worktrees subtree
  // so a tampered sidecar can't redirect file operations to /etc, ~/, etc.
  // (PR #4174 review #3256839787.)
  let parsedRoot: ParsedWorktreeRoot;
  try {
    parsedRoot = parseWorktreeRoot(worktreeRoot);
  } catch (error) {
    // An invalid worktree.root setting must not destroy a valid sidecar, and
    // the refusal must surface visibly (WorktreeRestoreRefusedError) rather
    // than disappearing into debug logs.
    const reason = error instanceof Error ? error.message : String(error);
    onWarn?.(
      new WorktreeRestoreRefusedError(
        `Cannot restore worktree "${session.slug}" because worktree.root is invalid (${reason}); the sidecar was preserved.`,
        { cause: error },
      ),
    );
    return { contextMessage: null, session: null };
  }
  const hasParentTraversalSegment = (value: string) =>
    value.split(/[/\\]/).includes('..');
  const expectedParent = path.join(session.originalCwd, ...parsedRoot.segments);
  const foldsCase =
    process.platform === 'win32' || process.platform === 'darwin';
  const normalizeForContainment = (value: string) =>
    foldsCase ? value.toLowerCase() : value;
  let rootContainmentError: unknown;
  if (
    path.isAbsolute(session.originalCwd) &&
    !hasParentTraversalSegment(session.originalCwd)
  ) {
    try {
      assertWorktreeRootContainmentSync(
        session.originalCwd,
        expectedParent,
        parsedRoot,
        path.join(session.originalCwd, '.git'),
      );
    } catch (error) {
      rootContainmentError = error;
    }
  }
  const isStrictlyInsideDir = (candidate: string, parent: string): boolean => {
    const rel = path.relative(parent, candidate);
    return (
      rel.length > 0 &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel)
    );
  };
  const realExpectedParent = normalizeForContainment(
    resolveExistingOrAncestor(expectedParent),
  );
  const realWorktree = normalizeForContainment(
    resolveExistingOrAncestor(session.worktreePath),
  );
  const pathsWellFormed =
    path.isAbsolute(session.originalCwd) &&
    path.isAbsolute(session.worktreePath) &&
    !hasParentTraversalSegment(session.originalCwd) &&
    !hasParentTraversalSegment(session.worktreePath);
  const isContained =
    rootContainmentError === undefined &&
    pathsWellFormed &&
    isStrictlyInsideDir(realWorktree, realExpectedParent);
  if (!isContained) {
    if (rootContainmentError !== undefined) {
      // Containment failed because the configured worktree root itself is
      // unsafe (e.g. symlink escaping the repo) — refuse visibly without
      // destroying the sidecar.
      const reason =
        rootContainmentError instanceof Error
          ? rootContainmentError.message
          : String(rootContainmentError);
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Cannot restore worktree "${session.slug}" because worktree.root failed containment (${reason}); the sidecar was preserved.`,
          { cause: rootContainmentError },
        ),
      );
      return { contextMessage: null, session: null };
    }
    // Check whether the sidecar belongs to a previous managed root (the
    // default `.qwen/worktrees` or a real linked git worktree inside
    // `originalCwd`). Changing `worktree.root` must fail closed WITHOUT
    // destroying the sidecar so reverting `worktree.root` can still recover
    // the binding.
    let fromPriorManagedRoot = false;
    if (pathsWellFormed) {
      if (!parsedRoot.isDefault) {
        const defaultParent = path.join(
          session.originalCwd,
          ...DEFAULT_WORKTREE_ROOT_SEGMENTS,
        );
        const realDefaultParent = normalizeForContainment(
          resolveExistingOrAncestor(defaultParent),
        );
        if (isStrictlyInsideDir(realWorktree, realDefaultParent)) {
          fromPriorManagedRoot = true;
        }
      }
      if (!fromPriorManagedRoot) {
        try {
          const realOrig = normalizeForContainment(
            resolveExistingOrAncestor(session.originalCwd),
          );
          const realGitDir = normalizeForContainment(
            resolveExistingOrAncestor(path.join(session.originalCwd, '.git')),
          );
          const wtGitStat = nodeFs.lstatSync(
            path.join(session.worktreePath, '.git'),
          );
          if (
            wtGitStat.isFile() &&
            isStrictlyInsideDir(realWorktree, realOrig) &&
            !isStrictlyInsideDir(realWorktree, realGitDir) &&
            realWorktree !== realGitDir
          ) {
            fromPriorManagedRoot = true;
          }
        } catch {
          // Not an existing linked worktree under originalCwd.
        }
      }
    }
    if (fromPriorManagedRoot) {
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Worktree "${session.slug}" at ${session.worktreePath} is outside the configured worktree.root "${parsedRoot.normalized}"; the sidecar was preserved. Revert worktree.root or remove the checkout manually.`,
        ),
      );
      return { contextMessage: null, session: null };
    }
    onWarn?.(
      new Error(
        `worktreePath ${session.worktreePath} is outside ${expectedParent}; ` +
          `treating sidecar as tampered and clearing.`,
      ),
    );
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (error) {
      onWarn?.(error);
    }
    return { contextMessage: null, session: null };
  }

  if (session.worktreeRemoved !== undefined) {
    // A present directory does not complete a retained removal. Only the
    // owned snapshot-restore operation may decide whether it can bind again.
    onWarn?.(
      new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Restore its snapshot before resuming work; the sidecar was preserved.',
      ),
    );
    return { contextMessage: null, session: null };
  }

  let worktreeAlive = false;
  try {
    const stat = await fs.stat(session.worktreePath);
    worktreeAlive = stat.isDirectory();
  } catch {
    worktreeAlive = false;
  }

  if (!worktreeAlive) {
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (error) {
      onWarn?.(error);
    }
    return { contextMessage: null, session: null };
  }

  if (expectedSessionId !== undefined) {
    // Read-side ownership check deliberately uses the LENIENT marker
    // reader: the publisher's link-then-unlink leaves complete, fsync'd
    // content at nlink 2 inside every publish window and permanently after
    // a crash, and the strict reader reports that residue as invalid —
    // which would make a legitimate owner's --resume silently lose its
    // worktree binding on every attempt. The strict readers stay on the
    // write paths (the heal below re-verifies through them).
    const markerOwner = await readWorktreeSessionMarker(session.worktreePath);
    if (markerOwner === null) {
      // No readable marker (pre-guard worktree, `git clean -xdf`, a failed
      // publish): the sidecar already passed the containment check above,
      // so heal the binding by re-creating the marker for this session and
      // continue the restore. writeWorktreeSessionMarker refuses a marker
      // that names a different session, so a stale read cannot clobber a
      // foreign owner here.
      try {
        await writeWorktreeSessionMarker(
          session.worktreePath,
          expectedSessionId,
        );
      } catch (error) {
        onWarn?.(
          new WorktreeRestoreRefusedError(
            `Worktree marker could not be restored for session ` +
              `${expectedSessionId}; refusing restore and preserving sidecar.`,
            { cause: error },
          ),
        );
        return { contextMessage: null, session: null };
      }
    } else if (markerOwner !== expectedSessionId) {
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Worktree marker owner ${stripAnsiAndControl(markerOwner)} does ` +
            `not match session ${expectedSessionId}; refusing restore and ` +
            `preserving sidecar.`,
        ),
      );
      return { contextMessage: null, session: null };
    }
  }

  // '' is the detached managed-worktree convention: no branch to name.
  const branchFragment = session.worktreeBranch
    ? `(branch: ${session.worktreeBranch})`
    : '(detached HEAD)';
  return {
    session,
    contextMessage:
      `[Resumed] Active worktree: "${session.slug}" at ${session.worktreePath} ` +
      `${branchFragment}. Continue using this path for all file operations.`,
  };
}
