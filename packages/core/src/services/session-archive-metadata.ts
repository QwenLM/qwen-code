/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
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

const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: () => {
    // Stale-lock takeover is expected after a crashed holder; allow the
    // mutation to proceed rather than throwing from the background timer.
  },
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

export function parseArchiveMetadataContent(raw: string): {
  entries: Map<string, string>;
  totalLines: number;
} {
  const entries = new Map<string, string>();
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

async function readLedgerText(
  filePath: string,
  options: { signal?: AbortSignal; maxBytes?: number } = {},
): Promise<{ raw: string; byteLength: number } | undefined> {
  const { signal } = options;
  const maxBytes = options.maxBytes ?? ARCHIVE_METADATA_MAX_READ_BYTES;
  signal?.throwIfAborted();
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    signal?.throwIfAborted();
    const stats = await handle.stat();
    signal?.throwIfAborted();
    if (!stats.isFile() || stats.size === 0) {
      return { raw: '', byteLength: 0 };
    }
    const truncated = stats.size > maxBytes;
    const bytesToRead = truncated ? maxBytes : stats.size;
    const startOffset = truncated ? stats.size - maxBytes : 0;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        bytesToRead - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    let raw = buffer.subarray(0, totalRead).toString('utf8');
    if (truncated) {
      // Drop the leading partial line when reading the tail window of an
      // oversized ledger so JSON parsing starts on a complete record boundary.
      const firstNewline = raw.indexOf('\n');
      raw = firstNewline === -1 ? '' : raw.slice(firstNewline + 1);
    }
    return { raw, byteLength: stats.size };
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
    const content = await readLedgerText(filePath, {
      signal: options.signal,
    });
    if (!content) return new Map();
    return parseArchiveMetadataContent(content.raw).entries;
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
  run: () => Promise<T>,
): Promise<T> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const lockPath = path.join(await fs.realpath(dir), path.basename(filePath));
  const release = await lockfile.lock(lockPath, {
    ...LOCK_OPTIONS,
    realpath: false,
  });
  try {
    return await run();
  } finally {
    try {
      await release();
    } catch {
      // Already released or compromised — never fail the mutation for teardown.
    }
  }
}

function enqueueLedgerMutation<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = mutationQueue.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => withLedgerLock(filePath, run));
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

function ledgerAppendPrefix(
  content: { raw: string; byteLength: number } | undefined,
): string {
  // A crash mid-append can leave a final line without its newline. Appending
  // straight onto it would merge the new record into that malformed line,
  // where the parser skips both.
  return content && content.byteLength > 0 && !content.raw.endsWith('\n')
    ? '\n'
    : '';
}

function shouldCompactLedger(
  totalLines: number,
  liveEntries: number,
  byteLength: number,
): boolean {
  return (
    (totalLines > ARCHIVE_METADATA_COMPACT_MIN_LINES &&
      totalLines > liveEntries * ARCHIVE_METADATA_COMPACT_LINE_MULTIPLIER) ||
    byteLength > ARCHIVE_METADATA_COMPACT_MAX_BYTES
  );
}

async function compactLedgerUnderLock(
  archiveChatsDir: string,
  filePath: string,
  assertCanCommit?: () => void,
): Promise<void> {
  // A destructive rewrite must see every record, so compaction re-reads in
  // full under the lock instead of trusting a map handed in by a caller.
  const full = await readLedgerText(filePath, {
    maxBytes: Number.POSITIVE_INFINITY,
  });
  const entries = full
    ? parseArchiveMetadataContent(full.raw).entries
    : new Map<string, string>();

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
    ...(assertCanCommit ? { assertCanCommit } : {}),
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

  await enqueueLedgerMutation(filePath, async () => {
    options.assertCanCommit?.();
    // Deciding whether to preserve an existing timestamp must see every live
    // record; the bounded tail window drops the oldest ones of an oversized
    // ledger and would let conflict repair overwrite them.
    const existingContent = await readLedgerText(filePath, {
      maxBytes: Number.POSITIVE_INFINITY,
    });
    const parsed = existingContent
      ? parseArchiveMetadataContent(existingContent.raw)
      : { entries: new Map<string, string>(), totalLines: 0 };
    if (options.preserveExisting && parsed.entries.has(normalizedId)) {
      return;
    }
    const existed = existingContent !== undefined;
    const line = `${ledgerAppendPrefix(existingContent)}${JSON.stringify({
      v: 1,
      op: 'archive',
      sessionId: normalizedId,
      archivedAt,
    })}\n`;
    options.assertCanCommit?.();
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
        options.assertCanCommit,
      );
    }
  });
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
  if (!existsSync(filePath)) return;

  await enqueueLedgerMutation(filePath, async () => {
    options.assertCanCommit?.();
    // Deciding whether a clear is needed must see every live record, or an
    // entry outside the bounded tail window would survive an unarchive.
    const existingContent = await readLedgerText(filePath, {
      maxBytes: Number.POSITIVE_INFINITY,
    });
    if (!existingContent) return;
    const parsed = parseArchiveMetadataContent(existingContent.raw);
    if (!parsed.entries.has(normalizedId)) {
      return;
    }
    const line = `${ledgerAppendPrefix(existingContent)}${JSON.stringify({
      v: 1,
      op: 'clear',
      sessionId: normalizedId,
    })}\n`;
    options.assertCanCommit?.();
    await fs.appendFile(filePath, line, {
      encoding: 'utf8',
      mode: ARCHIVE_METADATA_FILE_MODE,
    });
    parsed.entries.delete(normalizedId);
    const totalLines = parsed.totalLines + 1;
    const byteLength =
      existingContent.byteLength + Buffer.byteLength(line, 'utf8');
    if (shouldCompactLedger(totalLines, parsed.entries.size, byteLength)) {
      await compactLedgerUnderLock(
        archiveChatsDir,
        filePath,
        options.assertCanCommit,
      );
    }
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
