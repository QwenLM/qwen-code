/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getHeapStatistics } from 'node:v8';
import type { AvailableMemorySource } from '@qwen-code/acp-bridge/daemonMemoryBudget';

/**
 * Thresholds mirror `MemoryPressureMonitor` in core
 * (`packages/core/src/services/memoryPressureMonitor.ts`), which is the
 * established contract for what these words mean in this codebase. They are
 * duplicated rather than imported: the monitor is only constructed by
 * `Config.initialize()`, which the daemon never calls, and its limit
 * resolution is a private method. Consolidating means extracting from
 * `packages/core/src/services/**`, which is a maintainer-gated change and
 * belongs in its own review.
 */
export const SOFT_PRESSURE_RATIO = 0.5;
export const HARD_PRESSURE_RATIO = 0.65;
export const CRITICAL_PRESSURE_RATIO = 0.8;

export type DaemonMemoryPressureLevel = 'normal' | 'soft' | 'hard' | 'critical';

/**
 * Which side produced the reported ratio, or `unknown` when neither was
 * usable. `unknown` is not the same as `normal`: it says the daemon could not
 * measure its own pressure, which a consumer must not read as "fine".
 *
 * A side is usable only when *both* its numerator and its denominator are, so
 * this is also the field that says a reported `rssBytes: 0` / `heapUsedBytes:
 * 0` is a placeholder rather than a reading.
 */
export type DaemonMemoryPressureSource = 'rss' | 'heap' | 'unknown';

export interface DaemonMemoryPressure {
  level: DaemonMemoryPressureLevel;
  /** The larger of the two ratios below, which is what `level` classifies. */
  ratio: number;
  source: DaemonMemoryPressureSource;
  rssBytes: number;
  rssRatio: number;
  /**
   * Bytes the daemon tree may use: the cgroup limit, else host memory.
   *
   * Those two are not equally trustworthy as a denominator, and
   * `limits.memory.availableMemorySource` is what tells them apart. Under a
   * cgroup (`constrained`) this is exactly the number the OOM killer watches,
   * so `rssRatio` is the real thing. On bare metal (`host`) it is the size of
   * the machine, and the daemon is killed when the *machine* runs out — which
   * depends on every other process on the box. A daemon at 20% of a 64 GB host
   * beside a 55 GB neighbour reports `normal` right up until it dies, so under
   * `source: 'host'` read `rssRatio` as a lower bound on real pressure rather
   * than as a measurement of it. This is a denominator caveat and is not
   * covered by the separate one about the thresholds being uncalibrated.
   */
  availableBytes: number;
  heapUsedBytes: number;
  heapRatio: number;
  /**
   * V8's `heap_size_limit` for this process — the whole heap, not only the old
   * space `--max-old-space-size` names, which is what `heapUsedBytes` measures
   * against.
   */
  heapLimitBytes: number;
}

function classify(ratio: number): DaemonMemoryPressureLevel {
  if (ratio >= CRITICAL_PRESSURE_RATIO) return 'critical';
  if (ratio >= HARD_PRESSURE_RATIO) return 'hard';
  if (ratio >= SOFT_PRESSURE_RATIO) return 'soft';
  return 'normal';
}

/**
 * Classifies the daemon root's memory pressure against two independent
 * denominators, and reports the worse one.
 *
 * Both are needed: a container usually dies by RSS against its cgroup limit,
 * while a process on a large host can exhaust V8's old space long before RSS
 * is a meaningful fraction of the machine. Reporting only one hides whichever
 * failure the deployment is actually heading for.
 *
 * This covers the daemon root process only. Aggregate child RSS is a separate
 * measurement — the sampler currently reads the primary ACP child alone — so
 * this figure must not be read as process-tree pressure.
 */
