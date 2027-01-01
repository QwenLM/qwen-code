/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import {
  DISCOVERY_CONCURRENCY,
  withDiscoverySlot,
} from './usage-discovery-slots.js';
import {
  SESSION_TELEMETRY_SIDECAR_SUFFIX,
  sessionTelemetrySidecarPathForTranscript,
} from './session-telemetry-sidecar.js';
import {
  REPLAY_STAMP_POLICY,
  usageFileStampMatches,
  type UsageFileStamp,
} from './usage-summary-cache.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

// Capture the true OS wall clock before test suites can install fake Date timers
// so directory mtime racy-window checks always compare against real kernel time.
const realDateNow = Date.now;
const MAX_CACHED_SIDECAR_DIRS = 8_192;
const RACY_DIR_MTIME_GUARD_MS = 2_000;
// For tiny directory slices a per-file sidecar lstat is cheaper than listing
// the directory, and avoids touching chatsDir for scoped workspace reads that
// expect direct transcript checks only.
const MIN_PATHS_FOR_DIRECTORY_SIDECAR_INDEX = 8;

export interface SidecarProbeResult {
  exists: boolean;
  mtimeMs: number | undefined;
  stamp: UsageFileStamp | undefined;
}

export interface SidecarObservation {
  status: 'absent' | 'read' | 'unreadable';
  stamp?: UsageFileStamp;
}

const ABSENT_SIDECAR_PROBE: SidecarProbeResult = {
  exists: false,
  mtimeMs: undefined,
  stamp: undefined,
};
export const UNCACHEABLE_SIDECAR_PROBE: SidecarProbeResult = {
  exists: true,
  mtimeMs: undefined,
  stamp: undefined,
};

interface ChatsDirSidecarIndex {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  indexedAtMs: number;
  sidecarNames: ReadonlySet<string>;
}

const sidecarDirIndexCache = new Map<string, ChatsDirSidecarIndex>();

export function resetSidecarDirIndexCache(): void {
  sidecarDirIndexCache.clear();
}

export function fileStampFromBigInt(st: fs.BigIntStats): UsageFileStamp {
  const seconds = st.mtimeNs / 1_000_000_000n;
  const nanos = st.mtimeNs % 1_000_000_000n;
  return {
    size: Number(st.size),
    dev: String(st.dev),
    ino: String(st.ino),
    mtimeSecs: Number(seconds),
    mtimeNanos: Number(nanos),
    mtimeMs: Number(seconds) * 1000 + Number(nanos) / 1_000_000,
    ctimeNs: String(st.ctimeNs),
  };
}

export async function probeSidecarPathAsync(
  transcriptPath: string,
): Promise<SidecarProbeResult> {
  const sidecarPath = sessionTelemetrySidecarPathForTranscript(transcriptPath);
  if (sidecarPath === transcriptPath) return ABSENT_SIDECAR_PROBE;
  try {
    const st = await withDiscoverySlot(() =>
      fs.promises.lstat(sidecarPath, { bigint: true }),
    );
    if (!st.isFile()) return UNCACHEABLE_SIDECAR_PROBE;
    const stamp = fileStampFromBigInt(st);
    return { exists: true, mtimeMs: stamp.mtimeMs, stamp };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return ABSENT_SIDECAR_PROBE;
    }
    return UNCACHEABLE_SIDECAR_PROBE;
  }
}

function probeSidecarPathSync(transcriptPath: string): SidecarProbeResult {
  const sidecarPath = sessionTelemetrySidecarPathForTranscript(transcriptPath);
  if (sidecarPath === transcriptPath) return ABSENT_SIDECAR_PROBE;
  try {
    const st = fs.lstatSync(sidecarPath, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!st) return ABSENT_SIDECAR_PROBE;
    if (!st.isFile()) return UNCACHEABLE_SIDECAR_PROBE;
    const stamp = fileStampFromBigInt(st);
    return { exists: true, mtimeMs: stamp.mtimeMs, stamp };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return ABSENT_SIDECAR_PROBE;
    }
    return UNCACHEABLE_SIDECAR_PROBE;
  }
}

