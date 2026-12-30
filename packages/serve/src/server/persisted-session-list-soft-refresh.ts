/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  captureCatalogDirStateAsync,
  catalogDirFileStampsEqual,
  type CatalogDirFileStamp,
  type LightweightDirStat,
} from './persisted-session-list-cache-fs.js';

export interface SoftRevalidationStorageMeta {
  readonly fileName: string;
  readonly mtimeMs: number;
}

export type SoftRevalidationProbeResult =
  | {
      kind: 'unchanged';
      dirMtimeMs: number;
      dirCtimeMs: number;
      knownRelevantNames: Set<string>;
      stamps: Map<string, CatalogDirFileStamp>;
    }
  | {
      kind: 'incremental';
      dirtyFiles: Set<string>;
      dirMtimeMs: number;
      dirCtimeMs: number;
      knownRelevantNames: Set<string>;
      stamps: Map<string, CatalogDirFileStamp>;
    }
  | { kind: 'dir_replaced' }
  | { kind: 'full_rescan' };

export interface ProbeSoftRevalidationDriftParams {
  watchDir: string;
  tracked: LightweightDirStat;
  shouldInvalidateFilename: (filename: string | null) => boolean;
  coarseClockTickMs: number;
  maxIncrementalDirtyFiles: number;
  snapshotCompletedAt: number;
  storageMetaById: ReadonlyMap<string, SoftRevalidationStorageMeta> | undefined;
  prevSoftStamps: ReadonlyMap<string, CatalogDirFileStamp> | undefined;
  signal?: AbortSignal;
}

function resolveStorageMtimeMs(
  fileName: string,
  storageMetaById: ReadonlyMap<string, SoftRevalidationStorageMeta> | undefined,
  lazyByFileName: { map?: Map<string, number> },
): number | undefined {
  if (storageMetaById === undefined || !fileName.endsWith('.jsonl')) {
    return undefined;
  }
  const stem = fileName.slice(0, -'.jsonl'.length);
  const direct = storageMetaById.get(stem);
  if (direct !== undefined && direct.fileName === fileName) {
    return direct.mtimeMs;
  }
  if (lazyByFileName.map === undefined) {
    const built = new Map<string, number>();
    for (const meta of storageMetaById.values()) {
      built.set(meta.fileName, meta.mtimeMs);
    }
    lazyByFileName.map = built;
  }
  return lazyByFileName.map.get(fileName);
}

/**
 * Revalidates a healthy-watcher snapshot at `watchedTtlMs` without destroying
 * unchanged rows or secondary caches. Any directory replacement, stat error, or
 * drift above `maxIncrementalDirtyFiles` fails closed to a full scan.
 */
export async function probeSoftRevalidationDrift(
  params: ProbeSoftRevalidationDriftParams,
): Promise<SoftRevalidationProbeResult> {
  const {
    watchDir,
    tracked,
    shouldInvalidateFilename,
    coarseClockTickMs,
    maxIncrementalDirtyFiles,
    snapshotCompletedAt,
    storageMetaById,
    prevSoftStamps,
    signal,
  } = params;

  const state = await captureCatalogDirStateAsync(
    watchDir,
    shouldInvalidateFilename,
    coarseClockTickMs,
    signal,
  );
  signal?.throwIfAborted();

  if (state.kind !== 'fingerprinted') {
    if (
      state.kind === 'missing' ||
      state.identity.dirDev !== tracked.dirDev ||
      state.identity.dirIno !== tracked.dirIno
    ) {
      return { kind: 'dir_replaced' };
    }
    return { kind: 'full_rescan' };
  }

  const fp = state.fingerprint;
  if (fp.dirDev !== tracked.dirDev || fp.dirIno !== tracked.dirIno) {
    return { kind: 'dir_replaced' };
  }

  const dirtyFiles = new Set<string>();
  const lazyByFileName: { map?: Map<string, number> } = {};
  const recentCutoffMs = snapshotCompletedAt - coarseClockTickMs;

  for (const [name, currentStamp] of fp.relevantFiles) {
    if (!tracked.knownRelevantNames.has(name)) {
      dirtyFiles.add(name);
    } else {
      const prevStamp = prevSoftStamps?.get(name);
      if (prevStamp !== undefined) {
        if (!catalogDirFileStampsEqual(prevStamp, currentStamp)) {
          dirtyFiles.add(name);
        }
      } else if (name.endsWith('.jsonl')) {
        const storedMtime = resolveStorageMtimeMs(
          name,
          storageMetaById,
          lazyByFileName,
        );
        const writtenInColdScanTick =
          storedMtime !== undefined &&
          Math.abs(storedMtime - snapshotCompletedAt) <= coarseClockTickMs;
        if (
          storedMtime === undefined ||
          Math.abs(currentStamp.mtimeMs - storedMtime) > 1 ||
          writtenInColdScanTick
        ) {
          dirtyFiles.add(name);
        }
      } else if (currentStamp.mtimeMs >= recentCutoffMs) {
        dirtyFiles.add(name);
      }
    }
    if (dirtyFiles.size > maxIncrementalDirtyFiles) {
      return { kind: 'full_rescan' };
    }
  }

  for (const knownName of tracked.knownRelevantNames) {
    if (!fp.relevantFiles.has(knownName)) {
      dirtyFiles.add(knownName);
      if (dirtyFiles.size > maxIncrementalDirtyFiles) {
        return { kind: 'full_rescan' };
      }
    }
  }

  const knownRelevantNames = new Set(fp.relevantFiles.keys());
  const stamps = new Map(fp.relevantFiles);
  if (dirtyFiles.size === 0) {
    return {
      kind: 'unchanged',
      dirMtimeMs: fp.dirMtimeMs,
      dirCtimeMs: fp.dirCtimeMs,
      knownRelevantNames,
      stamps,
    };
  }
  return {
    kind: 'incremental',
    dirtyFiles,
    dirMtimeMs: fp.dirMtimeMs,
    dirCtimeMs: fp.dirCtimeMs,
    knownRelevantNames,
    stamps,
  };
}
