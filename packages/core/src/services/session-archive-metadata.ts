/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import nodeFs, { lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import lockfile from 'proper-lockfile';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { SessionWriterError } from './session-writer-lease.js';

const debugLogger = createDebugLogger('SESSION_ARCHIVE_METADATA');

export const ARCHIVE_METADATA_FILENAME = 'archive-meta.jsonl';
export const ARCHIVE_METADATA_FILE_MODE = 0o600;
export const ARCHIVE_METADATA_MAX_READ_BYTES = 4 * 1024 * 1024;
export const ARCHIVE_METADATA_COMPACT_MIN_LINES = 256;
export const ARCHIVE_METADATA_COMPACT_LINE_MULTIPLIER = 3;
export const ARCHIVE_METADATA_COMPACT_MAX_BYTES = 256 * 1024;

const ARCHIVE_METADATA_GENERATION_PATTERN = /^archive-meta\.gen-(\d+)\.jsonl$/;
const ARCHIVE_METADATA_GENERATION_PAD = 10;
const ARCHIVE_SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

const LOCK_STALE_MS = 5000;
const LEDGER_READ_RETRIES = 3;

const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: LOCK_STALE_MS,
};

const mutationQueue = new Map<string, Promise<unknown>>();

interface PendingClearRequest {
  normalizedId: string;
  assertCanCommit?: () => void;
  extraSessionDirs?: readonly string[];
  resolve: () => void;
  reject: (error: unknown) => void;
  settled: boolean;
}

interface PendingClearBatch {
  requests: PendingClearRequest[];
  closed: boolean;
}

const pendingClearBatches = new Map<string, PendingClearBatch>();

function sealPendingClearBatch(
  queueKey: string,
  expected?: PendingClearBatch,
): void {
  const existing = pendingClearBatches.get(queueKey);
  if (!existing) return;
  if (expected !== undefined && existing !== expected) return;
  existing.closed = true;
  pendingClearBatches.delete(queueKey);
}

interface LedgerFileEntry {
  generation: number;
  filePath: string;
}

interface LedgerParseState {
  entries: Map<string, string>;
  snapshotEntries: Map<string, string> | null;
}

export function archiveMetadataPath(archiveChatsDir: string): string {
  return path.join(archiveChatsDir, ARCHIVE_METADATA_FILENAME);
}

export function archiveMetadataGenerationFilename(generation: number): string {
  return `archive-meta.gen-${String(generation).padStart(ARCHIVE_METADATA_GENERATION_PAD, '0')}.jsonl`;
}

export function archiveMetadataGenerationPath(
  archiveChatsDir: string,
  generation: number,
): string {
  return generation === 0
    ? archiveMetadataPath(archiveChatsDir)
    : path.join(archiveChatsDir, archiveMetadataGenerationFilename(generation));
}

export function parseArchiveMetadataGeneration(
  filename: string,
): number | null {
  if (filename === ARCHIVE_METADATA_FILENAME) return 0;
  const match = ARCHIVE_METADATA_GENERATION_PATTERN.exec(filename);
  if (!match) return null;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) && generation >= 1
    ? generation
    : null;
}

export function isArchiveMetadataFilename(filename: string): boolean {
  return parseArchiveMetadataGeneration(filename) !== null;
}

export function normalizeArchiveSessionId(sessionId: string): string {
  return sessionId.trim().toLowerCase();
}

export function isValidArchiveTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function parseArchiveMetadataChunk(
  raw: string,
  state: LedgerParseState,
): number {
  let totalLines = 0;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      totalLines++;
      continue;
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      totalLines++;
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (record['v'] !== 1) {
      totalLines++;
      continue;
    }
    if (record['op'] === 'snapshot') {
      state.snapshotEntries = new Map();
      continue;
    }
    if (record['op'] === 'snapshot-abort') {
      state.snapshotEntries = null;
      continue;
    }
    if (record['op'] === 'snapshot-end') {
      if (state.snapshotEntries !== null) {
        state.entries.clear();
        for (const [key, value] of state.snapshotEntries) {
          state.entries.set(key, value);
        }
        state.snapshotEntries = null;
      }
      continue;
    }
    totalLines++;
    if (typeof record['sessionId'] !== 'string') continue;
    const sessionId = normalizeArchiveSessionId(record['sessionId']);
    if (!sessionId) continue;
    const target = state.snapshotEntries ?? state.entries;
    if (record['op'] === 'archive') {
      if (isValidArchiveTimestamp(record['archivedAt'])) {
        target.set(sessionId, record['archivedAt']);
      }
    } else if (record['op'] === 'clear') {
      target.delete(sessionId);
    }
  }
  return totalLines;
}

