/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { StatsFs } from 'node:fs';
import {
  DEFAULT_DISK_PRESSURE_CRITICAL_FREE_GB,
  DEFAULT_DISK_PRESSURE_CRITICAL_USED_PERCENT,
  DEFAULT_DISK_PRESSURE_HARD_FREE_GB,
  DEFAULT_DISK_PRESSURE_HARD_USED_PERCENT,
  DEFAULT_DISK_PRESSURE_SOFT_FREE_GB,
  DEFAULT_DISK_PRESSURE_SOFT_USED_PERCENT,
} from '@qwen-code/serve/support/config/serve-cleanup-defaults.js';

export type DaemonDiskPressureLevel = 'normal' | 'soft' | 'hard' | 'critical';
export type DaemonDiskPressureSource = 'space' | 'inodes' | 'unknown';

const BYTES_PER_GIB = 1024 * 1024 * 1024;
export const DEFAULT_DISK_SAMPLE_INTERVAL_MS = 5 * 60 * 1000;

export const DEFAULT_DISK_PRESSURE_THRESHOLDS: DaemonDiskPressureThresholds = {
  softUsedRatio: DEFAULT_DISK_PRESSURE_SOFT_USED_PERCENT / 100,
  hardUsedRatio: DEFAULT_DISK_PRESSURE_HARD_USED_PERCENT / 100,
  criticalUsedRatio: DEFAULT_DISK_PRESSURE_CRITICAL_USED_PERCENT / 100,
  softInodeUsedRatio: 0.85,
  hardInodeUsedRatio: 0.9,
  criticalInodeUsedRatio: 0.95,
  softFreeBytes: DEFAULT_DISK_PRESSURE_SOFT_FREE_GB * BYTES_PER_GIB,
  hardFreeBytes: DEFAULT_DISK_PRESSURE_HARD_FREE_GB * BYTES_PER_GIB,
  criticalFreeBytes: DEFAULT_DISK_PRESSURE_CRITICAL_FREE_GB * BYTES_PER_GIB,
};

export interface DaemonDiskPressureThresholds {
  softUsedRatio: number;
  hardUsedRatio: number;
  criticalUsedRatio: number;
  softInodeUsedRatio: number;
  hardInodeUsedRatio: number;
  criticalInodeUsedRatio: number;
  softFreeBytes: number;
  hardFreeBytes: number;
  criticalFreeBytes: number;
}

export interface DaemonDiskPressureSettingsInput {
  softUsedPercent?: number;
  hardUsedPercent?: number;
  criticalUsedPercent?: number;
  softFreeGb?: number;
  hardFreeGb?: number;
  criticalFreeGb?: number;
}

export interface DaemonDiskTarget {
  path: string;
  label: string;
}

export interface DaemonDiskMountReading {
  path: string;
  labels: string[];
  level: DaemonDiskPressureLevel;
  source: DaemonDiskPressureSource;
  totalBytes: number;
  freeBytes: number;
  usedRatio: number;
  totalInodes: number | null;
  freeInodes: number | null;
  inodeUsedRatio: number | null;
}

export interface DaemonDiskPressureSnapshot {
  level: DaemonDiskPressureLevel;
  source: DaemonDiskPressureSource;
  sampledAt: string;
  /** Deduplicated per-filesystem readings ordered worst-pressure first. */
  mounts: DaemonDiskMountReading[];
}

const LEVEL_RANK: Record<DaemonDiskPressureLevel, number> = {
  normal: 0,
  soft: 1,
  hard: 2,
  critical: 3,
};