export function computeDaemonMemoryPressure(input: {
  /** Bytes, to match the sampler's gauges. Callers holding MB must convert. */
  rssBytes: number;
  heapUsedBytes: number;
  /**
   * Bytes. `DaemonMemoryBudget.availableMemoryMb` is in **megabytes** — the
   * one place these two modules meet, and the one place a factor of 1024² can
   * hide, since either unit produces a plausible-looking ratio.
   */
  availableBytes: number;
  /** Test seam; defaults to this process's real V8 ceiling. */
  heapLimitBytes?: number;
}): DaemonMemoryPressure {
  const heapLimitBytes = usableDenominator(
    input.heapLimitBytes ?? getHeapStatistics().heap_size_limit,
  );
  // A denominator that is absent, zero, or non-finite means "not measurable",
  // not "infinitely bad". The sampler already sanitizes non-finite gauges to 0
  // (`finiteGauge` in daemon-metrics-ring), so a 0 arriving here is a real
  // possibility rather than a defensive hypothetical.
  const availableBytes = usableDenominator(input.availableBytes);
  // Numerators need the same treatment, and they need it separately. Coercing
  // an unusable numerator to 0 the way a denominator is coerced would publish
  // `rssBytes: 0, rssRatio: 0, level: 'normal', source: 'rss'` — a claim that
  // the daemon measured itself using almost nothing, indistinguishable on the
  // wire from a genuinely idle daemon. That is the exact confusion `source:
  // 'unknown'` and `sampled: 0` exist to prevent everywhere else here, so an
  // unusable numerator retires its side instead, and `source` reports which
  // side actually produced the ratio. Unreachable from the sole production
  // caller (`process.memoryUsage()` cannot return NaN), but this is a public
  // wire contract and the docs invite readers to check the ratios by hand.
  //
  // Zero is a reading for a numerator and not for a denominator: a daemon
  // using no memory is merely implausible, while dividing by nothing is
  // undefined. Hence the two helpers rather than one.
  const rss = usableNumerator(input.rssBytes);
  const heapUsed = usableNumerator(input.heapUsedBytes);
  const rssBytes = rss ?? 0;
  const heapUsedBytes = heapUsed ?? 0;

  const rssMeasured = availableBytes > 0 && rss !== null;
  const heapMeasured = heapLimitBytes > 0 && heapUsed !== null;
  const rssRatio = rssMeasured ? rssBytes / availableBytes : 0;
  const heapRatio = heapMeasured ? heapUsedBytes / heapLimitBytes : 0;

  let source: DaemonMemoryPressureSource;
  if (!rssMeasured && !heapMeasured) source = 'unknown';
  else if (!heapMeasured) source = 'rss';
  else if (!rssMeasured) source = 'heap';
  // Ties go to RSS. Arbitrary but deterministic, and it only arises when the
  // two ratios are equal — in which case either name describes the same
  // number, and `level` is unaffected either way.
  else source = rssRatio >= heapRatio ? 'rss' : 'heap';

  const ratio = Math.max(rssRatio, heapRatio);
  return {
    level: classify(ratio),
    ratio,
    source,
    rssBytes,
    rssRatio,
    availableBytes,
    heapUsedBytes,
    heapRatio,
    heapLimitBytes,
  };
}

/**
 * Process-tree pressure: the root process plus the sampled ACP children.
 *
 * Kept separate from `DaemonMemoryPressure` rather than widening it, because
 * the child sum is only sampled while a watcher (or shard selection) drives
 * refreshes, and because summing per-process RSS both over-counts shared pages
 * and under-counts each child's MCP descendants. `availableMemorySource` keeps
 * the two denominators apart: under a cgroup (`constrained`) the sum is
 * measured against the limit the OOM killer enforces; on bare metal (`host`)
 * it remains a lower bound on machine pressure.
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
  availableMemorySource: AvailableMemorySource;
  childrenSampled: number;
  activeAcpChildren: number;
  /** False while `childrenSampled` is below `activeAcpChildren`; the sum is then a floor. */
  coverageComplete: boolean;
}

export function computeDaemonTreeMemoryPressure(input: {
  rootRssBytes: number;
  childrenRssBytes: number;
  childrenSampled: number;
  activeAcpChildren: number;
  heapUsedBytes: number;
  availableBytes: number;
  availableMemorySource: AvailableMemorySource;
  heapLimitBytes?: number;
}): DaemonTreeMemoryPressure {
  const heapLimitBytes = usableDenominator(
    input.heapLimitBytes ?? getHeapStatistics().heap_size_limit,
  );
  const availableBytes = usableDenominator(input.availableBytes);
  const rootRss = usableNumerator(input.rootRssBytes);
  const sampledChildrenRss = usableNumerator(input.childrenRssBytes);
  const heapUsed = usableNumerator(input.heapUsedBytes);
  const treeRssBytes =
    rootRss !== null && sampledChildrenRss !== null
      ? rootRss + sampledChildrenRss
      : null;
  const rootRssBytes = rootRss ?? 0;
  const childrenRssBytes = sampledChildrenRss ?? 0;
  const treeRss = treeRssBytes ?? 0;
  const heapUsedBytes = heapUsed ?? 0;

  const rssMeasured = availableBytes > 0 && treeRssBytes !== null;
  const heapMeasured = heapLimitBytes > 0 && heapUsed !== null;
  const treeRssRatio = rssMeasured ? treeRss / availableBytes : 0;
  const heapRatio = heapMeasured ? heapUsedBytes / heapLimitBytes : 0;

  let source: DaemonMemoryPressureSource;
  if (!rssMeasured && !heapMeasured) source = 'unknown';
  else if (!heapMeasured) source = 'rss';
  else if (!rssMeasured) source = 'heap';
  else source = treeRssRatio >= heapRatio ? 'rss' : 'heap';

  const childrenSampled = Math.max(
    0,
    Math.floor(
      Number.isFinite(input.childrenSampled) ? input.childrenSampled : 0,
    ),
  );
  const activeAcpChildren = Math.max(
    0,
    Math.floor(
      Number.isFinite(input.activeAcpChildren) ? input.activeAcpChildren : 0,
    ),
  );
  const ratio = Math.max(treeRssRatio, heapRatio);
  return {
    level: classify(ratio),
    ratio,
    source,
    treeRssBytes: treeRss,
    rootRssBytes,
    childrenRssBytes,
    treeRssRatio,
    availableBytes,
    availableMemorySource: input.availableMemorySource,
    childrenSampled,
    activeAcpChildren,
    coverageComplete: childrenSampled >= activeAcpChildren,
  };
}

