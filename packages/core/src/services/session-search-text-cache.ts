/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('SESSION_SEARCH');

const CACHE_SUBDIR = path.join('cache', 'search-text');
const DISABLE_ENV_VAR = 'QWEN_DISABLE_SESSION_SEARCH_TEXT_CACHE';
/** Sidecar name the native helper writes: `<sessionId>.qst`. */
const CACHE_ENTRY_SUFFIX = '.qst';
/** Temporary file written by the helper before atomic rename: `.<id>-<pid>-<seq>.tmp`. */
const TMP_ENTRY_SUFFIX = '.tmp';
const SESSION_FILE_SUFFIX = '.jsonl';
const PRUNE_INTERVAL_MS = 5 * 60_000;
/**
 * Parent-enforced bound for a background projection build, reused as the age
 * threshold for stranded `.tmp` reclamation. The builder itself is byte-bounded
 * only. Both the child and this deadline timer are unref'd — two separate
 * unrefs, each load-bearing — so a one-shot CLI can exit before the timer fires
 * and leave a build running past it. The child is not `detached`: it shares the
 * parent's process group, so a foreground terminal interrupt still reaches it.
 * Such an orphan is safe — its `.tmp` may be reclaimed and its rename then
 * fails — but it is not wall-clock bounded.
 */
export const SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS = 5 * 60_000;
export const SESSION_SEARCH_TEXT_CACHE_MAX_FILES = 4096;
export const SESSION_SEARCH_TEXT_CACHE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export interface PruneSessionSearchTextCacheOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  tmpMaxAgeMs?: number;
}

const PRUNE_THROTTLE_MAX_ENTRIES = 256;
const lastPruneAt = new Map<string, number>();

