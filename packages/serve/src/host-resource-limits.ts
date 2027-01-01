/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DaemonStatusIssue } from './daemon-status.js';

export const HOST_RESOURCE_SAMPLE_MS = 30_000;
export const HOST_RESOURCE_SCAN_BUDGET_MS = 1_000;

export const HOST_RESOURCE_WARN_ENTER_RATIO = 0.75;
export const HOST_RESOURCE_WARN_EXIT_RATIO = 0.65;
export const HOST_RESOURCE_CRIT_ENTER_RATIO = 0.9;
export const HOST_RESOURCE_CRIT_EXIT_RATIO = 0.8;

export const PROCESS_TREE_MEMORY_WARN_ENTER_RATIO = 0.7;
export const PROCESS_TREE_MEMORY_WARN_EXIT_RATIO = 0.65;
export const PROCESS_TREE_MEMORY_CRIT_ENTER_RATIO = 0.85;
export const PROCESS_TREE_MEMORY_CRIT_EXIT_RATIO = 0.8;

export const ACP_CONTROL_RPC_WINDOW_MS = 60_000;
export const ACP_CONTROL_RPC_MIN_SAMPLES = 5;
export const ACP_CONTROL_RPC_MAX_ENTRIES = 10_000;
export const ACP_CONTROL_RPC_WARN_ENTER_RATIO = 0.2;
export const ACP_CONTROL_RPC_WARN_EXIT_RATIO = 0.15;
export const ACP_CONTROL_RPC_CRIT_ENTER_RATIO = 0.4;
export const ACP_CONTROL_RPC_CRIT_EXIT_RATIO = 0.3;

const MIN_CGROUP_MEMORY_LIMIT_BYTES = 1024 * 1024;
const CGROUP_V1_UNLIMITED_THRESHOLD = 1024 ** 5;
const CGROUP_V1_MEMORY_LIMIT_PATH =
  '/sys/fs/cgroup/memory/memory.limit_in_bytes';

export type HostResourceLevel = 'ok' | 'warning' | 'critical';

export interface HostResourceThresholds {
  readonly warnEnter: number;
  readonly warnExit: number;
  readonly critEnter: number;
  readonly critExit: number;
}

const RESOURCE_THRESHOLDS: HostResourceThresholds = {
  warnEnter: HOST_RESOURCE_WARN_ENTER_RATIO,
  warnExit: HOST_RESOURCE_WARN_EXIT_RATIO,
  critEnter: HOST_RESOURCE_CRIT_ENTER_RATIO,
  critExit: HOST_RESOURCE_CRIT_EXIT_RATIO,
};

const PROCESS_TREE_THRESHOLDS: HostResourceThresholds = {
  warnEnter: PROCESS_TREE_MEMORY_WARN_ENTER_RATIO,
  warnExit: PROCESS_TREE_MEMORY_WARN_EXIT_RATIO,
  critEnter: PROCESS_TREE_MEMORY_CRIT_ENTER_RATIO,
  critExit: PROCESS_TREE_MEMORY_CRIT_EXIT_RATIO,
};

const ACP_RPC_THRESHOLDS: HostResourceThresholds = {
  warnEnter: ACP_CONTROL_RPC_WARN_ENTER_RATIO,
  warnExit: ACP_CONTROL_RPC_WARN_EXIT_RATIO,
  critEnter: ACP_CONTROL_RPC_CRIT_ENTER_RATIO,
  critExit: ACP_CONTROL_RPC_CRIT_EXIT_RATIO,
};

export interface HostResourceFdSnapshot {
  readonly open: number;
  readonly softLimit: number | null;
  readonly ratio: number | null;
  readonly level: HostResourceLevel;
}

export interface HostResourceInotifySnapshot {
  readonly daemonWatches: number;
  readonly userWatches: number | null;
  readonly maxUserWatches: number | null;
  readonly ratio: number | null;
  readonly level: HostResourceLevel;
}

export interface HostResourceProcessTreeSnapshot {
  readonly processCount: number | null;
  readonly totalRssBytes: number | null;
  readonly totalBytes: number | null;
  readonly ratio: number | null;
  readonly level: HostResourceLevel;
}

export interface HostResourceAcpControlRpcSnapshot {
  readonly windowMs: number;
  readonly total: number;
  readonly timeouts: number;
  readonly timeoutRatio: number;
  readonly level: HostResourceLevel;
}