export function summarizeManagedChildMemory(
  runtimes: Iterable<{
    bridge: {
      liveChannelCount?: number;
      isChannelLive?: () => boolean;
      getChildResourceSnapshot?: () =>
        | { rssBytes: number; children?: number }
        | undefined;
    };
  }>,
): { rssBytes: number; sampled: number; activeAcpChildren: number } {
  const seenBridges = new Set<object>();
  let rssBytes = 0;
  let sampled = 0;
  let activeAcpChildren = 0;
  for (const runtime of runtimes) {
    const bridge = runtime.bridge;
    if (seenBridges.has(bridge)) continue;
    seenBridges.add(bridge);
    const live =
      bridge.liveChannelCount ??
      (bridge.isChannelLive ? (bridge.isChannelLive() ? 1 : 0) : 1);
    if (live <= 0) continue;
    activeAcpChildren += live;
    const snapshot = bridge.getChildResourceSnapshot?.();
    if (!snapshot) continue;
    const rss = usableNumerator(snapshot.rssBytes);
    if (rss === null) continue;
    rssBytes += rss;
    const reported = snapshot.children;
    const contributors =
      typeof reported === 'number' && Number.isFinite(reported)
        ? Math.max(0, reported)
        : 1;
    sampled += Math.min(live, contributors);
  }
  return { rssBytes, sampled, activeAcpChildren };
}

export function reclaimDetachedSessionsUnderMemoryPressure(opts: {
  memoryPressureMode: 'off' | 'observe' | undefined;
  availableMemoryMb: number;
  rssBytes: number;
  heapUsedBytes: number;
  availableMemorySource?: AvailableMemorySource;
  children?: {
    rssBytes: number;
    sampled: number;
    activeAcpChildren: number;
  };
  runtimes: Iterable<{
    workspaceId: string;
    bridge: {
      releaseDetachedRetainedSessions?: () => Promise<void>;
    };
  }>;
  onError: (workspaceId: string, error: unknown) => void;
}): boolean {
  if (opts.memoryPressureMode === 'off') return false;
  const availableBytes = opts.availableMemoryMb * 1024 * 1024;
  const pressure = opts.children
    ? computeDaemonTreeMemoryPressure({
        rootRssBytes: opts.rssBytes,
        childrenRssBytes: opts.children.rssBytes,
        childrenSampled: opts.children.sampled,
        activeAcpChildren: opts.children.activeAcpChildren,
        heapUsedBytes: opts.heapUsedBytes,
        availableBytes,
        availableMemorySource: opts.availableMemorySource ?? 'host',
      })
    : computeDaemonMemoryPressure({
        rssBytes: opts.rssBytes,
        heapUsedBytes: opts.heapUsedBytes,
        availableBytes,
      });
  if (pressure.level !== 'hard' && pressure.level !== 'critical') return false;
  for (const managed of opts.runtimes) {
    try {
      void managed.bridge.releaseDetachedRetainedSessions?.().catch((error) => {
        opts.onError(managed.workspaceId, error);
      });
    } catch (error) {
      opts.onError(managed.workspaceId, error);
    }
  }
  return true;
}

/**
 * Coerces a divisor to a usable positive number; NaN/Infinity/<=0 become 0,
 * which every caller reads as "this denominator is not measurable".
 */
function usableDenominator(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * A measured gauge, or `null` when it is not one. Unlike a denominator, 0 is a
 * legitimate reading here, so only non-finite and negative values are retired.
 */
function usableNumerator(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? value : null;
}