const EMPTY_SIDECAR_NAMES: ReadonlySet<string> = new Set();

type SidecarDirIndexLookup =
  | { kind: 'names'; names: ReadonlySet<string> }
  | { kind: 'per-file' };

async function loadSidecarNamesForChatsDir(
  chatsDir: string,
): Promise<SidecarDirIndexLookup> {
  let st: fs.BigIntStats;
  try {
    const lst = await withDiscoverySlot(() =>
      fs.promises.lstat(chatsDir, { bigint: true }),
    );
    st =
      lst.isSymbolicLink() && !lst.isDirectory()
        ? await withDiscoverySlot(() =>
            fs.promises.stat(chatsDir, { bigint: true }),
          )
        : lst;
  } catch (error) {
    sidecarDirIndexCache.delete(chatsDir);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'names', names: EMPTY_SIDECAR_NAMES };
    }
    return { kind: 'per-file' };
  }
  if (!st.isDirectory()) {
    sidecarDirIndexCache.delete(chatsDir);
    return { kind: 'per-file' };
  }
  const nowMs = realDateNow();
  const dirMtimeMs = Number(st.mtimeNs / 1_000_000n);
  const cached = sidecarDirIndexCache.get(chatsDir);
  const sameIdentity =
    cached !== undefined &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs;
  if (sameIdentity) {
    if (
      nowMs >= cached.indexedAtMs &&
      cached.indexedAtMs - dirMtimeMs > RACY_DIR_MTIME_GUARD_MS &&
      nowMs - dirMtimeMs > RACY_DIR_MTIME_GUARD_MS
    ) {
      sidecarDirIndexCache.delete(chatsDir);
      sidecarDirIndexCache.set(chatsDir, cached);
      return { kind: 'names', names: cached.sidecarNames };
    }
    if (
      nowMs < cached.indexedAtMs ||
      nowMs - dirMtimeMs <= RACY_DIR_MTIME_GUARD_MS
    ) {
      // The directory mtime is too fresh (or the clock stepped back) to trust
      // a coarse-grained directory snapshot. Keep the cached index and verify
      // only the requested transcript sidecars directly instead of re-reading
      // the whole directory.
      return { kind: 'per-file' };
    }
    sidecarDirIndexCache.delete(chatsDir);
  } else {
    sidecarDirIndexCache.delete(chatsDir);
  }
  let entries: string[];
  try {
    entries = await withDiscoverySlot(() => fs.promises.readdir(chatsDir));
  } catch {
    sidecarDirIndexCache.delete(chatsDir);
    return { kind: 'per-file' };
  }
  const sidecarNames = new Set<string>();
  for (const name of entries) {
    if (name.endsWith(SESSION_TELEMETRY_SIDECAR_SUFFIX)) {
      sidecarNames.add(name);
    }
  }
  sidecarDirIndexCache.delete(chatsDir);
  sidecarDirIndexCache.set(chatsDir, {
    dev: st.dev,
    ino: st.ino,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    indexedAtMs: nowMs,
    sidecarNames,
  });
  if (sidecarDirIndexCache.size > MAX_CACHED_SIDECAR_DIRS) {
    const oldest = sidecarDirIndexCache.keys().next().value;
    if (oldest !== undefined) sidecarDirIndexCache.delete(oldest);
  }
  return { kind: 'names', names: sidecarNames };
}

export function replayEntrySidecarMatches(
  cached: { sidecarStamp?: UsageFileStamp },
  probe: SidecarProbeResult,
): boolean {
  if (!probe.exists) {
    return cached.sidecarStamp === undefined;
  }
  if (!probe.stamp || !cached.sidecarStamp) {
    return false;
  }
  return usageFileStampMatches(
    cached.sidecarStamp,
    probe.stamp,
    REPLAY_STAMP_POLICY,
  );
}

