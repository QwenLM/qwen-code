/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';
import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';

export const DISK_SPACE_SAMPLE_MS = 30_000;

export const DISK_BYTES_WARN_ENTER_CAP = 5 * 1024 ** 3;
export const DISK_BYTES_WARN_EXIT_CAP = 6 * 1024 ** 3;
export const DISK_BYTES_WARN_ENTER_MAX = 50 * 1024 ** 3;
export const DISK_BYTES_WARN_EXIT_MAX = 60 * 1024 ** 3;
export const DISK_BYTES_CRIT_ENTER_MAX = 20 * 1024 ** 3;
export const DISK_BYTES_CRIT_EXIT_MAX = 25 * 1024 ** 3;

export const DISK_BYTES_WARN_ENTER_RATIO = 0.1;
export const DISK_BYTES_WARN_EXIT_RATIO = 0.12;
export const DISK_BYTES_WARN_ENTER_SCALE_RATIO = 0.05;
export const DISK_BYTES_WARN_EXIT_SCALE_RATIO = 0.06;
export const DISK_BYTES_CRIT_ENTER_RATIO = 0.02;
export const DISK_BYTES_CRIT_EXIT_RATIO = 0.03;

export const DISK_INODES_MIN_TOTAL = 1_000;
export const DISK_INODES_WARN_ENTER_CAP = 50_000;
export const DISK_INODES_WARN_EXIT_CAP = 60_000;
export const DISK_INODES_CRIT_ENTER_CAP = 10_000;
export const DISK_INODES_CRIT_EXIT_CAP = 15_000;

export const DISK_INODES_WARN_ENTER_RATIO = 0.05;
export const DISK_INODES_WARN_EXIT_RATIO = 0.06;
export const DISK_INODES_CRIT_ENTER_RATIO = 0.01;
export const DISK_INODES_CRIT_EXIT_RATIO = 0.015;

export type DiskSpaceLevel = 'ok' | 'warning' | 'critical';
export type DiskSpaceReason = 'bytes' | 'inodes' | 'both';
export type DiskSpaceTargetRole = 'qwen_home' | 'workspace' | 'tmpdir';

export interface DiskSpaceTarget {
  readonly path: string;
  readonly role: DiskSpaceTargetRole;
}

export interface DiskSpaceMountSnapshot {
  readonly deviceKey: string;
  readonly probePath: string;
  readonly paths: readonly string[];
  readonly roles: readonly DiskSpaceTargetRole[];
  /** Epoch ms when this mount's byte figures were genuinely read. */
  readonly sampledAtMs?: number;
  /**
   * Epoch ms when the inode figures were genuinely read. Differs from
   * `sampledAtMs` on a tick that re-read bytes but carried inode figures, so a
   * stale inode count is never presented as a live one.
   */
  readonly inodesSampledAtMs?: number;
  readonly level: DiskSpaceLevel;
  readonly reason: DiskSpaceReason | null;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly freeRatio: number;
  readonly freeInodes: number | null;
  readonly totalInodes: number | null;
  readonly freeInodeRatio: number | null;
  readonly warnEnterBytes: number;
  readonly warnExitBytes: number;
  readonly critEnterBytes: number;
  readonly critExitBytes: number;
  readonly warnEnterInodes: number | null;
  readonly warnExitInodes: number | null;
  readonly critEnterInodes: number | null;
  readonly critExitInodes: number | null;
}

export interface DiskHeadroomSummary {
  readonly minFreeBytes: number;
  readonly minFreeTotalBytes: number;
  readonly minFreeRatio: number;
  readonly minFreeInodeRatio?: number;
  readonly minFreeInodes?: number;
}

export interface DiskSpaceSnapshot {
  readonly enabled: boolean;
  readonly level: DiskSpaceLevel;
  /** Epoch ms of the last fully completed sample; 0 until then. */
  readonly sampledAtMs: number;
  /**
   * Epoch ms of the latest sampling attempt, whether or not it read anything.
   * Consumers compare it against the mount readings to tell a tick that carried
   * every device apart from a genuinely fresh complete sample.
   */
  readonly tickSampledAtMs?: number;
  readonly mounts: readonly DiskSpaceMountSnapshot[];
  /** Compact worst-mount headroom summary kept even when healthy. */
  readonly headroom?: DiskHeadroomSummary;
}