export function parseArchiveMetadataContent(
  raw: string,
  entries = new Map<string, string>(),
): {
  entries: Map<string, string>;
  totalLines: number;
} {
  const state: LedgerParseState = { entries, snapshotEntries: null };
  const totalLines = parseArchiveMetadataChunk(raw, state);
  return { entries, totalLines };
}

function sortLedgerEntries(
  archiveChatsDir: string,
  names: readonly string[],
): LedgerFileEntry[] {
  const files: LedgerFileEntry[] = [];
  for (const name of names) {
    const generation = parseArchiveMetadataGeneration(name);
    if (generation === null) continue;
    files.push({
      generation,
      filePath: path.join(archiveChatsDir, name),
    });
  }
  files.sort((a, b) => a.generation - b.generation);
  return files;
}

async function listLedgerFiles(
  archiveChatsDir: string,
): Promise<LedgerFileEntry[]> {
  let names: string[];
  try {
    names = await fs.readdir(archiveChatsDir);
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return [];
    }
    throw error;
  }
  return sortLedgerEntries(archiveChatsDir, names);
}

function listLedgerFilesSync(archiveChatsDir: string): LedgerFileEntry[] {
  let names: string[];
  try {
    names = nodeFs.readdirSync(archiveChatsDir);
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return [];
    }
    throw error;
  }
  return sortLedgerEntries(archiveChatsDir, names);
}

async function hasAnyLedgerFile(archiveChatsDir: string): Promise<boolean> {
  try {
    await fs.access(archiveMetadataPath(archiveChatsDir));
    return true;
  } catch {
    return (await listLedgerFiles(archiveChatsDir)).length > 0;
  }
}