export function sidecarStampChanged(
  prev: UsageFileStamp | undefined,
  next: UsageFileStamp | undefined,
): boolean {
  if (prev === undefined && next === undefined) return false;
  if (prev === undefined || next === undefined) return true;
  return (
    prev.size !== next.size ||
    prev.dev !== next.dev ||
    prev.ino !== next.ino ||
    prev.mtimeSecs !== next.mtimeSecs ||
    prev.mtimeNanos !== next.mtimeNanos ||
    prev.mtimeMs !== next.mtimeMs ||
    prev.ctimeNs !== next.ctimeNs
  );
}

export function resolveStableSidecarCacheState(
  pre: SidecarProbeResult,
  observed: SidecarObservation | undefined,
  post: SidecarProbeResult,
): { canCache: boolean; sidecarStamp: UsageFileStamp | undefined } {
  if (!pre.exists && observed?.status === 'absent' && !post.exists) {
    return { canCache: true, sidecarStamp: undefined };
  }
  if (
    pre.exists &&
    pre.stamp &&
    observed?.status === 'read' &&
    observed.stamp &&
    post.exists &&
    post.stamp &&
    usageFileStampMatches(pre.stamp, observed.stamp, REPLAY_STAMP_POLICY) &&
    usageFileStampMatches(observed.stamp, post.stamp, REPLAY_STAMP_POLICY)
  ) {
    return { canCache: true, sidecarStamp: post.stamp };
  }
  return { canCache: false, sidecarStamp: undefined };
}

export async function* readTranscriptSidecarLines(
  filePath: string,
  onObservation?: (observation: SidecarObservation) => void,
): AsyncGenerator<string> {
  let sideHandle: Awaited<ReturnType<typeof openNoFollow>> | undefined;
  let sideStream: fs.ReadStream | undefined;
  let sideRl: readline.Interface | undefined;
  try {
    sideHandle = await openNoFollow(
      sessionTelemetrySidecarPathForTranscript(filePath),
      { nonBlocking: true },
    );
    const preSideStat = await sideHandle.stat({ bigint: true });
    if (!preSideStat.isFile()) {
      onObservation?.({ status: 'unreadable' });
      return;
    }
    sideStream = sideHandle.createReadStream({ autoClose: false });
    sideRl = readline.createInterface({
      input: sideStream,
      crlfDelay: Infinity,
    });
    for await (const rawLine of sideRl) {
      yield rawLine;
    }
    if (onObservation) {
      const postSideStat = await sideHandle.stat({ bigint: true });
      const stable =
        postSideStat.isFile() &&
        preSideStat.size === postSideStat.size &&
        preSideStat.dev === postSideStat.dev &&
        preSideStat.ino === postSideStat.ino &&
        preSideStat.mtimeNs === postSideStat.mtimeNs &&
        preSideStat.ctimeNs === postSideStat.ctimeNs;
      onObservation(
        stable
          ? { status: 'read', stamp: fileStampFromBigInt(preSideStat) }
          : { status: 'unreadable' },
      );
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    onObservation?.(
      code === 'ENOENT' || code === 'ENOTDIR'
        ? { status: 'absent' }
        : { status: 'unreadable' },
    );
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
      debugLogger.debug(
        `summarizeTranscriptFile: cannot read telemetry sidecar ${sessionTelemetrySidecarPathForTranscript(filePath)}: ${error}`,
      );
    }
  } finally {
    sideRl?.close();
    sideStream?.destroy();
    await sideHandle?.close().catch(() => undefined);
  }
}

export interface PassSidecarTracker {
  probe: (filePath: string) => SidecarProbeResult;
  revalidate: (
    filePath: string,
    forceFresh: boolean,
  ) => Promise<SidecarProbeResult>;
  has: (filePath: string) => boolean;
  getMtime: (filePath: string) => number | undefined;
  set: (filePath: string, result: SidecarProbeResult) => void;
  clear: () => void;
  prefetch: (
    filePaths: Iterable<string>,
    collectSidecarSessionIds?: Set<string>,
  ) => Promise<void>;
}

