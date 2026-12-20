/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';

export const HOST_MEMORY_SAMPLE_MS = 5_000;

export const HOST_MEMORY_WARN_ENTER_RATIO = 0.85;
export const HOST_MEMORY_WARN_EXIT_RATIO = 0.8;
export const HOST_MEMORY_CRIT_ENTER_RATIO = 0.92;
export const HOST_MEMORY_CRIT_EXIT_RATIO = 0.88;

const MIN_CGROUP_MEMORY_LIMIT_BYTES = 1024 * 1024;
const CGROUP_V1_UNLIMITED_THRESHOLD = 1024 ** 5;

const CGROUP_V2_MAX_PATH = '/sys/fs/cgroup/memory.max';
const CGROUP_V2_CURRENT_PATH = '/sys/fs/cgroup/memory.current';
const CGROUP_V2_STAT_PATH = '/sys/fs/cgroup/memory.stat';

const CGROUP_V1_LIMIT_PATH = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
const CGROUP_V1_USAGE_PATH = '/sys/fs/cgroup/memory/memory.usage_in_bytes';
const CGROUP_V1_STAT_PATH = '/sys/fs/cgroup/memory/memory.stat';

const PROC_MEMINFO_PATH = '/proc/meminfo';

export type HostMemoryLevel = 'ok' | 'warning' | 'critical';
export type HostMemorySource =
  | 'cgroup_v2'
  | 'cgroup_v1'
  | 'meminfo'
  | 'daemon_tree';
export type HostMemoryScope = 'cgroup' | 'host' | 'daemon_tree';

export interface HostMemorySnapshot {
  readonly enabled: boolean;
  readonly level: HostMemoryLevel;
  readonly source: HostMemorySource;
  readonly scope: HostMemoryScope;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly usedRatio: number;
  readonly sampledAtMs: number;
  readonly warnEnterRatio?: number;
  readonly critEnterRatio?: number;
}

export interface HostMemoryStatusIssue {
  readonly code: 'daemon_host_memory_high' | 'daemon_host_memory_critical';
  readonly severity: 'warning' | 'error';
  readonly message: string;
}

export const DISABLED_HOST_MEMORY_SNAPSHOT: HostMemorySnapshot = {
  enabled: false,
  level: 'ok',
  source: 'daemon_tree',
  scope: 'daemon_tree',
  usedBytes: 0,
  availableBytes: 0,
  totalBytes: 0,
  usedRatio: 0,
  sampledAtMs: 0,
};

export interface HostMemoryMonitorOptions {
  readonly sampleMs?: number;
  readonly autoStart?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly readFile?: (filePath: string) => Promise<string>;
  readonly totalmem?: () => number;
  readonly getDaemonTreeRssBytes?: () => number;
  readonly getBudgetTotalBytes?: () => number | undefined;
  readonly now?: () => number;
}

export interface HostMemoryMonitor {
  readonly snapshot: () => HostMemorySnapshot;
  readonly refresh: () => Promise<HostMemorySnapshot>;
  readonly dispose: () => void;
}

interface MemoryReading {
  readonly source: HostMemorySource;
  readonly scope: HostMemoryScope;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly totalBytes: number;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return Number(value.toFixed(4));
}

function parseNonNegativeInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function parseCgroupLimit(
  raw: string,
  hostTotalBytes: number,
  isV1: boolean,
): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === 'max') return undefined;
  const parsed = parseNonNegativeInt(trimmed);
  if (parsed === undefined || parsed < MIN_CGROUP_MEMORY_LIMIT_BYTES) {
    return undefined;
  }
  if (isV1 && parsed >= CGROUP_V1_UNLIMITED_THRESHOLD) {
    return undefined;
  }
  if (hostTotalBytes > 0 && parsed >= hostTotalBytes) {
    return undefined;
  }
  return parsed;
}

function parseCgroupInactiveFile(raw: string, keys: readonly string[]): number {
  for (const key of keys) {
    const match = new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'm').exec(raw);
    if (match?.[1]) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
    }
  }
  return 0;
}