export function isSessionSearchTextCacheDisabled(): boolean {
  const value = process.env[DISABLE_ENV_VAR]?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

/**
 * One cache directory per chats directory, keyed by its absolute path so the
 * active and archived stores of a project never share entries. Lives under the
 * resolved runtime base dir, so a secondary workspace can never write into the
 * primary runtime's store.
 */
export function sessionSearchTextCacheDir(
  runtimeBaseDir: string,
  chatsDir: string,
): string {
  const key = crypto.createHash('sha256').update(chatsDir).digest('hex');
  return path.join(runtimeBaseDir, CACHE_SUBDIR, key);
}

async function ensureSafeSubdir(dir: string): Promise<boolean> {
  try {
    const existing = await fsp.lstat(dir);
    return existing.isDirectory() && !existing.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      return false;
    }
  }
  try {
    await fsp.mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      return false;
    }
  }
  try {
    const st = await fsp.lstat(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves the cache directory, creating it only when writes are allowed. A
 * read-only runtime may still read an existing directory but must never create
 * one. Returns undefined when the directory is missing, unsafe, or escapes the
 * runtime base dir; the caller then searches raw transcripts as before.
 */
export async function resolveSessionSearchTextCacheDir(
  runtimeBaseDir: string,
  chatsDir: string,
  options: { allowWrite: boolean; signal?: AbortSignal },
): Promise<string | undefined> {
  options.signal?.throwIfAborted();
  const cacheDir = sessionSearchTextCacheDir(runtimeBaseDir, chatsDir);
  if (!options.allowWrite) {
    try {
      const st = await fsp.lstat(cacheDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
  } else {
    try {
      await fsp.mkdir(runtimeBaseDir, { recursive: true, mode: 0o700 });
    } catch {
      return undefined;
    }
    for (const dir of [
      path.join(runtimeBaseDir, 'cache'),
      path.join(runtimeBaseDir, CACHE_SUBDIR),
      cacheDir,
    ]) {
      if (!(await ensureSafeSubdir(dir))) return undefined;
    }
  }
  try {
    const [realBase, realCache] = await Promise.all([
      fsp.realpath(runtimeBaseDir),
      fsp.realpath(cacheDir),
    ]);
    const prefix = realBase.endsWith(path.sep)
      ? realBase
      : `${realBase}${path.sep}`;
    if (!realCache.startsWith(prefix)) return undefined;
  } catch {
    return undefined;
  }
  return cacheDir;
}

/**
 * Drops entries whose transcript is gone (`ENOENT` only — transient stat errors
 * leave the sidecar intact), reclaims stranded `.tmp` files older than the
 * build deadline, and evicts oldest-transcript-first until the entry count and
 * total bytes are back under their caps. Best-effort and throttled: the
 * transcript is always authoritative, so a failed prune only costs disk space.
 */
export async function pruneSessionSearchTextCache(
  chatsDir: string,
  cacheDir: string,
  signal?: AbortSignal,
  options?: PruneSessionSearchTextCacheOptions,
): Promise<void> {
  const now = Date.now();
  const previous = lastPruneAt.get(cacheDir);
  if (previous !== undefined && now - previous < PRUNE_INTERVAL_MS) return;
  if (
    !lastPruneAt.has(cacheDir) &&
    lastPruneAt.size >= PRUNE_THROTTLE_MAX_ENTRIES
  ) {
    const oldest = lastPruneAt.keys().next().value;
    if (oldest !== undefined) lastPruneAt.delete(oldest);
  }
  lastPruneAt.set(cacheDir, now);

  const maxFiles = options?.maxFiles ?? SESSION_SEARCH_TEXT_CACHE_MAX_FILES;
  const maxTotalBytes =
    options?.maxTotalBytes ?? SESSION_SEARCH_TEXT_CACHE_MAX_TOTAL_BYTES;
  const tmpMaxAgeMs =
    options?.tmpMaxAgeMs ?? SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS;

  let names: string[];
  try {
    names = await fsp.readdir(cacheDir);
  } catch {
    return;
  }
  const entries: Array<{
    name: string;
    transcriptMtimeMs: number;
    size: number;
  }> = [];
  let totalBytes = 0;
  for (const name of names) {
    signal?.throwIfAborted();
    if (name.startsWith('.') && name.endsWith(TMP_ENTRY_SUFFIX)) {
      const fullPath = path.join(cacheDir, name);
      try {
        const st = await fsp.lstat(fullPath);
        if (
          st.isFile() &&
          !st.isSymbolicLink() &&
          now - st.mtimeMs >= tmpMaxAgeMs
        ) {
          await fsp.rm(fullPath, { force: true });
        }
      } catch {
        // Best-effort: leave entries we cannot inspect alone.
      }
      continue;
    }
    if (!name.endsWith(CACHE_ENTRY_SUFFIX)) continue;
    const sessionId = name.slice(0, -CACHE_ENTRY_SUFFIX.length);
    const fullPath = path.join(cacheDir, name);
    try {
      const st = await fsp.lstat(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      let transcriptMtimeMs: number;
      try {
        const transcriptStat = await fsp.lstat(
          path.join(chatsDir, `${sessionId}${SESSION_FILE_SUFFIX}`),
        );
        transcriptMtimeMs = transcriptStat.mtimeMs;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          continue;
        }
        await fsp.rm(fullPath, { force: true });
        continue;
      }
      entries.push({ name, transcriptMtimeMs, size: st.size });
      totalBytes += st.size;
    } catch {
      // Best-effort: leave entries we cannot inspect alone.
    }
  }

  if (entries.length <= maxFiles && totalBytes <= maxTotalBytes) {
    return;
  }
  entries.sort(
    (a, b) =>
      a.transcriptMtimeMs - b.transcriptMtimeMs || a.name.localeCompare(b.name),
  );
  let count = entries.length;
  for (const entry of entries) {
    if (count <= maxFiles && totalBytes <= maxTotalBytes) {
      break;
    }
    signal?.throwIfAborted();
    try {
      await fsp.rm(path.join(cacheDir, entry.name), { force: true });
      count -= 1;
      totalBytes -= entry.size;
    } catch (error) {
      debugLogger.debug(
        `session-search text cache eviction skipped ${entry.name}: ${String(error)}`,
      );
    }
  }
}

export function resetSessionSearchTextCacheForTesting(): void {
  lastPruneAt.clear();
}
