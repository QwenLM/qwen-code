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
  createManagedHostMemorySource,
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

  it('falls back to /proc/meminfo when the cgroup limit is below 1 MiB or at least the host total', async () => {
    const meminfo =
      'MemTotal:       16777216 kB\nMemAvailable:    4194304 kB\n';
    const run = async (memoryMax: string) => {
      const monitor = createHostMemoryMonitor({
        autoStart: false,
        platform: 'linux',
        totalmem: () => 16 * GiB,
        readFile: async (p: string) => {
          if (p === '/sys/fs/cgroup/memory.max') return memoryMax;
          if (p === '/proc/meminfo') return meminfo;
          throw new Error('ENOENT');
        },
        now: () => 43_000,
      });
      disposers.push(() => monitor.dispose());
      return monitor.refresh();
    };

    expect(await run(String(1024 * 1024 - 1))).toMatchObject({
      source: 'meminfo',
      scope: 'host',
      usedRatio: 0.75,
    });
    expect(await run(String(16 * GiB))).toMatchObject({
      source: 'meminfo',
      scope: 'host',
      usedRatio: 0.75,
    });
  });

  it('keeps the previous reading when cgroup reads fail with non-ENOENT errors instead of falling back', async () => {
    const limit = 8 * GiB;
    const meminfo =
      'MemTotal:       67108864 kB\nMemAvailable:   33554432 kB\n';
    let failure: 'none' | 'max' | 'current' = 'none';
    const readFile = async (p: string): Promise<string> => {
      if (p === '/sys/fs/cgroup/memory.max') {
        if (failure === 'max') {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return String(limit);
      }
      if (p === '/sys/fs/cgroup/memory.current') {
        if (failure === 'current') {
          throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
        }
        return String(Math.round(limit * 0.95));
      }
      if (p === '/sys/fs/cgroup/memory.stat') return 'inactive_file 0\n';
      if (p === '/proc/meminfo') return meminfo;
      throw new Error('ENOENT');
    };
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile,
      now: () => 10_000,
    });
    disposers.push(() => monitor.dispose());

    const first = await monitor.refresh();
    expect(first).toMatchObject({
      source: 'cgroup_v2',
      scope: 'cgroup',
      level: 'critical',
      usedRatio: 0.95,
    });

    failure = 'current';
    const afterCurrentFailure = await monitor.refresh();
    expect(afterCurrentFailure).toEqual(first);
    expect(afterCurrentFailure.source).not.toBe('meminfo');
    expect(afterCurrentFailure.level).not.toBe('ok');

    failure = 'max';
    expect(await monitor.refresh()).toEqual(first);
  });

  it('does not count reclaimable page cache as used when memory.stat fails', async () => {
    const limit = 8 * GiB;
    let statFailure = false;
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile: async (p: string) => {
        if (p === '/sys/fs/cgroup/memory.max') return String(limit);
        if (p === '/sys/fs/cgroup/memory.current') {
          return String(Math.round(limit * 0.5));
        }
        if (p === '/sys/fs/cgroup/memory.stat') {
          if (statFailure) {
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          }
          return `inactive_file ${Math.round(limit * 0.4)}\n`;
        }
        if (p === '/proc/meminfo') {
          return 'MemTotal:       67108864 kB\nMemAvailable:   33554432 kB\n';
        }
        throw new Error('ENOENT');
      },
      now: () => 11_000,
    });
    disposers.push(() => monitor.dispose());

    const first = await monitor.refresh();
    expect(first).toMatchObject({
      source: 'cgroup_v2',
      scope: 'cgroup',
      usedRatio: 0.1,
      level: 'ok',
    });

    statFailure = true;
    const after = await monitor.refresh();
    expect(after).toEqual(first);
    expect(after.usedBytes).not.toBe(Math.round(limit * 0.5));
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
    // A critical reading inside the warning hold band keeps the alert on.
    expect(evaluateHostMemoryLevel('critical', 0.82, t)).toBe('warning');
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
    // daemon_tree has no host-level truth to alarm on, even at a warning level.
    expect(
      buildHostMemoryIssue({
        ...warnSnap,
        scope: 'daemon_tree',
        source: 'daemon_tree',
      }),
    ).toBeUndefined();
  });

  it('aggregates daemon root RSS plus live workspace child RSS and ignores excluded snapshots', () => {
    const baseRss = process.memoryUsage().rss;
    const sharedBridge = {
      liveChannelCount: 1,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 300 * 1024 * 1024 }),
    };
    const total = readDaemonTreeRssBytes(() => [
      { bridge: sharedBridge },
      { bridge: sharedBridge },
      {
        bridge: {
          liveChannelCount: 0,
          isChannelLive: () => true,
          getChildResourceSnapshot: () => ({ rssBytes: 999 * 1024 * 1024 }),
        },
      },
      {
        bridge: {
          isChannelLive: () => false,
          getChildResourceSnapshot: () => ({ rssBytes: 999 * 1024 * 1024 }),
        },
      },
      {
        bridge: {
          liveChannelCount: 1,
          getChildResourceSnapshot: () => undefined,
        },
      },
      {
        bridge: {
          liveChannelCount: 1,
          getChildResourceSnapshot: () => ({ rssBytes: Number.NaN }),
        },
      },
      {
        bridge: {
          liveChannelCount: 1,
          getChildResourceSnapshot: () => ({ rssBytes: -(5 * 1024 * 1024) }),
        },
      },
    ]);
    expect(total).toBeGreaterThanOrEqual(baseRss + 300 * 1024 * 1024);
    expect(total).toBeLessThan(baseRss + 450 * 1024 * 1024);
  });

  it('counts a child snapshot when liveChannelCount is absent and isChannelLive is true', () => {
    const baseRss = process.memoryUsage().rss;
    const total = readDaemonTreeRssBytes(() => [
      {
        bridge: {
          isChannelLive: () => true,
          getChildResourceSnapshot: () => ({ rssBytes: 100 * 1024 * 1024 }),
        },
      },
    ]);
    expect(total).toBeGreaterThanOrEqual(baseRss + 100 * 1024 * 1024);
  });

  it('returns the daemon root RSS only when workspaces are not yet available', () => {
    const baseline = process.memoryUsage().rss;
    expect(readDaemonTreeRssBytes(() => undefined)).toBeGreaterThanOrEqual(
      baseline,
    );
  });

  it('carries hysteresis state across consecutive monitor samples without threshold overrides', async () => {
    const limit = 8 * GiB;
    const currentFor = (ratio: number) => String(Math.round(limit * ratio));
    let current = currentFor(0.93);
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 64 * GiB,
      readFile: async (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return String(limit);
        if (p === '/sys/fs/cgroup/memory.current') return current;
        if (p === '/sys/fs/cgroup/memory.stat') return 'inactive_file 0\n';
        throw new Error('ENOENT');
      },
      now: () => 50_000,
    });
    disposers.push(() => monitor.dispose());

    expect((await monitor.refresh()).level).toBe('critical');
    current = currentFor(0.89);
    expect((await monitor.refresh()).level).toBe('critical');
    current = currentFor(0.87);
    expect((await monitor.refresh()).level).toBe('warning');
    current = currentFor(0.82);
    expect((await monitor.refresh()).level).toBe('warning');
    current = currentFor(0.79);
    expect((await monitor.refresh()).level).toBe('ok');
  });

  it('dedupes concurrent refreshes into a single in-flight sample', async () => {
    let reads = 0;
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 16 * GiB,
      readFile: async (p) => {
        if (p === '/proc/meminfo') {
          reads += 1;
          await Promise.resolve();
          return 'MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n';
        }
        throw new Error('ENOENT');
      },
      now: () => 60_000,
    });
    disposers.push(() => monitor.dispose());

    const [first, second] = await Promise.all([
      monitor.refresh(),
      monitor.refresh(),
    ]);
    expect(reads).toBe(1);
    expect(first).toBe(second);
  });

  it('does not overwrite the snapshot when disposed mid-sample', async () => {
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const monitor = createHostMemoryMonitor({
      autoStart: false,
      platform: 'linux',
      totalmem: () => 16 * GiB,
      readFile: async (p) => {
        if (p === '/proc/meminfo') return gate;
        throw new Error('ENOENT');
      },
      now: () => 7_777,
    });

    const pending = monitor.refresh();
    monitor.dispose();
    release('MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n');
    await pending;
    expect(monitor.snapshot().sampledAtMs).toBe(0);
  });

  it('createManagedHostMemorySource runs the monitor with options and disposes it, and passes injected getters through', async () => {
    vi.useFakeTimers();
    const treeRss = Math.round(1.9 * GiB);
    const getTreeRss = vi.fn(() => treeRss);
    const source = createManagedHostMemorySource(undefined, {
      platform: 'darwin',
      totalmem: () => 64 * GiB,
      getDaemonTreeRssBytes: getTreeRss,
      getBudgetTotalBytes: () => 2 * GiB,
      now: () => 80_000,
    });
    disposers.push(source.dispose);

    await vi.advanceTimersByTimeAsync(0);
    expect(source.getSnapshot()).toMatchObject({
      source: 'daemon_tree',
      usedBytes: treeRss,
      totalBytes: 2 * GiB,
      sampledAtMs: 80_000,
    });
    expect(getTreeRss).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getTreeRss).toHaveBeenCalledTimes(2);
    source.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getTreeRss).toHaveBeenCalledTimes(2);

    const fixed: HostMemorySnapshot = {
      enabled: true,
      level: 'ok',
      source: 'meminfo',
      scope: 'host',
      usedBytes: 1,
      availableBytes: 1,
      totalBytes: 2,
      usedRatio: 0.5,
      sampledAtMs: 1,
    };
    const injected = createManagedHostMemorySource(() => fixed);
    expect(injected.getSnapshot()).toBe(fixed);
    expect(() => injected.dispose()).not.toThrow();
  });

  it('returns the enabled-but-unsampled sentinel snapshot before the first tick', () => {
    const probe = createHostMemoryMonitor({ autoStart: false });
    disposers.push(() => probe.dispose());
    expect(probe.snapshot()).toEqual({
      enabled: true,
      level: 'ok',
      source: 'daemon_tree',
      scope: 'daemon_tree',
      usedBytes: 0,
      availableBytes: 0,
      totalBytes: 0,
      usedRatio: 0,
      sampledAtMs: 0,
    });
  });

  it('polls on the interval until disposed', async () => {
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
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(2);
    monitor.dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toBe(2);
  });
});
