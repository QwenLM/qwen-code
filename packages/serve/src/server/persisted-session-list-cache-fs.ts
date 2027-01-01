/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  fingerprintCatalogDirWithRust,
  getRustDirFingerprintMinFiles,
  type RustDirFingerprintResult,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { runWithConcurrency } from '../concurrency.js';

const MAX_FINGERPRINT_RELEVANT_FILES = 50_000;
const FINGERPRINT_STAT_CONCURRENCY = 16;

export function isSessionCatalogRelevantFilename(
  filename: string | null,
): boolean {
  if (filename === null || filename === '') return true;
  if (filename.endsWith('.ledger.jsonl')) return false;
  return filename.endsWith('.jsonl') || filename.endsWith('.title.json');
}

function toCatalogDirStateFromRust(
  rust: RustDirFingerprintResult,
  statStartedAt: number,
  coarseClockTickMs: number,
): CatalogDirState {
  if (rust.kind === 'missing') {
    return { kind: 'missing' };
  }
  if (rust.kind === 'oversized') {
    return {
      kind: 'oversized',
      identity: { dirDev: rust.dirDev, dirIno: rust.dirIno },
    };
  }
  if (rust.kind === 'stat_failed') {
    return {
      kind: 'stat_failed',
      identity: { dirDev: rust.dirDev, dirIno: rust.dirIno },
    };
  }
  const relevantFiles = new Map<string, CatalogDirFileStamp>();
  for (const entry of rust.entries) {
    relevantFiles.set(entry.name, {
      ino: entry.ino,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      ctimeMs: entry.ctimeMs,
    });
  }
  return {
    kind: 'fingerprinted',
    fingerprint: {
      dirDev: rust.dirDev,
      dirIno: rust.dirIno,
      dirMtimeMs: rust.dirMtimeMs,
      dirCtimeMs: rust.dirCtimeMs,
      clockTickSettled:
        statStartedAt - rust.dirMtimeMs >= coarseClockTickMs &&
        statStartedAt - rust.dirCtimeMs >= coarseClockTickMs,
      relevantFiles,
    },
  };
}

export interface LightweightDirStat {
  dirDev: number;
  dirIno: number;
  dirMtimeMs: number;
  dirCtimeMs: number;
  lastDirMutationAt: number;
  pendingDirReconcile: boolean;
  reconcileEpoch: number;
  knownRelevantNames: Set<string>;
}

export interface CatalogDirIdentity {
  dirDev: number;
  dirIno: number;
}