function diskLevelRank(level: DiskSpaceLevel): number {
  if (level === 'critical') return 2;
  if (level === 'warning') return 1;
  return 0;
}

function mountByteSeverityRank(
  mount: DiskSpaceMountSnapshot,
  byteLevel?: DiskSpaceLevel,
): number {
  if (byteLevel !== undefined) return diskLevelRank(byteLevel);
  if (mount.reason === 'bytes') return diskLevelRank(mount.level);
  if (mount.reason === 'both') {
    return mount.freeBytes < mount.critExitBytes ? 2 : 1;
  }
  return 0;
}

function isTighterByteMount(
  candidate: DiskSpaceMountSnapshot,
  current: DiskSpaceMountSnapshot,
  byteLevels?: ReadonlyMap<string, DiskSpaceLevel>,
): boolean {
  const rankDiff =
    mountByteSeverityRank(candidate, byteLevels?.get(candidate.deviceKey)) -
    mountByteSeverityRank(current, byteLevels?.get(current.deviceKey));
  if (rankDiff !== 0) return rankDiff > 0;
  const candidateMargin =
    candidate.warnEnterBytes > 0
      ? candidate.freeBytes / candidate.warnEnterBytes
      : candidate.freeRatio;
  const currentMargin =
    current.warnEnterBytes > 0
      ? current.freeBytes / current.warnEnterBytes
      : current.freeRatio;
  if (candidateMargin !== currentMargin) {
    return candidateMargin < currentMargin;
  }
  return candidate.freeBytes < current.freeBytes;
}

function inodeHeadroomMargin(
  mount: DiskSpaceMountSnapshot,
): number | undefined {
  if (mount.freeInodes === null || mount.freeInodeRatio === null) {
    return undefined;
  }
  return mount.warnEnterInodes !== null && mount.warnEnterInodes > 0
    ? mount.freeInodes / mount.warnEnterInodes
    : mount.freeInodeRatio;
}

function isTighterInodeMount(
  candidate: DiskSpaceMountSnapshot,
  current: DiskSpaceMountSnapshot,
  candidateMargin: number,
  currentMargin: number,
): boolean {
  if (candidateMargin !== currentMargin) {
    return candidateMargin < currentMargin;
  }
  return candidate.freeInodes! < current.freeInodes!;
}

export function summarizeDiskHeadroom(
  mounts: readonly DiskSpaceMountSnapshot[],
  byteLevels?: ReadonlyMap<string, DiskSpaceLevel>,
): DiskHeadroomSummary | undefined {
  if (mounts.length === 0) return undefined;
  let worstBytesMount = mounts[0]!;
  let worstInodeMount: DiskSpaceMountSnapshot | undefined;
  let worstInodeMargin: number | undefined;
  for (const mount of mounts) {
    if (isTighterByteMount(mount, worstBytesMount, byteLevels)) {
      worstBytesMount = mount;
    }
    const inodeMargin = inodeHeadroomMargin(mount);
    if (inodeMargin !== undefined) {
      if (
        worstInodeMount === undefined ||
        isTighterInodeMount(
          mount,
          worstInodeMount,
          inodeMargin,
          worstInodeMargin!,
        )
      ) {
        worstInodeMount = mount;
        worstInodeMargin = inodeMargin;
      }
    }
  }
  const roundRatio = (value: number): number => Number(value.toFixed(4));
  return {
    minFreeBytes: worstBytesMount.freeBytes,
    minFreeTotalBytes: worstBytesMount.totalBytes,
    minFreeRatio: roundRatio(worstBytesMount.freeRatio),
    ...(worstInodeMount &&
    worstInodeMount.freeInodeRatio !== null &&
    worstInodeMount.freeInodes !== null
      ? {
          minFreeInodeRatio: roundRatio(worstInodeMount.freeInodeRatio),
          minFreeInodes: worstInodeMount.freeInodes,
        }
      : {}),
  };
}

export const DISABLED_DISK_SPACE_SNAPSHOT: DiskSpaceSnapshot = {
  enabled: false,
  level: 'ok',
  sampledAtMs: 0,
  mounts: [],
};

export interface DiskSpaceStatReading {
  readonly dev: number;
}