export interface HostResourceLimitsSnapshot {
  readonly enabled: boolean;
  readonly sampledAtMs: number;
  readonly fd: HostResourceFdSnapshot;
  readonly inotify: HostResourceInotifySnapshot;
  readonly processTree: HostResourceProcessTreeSnapshot;
  readonly acpControlRpc: HostResourceAcpControlRpcSnapshot;
}

export const DISABLED_HOST_RESOURCE_LIMITS_SNAPSHOT: HostResourceLimitsSnapshot =
  {
    enabled: false,
    sampledAtMs: 0,
    fd: { open: 0, softLimit: null, ratio: null, level: 'ok' },
    inotify: {
      daemonWatches: 0,
      userWatches: null,
      maxUserWatches: null,
      ratio: null,
      level: 'ok',
    },
    processTree: {
      processCount: null,
      totalRssBytes: null,
      totalBytes: null,
      ratio: null,
      level: 'ok',
    },
    acpControlRpc: {
      windowMs: ACP_CONTROL_RPC_WINDOW_MS,
      total: 0,
      timeouts: 0,
      timeoutRatio: 0,
      level: 'ok',
    },
  };

export interface HostResourceProcessTreeReading {
  readonly processCount: number;
  readonly totalRssBytes: number;
}

export interface HostResourceLimitsMonitorOptions {
  readonly sampleMs?: number;
  readonly autoStart?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly readFile?: (filePath: string) => Promise<string>;
  readonly readDir?: (dirPath: string) => Promise<string[]>;
  readonly readLink?: (filePath: string) => Promise<string>;
  readonly getUid?: () => number;
  readonly getPid?: () => number;
  readonly getUserInotifyWatches?: () => number | null | Promise<number | null>;
  readonly readProcessTree?: () =>
    | HostResourceProcessTreeReading
    | null
    | Promise<HostResourceProcessTreeReading | null>;
  readonly getTotalMemoryBytes?: () => number | null | Promise<number | null>;
  readonly scanBudgetMs?: number;
  readonly rpcWindowMs?: number;
  readonly minRpcSamples?: number;
  readonly maxRpcEntries?: number;
}

export interface HostResourceLimitsMonitor {
  readonly start: () => void;
  readonly stop: () => void;
  readonly refresh: () => Promise<HostResourceLimitsSnapshot>;
  readonly snapshot: () => HostResourceLimitsSnapshot;
  readonly recordAcpControlRpcOutcome: (outcome: {
    readonly timedOut: boolean;
  }) => void;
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

export function evaluateResourceLevel(
  previous: HostResourceLevel,
  ratio: number,
  thresholds: HostResourceThresholds = RESOURCE_THRESHOLDS,
): HostResourceLevel {
  if (ratio >= thresholds.critEnter) return 'critical';
  if (previous === 'critical' && ratio > thresholds.critExit) {
    return 'critical';
  }
  if (ratio >= thresholds.warnEnter) return 'warning';
  if (
    (previous === 'warning' || previous === 'critical') &&
    ratio > thresholds.warnExit
  ) {
    return 'warning';
  }
  return 'ok';
}

export function parseMaxOpenFilesSoftLimit(raw: string): number | null {
  const match = /^Max open files\s+(\S+)\s+(\S+)/m.exec(raw);
  if (!match?.[1]) return null;
  if (match[1] === 'unlimited') return null;
  return parseNonNegativeInt(match[1]) ?? null;
}

export function countInotifyWatchesFromFdInfo(raw: string): number {
  let count = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith('inotify wd:')) count += 1;
  }
  return count;
}

interface ProcStatusFields {
  readonly ppid: number;
  readonly rssBytes: number;
}

function parseProcStatus(raw: string): ProcStatusFields | undefined {
  const ppidMatch = /^PPid:\s+(\d+)\s*$/m.exec(raw);
  if (!ppidMatch?.[1]) return undefined;
  const ppid = Number(ppidMatch[1]);
  if (!Number.isSafeInteger(ppid)) return undefined;
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(raw);
  const rssKb = rssMatch?.[1] ? parseNonNegativeInt(rssMatch[1]) : 0;
  return { ppid, rssBytes: (rssKb ?? 0) * 1024 };
}

