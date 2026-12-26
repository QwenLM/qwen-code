/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as nodeConstants from 'node:constants';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import {
  readLocalBootId,
  readPidNamespaceId,
} from '../utils/process-liveness.js';

const LEGACY_LOCK_SCHEMA_VERSION = 1;
const LOCK_SCHEMA_VERSION = 2;
const MANAGED_LOCK_SCHEMA_VERSION = 3;
const MALFORMED_RETRY_COUNT = 3;
const MALFORMED_RETRY_DELAY_MS = 50;
const CLAIMED_PRIMARY_WAIT_ATTEMPTS = 20;
const RELEASE_PRECHECK_ATTEMPTS = 3;
const RELEASE_PRECHECK_RETRY_DELAY_MS = 50;
const ACQUIRE_ATTEMPTS = 8;
const TRANSCRIPT_SNAPSHOT_ATTEMPTS = 3;
const TRANSCRIPT_HASH_BUFFER_BYTES = 1024 * 1024;
const TRANSCRIPT_NO_FOLLOW_FLAG = nodeConstants.O_NOFOLLOW ?? 0;
const TRANSCRIPT_NONBLOCK_FLAG = nodeConstants.O_NONBLOCK ?? 0;
const TRANSCRIPT_READ_FLAGS =
  nodeConstants.O_RDONLY | TRANSCRIPT_NO_FOLLOW_FLAG | TRANSCRIPT_NONBLOCK_FLAG;
const TRANSCRIPT_APPEND_FLAGS =
  nodeConstants.O_APPEND |
  nodeConstants.O_RDWR |
  TRANSCRIPT_NO_FOLLOW_FLAG |
  TRANSCRIPT_NONBLOCK_FLAG;

interface DurableLockDirectory {
  path: string;
  handle: fs.FileHandle;
  dev: number;
  ino: number;
  inodeVerifiable: boolean;
}

async function openDurableLockDirectory(
  directory: string,
): Promise<DurableLockDirectory> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      directory,
      nodeConstants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (nodeConstants.O_NOFOLLOW ?? 0)),
    );
    const opened = await handle.stat();
    const current = await fs.stat(directory);
    const openedInodeVerifiable = hasVerifiableInode(opened.ino);
    const currentInodeVerifiable = hasVerifiableInode(current.ino);
    if (
      !opened.isDirectory() ||
      !current.isDirectory() ||
      opened.dev !== current.dev ||
      openedInodeVerifiable !== currentInodeVerifiable ||
      (openedInodeVerifiable && opened.ino !== current.ino)
    ) {
      throw new Error('Session writer lock directory changed.');
    }
    return {
      path: directory,
      handle,
      dev: opened.dev,
      ino: opened.ino,
      inodeVerifiable: openedInodeVerifiable,
    };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function syncDurableLockDirectory(
  directory: DurableLockDirectory,
): Promise<void> {
  try {
    const opened = await directory.handle.stat();
    const openedInodeVerifiable = hasVerifiableInode(opened.ino);
    if (
      !opened.isDirectory() ||
      opened.dev !== directory.dev ||
      openedInodeVerifiable !== directory.inodeVerifiable ||
      (directory.inodeVerifiable && opened.ino !== directory.ino)
    ) {
      throw new Error('Session writer lock directory changed.');
    }
    try {
      await directory.handle.sync();
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !['EACCES', 'EINVAL', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      ) {
        throw error;
      }
    }
    const current = await fs.stat(directory.path);
    const currentInodeVerifiable = hasVerifiableInode(current.ino);
    if (
      !current.isDirectory() ||
      current.dev !== directory.dev ||
      currentInodeVerifiable !== directory.inodeVerifiable ||
      (directory.inodeVerifiable && current.ino !== directory.ino)
    ) {
      throw new Error('Session writer lock directory changed.');
    }
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}
const debugLogger = createDebugLogger('SESSION_WRITER_LEASE');

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as NodeJS.ErrnoException).code;
  return `${error.name}: ${error.message}${code ? ` code=${code}` : ''}`;
}

function describeDiagnosticError(error: unknown): string {
  const description = describeError(error);
  return error instanceof Error && error.cause !== undefined
    ? `${description} cause=${describeError(error.cause)}`
    : description;
}

export type SessionWriterProcessKind =
  | 'interactive'
  | 'acp'
  | 'daemon'
  | 'unknown';

export type SessionWriterErrorKind =
  | 'session_writer_conflict'
  | 'session_writer_lost'
  | 'session_transcript_changed'
  | 'session_writer_unavailable';

export abstract class SessionWriterError extends Error {
  abstract readonly rpcCode: number;
  abstract readonly errorKind: SessionWriterErrorKind;
  abstract readonly httpStatus: 409 | 503;
}

export const SESSION_WRITER_RPC_CODES = {
  session_writer_conflict: -32020,
  session_writer_lost: -32021,
  session_transcript_changed: -32022,
  session_writer_unavailable: -32023,
} as const;

export class SessionWriterConflictError extends SessionWriterError {
  override readonly name = 'SessionWriterConflictError';
  readonly rpcCode = SESSION_WRITER_RPC_CODES.session_writer_conflict;
  readonly errorKind = 'session_writer_conflict';
  readonly httpStatus = 409;

  constructor() {
    super('This session is already open in another Qwen process.');
  }
}

export class SessionWriterLostError extends SessionWriterError {
  override readonly name = 'SessionWriterLostError';
  readonly rpcCode = SESSION_WRITER_RPC_CODES.session_writer_lost;
  readonly errorKind = 'session_writer_lost';
  readonly httpStatus = 409;

  constructor() {
    super('Write ownership for this session was lost.');
  }
}

export class SessionTranscriptChangedError extends SessionWriterError {
  override readonly name = 'SessionTranscriptChangedError';
  readonly rpcCode = SESSION_WRITER_RPC_CODES.session_transcript_changed;
  readonly errorKind = 'session_transcript_changed';
  readonly httpStatus = 409;

  constructor() {
    super('The session transcript changed outside its active writer.');
  }
}

export class SessionWriterUnavailableError extends SessionWriterError {
  // Widened from the literal type so the subclass below can redeclare `name`.
  // Narrowing this back to a literal makes that subclass fail to compile.
  override readonly name: string = 'SessionWriterUnavailableError';
  readonly rpcCode = SESSION_WRITER_RPC_CODES.session_writer_unavailable;
  readonly errorKind = 'session_writer_unavailable';
  readonly httpStatus = 503;

  constructor(options?: ErrorOptions & { message?: string }) {
    super(
      options?.message ?? 'Session write ownership could not be verified.',
      options,
    );
  }
}

export class SessionTranscriptIdentityUnavailableError extends SessionWriterUnavailableError {
  override readonly name = 'SessionTranscriptIdentityUnavailableError';

  constructor(cause?: Error) {
    super({
      message:
        'Session transcript identity could not be verified on this filesystem.',
      cause:
        cause ??
        new Error(
          'The session transcript filesystem does not provide a verifiable inode identity (ino=0).',
        ),
    });
  }
}

interface SessionWriterOwnerRecord {
  session_id: string;
  owner_id: string;
  pid: number;
  process_start_identity?: string;
  pid_namespace_id?: number;
  hostname: string;
  process_kind: SessionWriterProcessKind;
  acquired_at: string;
  qwen_version: string | null;
}

interface LegacySessionWriterLockRecord extends SessionWriterOwnerRecord {
  schema_version: typeof LEGACY_LOCK_SCHEMA_VERSION;
}

interface ActiveSessionWriterLockRecord extends SessionWriterOwnerRecord {
  schema_version: typeof LOCK_SCHEMA_VERSION;
  state: 'active';
}

interface SealedTranscriptProof {
  relative_path: string;
  exists: boolean;
  byte_length: number;
  sha256: string;
}

interface SealedSessionWriterLockRecord extends SessionWriterOwnerRecord {
  schema_version: typeof LOCK_SCHEMA_VERSION;
  state: 'sealed';
  sealed_at: string;
  transcript: SealedTranscriptProof;
}

/**
 * The commit position a Managed authority pins into its sealed lock. A new
 * authority compares it against the scanned log before accepting a takeover,
 * so a seal proof never silently adopts a log that drifted after sealing.
 */
export interface SessionWriterCommitProof {
  last_commit_sequence: number;
  committed_prefix_hash: string;
}

interface ActiveManagedSessionWriterLockRecord
  extends SessionWriterOwnerRecord {
  schema_version: typeof MANAGED_LOCK_SCHEMA_VERSION;
  state: 'active';
  format_version: number;
}

interface SealedManagedSessionWriterLockRecord
  extends SessionWriterOwnerRecord {
  schema_version: typeof MANAGED_LOCK_SCHEMA_VERSION;
  state: 'sealed';
  sealed_at: string;
  format_version: number;
  last_commit_sequence: number;
  committed_prefix_hash: string;
  transcript: SealedTranscriptProof;
}

type ManagedSessionWriterLockRecord =
  | ActiveManagedSessionWriterLockRecord
  | SealedManagedSessionWriterLockRecord;

type SessionWriterLockRecord =
  | LegacySessionWriterLockRecord
  | ActiveSessionWriterLockRecord
  | SealedSessionWriterLockRecord
  | ManagedSessionWriterLockRecord;

type ActiveLockRecord =
  | LegacySessionWriterLockRecord
  | ActiveSessionWriterLockRecord
  | ActiveManagedSessionWriterLockRecord;

type SealedLockRecord =
  | SealedSessionWriterLockRecord
  | SealedManagedSessionWriterLockRecord;

export interface AcquireSessionWriterLeaseOptions {
  runtimeBaseDir: string;
  sessionId: string;
  transcriptPath: string;
  processKind?: SessionWriterProcessKind;
  qwenVersion?: string | null;
  reclaimPolicy?: 'local' | 'never';
  takeoverPolicy?: 'never' | 'certified';
  /**
   * Write lock records in the Managed schema (3), pinning the log format the
   * writer speaks. Old binaries report the unknown schema as malformed and
   * refuse to write, which is the barrier that keeps a Managed log closed to
   * them. Sealing such a lease requires the authority's commit proof, and a
   * sealed schema-3 lock may only be taken over by a schema-3 acquirer.
   */
  lockSchema?: {
    readonly schemaVersion: 3;
    readonly formatVersion: number;
    /** Local snapshot readers promote a certified seal before replacement. */
    readonly resumeFormatVersion?: number;
  };
  onOwnershipAcquired?: (lease: SessionWriterLease) => void;
}

export interface SealedManagedMaintenanceLease {
  assertOwnedAndUnchanged(): Promise<void>;
  assertCleanupOwned(): void;
  release(): Promise<void>;
}

type ExistingLockState =
  | { kind: 'missing' }
  | { kind: 'live'; record: ActiveLockRecord; raw: string }
  | { kind: 'stale'; record: ActiveLockRecord; raw: string }
  | { kind: 'sealed'; record: SealedLockRecord; raw: string }
  | { kind: 'malformed' };

interface TranscriptFingerprint {
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  nlink: number;
  birthtimeMs: number;
  ctimeMs: number;
  mtimeMs: number;
}

type TranscriptState =
  | { exists: false; byteLength: 0 }
  | {
      exists: true;
      byteLength: number;
      fingerprint: TranscriptFingerprint;
    };

interface TranscriptSnapshot {
  state: TranscriptState;
  hasher: Hash;
  attempts: number;
}

interface OpenTranscriptProof {
  readonly state: TranscriptState;
  readonly sha256: string;
  readonly handle?: fs.FileHandle;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function execFileText(
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          encoding: 'utf8',
          timeout: 1_000,
          windowsHide: true,
          ...(env ? { env } : {}),
        },
        (error, stdout) => {
          const value = stdout.trim();
          resolve(error || value.length === 0 ? null : value);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      const [stat, bootId] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, 'utf8'),
        fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      const fields = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/);
      const startTicks = fields[19];
      if (
        !startTicks ||
        !/^\d+$/.test(startTicks) ||
        !/^[0-9a-f-]+$/i.test(bootId.trim())
      ) {
        return null;
      }
      return `linux:${bootId.trim()}:${startTicks}`;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const startedAt = await execFileText(
      '/bin/ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    );
    return startedAt ? `darwin:${startedAt}` : null;
  }
  if (process.platform === 'win32') {
    const startedAt = await execFileText('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$targetProcess = Get-Process -Id ${pid} -ErrorAction Stop; $targetProcess.StartTime.ToUniversalTime().Ticks`,
    ]);
    return startedAt && /^\d+$/.test(startedAt) ? `win32:${startedAt}` : null;
  }
  return null;
}

