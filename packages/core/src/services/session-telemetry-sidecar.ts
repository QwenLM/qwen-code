/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {
  atomicWriteFile,
  atomicWriteFileSync,
} from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  openNoFollow,
  openNoFollowWrite,
  openSyncNoFollow,
} from '../utils/no-follow-open.js';
import { serializeFileOperation } from '../omni/json-cache-file.js';
import type { RootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import { isLifecycleUiTelemetryEvent } from '../utils/transcript-records.js';
import {
  telemetryRecordIdentity,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type {
  ChatRecord,
  UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import {
  SessionWriterUnavailableError,
  type SessionWriterLease,
} from './session-writer-lease.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';

export const SESSION_TELEMETRY_SIDECAR_SUFFIX = '.telemetry.json';

const debugLogger = createDebugLogger('SESSION_TELEMETRY_SIDECAR');

const SIDECAR_CACHE_MAX_ENTRIES = 64;
const SIDECAR_CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024;
const SIDECAR_CACHE_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const SIDECAR_CACHE_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const SIDECAR_FINGERPRINT_BYTES = 64;

interface TelemetrySidecarCacheEntry {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  parsedBytes: number;
  headFingerprint: Buffer;
  tailFingerprint: Buffer;
  records: ChatRecord[];
  hookRecordsByPromptId: Map<string, ChatRecord[]>;
  estimatedBytes: number;
}

const telemetrySidecarCache = new Map<string, TelemetrySidecarCacheEntry>();
const inFlightSidecarLoads = new Map<string, Promise<void>>();
let telemetrySidecarCacheTotalBytes = 0;
let sidecarInvalidationGeneration = 0;

let sidecarCacheStatsForTest = {
  hits: 0,
  incrementalReads: 0,
  fullReads: 0,
  bytesReadTotal: 0,
};

function cacheKeyForSidecar(filePath: string): string {
  return path.resolve(filePath);
}

function deleteSidecarCacheEntry(key: string): void {
  const existing = telemetrySidecarCache.get(key);
  if (!existing) return;
  telemetrySidecarCache.delete(key);
  telemetrySidecarCacheTotalBytes = Math.max(
    0,
    telemetrySidecarCacheTotalBytes - existing.estimatedBytes,
  );
}

function invalidateSessionTelemetrySidecarCache(filePath: string): void {
  sidecarInvalidationGeneration += 1;
  deleteSidecarCacheEntry(cacheKeyForSidecar(filePath));
}

function touchSidecarCacheEntry(
  key: string,
  entry: TelemetrySidecarCacheEntry,
): void {
  telemetrySidecarCache.delete(key);
  telemetrySidecarCache.set(key, entry);
}

function evictSidecarCacheIfNeeded(protectedKey?: string): void {
  for (const [key] of telemetrySidecarCache) {
    if (
      telemetrySidecarCache.size <= SIDECAR_CACHE_MAX_ENTRIES &&
      telemetrySidecarCacheTotalBytes <= SIDECAR_CACHE_MAX_TOTAL_BYTES
    ) {
      break;
    }
    if (key === protectedKey) continue;
    deleteSidecarCacheEntry(key);
  }
}

function putSidecarCacheEntry(
  key: string,
  entry: TelemetrySidecarCacheEntry,
): void {
  deleteSidecarCacheEntry(key);
  if (entry.estimatedBytes > SIDECAR_CACHE_MAX_ENTRY_BYTES) {
    return;
  }
  telemetrySidecarCache.set(key, entry);
  telemetrySidecarCacheTotalBytes += entry.estimatedBytes;
  evictSidecarCacheIfNeeded(key);
}

export function clearSessionTelemetrySidecarCacheForTest(): void {
  sidecarInvalidationGeneration += 1;
  telemetrySidecarCache.clear();
  telemetrySidecarCacheTotalBytes = 0;
  sidecarCacheStatsForTest = {
    hits: 0,
    incrementalReads: 0,
    fullReads: 0,
    bytesReadTotal: 0,
  };
}

export function getSessionTelemetrySidecarCacheStatsForTest(): {
  entries: number;
  totalBytes: number;
  hits: number;
  incrementalReads: number;
  fullReads: number;
  bytesReadTotal: number;
} {
  return {
    entries: telemetrySidecarCache.size,
    totalBytes: telemetrySidecarCacheTotalBytes,
    ...sidecarCacheStatsForTest,
  };
}

export async function statSessionTelemetrySidecar(
  filePath: string,
): Promise<{ exists: boolean; signature: string }> {
  try {
    const st = await fsPromises.lstat(filePath);
    if (!st.isFile()) {
      return { exists: false, signature: 'none' };
    }
    return {
      exists: true,
      signature: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
    };
  } catch {
    return { exists: false, signature: 'none' };
  }
}

function extractHookLifecyclePromptId(record: ChatRecord): string | undefined {
  const uiEvent = (record.systemPayload as UiTelemetryRecordPayload | undefined)
    ?.uiEvent as { 'event.name'?: unknown; promptId?: unknown } | undefined;
  if (
    uiEvent?.['event.name'] === 'hook_lifecycle' &&
    typeof uiEvent.promptId === 'string' &&
    uiEvent.promptId.length > 0
  ) {
    return uiEvent.promptId;
  }
  return undefined;
}

function indexHookRecord(
  map: Map<string, ChatRecord[]>,
  record: ChatRecord,
): void {
  const promptId = extractHookLifecyclePromptId(record);
  if (promptId === undefined) return;
  let list = map.get(promptId);
  if (!list) {
    list = [];
    map.set(promptId, list);
  }
  list.push(record);
}

function parseSidecarChunkBuffer(
  buffer: Buffer,
  filePath: string,
): {
  completeLength: number;
  completeRecords: ChatRecord[];
  completeEstimatedBytes: number;
  trailingRecords: ChatRecord[];
} {
  const lastNewline = buffer.lastIndexOf(0x0a);
  const completeLength = lastNewline >= 0 ? lastNewline + 1 : 0;
  const completeRecords: ChatRecord[] = [];
  let completeEstimatedBytes = 0;

  if (completeLength > 0) {
    const completeText = buffer.subarray(0, completeLength).toString('utf8');
    for (const rawLine of completeText.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        trimmed,
        filePath,
      )) {
        if (isTelemetryRecord(record)) {
          completeRecords.push(record);
          completeEstimatedBytes +=
            Buffer.byteLength(trimmed, 'utf8') * 3 + 128;
        }
      }
    }
  }

  const trailingRecords: ChatRecord[] = [];
  if (completeLength < buffer.length) {
    const trailingText = buffer
      .subarray(completeLength)
      .toString('utf8')
      .trim();
    if (trailingText.length > 0) {
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        trailingText,
        filePath,
      )) {
        if (isTelemetryRecord(record)) {
          trailingRecords.push(record);
        }
      }
    }
  }

  return {
    completeLength,
    completeRecords,
    completeEstimatedBytes,
    trailingRecords,
  };
}

