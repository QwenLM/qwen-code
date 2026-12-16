/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyHostMemoryToIssues,
  buildHostMemoryIssue,
  createHostMemoryMonitor,
  evaluateHostMemoryLevel,
  readDaemonTreeRssBytes,
  type HostMemorySnapshot,
} from './host-memory-monitor.js';

const GiB = 1024 ** 3;

describe('host-memory-monitor', () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
    vi.useRealTimers();
  });

  it('prefers cgroup v2 working set (memory.current minus inactive_file)', async () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/memory.max': String(8 * GiB),
      '/sys/fs/cgroup/memory.current': String(7 * GiB),
      '/sys/fs/cgroup/memory.stat':
        'anon 4000000000\ninactive_file ' + String(2 * GiB) + '\n',
    };
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile: async (p) => {
        if (!(p in files)) throw new Error('ENOENT');
        return files[p]!;
      },
      now: () => 10_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(snap).toMatchObject({
      enabled: true,
      level: 'ok',
      source: 'cgroup_v2',
      scope: 'cgroup',
      usedBytes: 5 * GiB,
      availableBytes: 3 * GiB,
      totalBytes: 8 * GiB,
      usedRatio: 0.625,
      sampledAtMs: 10_000,
      warnEnterRatio: 0.85,
      critEnterRatio: 0.92,
    });
  });

  it('falls back to cgroup v1 when cgroup v2 is max/absent', async () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(10 * GiB),
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(9.5 * GiB),
      '/sys/fs/cgroup/memory/memory.stat':
        'total_inactive_file ' + String(0.5 * GiB) + '\n',
    };
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile: async (p) => {
        if (!(p in files)) throw new Error('ENOENT');
        return files[p]!;
      },
      now: () => 20_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(snap.source).toBe('cgroup_v1');
    expect(snap.scope).toBe('cgroup');
    expect(snap.usedBytes).toBe(9 * GiB);
    expect(snap.availableBytes).toBe(1 * GiB);
    expect(snap.usedRatio).toBe(0.9);
    expect(snap.level).toBe('warning');
  });

  it('reads Linux /proc/meminfo MemAvailable when unconstrained by cgroup', async () => {
    const meminfo = [
      'MemTotal:       67108864 kB',
      'MemFree:         2097152 kB',
      'MemAvailable:   16777216 kB',
    ].join('\n');
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile: async (p) => {
        if (p === '/proc/meminfo') return meminfo;
        throw new Error('ENOENT');
      },
      now: () => 30_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(snap).toMatchObject({
      enabled: true,
      level: 'ok',
      source: 'meminfo',
      scope: 'host',
      totalBytes: 64 * GiB,
      availableBytes: 16 * GiB,
      usedBytes: 48 * GiB,
      usedRatio: 0.75,
      sampledAtMs: 30_000,
    });
  });

  it('honestly falls back to daemon_tree on non-Linux hosts without fabricating host alarms', async () => {
    const readFile = vi.fn(async () => {
      throw new Error('should not read Linux procfs on darwin');
    });
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'darwin',
      totalmem: () => 16 * GiB,
      getDaemonTreeRssBytes: () => 15 * GiB,
      getBudgetTotalBytes: () => 16 * GiB,
      readFile,
      now: () => 40_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(readFile).not.toHaveBeenCalled();
    expect(snap).toMatchObject({
      enabled: true,
      level: 'ok',
      source: 'daemon_tree',
      scope: 'daemon_tree',
      usedBytes: 15 * GiB,
      totalBytes: 16 * GiB,
      availableBytes: 1 * GiB,
    });
    expect(snap.warnEnterRatio).toBeUndefined();
    expect(snap.critEnterRatio).toBeUndefined();
    expect(buildHostMemoryIssue(snap)).toBeUndefined();
  });

  it('uses the budget denominator rather than host total on non-Linux daemon-tree fallback', async () => {
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'darwin',
      totalmem: () => 64 * GiB,
      getDaemonTreeRssBytes: () => 2 * GiB,
      getBudgetTotalBytes: () => 8 * GiB,
      now: () => 41_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(snap).toMatchObject({
      source: 'daemon_tree',
      scope: 'daemon_tree',
      usedBytes: 2 * GiB,
      totalBytes: 8 * GiB,
      availableBytes: 6 * GiB,
      usedRatio: 0.25,
      level: 'ok',
    });
  });

  it('falls back to /proc/meminfo when cgroup files are malformed or report the v1 unlimited sentinel', async () => {
    const meminfo =
      'MemTotal:       16777216 kB\nMemAvailable:    4194304 kB\n';
    const readMalformedV2 = async (p: string): Promise<string> => {
      if (p === '/sys/fs/cgroup/memory.max') return 'not-a-number\n';
      if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') {
        return '9223372036854771712\n'; // v1 "unlimited" sentinel
      }
      if (p === '/proc/meminfo') return meminfo;
      throw new Error('ENOENT');
    };
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 16 * GiB,
      readFile: readMalformedV2,
      now: () => 42_000,
    });
    disposers.push(() => monitor.dispose());

    const snap = await monitor.refresh();
    expect(snap).toMatchObject({
      source: 'meminfo',
      scope: 'host',
      totalBytes: 16 * GiB,
      availableBytes: 4 * GiB,
      usedBytes: 12 * GiB,
      usedRatio: 0.75,
    });
  });

  it('applies hysteresis on enter/exit transitions across warning and critical', () => {
    const t = {
      warnEnter: 0.85,
      warnExit: 0.8,
      critEnter: 0.92,
      critExit: 0.88,
    };
    expect(evaluateHostMemoryLevel('ok', 0.84, t)).toBe('ok');
    expect(evaluateHostMemoryLevel('ok', 0.85, t)).toBe('warning');
    // Stays in warning above warnExit (0.80)
    expect(evaluateHostMemoryLevel('warning', 0.82, t)).toBe('warning');
    expect(evaluateHostMemoryLevel('warning', 0.8, t)).toBe('ok');
    // Enters critical at 0.92, stays in critical above 0.88
    expect(evaluateHostMemoryLevel('warning', 0.92, t)).toBe('critical');
    expect(evaluateHostMemoryLevel('critical', 0.89, t)).toBe('critical');
    // Drops from critical to warning at 0.88, and to ok at 0.80
    expect(evaluateHostMemoryLevel('critical', 0.88, t)).toBe('warning');
    expect(evaluateHostMemoryLevel('critical', 0.79, t)).toBe('ok');
  });

  it('emits warning/error issues only for host or cgroup scopes', () => {
    const issues: Array<{ code: string; severity: string; message: string }> =
      [];
    const warnSnap: HostMemorySnapshot = {
      enabled: true,
      level: 'warning',
      source: 'meminfo',
      scope: 'host',
      usedBytes: 56 * GiB,
      availableBytes: 8 * GiB,
      totalBytes: 64 * GiB,
      usedRatio: 0.875,
      sampledAtMs: 5_000,
      warnEnterRatio: 0.85,
      critEnterRatio: 0.92,
    };
    applyHostMemoryToIssues(issues, () => warnSnap);
    expect(issues).toEqual([
      {
        code: 'daemon_host_memory_high',
        severity: 'warning',
        message:
          'Host memory usage is high (88% used, 8.0 GB available of 64.0 GB).',
      },
    ]);

    const critIssue = buildHostMemoryIssue({
      ...warnSnap,
      level: 'critical',
      source: 'cgroup_v2',
      scope: 'cgroup',
      usedBytes: 7.5 * GiB,
      availableBytes: 0.5 * GiB,
      totalBytes: 8 * GiB,
      usedRatio: 0.9375,
    });
    expect(critIssue).toEqual({
      code: 'daemon_host_memory_critical',
      severity: 'error',
      message:
        'Container memory limit is critically low (94% used, 512 MB available of 8.0 GB).',
    });
  });

  it('aggregates daemon root RSS plus alive workspace child RSS', () => {
    const baseRss = process.memoryUsage().rss;
    const total = readDaemonTreeRssBytes(() => [
      {
        bridge: {
          isAlive: () => true,
          getChildResourceSnapshot: () => ({ rssBytes: 100 * 1024 * 1024 }),
        },
      },
      {
        bridge: {
          isAlive: () => false,
          getChildResourceSnapshot: () => ({ rssBytes: 999 * 1024 * 1024 }),
        },
      },
    ]);
    expect(total).toBeGreaterThanOrEqual(baseRss + 100 * 1024 * 1024);
    expect(total).toBeLessThan(baseRss + 500 * 1024 * 1024);
  });

  it('stops polling once disposed', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const monitor = createHostMemoryMonitor({
      sampleMs: 5_000,
      platform: 'linux',
      totalmem: () => 16 * GiB,
      readFile: async (p) => {
        if (p === '/proc/meminfo') {
          reads += 1;
          return 'MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n';
        }
        throw new Error('ENOENT');
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    monitor.dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toBe(1);
  });
});