async function defaultReadProcessTree(params: {
  readonly readFile: (filePath: string) => Promise<string>;
  readonly readDir: (dirPath: string) => Promise<string[]>;
  readonly rootPid: number;
  readonly now: () => number;
  readonly deadlineMs: number;
}): Promise<HostResourceProcessTreeReading | null> {
  const { readFile, readDir, rootPid, now, deadlineMs } = params;
  let entries: string[];
  try {
    entries = await readDir('/proc');
  } catch {
    return null;
  }
  const table = new Map<number, ProcStatusFields>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    if (now() > deadlineMs) return null;
    const pid = Number(entry);
    try {
      const status = parseProcStatus(await readFile(`/proc/${entry}/status`));
      if (status) table.set(pid, status);
    } catch {
      // The process exited while scanning /proc.
    }
  }
  if (!table.has(rootPid)) return null;
  const childrenByParent = new Map<number, number[]>();
  for (const [pid, status] of table) {
    const siblings = childrenByParent.get(status.ppid);
    if (siblings) siblings.push(pid);
    else childrenByParent.set(status.ppid, [pid]);
  }
  let processCount = 0;
  let totalRssBytes = 0;
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const status = table.get(pid);
    if (!status) continue;
    processCount += 1;
    totalRssBytes += status.rssBytes;
    for (const child of childrenByParent.get(pid) ?? []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  return { processCount, totalRssBytes };
}

async function readCgroupMemoryLimitBytes(
  readFile: (filePath: string) => Promise<string>,
  filePath: string,
  isV1 = false,
): Promise<number | null> {
  try {
    const maxRaw = (await readFile(filePath)).trim();
    if (maxRaw === 'max') return null;
    const limit = parseNonNegativeInt(maxRaw);
    if (limit === undefined || limit < MIN_CGROUP_MEMORY_LIMIT_BYTES) {
      return null;
    }
    if (isV1 && limit >= CGROUP_V1_UNLIMITED_THRESHOLD) return null;
    return limit;
  } catch {
    return null;
  }
}

async function defaultReadTotalMemoryBytes(
  readFile: (filePath: string) => Promise<string>,
  platform: NodeJS.Platform,
): Promise<number | null> {
  if (platform !== 'linux') return os.totalmem();
  let hostTotalBytes: number;
  try {
    const raw = await readFile('/proc/meminfo');
    const match = /^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(raw);
    const kb = match?.[1] ? parseNonNegativeInt(match[1]) : undefined;
    if (kb === undefined) return null;
    hostTotalBytes = kb * 1024;
  } catch {
    return null;
  }
  const candidatePaths = new Set<string>();
  try {
    const cgroupRaw = await readFile('/proc/self/cgroup');
    for (const line of cgroupRaw.split('\n')) {
      const match = /^0::(\/.*)$/.exec(line.trim());
      const cgroupPath = match?.[1];
      if (!cgroupPath) continue;
      const ownPath = path.posix.join(
        '/sys/fs/cgroup',
        cgroupPath,
        'memory.max',
      );
      if (ownPath.startsWith('/sys/fs/cgroup/')) {
        candidatePaths.add(ownPath);
      }
    }
  } catch {
    // /proc/self/cgroup is absent on non-Linux or restricted procfs.
  }
  candidatePaths.add('/sys/fs/cgroup/memory.max');

  let cgroupLimitBytes: number | null = null;
  for (const candidate of candidatePaths) {
    const limit = await readCgroupMemoryLimitBytes(readFile, candidate);
    if (limit === null) continue;
    cgroupLimitBytes =
      cgroupLimitBytes === null ? limit : Math.min(cgroupLimitBytes, limit);
  }
  if (cgroupLimitBytes === null) {
    cgroupLimitBytes = await readCgroupMemoryLimitBytes(
      readFile,
      CGROUP_V1_MEMORY_LIMIT_PATH,
      true,
    );
  }
  return cgroupLimitBytes === null
    ? hostTotalBytes
    : Math.min(hostTotalBytes, cgroupLimitBytes);
}

