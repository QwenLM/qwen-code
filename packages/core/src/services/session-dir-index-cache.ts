/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';

const MAX_CHATS_DIR_CACHE_ENTRIES = 32;
// Byte budgets mirror the transcript index cache pattern
// (ACP_CHILD_INDEX_CACHE_MAX_BYTES / ACP_CHILD_INDEX_CACHE_OVERSIZED_MAX_BYTES
// in session/idle-session-hibernation.ts): entries up to the shared budget
// share it, larger entries get their own oversized budget, and a single
// directory estimated above the oversized budget is never cached.
const CHATS_DIR_INDEX_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const CHATS_DIR_INDEX_CACHE_OVERSIZED_MAX_BYTES = 64 * 1024 * 1024;
// Per-file retained overhead beyond the lowercased key string (2 B/char):
// the id string, Map entry, array slot and string headers. Calibrated against
// the ~177 B/file heap measurement at UUID-filename scale.
const CHATS_DIR_INDEX_FILE_OVERHEAD_BYTES = 136;
const CHATS_DIR_INDEX_ENTRY_BASE_BYTES = 512;
// Guard against coarse filesystem timestamp ticks (same-tick directory writes
// that leave mtime/ctime unchanged, matching Git's racily-clean rule).
const CHATS_DIR_RACILY_CLEAN_MS = 50;
// Coarsest mtime/ctime tick assumed for directory stats (1s-granularity
// volumes): a post-fill mutation can report the same tick as the cached sig.
const CHATS_DIR_TIMESTAMP_TICK_MS = 1_000;

interface ChatsDirIndexEntry {
  sig: string;
  latestChangeMs: number;
  filledAtMs: number;
  bytes: number;
  filesByLower: Map<string, string[]>;
}

export type ChatsDirIndexResult =
  | { kind: 'indexed'; filesByLower: Map<string, string[]> }
  | { kind: 'missing' }
  | { kind: 'uncacheable' };

const chatsDirIndexCache = new Map<string, ChatsDirIndexEntry>();
const inFlightReads = new Map<string, Promise<ChatsDirIndexResult>>();
let cacheResetGeneration = 0;

function estimateChatsDirIndexBytes(
  filesByLower: Map<string, string[]>,
): number {
  let bytes = CHATS_DIR_INDEX_ENTRY_BASE_BYTES;
  for (const [lower, ids] of filesByLower) {
    bytes +=
      lower.length * 2 + ids.length * CHATS_DIR_INDEX_FILE_OVERHEAD_BYTES;
  }
  return bytes;
}

function touchLruEntry(key: string, entry: ChatsDirIndexEntry): void {
  chatsDirIndexCache.delete(key);
  chatsDirIndexCache.set(key, entry);
  while (chatsDirIndexCache.size > MAX_CHATS_DIR_CACHE_ENTRIES) {
    const oldest = chatsDirIndexCache.keys().next().value;
    if (oldest === undefined) break;
    chatsDirIndexCache.delete(oldest);
  }
  pruneChatsDirByteBudget(false);
  pruneChatsDirByteBudget(true);
}