export function createPassSidecarTracker(): PassSidecarTracker {
  const byPath = new Map<string, SidecarProbeResult>();
  const probe = (filePath: string): SidecarProbeResult => {
    let cached = byPath.get(filePath);
    if (cached === undefined) {
      cached = probeSidecarPathSync(filePath);
      byPath.set(filePath, cached);
    }
    return cached;
  };
  return {
    probe,
    revalidate: async (
      filePath: string,
      forceFresh: boolean,
    ): Promise<SidecarProbeResult> => {
      if (!forceFresh) return probe(filePath);
      const result = await probeSidecarPathAsync(filePath);
      byPath.set(filePath, result);
      return result;
    },
    has: (filePath: string): boolean => probe(filePath).exists,
    getMtime: (filePath: string): number | undefined => probe(filePath).mtimeMs,
    set: (filePath: string, result: SidecarProbeResult): void => {
      byPath.set(filePath, result);
    },
    clear: (): void => {
      byPath.clear();
    },
    prefetch: async (
      filePaths: Iterable<string>,
      collectSidecarSessionIds?: Set<string>,
    ): Promise<void> => {
      const pathsByDir = new Map<string, string[]>();
      for (const filePath of filePaths) {
        const dir = path.dirname(filePath);
        const list = pathsByDir.get(dir);
        if (list) list.push(filePath);
        else pathsByDir.set(dir, [filePath]);
      }
      if (pathsByDir.size === 0) return;
      const dirEntries: Array<[string, string[]]> = [];
      const pathsToStat: string[] = [];
      for (const [chatsDir, paths] of pathsByDir) {
        if (paths.length <= MIN_PATHS_FOR_DIRECTORY_SIDECAR_INDEX) {
          for (const fp of paths) {
            if (!path.basename(fp).endsWith('.jsonl')) {
              byPath.set(fp, ABSENT_SIDECAR_PROBE);
            } else {
              pathsToStat.push(fp);
            }
          }
          continue;
        }
        dirEntries.push([chatsDir, paths]);
      }
      let dirCursor = 0;
      const dirWorker = async (): Promise<void> => {
        while (dirCursor < dirEntries.length) {
          const [chatsDir, paths] = dirEntries[dirCursor++]!;
          const lookup = await loadSidecarNamesForChatsDir(chatsDir);
          if (lookup.kind === 'per-file') {
            for (const fp of paths) {
              if (!path.basename(fp).endsWith('.jsonl')) {
                byPath.set(fp, ABSENT_SIDECAR_PROBE);
                continue;
              }
              pathsToStat.push(fp);
            }
            continue;
          }
          const sidecarNames = lookup.names;
          if (collectSidecarSessionIds) {
            for (const name of sidecarNames) {
              collectSidecarSessionIds.add(
                name.slice(0, -SESSION_TELEMETRY_SIDECAR_SUFFIX.length),
              );
            }
          }
          for (const fp of paths) {
            const base = path.basename(fp);
            if (!base.endsWith('.jsonl')) {
              byPath.set(fp, ABSENT_SIDECAR_PROBE);
              continue;
            }
            const sidecarName = path.basename(
              sessionTelemetrySidecarPathForTranscript(fp),
            );
            if (sidecarNames.has(sidecarName)) {
              pathsToStat.push(fp);
            } else {
              byPath.set(fp, ABSENT_SIDECAR_PROBE);
            }
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(DISCOVERY_CONCURRENCY, dirEntries.length) },
          () => dirWorker(),
        ),
      );
      if (pathsToStat.length === 0) return;
      let statCursor = 0;
      const statWorker = async (): Promise<void> => {
        while (statCursor < pathsToStat.length) {
          const fp = pathsToStat[statCursor++]!;
          byPath.set(fp, await probeSidecarPathAsync(fp));
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(DISCOVERY_CONCURRENCY, pathsToStat.length) },
          () => statWorker(),
        ),
      );
    },
  };
}
