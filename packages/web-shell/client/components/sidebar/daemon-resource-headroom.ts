/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonDiskHeadroomSummary,
  DaemonDiskSpaceSnapshot,
  DaemonHostMemoryScope,
  DaemonHostMemorySnapshot,
  DaemonHostMemorySource,
  DaemonStatusReport,
} from '../../daemon/index.js';

export type DaemonLoadAdmissionSnapshot = NonNullable<
  DaemonStatusReport['runtime']['loadAdmission']
>;

export type ResourceHeadroomLevel =
  | 'normal'
  | 'elevated'
  | 'warning'
  | 'critical';

export interface LoadHeadroomReading {
  readonly level: ResourceHeadroomLevel;
  readonly overloaded: boolean;
  readonly loadRatio: number | null;
  readonly loadRatioEnter: number;
  readonly eventLoopLagP99Ms: number | null;
  readonly eventLoopLagEnterMs: number;
  readonly displayValue: string;
}

export interface MemoryHeadroomReading {
  readonly level: ResourceHeadroomLevel;
  readonly scope: DaemonHostMemoryScope;
  readonly source: DaemonHostMemorySource;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly usedRatio: number;
  readonly usedPercent: number;
  readonly displayValue: string;
}

export interface DiskHeadroomReading {
  readonly level: ResourceHeadroomLevel;
  readonly minFreeBytes: number;
  readonly minFreeTotalBytes: number;
  readonly minFreeRatio: number;
  readonly minFreeInodeRatio?: number;
  readonly displayValue: string;
}

export interface DaemonResourceHeadroom {
  readonly load?: LoadHeadroomReading;
  readonly memory?: MemoryHeadroomReading;
  readonly disk?: DiskHeadroomReading;
  readonly hasAny: boolean;
  readonly highestLevel: ResourceHeadroomLevel;
  /** True when any metric is elevated/warning/critical. */
  readonly hasAttention: boolean;
}

export interface DaemonResourceSnapshots {
  readonly loadAdmission?: DaemonLoadAdmissionSnapshot;
  readonly hostMemory?: DaemonHostMemorySnapshot;
  readonly diskSpace?: DaemonDiskSpaceSnapshot;
}

const DEFAULT_LOAD_RATIO_ENTER = 2.0;
const DEFAULT_LAG_ENTER_MS = 1_000;
const LOAD_ELEVATED_FRACTION = 0.75;
const MEMORY_ELEVATED_RATIO = 0.8;
const DISK_ELEVATED_FREE_RATIO = 0.15;
const DISK_ELEVATED_FREE_BYTES = 20 * 1024 ** 3;
const DISK_LARGE_VOLUME_BYTES = 40 * 1024 ** 3;
const DISK_ELEVATED_FREE_INODE_RATIO = 0.25;

const LEVEL_RANK: Record<ResourceHeadroomLevel, number> = {
  normal: 0,
  elevated: 1,
  warning: 2,
  critical: 3,
};

function maxLevel(
  a: ResourceHeadroomLevel,
  b: ResourceHeadroomLevel,
): ResourceHeadroomLevel {
  return LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a;
}

export function formatCompactBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 4) return `${(safe / 1024 ** 4).toFixed(1)}T`;
  if (safe >= 1024 ** 3) {
    const gb = safe / 1024 ** 3;
    return gb >= 10 ? `${Math.round(gb)}G` : `${gb.toFixed(1)}G`;
  }
  if (safe >= 1024 ** 2) return `${Math.round(safe / 1024 ** 2)}M`;
  if (safe >= 1024) return `${Math.round(safe / 1024)}K`;
  return `${Math.round(safe)}B`;
}

function diskMountSeverityRank(level: string): number {
  if (level === 'critical') return 2;
  if (level === 'warning') return 1;
  return 0;
}

function diskMountByteSeverityRank(
  mount: DaemonDiskSpaceSnapshot['mounts'][number],
): number {
  if (mount.reason === 'bytes') return diskMountSeverityRank(mount.level);
  if (mount.reason === 'both') {
    return mount.freeBytes < mount.critExitBytes ? 2 : 1;
  }
  return 0;
}