// Evicts least-recently-used entries of one budget class until that class fits
// its budget. The classes never evict each other: an oversized directory must
// not push warm small-workspace indexes out of the shared budget. The
// 32-entry count cap stays global.
function pruneChatsDirByteBudget(oversizedClass: boolean): void {
  const inClass = (bytes: number) =>
    bytes > CHATS_DIR_INDEX_CACHE_MAX_BYTES === oversizedClass;
  const budget = oversizedClass
    ? CHATS_DIR_INDEX_CACHE_OVERSIZED_MAX_BYTES
    : CHATS_DIR_INDEX_CACHE_MAX_BYTES;
  let total = 0;
  for (const entry of chatsDirIndexCache.values()) {
    if (inClass(entry.bytes)) total += entry.bytes;
  }
  while (total > budget) {
    let evicted = false;
    for (const [key, entry] of chatsDirIndexCache) {
      if (!inClass(entry.bytes)) continue;
      chatsDirIndexCache.delete(key);
      total -= entry.bytes;
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

export async function readChatsDirIndex(
  dirPath: string,
  nowMs: () => number = Date.now,
): Promise<ChatsDirIndexResult> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(dirPath);
  } catch (error) {
    chatsDirIndexCache.delete(dirPath);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'uncacheable' };
  }
  if (
    !st ||
    typeof st.isDirectory !== 'function' ||
    !st.isDirectory() ||
    typeof st.mtimeMs !== 'number' ||
    typeof st.ctimeMs !== 'number'
  ) {
    chatsDirIndexCache.delete(dirPath);
    return { kind: 'uncacheable' };
  }

  const nowBeforeRead = nowMs();
  const latestChangeMs = Math.max(st.mtimeMs, st.ctimeMs);
  if (nowBeforeRead - latestChangeMs < CHATS_DIR_RACILY_CLEAN_MS) {
    chatsDirIndexCache.delete(dirPath);
    return { kind: 'uncacheable' };
  }

  const sig = `${st.dev ?? 0}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;
  const cached = chatsDirIndexCache.get(dirPath);
  // Git's racily-clean rule compares against the index's own write time: on
  // coarse-tick volumes a mutation after the fill can report the same
  // mtime/ctime, leaving sig unchanged. Only trust a cached index whose
  // directory last changed more than one coarse tick before the fill;
  // otherwise re-read (and re-cache with a fresh fill timestamp).
  if (
    cached &&
    cached.sig === sig &&
    latestChangeMs < cached.filledAtMs - CHATS_DIR_TIMESTAMP_TICK_MS
  ) {
    touchLruEntry(dirPath, cached);
    return { kind: 'indexed', filesByLower: cached.filesByLower };
  }

  // Only coalesce concurrent reads once the directory has settled past the
  // coarsest timestamp tick so a same-tick mutation cannot hide behind an
  // unchanged `sig` while an earlier readdir is still in flight.
  const canCoalesce =
    nowBeforeRead - latestChangeMs >= CHATS_DIR_TIMESTAMP_TICK_MS;
  const flightKey = `${dirPath}\0${sig}`;
  if (canCoalesce) {
    const existingFlight = inFlightReads.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const generation = cacheResetGeneration;
  const readPromise = (async (): Promise<ChatsDirIndexResult> => {
    let fileNames: string[];
    try {
      fileNames = await fs.promises.readdir(dirPath);
    } catch (error) {
      if (
        cacheResetGeneration === generation &&
        chatsDirIndexCache.get(dirPath)?.sig === sig
      ) {
        chatsDirIndexCache.delete(dirPath);
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'missing' };
      }
      return { kind: 'uncacheable' };
    }

    const filesByLower = new Map<string, string[]>();
    for (const fileName of fileNames) {
      if (!SESSION_FILE_PATTERN.test(fileName)) continue;
      const lower = fileName.toLowerCase();
      const id = fileName.slice(0, -'.jsonl'.length);
      const list = filesByLower.get(lower);
      if (list) {
        list.push(id);
      } else {
        filesByLower.set(lower, [id]);
      }
    }

    if (cacheResetGeneration === generation) {
      const current = chatsDirIndexCache.get(dirPath);
      const supersededByNewer =
        current !== undefined &&
        (current.latestChangeMs > latestChangeMs ||
          (current.latestChangeMs === latestChangeMs &&
            current.filledAtMs > nowBeforeRead));
      if (!supersededByNewer) {
        const bytes = estimateChatsDirIndexBytes(filesByLower);
        if (bytes <= CHATS_DIR_INDEX_CACHE_OVERSIZED_MAX_BYTES) {
          touchLruEntry(dirPath, {
            sig,
            latestChangeMs,
            filledAtMs: nowBeforeRead,
            bytes,
            filesByLower,
          });
        } else {
          // A single directory above the oversized budget is served uncached.
          chatsDirIndexCache.delete(dirPath);
        }
      }
    }
    return { kind: 'indexed', filesByLower };
  })();

  if (!canCoalesce) {
    return readPromise;
  }

  inFlightReads.set(flightKey, readPromise);
  try {
    return await readPromise;
  } finally {
    if (inFlightReads.get(flightKey) === readPromise) {
      inFlightReads.delete(flightKey);
    }
  }
}

export type CachedSessionIdLookupResult =
  | { kind: 'resolved'; sessionId: string | undefined }
  | { kind: 'fallback' };

/**
 * Fast-path case-insensitive lookup across `activeDir` and `archivedDir`
 * backed by {@link readChatsDirIndex}.
 *
 * Returns `{ kind: 'resolved', sessionId }` only when the directory indexes
 * prove either:
 * - an unambiguous single candidate whose readability & ownership are
 *   confirmed by `getSessionLocation`, or
 * - zero candidates in a settled, indexed `activeDir` (with `archivedDir`
 *   settled or missing).
 *
 * Missing `activeDir`, uncacheable/racily-clean directories, unreadable
 * transcripts, and multi-candidate conflicts all return `{ kind: 'fallback' }`
 * so the caller's authoritative scan handles them identically.
 */
export async function lookupCachedSessionIdInChatsDirs(
  activeDir: string,
  archivedDir: string,
  sessionId: string,
  getSessionLocation: (
    candidateSessionId: string,
  ) => Promise<'active' | 'archived' | 'conflict' | undefined>,
  nowMs: () => number = Date.now,
  extraActiveDir?: string,
  extraArchivedDir?: string,
): Promise<CachedSessionIdLookupResult> {
  const expectedFileName = `${sessionId}.jsonl`;
  if (!SESSION_FILE_PATTERN.test(expectedFileName)) {
    return { kind: 'resolved', sessionId: undefined };
  }

  const [activeIndex, archivedIndex, extraActiveIndex, extraArchivedIndex] =
    await Promise.all([
      readChatsDirIndex(activeDir, nowMs),
      readChatsDirIndex(archivedDir, nowMs),
      extraActiveDir && extraActiveDir !== activeDir
        ? readChatsDirIndex(extraActiveDir, nowMs)
        : Promise.resolve<ChatsDirIndexResult>({ kind: 'missing' }),
      extraArchivedDir && extraArchivedDir !== archivedDir
        ? readChatsDirIndex(extraArchivedDir, nowMs)
        : Promise.resolve<ChatsDirIndexResult>({ kind: 'missing' }),
    ]);
  if (
    activeIndex.kind === 'uncacheable' ||
    archivedIndex.kind === 'uncacheable' ||
    extraActiveIndex.kind === 'uncacheable' ||
    extraArchivedIndex.kind === 'uncacheable'
  ) {
    return { kind: 'fallback' };
  }

  const expectedLower = expectedFileName.toLowerCase();
  const activeMatchSet = new Set<string>([
    ...(activeIndex.kind === 'indexed'
      ? (activeIndex.filesByLower.get(expectedLower) ?? [])
      : []),
    ...(extraActiveIndex.kind === 'indexed'
      ? (extraActiveIndex.filesByLower.get(expectedLower) ?? [])
      : []),
  ]);
  const activeMatches = [...activeMatchSet];
  const archivedMatchSet = new Set<string>([
    ...(archivedIndex.kind === 'indexed'
      ? (archivedIndex.filesByLower.get(expectedLower) ?? [])
      : []),
    ...(extraArchivedIndex.kind === 'indexed'
      ? (extraArchivedIndex.filesByLower.get(expectedLower) ?? [])
      : []),
  ]);
  const archivedMatches = [...archivedMatchSet];
  const totalMatches = activeMatches.length + archivedMatches.length;

  if (totalMatches === 0) {
    // Only short-circuit a miss when at least one active dir was actually
    // stat'd and indexed on disk; when both are missing, fall through so
    // callers (and tests mocking `fs.promises.readdir` without on-disk dirs)
    // run the authoritative readdir path.
    return activeIndex.kind === 'indexed' || extraActiveIndex.kind === 'indexed'
      ? { kind: 'resolved', sessionId: undefined }
      : { kind: 'fallback' };
  }

  if (totalMatches !== 1) {
    return { kind: 'fallback' };
  }

  const candidateSessionId = activeMatches[0] ?? archivedMatches[0]!;
  const location = await getSessionLocation(candidateSessionId);
  if (location === 'active' || location === 'archived') {
    return { kind: 'resolved', sessionId: candidateSessionId };
  }
  return { kind: 'fallback' };
}

export function clearChatsDirIndexCacheForTesting(): void {
  cacheResetGeneration += 1;
  chatsDirIndexCache.clear();
  inFlightReads.clear();
}