async function readExactRange(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buf,
      filled,
      length - filled,
      offset + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  sidecarCacheStatsForTest.bytesReadTotal += filled;
  return buf.subarray(0, filled);
}

async function verifySidecarFingerprints(
  handle: FileHandle,
  entry: TelemetrySidecarCacheEntry,
): Promise<boolean> {
  if (entry.parsedBytes === 0) return true;
  const fpLen = Math.min(SIDECAR_FINGERPRINT_BYTES, entry.parsedBytes);
  const head = await readExactRange(handle, 0, fpLen);
  if (!head.equals(entry.headFingerprint)) return false;
  if (entry.parsedBytes <= SIDECAR_FINGERPRINT_BYTES) return true;
  const tail = await readExactRange(handle, entry.parsedBytes - fpLen, fpLen);
  return tail.equals(entry.tailFingerprint);
}

type CachedSidecarLoadResult =
  | { kind: 'empty' }
  | { kind: 'stream' }
  | {
      kind: 'loaded';
      records: readonly ChatRecord[];
      hookRecordsByPromptId: ReadonlyMap<string, readonly ChatRecord[]>;
      trailingRecords: readonly ChatRecord[];
    };

async function loadCachedTelemetrySidecar(
  filePath: string,
  options?: { throwOnReadError?: boolean },
): Promise<CachedSidecarLoadResult> {
  const key = cacheKeyForSidecar(filePath);

  while (true) {
    const existing = telemetrySidecarCache.get(key);

    // Fast non-following stat check: skip open() for absent sidecars and avoid
    // async fsPromises.lstat/open syscalls on unchanged cache hits. Symlinks
    // (including dangling ones) and non-regular files fall through to
    // openNoFollow for uniform ELOOP / non-blocking handling.
    try {
      const lstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!lstat) {
        deleteSidecarCacheEntry(key);
        return { kind: 'empty' };
      }
      if (lstat.isFile()) {
        if (
          existing &&
          existing.dev === lstat.dev &&
          existing.ino === lstat.ino &&
          existing.size === lstat.size &&
          existing.mtimeMs === lstat.mtimeMs &&
          existing.ctimeMs === lstat.ctimeMs &&
          existing.parsedBytes === lstat.size
        ) {
          touchSidecarCacheEntry(key, existing);
          sidecarCacheStatsForTest.hits += 1;
          return {
            kind: 'loaded',
            records: existing.records,
            hookRecordsByPromptId: existing.hookRecordsByPromptId,
            trailingRecords: [],
          };
        }
        if (lstat.size > SIDECAR_CACHE_MAX_FILE_BYTES) {
          deleteSidecarCacheEntry(key);
          return { kind: 'stream' };
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        deleteSidecarCacheEntry(key);
        return { kind: 'empty' };
      }
      // Fall through to openNoFollow for uniform error handling.
    }

    const inFlight = inFlightSidecarLoads.get(key);
    if (inFlight) {
      await inFlight;
      continue;
    }

    let releaseInFlight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    inFlightSidecarLoads.set(key, gate);

    let handle: FileHandle | undefined;
    try {
      const generationBefore = sidecarInvalidationGeneration;
      const current = telemetrySidecarCache.get(key);
      handle = await openNoFollow(filePath, { nonBlocking: true });
      const stat = await handle.stat();
      if (!stat.isFile()) {
        deleteSidecarCacheEntry(key);
        return { kind: 'empty' };
      }
      if (stat.size > SIDECAR_CACHE_MAX_FILE_BYTES) {
        deleteSidecarCacheEntry(key);
        return { kind: 'stream' };
      }

      // Out-of-contract same-size in-place rewrites move mtime/ctime without
      // touching the head/tail fingerprints; they must force a full reread.
      const sameSizeRewrite =
        current !== undefined &&
        stat.size === current.size &&
        (stat.mtimeMs !== current.mtimeMs || stat.ctimeMs !== current.ctimeMs);
      const canIncremental =
        current !== undefined &&
        !sameSizeRewrite &&
        current.dev === stat.dev &&
        current.ino === stat.ino &&
        stat.size >= current.size &&
        stat.mtimeMs >= current.mtimeMs &&
        current.parsedBytes <= stat.size &&
        (await verifySidecarFingerprints(handle, current));

      if (canIncremental && current) {
        const deltaLength = stat.size - current.parsedBytes;
        const deltaBuf = await readExactRange(
          handle,
          current.parsedBytes,
          deltaLength,
        );
        const parsed = parseSidecarChunkBuffer(deltaBuf, filePath);
        const prevEstimated = current.estimatedBytes;
        for (const rec of parsed.completeRecords) {
          current.records.push(rec);
          indexHookRecord(current.hookRecordsByPromptId, rec);
        }
        if (parsed.completeLength > 0) {
          const nextParsedBytes = current.parsedBytes + parsed.completeLength;
          const fpLen = Math.min(SIDECAR_FINGERPRINT_BYTES, nextParsedBytes);
          if (current.parsedBytes < SIDECAR_FINGERPRINT_BYTES) {
            current.headFingerprint = await readExactRange(handle, 0, fpLen);
          }
          if (parsed.completeLength >= SIDECAR_FINGERPRINT_BYTES) {
            current.tailFingerprint = Buffer.from(
              deltaBuf.subarray(
                parsed.completeLength - SIDECAR_FINGERPRINT_BYTES,
                parsed.completeLength,
              ),
            );
          } else {
            current.tailFingerprint = await readExactRange(
              handle,
              nextParsedBytes - fpLen,
              fpLen,
            );
          }
          current.parsedBytes = nextParsedBytes;
        }
        current.size = stat.size;
        current.mtimeMs = stat.mtimeMs;
        current.ctimeMs = stat.ctimeMs;
        current.estimatedBytes = prevEstimated + parsed.completeEstimatedBytes;
        sidecarCacheStatsForTest.incrementalReads += 1;

        // Per-entry invalidation stamp: the map identity of the entry captured
        // at load start proves THIS entry was never removed, so an unrelated
        // session bumping the global generation must not skip its accounting.
        const entryStillCached = telemetrySidecarCache.get(key) === current;
        if (entryStillCached) {
          telemetrySidecarCacheTotalBytes = Math.max(
            0,
            telemetrySidecarCacheTotalBytes -
              prevEstimated +
              current.estimatedBytes,
          );
          if (current.estimatedBytes > SIDECAR_CACHE_MAX_ENTRY_BYTES) {
            deleteSidecarCacheEntry(key);
          } else {
            touchSidecarCacheEntry(key, current);
            evictSidecarCacheIfNeeded(key);
          }
        }
        return {
          kind: 'loaded',
          records: current.records,
          hookRecordsByPromptId: current.hookRecordsByPromptId,
          trailingRecords: parsed.trailingRecords,
        };
      }

      // Full read (first load, truncated, replaced inode, mtime rollback, or
      // in-place overwrite detected via fingerprint mismatch).
      const fullBuf = await readExactRange(handle, 0, stat.size);
      const parsed = parseSidecarChunkBuffer(fullBuf, filePath);
      const hookRecordsByPromptId = new Map<string, ChatRecord[]>();
      for (const rec of parsed.completeRecords) {
        indexHookRecord(hookRecordsByPromptId, rec);
      }
      const fpLen = Math.min(SIDECAR_FINGERPRINT_BYTES, parsed.completeLength);
      const headFingerprint =
        fpLen > 0 ? Buffer.from(fullBuf.subarray(0, fpLen)) : Buffer.alloc(0);
      const tailFingerprint =
        fpLen > 0
          ? Buffer.from(
              fullBuf.subarray(
                parsed.completeLength - fpLen,
                parsed.completeLength,
              ),
            )
          : Buffer.alloc(0);
      const entry: TelemetrySidecarCacheEntry = {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        parsedBytes: parsed.completeLength,
        headFingerprint,
        tailFingerprint,
        records: parsed.completeRecords,
        hookRecordsByPromptId,
        estimatedBytes: parsed.completeEstimatedBytes + 256,
      };
      sidecarCacheStatsForTest.fullReads += 1;
      if (sidecarInvalidationGeneration === generationBefore) {
        putSidecarCacheEntry(key, entry);
      }
      return {
        kind: 'loaded',
        records: entry.records,
        hookRecordsByPromptId: entry.hookRecordsByPromptId,
        trailingRecords: parsed.trailingRecords,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        deleteSidecarCacheEntry(key);
        return { kind: 'empty' };
      }
      if (options?.throwOnReadError) {
        throw error;
      }
      if (code !== 'ELOOP') {
        debugLogger.debug(
          `Failed to read telemetry sidecar ${filePath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      deleteSidecarCacheEntry(key);
      return { kind: 'empty' };
    } finally {
      await handle?.close().catch(() => undefined);
      if (inFlightSidecarLoads.get(key) === gate) {
        inFlightSidecarLoads.delete(key);
      }
      releaseInFlight();
    }
  }
}

export interface TelemetrySidecarLegacyGeneration {
  readonly filePath: string;
  readonly value?: string | undefined;
  readonly readIdentity?: SessionArchiveReadIdentity;
}

export function sessionTelemetrySidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_TELEMETRY_SIDECAR_SUFFIX}`);
}

export function sessionTelemetrySidecarPathForTranscript(
  transcriptPath: string,
): string {
  const sessionId = path.basename(transcriptPath, '.jsonl');
  return sessionTelemetrySidecarPath(path.dirname(transcriptPath), sessionId);
}

export function probeSessionTelemetrySidecar(transcriptPath: string): {
  exists: boolean;
  mtimeMs: number | undefined;
} {
  const sidecarPath = sessionTelemetrySidecarPathForTranscript(transcriptPath);
  try {
    const stats = fs.lstatSync(sidecarPath, { throwIfNoEntry: false });
    if (stats === undefined) {
      return { exists: false, mtimeMs: undefined };
    }
    if (stats.isFile()) {
      return { exists: true, mtimeMs: stats.mtimeMs };
    }
    return { exists: fs.existsSync(sidecarPath), mtimeMs: undefined };
  } catch {
    return { exists: false, mtimeMs: undefined };
  }
}

export function hasSessionTelemetrySidecar(transcriptPath: string): boolean {
  try {
    return fs.existsSync(
      sessionTelemetrySidecarPathForTranscript(transcriptPath),
    );
  } catch {
    return false;
  }
}

function isTelemetryRecord(record: ChatRecord): boolean {
  return record.type === 'system' && record.subtype === 'ui_telemetry';
}

export async function forEachSessionTelemetrySidecarRecord(
  filePath: string,
  onRecord: (record: ChatRecord) => void,
  options?: {
    lineFilter?: (rawLine: string) => boolean;
    throwOnReadError?: boolean;
  },
): Promise<void> {
  if (!fs.existsSync(filePath)) return;
  let handle: FileHandle | undefined;
  let stream: fs.ReadStream | undefined;
  let rl: readline.Interface | undefined;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    stream = handle.createReadStream({ autoClose: false });
    rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      if (!rawLine.trim()) continue;
      if (options?.lineFilter && !options.lineFilter(rawLine)) continue;
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        rawLine,
        filePath,
      )) {
        if (isTelemetryRecord(record)) onRecord(record);
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options?.throwOnReadError) {
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    } else if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
      debugLogger.debug(
        `Failed to read telemetry sidecar ${filePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } finally {
    rl?.close();
    stream?.destroy();
    await handle?.close().catch(() => undefined);
  }
}

export async function readSessionTelemetrySidecarRecords(
  filePath: string,
  filter?: (record: ChatRecord) => boolean,
  options?: {
    lineFilter?: (rawLine: string) => boolean;
    throwOnReadError?: boolean;
  },
): Promise<ChatRecord[]> {
  if (!options?.lineFilter) {
    const loaded = await loadCachedTelemetrySidecar(filePath, options);
    if (loaded.kind === 'empty') return [];
    if (loaded.kind === 'loaded') {
      const records: ChatRecord[] = [];
      for (const record of loaded.records) {
        if (!filter || filter(record)) records.push(record);
      }
      for (const record of loaded.trailingRecords) {
        if (!filter || filter(record)) records.push(record);
      }
      return records;
    }
  }
  const records: ChatRecord[] = [];
  await forEachSessionTelemetrySidecarRecord(
    filePath,
    (record) => {
      if (!filter || filter(record)) records.push(record);
    },
    options,
  );
  return records;
}

export async function readSessionTelemetrySidecarHookRecords(
  filePath: string,
  sessionId: string,
  promptId: string,
): Promise<ChatRecord[]> {
  const loaded = await loadCachedTelemetrySidecar(filePath);
  if (loaded.kind === 'empty') return [];
  if (loaded.kind === 'loaded') {
    const matched: ChatRecord[] = [];
    const indexed = loaded.hookRecordsByPromptId.get(promptId);
    if (indexed) {
      for (const record of indexed) {
        if (record.sessionId === sessionId) matched.push(record);
      }
    }
    for (const record of loaded.trailingRecords) {
      if (
        record.sessionId === sessionId &&
        extractHookLifecyclePromptId(record) === promptId
      ) {
        matched.push(record);
      }
    }
    return matched;
  }
  return readSessionTelemetrySidecarRecords(
    filePath,
    (record) =>
      record.sessionId === sessionId &&
      extractHookLifecyclePromptId(record) === promptId,
    { lineFilter: (rawLine) => rawLine.includes('hook_lifecycle') },
  );
}

export function isTelemetryRecordDeleted(
  record: ChatRecord,
  deletedTelemetry: TelemetryDeletionIds | undefined,
  resolveRootAgentToolOwner?: RootAgentToolOwnerResolver,
): boolean {
  if (
    !deletedTelemetry?.deletedTelemetryPromptIds?.length &&
    !deletedTelemetry?.deletedTelemetryAgentLaunchIds?.length
  ) {
    return false;
  }
  const { promptId, legacyLaunchId } = telemetryRecordIdentity(
    record,
    resolveRootAgentToolOwner,
  );
  if (promptId !== undefined) {
    return Boolean(
      deletedTelemetry.deletedTelemetryPromptIds?.includes(promptId),
    );
  }
  return (
    legacyLaunchId !== undefined &&
    Boolean(
      deletedTelemetry.deletedTelemetryAgentLaunchIds?.includes(legacyLaunchId),
    )
  );
}

/**
 * Keeps only sidecar telemetry written on the active conversation branch and
 * not covered by a deletion tombstone. `parentUuid` is the main transcript
 * tail the event was recorded against, so rewound branches detach naturally.
 */
export function filterActiveTelemetrySidecarRecords(
  records: readonly ChatRecord[],
  options: {
    sessionId?: string;
    activeUuids?: ReadonlySet<string>;
    deletedTelemetry?: TelemetryDeletionIds;
    resolveRootAgentToolOwner?: RootAgentToolOwnerResolver;
  },
): ChatRecord[] {
  const {
    sessionId,
    activeUuids,
    deletedTelemetry,
    resolveRootAgentToolOwner,
  } = options;
  return records.filter((record) => {
    if (sessionId !== undefined && record.sessionId !== sessionId) return false;
    if (
      activeUuids !== undefined &&
      record.parentUuid !== null &&
      !activeUuids.has(record.parentUuid)
    ) {
      return false;
    }
    return !isTelemetryRecordDeleted(
      record,
      deletedTelemetry,
      resolveRootAgentToolOwner,
    );
  });
}

export function collectReplayUiTelemetryEvents(
  records: readonly ChatRecord[],
): UiEvent[] {
  const events: UiEvent[] = [];
  for (const record of records) {
    const uiEvent = (
      record.systemPayload as UiTelemetryRecordPayload | undefined
    )?.uiEvent;
    if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
      events.push(uiEvent as UiEvent);
    }
  }
  return events;
}

/**
 * Selects sidecar telemetry whose anchor record is present in a transcript
 * page. Anchors absent from the page belong to other pages (or abandoned
 * branches) and are left for the page that carries them.
 */
export function selectPageTelemetrySidecarRecords(
  sidecarRecords: readonly ChatRecord[],
  pageRecords: readonly ChatRecord[],
  sessionId?: string,
): ChatRecord[] {
  const pageUuids = new Set(pageRecords.map((record) => record.uuid));
  const pageHasRoot = pageRecords.some((record) => record.parentUuid === null);
  return sidecarRecords.filter((record) => {
    if (sessionId !== undefined && record.sessionId !== sessionId) return false;
    if (record.parentUuid === null) return pageHasRoot;
    return pageUuids.has(record.parentUuid);
  });
}

/**
 * Inserts sidecar telemetry after the main-chain record it was anchored to,
 * preserving sidecar append order for events sharing an anchor.
 */
export function mergeTelemetryRecordsIntoMessages(
  messages: readonly ChatRecord[],
  sidecarRecords: readonly ChatRecord[],
): ChatRecord[] {
  if (sidecarRecords.length === 0) return [...messages];
  const afterAnchor = new Map<string | null, ChatRecord[]>();
  for (const record of sidecarRecords) {
    const anchor = record.parentUuid ?? null;
    const bucket = afterAnchor.get(anchor) ?? [];
    bucket.push(record);
    afterAnchor.set(anchor, bucket);
  }
  const merged: ChatRecord[] = [];
  const leading = afterAnchor.get(null);
  if (leading) merged.push(...leading);
  for (const message of messages) {
    merged.push(message);
    const bucket = afterAnchor.get(message.uuid);
    if (bucket) merged.push(...bucket);
  }
  return merged;
}

async function openTelemetrySidecarForAppend(
  filePath: string,
): Promise<FileHandle> {
  try {
    return await openNoFollowWrite(filePath, {
      access: 'append',
      createExclusive: false,
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      return await openNoFollowWrite(filePath, {
        access: 'append',
        createExclusive: true,
        mode: 0o600,
      });
    } catch (createError) {
      if ((createError as NodeJS.ErrnoException).code === 'EEXIST') {
        return openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: false,
          mode: 0o600,
        });
      }
      throw createError;
    }
  }
}

export async function appendFencedSessionTelemetrySidecarRecord(
  sidecarPath: string,
  record: ChatRecord,
  lease?: SessionWriterLease,
  generation?: TelemetrySidecarLegacyGeneration,
): Promise<void> {
  const line = `${JSON.stringify(record)}\n`;
  const commit = async (assertCanCommit: () => void): Promise<void> => {
    await serializeFileOperation(path.resolve(sidecarPath), async () => {
      assertCanCommit();
      await fsPromises.mkdir(path.dirname(sidecarPath), { recursive: true });
      const handle = await openTelemetrySidecarForAppend(sidecarPath);
      try {
        assertCanCommit();
        await handle.writeFile(line, 'utf8');
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  };
  if (lease) {
    await lease.assertOwnedAndUnchanged();
    await commit(() => {
      if (lease.isReleased) throw new SessionWriterUnavailableError();
    });
    return;
  }
  if (!generation) {
    throw new SessionWriterUnavailableError();
  }
  const lock = await acquireSessionArchiveWriteLock(generation.filePath, {
    retryContention: true,
  });
  try {
    lock.assertHeld();
    assertSessionArchiveGeneration(
      generation.filePath,
      generation.value,
      generation.readIdentity,
    );
    await commit(() => lock.assertHeld());
  } finally {
    await lock.release();
  }
}

async function writeSessionTelemetrySidecarRecordsUnlocked(
  filePath: string,
  records: readonly ChatRecord[],
): Promise<void> {
  if (records.length === 0) {
    removeSessionTelemetrySidecar(filePath);
    return;
  }
  const payload = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, payload, { mode: 0o600, noFollow: true });
  invalidateSessionTelemetrySidecarCache(filePath);
}

export async function writeSessionTelemetrySidecarRecords(
  filePath: string,
  records: readonly ChatRecord[],
): Promise<void> {
  await serializeFileOperation(path.resolve(filePath), () =>
    writeSessionTelemetrySidecarRecordsUnlocked(filePath, records),
  );
}

export async function pruneSessionTelemetrySidecar(
  filePath: string,
  isRemoved: (record: ChatRecord) => boolean,
): Promise<boolean> {
  return serializeFileOperation(path.resolve(filePath), async () => {
    let handle: FileHandle | undefined;
    try {
      handle = await openNoFollow(filePath, { nonBlocking: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    await handle.close().catch(() => undefined);
    const records = await readSessionTelemetrySidecarRecords(filePath);
    const kept = records.filter((record) => !isRemoved(record));
    if (kept.length === records.length) return false;
    await writeSessionTelemetrySidecarRecordsUnlocked(filePath, kept);
    return true;
  });
}

export function removeSessionTelemetrySidecar(filePath: string): void {
  invalidateSessionTelemetrySidecarCache(filePath);
  try {
    fs.rmSync(filePath, { force: true });
  } catch (error) {
    debugLogger.warn(
      `Failed to remove telemetry sidecar ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function moveSessionTelemetrySidecar(from: string, to: string): void {
  if (path.resolve(from) === path.resolve(to)) return;
  invalidateSessionTelemetrySidecarCache(from);
  invalidateSessionTelemetrySidecarCache(to);
  const clearRegularTarget = () => {
    try {
      const targetStats = fs.lstatSync(to, { throwIfNoEntry: false });
      if (targetStats?.isFile()) {
        removeSessionTelemetrySidecar(to);
      }
    } catch {
      // Best-effort cleanup of stale destination sidecar.
    }
  };
  let stats: fs.Stats | undefined;
  try {
    stats = fs.lstatSync(from, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      clearRegularTarget();
      return;
    }
    throw error;
  }
  if (!stats?.isFile()) {
    clearRegularTarget();
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      clearRegularTarget();
      return;
    }
    if (code !== 'EXDEV') throw error;
    let fd: number | undefined;
    let buf: Buffer | undefined;
    try {
      fd = openSyncNoFollow(from, { nonBlocking: true });
      if (fs.fstatSync(fd).isFile()) {
        buf = fs.readFileSync(fd);
      }
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
        clearRegularTarget();
        return;
      }
      throw readError;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort descriptor cleanup.
        }
      }
    }
    if (!buf) {
      clearRegularTarget();
      return;
    }
    atomicWriteFileSync(to, buf, { mode: 0o600, noFollow: true });
    try {
      fs.unlinkSync(from);
    } catch (unlinkError) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // Best-effort rollback of destination copy.
      }
      throw unlinkError;
    }
  }
}