export interface DiskSpaceStatFsReading {
  readonly bsize: number;
  readonly blocks: number;
  readonly bavail: number;
  readonly files: number;
  readonly ffree: number;
}

export interface DiskSpaceMonitorOptions {
  readonly getTargets: () => readonly DiskSpaceTarget[];
  readonly sampleMs?: number;
  readonly autoStart?: boolean;
  readonly stat?: (targetPath: string) => Promise<DiskSpaceStatReading>;
  readonly statfs?: (targetPath: string) => Promise<DiskSpaceStatFsReading>;
  readonly now?: () => number;
}

export interface DiskSpaceMonitor {
  readonly snapshot: () => DiskSpaceSnapshot;
  readonly refresh: () => Promise<DiskSpaceSnapshot>;
  readonly dispose: () => void;
}

export interface DiskSpaceStatusIssue {
  readonly code: 'daemon_disk_low' | 'daemon_disk_critical';
  readonly severity: 'warning' | 'error';
  readonly message: string;
}

interface MetricThresholds {
  readonly warnEnter: number;
  readonly warnExit: number;
  readonly critEnter: number;
  readonly critExit: number;
}

interface DeviceHysteresisState {
  bytes: DiskSpaceLevel;
  inodes: DiskSpaceLevel;
}

const ROLE_ORDER: Record<DiskSpaceTargetRole, number> = {
  qwen_home: 0,
  workspace: 1,
  tmpdir: 2,
};

const LEVEL_RANK: Record<DiskSpaceLevel, number> = {
  ok: 0,
  warning: 1,
  critical: 2,
};

const MAX_ANCESTOR_ASCENT = 64;

export function advanceDiskMetricLevel(
  current: DiskSpaceLevel,
  value: number,
  thresholds: MetricThresholds,
): DiskSpaceLevel {
  if (current === 'ok') {
    if (value < thresholds.critEnter) return 'critical';
    if (value < thresholds.warnEnter) return 'warning';
    return 'ok';
  }
  if (current === 'warning') {
    if (value < thresholds.critEnter) return 'critical';
    if (value >= thresholds.warnExit) return 'ok';
    return 'warning';
  }
  if (value >= thresholds.warnExit) return 'ok';
  if (value >= thresholds.critExit) return 'warning';
  return 'critical';
}

function computeLargeVolumeThreshold(
  totalBytes: number,
  smallCap: number,
  smallRatio: number,
  scaleRatio: number,
  max: number,
): number {
  return Math.min(
    max,
    Math.max(
      Math.min(smallCap, totalBytes * smallRatio),
      totalBytes * scaleRatio,
    ),
  );
}

export function computeByteThresholds(totalBytes: number): MetricThresholds {
  return {
    warnEnter: computeLargeVolumeThreshold(
      totalBytes,
      DISK_BYTES_WARN_ENTER_CAP,
      DISK_BYTES_WARN_ENTER_RATIO,
      DISK_BYTES_WARN_ENTER_SCALE_RATIO,
      DISK_BYTES_WARN_ENTER_MAX,
    ),
    warnExit: computeLargeVolumeThreshold(
      totalBytes,
      DISK_BYTES_WARN_EXIT_CAP,
      DISK_BYTES_WARN_EXIT_RATIO,
      DISK_BYTES_WARN_EXIT_SCALE_RATIO,
      DISK_BYTES_WARN_EXIT_MAX,
    ),
    critEnter: Math.min(
      DISK_BYTES_CRIT_ENTER_MAX,
      totalBytes * DISK_BYTES_CRIT_ENTER_RATIO,
    ),
    critExit: Math.min(
      DISK_BYTES_CRIT_EXIT_MAX,
      totalBytes * DISK_BYTES_CRIT_EXIT_RATIO,
    ),
  };
}