async function defaultReadUserInotifyWatches(params: {
  readonly readFile: (filePath: string) => Promise<string>;
  readonly readDir: (dirPath: string) => Promise<string[]>;
  readonly readLink?: (filePath: string) => Promise<string>;
  readonly uid: number;
  readonly now: () => number;
  readonly deadlineMs: number;
}): Promise<number | null> {
  const { readFile, readDir, readLink, uid, now, deadlineMs } = params;
  let entries: string[];
  try {
    entries = await readDir('/proc');
  } catch {
    return null;
  }
  let total = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    if (now() > deadlineMs) return null;
    let status: string;
    try {
      status = await readFile(`/proc/${entry}/status`);
    } catch {
      continue;
    }
    const uidMatch = /^Uid:\s+(\d+)/m.exec(status);
    if (!uidMatch?.[1] || Number(uidMatch[1]) !== uid) continue;
    let fds: string[];
    try {
      fds = await readDir(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      if (!/^\d+$/.test(fd)) continue;
      if (now() > deadlineMs) return null;
      if (readLink) {
        try {
          const target = await readLink(`/proc/${entry}/fd/${fd}`);
          if (target !== 'anon_inode:inotify') continue;
        } catch {
          continue;
        }
      }
      try {
        total += countInotifyWatchesFromFdInfo(
          await readFile(`/proc/${entry}/fdinfo/${fd}`),
        );
      } catch {
        // The descriptor closed while scanning.
      }
    }
  }
  return total;
}

interface AcpRpcWindowEntry {
  readonly at: number;
  readonly timedOut: boolean;
}