function parseProcMeminfo(raw: string): MemoryReading | undefined {
  const totalMatch = /^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(raw);
  const availMatch = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(raw);
  if (!totalMatch?.[1] || !availMatch?.[1]) return undefined;
  const totalKb = Number(totalMatch[1]);
  const availKb = Number(availMatch[1]);
  if (
    !Number.isFinite(totalKb) ||
    totalKb <= 0 ||
    !Number.isFinite(availKb) ||
    availKb < 0
  ) {
    return undefined;
  }
  const totalBytes = totalKb * 1024;
  const availableBytes = Math.min(totalBytes, availKb * 1024);
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    source: 'meminfo',
    scope: 'host',
    usedBytes,
    availableBytes,
    totalBytes,
  };
}

export function evaluateHostMemoryLevel(
  previous: HostMemoryLevel,
  usedRatio: number,
  thresholds: {
    readonly warnEnter: number;
    readonly warnExit: number;
    readonly critEnter: number;
    readonly critExit: number;
  },
): HostMemoryLevel {
  if (usedRatio >= thresholds.critEnter) return 'critical';
  if (previous === 'critical' && usedRatio > thresholds.critExit) {
    return 'critical';
  }
  if (usedRatio >= thresholds.warnEnter) return 'warning';
  if (
    (previous === 'warning' || previous === 'critical') &&
    usedRatio > thresholds.warnExit
  ) {
    return 'warning';
  }
  return 'ok';
}

type OptionalTextRead =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed' };

type LinuxMemorySample =
  | { readonly kind: 'reading'; readonly reading: MemoryReading }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' };

function readErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function readOptionalText(
  readFile: (filePath: string) => Promise<string>,
  filePath: string,
): Promise<OptionalTextRead> {
  try {
    return { kind: 'ok', text: await readFile(filePath) };
  } catch (error) {
    const code = readErrorCode(error);
    // Real fs errors carry a code; embedded readers and tests may reject with
    // a bare Error('ENOENT'), so also treat a code-less rejection as absent.
    if (code === undefined || code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'failed' };
  }
}

async function sampleLinuxMemory(
  readFile: (filePath: string) => Promise<string>,
  hostTotalBytes: number,
): Promise<LinuxMemorySample> {
  // 1. Linux cgroup v2 working set (`memory.current - inactive_file`).
  const v2Max = await readOptionalText(readFile, CGROUP_V2_MAX_PATH);
  if (v2Max.kind === 'failed') return { kind: 'failed' };
  if (v2Max.kind === 'ok') {
    const limit = parseCgroupLimit(v2Max.text, hostTotalBytes, false);
    if (limit !== undefined) {
      const v2Cur = await readOptionalText(readFile, CGROUP_V2_CURRENT_PATH);
      if (v2Cur.kind === 'failed') return { kind: 'failed' };
      const current =
        v2Cur.kind === 'ok' ? parseNonNegativeInt(v2Cur.text) : undefined;
      if (current !== undefined) {
        const v2Stat = await readOptionalText(readFile, CGROUP_V2_STAT_PATH);
        if (v2Stat.kind === 'failed') return { kind: 'failed' };
        const inactiveFile =
          v2Stat.kind === 'ok'
            ? parseCgroupInactiveFile(v2Stat.text, ['inactive_file'])
            : 0;
        const usedBytes = Math.min(limit, Math.max(0, current - inactiveFile));
        return {
          kind: 'reading',
          reading: {
            source: 'cgroup_v2',
            scope: 'cgroup',
            usedBytes,
            availableBytes: Math.max(0, limit - usedBytes),
            totalBytes: limit,
          },
        };
      }
    }
  }

  // 2. Linux cgroup v1 working set (`memory.usage_in_bytes - total_inactive_file`).
  const v1Limit = await readOptionalText(readFile, CGROUP_V1_LIMIT_PATH);
  if (v1Limit.kind === 'failed') return { kind: 'failed' };
  if (v1Limit.kind === 'ok') {
    const limit = parseCgroupLimit(v1Limit.text, hostTotalBytes, true);
    if (limit !== undefined) {
      const v1Usage = await readOptionalText(readFile, CGROUP_V1_USAGE_PATH);
      if (v1Usage.kind === 'failed') return { kind: 'failed' };
      const usage =
        v1Usage.kind === 'ok' ? parseNonNegativeInt(v1Usage.text) : undefined;
      if (usage !== undefined) {
        const v1Stat = await readOptionalText(readFile, CGROUP_V1_STAT_PATH);
        if (v1Stat.kind === 'failed') return { kind: 'failed' };
        const inactiveFile =
          v1Stat.kind === 'ok'
            ? parseCgroupInactiveFile(v1Stat.text, [
                'total_inactive_file',
                'inactive_file',
              ])
            : 0;
        const usedBytes = Math.min(limit, Math.max(0, usage - inactiveFile));
        return {
          kind: 'reading',
          reading: {
            source: 'cgroup_v1',
            scope: 'cgroup',
            usedBytes,
            availableBytes: Math.max(0, limit - usedBytes),
            totalBytes: limit,
          },
        };
      }
    }
  }

  // 3. Bare-metal Linux `/proc/meminfo` (`MemAvailable` excludes reclaimable page cache).
  const meminfo = await readOptionalText(readFile, PROC_MEMINFO_PATH);
  if (meminfo.kind === 'failed') return { kind: 'failed' };
  if (meminfo.kind === 'ok') {
    const reading = parseProcMeminfo(meminfo.text);
    if (reading) return { kind: 'reading', reading };
  }
  return { kind: 'unavailable' };
}