export function computeInodeThresholds(totalInodes: number): MetricThresholds {
  return {
    warnEnter: Math.min(
      DISK_INODES_WARN_ENTER_CAP,
      Math.floor(totalInodes * DISK_INODES_WARN_ENTER_RATIO),
    ),
    warnExit: Math.min(
      DISK_INODES_WARN_EXIT_CAP,
      Math.floor(totalInodes * DISK_INODES_WARN_EXIT_RATIO),
    ),
    critEnter: Math.min(
      DISK_INODES_CRIT_ENTER_CAP,
      Math.floor(totalInodes * DISK_INODES_CRIT_ENTER_RATIO),
    ),
    critExit: Math.min(
      DISK_INODES_CRIT_EXIT_CAP,
      Math.floor(totalInodes * DISK_INODES_CRIT_EXIT_RATIO),
    ),
  };
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function resolveStatTarget(
  rawPath: string,
  statFn: (targetPath: string) => Promise<DiskSpaceStatReading>,
): Promise<{ probePath: string; deviceKey: string } | null> {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let current = path.resolve(trimmed);
  for (let depth = 0; depth < MAX_ANCESTOR_ASCENT; depth += 1) {
    try {
      const stat = await statFn(current);
      const deviceKey =
        typeof stat.dev === 'number' && Number.isFinite(stat.dev)
          ? `dev:${stat.dev}`
          : `path:${current}`;
      return { probePath: current, deviceKey };
    } catch (error) {
      const code = getErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  return null;
}

function highestLevel(a: DiskSpaceLevel, b: DiskSpaceLevel): DiskSpaceLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

function resolveMountReason(
  bytesLevel: DiskSpaceLevel,
  inodesLevel: DiskSpaceLevel,
): DiskSpaceReason | null {
  const bytesAlert = bytesLevel !== 'ok';
  const inodesAlert = inodesLevel !== 'ok';
  if (bytesAlert && inodesAlert) return 'both';
  if (bytesAlert) return 'bytes';
  if (inodesAlert) return 'inodes';
  return null;
}

function compareMounts(
  a: DiskSpaceMountSnapshot,
  b: DiskSpaceMountSnapshot,
): number {
  const rankDiff = LEVEL_RANK[b.level] - LEVEL_RANK[a.level];
  if (rankDiff !== 0) return rankDiff;
  if (a.freeBytes !== b.freeBytes) return a.freeBytes - b.freeBytes;
  return a.probePath.localeCompare(b.probePath);
}

export function createDiskSpaceMonitor(
  options: DiskSpaceMonitorOptions,
): DiskSpaceMonitor {
  const sampleMs = options.sampleMs ?? DISK_SPACE_SAMPLE_MS;
  const statFn = options.stat ?? ((p: string) => fs.stat(p));
  const statfsFn = options.statfs ?? ((p: string) => fs.statfs(p));
  const now = options.now ?? (() => Date.now());
  const deviceStates = new Map<string, DeviceHysteresisState>();
  // Last device each targeted path resolved to. Resolution itself can fail
  // transiently (EIO/EPERM on a network mount), and without this memory such a
  // path would look departed and its hysteresis would be pruned.
  const lastDeviceByPath = new Map<string, string>();
  // Last path `stat()` actually succeeded on for each target. `resolveStatTarget`
  // ascends past a missing leaf, so the probe path can differ from the target;
  // both the sampled and the carried builder must name that same resolved path.
  const probePathByPath = new Map<string, string>();
  // Last mounted reading per device, carried into a tick whose probe fails so a
  // still-monitored device stays visible at its retained level.
  const lastMounts = new Map<string, DiskSpaceMountSnapshot>();

  let latest: DiskSpaceSnapshot = {
    enabled: true,
    level: 'ok',
    sampledAtMs: 0,
    mounts: [],
  };
  let disposed = false;
  let inFlight: Promise<DiskSpaceSnapshot> | null = null;

  const runSample = async (): Promise<DiskSpaceSnapshot> => {
    const tickSampledAtMs = now();
    const rawTargets = options.getTargets();
    const groups = new Map<
      string,
      {
        probePath: string;
        paths: string[];
        seenPaths: Set<string>;
        roles: Set<DiskSpaceTargetRole>;
      }
    >();

    const attemptedDevices = new Set<string>();
    const targetedPaths = new Set<string>();
    const unresolvedPaths: string[] = [];
    let unresolvedTargets = 0;
    // One path can be targeted under several roles (`--workspace /tmp`), so keep
    // every role: a carried tick must not narrow the attribution.
    const rolesByPath = new Map<string, Set<DiskSpaceTargetRole>>();

    for (const target of rawTargets) {
      if (disposed) return latest;
      const trimmed = target.path.trim();
      if (!trimmed) continue;
      const normalized = path.resolve(trimmed);
      targetedPaths.add(normalized);
      const pathRoles = rolesByPath.get(normalized) ?? new Set();
      pathRoles.add(target.role);
      rolesByPath.set(normalized, pathRoles);
      const resolved = await resolveStatTarget(normalized, statFn);
      if (!resolved) {
        unresolvedTargets += 1;
        unresolvedPaths.push(normalized);
        const remembered = lastDeviceByPath.get(normalized);
        if (remembered !== undefined) attemptedDevices.add(remembered);
        continue;
      }
      lastDeviceByPath.set(normalized, resolved.deviceKey);
      probePathByPath.set(normalized, resolved.probePath);
      let group = groups.get(resolved.deviceKey);
      if (!group) {
        group = {
          probePath: resolved.probePath,
          paths: [],
          seenPaths: new Set<string>(),
          roles: new Set<DiskSpaceTargetRole>(),
        };
        groups.set(resolved.deviceKey, group);
      }
      if (!group.seenPaths.has(normalized)) {
        group.seenPaths.add(normalized);
        group.paths.push(normalized);
      }
      group.roles.add(target.role);
    }

    // A target whose own stat() failed is still monitored. When its remembered
    // device was read through a sibling this tick, keep that path and its roles
    // on the fresh mount instead of dropping them until the next failure.
    for (const normalized of unresolvedPaths) {
      const remembered = lastDeviceByPath.get(normalized);
      if (remembered === undefined) continue;
      const group = groups.get(remembered);
      if (!group) continue;
      if (!group.seenPaths.has(normalized)) {
        group.seenPaths.add(normalized);
        group.paths.push(normalized);
      }
      for (const role of rolesByPath.get(normalized) ?? [])
        group.roles.add(role);
    }

    const mounts: DiskSpaceMountSnapshot[] = [];

    for (const [deviceKey, group] of groups) {
      if (disposed) return latest;
      // Attempted, not necessarily sampled: a still-monitored device keeps its
      // hysteresis when this tick's probe rejects the read, and its last reading
      // is carried into the published snapshot below, so a transient EIO or
      // malformed reading cannot silently clear or downgrade an established
      // alert on the failing tick either. Prune only departed targets.
      attemptedDevices.add(deviceKey);
      let reading: DiskSpaceStatFsReading;
      try {
        reading = await statfsFn(group.probePath);
      } catch {
        continue;
      }
      const bsize = Number(reading.bsize);
      const blocks = Number(reading.blocks);
      const bavail = Number(reading.bavail);
      if (
        !Number.isFinite(bsize) ||
        bsize <= 0 ||
        !Number.isFinite(blocks) ||
        blocks <= 0 ||
        !Number.isFinite(bavail) ||
        bavail < 0
      ) {
        continue;
      }
      const totalBytes = blocks * bsize;
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
        continue;
      }
      const freeBytes = Math.min(bavail * bsize, totalBytes);
      const freeRatio = freeBytes / totalBytes;
      const byteThresholds = computeByteThresholds(totalBytes);

      const state = deviceStates.get(deviceKey) ?? {
        bytes: 'ok',
        inodes: 'ok',
      };
      state.bytes = advanceDiskMetricLevel(
        state.bytes,
        freeBytes,
        byteThresholds,
      );

      const files = Number(reading.files);
      const ffree = Number(reading.ffree);
      const hasInodes =
        Number.isFinite(files) &&
        Number.isFinite(ffree) &&
        files >= DISK_INODES_MIN_TOTAL &&
        ffree >= 0 &&
        ffree <= files;

      let inodeThresholds: MetricThresholds | null = null;
      if (hasInodes) {
        inodeThresholds = computeInodeThresholds(files);
        state.inodes = advanceDiskMetricLevel(
          state.inodes,
          ffree,
          inodeThresholds,
        );
      } else {
        // An otherwise valid reading with no usable inode data is not evidence
        // that inode pressure recovered; retain the established level.
      }

      deviceStates.set(deviceKey, state);

      const prevMount = lastMounts.get(deviceKey);
      const carryInodes =
        !hasInodes &&
        state.inodes !== 'ok' &&
        prevMount !== undefined &&
        prevMount.freeInodes !== null &&
        prevMount.totalInodes !== null &&
        prevMount.freeInodeRatio !== null;

      const level = highestLevel(state.bytes, state.inodes);
      const reason = resolveMountReason(state.bytes, state.inodes);
      const roles = [...group.roles].sort(
        (a, b) => ROLE_ORDER[a] - ROLE_ORDER[b],
      );

      const mount: DiskSpaceMountSnapshot = {
        deviceKey,
        probePath: group.probePath,
        paths: group.paths,
        roles,
        level,
        reason,
        sampledAtMs: tickSampledAtMs,
        inodesSampledAtMs: hasInodes
          ? tickSampledAtMs
          : carryInodes
            ? (prevMount.inodesSampledAtMs ?? prevMount.sampledAtMs)
            : undefined,
        freeBytes,
        totalBytes,
        freeRatio,
        freeInodes: hasInodes
          ? ffree
          : carryInodes
            ? prevMount.freeInodes
            : null,
        totalInodes: hasInodes
          ? files
          : carryInodes
            ? prevMount.totalInodes
            : null,
        freeInodeRatio: hasInodes
          ? ffree / files
          : carryInodes
            ? prevMount.freeInodeRatio
            : null,
        warnEnterBytes: byteThresholds.warnEnter,
        warnExitBytes: byteThresholds.warnExit,
        critEnterBytes: byteThresholds.critEnter,
        critExitBytes: byteThresholds.critExit,
        warnEnterInodes: inodeThresholds
          ? inodeThresholds.warnEnter
          : carryInodes
            ? prevMount.warnEnterInodes
            : null,
        warnExitInodes: inodeThresholds
          ? inodeThresholds.warnExit
          : carryInodes
            ? prevMount.warnExitInodes
            : null,
        critEnterInodes: inodeThresholds
          ? inodeThresholds.critEnter
          : carryInodes
            ? prevMount.critEnterInodes
            : null,
        critExitInodes: inodeThresholds
          ? inodeThresholds.critExit
          : carryInodes
            ? prevMount.critExitInodes
            : null,
      };
      mounts.push(mount);
      lastMounts.set(deviceKey, mount);
    }

    if (disposed) return latest;

    // A complete sample needs a real reading for every device, not merely one
    // healthy sibling. Otherwise the sentinel must not advance and certify a
    // still-unseen device as recovered to downstream consumers.
    const completeSample =
      mounts.length > 0 &&
      mounts.length === groups.size &&
      unresolvedTargets === 0;

    for (const key of deviceStates.keys()) {
      if (!attemptedDevices.has(key)) {
        deviceStates.delete(key);
      }
    }
    // Drop departed paths before the next tick so a path that leaves a shared
    // device cannot later re-enter while failing stat() and keep that old
    // device attempted after its remaining siblings depart.
    for (const key of lastDeviceByPath.keys()) {
      if (!targetedPaths.has(key)) {
        lastDeviceByPath.delete(key);
      }
    }
    for (const key of probePathByPath.keys()) {
      if (!targetedPaths.has(key)) {
        probePathByPath.delete(key);
      }
    }
    for (const key of lastMounts.keys()) {
      if (!attemptedDevices.has(key)) {
        lastMounts.delete(key);
      }
    }

    // Fold retained state for attempted devices that produced no mount this
    // tick: their hysteresis still describes a monitored filesystem, so a
    // failed probe must neither publish an `ok` aggregate nor hide which device
    // it concerns. Carried mounts keep last-known readings for this interval.
    for (const key of attemptedDevices) {
      if (mounts.some((mount) => mount.deviceKey === key)) continue;
      const carried = lastMounts.get(key);
      if (!carried) continue;
      const paths: string[] = [];
      const roles = new Set<DiskSpaceTargetRole>();
      for (const normalized of targetedPaths) {
        if (lastDeviceByPath.get(normalized) !== key) continue;
        paths.push(normalized);
        for (const role of rolesByPath.get(normalized) ?? []) roles.add(role);
      }
      // Retain the level, byte/inode figures AND the actual reading times, but
      // rebuild target attribution so a departed path is not still advertised.
      // `probePath` is what issue text and copied diagnostics print: name the
      // resolved probe of a path this tick still monitors, so the alert does not
      // flip between the raw target and the resolved parent across ticks.
      const survivingProbes = paths
        .map((p) => probePathByPath.get(p))
        .filter((p): p is string => p !== undefined);
      // Keep the name the previous mount used while a monitored path still
      // resolves to it: picking the first surviving probe instead would flip
      // the alert between siblings whenever one target's own stat() fails.
      mounts.push({
        ...carried,
        probePath: survivingProbes.includes(carried.probePath)
          ? carried.probePath
          : (survivingProbes[0] ?? carried.probePath),
        paths: paths.length > 0 ? paths : carried.paths,
        roles:
          roles.size > 0
            ? [...roles].sort((a, b) => ROLE_ORDER[a] - ROLE_ORDER[b])
            : carried.roles,
      });
    }

    mounts.sort(compareMounts);
    let aggregateLevel: DiskSpaceLevel = 'ok';
    for (const mount of mounts) {
      aggregateLevel = highestLevel(aggregateLevel, mount.level);
    }

    const byteLevels = new Map<string, DiskSpaceLevel>();
    for (const [key, state] of deviceStates) {
      byteLevels.set(key, state.bytes);
    }
    const headroom = summarizeDiskHeadroom(mounts, byteLevels);
    latest = {
      enabled: true,
      level: aggregateLevel,
      sampledAtMs: completeSample ? tickSampledAtMs : latest.sampledAtMs,
      tickSampledAtMs,
      mounts,
      ...(headroom ? { headroom } : {}),
    };
    return latest;
  };

  const refresh = (): Promise<DiskSpaceSnapshot> => {
    if (disposed) return Promise.resolve(latest);
    if (inFlight) return inFlight;
    const pending = runSample().finally(() => {
      if (inFlight === pending) {
        inFlight = null;
      }
    });
    inFlight = pending;
    return pending;
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  if (options.autoStart !== false) {
    queueMicrotask(() => {
      if (!disposed) void refresh();
    });
    timer = setInterval(() => {
      void refresh();
    }, sampleMs);
    timer.unref();
  }

  return {
    snapshot: () => latest,
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}

export interface DiskSpaceWorkspaceCandidate {
  readonly workspaceCwd: string;
  readonly internal?: boolean;
  readonly provenance?: WorkspaceRuntimeProvenance;
}

export function collectDaemonDiskSpaceTargets(input: {
  readonly qwenHomeDir?: string;
  readonly tmpDir?: string;
  readonly getWorkspaces?: () => readonly DiskSpaceWorkspaceCandidate[];
  readonly getWorkspaceRegistry?: () =>
    | { readonly listAll: () => readonly DiskSpaceWorkspaceCandidate[] }
    | undefined;
  readonly fallbackWorkspaceCwd?: string;
}): DiskSpaceTarget[] {
  const targets: DiskSpaceTarget[] = [
    {
      path: input.qwenHomeDir ?? getGlobalQwenDirLite(),
      role: 'qwen_home',
    },
  ];
  const workspaces =
    input.getWorkspaces?.() ?? input.getWorkspaceRegistry?.()?.listAll();
  let addedWorkspace = false;
  if (workspaces) {
    for (const ws of workspaces) {
      if (ws.internal === true || isInternalWorkspaceRuntime(ws)) continue;
      if (!ws.workspaceCwd.trim()) continue;
      targets.push({ path: ws.workspaceCwd, role: 'workspace' });
      addedWorkspace = true;
    }
  }
  if (!addedWorkspace && input.fallbackWorkspaceCwd?.trim()) {
    targets.push({ path: input.fallbackWorkspaceCwd, role: 'workspace' });
  }
  targets.push({
    path: input.tmpDir ?? os.tmpdir(),
    role: 'tmpdir',
  });
  return targets;
}

export function createDaemonDiskSpaceMonitor(input: {
  readonly qwenHomeDir?: string;
  readonly tmpDir?: string;
  readonly getWorkspaces?: () => readonly DiskSpaceWorkspaceCandidate[];
  readonly getWorkspaceRegistry?: () =>
    | { readonly listAll: () => readonly DiskSpaceWorkspaceCandidate[] }
    | undefined;
  readonly fallbackWorkspaceCwd?: string;
  readonly sampleMs?: number;
}): DiskSpaceMonitor {
  return createDiskSpaceMonitor({
    sampleMs: input.sampleMs,
    getTargets: () => collectDaemonDiskSpaceTargets(input),
  });
}

function formatBytesSummary(bytes: number): string {
  // Compact alert precision matching Web Shell's shared `formatDiskBytes`
  // (TB, 1-decimal GB, rounded MB); duplicated here because the CLI serve graph
  // cannot import Web Shell code.
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 4) return `${(safe / 1024 ** 4).toFixed(1)} TB`;
  if (safe >= 1024 ** 3) return `${(safe / 1024 ** 3).toFixed(1)} GB`;
  if (safe >= 1024 ** 2) return `${Math.round(safe / 1024 ** 2)} MB`;
  if (safe >= 1024) return `${Math.round(safe / 1024)} KB`;
  return `${Math.round(safe)} B`;
}

export function createManagedDiskSpaceSource(
  injected: (() => DiskSpaceSnapshot) | undefined,
  fallbackWorkspaceCwd: string,
  getWorkspaceRegistry: () =>
    | { readonly listAll: () => readonly DiskSpaceWorkspaceCandidate[] }
    | undefined,
): {
  readonly getSnapshot: () => DiskSpaceSnapshot;
  readonly dispose: () => void;
} {
  if (injected) {
    return { getSnapshot: injected, dispose: () => {} };
  }
  const monitor = createDaemonDiskSpaceMonitor({
    fallbackWorkspaceCwd,
    getWorkspaceRegistry,
  });
  return {
    getSnapshot: () => monitor.snapshot(),
    dispose: () => monitor.dispose(),
  };
}

export function applyDiskSpaceToIssues(
  issues: { push(issue: DiskSpaceStatusIssue): unknown },
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot,
): DiskSpaceSnapshot | undefined {
  const snapshot = getDiskSpaceSnapshot?.();
  const issue = buildDiskSpaceIssue(snapshot);
  if (issue) issues.push(issue);
  return snapshot;
}

export function buildDiskSpaceIssue(
  snapshot: DiskSpaceSnapshot | undefined,
): DiskSpaceStatusIssue | undefined {
  if (!snapshot?.enabled || snapshot.level === 'ok') return undefined;
  const alerts = snapshot.mounts.filter((mount) => mount.level !== 'ok');
  const primary = alerts[0];
  const critical = snapshot.level === 'critical';
  const code = critical ? 'daemon_disk_critical' : 'daemon_disk_low';
  const severity = critical ? 'error' : 'warning';
  if (!primary) {
    return {
      code,
      severity,
      message: critical
        ? 'Disk space is critically low on a monitored filesystem.'
        : 'Disk space is running low on a monitored filesystem.',
    };
  }
  const extraCount = alerts.length - 1;
  const extraSuffix = extraCount > 0 ? ` (+${extraCount} more)` : '';
  const inodeDetail =
    primary.reason === 'inodes' &&
    primary.freeInodes !== null &&
    primary.totalInodes !== null
      ? `${primary.freeInodes} of ${primary.totalInodes} inodes free`
      : undefined;
  // Clients that only read this message must see the same age the copied
  // diagnostics print: carried inode counts are not a live reading.
  const inodeAge =
    inodeDetail !== undefined &&
    primary.inodesSampledAtMs !== undefined &&
    primary.sampledAtMs !== undefined &&
    primary.inodesSampledAtMs < primary.sampledAtMs
      ? `, inodes last read ${new Date(primary.inodesSampledAtMs).toISOString()}`
      : '';
  // A tick that carried the whole mount leaves both figures at the previous
  // reading time, so the differential above stays silent and the message would
  // be byte-identical to a live alert. Name that age with the same wording the
  // card and the diagnostics export use.
  const carriedAge =
    primary.sampledAtMs !== undefined &&
    snapshot.tickSampledAtMs !== undefined &&
    primary.sampledAtMs < snapshot.tickSampledAtMs
      ? `, last real reading ${new Date(primary.sampledAtMs).toISOString()}`
      : '';
  const detail =
    inodeDetail !== undefined
      ? `${inodeDetail}${inodeAge}${carriedAge}`
      : `${formatBytesSummary(primary.freeBytes)} free of ${formatBytesSummary(primary.totalBytes)}${carriedAge}`;
  return {
    code,
    severity,
    message: critical
      ? `Disk space critically low on ${primary.probePath} (${detail})${extraSuffix}.`
      : `Disk space low on ${primary.probePath} (${detail})${extraSuffix}.`,
  };
}