// Read the size captured at open in bounded chunks. A compacted ledger is
// sorted by session ID, so dropping its prefix would hide live timestamps.
async function readLedgerFile(
  filePath: string,
  entries: Map<string, string>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const stats = await handle.stat();
    signal?.throwIfAborted();
    const byteLength = stats.isFile() ? stats.size : 0;
    const buffer = Buffer.allocUnsafe(
      Math.min(byteLength, ARCHIVE_METADATA_MAX_READ_BYTES),
    );
    const decoder = new StringDecoder('utf8');
    const state: LedgerParseState = { entries, snapshotEntries: null };
    let pending = '';
    let totalLines = 0;
    let offset = 0;
    while (offset < byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, byteLength - offset),
        offset,
      );
      signal?.throwIfAborted();
      if (!bytesRead) throw new Error('Archive ledger truncated during read');
      offset += bytesRead;
      const chunk = pending + decoder.write(buffer.subarray(0, bytesRead));
      const boundary = chunk.lastIndexOf('\n') + 1;
      totalLines += parseArchiveMetadataChunk(chunk.slice(0, boundary), state);
      pending = chunk.slice(boundary);
    }
    pending += decoder.end();
    if (pending) totalLines += parseArchiveMetadataChunk(pending, state);
    return {
      totalLines,
      byteLength,
      needsNewline: pending.length > 0,
      unclosedSnapshot: state.snapshotEntries !== null,
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readLedgerState(archiveChatsDir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  for (let attempt = 0; attempt < LEDGER_READ_RETRIES; attempt++) {
    const files = await listLedgerFiles(archiveChatsDir);
    signal?.throwIfAborted();
    if (files.length === 0) return undefined;
    const entries = new Map<string, string>();
    let totalLines = 0;
    let byteLength = 0;
    let needsNewline = false;
    let unclosedSnapshot = false;
    let rotatedDuringRead = false;
    for (const file of files) {
      try {
        const part = await readLedgerFile(file.filePath, entries, signal);
        totalLines += part.totalLines;
        byteLength += part.byteLength;
        needsNewline = part.needsNewline;
        unclosedSnapshot = part.unclosedSnapshot;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (
          isNodeError(error) &&
          (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        ) {
          rotatedDuringRead = true;
          break;
        }
        throw error;
      }
    }
    if (rotatedDuringRead) continue;
    // Opening every listed file does not prove the listing stayed current:
    // compaction unlinks the generations it supersedes, and a displaced stale
    // holder can recreate one of those names from an older snapshot.
    const current = await listLedgerFiles(archiveChatsDir);
    signal?.throwIfAborted();
    if (
      current.length === files.length &&
      current.every(
        (file, index) => file.generation === files[index]!.generation,
      )
    ) {
      return {
        files,
        latestFile: files[files.length - 1]!,
        entries,
        totalLines,
        byteLength,
        needsNewline,
        unclosedSnapshot,
      };
    }
  }
  throw new Error('Archive ledger rotated concurrently during read');
}

export async function readArchiveMetadataMap(
  archiveChatsDir: string,
  options: { signal?: AbortSignal } = {},
): Promise<Map<string, string>> {
  options.signal?.throwIfAborted();
  try {
    return (
      (await readLedgerState(archiveChatsDir, options.signal))?.entries ??
      new Map()
    );
  } catch (error) {
    if (options.signal?.aborted) throw error;
    debugLogger.warn(
      `Failed to read archive metadata ledger in ${archiveChatsDir}:`,
      error,
    );
    return new Map();
  }
}

function sealNextGenerationSync(archiveChatsDir: string): void {
  const files = listLedgerFilesSync(archiveChatsDir);
  let nextGen =
    files.length === 0 ? 1 : files[files.length - 1]!.generation + 1;
  for (;;) {
    const nextPath = archiveMetadataGenerationPath(archiveChatsDir, nextGen);
    try {
      const fd = nodeFs.openSync(
        nextPath,
        nodeFs.constants.O_WRONLY |
          nodeFs.constants.O_CREAT |
          nodeFs.constants.O_EXCL,
        ARCHIVE_METADATA_FILE_MODE,
      );
      try {
        try {
          nodeFs.fchmodSync(fd, ARCHIVE_METADATA_FILE_MODE);
        } catch (chmodError) {
          if (
            !isNodeError(chmodError) ||
            (chmodError.code !== 'ENOSYS' && chmodError.code !== 'ENOTSUP')
          ) {
            throw chmodError;
          }
        }
      } finally {
        nodeFs.closeSync(fd);
      }
      return;
    } catch (error) {
      if (isNodeError(error) && error.code === 'EEXIST') {
        nextGen++;
        continue;
      }
      throw error;
    }
  }
}

async function withLedgerLock<T>(
  filePath: string,
  run: (assertCanCommit: () => void) => Promise<T>,
  assertWriter?: () => void,
): Promise<T> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const lockPath = path.join(await fs.realpath(dir), path.basename(filePath));
  let compromised: Error | undefined;
  let acquiredLock = false;
  // Removing the stale directory is what displaces its holder: until it is
  // gone the holder still passes its lock identity check, so a takeover must
  // not publish into the ledger first. Note the takeover here and seal once the
  // new lock is held — a holder stalled inside link() still hits EEXIST, while
  // one that has not read yet is stopped by the identity check.
  let tookOverStaleLock = false;
  let mayRemove = () => true;
  const lockOptions: lockfile.LockOptions = {
    ...LOCK_OPTIONS,
    realpath: false,
    fs: {
      ...nodeFs,
      rmdir(targetDir: string, done: nodeFs.NoParamCallback) {
        if (!mayRemove()) return done(null);
        if (!acquiredLock) tookOverStaleLock = true;
        nodeFs.rmdir(targetDir, done);
      },
      rmdirSync(targetDir: string) {
        if (mayRemove()) nodeFs.rmdirSync(targetDir);
      },
    },
    onCompromised(error) {
      compromised = error;
    },
  };
  // Span the full stale window plus margin so a lock left by a crashed holder
  // is recovered instead of failing ELOCKED after ~0.7 s of inner retries.
  const deadline = performance.now() + LOCK_STALE_MS + 2_000;
  let release: () => Promise<void>;
  for (;;) {
    assertWriter?.();
    try {
      release = await lockfile.lock(lockPath, lockOptions);
      break;
    } catch (error) {
      if (
        !isNodeError(error) ||
        error.code !== 'ELOCKED' ||
        performance.now() >= deadline
      ) {
        throw error;
      }
    }
  }
  try {
    acquiredLock = true;
    // A stalled process can resume before its next heartbeat detects takeover.
    const identity = () =>
      lstatSync(lockPath + '.lock', { bigint: true, throwIfNoEntry: false });
    mayRemove = () => false;
    const acquired = identity();
    mayRemove = () => {
      if (compromised || !acquired) return false;
      const current = identity();
      return (
        current?.dev === acquired.dev &&
        current.ino === acquired.ino &&
        current.birthtimeNs === acquired.birthtimeNs
      );
    };
    if (tookOverStaleLock) {
      assertWriter?.();
      sealNextGenerationSync(dir);
    }
    return await run(() => {
      assertWriter?.();
      if (compromised) throw compromised;
      if (!mayRemove()) throw new Error('Archive ledger lock lost');
    });
  } finally {
    // Always deregister the heartbeat, including after detecting takeover.
    await release().catch(() => {});
  }
}

function enqueueQueueStep<T>(
  filePath: string,
  step: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = mutationQueue.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(step);
  mutationQueue.set(key, next);
  const cleanup = (): void => {
    if (mutationQueue.get(key) === next) mutationQueue.delete(key);
  };
  void next.then(cleanup, cleanup);
  return next;
}

function enqueueLedgerMutation<T>(
  filePath: string,
  run: (assertCanCommit: () => void) => Promise<T>,
  assertWriter?: () => void,
): Promise<T> {
  return enqueueQueueStep(filePath, () =>
    withLedgerLock(filePath, run, assertWriter),
  );
}

async function tryRestrictPermissions(filePath: string): Promise<void> {
  try {
    await fs.chmod(filePath, ARCHIVE_METADATA_FILE_MODE);
  } catch (error) {
    if (
      !isNodeError(error) ||
      (error.code !== 'ENOSYS' && error.code !== 'ENOTSUP')
    ) {
      throw error;
    }
  }
}

async function tryRestrictPermissionsHandle(
  handle: fs.FileHandle,
): Promise<void> {
  try {
    await handle.chmod(ARCHIVE_METADATA_FILE_MODE);
  } catch (error) {
    if (
      !isNodeError(error) ||
      (error.code !== 'ENOSYS' && error.code !== 'ENOTSUP')
    ) {
      throw error;
    }
  }
}

function shouldCompactLedger(
  totalLines: number,
  liveEntries: number,
  byteLength: number,
): boolean {
  const deadLines = totalLines - liveEntries;
  if (deadLines <= 0) return false;
  return (
    (totalLines > ARCHIVE_METADATA_COMPACT_MIN_LINES &&
      totalLines > liveEntries * ARCHIVE_METADATA_COMPACT_LINE_MULTIPLIER) ||
    (byteLength > ARCHIVE_METADATA_COMPACT_MAX_BYTES &&
      deadLines >= ARCHIVE_METADATA_COMPACT_MIN_LINES)
  );
}

async function publishGenerationFile(
  archiveChatsDir: string,
  targetPath: string,
  content: string,
  assertCanCommit: () => void,
): Promise<void> {
  const tmpPath = path.join(
    archiveChatsDir,
    `.${ARCHIVE_METADATA_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      tmpPath,
      nodeFs.constants.O_WRONLY |
        nodeFs.constants.O_CREAT |
        nodeFs.constants.O_EXCL,
      ARCHIVE_METADATA_FILE_MODE,
    );
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await tryRestrictPermissionsHandle(handle);
    await handle.close();
    handle = undefined;

    assertCanCommit();
    try {
      await nodeFs.promises.link(tmpPath, targetPath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'EEXIST') {
        throw new Error('Archive ledger lock lost');
      }
      if (
        isNodeError(error) &&
        (error.code === 'ENOSYS' ||
          error.code === 'ENOTSUP' ||
          error.code === 'EPERM')
      ) {
        assertCanCommit();
        try {
          // No temp file + fsync here: on filesystems without hard links this
          // keeps the exclusive create but not the crash-durability guarantee.
          await fs.writeFile(targetPath, content, {
            encoding: 'utf8',
            flag: 'wx',
            mode: ARCHIVE_METADATA_FILE_MODE,
          });
          await tryRestrictPermissions(targetPath);
        } catch (wxError) {
          if (isNodeError(wxError) && wxError.code === 'EEXIST') {
            throw new Error('Archive ledger lock lost');
          }
          throw wxError;
        }
      } else {
        throw error;
      }
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
  }
  assertCanCommit();
}

async function compactLedgerUnderLock(
  archiveChatsDir: string,
  previousFiles: readonly LedgerFileEntry[],
  entries: ReadonlyMap<string, string>,
  assertCanCommit: () => void,
  extraSessionDirs?: readonly string[],
): Promise<void> {
  const existingSessionIds = new Set<string>();
  const primaryNames = await fs.readdir(archiveChatsDir);
  for (const name of primaryNames) {
    if (!ARCHIVE_SESSION_FILE_PATTERN.test(name)) continue;
    existingSessionIds.add(
      normalizeArchiveSessionId(name.slice(0, -'.jsonl'.length)),
    );
  }
  for (const dir of extraSessionDirs ?? []) {
    try {
      const fileNames = await fs.readdir(dir);
      for (const name of fileNames) {
        if (!ARCHIVE_SESSION_FILE_PATTERN.test(name)) continue;
        existingSessionIds.add(
          normalizeArchiveSessionId(name.slice(0, -'.jsonl'.length)),
        );
      }
    } catch (error) {
      if (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        throw error;
      }
    }
  }

  const lines: string[] = [JSON.stringify({ v: 1, op: 'snapshot' })];
  const sortedIds = [...entries.keys()].sort();
  for (const sessionId of sortedIds) {
    if (!existingSessionIds.has(sessionId)) continue;
    const archivedAt = entries.get(sessionId);
    if (!archivedAt) continue;
    lines.push(
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId,
        archivedAt,
      }),
    );
  }
  lines.push(JSON.stringify({ v: 1, op: 'snapshot-end' }));
  const content = `${lines.join('\n')}\n`;

  const currentMaxGen =
    previousFiles[previousFiles.length - 1]?.generation ?? 0;
  const targetPath = archiveMetadataGenerationPath(
    archiveChatsDir,
    currentMaxGen + 1,
  );
  await publishGenerationFile(
    archiveChatsDir,
    targetPath,
    content,
    assertCanCommit,
  );

  for (const oldFile of previousFiles) {
    assertCanCommit();
    try {
      await fs.unlink(oldFile.filePath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

export interface RecordSessionArchivedOptions {
  archivedAt?: string;
  preserveExisting?: boolean;
  assertCanCommit?: () => void;
  extraSessionDirs?: readonly string[];
}

export async function recordSessionArchived(
  archiveChatsDir: string,
  sessionId: string,
  options: RecordSessionArchivedOptions = {},
): Promise<void> {
  const normalizedId = normalizeArchiveSessionId(sessionId);
  if (!normalizedId) return;
  const archivedAt = options.archivedAt ?? new Date().toISOString();
  if (!isValidArchiveTimestamp(archivedAt)) {
    throw new Error(`Invalid archivedAt timestamp: ${archivedAt}`);
  }
  const lockBasePath = archiveMetadataPath(archiveChatsDir);
  sealPendingClearBatch(path.resolve(lockBasePath));

  await enqueueLedgerMutation(
    lockBasePath,
    async (assertCanCommit) => {
      assertCanCommit();
      const existingContent = await readLedgerState(archiveChatsDir);
      const parsed = existingContent ?? {
        files: [] as LedgerFileEntry[],
        latestFile: { generation: 0, filePath: lockBasePath },
        entries: new Map<string, string>(),
        totalLines: 0,
        byteLength: 0,
        needsNewline: false,
        unclosedSnapshot: false,
      };
      if (options.preserveExisting && parsed.entries.has(normalizedId)) {
        return;
      }
      const existed = existingContent !== undefined;
      const targetPath = parsed.latestFile.filePath;
      const prefix = `${parsed.needsNewline ? '\n' : ''}${
        parsed.unclosedSnapshot
          ? `${JSON.stringify({ v: 1, op: 'snapshot-abort' })}\n`
          : ''
      }`;
      const line = `${prefix}${JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: normalizedId,
        archivedAt,
      })}\n`;
      assertCanCommit();
      await fs.appendFile(targetPath, line, {
        encoding: 'utf8',
        mode: ARCHIVE_METADATA_FILE_MODE,
      });
      if (!existed) {
        await tryRestrictPermissions(targetPath);
      }
      assertCanCommit();
      parsed.entries.set(normalizedId, archivedAt);
      const totalLines = parsed.totalLines + 1;
      const byteLength = parsed.byteLength + Buffer.byteLength(line, 'utf8');
      if (shouldCompactLedger(totalLines, parsed.entries.size, byteLength)) {
        const previousFiles =
          parsed.files.length > 0 ? parsed.files : [parsed.latestFile];
        await compactLedgerUnderLock(
          archiveChatsDir,
          previousFiles,
          parsed.entries,
          assertCanCommit,
          options.extraSessionDirs,
        );
      }
    },
    options.assertCanCommit,
  );
}

export interface ClearSessionArchivedOptions {
  assertCanCommit?: () => void;
  extraSessionDirs?: readonly string[];
}

async function applyClearIdsUnderLock(
  archiveChatsDir: string,
  getNormalizedIds: () => readonly string[],
  assertCanCommit: () => void,
  extraSessionDirs?: readonly string[],
): Promise<void> {
  assertCanCommit();
  const parsed = await readLedgerState(archiveChatsDir);
  if (!parsed) return;
  assertCanCommit();
  const presentIds: string[] = [];
  const seen = new Set<string>();
  for (const id of getNormalizedIds()) {
    if (seen.has(id) || !parsed.entries.has(id)) continue;
    seen.add(id);
    presentIds.push(id);
  }
  if (presentIds.length === 0) {
    return;
  }
  const targetPath = parsed.latestFile.filePath;
  const prefix = `${parsed.needsNewline ? '\n' : ''}${
    parsed.unclosedSnapshot
      ? `${JSON.stringify({ v: 1, op: 'snapshot-abort' })}\n`
      : ''
  }`;
  const lines = presentIds
    .map((id) =>
      JSON.stringify({
        v: 1,
        op: 'clear',
        sessionId: id,
      }),
    )
    .join('\n');
  const payload = `${prefix}${lines}\n`;
  await fs.appendFile(targetPath, payload, {
    encoding: 'utf8',
    mode: ARCHIVE_METADATA_FILE_MODE,
  });
  assertCanCommit();
  for (const id of presentIds) {
    parsed.entries.delete(id);
  }
  const totalLines = parsed.totalLines + presentIds.length;
  const byteLength = parsed.byteLength + Buffer.byteLength(payload, 'utf8');
  if (shouldCompactLedger(totalLines, parsed.entries.size, byteLength)) {
    await compactLedgerUnderLock(
      archiveChatsDir,
      parsed.files,
      parsed.entries,
      assertCanCommit,
      extraSessionDirs,
    );
  }
}

export async function clearSessionsArchived(
  archiveChatsDir: string,
  sessionIds: readonly string[],
  options: ClearSessionArchivedOptions = {},
): Promise<void> {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const sessionId of sessionIds) {
    const normalized = normalizeArchiveSessionId(sessionId);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    normalizedIds.push(normalized);
  }
  if (normalizedIds.length === 0) return;
  options.assertCanCommit?.();
  const lockBasePath = archiveMetadataPath(archiveChatsDir);
  const queueKey = path.resolve(lockBasePath);
  sealPendingClearBatch(queueKey);

  // Reserve the queue slot synchronously before checking disk so a later
  // recordSessionArchived cannot overtake an earlier clear in FIFO order.
  await enqueueQueueStep(lockBasePath, async () => {
    options.assertCanCommit?.();
    if (!(await hasAnyLedgerFile(archiveChatsDir))) {
      return;
    }
    await withLedgerLock(
      lockBasePath,
      (assertCanCommit) =>
        applyClearIdsUnderLock(
          archiveChatsDir,
          () => normalizedIds,
          assertCanCommit,
          options.extraSessionDirs,
        ),
      options.assertCanCommit,
    );
  });
}

export async function clearSessionArchived(
  archiveChatsDir: string,
  sessionId: string,
  options: ClearSessionArchivedOptions = {},
): Promise<void> {
  const normalizedId = normalizeArchiveSessionId(sessionId);
  if (!normalizedId) return;
  options.assertCanCommit?.();
  const lockBasePath = archiveMetadataPath(archiveChatsDir);
  const queueKey = path.resolve(lockBasePath);

  return new Promise<void>((resolve, reject) => {
    const request: PendingClearRequest = {
      normalizedId,
      assertCanCommit: options.assertCanCommit,
      extraSessionDirs: options.extraSessionDirs,
      resolve,
      reject,
      settled: false,
    };
    const existing = pendingClearBatches.get(queueKey);
    if (existing && !existing.closed) {
      existing.requests.push(request);
      return;
    }

    const batch: PendingClearBatch = { requests: [request], closed: false };
    pendingClearBatches.set(queueKey, batch);

    let lastFenceError: unknown;
    const assertAnyWriter = (): void => {
      const live: PendingClearRequest[] = [];
      for (const req of batch.requests) {
        if (req.settled) continue;
        try {
          req.assertCanCommit?.();
          live.push(req);
        } catch (error) {
          lastFenceError = error;
          req.settled = true;
          req.reject(error);
        }
      }
      batch.requests = live;
      if (live.length === 0) {
        sealPendingClearBatch(queueKey, batch);
        throw (
          lastFenceError ??
          new Error('All archive metadata clear writers fenced')
        );
      }
    };

    void enqueueQueueStep(lockBasePath, async () => {
      assertAnyWriter();
      const requestCountBeforeProbe = batch.requests.length;
      let hasLedger = await hasAnyLedgerFile(archiveChatsDir);
      const joinedDuringProbe = batch.requests.length > requestCountBeforeProbe;
      assertAnyWriter();
      if (!hasLedger && joinedDuringProbe) {
        // A late clear joined while an empty directory listing was in flight;
        // another process may have created the ledger during that read.
        sealPendingClearBatch(queueKey, batch);
        hasLedger = await hasAnyLedgerFile(archiveChatsDir);
        assertAnyWriter();
      }
      if (!hasLedger) {
        sealPendingClearBatch(queueKey, batch);
        return;
      }
      await withLedgerLock(
        lockBasePath,
        async (assertLockAndWriters) => {
          sealPendingClearBatch(queueKey, batch);
          const extraSessionDirs = [
            ...new Set(
              batch.requests.flatMap((r) =>
                r.settled ? [] : (r.extraSessionDirs ?? []),
              ),
            ),
          ];
          await applyClearIdsUnderLock(
            archiveChatsDir,
            () =>
              batch.requests
                .filter((r) => !r.settled)
                .map((r) => r.normalizedId),
            assertLockAndWriters,
            extraSessionDirs.length > 0 ? extraSessionDirs : undefined,
          );
        },
        assertAnyWriter,
      );
    }).then(
      () => {
        sealPendingClearBatch(queueKey, batch);
        for (const req of batch.requests) {
          if (!req.settled) {
            req.settled = true;
            req.resolve();
          }
        }
      },
      (error) => {
        sealPendingClearBatch(queueKey, batch);
        for (const req of batch.requests) {
          if (!req.settled) {
            req.settled = true;
            req.reject(error);
          }
        }
      },
    );
  });
}

export async function attachOne<
  T extends { sessionId: string; archivedAt?: string } | null,
>(
  item: T,
  archiveState: 'active' | 'archived',
  archiveChatsDir: string,
  preloaded?: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  if (!item || archiveState !== 'archived') return item;
  const map =
    preloaded ?? (await readArchiveMetadataMap(archiveChatsDir, { signal }));
  const archivedAt = map.get(normalizeArchiveSessionId(item.sessionId));
  if (archivedAt !== undefined) {
    item.archivedAt = archivedAt;
  }
  return item;
}

export async function attachAll(
  items: ReadonlyArray<{ sessionId: string; archivedAt?: string }>,
  archiveChatsDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  const map = await readArchiveMetadataMap(archiveChatsDir, { signal });
  if (map.size === 0) return;
  for (const item of items) {
    const archivedAt = map.get(normalizeArchiveSessionId(item.sessionId));
    if (archivedAt !== undefined) {
      item.archivedAt = archivedAt;
    }
  }
}

export async function syncBestEffort(
  op: 'archive' | 'archive-keep' | 'clear',
  archiveChatsDir: string,
  sessionId: string,
  warn: (message: string) => void,
  assertCanCommit?: () => void,
  extraSessionDirs?: readonly string[],
): Promise<void> {
  try {
    assertCanCommit?.();
    if (op === 'clear') {
      await clearSessionArchived(archiveChatsDir, sessionId, {
        assertCanCommit,
        extraSessionDirs,
      });
    } else {
      await recordSessionArchived(archiveChatsDir, sessionId, {
        preserveExisting: op === 'archive-keep',
        assertCanCommit,
        extraSessionDirs,
      });
    }
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    assertCanCommit?.();
    warn(
      `failed to ${op === 'clear' ? 'clear' : 'record'} archivedAt metadata for ${sessionId}: ${error}`,
    );
  }
}

async function syncClearManyBestEffort(
  archiveChatsDir: string,
  sessionIds: readonly string[],
  warn: (message: string) => void,
  assertCanCommit?: () => void,
  extraSessionDirs?: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  try {
    assertCanCommit?.();
    await clearSessionsArchived(archiveChatsDir, sessionIds, {
      assertCanCommit,
      extraSessionDirs,
    });
  } catch (error) {
    if (error instanceof SessionWriterError) throw error;
    assertCanCommit?.();
    warn(
      `failed to clear archivedAt metadata for ${sessionIds.join(', ')}: ${error}`,
    );
  }
}

export function createSessionArchiveMetaHelper(
  getArchiveDir: () => string,
  warn: (message: string) => void,
  getExtraSessionDirs?: () => readonly string[],
) {
  return {
    one<T extends { sessionId: string; archivedAt?: string } | null>(
      item: T,
      state: 'active' | 'archived',
      preloaded?: ReadonlyMap<string, string>,
      signal?: AbortSignal,
    ): Promise<T> {
      return attachOne(item, state, getArchiveDir(), preloaded, signal);
    },
    all(
      items: ReadonlyArray<{ sessionId: string; archivedAt?: string }>,
      signal?: AbortSignal,
    ): Promise<void> {
      return attachAll(items, getArchiveDir(), signal);
    },
    set(sessionId: string, assertCanCommit?: () => void): Promise<void> {
      return syncBestEffort(
        'archive',
        getArchiveDir(),
        sessionId,
        warn,
        assertCanCommit,
        getExtraSessionDirs?.(),
      );
    },
    keep(sessionId: string, assertCanCommit?: () => void): Promise<void> {
      return syncBestEffort(
        'archive-keep',
        getArchiveDir(),
        sessionId,
        warn,
        assertCanCommit,
        getExtraSessionDirs?.(),
      );
    },
    del(sessionId: string, assertCanCommit?: () => void): Promise<void> {
      return syncBestEffort(
        'clear',
        getArchiveDir(),
        sessionId,
        warn,
        assertCanCommit,
        getExtraSessionDirs?.(),
      );
    },
    delMany(
      sessionIds: readonly string[],
      assertCanCommit?: () => void,
    ): Promise<void> {
      return syncClearManyBestEffort(
        getArchiveDir(),
        sessionIds,
        warn,
        assertCanCommit,
        getExtraSessionDirs?.(),
      );
    },
  };
}