function hasValidOwnerFields(
  record: Record<string, unknown>,
): record is Record<string, unknown> & SessionWriterOwnerRecord {
  const processKind = record['process_kind'];
  return (
    typeof record['session_id'] === 'string' &&
    record['session_id'].length > 0 &&
    typeof record['owner_id'] === 'string' &&
    record['owner_id'].length > 0 &&
    Number.isInteger(record['pid']) &&
    (record['pid'] as number) > 0 &&
    (record['process_start_identity'] === undefined ||
      (typeof record['process_start_identity'] === 'string' &&
        record['process_start_identity'].length > 0)) &&
    (record['pid_namespace_id'] === undefined ||
      (Number.isSafeInteger(record['pid_namespace_id']) &&
        (record['pid_namespace_id'] as number) > 0)) &&
    typeof record['hostname'] === 'string' &&
    record['hostname'].length > 0 &&
    typeof processKind === 'string' &&
    ['interactive', 'acp', 'daemon', 'unknown'].includes(processKind) &&
    typeof record['acquired_at'] === 'string' &&
    Number.isFinite(Date.parse(record['acquired_at'])) &&
    (record['qwen_version'] === null ||
      typeof record['qwen_version'] === 'string')
  );
}

function isSealedTranscriptProof(
  value: unknown,
): value is SealedTranscriptProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proof = value as Record<string, unknown>;
  return (
    typeof proof['relative_path'] === 'string' &&
    proof['relative_path'].length > 0 &&
    typeof proof['exists'] === 'boolean' &&
    Number.isSafeInteger(proof['byte_length']) &&
    (proof['byte_length'] as number) >= 0 &&
    typeof proof['sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(proof['sha256']) &&
    (proof['exists'] || proof['byte_length'] === 0)
  );
}

function isLockRecord(value: unknown): value is SessionWriterLockRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!hasValidOwnerFields(record)) return false;
  if (record['schema_version'] === LEGACY_LOCK_SCHEMA_VERSION) {
    return record['state'] === undefined;
  }
  if (record['schema_version'] === LOCK_SCHEMA_VERSION) {
    if (record['state'] === 'active') return true;
    return (
      record['state'] === 'sealed' &&
      typeof record['sealed_at'] === 'string' &&
      Number.isFinite(Date.parse(record['sealed_at'])) &&
      isSealedTranscriptProof(record['transcript'])
    );
  }
  if (record['schema_version'] === MANAGED_LOCK_SCHEMA_VERSION) {
    if (!isManagedFormatVersion(record['format_version'])) return false;
    if (record['state'] === 'active') return true;
    return (
      record['state'] === 'sealed' &&
      typeof record['sealed_at'] === 'string' &&
      Number.isFinite(Date.parse(record['sealed_at'])) &&
      isSealedTranscriptProof(record['transcript']) &&
      isValidCommitProof(record)
    );
  }
  return false;
}

function parseLockRecord(raw: string): SessionWriterLockRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isLockRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isActiveLockRecord(
  record: SessionWriterLockRecord,
): record is ActiveLockRecord {
  return (
    record.schema_version === LEGACY_LOCK_SCHEMA_VERSION ||
    record.state === 'active'
  );
}

function isManagedFormatVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isManagedLockRecord(
  record: SessionWriterLockRecord,
): record is ManagedSessionWriterLockRecord {
  return record.schema_version === MANAGED_LOCK_SCHEMA_VERSION;
}

function isValidCommitProof(value: unknown): value is SessionWriterCommitProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proof = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(proof['last_commit_sequence']) &&
    (proof['last_commit_sequence'] as number) >= 0 &&
    typeof proof['committed_prefix_hash'] === 'string' &&
    /^[0-9a-f]{64}$/.test(proof['committed_prefix_hash'])
  );
}

function parseLinuxProcessStartBootId(
  identity: string | undefined,
): string | null {
  if (!identity) return null;
  const match = /^linux:([0-9a-f-]+):\d+$/i.exec(identity);
  return match?.[1]?.toLowerCase() ?? null;
}

async function lockStateForRecord(
  record: ActiveLockRecord,
  raw: string,
): Promise<ExistingLockState> {
  if (record.hostname !== os.hostname()) return { kind: 'live', record, raw };
  if (process.platform === 'linux') {
    // Reclaim only inside the same local identity domain. The boot ID and
    // PID namespace must both be recorded and match this reader: a record
    // without them, or from another boot or namespace, may belong to a live
    // writer sharing this filesystem (same-hostname machines, mounted homes,
    // sibling containers), so it is fenced rather than reclaimed.
    const localBootId = readLocalBootId()?.toLowerCase() ?? null;
    const localNamespaceId = readPidNamespaceId();
    if (
      localBootId === null ||
      localNamespaceId === null ||
      parseLinuxProcessStartBootId(record.process_start_identity) !==
        localBootId ||
      record.pid_namespace_id === undefined ||
      record.pid_namespace_id !== localNamespaceId
    ) {
      return { kind: 'live', record, raw };
    }
  }
  if (!isProcessAlive(record.pid)) return { kind: 'stale', record, raw };
  if (!record.process_start_identity) return { kind: 'live', record, raw };
  const currentStartIdentity = await readProcessStartIdentity(record.pid);
  return currentStartIdentity !== null &&
    currentStartIdentity !== record.process_start_identity
    ? { kind: 'stale', record, raw }
    : { kind: 'live', record, raw };
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function transcriptFingerprint(stat: Stats): TranscriptFingerprint {
  return {
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    nlink: stat.nlink,
    birthtimeMs: stat.birthtimeMs,
    ctimeMs: stat.ctimeMs,
    mtimeMs: stat.mtimeMs,
  };
}

function assertVerifiableTranscriptIdentity(
  fingerprint: Pick<TranscriptFingerprint, 'ino'>,
): void {
  if (!hasVerifiableInode(fingerprint.ino)) {
    throw new SessionTranscriptIdentityUnavailableError();
  }
}

/**
 * Fail acquisition on a filesystem that cannot produce a verifiable inode
 * identity for the transcript.
 *
 * A transcript that already exists is probed directly, because every path
 * into it runs through {@link transcriptStateFromStat}. A brand-new session
 * has no file to stat yet, so without this the *first* `appendJsonLine` is
 * what discovers `ino === 0`: the session looks like it started normally and
 * then stops being recorded part-way through a turn.
 *
 * The nearest existing ancestor directory stands in for the not-yet-created
 * transcript. `ino` comes from the same filesystem driver for files and
 * directories, so a volume that cannot number one cannot number the other.
 * If nothing can be stat'd, the probe declines rather than failing a session
 * on a guess, and the first append keeps its own check.
 */
async function assertTranscriptFilesystemProvidesIdentity(
  transcriptPath: string,
): Promise<void> {
  let dir = path.dirname(transcriptPath);
  for (;;) {
    try {
      const stat = await fs.stat(dir);
      assertVerifiableTranscriptIdentity({ ino: stat.ino });
      return;
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return;
      const parent = path.dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  }
}

function sameFileIdentity(
  left: TranscriptFingerprint,
  right: TranscriptFingerprint,
): boolean {
  return (
    left.ino !== 0 &&
    right.ino !== 0 &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function sameFileSecurityMetadata(
  left: TranscriptFingerprint,
  right: TranscriptFingerprint,
): boolean {
  return (
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.nlink === right.nlink
  );
}

function sameHardTranscriptState(
  left: TranscriptState,
  right: TranscriptState,
): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return (
    left.byteLength === right.byteLength &&
    sameFileIdentity(left.fingerprint, right.fingerprint) &&
    sameFileSecurityMetadata(left.fingerprint, right.fingerprint)
  );
}

function sameTranscriptState(
  left: TranscriptState,
  right: TranscriptState,
): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return (
    sameHardTranscriptState(left, right) &&
    left.fingerprint.birthtimeMs === right.fingerprint.birthtimeMs &&
    left.fingerprint.ctimeMs === right.fingerprint.ctimeMs &&
    left.fingerprint.mtimeMs === right.fingerprint.mtimeMs
  );
}

function transcriptStateFromStat(
  stat: Stats,
): Extract<TranscriptState, { exists: true }> {
  const fingerprint = transcriptFingerprint(stat);
  assertVerifiableTranscriptIdentity(fingerprint);
  return {
    exists: true,
    byteLength: stat.size,
    fingerprint,
  };
}

function transcriptStateChangedFields(
  left: TranscriptState,
  right: TranscriptState,
): string[] {
  if (left.exists !== right.exists) return ['exists'];
  if (!left.exists || !right.exists) return [];
  const fields: string[] = [];
  if (left.byteLength !== right.byteLength) fields.push('byteLength');
  const fingerprintFields = [
    'dev',
    'ino',
    'mode',
    'uid',
    'gid',
    'nlink',
    'birthtimeMs',
    'ctimeMs',
    'mtimeMs',
  ] as const;
  for (const field of fingerprintFields) {
    if (left.fingerprint[field] !== right.fingerprint[field]) {
      fields.push(field);
    }
  }
  return fields;
}

function transcriptHashesEqual(left: Hash, right: Hash): boolean {
  return left.copy().digest().equals(right.copy().digest());
}

async function assertTranscriptPathMissing(filePath: string): Promise<void> {
  try {
    await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new SessionWriterUnavailableError({
    cause: new Error('Session transcript path is not a regular file'),
  });
}

async function getOpenTranscriptState(
  filePath: string,
  handle: fs.FileHandle,
  invalidPathIsChange: boolean,
): Promise<Extract<TranscriptState, { exists: true }>> {
  let handleStat: Stats;
  try {
    handleStat = await handle.stat();
  } catch (error) {
    if (
      invalidPathIsChange &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new SessionTranscriptChangedError();
    }
    throw error;
  }
  if (!handleStat.isFile()) {
    if (invalidPathIsChange) throw new SessionTranscriptChangedError();
    throw new SessionWriterUnavailableError();
  }
  if (handleStat.size > 0) {
    const lastByte = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(
      lastByte,
      0,
      1,
      handleStat.size - 1,
    );
    if (bytesRead !== 1 || lastByte[0] !== 0x0a) {
      throw new SessionTranscriptChangedError();
    }
  }
  let pathStat: Stats;
  try {
    pathStat = await fs.lstat(filePath);
  } catch (error) {
    if (
      invalidPathIsChange &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new SessionTranscriptChangedError();
    }
    throw error;
  }
  if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
    if (invalidPathIsChange) throw new SessionTranscriptChangedError();
    throw new SessionWriterUnavailableError();
  }
  const handleState = transcriptStateFromStat(handleStat);
  const pathState = transcriptStateFromStat(pathStat);
  if (!sameHardTranscriptState(handleState, pathState)) {
    throw new SessionTranscriptChangedError();
  }
  return pathState;
}

async function inspectTranscriptPath(
  filePath: string,
  invalidPathIsChange: boolean,
): Promise<TranscriptState> {
  let stat: Stats;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, byteLength: 0 };
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    if (invalidPathIsChange) throw new SessionTranscriptChangedError();
    throw new SessionWriterUnavailableError();
  }
  return transcriptStateFromStat(stat);
}

async function openTranscriptForRead(
  filePath: string,
  expectedState: TranscriptState | undefined,
): Promise<fs.FileHandle | undefined> {
  const pathState = await inspectTranscriptPath(
    filePath,
    expectedState !== undefined,
  );
  if (expectedState && !sameHardTranscriptState(pathState, expectedState)) {
    throw new SessionTranscriptChangedError();
  }
  if (!pathState.exists) return undefined;

  try {
    return await fs.open(filePath, TRANSCRIPT_READ_FLAGS);
  } catch (error) {
    if (expectedState !== undefined) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        throw new SessionTranscriptChangedError();
      }
      const currentState = await inspectTranscriptPath(filePath, true);
      if (!sameHardTranscriptState(currentState, expectedState)) {
        throw new SessionTranscriptChangedError();
      }
    }
    throw error;
  }
}