function clampRatio(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parsePercentToRatio(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return clampRatio(value / 100, min, max);
}

function parseFreeGbToBytes(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.round(value * BYTES_PER_GIB);
}

export function resolveDiskPressureThresholds(
  input?: DaemonDiskPressureSettingsInput,
): DaemonDiskPressureThresholds {
  const softUsedRatio = parsePercentToRatio(
    input?.softUsedPercent,
    DEFAULT_DISK_PRESSURE_THRESHOLDS.softUsedRatio,
    0.5,
    0.99,
  );
  const hardUsedRatio = Math.max(
    softUsedRatio,
    parsePercentToRatio(
      input?.hardUsedPercent,
      DEFAULT_DISK_PRESSURE_THRESHOLDS.hardUsedRatio,
      0.55,
      0.99,
    ),
  );
  const criticalUsedRatio = Math.max(
    hardUsedRatio,
    parsePercentToRatio(
      input?.criticalUsedPercent,
      DEFAULT_DISK_PRESSURE_THRESHOLDS.criticalUsedRatio,
      0.6,
      0.99,
    ),
  );

  const softFreeBytes = parseFreeGbToBytes(
    input?.softFreeGb,
    DEFAULT_DISK_PRESSURE_THRESHOLDS.softFreeBytes,
  );
  const hardFreeBytes = Math.min(
    softFreeBytes,
    parseFreeGbToBytes(
      input?.hardFreeGb,
      DEFAULT_DISK_PRESSURE_THRESHOLDS.hardFreeBytes,
    ),
  );
  const criticalFreeBytes = Math.min(
    hardFreeBytes,
    parseFreeGbToBytes(
      input?.criticalFreeGb,
      DEFAULT_DISK_PRESSURE_THRESHOLDS.criticalFreeBytes,
    ),
  );

  return {
    softUsedRatio,
    hardUsedRatio,
    criticalUsedRatio,
    softInodeUsedRatio: DEFAULT_DISK_PRESSURE_THRESHOLDS.softInodeUsedRatio,
    hardInodeUsedRatio: DEFAULT_DISK_PRESSURE_THRESHOLDS.hardInodeUsedRatio,
    criticalInodeUsedRatio:
      DEFAULT_DISK_PRESSURE_THRESHOLDS.criticalInodeUsedRatio,
    softFreeBytes,
    hardFreeBytes,
    criticalFreeBytes,
  };
}

function spaceLevelFor(
  totalBytes: number,
  freeBytes: number,
  usedRatio: number,
  thresholds: DaemonDiskPressureThresholds,
): DaemonDiskPressureLevel {
  const hitsFloor = (floorBytes: number): boolean =>
    floorBytes > 0 && totalBytes > floorBytes * 2 && freeBytes < floorBytes;

  if (
    usedRatio >= thresholds.criticalUsedRatio ||
    hitsFloor(thresholds.criticalFreeBytes)
  ) {
    return 'critical';
  }
  if (
    usedRatio >= thresholds.hardUsedRatio ||
    hitsFloor(thresholds.hardFreeBytes)
  ) {
    return 'hard';
  }
  if (
    usedRatio >= thresholds.softUsedRatio ||
    hitsFloor(thresholds.softFreeBytes)
  ) {
    return 'soft';
  }
  return 'normal';
}

function inodeLevelFor(
  inodeUsedRatio: number | null,
  thresholds: DaemonDiskPressureThresholds,
): DaemonDiskPressureLevel {
  if (inodeUsedRatio === null) return 'normal';
  if (inodeUsedRatio >= thresholds.criticalInodeUsedRatio) return 'critical';
  if (inodeUsedRatio >= thresholds.hardInodeUsedRatio) return 'hard';
  if (inodeUsedRatio >= thresholds.softInodeUsedRatio) return 'soft';
  return 'normal';
}

export function classifyDiskMount(
  input: {
    path: string;
    labels: string[];
    stats: Pick<StatsFs, 'bsize' | 'blocks' | 'bavail' | 'files' | 'ffree'>;
  },
  thresholds: DaemonDiskPressureThresholds = DEFAULT_DISK_PRESSURE_THRESHOLDS,
): DaemonDiskMountReading {
  const bsize = Number(input.stats.bsize);
  const blocks = Number(input.stats.blocks);
  const bavail = Number(input.stats.bavail);
  const files = Number(input.stats.files);
  const ffree = Number(input.stats.ffree);

  const spaceMeasured =
    Number.isFinite(bsize) &&
    bsize > 0 &&
    Number.isFinite(blocks) &&
    blocks > 0 &&
    Number.isFinite(bavail) &&
    bavail >= 0;
  const totalBytes = spaceMeasured ? Math.round(blocks * bsize) : 0;
  const freeBytes = spaceMeasured
    ? Math.min(totalBytes, Math.round(bavail * bsize))
    : 0;
  const usedRatio = spaceMeasured
    ? clampRatio(1 - freeBytes / totalBytes, 0, 1)
    : 0;

  const inodesMeasured =
    Number.isFinite(files) && files > 0 && Number.isFinite(ffree) && ffree >= 0;
  const totalInodes = inodesMeasured ? Math.round(files) : null;
  const freeInodes = inodesMeasured
    ? Math.min(totalInodes!, Math.round(ffree))
    : null;
  const inodeUsedRatio = inodesMeasured
    ? clampRatio(1 - freeInodes! / totalInodes!, 0, 1)
    : null;

  const spaceLevel = spaceMeasured
    ? spaceLevelFor(totalBytes, freeBytes, usedRatio, thresholds)
    : 'normal';
  const inodeLevel = inodeLevelFor(inodeUsedRatio, thresholds);

  let level: DaemonDiskPressureLevel;
  let source: DaemonDiskPressureSource;
  if (!spaceMeasured && !inodesMeasured) {
    level = 'normal';
    source = 'unknown';
  } else if (!inodesMeasured) {
    level = spaceLevel;
    source = 'space';
  } else if (!spaceMeasured) {
    level = inodeLevel;
    source = 'inodes';
  } else if (LEVEL_RANK[inodeLevel] > LEVEL_RANK[spaceLevel]) {
    level = inodeLevel;
    source = 'inodes';
  } else if (LEVEL_RANK[spaceLevel] > LEVEL_RANK[inodeLevel]) {
    level = spaceLevel;
    source = 'space';
  } else {
    level = spaceLevel;
    source = inodeUsedRatio! > usedRatio ? 'inodes' : 'space';
  }

  return {
    path: input.path,
    labels: [...input.labels],
    level,
    source,
    totalBytes,
    freeBytes,
    usedRatio,
    totalInodes,
    freeInodes,
    inodeUsedRatio,
  };
}

export interface SampleDiskPressureDeps {
  stat?: (targetPath: string) => Promise<{ dev: number | bigint }>;
  statfs?: (
    targetPath: string,
  ) => Promise<
    Pick<StatsFs, 'bsize' | 'blocks' | 'bavail' | 'files' | 'ffree'>
  >;
  now?: () => Date;
}

async function resolveExistingAncestor(
  targetPath: string,
  statFn: (targetPath: string) => Promise<{ dev: number | bigint }>,
): Promise<{ path: string; dev: number | bigint } | undefined> {
  let current = path.resolve(targetPath);
  for (let i = 0; i < 16; i++) {
    try {
      const st = await statFn(current);
      return { path: current, dev: st.dev };
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
  return undefined;
}

function compareMountSeverity(
  a: DaemonDiskMountReading,
  b: DaemonDiskMountReading,
): number {
  const rankDiff = LEVEL_RANK[b.level] - LEVEL_RANK[a.level];
  if (rankDiff !== 0) return rankDiff;
  const aWorstRatio = Math.max(a.usedRatio, a.inodeUsedRatio ?? 0);
  const bWorstRatio = Math.max(b.usedRatio, b.inodeUsedRatio ?? 0);
  if (bWorstRatio !== aWorstRatio) return bWorstRatio - aWorstRatio;
  return a.freeBytes - b.freeBytes;
}

export async function sampleDaemonDiskPressure(
  targets: readonly DaemonDiskTarget[],
  thresholds: DaemonDiskPressureThresholds = DEFAULT_DISK_PRESSURE_THRESHOLDS,
  deps: SampleDiskPressureDeps = {},
): Promise<DaemonDiskPressureSnapshot> {
  const statFn = deps.stat ?? ((p) => fsPromises.stat(p));
  const statfsFn = deps.statfs ?? ((p) => fsPromises.statfs(p));
  const sampledAt = (deps.now?.() ?? new Date()).toISOString();

  const deduped = new Map<string, { path: string; labels: Set<string> }>();
  for (const target of targets) {
    if (!target.path) continue;
    const resolved = await resolveExistingAncestor(target.path, statFn);
    if (!resolved) continue;
    const devKey =
      resolved.dev !== 0 && resolved.dev !== 0n
        ? `dev:${String(resolved.dev)}`
        : `root:${path.parse(resolved.path).root || resolved.path}`;
    const existing = deduped.get(devKey);
    if (existing) {
      existing.labels.add(target.label);
    } else {
      deduped.set(devKey, {
        path: resolved.path,
        labels: new Set([target.label]),
      });
    }
  }

  const mounts: DaemonDiskMountReading[] = [];
  for (const entry of deduped.values()) {
    try {
      const stats = await statfsFn(entry.path);
      mounts.push(
        classifyDiskMount(
          {
            path: entry.path,
            labels: [...entry.labels],
            stats,
          },
          thresholds,
        ),
      );
    } catch {
      // Unreadable or virtual mount; skip without aborting other mounts.
    }
  }

  mounts.sort(compareMountSeverity);
  const worst = mounts[0];
  return {
    level: worst ? worst.level : 'normal',
    source: worst ? worst.source : 'unknown',
    sampledAt,
    mounts,
  };
}

export function formatDiskBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= BYTES_PER_GIB) {
    return `${(safe / BYTES_PER_GIB).toFixed(1)} GiB`;
  }
  const mib = safe / (1024 * 1024);
  if (mib >= 1) {
    return `${mib.toFixed(1)} MiB`;
  }
  const kib = safe / 1024;
  if (kib >= 1) {
    return `${kib.toFixed(0)} KiB`;
  }
  return `${Math.round(safe)} B`;
}

export function buildDiskPressureIssueMessage(
  snapshot: DaemonDiskPressureSnapshot,
): string | undefined {
  if (snapshot.level === 'normal') return undefined;
  const worst = snapshot.mounts[0];
  if (!worst) return undefined;
  if (snapshot.source === 'inodes' && worst.inodeUsedRatio !== null) {
    return (
      `Daemon disk pressure is ${snapshot.level} on ${worst.path}: ` +
      `${(worst.inodeUsedRatio * 100).toFixed(1)}% inodes used ` +
      `(${worst.freeInodes ?? 0} free). Run \`qwen daemon cleanup\` to reclaim space.`
    );
  }
  return (
    `Daemon disk pressure is ${snapshot.level} on ${worst.path}: ` +
    `${(worst.usedRatio * 100).toFixed(1)}% used ` +
    `(${formatDiskBytes(worst.freeBytes)} free). Run \`qwen daemon cleanup\` to reclaim space.`
  );
}

export interface DaemonDiskPressureMonitor {
  start(): void;
  sampleNow(): Promise<DaemonDiskPressureSnapshot>;
  snapshot(): DaemonDiskPressureSnapshot | undefined;
  stop(): Promise<void>;
}

export interface CreateDaemonDiskPressureMonitorOptions {
  getTargets: () => readonly DaemonDiskTarget[];
  getThresholds?: () => DaemonDiskPressureThresholds;
  intervalMs?: number;
  onSample?: (snapshot: DaemonDiskPressureSnapshot) => void;
  deps?: SampleDiskPressureDeps;
}

export function createDaemonDiskPressureMonitor(
  options: CreateDaemonDiskPressureMonitorOptions,
): DaemonDiskPressureMonitor {
  const intervalMs = Math.max(
    1_000,
    options.intervalMs ?? DEFAULT_DISK_SAMPLE_INTERVAL_MS,
  );
  let latest: DaemonDiskPressureSnapshot | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<DaemonDiskPressureSnapshot> | undefined;
  let stopped = false;

  const sampleNow = async (): Promise<DaemonDiskPressureSnapshot> => {
    if (inFlight) return inFlight;
    const run = (async () => {
      const thresholds =
        options.getThresholds?.() ?? DEFAULT_DISK_PRESSURE_THRESHOLDS;
      const result = await sampleDaemonDiskPressure(
        options.getTargets(),
        thresholds,
        options.deps,
      );
      if (!stopped) {
        latest = result;
        options.onSample?.(result);
      }
      return result;
    })().finally(() => {
      if (inFlight === run) inFlight = undefined;
    });
    inFlight = run;
    return run;
  };

  return {
    start() {
      if (stopped || timer) return;
      void sampleNow().catch(() => {});
      timer = setInterval(() => {
        void sampleNow().catch(() => {});
      }, intervalMs);
      timer.unref?.();
    },
    sampleNow,
    snapshot() {
      return latest;
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (inFlight) {
        await inFlight.catch(() => {});
      }
    },
  };
}
