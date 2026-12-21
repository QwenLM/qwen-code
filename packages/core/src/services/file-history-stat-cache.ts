/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from 'node:fs';

// Require file timestamps to predate verification by at least 2s so coarse
// filesystem timestamp ticks (up to 1–2s on FAT/HFS+) cannot hide a same-size
// rewrite that occurred within the same tick as verification (racy-clean).
export const FILE_HISTORY_STAT_SAFETY_WINDOW_MS = 2_000;

export const FILE_HISTORY_SNAPSHOT_CONCURRENCY = 8;

export interface FileStatFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
}

export interface VerifiedBackupStatEntry {
  backupFileName: string;
  original: FileStatFingerprint;
  backup: FileStatFingerprint;
  verifiedAtMs: number;
}

export interface StatCacheVerificationToken {
  clearEpoch: number;
  pathEpoch: number;
}

export function captureStatFingerprint(stats: Stats): FileStatFingerprint {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    mode: stats.mode,
  };
}

function statFingerprintsEqual(
  a: FileStatFingerprint,
  b: FileStatFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.mode === b.mode
  );
}

export function isSafeForStatFastPath(
  stats: Stats,
  referenceMs: number,
): boolean {
  return (
    Number.isFinite(stats.mtimeMs) &&
    Number.isFinite(stats.ctimeMs) &&
    Number.isFinite(referenceMs) &&
    referenceMs - stats.mtimeMs >= FILE_HISTORY_STAT_SAFETY_WINDOW_MS &&
    referenceMs - stats.ctimeMs >= FILE_HISTORY_STAT_SAFETY_WINDOW_MS
  );
}

export function canTrustVerifiedStatEntry(
  entry: VerifiedBackupStatEntry,
  backupFileName: string,
  originalStats: Stats,
  backupStats: Stats,
  nowMs: number,
): boolean {
  if (entry.backupFileName !== backupFileName) return false;
  if (!Number.isFinite(nowMs) || nowMs < entry.verifiedAtMs) return false;
  if (!isSafeForStatFastPath(originalStats, entry.verifiedAtMs)) return false;
  if (!isSafeForStatFastPath(originalStats, nowMs)) return false;
  return (
    statFingerprintsEqual(
      entry.original,
      captureStatFingerprint(originalStats),
    ) &&
    statFingerprintsEqual(entry.backup, captureStatFingerprint(backupStats))
  );
}

export class FileHistoryStatCache {
  private readonly entries = new Map<string, VerifiedBackupStatEntry>();
  private readonly pathEpochs = new Map<string, number>();
  private clearEpoch = 0;

  get(trackingPath: string): VerifiedBackupStatEntry | undefined {
    return this.entries.get(trackingPath);
  }

  captureToken(trackingPath: string): StatCacheVerificationToken {
    return {
      clearEpoch: this.clearEpoch,
      pathEpoch: this.pathEpochs.get(trackingPath) ?? 0,
    };
  }

  record(
    trackingPath: string,
    backupFileName: string,
    originalStats: Stats,
    backupStats: Stats,
    verifiedAtMs: number,
    expectedToken?: StatCacheVerificationToken,
  ): void {
    if (
      expectedToken &&
      (expectedToken.clearEpoch !== this.clearEpoch ||
        expectedToken.pathEpoch !== (this.pathEpochs.get(trackingPath) ?? 0))
    ) {
      return;
    }
    if (!isSafeForStatFastPath(originalStats, verifiedAtMs)) {
      this.entries.delete(trackingPath);
      return;
    }
    this.entries.set(trackingPath, {
      backupFileName,
      original: captureStatFingerprint(originalStats),
      backup: captureStatFingerprint(backupStats),
      verifiedAtMs,
    });
  }

  invalidatePath(trackingPath: string): void {
    this.entries.delete(trackingPath);
    this.pathEpochs.set(
      trackingPath,
      (this.pathEpochs.get(trackingPath) ?? 0) + 1,
    );
  }

  invalidateBackupNames(backupNames: ReadonlySet<string>): void {
    if (backupNames.size === 0 || this.entries.size === 0) return;
    for (const [trackingPath, entry] of this.entries) {
      if (backupNames.has(entry.backupFileName)) {
        this.invalidatePath(trackingPath);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.pathEpochs.clear();
    this.clearEpoch += 1;
  }
}

export async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  collectAllErrors = false,
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (!collectAllErrors && failed) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        if (collectAllErrors) {
          errors.push(error);
        } else if (!failed) {
          failed = true;
          firstError = error;
          return;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  if (collectAllErrors && errors.length > 0) {
    throw new AggregateError(errors, 'Retained history operation failed.');
  }
  if (failed) {
    throw firstError;
  }
  return results;
}
