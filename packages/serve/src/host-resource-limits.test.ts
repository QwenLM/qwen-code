/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildHostResourceIssues,
  countInotifyWatchesFromFdInfo,
  createHostResourceLimitsMonitor,
  evaluateResourceLevel,
  parseMaxOpenFilesSoftLimit,
  type HostResourceLimitsSnapshot,
} from './host-resource-limits.js';

function makeSnapshot(
  overrides: Partial<HostResourceLimitsSnapshot> = {},
): HostResourceLimitsSnapshot {
  return {
    enabled: true,
    sampledAtMs: 1_000,
    fd: { open: 10, softLimit: 100, ratio: 0.1, level: 'ok' },
    inotify: {
      daemonWatches: 10,
      userWatches: 20,
      maxUserWatches: 100,
      ratio: 0.2,
      level: 'ok',
    },
    processTree: {
      processCount: 5,
      totalRssBytes: 100,
      totalBytes: 1_000,
      ratio: 0.1,
      level: 'ok',
    },
    acpControlRpc: {
      windowMs: 60_000,
      total: 10,
      timeouts: 0,
      timeoutRatio: 0,
      level: 'ok',
    },
    ...overrides,
  };
}

describe('host resource limit parsing', () => {
  it('parses the Max open files soft limit and treats unlimited as unknown', () => {
    expect(
      parseMaxOpenFilesSoftLimit(
        'Max open files            1024                 4096                 files\n',
      ),
    ).toBe(1024);
    expect(
      parseMaxOpenFilesSoftLimit(
        'Max open files            unlimited            unlimited            files\n',
      ),
    ).toBeNull();
    expect(parseMaxOpenFilesSoftLimit('')).toBeNull();
  });

  it('counts inotify watch lines in fdinfo', () => {
    const fdinfo = [
      'pos:\t0',
      'flags:\t02000000',
      'inotify wd:1 ino:123 sdev:4 mask:fff ignored_mask:0 fhandle-bytes:8',
      'inotify wd:2 ino:456 sdev:4 mask:fff ignored_mask:0 fhandle-bytes:8',
    ].join('\n');
    expect(countInotifyWatchesFromFdInfo(fdinfo)).toBe(2);
    expect(countInotifyWatchesFromFdInfo('pos:\t0\nflags:\t0\n')).toBe(0);
  });
});

describe('evaluateResourceLevel hysteresis', () => {
  it('enters warning and critical at their thresholds with exit hysteresis', () => {
    const thresholds = {
      warnEnter: 0.75,
      warnExit: 0.65,
      critEnter: 0.9,
      critExit: 0.8,
    };
    expect(evaluateResourceLevel('ok', 0.74, thresholds)).toBe('ok');
    expect(evaluateResourceLevel('ok', 0.75, thresholds)).toBe('warning');
    expect(evaluateResourceLevel('warning', 0.7, thresholds)).toBe('warning');
    expect(evaluateResourceLevel('warning', 0.65, thresholds)).toBe('ok');
    expect(evaluateResourceLevel('warning', 0.9, thresholds)).toBe('critical');
    expect(evaluateResourceLevel('critical', 0.85, thresholds)).toBe(
      'critical',
    );
    expect(evaluateResourceLevel('critical', 0.75, thresholds)).toBe('warning');
    expect(evaluateResourceLevel('critical', 0.6, thresholds)).toBe('ok');
  });
});