async function openTranscriptForAppend(
  filePath: string,
  expectedState: TranscriptState,
): Promise<fs.FileHandle> {
  const pathState = await inspectTranscriptPath(filePath, true);
  if (!sameHardTranscriptState(pathState, expectedState)) {
    throw new SessionTranscriptChangedError();
  }

  try {
    const flags = expectedState.exists
      ? TRANSCRIPT_APPEND_FLAGS
      : TRANSCRIPT_APPEND_FLAGS | nodeConstants.O_CREAT | nodeConstants.O_EXCL;
    return await fs.open(filePath, flags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOENT' || code === 'ELOOP') {
      throw new SessionTranscriptChangedError();
    }
    const currentState = await inspectTranscriptPath(filePath, true);
    if (!sameHardTranscriptState(currentState, expectedState)) {
      throw new SessionTranscriptChangedError();
    }
    throw error;
  }
}

async function getTranscriptState(
  filePath: string,
  expectedState: TranscriptState | undefined,
): Promise<TranscriptState> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await openTranscriptForRead(filePath, expectedState);
    if (!handle) return { exists: false, byteLength: 0 };
    return await getOpenTranscriptState(
      filePath,
      handle,
      expectedState !== undefined,
    );
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function captureOpenTranscriptSnapshot(
  filePath: string,
  handle: fs.FileHandle,
  expectedState: TranscriptState | undefined,
  shouldAbort: () => boolean,
): Promise<TranscriptSnapshot> {
  let buffer: Buffer | undefined;
  for (let attempt = 1; attempt <= TRANSCRIPT_SNAPSHOT_ATTEMPTS; attempt++) {
    if (shouldAbort()) throw new SessionWriterLostError();
    const beforeState = await getOpenTranscriptState(
      filePath,
      handle,
      expectedState !== undefined,
    );
    if (expectedState && !sameHardTranscriptState(beforeState, expectedState)) {
      throw new SessionTranscriptChangedError();
    }

    const bufferBytes = Math.min(
      TRANSCRIPT_HASH_BUFFER_BYTES,
      beforeState.byteLength,
    );
    if (!buffer || buffer.byteLength < bufferBytes) {
      buffer = Buffer.allocUnsafe(bufferBytes);
    }
    const hasher = createHash('sha256');
    let position = 0;
    while (position < beforeState.byteLength) {
      if (shouldAbort()) throw new SessionWriterLostError();
      const length = Math.min(
        buffer.byteLength,
        beforeState.byteLength - position,
      );
      if (length === 0) throw new SessionWriterUnavailableError();
      let chunkBytesRead = 0;
      while (chunkBytesRead < length) {
        if (shouldAbort()) throw new SessionWriterLostError();
        const { bytesRead } = await handle.read(
          buffer,
          chunkBytesRead,
          length - chunkBytesRead,
          position + chunkBytesRead,
        );
        if (bytesRead === 0) throw new SessionTranscriptChangedError();
        chunkBytesRead += bytesRead;
      }
      hasher.update(buffer.subarray(0, chunkBytesRead));
      position += chunkBytesRead;
    }

    if (shouldAbort()) throw new SessionWriterLostError();
    const afterState = await getOpenTranscriptState(
      filePath,
      handle,
      expectedState !== undefined,
    );
    if (!sameHardTranscriptState(beforeState, afterState)) {
      throw new SessionTranscriptChangedError();
    }
    if (sameTranscriptState(beforeState, afterState)) {
      return { state: afterState, hasher, attempts: attempt };
    }
    debugLogger.debug(
      `Session transcript snapshot retry attempt=${attempt} ` +
        `changedFields=${transcriptStateChangedFields(beforeState, afterState).join(',')}`,
    );
  }
  throw new SessionWriterUnavailableError({
    cause: new Error('Session transcript metadata did not stabilize'),
  });
}

async function captureTranscriptSnapshot(
  filePath: string,
  expectedState: TranscriptState | undefined,
  shouldAbort: () => boolean,
): Promise<TranscriptSnapshot> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await openTranscriptForRead(filePath, expectedState);
    if (!handle) {
      const missingState: TranscriptState = { exists: false, byteLength: 0 };
      if (
        expectedState &&
        !sameHardTranscriptState(missingState, expectedState)
      ) {
        throw new SessionTranscriptChangedError();
      }
      return {
        state: missingState,
        hasher: createHash('sha256'),
        attempts: 1,
      };
    }
    return await captureOpenTranscriptSnapshot(
      filePath,
      handle,
      expectedState,
      shouldAbort,
    );
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  } finally {
    await handle?.close().catch(() => {});
  }
}

function getTranscriptRelativePath(
  runtimeBaseDir: string,
  transcriptPath: string,
): string {
  const relativePath = path.relative(runtimeBaseDir, transcriptPath);
  if (
    relativePath.length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    throw new SessionWriterUnavailableError({
      cause: new Error('Session transcript is outside the runtime base'),
    });
  }
  return relativePath.split(path.sep).join('/');
}

async function openTranscriptProof(
  filePath: string,
): Promise<OpenTranscriptProof> {
  let handle: fs.FileHandle | undefined;
  try {
    try {
      handle = await fs.open(filePath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await assertTranscriptPathMissing(filePath);
        return {
          state: { exists: false, byteLength: 0 },
          sha256: createHash('sha256').digest('hex'),
        };
      }
      throw error;
    }

    const [beforeStat, pathStat] = await Promise.all([
      handle.stat(),
      fs.lstat(filePath),
    ]);
    if (
      !beforeStat.isFile() ||
      !pathStat.isFile() ||
      pathStat.isSymbolicLink()
    ) {
      throw new SessionWriterUnavailableError();
    }
    const beforeState = transcriptStateFromStat(beforeStat);
    const beforePathFingerprint = transcriptFingerprint(pathStat);
    assertVerifiableTranscriptIdentity(beforePathFingerprint);
    if (!sameFileIdentity(beforeState.fingerprint, beforePathFingerprint)) {
      throw new SessionTranscriptChangedError();
    }
    if (beforeStat.size > 0) {
      const lastByte = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(
        lastByte,
        0,
        1,
        beforeStat.size - 1,
      );
      if (bytesRead !== 1 || lastByte[0] !== 0x0a) {
        throw new SessionTranscriptChangedError();
      }
    }

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < beforeStat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.byteLength, beforeStat.size - position),
        position,
      );
      if (bytesRead === 0) throw new SessionTranscriptChangedError();
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    const [afterStat, afterPathStat] = await Promise.all([
      handle.stat(),
      fs.lstat(filePath),
    ]);
    const afterState = transcriptStateFromStat(afterStat);
    const afterPathFingerprint = transcriptFingerprint(afterPathStat);
    assertVerifiableTranscriptIdentity(afterPathFingerprint);
    if (
      !sameTranscriptState(beforeState, afterState) ||
      !afterPathStat.isFile() ||
      afterPathStat.isSymbolicLink() ||
      !sameFileIdentity(afterState.fingerprint, afterPathFingerprint)
    ) {
      throw new SessionTranscriptChangedError();
    }

    const proof = {
      state: beforeState,
      sha256: hash.digest('hex'),
      handle,
    };
    handle = undefined;
    return proof;
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function validateOpenTranscriptProof(
  filePath: string,
  proof: OpenTranscriptProof,
): Promise<void> {
  if (!proof.state.exists) {
    const current = await getTranscriptState(filePath, undefined);
    if (!sameTranscriptState(current, proof.state)) {
      throw new SessionTranscriptChangedError();
    }
    return;
  }
  const handle = proof.handle;
  if (!handle) throw new SessionWriterUnavailableError();
  try {
    const [handleStat, pathStat] = await Promise.all([
      handle.stat(),
      fs.lstat(filePath),
    ]);
    if (
      !handleStat.isFile() ||
      !pathStat.isFile() ||
      pathStat.isSymbolicLink()
    ) {
      throw new SessionWriterUnavailableError();
    }
    const current = transcriptStateFromStat(handleStat);
    const pathFingerprint = transcriptFingerprint(pathStat);
    assertVerifiableTranscriptIdentity(pathFingerprint);
    if (
      !sameTranscriptState(current, proof.state) ||
      !sameFileIdentity(current.fingerprint, pathFingerprint)
    ) {
      throw new SessionTranscriptChangedError();
    }
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionTranscriptChangedError();
    }
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function closeTranscriptProof(proof: OpenTranscriptProof): Promise<void> {
  await proof.handle?.close().catch(() => {});
}

function assertSealedProofMatches(
  sealed: SealedLockRecord,
  relativePath: string,
  proof: OpenTranscriptProof,
): void {
  const transcript = sealed.transcript;
  if (
    transcript.relative_path !== relativePath ||
    transcript.exists !== proof.state.exists ||
    transcript.byte_length !== proof.state.byteLength ||
    transcript.sha256 !== proof.sha256
  ) {
    throw new SessionTranscriptChangedError();
  }
}

const LINK_FALLBACK_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOSYS',
  'EOPNOTSUPP',
]);