function diskMountInodeMargin(
  mount: DaemonDiskSpaceSnapshot['mounts'][number],
): number | undefined {
  if (mount.freeInodeRatio === null || mount.freeInodes === null) {
    return undefined;
  }
  return mount.warnEnterInodes !== null && mount.warnEnterInodes > 0
    ? mount.freeInodes / mount.warnEnterInodes
    : mount.freeInodeRatio;
}

function deriveDiskHeadroomSummary(
  diskSpace: DaemonDiskSpaceSnapshot,
): DaemonDiskHeadroomSummary | undefined {
  if (diskSpace.headroom) return diskSpace.headroom;
  if (diskSpace.mounts.length === 0) return undefined;
  let worstBytes = diskSpace.mounts[0]!;
  let worstInodes: (typeof diskSpace.mounts)[number] | undefined;
  let worstInodeMargin: number | undefined;
  for (const mount of diskSpace.mounts) {
    const rankDiff =
      diskMountByteSeverityRank(mount) - diskMountByteSeverityRank(worstBytes);
    const mountMargin =
      mount.warnEnterBytes > 0
        ? mount.freeBytes / mount.warnEnterBytes
        : mount.freeRatio;
    const worstMargin =
      worstBytes.warnEnterBytes > 0
        ? worstBytes.freeBytes / worstBytes.warnEnterBytes
        : worstBytes.freeRatio;
    if (
      rankDiff > 0 ||
      (rankDiff === 0 &&
        (mountMargin < worstMargin ||
          (mountMargin === worstMargin &&
            mount.freeBytes < worstBytes.freeBytes)))
    ) {
      worstBytes = mount;
    }
    const inodeMargin = diskMountInodeMargin(mount);
    if (inodeMargin !== undefined) {
      const tighter =
        worstInodes === undefined ||
        inodeMargin < worstInodeMargin! ||
        (inodeMargin === worstInodeMargin &&
          mount.freeInodes! < worstInodes.freeInodes!);
      if (tighter) {
        worstInodes = mount;
        worstInodeMargin = inodeMargin;
      }
    }
  }
  return {
    minFreeBytes: worstBytes.freeBytes,
    minFreeTotalBytes: worstBytes.totalBytes,
    minFreeRatio: worstBytes.freeRatio,
    ...(worstInodes &&
    worstInodes.freeInodeRatio !== null &&
    worstInodes.freeInodes !== null
      ? {
          minFreeInodeRatio: worstInodes.freeInodeRatio,
          minFreeInodes: worstInodes.freeInodes,
        }
      : {}),
  };
}

function resolveLoadReading(
  loadAdmission: DaemonLoadAdmissionSnapshot | undefined,
): LoadHeadroomReading | undefined {
  if (!loadAdmission?.enabled) return undefined;
  if (loadAdmission.sampledAtMs <= 0 && !loadAdmission.overloaded) {
    return undefined;
  }
  const hasLoad =
    typeof loadAdmission.loadRatio === 'number' &&
    Number.isFinite(loadAdmission.loadRatio);
  const hasLag =
    typeof loadAdmission.eventLoopLagP99Ms === 'number' &&
    Number.isFinite(loadAdmission.eventLoopLagP99Ms);
  if (!hasLoad && !hasLag) return undefined;

  const loadRatio = hasLoad ? Math.max(0, loadAdmission.loadRatio) : null;
  const eventLoopLagP99Ms = hasLag
    ? Math.max(0, loadAdmission.eventLoopLagP99Ms)
    : null;
  const loadRatioEnter =
    loadAdmission.thresholds?.loadRatioEnter ?? DEFAULT_LOAD_RATIO_ENTER;
  const eventLoopLagEnterMs =
    loadAdmission.thresholds?.eventLoopLagEnterMs ?? DEFAULT_LAG_ENTER_MS;

  let level: ResourceHeadroomLevel = 'normal';
  if (loadAdmission.overloaded) {
    level = 'critical';
  } else if (
    (loadRatio !== null &&
      loadRatio >= loadRatioEnter * LOAD_ELEVATED_FRACTION) ||
    (eventLoopLagP99Ms !== null &&
      eventLoopLagP99Ms >= eventLoopLagEnterMs * LOAD_ELEVATED_FRACTION)
  ) {
    level = 'elevated';
  }

  const displayValue =
    loadRatio !== null
      ? `${loadRatio >= 10 ? loadRatio.toFixed(0) : loadRatio.toFixed(1)}x`
      : `${Math.round(eventLoopLagP99Ms!)}ms`;

  return {
    level,
    overloaded: loadAdmission.overloaded,
    loadRatio,
    loadRatioEnter,
    eventLoopLagP99Ms,
    eventLoopLagEnterMs,
    displayValue,
  };
}

