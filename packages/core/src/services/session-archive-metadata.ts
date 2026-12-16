/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import nodeFs, { existsSync, lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import lockfile from 'proper-lockfile';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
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

const ARCHIVE_SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

const LOCK_STALE_MS = 5000;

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

export function archiveMetadataPath(archiveChatsDir: string): string {
  return path.join(archiveChatsDir, ARCHIVE_METADATA_FILENAME);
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

export function parseArchiveMetadataContent(
  raw: string,
  entries = new Map<string, string>(),
): {
  entries: Map<string, string>;
  totalLines: number;
} {
  let totalLines = 0;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalLines++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (record['v'] !== 1) continue;
    if (typeof record['sessionId'] !== 'string') continue;
    const sessionId = normalizeArchiveSessionId(record['sessionId']);
    if (!sessionId) continue;
    if (record['op'] === 'archive') {
      if (isValidArchiveTimestamp(record['archivedAt'])) {
        entries.set(sessionId, record['archivedAt']);
      }
    } else if (record['op'] === 'clear') {
      entries.delete(sessionId);
    }
  }
  return { entries, totalLines };
}

// Read the size captured at open in bounded chunks. A compacted ledger is
// sorted by session ID, so dropping its prefix would hide live timestamps.
async function readLedger(filePath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const stats = await handle.stat();
    signal?.throwIfAborted();
    const entries = new Map<string, string>();
    const byteLength = stats.isFile() ? stats.size : 0;
    const buffer = Buffer.allocUnsafe(
      Math.min(byteLength, ARCHIVE_METADATA_MAX_READ_BYTES),
    );
    const decoder = new StringDecoder('utf8');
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
      totalLines += parseArchiveMetadataContent(
        chunk.slice(0, boundary),
        entries,
      ).totalLines;
      pending = chunk.slice(boundary);
    }
    pending += decoder.end();
    if (pending)
      totalLines += parseArchiveMetadataContent(pending, entries).totalLines;
    return {
      entries,
      totalLines,
      byteLength,
      needsNewline: pending.length > 0,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return undefined;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readArchiveMetadataMap(
  archiveChatsDir: string,
  options: { signal?: AbortSignal } = {},
): Promise<Map<string, string>> {
  options.signal?.throwIfAborted();
  const filePath = archiveMetadataPath(archiveChatsDir);
  try {
    return (await readLedger(filePath, options.signal))?.entries ?? new Map();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    debugLogger.warn(
      `Failed to read archive metadata ledger ${filePath}:`,
      error,
    );
    return new Map();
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
  // During acquisition proper-lockfile may remove a stale directory. Once
  // acquired, its release and process-exit handlers must spare a successor.
  let mayRemove = () => true;
  const lockOptions: lockfile.LockOptions = {
    ...LOCK_OPTIONS,
    realpath: false,
    fs: {
      ...nodeFs,
      rmdir(dir: string, done: nodeFs.NoParamCallback) {
        if (!mayRemove()) return done(null);
        nodeFs.rmdir(dir, done);
      },
      rmdirSync(dir: string) {
        if (mayRemove()) nodeFs.rmdirSync(dir);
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

function enqueueLedgerMutation<T>(
  filePath: string,
  run: (assertCanCommit: () => void) => Promise<T>,
  assertWriter?: () => void,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = mutationQueue.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => withLedgerLock(filePath, run, assertWriter));
  mutationQueue.set(key, next);
  const cleanup = (): void => {
    if (mutationQueue.get(key) === next) mutationQueue.delete(key);
  };
  void next.then(cleanup, cleanup);
  return next;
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

async function compactLedgerUnderLock(
  archiveChatsDir: string,
  filePath: string,
  entries: ReadonlyMap<string, string>,
  assertCanCommit: () => void,
): Promise<void> {
  const existingSessionIds = new Set<string>();
  try {
    const fileNames = await fs.readdir(archiveChatsDir);
    for (const name of fileNames) {
      if (!ARCHIVE_SESSION_FILE_PATTERN.test(name)) continue;
      existingSessionIds.add(
        normalizeArchiveSessionId(name.slice(0, -'.jsonl'.length)),
      );
    }
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }

  const lines: string[] = [];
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
  const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  await atomicWriteFile(filePath, content, {
    mode: ARCHIVE_METADATA_FILE_MODE,
    forceMode: true,
    assertCanCommit,
  });
}

export interface RecordSessionArchivedOptions {
  archivedAt?: string;
  preserveExisting?: boolean;
  assertCanCommit?: () => void;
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
  const filePath = archiveMetadataPath(archiveChatsDir);

  await enqueueLedgerMutation(
    filePath,
    async (assertCanCommit) => {
      assertCanCommit();
      const existingContent = await readLedger(filePath);
      const parsed = existingContent ?? {
        entries: new Map<string, string>(),
        totalLines: 0,
      };
      if (options.preserveExisting && parsed.entries.has(normalizedId)) {
        return;
      }
      const existed = existingContent !== undefined;
      const line = `${existingContent?.needsNewline ? '\n' : ''}${JSON.stringify(
        {
          v: 1,
          op: 'archive',
          sessionId: normalizedId,
          archivedAt,
        },
      )}\n`;
      assertCanCommit();
      await fs.appendFile(filePath, line, {
        encoding: 'utf8',
        mode: ARCHIVE_METADATA_FILE_MODE,
      });
      if (!existed) {
        await tryRestrictPermissions(filePath);
      }
      parsed.entries.set(normalizedId, archivedAt);
      const totalLines = parsed.totalLines + 1;
      const byteLength =
        (existingContent?.byteLength ?? 0) + Buffer.byteLength(line, 'utf8');
      if (shouldCompactLedger(totalLines, parsed.entries.size, byteLength)) {
        await compactLedgerUnderLock(
          archiveChatsDir,
          filePath,
          parsed.entries,
          assertCanCommit,
        );
      }
    },
    options.assertCanCommit,
  );
}

export interface ClearSessionArchivedOptions {
  assertCanCommit?: () => void;
}

export async function clearSessionArchived(
  archiveChatsDir: string,
  sessionId: string,
  options: ClearSessionArchivedOptions = {},
): Promise<void> {
  const normalizedId = normalizeArchiveSessionId(sessionId);
  if (!normalizedId) return;
  const filePath = archiveMetadataPath(archiveChatsDir);
  if (!existsSync(filePath) && !mutationQueue.has(path.resolve(filePath))) {
    return;
  }

  await enqueueLedgerMutation(
    filePath,
    async (assertCanCommit) => {
      assertCanCommit();
      const parsed = await readLedger(filePath);
      if (!parsed) return;
      if (!parsed.entries.has(normalizedId)) {
        return;
      }
      const line = `${parsed.needsNewline ? '\n' : ''}${JSON.stringify({
        v: 1,
        op: 'clear',
        sessionId: normalizedId,
      })}\n`;
      assertCanCommit();
      await fs.appendFile(filePath, line, {
        encoding: 'utf8',
        mode: ARCHIVE_METADATA_FILE_MODE,
      });
      parsed.entries.delete(normalizedId);
      const totalLines = parsed.totalLines + 1;
      const byteLength = parsed.byteLength + Buffer.byteLength(line, 'utf8');
      if (shouldCompactLedger(totalLines, parsed.entries.size, byteLength)) {
        await compactLedgerUnderLock(
          archiveChatsDir,
          filePath,
          parsed.entries,
          assertCanCommit,
        );
      }
    },
    options.assertCanCommit,
  );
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
): Promise<void> {
  try {
    assertCanCommit?.();
    if (op === 'clear') {
      await clearSessionArchived(archiveChatsDir, sessionId, {
        assertCanCommit,
      });
    } else {
      await recordSessionArchived(archiveChatsDir, sessionId, {
        preserveExisting: op === 'archive-keep',
        assertCanCommit,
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

export function createSessionArchiveMetaHelper(
  getArchiveDir: () => string,
  warn: (message: string) => void,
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
      );
    },
    keep(sessionId: string, assertCanCommit?: () => void): Promise<void> {
      return syncBestEffort(
        'archive-keep',
        getArchiveDir(),
        sessionId,
        warn,
        assertCanCommit,
      );
    },
    del(sessionId: string, assertCanCommit?: () => void): Promise<void> {
      return syncBestEffort(
        'clear',
        getArchiveDir(),
        sessionId,
        warn,
        assertCanCommit,
      );
    },
  };
}