export function createHostResourceLimitsMonitor(
  options: HostResourceLimitsMonitorOptions = {},
): HostResourceLimitsMonitor {
  const sampleMs = Math.max(1_000, options.sampleMs ?? HOST_RESOURCE_SAMPLE_MS);
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => Date.now());
  const readFile =
    options.readFile ?? ((filePath: string) => fs.readFile(filePath, 'utf8'));
  const readDir = options.readDir ?? ((dirPath: string) => fs.readdir(dirPath));
  const readLink =
    options.readLink ??
    (!options.readFile && !options.readDir
      ? (filePath: string) => fs.readlink(filePath)
      : undefined);
  const getUid = options.getUid ?? (() => process.getuid?.() ?? 0);
  const getPid = options.getPid ?? (() => process.pid);
  const scanBudgetMs = Math.max(
    1,
    options.scanBudgetMs ?? HOST_RESOURCE_SCAN_BUDGET_MS,
  );
  const rpcWindowMs = Math.max(
    1,
    options.rpcWindowMs ?? ACP_CONTROL_RPC_WINDOW_MS,
  );
  const minRpcSamples = Math.max(
    1,
    options.minRpcSamples ?? ACP_CONTROL_RPC_MIN_SAMPLES,
  );
  const maxRpcEntries = Math.max(
    minRpcSamples,
    options.maxRpcEntries ?? ACP_CONTROL_RPC_MAX_ENTRIES,
  );

  let latestBase: Omit<HostResourceLimitsSnapshot, 'acpControlRpc'> = {
    enabled: true,
    sampledAtMs: 0,
    fd: DISABLED_HOST_RESOURCE_LIMITS_SNAPSHOT.fd,
    inotify: DISABLED_HOST_RESOURCE_LIMITS_SNAPSHOT.inotify,
    processTree: DISABLED_HOST_RESOURCE_LIMITS_SNAPSHOT.processTree,
  };
  let inFlight: Promise<HostResourceLimitsSnapshot> | null = null;
  const rpcOutcomes: AcpRpcWindowEntry[] = [];
  let rpcLevel: HostResourceLevel = 'ok';
  let processTreeFirst = false;

  const pruneRpcOutcomes = (atMs: number): void => {
    const cutoff = atMs - rpcWindowMs;
    let drop = 0;
    while (drop < rpcOutcomes.length && rpcOutcomes[drop]!.at < cutoff) {
      drop += 1;
    }
    if (rpcOutcomes.length - drop > maxRpcEntries) {
      drop = rpcOutcomes.length - maxRpcEntries;
    }
    if (drop > 0) {
      rpcOutcomes.splice(0, drop);
    }
  };

  const buildAcpControlRpcSnapshot = (
    atMs: number,
  ): HostResourceAcpControlRpcSnapshot => {
    pruneRpcOutcomes(atMs);
    const total = rpcOutcomes.length;
    let timeouts = 0;
    for (const entry of rpcOutcomes) {
      if (entry.timedOut) timeouts += 1;
    }
    const timeoutRatio = total > 0 ? clampRatio(timeouts / total) : 0;
    rpcLevel =
      total >= minRpcSamples
        ? evaluateResourceLevel(rpcLevel, timeoutRatio, ACP_RPC_THRESHOLDS)
        : 'ok';
    return {
      windowMs: rpcWindowMs,
      total,
      timeouts,
      timeoutRatio,
      level: rpcLevel,
    };
  };

  const snapshot = (): HostResourceLimitsSnapshot => {
    const atMs = now();
    return {
      ...latestBase,
      acpControlRpc: buildAcpControlRpcSnapshot(atMs),
    };
  };

  const sampleOnce = async (): Promise<HostResourceLimitsSnapshot> => {
    const sampledAtMs = now();
    if (platform !== 'linux') {
      latestBase = {
        enabled: true,
        sampledAtMs,
        fd: { open: 0, softLimit: null, ratio: null, level: 'ok' },
        inotify: {
          daemonWatches: 0,
          userWatches: null,
          maxUserWatches: null,
          ratio: null,
          level: 'ok',
        },
        processTree: {
          processCount: null,
          totalRssBytes: null,
          totalBytes: null,
          ratio: null,
          level: 'ok',
        },
      };
      return snapshot();
    }

    const scanDeadlineMs = now() + scanBudgetMs;
    let fdEntries: string[] | null = null;
    try {
      fdEntries = await readDir('/proc/self/fd');
    } catch {
      fdEntries = null;
    }

    let nextFd = latestBase.fd;
    if (fdEntries) {
      const openCount = fdEntries.filter((entry) => /^\d+$/.test(entry)).length;
      let softLimit: number | null = null;
      let limitsReadable = true;
      try {
        softLimit = parseMaxOpenFilesSoftLimit(
          await readFile('/proc/self/limits'),
        );
      } catch {
        limitsReadable = false;
      }
      if (limitsReadable) {
        const ratio =
          softLimit !== null && softLimit > 0
            ? clampRatio(openCount / softLimit)
            : null;
        const level =
          ratio === null
            ? 'ok'
            : evaluateResourceLevel(latestBase.fd.level, ratio);
        nextFd = { open: openCount, softLimit, ratio, level };
      }
    }

    let maxUserWatches: number | null = null;
    let maxUserWatchesReadable = true;
    try {
      maxUserWatches =
        parseNonNegativeInt(
          await readFile('/proc/sys/fs/inotify/max_user_watches'),
        ) ?? null;
    } catch {
      maxUserWatchesReadable = false;
    }

    const scanUserInotify = async (): Promise<HostResourceInotifySnapshot> => {
      let daemonWatches = latestBase.inotify.daemonWatches;
      if (fdEntries) {
        let count = 0;
        let complete = true;
        for (const entry of fdEntries) {
          if (!/^\d+$/.test(entry)) continue;
          if (now() > scanDeadlineMs) {
            complete = false;
            break;
          }
          if (readLink) {
            try {
              const target = await readLink(`/proc/self/fd/${entry}`);
              if (target !== 'anon_inode:inotify') continue;
            } catch {
              continue;
            }
          }
          try {
            count += countInotifyWatchesFromFdInfo(
              await readFile(`/proc/self/fdinfo/${entry}`),
            );
          } catch {
            // The descriptor closed while scanning.
          }
        }
        if (complete) daemonWatches = count;
      }

      let scannedUserWatches: number | null = null;
      try {
        scannedUserWatches = options.getUserInotifyWatches
          ? await options.getUserInotifyWatches()
          : await defaultReadUserInotifyWatches({
              readFile,
              readDir,
              readLink,
              uid: getUid(),
              now,
              deadlineMs: scanDeadlineMs,
            });
      } catch {
        scannedUserWatches = null;
      }
      const userWatches = scannedUserWatches ?? latestBase.inotify.userWatches;
      if (!maxUserWatchesReadable) return latestBase.inotify;
      if (maxUserWatches !== null && maxUserWatches > 0) {
        const used = Math.max(userWatches ?? 0, daemonWatches);
        const ratio = clampRatio(used / maxUserWatches);
        const level = evaluateResourceLevel(latestBase.inotify.level, ratio);
        return {
          daemonWatches,
          userWatches,
          maxUserWatches,
          ratio,
          level,
        };
      }
      return {
        daemonWatches,
        userWatches,
        maxUserWatches: null,
        ratio: null,
        level: 'ok',
      };
    };

    const scanProcessTree =
      async (): Promise<HostResourceProcessTreeSnapshot> => {
        let nextTree = latestBase.processTree;
        try {
          const tree = options.readProcessTree
            ? await options.readProcessTree()
            : await defaultReadProcessTree({
                readFile,
                readDir,
                rootPid: getPid(),
                now,
                deadlineMs: scanDeadlineMs,
              });
          if (
            tree &&
            Number.isFinite(tree.processCount) &&
            tree.processCount >= 0 &&
            Number.isFinite(tree.totalRssBytes) &&
            tree.totalRssBytes >= 0
          ) {
            let totalBytes: number | null = null;
            try {
              const rawTotal = options.getTotalMemoryBytes
                ? await options.getTotalMemoryBytes()
                : await defaultReadTotalMemoryBytes(readFile, platform);
              if (
                rawTotal !== null &&
                Number.isFinite(rawTotal) &&
                rawTotal > 0
              ) {
                totalBytes = rawTotal;
              }
            } catch {
              totalBytes = null;
            }
            if (totalBytes !== null) {
              const ratio = clampRatio(tree.totalRssBytes / totalBytes);
              const level = evaluateResourceLevel(
                latestBase.processTree.level,
                ratio,
                PROCESS_TREE_THRESHOLDS,
              );
              nextTree = {
                processCount: tree.processCount,
                totalRssBytes: tree.totalRssBytes,
                totalBytes,
                ratio,
                level,
              };
            }
          }
        } catch {
          nextTree = latestBase.processTree;
        }
        return nextTree;
      };

    let nextInotify: HostResourceInotifySnapshot;
    let nextProcessTree: HostResourceProcessTreeSnapshot;
    if (processTreeFirst) {
      nextProcessTree = await scanProcessTree();
      nextInotify = await scanUserInotify();
    } else {
      nextInotify = await scanUserInotify();
      nextProcessTree = await scanProcessTree();
    }
    processTreeFirst = !processTreeFirst;

    latestBase = {
      enabled: true,
      sampledAtMs,
      fd: nextFd,
      inotify: nextInotify,
      processTree: nextProcessTree,
    };
    return snapshot();
  };

  const refresh = (): Promise<HostResourceLimitsSnapshot> => {
    if (inFlight) return inFlight;
    const pending = sampleOnce()
      .catch(() => snapshot())
      .finally(() => {
        if (inFlight === pending) inFlight = null;
      });
    inFlight = pending;
    return pending;
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  const start = (): void => {
    if (timer !== undefined) return;
    void refresh();
    timer = setInterval(() => {
      void refresh();
    }, sampleMs);
    timer.unref();
  };
  const stop = (): void => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  if (options.autoStart !== false) start();

  return {
    start,
    stop,
    refresh,
    snapshot,
    recordAcpControlRpcOutcome(outcome) {
      const atMs = now();
      rpcOutcomes.push({ at: atMs, timedOut: outcome.timedOut });
      pruneRpcOutcomes(atMs);
      buildAcpControlRpcSnapshot(atMs);
    },
  };
}

function formatBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 4) return `${(safe / 1024 ** 4).toFixed(1)} TB`;
  if (safe >= 1024 ** 3) return `${(safe / 1024 ** 3).toFixed(1)} GB`;
  if (safe >= 1024 ** 2) return `${Math.round(safe / 1024 ** 2)} MB`;
  if (safe >= 1024) return `${Math.round(safe / 1024)} KB`;
  return `${Math.round(safe)} B`;
}

function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function buildHostResourceIssues(
  snapshot: HostResourceLimitsSnapshot | undefined,
): DaemonStatusIssue[] {
  if (!snapshot?.enabled) return [];
  const issues: DaemonStatusIssue[] = [];

  const { fd } = snapshot;
  if (fd.level !== 'ok' && fd.ratio !== null && fd.softLimit !== null) {
    const critical = fd.level === 'critical';
    issues.push({
      code: critical ? 'daemon_fd_critical' : 'daemon_fd_high',
      severity: critical ? 'error' : 'warning',
      message: critical
        ? `Daemon open file descriptors are critically high (${fd.open}/${fd.softLimit}, ${formatPct(fd.ratio)} of the soft limit).`
        : `Daemon open file descriptors are high (${fd.open}/${fd.softLimit}, ${formatPct(fd.ratio)} of the soft limit).`,
    });
  }

  const { inotify } = snapshot;
  if (
    inotify.level !== 'ok' &&
    inotify.ratio !== null &&
    inotify.maxUserWatches !== null
  ) {
    const critical = inotify.level === 'critical';
    const used = Math.max(inotify.userWatches ?? 0, inotify.daemonWatches);
    issues.push({
      code: critical ? 'daemon_inotify_critical' : 'daemon_inotify_high',
      severity: critical ? 'error' : 'warning',
      message: critical
        ? `Inotify watch usage is critically high (${used}/${inotify.maxUserWatches}, ${formatPct(inotify.ratio)}; daemon holds ${inotify.daemonWatches}).`
        : `Inotify watch usage is high (${used}/${inotify.maxUserWatches}, ${formatPct(inotify.ratio)}; daemon holds ${inotify.daemonWatches}).`,
    });
  }

  const { processTree } = snapshot;
  if (
    processTree.level !== 'ok' &&
    processTree.ratio !== null &&
    processTree.totalRssBytes !== null &&
    processTree.totalBytes !== null
  ) {
    const critical = processTree.level === 'critical';
    issues.push({
      code: critical
        ? 'daemon_process_tree_memory_critical'
        : 'daemon_process_tree_memory_high',
      severity: critical ? 'error' : 'warning',
      message: critical
        ? `Daemon process tree RSS is critically high (${formatBytes(processTree.totalRssBytes)} of ${formatBytes(processTree.totalBytes)} total, ${formatPct(processTree.ratio)}).`
        : `Daemon process tree RSS is high (${formatBytes(processTree.totalRssBytes)} of ${formatBytes(processTree.totalBytes)} total, ${formatPct(processTree.ratio)}).`,
    });
  }

  const { acpControlRpc } = snapshot;
  if (acpControlRpc.level !== 'ok') {
    const critical = acpControlRpc.level === 'critical';
    issues.push({
      code: 'daemon_acp_rpc_timeouts_high',
      severity: critical ? 'error' : 'warning',
      message: critical
        ? `ACP control-plane RPC timeouts are critically high (${acpControlRpc.timeouts}/${acpControlRpc.total}, ${formatPct(acpControlRpc.timeoutRatio)} in the last ${Math.round(acpControlRpc.windowMs / 1000)}s).`
        : `ACP control-plane RPC timeouts are high (${acpControlRpc.timeouts}/${acpControlRpc.total}, ${formatPct(acpControlRpc.timeoutRatio)} in the last ${Math.round(acpControlRpc.windowMs / 1000)}s).`,
    });
  }

  return issues;
}

