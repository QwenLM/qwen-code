/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonMemoryPressureLevel = 'normal' | 'soft' | 'hard' | 'critical';

/**
 * Which side produced the reported ratio, or `unknown` when neither was
 * usable. `unknown` means the daemon could not measure its own pressure —
 * never read it as "fine".
 */
export type DaemonMemoryPressureSource = 'rss' | 'heap' | 'unknown';

export type DaemonAvailableMemorySource = 'constrained' | 'host';

/**
 * Process-tree memory pressure: the daemon root process plus sampled ACP
 * children, classified against the same denominator as `runtime.memory.pressure`.
 *
 * Present only when at least one child contributed a reading; when
 * `coverageComplete` is false, `treeRssBytes` and `treeRssRatio` are a lower
 * bound covering `childrenSampled` of `activeAcpChildren`.
 */
export interface DaemonTreeMemoryPressure {
  level: DaemonMemoryPressureLevel;
  /** Worse of `treeRssRatio` and the root's heap ratio. */
  ratio: number;
  source: DaemonMemoryPressureSource;
  treeRssBytes: number;
  rootRssBytes: number;
  childrenRssBytes: number;
  treeRssRatio: number;
  availableBytes: number;
  availableMemorySource: DaemonAvailableMemorySource;
  childrenSampled: number;
  activeAcpChildren: number;
  /** False while `childrenSampled` is below `activeAcpChildren`; the sum is then a floor. */
  coverageComplete: boolean;
}
