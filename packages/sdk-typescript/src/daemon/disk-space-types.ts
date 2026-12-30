/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Severity level reported for a monitored filesystem or the aggregate daemon disk snapshot. */
export type DaemonDiskSpaceLevel = 'ok' | 'warning' | 'critical';

/** Per-filesystem cached reading emitted on `runtime.diskSpace.mounts`. */
export interface DaemonDiskSpaceMountSnapshot {
  deviceKey: string;
  probePath: string;
  paths: readonly string[];
  roles: readonly string[];
  level: DaemonDiskSpaceLevel;
  /** Epoch ms when this mount's byte figures were actually read. Optional for older daemons; carried mounts retain their original reading time. */
  sampledAtMs?: number;
  /** Epoch ms when the inode figures were actually read; older than `sampledAtMs` when a tick re-read bytes but carried inode figures. */
  inodesSampledAtMs?: number;
  /** `'bytes'`, `'inodes'`, `'both'`, or `null` when healthy (widened to string per SDK wire convention). */
  reason: string | null;
  freeBytes: number;
  totalBytes: number;
  freeRatio: number;
  freeInodes: number | null;
  totalInodes: number | null;
  freeInodeRatio: number | null;
  warnEnterBytes: number;
  warnExitBytes: number;
  critEnterBytes: number;
  critExitBytes: number;
  warnEnterInodes: number | null;
  warnExitInodes: number | null;
  critEnterInodes: number | null;
  critExitInodes: number | null;
}

export interface DaemonDiskHeadroomSummary {
  /**
   * Free bytes of the tightest sampled mount (the smallest headroom margin
   * relative to its `warnEnterBytes` floor, breaking ties by fewer free
   * bytes); not necessarily the lowest free bytes across all mounts.
   */
  minFreeBytes: number;
  /** Total byte capacity of the mount that holds `minFreeBytes`. */
  minFreeTotalBytes: number;
  /** `minFreeBytes / minFreeTotalBytes` in [0, 1] for that tightest mount. */
  minFreeRatio: number;
  /**
   * Free inode ratio in [0, 1] of the mount with the smallest inode headroom
   * margin relative to its `warnEnterInodes` floor (breaking ties by fewer
   * free inodes); not necessarily the lowest free-inode ratio across mounts.
   */
  minFreeInodeRatio?: number;
  /** Free inode count of the mount that holds `minFreeInodeRatio`. */
  minFreeInodes?: number;
}

/**
 * Cached daemon disk-space health snapshot (`GET /daemon/status` `runtime.diskSpace`).
 * Additive and advisory-only; older daemons omit this field.
 */
export interface DaemonDiskSpaceSnapshot {
  enabled: boolean;
  level: DaemonDiskSpaceLevel;
  /** Epoch ms of the last tick that read every monitored device; 0 until then. */
  sampledAtMs: number;
  /** Epoch ms of the latest sampling attempt even when every probe failed; absent on older daemons. */
  tickSampledAtMs?: number;
  mounts: readonly DaemonDiskSpaceMountSnapshot[];
  /** Compact worst-mount headroom summary kept even in `detail=health` when healthy. */
  headroom?: DaemonDiskHeadroomSummary;
}