describe('createHostResourceLimitsMonitor', () => {
  it('samples fd, inotify, and process tree usage on Linux', async () => {
    const dirs = new Map<string, string[]>([
      ['/proc/self/fd', ['0', '1', '2', '3', '4', '5', '6']],
    ]);
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            8                 16                 files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '100\n'],
      [
        '/proc/self/fdinfo/1',
        'pos:\t0\ninotify wd:1 ino:1 sdev:1 mask:fff\ninotify wd:2 ino:2 sdev:1 mask:fff\n',
      ],
    ]);
    let userWatches = 80;
    let rssBytes = 720;
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 1_234,
      readDir: async (dir) => dirs.get(dir) ?? [],
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      getUserInotifyWatches: () => userWatches,
      readProcessTree: () => ({ processCount: 452, totalRssBytes: rssBytes }),
      getTotalMemoryBytes: () => 1_000,
    });

    const snapshot = await monitor.refresh();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.sampledAtMs).toBe(1_234);
    expect(snapshot.fd).toEqual({
      open: 7,
      softLimit: 8,
      ratio: 0.875,
      level: 'warning',
    });
    expect(snapshot.inotify).toEqual({
      daemonWatches: 2,
      userWatches: 80,
      maxUserWatches: 100,
      ratio: 0.8,
      level: 'warning',
    });
    expect(snapshot.processTree).toEqual({
      processCount: 452,
      totalRssBytes: 720,
      totalBytes: 1_000,
      ratio: 0.72,
      level: 'warning',
    });

    dirs.set('/proc/self/fd', ['0', '1', '2', '3']);
    userWatches = 60;
    rssBytes = 500;
    const recovered = await monitor.refresh();
    expect(recovered.fd.level).toBe('ok');
    expect(recovered.inotify.level).toBe('ok');
    expect(recovered.processTree.level).toBe('ok');

    dirs.set('/proc/self/fd', ['0', '1', '2', '3', '4', '5', '6', '7']);
    userWatches = 95;
    rssBytes = 900;
    const critical = await monitor.refresh();
    expect(critical.fd.level).toBe('critical');
    expect(critical.inotify.level).toBe('critical');
    expect(critical.processTree.level).toBe('critical');
  });

  it('uses at least daemon watches for the inotify ratio when the user-wide scan reports fewer', async () => {
    const fdinfo = Array.from(
      { length: 80 },
      (_, index) => `inotify wd:${index + 1} ino:${index + 1}`,
    ).join('\n');
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 1_000,
      readDir: async (dir) => (dir === '/proc/self/fd' ? ['0', '1'] : []),
      readFile: async (file) => {
        if (file === '/proc/self/limits') {
          return 'Max open files            1024              1024               files\n';
        }
        if (file === '/proc/sys/fs/inotify/max_user_watches') return '100\n';
        if (file === '/proc/self/fdinfo/1') return fdinfo;
        throw new Error('ENOENT');
      },
      getUserInotifyWatches: () => 10,
      readProcessTree: () => ({ processCount: 1, totalRssBytes: 1 }),
      getTotalMemoryBytes: () => 1_000,
    });

    const snapshot = await monitor.refresh();
    expect(snapshot.inotify).toMatchObject({
      daemonWatches: 80,
      userWatches: 10,
      maxUserWatches: 100,
      ratio: 0.8,
      level: 'warning',
    });
    expect(buildHostResourceIssues(snapshot)).toContainEqual(
      expect.objectContaining({
        code: 'daemon_inotify_high',
        message: expect.stringContaining('(80/100, 80.0%'),
      }),
    );
  });

  it('degrades to ok/null on non-Linux platforms without touching procfs', async () => {
    let readAttempts = 0;
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'darwin',
      now: () => 50,
      readDir: async () => {
        readAttempts += 1;
        return [];
      },
      readFile: async () => {
        readAttempts += 1;
        return '';
      },
    });

    const snapshot = await monitor.refresh();
    expect(readAttempts).toBe(0);
    expect(snapshot).toMatchObject({
      enabled: true,
      sampledAtMs: 50,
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
    });
  });

  it('retains the previous reading when procfs reads fail transiently', async () => {
    let failReads = false;
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 1_000,
      readDir: async () => ['0', '1', '2', '3', '4', '5', '6'],
      readFile: async (file) => {
        if (failReads) throw new Error('EIO');
        if (file === '/proc/self/limits') {
          return 'Max open files            8                 16                 files\n';
        }
        if (file === '/proc/sys/fs/inotify/max_user_watches') return '100\n';
        return '';
      },
      getUserInotifyWatches: () => 80,
      readProcessTree: () => ({ processCount: 10, totalRssBytes: 720 }),
      getTotalMemoryBytes: () => (failReads ? null : 1_000),
    });

    const initial = await monitor.refresh();
    expect(initial.fd.level).toBe('warning');
    expect(initial.inotify.level).toBe('warning');
    expect(initial.processTree.level).toBe('warning');

    failReads = true;
    const retained = await monitor.refresh();
    expect(retained.fd).toEqual(initial.fd);
    expect(retained.inotify).toEqual(initial.inotify);
    expect(retained.processTree).toEqual(initial.processTree);
  });

  it('records ACP control-plane RPC outcomes in a sliding window', () => {
    let clock = 1_000_000;
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      now: () => clock,
      rpcWindowMs: 60_000,
      minRpcSamples: 5,
    });

    for (let i = 0; i < 4; i += 1) {
      monitor.recordAcpControlRpcOutcome({ timedOut: true });
    }
    expect(monitor.snapshot().acpControlRpc).toMatchObject({
      total: 4,
      timeouts: 4,
      timeoutRatio: 1,
      level: 'ok',
    });

    monitor.recordAcpControlRpcOutcome({ timedOut: false });
    expect(monitor.snapshot().acpControlRpc).toMatchObject({
      total: 5,
      timeouts: 4,
      timeoutRatio: 0.8,
      level: 'critical',
    });

    clock += 60_001;
    expect(monitor.snapshot().acpControlRpc).toMatchObject({
      total: 0,
      timeouts: 0,
      timeoutRatio: 0,
      level: 'ok',
    });

    for (let i = 0; i < 4; i += 1) {
      monitor.recordAcpControlRpcOutcome({ timedOut: false });
    }
    monitor.recordAcpControlRpcOutcome({ timedOut: true });
    expect(monitor.snapshot().acpControlRpc).toMatchObject({
      total: 5,
      timeouts: 1,
      timeoutRatio: 0.2,
      level: 'warning',
    });
  });

  it('uses total memory capacity (MemTotal / cgroup memory.max) rather than free memory as processTree denominator', async () => {
    const dirs = new Map<string, string[]>([
      ['/proc', ['100']],
      ['/proc/self/fd', ['0']],
    ]);
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '8192\n'],
      [
        '/proc/100/status',
        'Name:\tnode\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t47185920 kB\n',
      ],
      [
        '/proc/meminfo',
        // 100 GiB total, 54 GiB available (46 GiB used by daemon tree alone).
        // Dividing by MemAvailable would falsely compute 46/54 = 85.2% (critical).
        'MemTotal:       104857600 kB\nMemAvailable:   56623104 kB\n',
      ],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 2_000,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => dirs.get(dir) ?? [],
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      getUserInotifyWatches: () => 10,
    });

    const hostSnap = await monitor.refresh();
    expect(hostSnap.processTree.totalBytes).toBe(104_857_600 * 1024);
    expect(hostSnap.processTree.ratio).toBeCloseTo(0.45, 2);
    expect(hostSnap.processTree.level).toBe('ok');

    // When cgroup v2 memory.max is tighter (50 GiB), capacity is capped at 50 GiB
    // (45 GiB / 50 GiB = 90% -> critical) regardless of memory.current.
    files.set('/sys/fs/cgroup/memory.max', String(50 * 1024 ** 3));
    const cgroupSnap = await monitor.refresh();
    expect(cgroupSnap.processTree.totalBytes).toBe(50 * 1024 ** 3);
    expect(cgroupSnap.processTree.ratio).toBeCloseTo(0.9, 2);
    expect(cgroupSnap.processTree.level).toBe('critical');
  });

  it('honors the process own cgroup v2 memory.max and takes the tightest valid limit', async () => {
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '8192\n'],
      [
        '/proc/100/status',
        'Name:\tnode\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t47185920 kB\n',
      ],
      [
        '/proc/meminfo',
        'MemTotal:       104857600 kB\nMemAvailable:   56623104 kB\n',
      ],
      ['/proc/self/cgroup', '0::/system.slice/qwen-serve.service\n'],
      [
        '/sys/fs/cgroup/system.slice/qwen-serve.service/memory.max',
        String(50 * 1024 ** 3),
      ],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 2_000,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => {
        if (dir === '/proc') return ['100'];
        if (dir === '/proc/self/fd') return ['0'];
        return [];
      },
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      getUserInotifyWatches: () => 10,
    });

    const ownSnap = await monitor.refresh();
    expect(ownSnap.processTree.totalBytes).toBe(50 * 1024 ** 3);
    expect(ownSnap.processTree.ratio).toBeCloseTo(0.9, 2);
    expect(ownSnap.processTree.level).toBe('critical');

    files.set('/sys/fs/cgroup/memory.max', String(40 * 1024 ** 3));
    const tighterRoot = await monitor.refresh();
    expect(tighterRoot.processTree.totalBytes).toBe(40 * 1024 ** 3);
    expect(tighterRoot.processTree.ratio).toBe(1);
  });

  it('falls back to cgroup v1 memory.limit_in_bytes and ignores its unlimited sentinel', async () => {
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '8192\n'],
      [
        '/proc/100/status',
        'Name:\tnode\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t1966080 kB\n',
      ],
      ['/proc/meminfo', 'MemTotal:       67108864 kB\n'],
      ['/proc/self/cgroup', '4:memory:/docker/abc\n'],
      ['/sys/fs/cgroup/memory/memory.limit_in_bytes', String(2 * 1024 ** 3)],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 2_000,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => {
        if (dir === '/proc') return ['100'];
        if (dir === '/proc/self/fd') return ['0'];
        return [];
      },
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      getUserInotifyWatches: () => 10,
    });

    const capped = await monitor.refresh();
    expect(capped.processTree.totalBytes).toBe(2 * 1024 ** 3);
    expect(capped.processTree.ratio).toBeCloseTo(0.9375, 3);
    expect(capped.processTree.level).toBe('critical');

    files.set('/proc/meminfo', 'MemTotal:       2199023255552 kB\n');
    files.set('/sys/fs/cgroup/memory/memory.limit_in_bytes', String(1024 ** 5));
    const unlimited = await monitor.refresh();
    expect(unlimited.processTree.totalBytes).toBe(2 * 1024 ** 5);
    expect(unlimited.processTree.level).toBe('ok');
  });

  it('alternates scan priority so a slow inotify walk cannot starve processTree every tick', async () => {
    let clock = 0;
    const dirs = new Map<string, string[]>([
      ['/proc/self/fd', ['0']],
      ['/proc', ['100']],
      ['/proc/100/fd', ['3']],
    ]);
    const links = new Map<string, string>([
      ['/proc/100/fd/3', 'anon_inode:inotify'],
    ]);
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      [
        '/proc/100/status',
        'PPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t1024 kB\n',
      ],
      ['/proc/100/fdinfo/3', 'inotify wd:1 ino:1\n'],
      ['/proc/meminfo', 'MemTotal:       104857600 kB\n'],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      scanBudgetMs: 50,
      now: () => clock,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => dirs.get(dir) ?? [],
      readLink: async (p) => {
        const v = links.get(p);
        if (v === undefined) throw new Error('ENOENT');
        return v;
      },
      readFile: async (file) => {
        if (file === '/proc/sys/fs/inotify/max_user_watches') return '1000\n';
        if (file === '/proc/100/fdinfo/3') clock += 60;
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
    });

    const first = await monitor.refresh();
    expect(first.processTree).toMatchObject({
      processCount: null,
      totalRssBytes: null,
      totalBytes: null,
    });

    clock = 0;
    const second = await monitor.refresh();
    expect(second.processTree).toEqual({
      processCount: 1,
      totalRssBytes: 1024 * 1024,
      totalBytes: 104_857_600 * 1024,
      ratio: 0,
      level: 'ok',
    });
  });

  it('shares one scan deadline across fd, user inotify, and process tree sampling', async () => {
    let clock = 0;
    const dirs = new Map<string, string[]>([
      ['/proc/self/fd', ['0', '1']],
      ['/proc', ['100']],
      ['/proc/100/fd', ['3']],
    ]);
    const links = new Map<string, string>([
      ['/proc/self/fd/0', 'anon_inode:inotify'],
      ['/proc/100/fd/3', 'anon_inode:inotify'],
    ]);
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      [
        '/proc/100/status',
        'PPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t1024 kB\n',
      ],
      ['/proc/self/fdinfo/0', 'inotify wd:1 ino:1\n'],
      ['/proc/100/fdinfo/3', 'inotify wd:1 ino:2\ninotify wd:2 ino:3\n'],
      ['/proc/meminfo', 'MemTotal:       104857600 kB\n'],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      scanBudgetMs: 50,
      now: () => clock,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => dirs.get(dir) ?? [],
      readLink: async (p) => {
        const v = links.get(p);
        if (v === undefined) throw new Error('ENOENT');
        return v;
      },
      readFile: async (file) => {
        if (file === '/proc/sys/fs/inotify/max_user_watches') {
          clock = 100;
          return '1000\n';
        }
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
    });

    const snap = await monitor.refresh();
    expect(snap.fd).toMatchObject({ open: 2, softLimit: 1024 });
    expect(snap.inotify).toMatchObject({
      daemonWatches: 0,
      userWatches: null,
      maxUserWatches: 1000,
    });
    expect(snap.processTree).toMatchObject({
      processCount: null,
      totalRssBytes: null,
      totalBytes: null,
    });
  });

  it('rejects a /proc/self/cgroup path that escapes the cgroup mount', async () => {
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '8192\n'],
      [
        '/proc/100/status',
        'Name:\tnode\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t47185920 kB\n',
      ],
      ['/proc/meminfo', 'MemTotal:       104857600 kB\n'],
      ['/proc/self/cgroup', '0::/../escape\n'],
      ['/sys/fs/escape/memory.max', String(10 * 1024 ** 3)],
      ['/sys/fs/cgroup/memory.max', String(50 * 1024 ** 3)],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 2_000,
      getPid: () => 100,
      getUid: () => 1000,
      readDir: async (dir) => {
        if (dir === '/proc') return ['100'];
        if (dir === '/proc/self/fd') return ['0'];
        return [];
      },
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      getUserInotifyWatches: () => 10,
    });

    const snap = await monitor.refresh();
    expect(snap.processTree.totalBytes).toBe(50 * 1024 ** 3);
  });

  it('pre-filters non-inotify descriptors via readLink before opening fdinfo', async () => {
    const fdinfoReads: string[] = [];
    const dirs = new Map<string, string[]>([
      ['/proc', ['200']],
      ['/proc/self/fd', ['0', '1', '2']],
      ['/proc/200/fd', ['3', '4', '5']],
    ]);
    const links = new Map<string, string>([
      ['/proc/self/fd/0', 'socket:[1]'],
      ['/proc/self/fd/1', 'anon_inode:inotify'],
      ['/proc/self/fd/2', '/dev/null'],
      ['/proc/200/fd/3', 'pipe:[2]'],
      ['/proc/200/fd/4', 'anon_inode:inotify'],
      ['/proc/200/fd/5', 'socket:[3]'],
    ]);
    const files = new Map<string, string>([
      [
        '/proc/self/limits',
        'Max open files            1024              1024               files\n',
      ],
      ['/proc/sys/fs/inotify/max_user_watches', '100\n'],
      [
        '/proc/200/status',
        'PPid:\t1\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t1024 kB\n',
      ],
      ['/proc/self/fdinfo/1', 'inotify wd:1 ino:1\n'],
      ['/proc/200/fdinfo/4', 'inotify wd:1 ino:2\ninotify wd:2 ino:3\n'],
    ]);
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      platform: 'linux',
      now: () => 3_000,
      getPid: () => 200,
      getUid: () => 1000,
      readDir: async (dir) => dirs.get(dir) ?? [],
      readLink: async (p) => {
        const v = links.get(p);
        if (v === undefined) throw new Error('ENOENT');
        return v;
      },
      readFile: async (file) => {
        if (file.includes('/fdinfo/')) fdinfoReads.push(file);
        const value = files.get(file);
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
      readProcessTree: () => ({ processCount: 1, totalRssBytes: 1024 }),
      getTotalMemoryBytes: () => 1024 * 1024,
    });

    const snap = await monitor.refresh();
    expect(snap.inotify.daemonWatches).toBe(1);
    expect(snap.inotify.userWatches).toBe(2);
    expect(fdinfoReads).toEqual(['/proc/self/fdinfo/1', '/proc/200/fdinfo/4']);
  });

  it('caps the ACP RPC sliding window buffer under high-QPS traffic', () => {
    const monitor = createHostResourceLimitsMonitor({
      autoStart: false,
      now: () => 1_000,
      rpcWindowMs: 60_000,
      minRpcSamples: 5,
      maxRpcEntries: 10,
    });
    for (let i = 0; i < 25; i += 1) {
      monitor.recordAcpControlRpcOutcome({ timedOut: i >= 20 });
    }
    expect(monitor.snapshot().acpControlRpc).toMatchObject({
      total: 10,
      timeouts: 5,
      timeoutRatio: 0.5,
      level: 'critical',
    });
  });
});