function resolveMemoryReading(
  hostMemory: DaemonHostMemorySnapshot | undefined,
): MemoryHeadroomReading | undefined {
  if (!hostMemory?.enabled) return undefined;
  if (hostMemory.sampledAtMs <= 0 || hostMemory.totalBytes <= 0) {
    return undefined;
  }
  const usedRatio = Math.min(1, Math.max(0, hostMemory.usedRatio));
  const usedPercent = Math.round(usedRatio * 100);
  let level: ResourceHeadroomLevel = 'normal';
  if (hostMemory.scope !== 'daemon_tree') {
    if (hostMemory.level === 'critical') level = 'critical';
    else if (hostMemory.level === 'warning') level = 'warning';
    else if (usedRatio >= MEMORY_ELEVATED_RATIO) level = 'elevated';
  }
  return {
    level,
    scope: hostMemory.scope,
    source: hostMemory.source,
    usedBytes: hostMemory.usedBytes,
    availableBytes: hostMemory.availableBytes,
    totalBytes: hostMemory.totalBytes,
    usedRatio,
    usedPercent,
    displayValue: `${usedPercent}%`,
  };
}

function resolveDiskReading(
  diskSpace: DaemonDiskSpaceSnapshot | undefined,
): DiskHeadroomReading | undefined {
  if (!diskSpace?.enabled) return undefined;
  if (diskSpace.sampledAtMs <= 0) return undefined;
  const summary = deriveDiskHeadroomSummary(diskSpace);
  if (!summary) return undefined;

  let level: ResourceHeadroomLevel = 'normal';
  if (diskSpace.level === 'critical') {
    level = 'critical';
  } else if (diskSpace.level === 'warning') {
    level = 'warning';
  } else {
    const tightRatio = summary.minFreeRatio < DISK_ELEVATED_FREE_RATIO;
    const tightLargeVolume =
      summary.minFreeTotalBytes >= DISK_LARGE_VOLUME_BYTES &&
      summary.minFreeBytes < DISK_ELEVATED_FREE_BYTES;
    const tightInodes =
      summary.minFreeInodeRatio !== undefined &&
      summary.minFreeInodeRatio < DISK_ELEVATED_FREE_INODE_RATIO;
    if (tightRatio || tightLargeVolume || tightInodes) {
      level = 'elevated';
    }
  }

  return {
    level,
    minFreeBytes: summary.minFreeBytes,
    minFreeTotalBytes: summary.minFreeTotalBytes,
    minFreeRatio: summary.minFreeRatio,
    ...(summary.minFreeInodeRatio !== undefined
      ? { minFreeInodeRatio: summary.minFreeInodeRatio }
      : {}),
    displayValue: formatCompactBytes(summary.minFreeBytes),
  };
}

export function buildDaemonResourceHeadroom(
  snapshots: DaemonResourceSnapshots,
): DaemonResourceHeadroom {
  const load = resolveLoadReading(snapshots.loadAdmission);
  const memory = resolveMemoryReading(snapshots.hostMemory);
  const disk = resolveDiskReading(snapshots.diskSpace);
  let highestLevel: ResourceHeadroomLevel = 'normal';
  if (load) highestLevel = maxLevel(highestLevel, load.level);
  if (memory) highestLevel = maxLevel(highestLevel, memory.level);
  if (disk) highestLevel = maxLevel(highestLevel, disk.level);
  const hasAny = Boolean(load || memory || disk);
  return {
    ...(load ? { load } : {}),
    ...(memory ? { memory } : {}),
    ...(disk ? { disk } : {}),
    hasAny,
    highestLevel,
    hasAttention: highestLevel !== 'normal',
  };
}

export function hasActiveHostMemoryAlert(
  hostMemory: DaemonHostMemorySnapshot | undefined,
): boolean {
  return Boolean(
    hostMemory?.enabled &&
      hostMemory.scope !== 'daemon_tree' &&
      hostMemory.level !== 'ok',
  );
}
