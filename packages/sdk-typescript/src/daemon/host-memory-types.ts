/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonHostMemoryLevel = 'ok' | 'warning' | 'critical';

export type DaemonHostMemorySource =
  | 'cgroup_v2'
  | 'cgroup_v1'
  | 'meminfo'
  | 'daemon_tree';

export type DaemonHostMemoryScope = 'cgroup' | 'host' | 'daemon_tree';

export interface DaemonHostMemorySnapshot {
  enabled: boolean;
  level: DaemonHostMemoryLevel;
  source: DaemonHostMemorySource;
  scope: DaemonHostMemoryScope;
  usedBytes: number;
  availableBytes: number;
  totalBytes: number;
  /** `usedBytes / totalBytes` clamped to [0, 1]. */
  usedRatio: number;
  sampledAtMs: number;
  /** Warning enter threshold ratio (0..1); omitted when `scope === 'daemon_tree'`. */
  warnEnterRatio?: number;
  /** Critical enter threshold ratio (0..1); omitted when `scope === 'daemon_tree'`. */
  critEnterRatio?: number;
}