export function applyHostResourceLimitsToIssues(
  issues: { push(issue: DaemonStatusIssue): unknown },
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot | undefined,
): HostResourceLimitsSnapshot | undefined {
  const snapshot = getHostResourceLimitsSnapshot?.();
  if (!snapshot?.enabled) return undefined;
  for (const issue of buildHostResourceIssues(snapshot)) {
    issues.push(issue);
  }
  return snapshot;
}

export function createManagedHostResourceLimitsSource(
  injected: (() => HostResourceLimitsSnapshot) | undefined,
  options?: HostResourceLimitsMonitorOptions,
): {
  readonly getSnapshot: () => HostResourceLimitsSnapshot;
  readonly recordAcpControlRpcOutcome: (outcome: {
    readonly timedOut: boolean;
  }) => void;
  readonly dispose: () => void;
} {
  if (injected) {
    return {
      getSnapshot: injected,
      recordAcpControlRpcOutcome: () => {},
      dispose: () => {},
    };
  }
  const monitor = createHostResourceLimitsMonitor({
    ...options,
    autoStart: true,
  });
  return {
    getSnapshot: () => monitor.snapshot(),
    recordAcpControlRpcOutcome: (outcome) =>
      monitor.recordAcpControlRpcOutcome(outcome),
    dispose: () => monitor.stop(),
  };
}