export interface CatalogDirFileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export function catalogDirFileStampsEqual(
  a: CatalogDirFileStamp,
  b: CatalogDirFileStamp,
): boolean {
  return (
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export interface CatalogDirFingerprint extends CatalogDirIdentity {
  dirMtimeMs: number;
  dirCtimeMs: number;
  /**
   * True once directory mtime/ctime have been observed strictly older than the
   * coarse filesystem clock tick with verified entries. While true and the
   * directory clock has not moved, warm checks still verify `readdir` relevant
   * filenames (catching same-bucket creates/deletes even on 1–2s filesystems)
   * while skipping the up-to-50,000 per-file `lstat` pass.
   */
  clockTickSettled: boolean;
  relevantFiles: ReadonlyMap<string, CatalogDirFileStamp>;
}

export type CatalogDirState =
  | { kind: 'missing' }
  | { kind: 'oversized'; identity: CatalogDirIdentity }
  | { kind: 'stat_failed'; identity: CatalogDirIdentity }
  | { kind: 'fingerprinted'; fingerprint: CatalogDirFingerprint };

export type DirectoryFreshness = 'fresh' | 'content_changed' | 'dir_replaced';

export function diffCatalogFingerprints(
  a: CatalogDirFingerprint,
  b: CatalogDirFingerprint,
  maxDiffs: number,
): Set<string> | undefined {
  if (a.dirDev !== b.dirDev || a.dirIno !== b.dirIno) return undefined;
  const changed = new Set<string>();
  for (const [name, stampA] of a.relevantFiles) {
    const stampB = b.relevantFiles.get(name);
    if (!stampB || !catalogDirFileStampsEqual(stampA, stampB)) {
      changed.add(name);
      if (changed.size > maxDiffs) return undefined;
    }
  }
  for (const name of b.relevantFiles.keys()) {
    if (!a.relevantFiles.has(name)) {
      changed.add(name);
      if (changed.size > maxDiffs) return undefined;
    }
  }
  return changed;
}

export async function isDirectorySameInodeAsync(
  dir: string,
  dev: number,
  ino: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.stat(dir);
    signal?.throwIfAborted();
    return st.isDirectory() && st.dev === dev && st.ino === ino;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function isExistingDirectoryAsync(
  dir: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.stat(dir);
    signal?.throwIfAborted();
    return st.isDirectory();
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function captureCatalogDirStateAsync(
  dir: string,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  coarseClockTickMs: number,
  signal?: AbortSignal,
): Promise<CatalogDirState> {
  signal?.throwIfAborted();
  const statStartedAt = Date.now();
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.stat(dir);
    signal?.throwIfAborted();
    if (!dirStat.isDirectory()) return { kind: 'missing' };
  } catch {
    signal?.throwIfAborted();
    return { kind: 'missing' };
  }
  const identity: CatalogDirIdentity = {
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
  };

  let names: string[];
  try {
    names = await fsPromises.readdir(dir);
    signal?.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    return (await isExistingDirectoryAsync(dir, signal))
      ? { kind: 'stat_failed', identity }
      : { kind: 'missing' };
  }

  // Count relevant filenames before lstat so pathological directories above
  // MAX_FINGERPRINT_RELEVANT_FILES fail closed to the short TTL with zero
  // wasted lstat calls while preserving directory identity.
  const relevantNames: string[] = [];
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    relevantNames.push(name);
    if (relevantNames.length > MAX_FINGERPRINT_RELEVANT_FILES) {
      return { kind: 'oversized', identity };
    }
  }

  if (
    shouldInvalidateFilename === isSessionCatalogRelevantFilename &&
    relevantNames.length >= getRustDirFingerprintMinFiles()
  ) {
    const rustState = await fingerprintCatalogDirWithRust(dir, {
      maxFiles: MAX_FINGERPRINT_RELEVANT_FILES,
      signal,
    });
    signal?.throwIfAborted();
    if (rustState !== undefined) {
      return toCatalogDirStateFromRust(
        rustState,
        statStartedAt,
        coarseClockTickMs,
      );
    }
  }

  const relevantFiles = new Map<string, CatalogDirFileStamp>();
  let failed = false;
  await runWithConcurrency(
    relevantNames,
    FINGERPRINT_STAT_CONCURRENCY,
    async (name) => {
      try {
        const st = await fsPromises.lstat(path.join(dir, name));
        if (failed || signal?.aborted) return;
        relevantFiles.set(name, {
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
        });
      } catch {
        if (!signal?.aborted) failed = true;
      }
    },
    { signal, shouldStop: () => failed },
  );
  if (failed) return { kind: 'stat_failed', identity };

  return {
    kind: 'fingerprinted',
    fingerprint: {
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
      dirMtimeMs: dirStat.mtimeMs,
      dirCtimeMs: dirStat.ctimeMs,
      clockTickSettled:
        statStartedAt - dirStat.mtimeMs >= coarseClockTickMs &&
        statStartedAt - dirStat.ctimeMs >= coarseClockTickMs,
      relevantFiles,
    },
  };
}

export function fingerprintsMatch(
  a: CatalogDirFingerprint,
  b: CatalogDirFingerprint,
): boolean {
  if (a.dirDev !== b.dirDev || a.dirIno !== b.dirIno) return false;
  if (a.relevantFiles.size !== b.relevantFiles.size) return false;
  for (const [name, stampA] of a.relevantFiles) {
    const stampB = b.relevantFiles.get(name);
    if (!stampB || !catalogDirFileStampsEqual(stampA, stampB)) {
      return false;
    }
  }
  return true;
}

export function hasDirClockMovedSinceStart(
  currentDirMtimeMs: number,
  currentDirCtimeMs: number,
  startDirMtimeMs: number | undefined,
  startDirCtimeMs: number | undefined,
): boolean {
  return (
    startDirMtimeMs !== undefined &&
    startDirCtimeMs !== undefined &&
    (currentDirMtimeMs !== startDirMtimeMs ||
      currentDirCtimeMs !== startDirCtimeMs)
  );
}

/**
 * Asynchronous directory freshness check that runs off the Node.js main thread
 * to catch external creates, deletes, renames, atomic replaces, in-place
 * appends (when `forceFullStat` is true), and directory self-renames even when
 * `fs.watch(dir)` is silent or two writes land within the same coarse kernel
 * filesystem clock tick (~4ms on Linux), while ignoring non-catalog sidecar
 * updates (such as atomic `.artifacts.json` writes or new `.ledger.jsonl` files).
 */
export async function verifyCatalogDirFreshAsync(
  dir: string,
  fp: CatalogDirFingerprint,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  forceFullStat: boolean,
  coarseClockTickMs: number,
  signal?: AbortSignal,
): Promise<DirectoryFreshness> {
  signal?.throwIfAborted();
  const checkStartedAt = Date.now();
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.stat(dir);
  } catch {
    signal?.throwIfAborted();
    return 'dir_replaced';
  }
  signal?.throwIfAborted();
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== fp.dirDev ||
    dirStat.ino !== fp.dirIno
  ) {
    return 'dir_replaced';
  }

  const dirClockChanged =
    dirStat.mtimeMs !== fp.dirMtimeMs || dirStat.ctimeMs !== fp.dirCtimeMs;

  const needsFullStat =
    forceFullStat || dirClockChanged || !fp.clockTickSettled;
  if (
    needsFullStat &&
    shouldInvalidateFilename === isSessionCatalogRelevantFilename &&
    fp.relevantFiles.size >= getRustDirFingerprintMinFiles()
  ) {
    const rustRaw = await fingerprintCatalogDirWithRust(dir, {
      maxFiles: MAX_FINGERPRINT_RELEVANT_FILES,
      signal,
    });
    signal?.throwIfAborted();
    if (rustRaw !== undefined) {
      if (rustRaw.kind === 'missing') {
        return 'dir_replaced';
      }
      if (rustRaw.kind === 'oversized') {
        return rustRaw.dirDev === fp.dirDev && rustRaw.dirIno === fp.dirIno
          ? 'content_changed'
          : 'dir_replaced';
      }
      if (rustRaw.kind === 'stat_failed') {
        return (await isDirectorySameInodeAsync(
          dir,
          fp.dirDev,
          fp.dirIno,
          signal,
        ))
          ? 'content_changed'
          : 'dir_replaced';
      }
      if (rustRaw.dirDev !== fp.dirDev || rustRaw.dirIno !== fp.dirIno) {
        return 'dir_replaced';
      }
      const rustState = toCatalogDirStateFromRust(
        rustRaw,
        checkStartedAt,
        coarseClockTickMs,
      );
      if (
        rustState.kind === 'fingerprinted' &&
        fingerprintsMatch(fp, rustState.fingerprint)
      ) {
        fp.dirMtimeMs = rustState.fingerprint.dirMtimeMs;
        fp.dirCtimeMs = rustState.fingerprint.dirCtimeMs;
        fp.clockTickSettled = rustState.fingerprint.clockTickSettled;
        return 'fresh';
      }
      return (await isDirectorySameInodeAsync(
        dir,
        fp.dirDev,
        fp.dirIno,
        signal,
      ))
        ? 'content_changed'
        : 'dir_replaced';
    }
  }

  let names: string[];
  try {
    names = await fsPromises.readdir(dir);
  } catch {
    signal?.throwIfAborted();
    return (await isDirectorySameInodeAsync(dir, fp.dirDev, fp.dirIno, signal))
      ? 'content_changed'
      : 'dir_replaced';
  }
  signal?.throwIfAborted();

  let relevantCount = 0;
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    if (!fp.relevantFiles.has(name)) return 'content_changed';
    relevantCount += 1;
  }
  if (relevantCount !== fp.relevantFiles.size) return 'content_changed';

  if (!forceFullStat && !dirClockChanged && fp.clockTickSettled) {
    return 'fresh';
  }

  const entries = [...fp.relevantFiles.entries()];
  let changed = false;
  await runWithConcurrency(
    entries,
    FINGERPRINT_STAT_CONCURRENCY,
    async ([name, prev]) => {
      try {
        const st = await fsPromises.lstat(path.join(dir, name));
        if (!catalogDirFileStampsEqual(st, prev)) {
          changed = true;
        }
      } catch {
        if (!signal?.aborted) changed = true;
      }
    },
    { signal, shouldStop: () => changed },
  );
  if (changed) {
    return (await isDirectorySameInodeAsync(dir, fp.dirDev, fp.dirIno, signal))
      ? 'content_changed'
      : 'dir_replaced';
  }

  fp.dirMtimeMs = dirStat.mtimeMs;
  fp.dirCtimeMs = dirStat.ctimeMs;
  fp.clockTickSettled =
    checkStartedAt - dirStat.mtimeMs >= coarseClockTickMs &&
    checkStartedAt - dirStat.ctimeMs >= coarseClockTickMs;
  return 'fresh';
}