describe('buildHostResourceIssues', () => {
  it('returns no issues for disabled or healthy snapshots', () => {
    expect(
      buildHostResourceIssues({ ...makeSnapshot(), enabled: false }),
    ).toEqual([]);
    expect(buildHostResourceIssues(makeSnapshot())).toEqual([]);
    expect(buildHostResourceIssues(undefined)).toEqual([]);
  });

  it('calls process tree capacity total rather than available in issue messages', () => {
    const warning = buildHostResourceIssues(
      makeSnapshot({
        processTree: {
          processCount: 1,
          totalRssBytes: 700,
          totalBytes: 1000,
          ratio: 0.7,
          level: 'warning',
        },
      }),
    );
    expect(warning).toContainEqual({
      code: 'daemon_process_tree_memory_high',
      severity: 'warning',
      message:
        'Daemon process tree RSS is high (700 B of 1000 B total, 70.0%).',
    });

    const critical = buildHostResourceIssues(
      makeSnapshot({
        processTree: {
          processCount: 1,
          totalRssBytes: 900,
          totalBytes: 1000,
          ratio: 0.9,
          level: 'critical',
        },
      }),
    );
    expect(critical).toContainEqual({
      code: 'daemon_process_tree_memory_critical',
      severity: 'error',
      message:
        'Daemon process tree RSS is critically high (900 B of 1000 B total, 90.0%).',
    });
  });

  it('maps warning and critical levels to structured issues', () => {
    const warning = makeSnapshot({
      fd: { open: 80, softLimit: 100, ratio: 0.8, level: 'warning' },
      inotify: {
        daemonWatches: 247,
        userWatches: 7_260,
        maxUserWatches: 8_192,
        ratio: 0.8862,
        level: 'warning',
      },
      processTree: {
        processCount: 452,
        totalRssBytes: 720,
        totalBytes: 1_000,
        ratio: 0.72,
        level: 'warning',
      },
      acpControlRpc: {
        windowMs: 60_000,
        total: 10,
        timeouts: 3,
        timeoutRatio: 0.3,
        level: 'warning',
      },
    });
    expect(
      buildHostResourceIssues(warning).map(({ code, severity }) => ({
        code,
        severity,
      })),
    ).toEqual([
      { code: 'daemon_fd_high', severity: 'warning' },
      { code: 'daemon_inotify_high', severity: 'warning' },
      { code: 'daemon_process_tree_memory_high', severity: 'warning' },
      { code: 'daemon_acp_rpc_timeouts_high', severity: 'warning' },
    ]);

    const critical = makeSnapshot({
      fd: { open: 95, softLimit: 100, ratio: 0.95, level: 'critical' },
      inotify: {
        daemonWatches: 247,
        userWatches: 7_800,
        maxUserWatches: 8_192,
        ratio: 0.9521,
        level: 'critical',
      },
      processTree: {
        processCount: 452,
        totalRssBytes: 900,
        totalBytes: 1_000,
        ratio: 0.9,
        level: 'critical',
      },
      acpControlRpc: {
        windowMs: 60_000,
        total: 10,
        timeouts: 5,
        timeoutRatio: 0.5,
        level: 'critical',
      },
    });
    expect(
      buildHostResourceIssues(critical).map(({ code, severity }) => ({
        code,
        severity,
      })),
    ).toEqual([
      { code: 'daemon_fd_critical', severity: 'error' },
      { code: 'daemon_inotify_critical', severity: 'error' },
      { code: 'daemon_process_tree_memory_critical', severity: 'error' },
      { code: 'daemon_acp_rpc_timeouts_high', severity: 'error' },
    ]);
  });
});