export function createHostMemoryMonitor(
  options: HostMemoryMonitorOptions = {},
): HostMemoryMonitor {
  const sampleMs = Math.max(1_000, options.sampleMs ?? HOST_MEMORY_SAMPLE_MS);
  const platform = options.platform ?? process.platform;
  const readFile =
    options.readFile ?? ((filePath: string) => fs.readFile(filePath, 'utf8'));
  const totalmem = options.totalmem ?? (() => os.totalmem());
  const getDaemonTreeRssBytes =
    options.getDaemonTreeRssBytes ?? (() => process.memoryUsage().rss);
  const getBudgetTotalBytes = options.getBudgetTotalBytes;
  const now = options.now ?? (() => Date.now());
  const thresholds = {
    warnEnter: HOST_MEMORY_WARN_ENTER_RATIO,
    warnExit: HOST_MEMORY_WARN_EXIT_RATIO,
    critEnter: HOST_MEMORY_CRIT_ENTER_RATIO,
    critExit: HOST_MEMORY_CRIT_EXIT_RATIO,
  };

  let latest: HostMemorySnapshot = {
    enabled: true,
    level: 'ok',
    source: 'daemon_tree',
    scope: 'daemon_tree',
    usedBytes: 0,
    availableBytes: 0,
    totalBytes: 0,
    usedRatio: 0,
    sampledAtMs: 0,
  };
  let inFlight: Promise<HostMemorySnapshot> | null = null;
  let disposed = false;

  const sampleOnce = async (): Promise<HostMemorySnapshot> => {
    const sampledAtMs = now();
    const hostTotalBytes = Math.max(0, totalmem());
    let reading: MemoryReading | undefined;

    if (platform === 'linux') {
      const sampled = await sampleLinuxMemory(readFile, hostTotalBytes);
      // A non-ENOENT read failure must not silently fall through to a coarser
      // layer: a transient EMFILE/EIO on memory.current would publish the host
      // fallback's "ok" at the container's OOM edge, and a memory.stat failure
      // would count reclaimable page cache as used. Preserve the last reading.
      if (sampled.kind === 'failed') return latest;
      if (sampled.kind === 'reading') reading = sampled.reading;
    }

    if (!reading) {
      // Non-Linux hosts (e.g. macOS where `os.freemem()` excludes reclaimable
      // page cache) or environments without `/proc/meminfo` report daemon-tree
      // RSS honestly instead of fabricating host-level alarms.
      const rss = Math.max(0, getDaemonTreeRssBytes());
      const budgetTotal = getBudgetTotalBytes?.();
      const rawTotal =
        budgetTotal !== undefined &&
        Number.isFinite(budgetTotal) &&
        budgetTotal > 0
          ? budgetTotal
          : hostTotalBytes;
      if (rawTotal <= 0) {
        return latest;
      }
      const totalBytes = Math.max(rss, rawTotal);
      reading = {
        source: 'daemon_tree',
        scope: 'daemon_tree',
        usedBytes: rss,
        availableBytes: Math.max(0, totalBytes - rss),
        totalBytes,
      };
    }

    if (disposed) return latest;

    const usedRatio =
      reading.totalBytes > 0
        ? clampRatio(reading.usedBytes / reading.totalBytes)
        : 0;
    const evaluatesAlerts = reading.scope !== 'daemon_tree';
    const nextLevel: HostMemoryLevel = evaluatesAlerts
      ? evaluateHostMemoryLevel(latest.level, usedRatio, thresholds)
      : 'ok';

    latest = {
      enabled: true,
      level: nextLevel,
      source: reading.source,
      scope: reading.scope,
      usedBytes: reading.usedBytes,
      availableBytes: reading.availableBytes,
      totalBytes: reading.totalBytes,
      usedRatio,
      sampledAtMs,
      ...(evaluatesAlerts
        ? {
            warnEnterRatio: thresholds.warnEnter,
            critEnterRatio: thresholds.critEnter,
          }
        : {}),
    };
    return latest;
  };

  const refresh = (): Promise<HostMemorySnapshot> => {
    if (disposed) return Promise.resolve(latest);
    if (inFlight) return inFlight;
    const pending = sampleOnce().finally(() => {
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

export interface HostMemoryWorkspaceRuntimeCandidate {
  readonly bridge: {
    readonly liveChannelCount?: number;
    readonly isChannelLive?: () => boolean;
    readonly getChildResourceSnapshot?: () =>
      | { readonly rssBytes: number }
      | undefined;
  };
}

export function readDaemonTreeRssBytes(
  getWorkspaces?: () =>
    | readonly HostMemoryWorkspaceRuntimeCandidate[]
    | undefined,
): number {
  let total = process.memoryUsage().rss;
  const workspaces = getWorkspaces?.();
  if (!workspaces) return total;
  const seenBridges = new Set<object>();
  for (const ws of workspaces) {
    if (seenBridges.has(ws.bridge)) continue;
    seenBridges.add(ws.bridge);
    const live =
      ws.bridge.liveChannelCount ?? (ws.bridge.isChannelLive?.() ? 1 : 0);
    if (live <= 0) continue;
    const snap = ws.bridge.getChildResourceSnapshot?.();
    if (snap && Number.isFinite(snap.rssBytes) && snap.rssBytes > 0) {
      total += snap.rssBytes;
    }
  }
  return total;
}

export function createManagedHostMemorySource(
  injected: (() => HostMemorySnapshot) | undefined,
  options: HostMemoryMonitorOptions = {},
): {
  readonly getSnapshot: () => HostMemorySnapshot;
  readonly dispose: () => void;
} {
  if (injected) {
    return { getSnapshot: injected, dispose: () => {} };
  }
  const monitor = createHostMemoryMonitor(options);
  return {
    getSnapshot: () => monitor.snapshot(),
    dispose: () => monitor.dispose(),
  };
}

function formatBytesSummary(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 4) return `${(safe / 1024 ** 4).toFixed(1)} TB`;
  if (safe >= 1024 ** 3) return `${(safe / 1024 ** 3).toFixed(1)} GB`;
  if (safe >= 1024 ** 2) return `${Math.round(safe / 1024 ** 2)} MB`;
  if (safe >= 1024) return `${Math.round(safe / 1024)} KB`;
  return `${Math.round(safe)} B`;
}

export function buildHostMemoryIssue(
  snapshot: HostMemorySnapshot | undefined,
): HostMemoryStatusIssue | undefined {
  if (
    !snapshot?.enabled ||
    snapshot.scope === 'daemon_tree' ||
    snapshot.level === 'ok'
  ) {
    return undefined;
  }
  const critical = snapshot.level === 'critical';
  const pct = Math.round(snapshot.usedRatio * 100);
  const avail = formatBytesSummary(snapshot.availableBytes);
  const total = formatBytesSummary(snapshot.totalBytes);
  const subject =
    snapshot.scope === 'cgroup' ? 'Container memory limit' : 'Host memory';
  return {
    code: critical ? 'daemon_host_memory_critical' : 'daemon_host_memory_high',
    severity: critical ? 'error' : 'warning',
    message: critical
      ? `${subject} is critically low (${pct}% used, ${avail} available of ${total}).`
      : `${subject} usage is high (${pct}% used, ${avail} available of ${total}).`,
  };
}

export function applyHostMemoryToIssues(
  issues: { push(issue: HostMemoryStatusIssue): unknown },
  getHostMemorySnapshot?: () => HostMemorySnapshot,
): HostMemorySnapshot | undefined {
  const snapshot = getHostMemorySnapshot?.();
  const issue = buildHostMemoryIssue(snapshot);
  if (issue) issues.push(issue);
  return snapshot;
}