async function publishLockFileExclusively(
  sourcePath: string,
  lockPath: string,
  sourceRaw?: string,
): Promise<void> {
  try {
    await fs.link(sourcePath, lockPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !LINK_FALLBACK_ERROR_CODES.has(code)) {
      throw error;
    }
  }

  // Some environments (e.g. Android/Termux SELinux or filesystems without
  // hard-link support) deny link(2) while allowing atomic O_CREAT|O_EXCL.
  const raw = sourceRaw ?? (await fs.readFile(sourcePath, 'utf8'));
  let handle: fs.FileHandle | undefined;
  let created = false;
  try {
    handle = await fs.open(lockPath, 'wx', 0o600);
    created = true;
    await handle.writeFile(raw, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (fallbackError) {
    await handle?.close().catch(() => {});
    if (created) {
      await fs.unlink(lockPath).catch(() => {});
    }
    throw fallbackError;
  }
}

async function restoreMovedLock(
  movedPath: string,
  lockPath: string,
): Promise<void> {
  try {
    await publishLockFileExclusively(movedPath, lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      await fs.unlink(movedPath).catch(() => {});
      return;
    }
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
  await fs.unlink(movedPath).catch(() => {});
}

async function syncSnapshotLockDirectory(
  lockPath: string,
  raw: string,
): Promise<void> {
  const record = parseLockRecord(raw);
  if (!record || !isManagedLockRecord(record) || record.format_version < 2)
    return;
  const directory = await openDurableLockDirectory(path.dirname(lockPath));
  try {
    await syncDurableLockDirectory(directory);
  } finally {
    await directory.handle.close();
  }
}

async function installLockRecord(
  lockPath: string,
  record: SessionWriterLockRecord,
): Promise<boolean> {
  const temporaryPath = `${lockPath}.${record.owner_id}.tmp`;
  let handle: fs.FileHandle | undefined;
  try {
    const recordRaw = JSON.stringify(record);
    handle = await fs.open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(recordRaw, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await publishLockFileExclusively(temporaryPath, lockPath, recordRaw);
      await syncSnapshotLockDirectory(lockPath, recordRaw);
      return true;
    } catch (error) {
      const { state } = await inspectExactRecord(lockPath, recordRaw);
      if (state === 'exact') {
        await syncSnapshotLockDirectory(lockPath, recordRaw);
        return true;
      }
      if (
        state === 'other' ||
        (error as NodeJS.ErrnoException).code === 'EEXIST'
      ) {
        return false;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  } finally {
    await handle?.close().catch(() => {});
    await fs.unlink(temporaryPath).catch(() => {});
  }
}

async function acquireReclaimGuard(
  lockPath: string,
  staleOwnerId: string,
  record: ActiveLockRecord,
  inspect: (
    lockPath: string,
    expectedSessionId: string,
  ) => Promise<ExistingLockState>,
): Promise<string> {
  const basePath = `${lockPath}.reclaim.${encodeURIComponent(staleOwnerId)}`;
  let guardPath = basePath;
  for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
    if (await installLockRecord(guardPath, record)) return guardPath;
    const state = await inspect(guardPath, record.session_id);
    if (state.kind === 'missing') continue;
    if (
      state.kind === 'live' ||
      state.kind === 'sealed' ||
      state.kind === 'malformed'
    ) {
      throw new SessionWriterUnavailableError();
    }
    guardPath = `${basePath}.${encodeURIComponent(state.record.owner_id)}`;
  }
  throw new SessionWriterUnavailableError();
}

async function removeOwnedLock(
  lockPath: string,
  ownerId: string,
): Promise<void> {
  const record = parseLockRecord(await fs.readFile(lockPath, 'utf8'));
  if (!record || !isActiveLockRecord(record) || record.owner_id !== ownerId) {
    throw new SessionWriterLostError();
  }
  await fs.unlink(lockPath);
}

async function pathPresent(candidatePath: string): Promise<boolean> {
  try {
    await fs.lstat(candidatePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function assertPathMissing(candidatePath: string): Promise<void> {
  if (!(await pathPresent(candidatePath))) return;
  throw new SessionWriterUnavailableError({
    cause: new Error('Session writer transition claim already exists'),
  });
}

async function removeExactRecord(
  candidatePath: string,
  expectedRaw: string,
): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(candidatePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (raw !== expectedRaw) throw new SessionWriterLostError();
  try {
    await fs.unlink(candidatePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

type ExactRecordState = 'exact' | 'missing' | 'other' | 'unknown';

interface RecordInspection<State extends string> {
  state: State;
  cause?: Error;
}

async function inspectExactRecord(
  candidatePath: string,
  expectedRaw: string,
): Promise<RecordInspection<ExactRecordState>> {
  try {
    const stat = await fs.lstat(candidatePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { state: 'other' };
    const raw = await fs.readFile(candidatePath, 'utf8');
    return { state: raw === expectedRaw ? 'exact' : 'other' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing' };
    }
    return {
      state: 'unknown',
      cause: error instanceof Error ? error : undefined,
    };
  }
}

async function removeTransitionClaimAfterFailure(
  lockPath: string,
  expectedPrimaryRaw: string,
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  const { state: primaryState } = await inspectExactRecord(
    lockPath,
    expectedPrimaryRaw,
  );
  if (primaryState !== 'exact') {
    throw new SessionWriterUnavailableError({
      cause: new Error(
        'Session writer primary was not restored; transition claim retained',
      ),
    });
  }
  await removeExactRecord(claimPath, claimRaw);
}

async function releaseTransitionClaim(
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(claimPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (raw !== claimRaw) return;
  try {
    await fs.unlink(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    const { state } = await inspectExactRecord(claimPath, claimRaw);
    if (state === 'missing' || state === 'other') return;
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

type ClaimedPrimaryState =
  | 'source'
  | 'candidate'
  | 'missing'
  | 'other'
  | 'unknown';

async function inspectClaimedPrimary(
  lockPath: string,
  sourceRaw: string,
  sessionId: string,
): Promise<RecordInspection<ClaimedPrimaryState>> {
  try {
    const stat = await fs.lstat(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { state: 'other' };
    const raw = await fs.readFile(lockPath, 'utf8');
    if (raw === sourceRaw) return { state: 'source' };
    const record = parseLockRecord(raw);
    return {
      state:
        record?.schema_version === LOCK_SCHEMA_VERSION &&
        record.state === 'active' &&
        record.session_id === sessionId
          ? 'candidate'
          : 'other',
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing' };
    }
    return {
      state: 'unknown',
      cause: error instanceof Error ? error : undefined,
    };
  }
}

async function assertExactTransitionClaim(
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  const { state: claimState } = await inspectExactRecord(claimPath, claimRaw);
  if (claimState !== 'exact') {
    throw new SessionWriterUnavailableError({
      cause: new Error('Session writer transition claim ownership was lost'),
    });
  }
}

async function waitForClaimedPrimaryCandidate(attempt: number): Promise<void> {
  if (attempt >= CLAIMED_PRIMARY_WAIT_ATTEMPTS) {
    throw new SessionWriterUnavailableError({
      cause: new Error(
        'Session writer primary candidate did not release the claimed path',
      ),
    });
  }
  await delay(MALFORMED_RETRY_DELAY_MS);
}

async function linkClaimedPrimary(
  lockPath: string,
  sourcePath: string,
  sourceRaw: string,
  sessionId: string,
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  let candidateWaitAttempts = 0;
  for (;;) {
    await assertExactTransitionClaim(claimPath, claimRaw);
    try {
      await publishLockFileExclusively(sourcePath, lockPath, sourceRaw);
      await syncSnapshotLockDirectory(lockPath, sourceRaw);
      return;
    } catch (error) {
      const { state } = await inspectClaimedPrimary(
        lockPath,
        sourceRaw,
        sessionId,
      );
      if (state === 'source') {
        await syncSnapshotLockDirectory(lockPath, sourceRaw);
        return;
      }
      if (state === 'candidate') {
        // A schema-v2 acquirer can pass its first claim check immediately
        // before this transition creates the claim. It must remove its primary
        // candidate after the second check, so keep the predecessor and wait.
        await waitForClaimedPrimaryCandidate(++candidateWaitAttempts);
        continue;
      }
      if (state === 'other') throw new SessionWriterLostError();
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }
  }
}

async function removeClaimedPrimary(
  lockPath: string,
  sourceRaw: string,
  sessionId: string,
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  let candidateWaitAttempts = 0;
  for (;;) {
    await assertExactTransitionClaim(claimPath, claimRaw);
    const { state, cause } = await inspectClaimedPrimary(
      lockPath,
      sourceRaw,
      sessionId,
    );
    if (state === 'missing') return;
    if (state === 'candidate') {
      await waitForClaimedPrimaryCandidate(++candidateWaitAttempts);
      continue;
    }
    if (state === 'other') throw new SessionWriterLostError();
    if (state === 'unknown') {
      throw new SessionWriterUnavailableError({ cause });
    }
    try {
      await fs.unlink(lockPath);
      return;
    } catch (error) {
      const { state: afterState } = await inspectClaimedPrimary(
        lockPath,
        sourceRaw,
        sessionId,
      );
      if (afterState === 'missing') return;
      if (afterState === 'candidate') {
        await waitForClaimedPrimaryCandidate(++candidateWaitAttempts);
        continue;
      }
      if (afterState === 'other') throw new SessionWriterLostError();
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }
  }
}

async function transitionExactPrimary(
  lockPath: string,
  expectedRaw: string,
  replacementPath: string,
  replacementRaw: string,
  retiredPath: string,
  sessionId: string,
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  try {
    await fs.rename(lockPath, retiredPath);
  } catch (error) {
    const [primaryExpected, retired] = await Promise.all([
      inspectExactRecord(lockPath, expectedRaw),
      inspectExactRecord(retiredPath, expectedRaw),
    ]);
    if (primaryExpected.state === 'exact' && retired.state === 'missing') {
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }
    if (retired.state !== 'exact') {
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }
  }
  try {
    await linkClaimedPrimary(
      lockPath,
      replacementPath,
      replacementRaw,
      sessionId,
      claimPath,
      claimRaw,
    );
  } catch (error) {
    try {
      await linkClaimedPrimary(
        lockPath,
        retiredPath,
        expectedRaw,
        sessionId,
        claimPath,
        claimRaw,
      );
      await removeExactRecord(retiredPath, expectedRaw);
    } catch (restoreError) {
      throw new SessionWriterUnavailableError({
        cause: new AggregateError(
          [error, restoreError],
          'Session writer primary transition could not be restored',
        ),
      });
    }
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function rollbackExactTransition(
  lockPath: string,
  replacementRaw: string,
  retiredPath: string,
  expectedRaw: string,
  sessionId: string,
  claimPath: string,
  claimRaw: string,
): Promise<void> {
  await removeClaimedPrimary(
    lockPath,
    replacementRaw,
    sessionId,
    claimPath,
    claimRaw,
  );
  const retired = await inspectExactRecord(retiredPath, expectedRaw);
  if (retired.state !== 'exact') {
    throw retired.state === 'other'
      ? new SessionWriterLostError()
      : new SessionWriterUnavailableError({ cause: retired.cause });
  }
  try {
    await linkClaimedPrimary(
      lockPath,
      retiredPath,
      expectedRaw,
      sessionId,
      claimPath,
      claimRaw,
    );
    await removeExactRecord(retiredPath, expectedRaw);
  } catch (error) {
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
}

export function getSessionWriterLockPath(
  runtimeBaseDir: string,
  sessionId: string,
): string {
  return path.join(
    runtimeBaseDir,
    'tmp',
    'session-writer-locks',
    `${encodeURIComponent(sessionId)}.lock`,
  );
}

/** A presence check only. Ownership and proof verification still require acquire(). */
export async function hasSessionWriterFence(
  runtimeBaseDir: string,
  sessionId: string,
): Promise<boolean> {
  const primary = getSessionWriterLockPath(runtimeBaseDir, sessionId);
  return (await pathPresent(primary)) || pathPresent(`${primary}.claim`);
}

export async function inspectLegacyDeletionSeal(
  raw: string,
  sessionId: string,
  runtimeBaseDir: string,
  transcriptPath: string,
): Promise<SealedTranscriptProof> {
  const record = parseLockRecord(raw);
  if (
    record?.schema_version !== LOCK_SCHEMA_VERSION ||
    record.state !== 'sealed' ||
    record.process_kind !== 'acp' ||
    record.session_id !== sessionId ||
    !record.transcript.exists ||
    record.transcript.relative_path !==
      getTranscriptRelativePath(runtimeBaseDir, transcriptPath) ||
    (await lockStateForRecord({ ...record, state: 'active' }, raw)).kind !==
      'stale'
  )
    throw new SessionWriterConflictError();
  return record.transcript;
}

export class SessionWriterLease {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  private expectedTranscriptState: TranscriptState | undefined;
  private expectedTranscriptHasher: Hash | undefined;
  private released = false;
  private releaseDurabilityPending = false;
  private releaseDirectory: DurableLockDirectory | undefined;
  private releaseRetryable = true;
  private terminalOperation: 'release' | 'seal' | undefined;
  private terminalPromise: Promise<void> | undefined;
  private operationTail: Promise<void> = Promise.resolve();
  private readonly lockRecordRaw: string;
  private lockFileIdentity: { dev: bigint; ino: bigint } | undefined;
  private readonly retiredPath: string;
  private readonly claimPath: string;
  private readonly managedFormatVersion: number | undefined;
  private takenOverCommitProof: SessionWriterCommitProof | undefined;
  private replacementFailure: Error | undefined;

  private constructor(
    private readonly lockPath: string,
    lockRecord: ActiveLockRecord,
    options: AcquireSessionWriterLeaseOptions,
  ) {
    this.ownerId = lockRecord.owner_id;
    this.sessionId = options.sessionId;
    this.runtimeBaseDir = options.runtimeBaseDir;
    this.transcriptPath = options.transcriptPath;
    this.managedFormatVersion = isManagedLockRecord(lockRecord)
      ? lockRecord.format_version
      : undefined;
    this.lockRecordRaw = JSON.stringify(lockRecord);
    this.retiredPath = `${lockPath}.released.${encodeURIComponent(this.ownerId)}`;
    this.claimPath = `${lockPath}.claim`;
  }

  get transcriptExistedAtAcquire(): boolean {
    if (!this.expectedTranscriptState) {
      throw new SessionWriterUnavailableError();
    }
    return this.expectedTranscriptState.exists;
  }

  /**
   * The commit proof a sealed Managed lock carried when this lease took it
   * over. The accepting authority verifies its scanned log against this before
   * advancing the session; absent when the lease did not take over a Managed
   * seal.
   */
  get managedJournalFormatVersion(): number | undefined {
    return this.managedFormatVersion;
  }

  get takeoverCommitProof(): SessionWriterCommitProof | undefined {
    return this.takenOverCommitProof;
  }

  static async acquire(
    options: AcquireSessionWriterLeaseOptions,
  ): Promise<SessionWriterLease> {
    try {
      return await SessionWriterLease.acquireInternal(options);
    } catch (error) {
      const lockPath = getSessionWriterLockPath(
        path.resolve(options.runtimeBaseDir),
        options.sessionId,
      );
      const errorKind =
        error instanceof SessionWriterError ? error.errorKind : 'unknown';
      debugLogger.debug(
        `Session writer lease acquisition failed stage=acquire errorKind=${errorKind} ` +
          `lockPath=${JSON.stringify(lockPath)} ` +
          `transcriptPath=${JSON.stringify(path.resolve(options.transcriptPath))} ` +
          `error=${describeDiagnosticError(error)}`,
      );
      if (
        error instanceof SessionWriterConflictError ||
        error instanceof SessionWriterUnavailableError
      ) {
        debugLogger.info(
          `Session writer fence blocks access; it does not prove that a writer is still alive. ` +
            `sessionId=${JSON.stringify(options.sessionId)} lockPath=${JSON.stringify(lockPath)} ` +
            `Close the owning session normally and retry. For residual locks, fence all writers including ACP children before recovery; see docs/users/conversations-recovery.md.`,
        );
      }
      throw error;
    }
  }

  static async acquireSealedManagedMaintenance(options: {
    runtimeBaseDir: string;
    sessionId: string;
    activeTranscriptPath: string;
    transcriptPath: string;
  }): Promise<SealedManagedMaintenanceLease> {
    const lockPath = getSessionWriterLockPath(
      options.runtimeBaseDir,
      options.sessionId,
    );
    const claimPath = `${lockPath}.claim`;
    await assertPathMissing(claimPath);
    const observed = await this.inspectExistingLock(
      lockPath,
      options.sessionId,
    );
    if (observed.kind !== 'sealed' || !isManagedLockRecord(observed.record)) {
      throw new SessionWriterUnavailableError();
    }
    if (
      observed.record.transcript.relative_path !==
      getTranscriptRelativePath(
        options.runtimeBaseDir,
        options.activeTranscriptPath,
      )
    ) {
      throw new SessionWriterUnavailableError();
    }
    const claimRecord = { ...observed.record, owner_id: randomUUID() };
    const claimRaw = JSON.stringify(claimRecord);
    if (!(await installLockRecord(claimPath, claimRecord))) {
      throw new SessionWriterUnavailableError();
    }
    try {
      const primaryIdentity = nodeFs.lstatSync(lockPath, { bigint: true });
      const claimIdentity = nodeFs.lstatSync(claimPath, { bigint: true });
      let released = false;
      let expectedTranscriptState: TranscriptState | undefined;
      const assertCleanupOwned = () => {
        if (released) throw new SessionWriterLostError();
        for (const [candidate, identity] of [
          [lockPath, primaryIdentity],
          [claimPath, claimIdentity],
        ] as const) {
          try {
            const current = nodeFs.lstatSync(candidate, { bigint: true });
            if (
              !current.isFile() ||
              current.isSymbolicLink() ||
              current.dev !== identity.dev ||
              current.ino !== identity.ino ||
              nodeFs.readFileSync(candidate, 'utf8') !==
                (candidate === lockPath ? observed.raw : claimRaw)
            ) {
              throw new SessionWriterLostError();
            }
          } catch (error) {
            if (error instanceof SessionWriterError) throw error;
            throw new SessionWriterUnavailableError({
              cause: error instanceof Error ? error : undefined,
            });
          }
        }
      };
      const assertOwnedAndUnchanged = async () => {
        assertCleanupOwned();
        const proof = await openTranscriptProof(options.transcriptPath);
        try {
          if (
            proof.state.exists !== observed.record.transcript.exists ||
            proof.state.byteLength !== observed.record.transcript.byte_length ||
            proof.sha256 !== observed.record.transcript.sha256 ||
            (expectedTranscriptState !== undefined &&
              !sameTranscriptState(proof.state, expectedTranscriptState))
          ) {
            throw new SessionTranscriptChangedError();
          }
          await validateOpenTranscriptProof(options.transcriptPath, proof);
          assertCleanupOwned();
          expectedTranscriptState ??= proof.state;
        } finally {
          await closeTranscriptProof(proof);
        }
      };
      await assertOwnedAndUnchanged();
      return {
        assertOwnedAndUnchanged,
        assertCleanupOwned,
        release: async () => {
          assertCleanupOwned();
          await removeExactRecord(claimPath, claimRaw);
          released = true;
        },
      };
    } catch (error) {
      await removeExactRecord(claimPath, claimRaw);
      throw error;
    }
  }

  private static async acquireInternal(
    options: AcquireSessionWriterLeaseOptions,
  ): Promise<SessionWriterLease> {
    const normalizedOptions = {
      ...options,
      runtimeBaseDir: path.resolve(options.runtimeBaseDir),
      transcriptPath: path.resolve(options.transcriptPath),
    };
    const lockPath = getSessionWriterLockPath(
      normalizedOptions.runtimeBaseDir,
      normalizedOptions.sessionId,
    );
    const lockDir = path.dirname(lockPath);
    try {
      await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
      const lockDirStat = await fs.lstat(lockDir);
      if (!lockDirStat.isDirectory() || lockDirStat.isSymbolicLink()) {
        throw new SessionWriterUnavailableError({
          cause: new Error(
            'Session writer lock directory is not a regular directory',
          ),
        });
      }
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }

    const processStartIdentity = await readProcessStartIdentity(process.pid);
    const pidNamespaceId = readPidNamespaceId();
    const lockSchema = normalizedOptions.lockSchema;
    if (
      lockSchema !== undefined &&
      (!isManagedFormatVersion(lockSchema.formatVersion) ||
        (lockSchema.resumeFormatVersion !== undefined &&
          (!isManagedFormatVersion(lockSchema.resumeFormatVersion) ||
            lockSchema.resumeFormatVersion < lockSchema.formatVersion)))
    ) {
      throw new SessionWriterUnavailableError({
        cause: new Error(
          `Managed lock schema formatVersion ${lockSchema.formatVersion} is not a supported log format`,
        ),
      });
    }
    let lockRecord: ActiveLockRecord = {
      ...(lockSchema === undefined
        ? { schema_version: LOCK_SCHEMA_VERSION }
        : {
            schema_version: MANAGED_LOCK_SCHEMA_VERSION,
            format_version: lockSchema.formatVersion,
          }),
      state: 'active',
      session_id: normalizedOptions.sessionId,
      owner_id: randomUUID(),
      pid: process.pid,
      ...(processStartIdentity
        ? { process_start_identity: processStartIdentity }
        : {}),
      ...(pidNamespaceId !== null ? { pid_namespace_id: pidNamespaceId } : {}),
      hostname: os.hostname(),
      process_kind: normalizedOptions.processKind ?? 'unknown',
      acquired_at: new Date().toISOString(),
      qwen_version: normalizedOptions.qwenVersion ?? null,
    };
    const claimPath = `${lockPath}.claim`;

    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
      await assertPathMissing(claimPath);
      if (await installLockRecord(lockPath, lockRecord)) {
        try {
          await assertPathMissing(claimPath);
        } catch (error) {
          await removeOwnedLock(lockPath, lockRecord.owner_id).catch(() => {});
          throw error;
        }
        return SessionWriterLease.finishAcquisition(
          lockPath,
          lockRecord,
          normalizedOptions,
        );
      }

      const state = await SessionWriterLease.inspectExistingLock(
        lockPath,
        normalizedOptions.sessionId,
      );
      if (state.kind === 'missing') continue;
      if (state.kind === 'live') throw new SessionWriterConflictError();
      if (state.kind === 'malformed') {
        throw new SessionWriterUnavailableError({
          cause: new Error('Existing session writer lock is malformed'),
        });
      }
      if (state.kind === 'sealed') {
        if (normalizedOptions.takeoverPolicy !== 'certified') {
          throw new SessionWriterConflictError();
        }
        const resumeFormat = lockSchema?.resumeFormatVersion;
        if (
          resumeFormat !== undefined &&
          isManagedLockRecord(state.record) &&
          isManagedLockRecord(lockRecord)
        ) {
          lockRecord = { ...lockRecord, format_version: resumeFormat };
        }
        return SessionWriterLease.takeOverSealed(lockPath, state, lockRecord, {
          ...normalizedOptions,
          ...(resumeFormat === undefined
            ? {}
            : {
                lockSchema: { schemaVersion: 3, formatVersion: resumeFormat },
              }),
        });
      }
      if (
        isManagedLockRecord(state.record) &&
        isManagedLockRecord(lockRecord) &&
        lockSchema?.resumeFormatVersion !== undefined &&
        state.record.format_version <= lockSchema.resumeFormatVersion
      ) {
        const formatVersion = Math.max(
          lockRecord.format_version,
          state.record.format_version,
        );
        lockRecord = { ...lockRecord, format_version: formatVersion };
        normalizedOptions.lockSchema = { schemaVersion: 3, formatVersion };
      }
      // A Managed lock may only be continued by a writer that speaks its
      // schema: reclaiming or taking it over with a baseline writer would
      // silently downgrade the record and drop the sealed commit proof.
      if (
        isManagedLockRecord(state.record) &&
        normalizedOptions.lockSchema === undefined
      ) {
        throw new SessionWriterUnavailableError({
          cause: new Error(
            'Session writer lock uses a schema this acquire cannot continue',
          ),
        });
      }
      // The format barrier is two-directional here as it is for a sealed
      // takeover: reclaiming a stale active lock from a newer format would
      // rewrite the durable record at this binary's lower format and append
      // records the newer binary's reader then refuses.
      if (
        isManagedLockRecord(state.record) &&
        normalizedOptions.lockSchema !== undefined &&
        normalizedOptions.lockSchema.formatVersion < state.record.format_version
      ) {
        throw new SessionWriterUnavailableError({
          cause: new Error(
            `Stale session writer lock format ${state.record.format_version} is newer than this binary's format ${normalizedOptions.lockSchema.formatVersion}`,
          ),
        });
      }
      if (normalizedOptions.reclaimPolicy === 'never') {
        throw new SessionWriterConflictError();
      }

      const staleOwnerId = state.record.owner_id;
      const reclaimPath = await acquireReclaimGuard(
        lockPath,
        staleOwnerId,
        lockRecord,
        (candidatePath, sessionId) =>
          SessionWriterLease.inspectExistingLock(candidatePath, sessionId),
      );
      let primaryInstalled = false;
      let staleMoved = false;
      const stalePath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
      if (isManagedLockRecord(lockRecord) && lockRecord.format_version >= 2) {
        const claimRaw = JSON.stringify(lockRecord);
        if (!(await installLockRecord(claimPath, lockRecord))) {
          throw new SessionWriterUnavailableError();
        }
        const current = await SessionWriterLease.inspectExistingLock(
          lockPath,
          normalizedOptions.sessionId,
        );
        if (current.kind !== 'stale' || current.raw !== state.raw) {
          throw new SessionWriterUnavailableError();
        }
        await transitionExactPrimary(
          lockPath,
          current.raw,
          claimPath,
          claimRaw,
          stalePath,
          normalizedOptions.sessionId,
          claimPath,
          claimRaw,
        );
        const lease = await SessionWriterLease.finishAcquisition(
          lockPath,
          lockRecord,
          normalizedOptions,
        );
        await releaseTransitionClaim(claimPath, claimRaw);
        await removeExactRecord(stalePath, current.raw).catch(() => undefined);
        await removeOwnedLock(reclaimPath, lockRecord.owner_id).catch(
          () => undefined,
        );
        return lease;
      }
      try {
        await assertPathMissing(claimPath);
        const currentState = await SessionWriterLease.inspectExistingLock(
          lockPath,
          normalizedOptions.sessionId,
        );
        if (
          currentState.kind !== 'stale' ||
          currentState.record.owner_id !== staleOwnerId
        ) {
          throw currentState.kind === 'live'
            ? new SessionWriterConflictError()
            : new SessionWriterUnavailableError();
        }
        await fs.rename(lockPath, stalePath);
        staleMoved = true;
        const movedState = await SessionWriterLease.inspectExistingLock(
          stalePath,
          normalizedOptions.sessionId,
        );
        if (
          movedState.kind !== 'stale' ||
          movedState.record.owner_id !== staleOwnerId
        ) {
          await restoreMovedLock(stalePath, lockPath);
          staleMoved = false;
          throw movedState.kind === 'live'
            ? new SessionWriterConflictError()
            : new SessionWriterUnavailableError();
        }
        await fs.unlink(stalePath);
        staleMoved = false;
        if (!(await installLockRecord(lockPath, lockRecord))) {
          throw new SessionWriterUnavailableError();
        }
        primaryInstalled = true;
        await assertPathMissing(claimPath);
        const finishingLease = SessionWriterLease.finishAcquisition(
          lockPath,
          lockRecord,
          normalizedOptions,
        );
        // finishAcquisition now owns exact-record cleanup for this primary lock.
        primaryInstalled = false;
        const lease = await finishingLease;
        await removeOwnedLock(reclaimPath, lockRecord.owner_id).catch(() => {});
        return lease;
      } catch (error) {
        if (staleMoved) {
          await restoreMovedLock(stalePath, lockPath).catch(() => {});
        }
        if (primaryInstalled) {
          await removeOwnedLock(lockPath, lockRecord.owner_id).catch(() => {});
        }
        await removeOwnedLock(reclaimPath, lockRecord.owner_id).catch(() => {});
        if (error instanceof SessionWriterError) throw error;
        throw new SessionWriterUnavailableError({
          cause: error instanceof Error ? error : undefined,
        });
      }
    }

    throw new SessionWriterUnavailableError();
  }

  private static async takeOverSealed(
    lockPath: string,
    observed: Extract<ExistingLockState, { kind: 'sealed' }>,
    lockRecord: ActiveLockRecord,
    options: AcquireSessionWriterLeaseOptions,
  ): Promise<SessionWriterLease> {
    // A sealed Managed lock carries the authority's commit proof; continuing
    // it with a baseline writer would drop that proof and downgrade the
    // record, so only a schema-3 acquirer may take it over.
    if (
      isManagedLockRecord(observed.record) &&
      options.lockSchema === undefined
    ) {
      throw new SessionWriterUnavailableError({
        cause: new Error(
          'Sealed session writer lock uses a schema this acquire cannot continue',
        ),
      });
    }
    // The barrier is two-directional: an older binary must not adopt a seal
    // from a newer format and downgrade the record (the newer binary would
    // then fail reading its own log and an aborted takeover deletes the
    // lock entirely). A newer acquirer continues an older seal fine.
    if (
      isManagedLockRecord(observed.record) &&
      options.lockSchema !== undefined &&
      options.lockSchema.formatVersion < observed.record.format_version
    ) {
      throw new SessionWriterUnavailableError({
        cause: new Error(
          `Sealed session writer lock format ${observed.record.format_version} is newer than this binary's format ${options.lockSchema.formatVersion}`,
        ),
      });
    }
    const relativePath = getTranscriptRelativePath(
      options.runtimeBaseDir,
      options.transcriptPath,
    );
    const proof = await openTranscriptProof(options.transcriptPath);
    const claimPath = `${lockPath}.claim`;
    const claimRaw = JSON.stringify(lockRecord);
    const retiredPath = `${lockPath}.sealed.${encodeURIComponent(
      observed.record.owner_id,
    )}.${encodeURIComponent(lockRecord.owner_id)}`;
    let claimAcquired = false;
    let transitionStarted = false;
    let transitionCommitted = false;
    try {
      assertSealedProofMatches(observed.record, relativePath, proof);
      await assertPathMissing(retiredPath);
      if (!(await installLockRecord(claimPath, lockRecord))) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Session writer transition claim already exists'),
        });
      }
      claimAcquired = true;
      const current = await SessionWriterLease.inspectExistingLock(
        lockPath,
        options.sessionId,
      );
      if (current.kind !== 'sealed' || current.raw !== observed.raw) {
        throw current.kind === 'live'
          ? new SessionWriterConflictError()
          : new SessionWriterUnavailableError();
      }
      await validateOpenTranscriptProof(options.transcriptPath, proof);
      assertSealedProofMatches(current.record, relativePath, proof);
      transitionStarted = true;
      await transitionExactPrimary(
        lockPath,
        observed.raw,
        claimPath,
        claimRaw,
        retiredPath,
        options.sessionId,
        claimPath,
        claimRaw,
      );
      transitionCommitted = true;
      await validateOpenTranscriptProof(options.transcriptPath, proof);
      const lease = await SessionWriterLease.finishAcquisition(
        lockPath,
        lockRecord,
        options,
        proof.state,
      );
      if (isManagedLockRecord(observed.record)) {
        lease.takenOverCommitProof = {
          last_commit_sequence: observed.record.last_commit_sequence,
          committed_prefix_hash: observed.record.committed_prefix_hash,
        };
      }
      await releaseTransitionClaim(claimPath, claimRaw);
      claimAcquired = false;
      await removeExactRecord(retiredPath, observed.raw).catch((error) => {
        debugLogger.debug(
          `Session writer sealed lock cleanup failed path=${JSON.stringify(retiredPath)} ` +
            `error=${describeDiagnosticError(error)}`,
        );
      });
      debugLogger.info(
        `Certified session writer handoff accepted sessionId=${JSON.stringify(options.sessionId)} ` +
          `previousHostname=${JSON.stringify(observed.record.hostname)} ` +
          `previousPid=${observed.record.pid} sealedAt=${observed.record.sealed_at}`,
      );
      return lease;
    } catch (error) {
      const cleanupFailures: unknown[] = [];
      const claimState = claimAcquired
        ? (await inspectExactRecord(claimPath, claimRaw)).state
        : 'missing';
      if (claimState === 'unknown') {
        cleanupFailures.push(
          new SessionWriterUnavailableError({
            cause: new Error(
              'Session writer transition claim ownership is unreadable',
            ),
          }),
        );
      }
      if (transitionCommitted && claimState === 'exact') {
        try {
          await rollbackExactTransition(
            lockPath,
            claimRaw,
            retiredPath,
            observed.raw,
            options.sessionId,
            claimPath,
            claimRaw,
          );
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      if (claimState === 'exact') {
        try {
          if (transitionStarted) {
            await removeTransitionClaimAfterFailure(
              lockPath,
              observed.raw,
              claimPath,
              claimRaw,
            );
          } else {
            await releaseTransitionClaim(claimPath, claimRaw);
          }
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      if (cleanupFailures.length > 0) {
        throw new SessionWriterUnavailableError({
          cause: new AggregateError(
            [error, ...cleanupFailures],
            'Certified session writer takeover cleanup failed',
          ),
        });
      }
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      await closeTranscriptProof(proof);
    }
  }

  private static async finishAcquisition(
    lockPath: string,
    lockRecord: ActiveLockRecord,
    options: AcquireSessionWriterLeaseOptions,
    requiredTranscriptState?: TranscriptState,
  ): Promise<SessionWriterLease> {
    const lease = new SessionWriterLease(lockPath, lockRecord, options);
    try {
      lease.lockFileIdentity = lease.readVerifiedLockIdentity();
      options.onOwnershipAcquired?.(lease);
      const snapshot = await captureTranscriptSnapshot(
        options.transcriptPath,
        undefined,
        () => lease.released,
      );
      if (!snapshot.state.exists) {
        await assertTranscriptFilesystemProvidesIdentity(
          options.transcriptPath,
        );
      }
      await lease.readOwnedLock();
      lease.expectedTranscriptState = snapshot.state;
      lease.expectedTranscriptHasher = snapshot.hasher;
      if (
        requiredTranscriptState &&
        !sameTranscriptState(
          lease.expectedTranscriptState,
          requiredTranscriptState,
        )
      ) {
        throw new SessionTranscriptChangedError();
      }
      return lease;
    } catch (error) {
      if ((lease.managedFormatVersion ?? 0) >= 2) throw error;
      let releaseError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt === 1) lease.releaseRetryable = false;
        try {
          await lease.release();
          releaseError = undefined;
          break;
        } catch (candidate) {
          releaseError = candidate;
          if (candidate instanceof SessionWriterLostError) break;
        }
      }
      if (releaseError !== undefined) {
        await lease.closeReleaseDirectory();
        throw new SessionWriterUnavailableError({
          cause: new AggregateError(
            [error, releaseError],
            'Session writer acquisition cleanup failed',
          ),
        });
      }
      throw error;
    }
  }

  private static async inspectExistingLock(
    lockPath: string,
    expectedSessionId: string,
  ): Promise<ExistingLockState> {
    for (let attempt = 0; attempt < MALFORMED_RETRY_COUNT; attempt++) {
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { kind: 'missing' };
        }
        throw new SessionWriterUnavailableError({
          cause: error instanceof Error ? error : undefined,
        });
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Session writer lock is not a regular file'),
        });
      }

      let raw: string;
      try {
        raw = await fs.readFile(lockPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { kind: 'missing' };
        }
        throw new SessionWriterUnavailableError({
          cause: error instanceof Error ? error : undefined,
        });
      }
      const record = parseLockRecord(raw);
      if (record) {
        if (record.session_id !== expectedSessionId) {
          throw new SessionWriterUnavailableError({
            cause: new Error('Session writer lock belongs to another session'),
          });
        }
        if (!isActiveLockRecord(record)) {
          return { kind: 'sealed', record, raw };
        }
        return lockStateForRecord(record, raw);
      }
      if (attempt + 1 < MALFORMED_RETRY_COUNT) {
        await delay(MALFORMED_RETRY_DELAY_MS);
      }
    }
    return { kind: 'malformed' };
  }

  private async readOwnedLock(): Promise<ActiveLockRecord> {
    if (this.released) throw new SessionWriterLostError();
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(this.lockPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new SessionWriterLostError();
      }
      throw new SessionWriterUnavailableError();
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (this.lockFileIdentity !== undefined &&
        (stat.dev !== this.lockFileIdentity.dev ||
          stat.ino !== this.lockFileIdentity.ino))
    ) {
      throw new SessionWriterLostError();
    }
    let raw: string;
    try {
      raw = await fs.readFile(this.lockPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new SessionWriterLostError();
      }
      throw new SessionWriterUnavailableError();
    }
    const record = parseLockRecord(raw);
    if (
      !record ||
      !isActiveLockRecord(record) ||
      record.owner_id !== this.ownerId ||
      raw !== this.lockRecordRaw
    ) {
      throw new SessionWriterLostError();
    }
    let current: BigIntStats;
    try {
      current = await fs.lstat(this.lockPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new SessionWriterLostError();
      }
      throw new SessionWriterUnavailableError();
    }
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino
    ) {
      throw new SessionWriterLostError();
    }
    return record;
  }

  private readVerifiedLockIdentity(): { dev: bigint; ino: bigint } {
    let descriptor: number;
    try {
      descriptor = nodeFs.openSync(
        this.lockPath,
        nodeConstants.O_RDONLY |
          (nodeConstants.O_NOFOLLOW ?? 0) |
          (nodeConstants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        throw new SessionWriterLostError();
      }
      throw new SessionWriterUnavailableError();
    }
    try {
      const stat = nodeFs.fstatSync(descriptor, { bigint: true });
      if (!stat.isFile()) throw new SessionWriterLostError();
      if (!hasVerifiableInode(stat.ino)) {
        throw new SessionWriterUnavailableError();
      }
      const assertPathMatchesDescriptor = (): void => {
        let pathStat: BigIntStats;
        try {
          pathStat = nodeFs.lstatSync(this.lockPath, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new SessionWriterLostError();
          }
          throw new SessionWriterUnavailableError();
        }
        if (
          !pathStat.isFile() ||
          pathStat.isSymbolicLink() ||
          pathStat.dev !== stat.dev ||
          pathStat.ino !== stat.ino
        ) {
          throw new SessionWriterLostError();
        }
      };
      assertPathMatchesDescriptor();
      const raw = nodeFs.readFileSync(descriptor, 'utf8');
      const record = parseLockRecord(raw);
      if (
        !record ||
        !isActiveLockRecord(record) ||
        record.owner_id !== this.ownerId ||
        raw !== this.lockRecordRaw
      ) {
        throw new SessionWriterLostError();
      }
      assertPathMatchesDescriptor();
      return { dev: stat.dev, ino: stat.ino };
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError();
    } finally {
      nodeFs.closeSync(descriptor);
    }
  }

  /** Verify ownership after the transcript snapshot intentionally changes. */
  assertCleanupOwned(): void {
    if (this.released) throw new SessionWriterLostError();
    const expected = this.lockFileIdentity;
    if (expected === undefined) throw new SessionWriterUnavailableError();
    const current = this.readVerifiedLockIdentity();
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      throw new SessionWriterLostError();
    }
  }

  assertOwnedAndUnchanged(): Promise<void> {
    return this.runExclusive(() => this.assertOwnedAndUnchangedOnce());
  }

  private async assertOwnedAndUnchangedOnce(): Promise<void> {
    await this.readOwnedLock();
    const expectedState = this.expectedTranscriptState;
    if (!expectedState || !this.expectedTranscriptHasher) {
      throw new SessionWriterUnavailableError();
    }
    const transcriptState = await getTranscriptState(
      this.transcriptPath,
      expectedState,
    );
    if (sameTranscriptState(transcriptState, expectedState)) {
      debugLogger.debug('Session transcript verified path=fast');
      return;
    }
    if (!sameHardTranscriptState(transcriptState, expectedState)) {
      debugLogger.debug(
        `Session transcript hard state changed changedFields=${transcriptStateChangedFields(expectedState, transcriptState).join(',')}`,
      );
      throw new SessionTranscriptChangedError();
    }
    await this.reconcileTranscriptMetadata(transcriptState);
  }

  appendJsonLine(value: unknown): Promise<void> {
    return this.runExclusive(() => this.appendJsonLineOnce(value));
  }

  readTranscript(): Promise<string> {
    return this.runExclusive(async () => {
      await this.assertOwnedAndUnchangedOnce();
      const handle = await openTranscriptForRead(
        this.transcriptPath,
        this.expectedTranscriptState,
      );
      if (!handle) return '';
      try {
        const text = await handle.readFile('utf8');
        await this.assertOwnedAndUnchangedOnce();
        if (
          createHash('sha256').update(text).digest('hex') !==
          this.expectedTranscriptHasher!.copy().digest('hex')
        ) {
          throw new SessionTranscriptChangedError();
        }
        return text;
      } finally {
        await handle.close();
      }
    });
  }

  replaceTranscript(text: string, expectedSha256: string): Promise<void> {
    return this.runExclusive(() =>
      this.replaceTranscriptOnce(text, expectedSha256, false),
    );
  }

  replaceManagedTranscript(
    text: string,
    expectedSha256: string,
    verify: () => void,
  ): Promise<void> {
    return this.runExclusive(() =>
      this.replaceTranscriptOnce(text, expectedSha256, true, verify),
    );
  }

  private async replaceTranscriptOnce(
    text: string,
    expectedSha256: string,
    managed: boolean,
    verify?: () => void,
  ): Promise<void> {
    await this.assertOwnedAndUnchangedOnce();
    if (
      (managed
        ? this.managedFormatVersion !== 2
        : this.managedFormatVersion !== undefined) ||
      this.expectedTranscriptHasher!.copy().digest('hex') !== expectedSha256
    ) {
      throw new SessionTranscriptChangedError();
    }
    const directoryPath = path.dirname(this.transcriptPath);
    await fs.mkdir(directoryPath, { recursive: true, mode: 0o700 });
    const directory = await openDurableLockDirectory(directoryPath);
    const temporaryPath = path.join(
      directoryPath,
      `.${randomUUID()}.jsonl.tmp`,
    );
    let temporary: fs.FileHandle | undefined;
    let replaced = false;
    let replacementAttempted = false;
    try {
      temporary = await fs.open(temporaryPath, 'wx', 0o600);
      const mode = this.expectedTranscriptState?.exists
        ? this.expectedTranscriptState.fingerprint.mode
        : undefined;
      if (mode !== undefined) await temporary.chmod(mode & 0o777);
      await temporary.writeFile(text, 'utf8');
      await temporary.sync();
      const replacementState = transcriptStateFromStat(await temporary.stat());
      await temporary.close();
      temporary = undefined;
      await syncDurableLockDirectory(directory);
      await this.assertOwnedAndUnchangedOnce();
      replacementAttempted = true;
      await fs.rename(temporaryPath, this.transcriptPath);
      replaced = true;
      await syncDurableLockDirectory(directory);
      const snapshot = await captureTranscriptSnapshot(
        this.transcriptPath,
        replacementState,
        () => this.released,
      );
      const expectedHash = createHash('sha256').update(text).digest('hex');
      if (snapshot.hasher.copy().digest('hex') !== expectedHash) {
        throw new SessionTranscriptChangedError();
      }
      await this.readOwnedLock();
      this.expectedTranscriptState = snapshot.state;
      this.expectedTranscriptHasher = snapshot.hasher;
      verify?.();
      if (managed) await this.assertOwnedAndUnchangedOnce();
    } catch (error) {
      if (managed && replacementAttempted) {
        this.replacementFailure =
          error instanceof Error ? error : new Error(String(error));
      }
      if (error instanceof SessionWriterError) throw error;
      if (!replaced) {
        await this.assertOwnedAndUnchangedOnce();
        throw error;
      }
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      await temporary?.close().catch(() => undefined);
      await fs.unlink(temporaryPath).catch(() => undefined);
      await directory.handle.close().catch(() => undefined);
    }
  }

  /**
   * Discards a trailing byte range this owner has proven was never committed,
   * then re-pins the transcript proof.
   *
   * Only the active writer may change the file, so a caller cannot repair a
   * torn tail by editing it: `acquire` would reject the result as changed
   * outside its writer. The retained prefix must already be verified by the
   * caller — this method checks ownership and identity, not meaning.
   */
  truncateTo(byteLength: number): Promise<void> {
    return this.runExclusive(() => this.truncateToOnce(byteLength));
  }

  private async truncateToOnce(byteLength: number): Promise<void> {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new SessionWriterUnavailableError();
    }
    await this.assertOwnedAndUnchangedOnce();
    const expected = this.expectedTranscriptState;
    if (!expected?.exists || !this.expectedTranscriptHasher) {
      throw new SessionWriterUnavailableError();
    }
    if (byteLength > expected.byteLength) {
      throw new SessionWriterUnavailableError();
    }
    if (byteLength === expected.byteLength) return;

    let handle: fs.FileHandle | undefined;
    try {
      handle = await openTranscriptForAppend(this.transcriptPath, expected);
      const beforeState = await getOpenTranscriptState(
        this.transcriptPath,
        handle,
        true,
      );
      if (!sameTranscriptState(beforeState, expected)) {
        throw new SessionTranscriptChangedError();
      }
      await this.readOwnedLock();
      assertVerifiableTranscriptIdentity(beforeState.fingerprint);
      await handle.truncate(byteLength);
      await handle.sync();
      const afterState = transcriptStateFromStat(await handle.stat());
      if (
        afterState.byteLength !== byteLength ||
        !sameFileIdentity(afterState.fingerprint, beforeState.fingerprint) ||
        !sameFileSecurityMetadata(
          afterState.fingerprint,
          beforeState.fingerprint,
        )
      ) {
        throw new SessionTranscriptChangedError();
      }
      await handle.close();
      handle = undefined;

      // The rolling hash covers the discarded bytes and cannot be rewound, so
      // the retained prefix is re-read to rebuild it.
      const snapshot = await captureTranscriptSnapshot(
        this.transcriptPath,
        afterState,
        () => this.released,
      );
      if (
        !snapshot.state.exists ||
        snapshot.state.byteLength !== byteLength ||
        !sameFileIdentity(snapshot.state.fingerprint, afterState.fingerprint) ||
        !sameFileSecurityMetadata(
          snapshot.state.fingerprint,
          afterState.fingerprint,
        )
      ) {
        throw new SessionTranscriptChangedError();
      }
      await this.readOwnedLock();
      this.expectedTranscriptState = snapshot.state;
      this.expectedTranscriptHasher = snapshot.hasher;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOENT') {
        throw new SessionTranscriptChangedError();
      }
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  private async appendJsonLineOnce(value: unknown): Promise<void> {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch (error) {
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    }
    if (serialized === undefined) throw new SessionWriterUnavailableError();
    const bytes = Buffer.from(`${serialized}\n`, 'utf8');
    await this.assertOwnedAndUnchangedOnce();
    let expectedBefore = this.expectedTranscriptState;
    if (!expectedBefore || !this.expectedTranscriptHasher) {
      throw new SessionWriterUnavailableError();
    }
    let handle: fs.FileHandle | undefined;
    try {
      await fs.mkdir(path.dirname(this.transcriptPath), {
        recursive: true,
        mode: 0o700,
      });
      handle = await openTranscriptForAppend(
        this.transcriptPath,
        expectedBefore,
      );
      let beforeState = await getOpenTranscriptState(
        this.transcriptPath,
        handle,
        true,
      );
      if (expectedBefore.exists) {
        if (!sameTranscriptState(beforeState, expectedBefore)) {
          if (!sameHardTranscriptState(beforeState, expectedBefore)) {
            throw new SessionTranscriptChangedError();
          }
          await this.reconcileTranscriptMetadata(beforeState, handle);
          expectedBefore = this.expectedTranscriptState;
          if (!expectedBefore?.exists) {
            throw new SessionWriterUnavailableError();
          }
          beforeState = expectedBefore;
        }
      } else if (beforeState.byteLength !== 0) {
        throw new SessionTranscriptChangedError();
      }
      const expectedHasher = this.expectedTranscriptHasher;
      if (!expectedHasher) throw new SessionWriterUnavailableError();
      const candidateHasher = expectedHasher.copy();
      candidateHasher.update(bytes);
      const nextByteLength = expectedBefore.byteLength + bytes.byteLength;
      await this.readOwnedLock();
      // Defence in depth only: every path that produces `beforeState` already
      // went through `transcriptStateFromStat`, which asserts. Kept so the
      // last statement before the write is the one that guarantees no bytes
      // land on an unverifiable identity.
      assertVerifiableTranscriptIdentity(beforeState.fingerprint);
      await handle.writeFile(bytes);
      await handle.sync();
      const afterStat = await handle.stat();
      const afterState = transcriptStateFromStat(afterStat);
      if (
        afterState.byteLength !== nextByteLength ||
        !sameFileIdentity(afterState.fingerprint, beforeState.fingerprint) ||
        !sameFileSecurityMetadata(
          afterState.fingerprint,
          beforeState.fingerprint,
        )
      ) {
        throw new SessionTranscriptChangedError();
      }
      await handle.close();
      handle = undefined;
      const transcriptState = await getTranscriptState(
        this.transcriptPath,
        afterState,
      );
      if (
        !transcriptState.exists ||
        transcriptState.byteLength !== nextByteLength ||
        !sameFileIdentity(
          transcriptState.fingerprint,
          afterState.fingerprint,
        ) ||
        !sameFileSecurityMetadata(
          transcriptState.fingerprint,
          afterState.fingerprint,
        )
      ) {
        throw new SessionTranscriptChangedError();
      }
      let committedState: TranscriptState = transcriptState;
      let committedHasher = candidateHasher;
      let appendReconciliation:
        | {
            changedFields: string[];
            attempts: number;
            startedAt: number;
          }
        | undefined;
      if (!sameTranscriptState(transcriptState, afterState)) {
        const changedFields = transcriptStateChangedFields(
          afterState,
          transcriptState,
        );
        const startedAt = Date.now();
        await this.readOwnedLock();
        const snapshot = await captureTranscriptSnapshot(
          this.transcriptPath,
          afterState,
          () => this.released,
        );
        if (!transcriptHashesEqual(snapshot.hasher, candidateHasher)) {
          debugLogger.debug(
            `Session transcript content changed after append metadata signal ` +
              `path=slow changedFields=${changedFields.join(',')} ` +
              `attempts=${snapshot.attempts} durationMs=${Date.now() - startedAt}`,
          );
          throw new SessionTranscriptChangedError();
        }
        committedState = snapshot.state;
        committedHasher = snapshot.hasher;
        appendReconciliation = {
          changedFields,
          attempts: snapshot.attempts,
          startedAt,
        };
      }
      await this.readOwnedLock();
      this.expectedTranscriptHasher = committedHasher;
      this.expectedTranscriptState = committedState;
      if (appendReconciliation) {
        debugLogger.debug(
          `Session transcript append metadata reconciled path=slow ` +
            `changedFields=${appendReconciliation.changedFields.join(',')} ` +
            `attempts=${appendReconciliation.attempts} ` +
            `durationMs=${Date.now() - appendReconciliation.startedAt}`,
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOENT') {
        throw new SessionTranscriptChangedError();
      }
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private async reconcileTranscriptMetadata(
    observedState: TranscriptState,
    handle?: fs.FileHandle,
  ): Promise<void> {
    const expectedState = this.expectedTranscriptState;
    const expectedHasher = this.expectedTranscriptHasher;
    if (
      !expectedState ||
      !expectedHasher ||
      !sameHardTranscriptState(observedState, expectedState)
    ) {
      throw new SessionTranscriptChangedError();
    }

    const changedFields = transcriptStateChangedFields(
      expectedState,
      observedState,
    );
    const startedAt = Date.now();
    await this.readOwnedLock();
    const snapshot = handle
      ? await captureOpenTranscriptSnapshot(
          this.transcriptPath,
          handle,
          expectedState,
          () => this.released,
        )
      : await captureTranscriptSnapshot(
          this.transcriptPath,
          expectedState,
          () => this.released,
        );
    if (!transcriptHashesEqual(snapshot.hasher, expectedHasher)) {
      debugLogger.debug(
        `Session transcript content changed after metadata signal ` +
          `path=slow changedFields=${changedFields.join(',')} ` +
          `attempts=${snapshot.attempts} durationMs=${Date.now() - startedAt}`,
      );
      throw new SessionTranscriptChangedError();
    }
    await this.readOwnedLock();
    this.expectedTranscriptHasher = snapshot.hasher;
    this.expectedTranscriptState = snapshot.state;
    debugLogger.debug(
      `Session transcript metadata reconciled path=slow ` +
        `changedFields=${changedFields.join(',')} attempts=${snapshot.attempts} ` +
        `durationMs=${Date.now() - startedAt}`,
    );
  }

  release(): Promise<void> {
    if (this.terminalOperation === 'seal') return this.terminalPromise!;
    if ((this.managedFormatVersion ?? 0) >= 2 && !this.released) {
      return Promise.reject(
        new SessionWriterUnavailableError({
          cause: new Error(
            'A snapshot writer must preserve its seal or active fence.',
          ),
        }),
      );
    }
    this.terminalOperation = 'release';
    if (this.terminalPromise) return this.terminalPromise;
    const terminal = this.runExclusive(() => this.releaseOnce()).catch(
      (error: unknown) => {
        if (
          this.releaseRetryable &&
          (!this.released || this.releaseDurabilityPending) &&
          !(error instanceof SessionWriterLostError) &&
          this.terminalPromise === terminal
        ) {
          this.terminalPromise = undefined;
        }
        throw error;
      },
    );
    this.terminalPromise = terminal;
    return this.terminalPromise;
  }

  /**
   * Seals the writer for a later certified takeover. A lease writing Managed
   * (schema 3) records must seal with the authority's commit proof; a
   * baseline lease ignores it.
   */
  sealForHandoff(commitProof?: SessionWriterCommitProof): Promise<void> {
    if (this.terminalOperation === 'release') return this.release();
    this.terminalOperation = 'seal';
    if (this.terminalPromise) return this.terminalPromise;
    const terminal = this.runExclusive(() =>
      this.sealForHandoffOnce(commitProof),
    ).catch((error: unknown) => {
      // A retryable seal failure must not be memoized forever: a later
      // close() retries the seal rather than replaying the rejection
      // (review round 14, R14-4). A rolled-back seal left the writer
      // unsealed (released === false), so the retry re-runs it. The
      // terminal operation resets with it, or a later release() would
      // read a cleared promise as a seal in flight.
      if (
        this.releaseRetryable &&
        !this.released &&
        !(error instanceof SessionWriterLostError) &&
        this.terminalPromise === terminal
      ) {
        this.terminalPromise = undefined;
        this.terminalOperation = undefined;
      }
      throw error;
    });
    this.terminalPromise = terminal;
    return terminal;
  }

  get isReleased(): boolean {
    return this.released;
  }

  get isReleaseDurabilityPending(): boolean {
    return this.releaseDurabilityPending;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const checked = () => {
      if (this.replacementFailure) {
        throw new SessionWriterUnavailableError({
          cause: this.replacementFailure,
        });
      }
      return operation();
    };
    const pending = this.operationTail.then(checked, checked);
    this.operationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async releaseOnce(): Promise<void> {
    if (this.released) {
      if (this.releaseDurabilityPending) {
        if (!this.releaseDirectory) throw new SessionWriterUnavailableError();
        await syncDurableLockDirectory(this.releaseDirectory);
        this.releaseDurabilityPending = false;
        await this.closeReleaseDirectory();
      }
      return;
    }
    try {
      this.releaseDirectory = await openDurableLockDirectory(
        path.dirname(this.lockPath),
      );
      await this.readOwnedLockForRelease();
      try {
        await fs.rename(this.lockPath, this.retiredPath);
      } catch (error) {
        const [primaryState, retiredState] = await Promise.all([
          this.inspectReleasePath(this.lockPath),
          this.inspectReleasePath(this.retiredPath),
        ]);
        if (primaryState === 'missing' || primaryState === 'other') {
          this.released = true;
          if (retiredState === 'owned') {
            this.releaseDurabilityPending = true;
            await fs.unlink(this.retiredPath).catch(() => {});
            await syncDurableLockDirectory(this.releaseDirectory);
            this.releaseDurabilityPending = false;
            await this.closeReleaseDirectory();
            return;
          }
          throw new SessionWriterLostError();
        }
        if (error instanceof SessionWriterError) throw error;
        throw new SessionWriterUnavailableError({
          cause: error instanceof Error ? error : undefined,
        });
      }
      this.released = true;
      this.releaseDurabilityPending = true;
      await fs.unlink(this.retiredPath).catch((error) => {
        debugLogger.debug(
          `Session writer retired lock cleanup failed path=${JSON.stringify(this.retiredPath)} ` +
            `error=${describeDiagnosticError(error)}`,
        );
      });
      await syncDurableLockDirectory(this.releaseDirectory);
      this.releaseDurabilityPending = false;
      await this.closeReleaseDirectory();
    } catch (error) {
      if (!this.releaseDurabilityPending) await this.closeReleaseDirectory();
      throw error;
    }
  }

  private async closeReleaseDirectory(): Promise<void> {
    const directory = this.releaseDirectory;
    this.releaseDirectory = undefined;
    await directory?.handle.close().catch(() => undefined);
  }

  private async sealForHandoffOnce(
    commitProof?: SessionWriterCommitProof,
  ): Promise<void> {
    if (this.released) return;
    const ownedRecord = await this.readOwnedLockForRelease();
    if (!this.expectedTranscriptState) {
      throw new SessionWriterUnavailableError();
    }
    if (
      this.managedFormatVersion !== undefined &&
      !isValidCommitProof(commitProof)
    ) {
      throw new SessionWriterUnavailableError({
        cause: new Error(
          'Managed session writer seal requires the commit proof',
        ),
      });
    }
    const relativePath = getTranscriptRelativePath(
      this.runtimeBaseDir,
      this.transcriptPath,
    );
    const proof = await openTranscriptProof(this.transcriptPath);
    const transcriptProof: SealedTranscriptProof = {
      relative_path: relativePath,
      exists: proof.state.exists,
      byte_length: proof.state.byteLength,
      sha256: proof.sha256,
    };
    let sealedRecord: SealedLockRecord;
    if (this.managedFormatVersion === undefined) {
      sealedRecord = {
        ...ownedRecord,
        schema_version: LOCK_SCHEMA_VERSION,
        state: 'sealed',
        sealed_at: new Date().toISOString(),
        transcript: transcriptProof,
      };
    } else {
      sealedRecord = {
        ...ownedRecord,
        schema_version: MANAGED_LOCK_SCHEMA_VERSION,
        state: 'sealed',
        sealed_at: new Date().toISOString(),
        format_version: this.managedFormatVersion,
        last_commit_sequence: commitProof!.last_commit_sequence,
        committed_prefix_hash: commitProof!.committed_prefix_hash,
        transcript: transcriptProof,
      };
    }
    const sealedRaw = JSON.stringify(sealedRecord);
    const sealedCandidatePath = `${this.lockPath}.sealed-candidate.${encodeURIComponent(
      this.ownerId,
    )}`;
    const handoffRetiredPath = `${this.lockPath}.handoff.${encodeURIComponent(
      this.ownerId,
    )}`;
    let claimAcquired = false;
    let transitionStarted = false;
    let transitionCommitted = false;
    try {
      if (!sameTranscriptState(proof.state, this.expectedTranscriptState)) {
        throw new SessionTranscriptChangedError();
      }
      if (!(await installLockRecord(sealedCandidatePath, sealedRecord))) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Session writer sealed candidate already exists'),
        });
      }
      await assertPathMissing(handoffRetiredPath);
      if (!(await installLockRecord(this.claimPath, ownedRecord))) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Session writer transition claim already exists'),
        });
      }
      claimAcquired = true;
      await this.readOwnedLock();
      await validateOpenTranscriptProof(this.transcriptPath, proof);
      transitionStarted = true;
      await transitionExactPrimary(
        this.lockPath,
        this.lockRecordRaw,
        sealedCandidatePath,
        sealedRaw,
        handoffRetiredPath,
        this.sessionId,
        this.claimPath,
        this.lockRecordRaw,
      );
      transitionCommitted = true;
      await validateOpenTranscriptProof(this.transcriptPath, proof);
      await releaseTransitionClaim(this.claimPath, this.lockRecordRaw);
      claimAcquired = false;
      this.released = true;
      await removeExactRecord(handoffRetiredPath, this.lockRecordRaw).catch(
        (error) => {
          debugLogger.debug(
            `Session writer handoff retired cleanup failed path=${JSON.stringify(handoffRetiredPath)} ` +
              `error=${describeDiagnosticError(error)}`,
          );
        },
      );
      await removeExactRecord(sealedCandidatePath, sealedRaw).catch((error) => {
        debugLogger.debug(
          `Session writer handoff candidate cleanup failed path=${JSON.stringify(sealedCandidatePath)} ` +
            `error=${describeDiagnosticError(error)}`,
        );
      });
      debugLogger.info(
        `Session writer handoff sealed sessionId=${JSON.stringify(this.sessionId)} ` +
          `hostname=${JSON.stringify(ownedRecord.hostname)} pid=${ownedRecord.pid} ` +
          `sealedAt=${sealedRecord.sealed_at}`,
      );
    } catch (error) {
      const cleanupFailures: unknown[] = [];
      const claimState = claimAcquired
        ? (await inspectExactRecord(this.claimPath, this.lockRecordRaw)).state
        : 'missing';
      if (claimState === 'unknown') {
        cleanupFailures.push(
          new SessionWriterUnavailableError({
            cause: new Error(
              'Session writer transition claim ownership is unreadable',
            ),
          }),
        );
      }
      if (transitionCommitted && claimState === 'exact') {
        try {
          await rollbackExactTransition(
            this.lockPath,
            sealedRaw,
            handoffRetiredPath,
            this.lockRecordRaw,
            this.sessionId,
            this.claimPath,
            this.lockRecordRaw,
          );
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      if (claimState === 'exact') {
        try {
          if (transitionStarted) {
            await removeTransitionClaimAfterFailure(
              this.lockPath,
              this.lockRecordRaw,
              this.claimPath,
              this.lockRecordRaw,
            );
          } else {
            await releaseTransitionClaim(this.claimPath, this.lockRecordRaw);
          }
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      try {
        await removeExactRecord(sealedCandidatePath, sealedRaw);
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
      if (
        (await inspectExactRecord(this.lockPath, this.lockRecordRaw)).state !==
        'exact'
      ) {
        this.released = true;
      }
      if (cleanupFailures.length > 0) {
        throw new SessionWriterUnavailableError({
          cause: new AggregateError(
            [error, ...cleanupFailures],
            'Session writer handoff cleanup failed',
          ),
        });
      }
      if (error instanceof SessionWriterError) throw error;
      throw new SessionWriterUnavailableError({
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      await closeTranscriptProof(proof);
    }
  }

  private async readOwnedLockForRelease(): Promise<ActiveLockRecord> {
    for (let attempt = 0; attempt < RELEASE_PRECHECK_ATTEMPTS; attempt++) {
      try {
        return await this.readOwnedLock();
      } catch (error) {
        if (
          !(error instanceof SessionWriterUnavailableError) ||
          attempt + 1 === RELEASE_PRECHECK_ATTEMPTS
        ) {
          throw error;
        }
      }
      await delay(RELEASE_PRECHECK_RETRY_DELAY_MS);
    }
    throw new SessionWriterUnavailableError();
  }

  private async inspectReleasePath(
    candidatePath: string,
  ): Promise<'owned' | 'missing' | 'other' | 'unknown'> {
    try {
      const stat = await fs.lstat(candidatePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return 'other';
      const raw = await fs.readFile(candidatePath, 'utf8');
      return raw === this.lockRecordRaw ? 'owned' : 'other';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'missing'
        : 'unknown';
    }
  }
}
