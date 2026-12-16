/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  advanceDiskMetricLevel,
  buildDiskSpaceIssue,
  collectDaemonDiskSpaceTargets,
  computeByteThresholds,
  computeInodeThresholds,
  createDiskSpaceMonitor,
  DISABLED_DISK_SPACE_SNAPSHOT,
  summarizeDiskHeadroom,
  type DiskSpaceStatFsReading,
} from './disk-space-monitor.js';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function statFsBytes(
  freeBytes: number,
  totalBytes: number,
  inodes?: { free: number; total: number },
): DiskSpaceStatFsReading {
  const bsize = 4096;
  return {
    bsize,
    blocks: Math.round(totalBytes / bsize),
    bavail: Math.round(freeBytes / bsize),
    files: inodes?.total ?? 0,
    ffree: inodes?.free ?? 0,
  };
}

describe('disk-space-monitor thresholds and hysteresis', () => {
  it('caps large drives at 5/6/1/1.5 GiB and scales small containers by ratio', () => {
    const large = computeByteThresholds(2048 * GIB);
    expect(large).toEqual({
      warnEnter: 5 * GIB,
      warnExit: 6 * GIB,
      critEnter: 1 * GIB,
      critExit: 1.5 * GIB,
    });

    const small = computeByteThresholds(10 * GIB);
    expect(small.warnEnter).toBeCloseTo(1 * GIB, 0);
    expect(small.warnExit).toBeCloseTo(1.2 * GIB, 0);
    expect(small.critEnter).toBeCloseTo(0.2 * GIB, 0);
    expect(small.critExit).toBeCloseTo(0.3 * GIB, 0);
    expect(small.critEnter).toBeLessThan(small.critExit);
    expect(small.critExit).toBeLessThan(small.warnEnter);
    expect(small.warnEnter).toBeLessThan(small.warnExit);
  });

  it('caps inode thresholds at 50k/60k/10k/15k and scales small inode tables', () => {
    const large = computeInodeThresholds(50_000_000);
    expect(large).toEqual({
      warnEnter: 50_000,
      warnExit: 60_000,
      critEnter: 10_000,
      critExit: 15_000,
    });

    const small = computeInodeThresholds(100_000);
    expect(small).toEqual({
      warnEnter: 5_000,
      warnExit: 6_000,
      critEnter: 1_000,
      critExit: 1_500,
    });
  });

  it('applies full hysteresis transitions without boundary flicker', () => {
    const thresholds = computeByteThresholds(200 * GIB);
    // ok stays ok at exact warnEnter boundary, flips strictly below
    expect(advanceDiskMetricLevel('ok', 5 * GIB, thresholds)).toBe('ok');
    expect(advanceDiskMetricLevel('ok', 5 * GIB - 1, thresholds)).toBe(
      'warning',
    );
    // warning holds inside [5 GiB, 6 GiB) and clears at >= 6 GiB
    expect(advanceDiskMetricLevel('warning', 5.5 * GIB, thresholds)).toBe(
      'warning',
    );
    expect(advanceDiskMetricLevel('warning', 6 * GIB - 1, thresholds)).toBe(
      'warning',
    );
    expect(advanceDiskMetricLevel('warning', 6 * GIB, thresholds)).toBe('ok');
    // warning escalates to critical strictly below 1 GiB
    expect(advanceDiskMetricLevel('warning', 1 * GIB, thresholds)).toBe(
      'warning',
    );
    expect(advanceDiskMetricLevel('warning', 1 * GIB - 1, thresholds)).toBe(
      'critical',
    );
    // critical holds below 1.5 GiB, steps down to warning at [1.5 GiB, 6 GiB),
    // and recovers directly to ok at >= 6 GiB
    expect(advanceDiskMetricLevel('critical', 1.4 * GIB, thresholds)).toBe(
      'critical',
    );
    expect(advanceDiskMetricLevel('critical', 1.5 * GIB, thresholds)).toBe(
      'warning',
    );
    expect(advanceDiskMetricLevel('critical', 6 * GIB, thresholds)).toBe('ok');
    // direct ok -> critical jump
    expect(advanceDiskMetricLevel('ok', 500 * MIB, thresholds)).toBe(
      'critical',
    );
  });
});

describe('createDiskSpaceMonitor', () => {
  it('deduplicates targets sharing a filesystem device and aggregates roles/paths', async () => {
    const stat = vi.fn(async (p: string) => {
      if (p.startsWith('/data')) return { dev: 20 };
      return { dev: 10 };
    });
    const statfs = vi.fn(async (p: string) => {
      if (p.startsWith('/data')) {
        return statFsBytes(400 * MIB, 100 * GIB, {
          free: 500_000,
          total: 2_000_000,
        });
      }
      return statFsBytes(3 * GIB, 200 * GIB, {
        free: 400_000,
        total: 2_000_000,
      });
    });

    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      now: () => 1_700_000_000_000,
      getTargets: () => [
        { path: '/home/user/.qwen', role: 'qwen_home' },
        { path: '/tmp', role: 'tmpdir' },
        { path: '/home/user/repo', role: 'workspace' },
        { path: '/data/work-repo', role: 'workspace' },
      ],
      stat,
      statfs,
    });

    const snap = await monitor.refresh();
    expect(statfs).toHaveBeenCalledTimes(2);
    expect(snap.enabled).toBe(true);
    expect(snap.level).toBe('critical');
    expect(snap.sampledAtMs).toBe(1_700_000_000_000);
    expect(snap.mounts).toHaveLength(2);
    // Sorted critical before warning
    expect(snap.mounts[0]).toMatchObject({
      deviceKey: 'dev:20',
      level: 'critical',
      reason: 'bytes',
      roles: ['workspace'],
      paths: ['/data/work-repo'],
    });
    expect(snap.mounts[1]).toMatchObject({
      deviceKey: 'dev:10',
      level: 'warning',
      reason: 'bytes',
      roles: ['qwen_home', 'workspace', 'tmpdir'],
      paths: ['/home/user/.qwen', '/tmp', '/home/user/repo'],
    });
    monitor.dispose();
  });

  it('tracks inode exhaustion independently and skips files === 0 filesystems', async () => {
    let reading: DiskSpaceStatFsReading = statFsBytes(80 * GIB, 200 * GIB, {
      free: 8_000,
      total: 2_000_000,
    });
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/var/app', role: 'workspace' },
        { path: '/apfs/vol', role: 'tmpdir' },
      ],
      stat: async (p) => ({ dev: p.startsWith('/apfs') ? 2 : 1 }),
      statfs: async (p) =>
        p.startsWith('/apfs')
          ? statFsBytes(80 * GIB, 200 * GIB, { free: 0, total: 0 })
          : reading,
    });

    const first = await monitor.refresh();
    expect(first.level).toBe('critical');
    const appMount = first.mounts.find((m) => m.deviceKey === 'dev:1');
    const apfsMount = first.mounts.find((m) => m.deviceKey === 'dev:2');
    expect(appMount?.level).toBe('critical');
    expect(appMount?.reason).toBe('inodes');
    expect(appMount?.freeInodes).toBe(8_000);
    expect(apfsMount?.level).toBe('ok');
    expect(apfsMount?.freeInodes).toBeNull();
    expect(apfsMount?.totalInodes).toBeNull();

    // Freeing bytes while inodes are in hysteresis band steps down to warning
    reading = statFsBytes(3 * GIB, 200 * GIB, {
      free: 20_000,
      total: 2_000_000,
    });
    const second = await monitor.refresh();
    expect(second.mounts[0]?.level).toBe('warning');
    expect(second.mounts[0]?.reason).toBe('both');

    // Recover both past exit thresholds
    reading = statFsBytes(8 * GIB, 200 * GIB, {
      free: 80_000,
      total: 2_000_000,
    });
    const third = await monitor.refresh();
    expect(third.level).toBe('ok');
    expect(third.mounts[0]?.reason).toBeNull();
    monitor.dispose();
  });

  it('walks up missing leaf directories to nearest existing ancestor and fails open on errors', async () => {
    const stat = vi.fn(async (p: string) => {
      if (p === '/missing/a/b' || p === '/missing/a') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (p === '/missing') return { dev: 7 };
      if (p === '/denied') {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return { dev: 8 };
    });
    const statfs = vi.fn(async (p: string) => {
      if (p === '/broken') throw new Error('ENOSYS');
      if (p === '/virtual') {
        return { bsize: 4096, blocks: 0, bavail: 0, files: 0, ffree: 0 };
      }
      return statFsBytes(20 * GIB, 100 * GIB);
    });

    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/missing/a/b', role: 'qwen_home' },
        { path: '/denied', role: 'workspace' },
        { path: '/broken', role: 'workspace' },
        { path: '/virtual', role: 'tmpdir' },
      ],
      stat,
      statfs,
    });

    const snap = await monitor.refresh();
    expect(snap.level).toBe('ok');
    expect(snap.mounts).toHaveLength(1);
    expect(snap.mounts[0]).toMatchObject({
      deviceKey: 'dev:7',
      probePath: '/missing',
      paths: ['/missing/a/b'],
    });
    monitor.dispose();
  });

  it('coalesces overlapping refresh calls and freezes snapshot on dispose', async () => {
    let resolveStatfs!: (value: DiskSpaceStatFsReading) => void;
    let calls = 0;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => ({ dev: 1 }),
      statfs: async () => {
        calls += 1;
        return new Promise<DiskSpaceStatFsReading>((resolve) => {
          resolveStatfs = resolve;
        });
      },
    });

    const p1 = monitor.refresh();
    const p2 = monitor.refresh();
    expect(p1).toBe(p2);
    expect(calls).toBe(0); // stat hasn't yielded yet
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    monitor.dispose();
    resolveStatfs(statFsBytes(100 * MIB, 100 * GIB));
    await p1;
    // Disposed before completion: cached snapshot remains frozen at initial ok
    expect(monitor.snapshot()).toEqual({
      enabled: true,
      level: 'ok',
      sampledAtMs: 0,
      mounts: [],
    });
  });

  it('prunes hysteresis state for removed workspaces so re-added mounts start clean', async () => {
    let includeSecond = true;
    let secondFree = 2 * GIB;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () =>
        includeSecond
          ? [
              { path: '/a', role: 'qwen_home' },
              { path: '/b', role: 'workspace' },
            ]
          : [{ path: '/a', role: 'qwen_home' }],
      stat: async (p) => ({ dev: p === '/a' ? 1 : 2 }),
      statfs: async (p) =>
        p === '/a'
          ? statFsBytes(50 * GIB, 200 * GIB)
          : statFsBytes(secondFree, 200 * GIB),
    });

    const s1 = await monitor.refresh();
    expect(s1.level).toBe('warning');

    // Remove /b and refresh -> pruned
    includeSecond = false;
    const s2 = await monitor.refresh();
    expect(s2.level).toBe('ok');
    expect(s2.mounts).toHaveLength(1);

    // Re-add /b inside hysteresis band (5.5 GiB): because state was pruned it
    // starts fresh at ok instead of reviving warning
    includeSecond = true;
    secondFree = 5.5 * GIB;
    const s3 = await monitor.refresh();
    expect(s3.level).toBe('ok');
    monitor.dispose();
  });

  it('preserves hysteresis across a transient probe failure for a device still monitored', async () => {
    const GIB = 1024 ** 3;
    let freeBytes = 2 * GIB;
    let failure: Error | undefined;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => ({ dev: 1 }),
      statfs: async () => {
        if (failure) throw failure;
        return statFsBytes(freeBytes, 200 * GIB);
      },
    });

    expect((await monitor.refresh()).level).toBe('warning');

    // One transient EIO must neither restart hysteresis at ok nor publish an ok
    // tick: the retained reading is carried into the failing tick itself.
    failure = Object.assign(new Error('EIO'), { code: 'EIO' });
    const failedTick = await monitor.refresh();
    expect(failedTick.level).toBe('warning');
    expect(failedTick.mounts[0]?.level).toBe('warning');
    failure = undefined;

    // 5.5 GiB is inside [warnEnter, warnExit): only an already-established
    // warning survives; a reset state would read ok here.
    freeBytes = 5.5 * GIB;
    const afterRecovery = await monitor.refresh();
    expect(afterRecovery.level).toBe('warning');
    expect(afterRecovery.mounts[0]?.level).toBe('warning');
    monitor.dispose();
  });

  it('preserves critical level across a rejected reading and does not downgrade to warning', async () => {
    const GIB = 1024 ** 3;
    let freeBytes = 500 * 1024 ** 2;
    let rejection: Error | undefined;
    let invalidReading = false;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => ({ dev: 1 }),
      statfs: async () => {
        if (rejection) throw rejection;
        if (invalidReading) {
          return { bsize: 0, blocks: 0, bavail: 0, files: 0, ffree: 0 };
        }
        return statFsBytes(freeBytes, 200 * GIB);
      },
    });

    expect((await monitor.refresh()).level).toBe('critical');

    // The bsize/blocks guard takes the same skip path as a thrown EIO, and the
    // failing tick must still publish critical rather than an ok rollup.
    invalidReading = true;
    const failedTick = await monitor.refresh();
    expect(failedTick.level).toBe('critical');
    expect(failedTick.mounts[0]?.level).toBe('critical');
    invalidReading = false;

    // 1.2 GiB is BELOW critExit (1.5 GiB), so preserved critical cannot step
    // down to warning; wiping it would restart at ok and report warning.
    freeBytes = 1.2 * GIB;
    const afterRecovery = await monitor.refresh();
    expect(afterRecovery.level).toBe('critical');
    expect(afterRecovery.mounts[0]?.level).toBe('critical');
    monitor.dispose();
  });

  it('keeps a critical device named and reported on a tick where only its probe throws', async () => {
    const GIB = 1024 ** 3;
    let failingHome = false;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/home', role: 'qwen_home' },
        { path: '/tmp', role: 'tmpdir' },
      ],
      stat: async (p) => ({ dev: p === '/home' ? 1 : 2 }),
      statfs: async (p) => {
        if (p === '/home' && failingHome) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return p === '/home'
          ? statFsBytes(420 * 1024 ** 2, 200 * GIB)
          : statFsBytes(100 * GIB, 200 * GIB);
      },
    });

    expect((await monitor.refresh()).level).toBe('critical');

    failingHome = true;
    const failedTick = await monitor.refresh();
    // Only /home failed: /tmp still reads ok, but the retained /home reading
    // must dominate the aggregate and stay attributable to its device.
    expect(failedTick.level).toBe('critical');
    expect(failedTick.mounts.find((m) => m.deviceKey === 'dev:1')?.level).toBe(
      'critical',
    );
    expect(
      failedTick.mounts.find((m) => m.deviceKey === 'dev:1')?.probePath,
    ).toBe('/home');
    monitor.dispose();
  });

  it('preserves warning when the path resolution stage itself fails transiently', async () => {
    const GIB = 1024 ** 3;
    let freeBytes = 2 * GIB;
    let statFailure: Error | undefined;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => {
        if (statFailure) throw statFailure;
        return { dev: 1 };
      },
      statfs: async () => statFsBytes(freeBytes, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('warning');

    // EIO on stat() aborts resolution before any device group exists, so the
    // remembered device key is what keeps this still-targeted path from being
    // treated as departed.
    statFailure = Object.assign(new Error('EIO'), { code: 'EIO' });
    await monitor.refresh();
    statFailure = undefined;

    freeBytes = 5.5 * GIB;
    const afterRecovery = await monitor.refresh();
    expect(afterRecovery.level).toBe('warning');
    expect(afterRecovery.mounts[0]?.level).toBe('warning');
    monitor.dispose();
  });

  it('preserves hysteresis across several consecutive resolution failures', async () => {
    const GIB = 1024 ** 3;
    let freeBytes = 2 * GIB;
    let failing = false;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => {
        if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return { dev: 1 };
      },
      statfs: async () => statFsBytes(freeBytes, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('warning');
    failing = true;
    await monitor.refresh();
    await monitor.refresh();
    await monitor.refresh();
    failing = false;

    // The remembered device must survive repeated failing ticks, not just one:
    // pruning it on any of them would restart hysteresis at ok.
    freeBytes = 5.5 * GIB;
    expect((await monitor.refresh()).level).toBe('warning');
    monitor.dispose();
  });

  it('prunes a departed target even while another path fails resolution', async () => {
    const GIB = 1024 ** 3;
    let includeSecond = true;
    let failFirst = false;
    let secondFree = 2 * GIB;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () =>
        includeSecond
          ? [
              { path: '/a', role: 'qwen_home' },
              { path: '/b', role: 'workspace' },
            ]
          : [{ path: '/a', role: 'qwen_home' }],
      stat: async (p) => {
        if (p === '/a' && failFirst) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return { dev: p === '/a' ? 1 : 2 };
      },
      statfs: async (p) =>
        p === '/a'
          ? statFsBytes(50 * GIB, 200 * GIB)
          : statFsBytes(secondFree, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('warning');
    includeSecond = false;
    failFirst = true;
    expect((await monitor.refresh()).level).toBe('ok');

    // Preservation applies only to still-targeted paths. Re-add inside the
    // [warnEnter, warnExit) band: a resurrected warning would stay warning,
    // whereas a correctly pruned device starts fresh at ok. (2 GiB would be
    // below warnEnter and prove nothing, since both arms warn there.)
    includeSecond = true;
    failFirst = false;
    secondFree = 5.5 * GIB;
    expect((await monitor.refresh()).level).toBe('ok');
    monitor.dispose();
  });

  it('drops the remembered device once every path on it has left the target set', async () => {
    const GIB = 1024 ** 3;
    let established = true;
    let failAll = false;
    let includeDeparted = false;
    let freeBytes = 500 * 1024 ** 2;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () =>
        established || includeDeparted
          ? [
              { path: '/shared-a', role: 'qwen_home' },
              { path: '/shared-b', role: 'workspace' },
            ]
          : [],
      stat: async () => {
        if (failAll) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return { dev: 7 };
      },
      statfs: async () => statFsBytes(freeBytes, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('critical');

    // Both paths depart: no other targeted path keeps this device attempted,
    // so its remembered device key must be pruned along with its state.
    established = false;
    failAll = true;
    await monitor.refresh();

    // Both paths return while every stat() fails: the device is attempted
    // again, but neither its old state nor its carried mount may resurrect.
    includeDeparted = true;
    const returnedWhileFailing = await monitor.refresh();
    expect(returnedWhileFailing.level).toBe('ok');
    expect(returnedWhileFailing.mounts).toEqual([]);

    failAll = false;
    freeBytes = 1.2 * GIB;
    // 1.2 GiB is below critExit: a resurrected critical would stay critical,
    // but a fresh device only reaches warning at this reading.
    const afterRecovery = await monitor.refresh();
    expect(afterRecovery.level).toBe('warning');
    monitor.dispose();
  });

  it('prunes a departed path mapping and a departed mount independently on re-entry', async () => {
    const GIB = 1024 ** 3;
    // Leg 1 (lastDeviceByPath prune): /b leaves dev:7 while /a stays; next tick
    // /a leaves and /b returns with a failing stat(). Without pruning /b's old
    // path mapping on tick 2, tick 3 keeps dev:7 attempted and resurrects critical.
    let targets: Array<{ path: string; role: 'qwen_home' | 'workspace' }> = [
      { path: '/shared-a', role: 'qwen_home' },
      { path: '/shared-b', role: 'workspace' },
    ];
    let failStat = false;
    const shared = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => targets,
      stat: async () => {
        if (failStat) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return { dev: 7 };
      },
      statfs: async () => statFsBytes(500 * MIB, 200 * GIB),
    });
    expect((await shared.refresh()).level).toBe('critical');
    targets = [{ path: '/shared-a', role: 'qwen_home' }];
    expect((await shared.refresh()).level).toBe('critical');
    targets = [{ path: '/shared-b', role: 'workspace' }];
    failStat = true;
    const swapped = await shared.refresh();
    expect(swapped.level).toBe('ok');
    expect(swapped.mounts).toEqual([]);
    shared.dispose();

    // Leg 2 (lastMounts prune): /old departs dev:9, then /new resolves onto
    // dev:9 and fails statfs(). Without pruning lastMounts on tick 2, tick 3
    // resurrects /old's stale critical mount.
    let mountTargets: Array<{ path: string; role: 'workspace' }> = [
      { path: '/old', role: 'workspace' },
    ];
    let failStatFs = false;
    const reuse = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => mountTargets,
      stat: async () => ({ dev: 9 }),
      statfs: async () => {
        if (failStatFs) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return statFsBytes(500 * MIB, 200 * GIB);
      },
    });
    expect((await reuse.refresh()).level).toBe('critical');
    mountTargets = [];
    expect((await reuse.refresh()).mounts).toEqual([]);
    mountTargets = [{ path: '/new', role: 'workspace' }];
    failStatFs = true;
    const freshFail = await reuse.refresh();
    expect(freshFail.level).toBe('ok');
    expect(freshFail.mounts).toEqual([]);
    reuse.dispose();
  });

  it('starts fresh when a path is re-mounted onto a different device', async () => {
    const GIB = 1024 ** 3;
    let dev = 1;
    let freeBytes = 2 * GIB;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => ({ dev }),
      statfs: async () => statFsBytes(freeBytes, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('warning');
    dev = 2;
    freeBytes = 5.5 * GIB;
    // Same path, different filesystem: the old device's band must not leak.
    expect((await monitor.refresh()).level).toBe('ok');
    monitor.dispose();
  });

  it('preserves critical across an EPERM resolution failure on a still-targeted path', async () => {
    const GIB = 1024 ** 3;
    let freeBytes = 500 * 1024 ** 2;
    let statFailure: Error | undefined;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/work', role: 'workspace' }],
      stat: async () => {
        if (statFailure) throw statFailure;
        return { dev: 1 };
      },
      statfs: async () => statFsBytes(freeBytes, 200 * GIB),
    });

    expect((await monitor.refresh()).level).toBe('critical');

    statFailure = Object.assign(new Error('EPERM'), { code: 'EPERM' });
    await monitor.refresh();
    statFailure = undefined;

    freeBytes = 1.2 * GIB;
    const afterRecovery = await monitor.refresh();
    expect(afterRecovery.level).toBe('critical');
    expect(afterRecovery.mounts[0]?.level).toBe('critical');
    monitor.dispose();
  });
});

it('keeps the unsampled sentinel when only a healthy sibling was read', async () => {
  const GIB = 1024 ** 3;
  let failingHome = true;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    now: () => 1_700_000_000_000,
    getTargets: () => [
      { path: '/home', role: 'qwen_home' },
      { path: '/tmp', role: 'tmpdir' },
    ],
    stat: async (p) => ({ dev: p === '/home' ? 1 : 2 }),
    statfs: async (p) => {
      if (p === '/home' && failingHome) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return statFsBytes(100 * GIB, 200 * GIB);
    },
  });

  const partialTick = await monitor.refresh();
  expect(partialTick.level).toBe('ok');
  // /tmp is genuinely healthy, but /home has never been read on this monitor:
  // an unread device cannot move sampledAtMs past the sentinel.
  expect(partialTick.sampledAtMs).toBe(0);
  failingHome = false;
  const completeTick = await monitor.refresh();
  expect(completeTick.sampledAtMs).toBe(1_700_000_000_000);
  expect(
    completeTick.mounts.every((m) => m.sampledAtMs === 1_700_000_000_000),
  ).toBe(true);
  monitor.dispose();
});

it('does not complete sampling when a previously critical path fails stat() even if a sibling reads healthy', async () => {
  const GIB = 1024 ** 3;
  let tick = 1;
  let failingHome = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    now: () => tick,
    getTargets: () => [
      { path: '/home', role: 'qwen_home' },
      { path: '/tmp', role: 'tmpdir' },
    ],
    stat: async (p) => {
      if (p === '/home' && failingHome) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return { dev: p === '/home' ? 1 : 2 };
    },
    statfs: async (p) =>
      p === '/home'
        ? statFsBytes(420 * 1024 ** 2, 200 * GIB)
        : statFsBytes(100 * GIB, 200 * GIB),
  });

  expect((await monitor.refresh()).sampledAtMs).toBe(1);
  failingHome = true;
  tick = 2;
  const partialTick = await monitor.refresh();
  // /home disappeared from groups before statfs: merely counting mounts vs
  // groups would incorrectly certify the healthy /tmp read as complete.
  expect(partialTick.sampledAtMs).toBe(1);
  expect(partialTick.level).toBe('critical');
  monitor.dispose();
});

it('keeps an empty sentinel too when no filesystem reading was obtained', async () => {
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [{ path: '/never-readable', role: 'workspace' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    },
  });

  const snapshot = await monitor.refresh();
  expect(snapshot.mounts).toEqual([]);
  expect(snapshot.sampledAtMs).toBe(0);
  expect(snapshot.level).toBe('ok');
  monitor.dispose();
});

it('refreshes carried mount attribution to exclude a departed path and keeps its reading time', async () => {
  const GIB = 1024 ** 3;
  let includeSecond = true;
  let failHome = false;
  let clock = 1_700_000_000_000;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    now: () => clock,
    getTargets: () =>
      includeSecond
        ? [
            { path: '/home/.qwen', role: 'qwen_home' },
            { path: '/home/departed', role: 'workspace' },
          ]
        : [{ path: '/home/.qwen', role: 'qwen_home' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => {
      if (failHome) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(420 * 1024 ** 2, 200 * GIB);
    },
  });

  expect((await monitor.refresh()).level).toBe('critical');
  includeSecond = false;
  failHome = true;
  clock = 1_700_000_030_000;
  const carriedTick = await monitor.refresh();
  const carried = carriedTick.mounts[0]!;
  expect(carriedTick.level).toBe('critical');
  expect(carried.paths).toEqual(['/home/.qwen']);
  expect(carried.roles).toEqual(['qwen_home']);
  // The old reading stays attached to its own sample time, not to this EIO
  // tick; complete-tick time likewise cannot advance merely because it ran.
  expect(carried.sampledAtMs).toBe(carriedTick.sampledAtMs);
  expect(clock).toBeGreaterThan(carried.sampledAtMs!);
  monitor.dispose();
});

it('retains a prior critical inode level and figures when the next read has no usable inode data', async () => {
  const GIB = 1024 ** 3;
  let inodeReading: { free: number; total: number } | undefined = {
    free: 8_000,
    total: 2_000_000,
  };
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [{ path: '/work', role: 'workspace' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => statFsBytes(100 * GIB, 200 * GIB, inodeReading),
  });

  expect((await monitor.refresh()).level).toBe('critical');
  inodeReading = undefined;
  const noInodeData = await monitor.refresh();
  expect(noInodeData.level).toBe('critical');
  expect(noInodeData.mounts[0]?.reason).toBe('inodes');
  expect(noInodeData.mounts[0]?.freeInodes).toBe(8_000);
  expect(noInodeData.mounts[0]?.totalInodes).toBe(2_000_000);
  expect(noInodeData.mounts[0]?.freeInodeRatio).toBeCloseTo(8_000 / 2_000_000);
  // Carrying the measured inode figures keeps issue copy on inode wording
  // rather than reporting a 100 GB-free disk as a byte shortage.
  const issue = buildDiskSpaceIssue(noInodeData);
  expect(issue?.message).toContain('8000 of 2000000 inodes free');
  expect(issue?.message).not.toContain('100.0 GB');

  // Once real healthy inode data returns, recovery clears and an ok mount
  // with later unusable inode data must stay null rather than carrying stale ok counts.
  inodeReading = { free: 1_000_000, total: 2_000_000 };
  expect((await monitor.refresh()).level).toBe('ok');
  inodeReading = undefined;
  const okWithoutInodes = await monitor.refresh();
  expect(okWithoutInodes.level).toBe('ok');
  expect(okWithoutInodes.mounts[0]?.freeInodes).toBeNull();
  expect(okWithoutInodes.mounts[0]?.totalInodes).toBeNull();
  monitor.dispose();
});

describe('collectDaemonDiskSpaceTargets and buildDiskSpaceIssue', () => {
  it('excludes internal workspaces and falls back when no user workspace is registered', () => {
    const withWorkspaces = collectDaemonDiskSpaceTargets({
      qwenHomeDir: '/home/u/.qwen',
      tmpDir: '/tmp',
      fallbackWorkspaceCwd: '/fallback',
      getWorkspaces: () => [
        { workspaceCwd: '/internal/live', internal: true },
        // Provenance-only live-conversation candidate: carries no `internal`
        // flag, so this exercises the isInternalWorkspaceRuntime disjunct.
        {
          workspaceCwd: '/internal/provenance',
          provenance: 'live-conversation',
        },
        { workspaceCwd: '/repo/one', internal: false },
        { workspaceCwd: '/repo/two' },
      ],
    });
    expect(withWorkspaces).toEqual([
      { path: '/home/u/.qwen', role: 'qwen_home' },
      { path: '/repo/one', role: 'workspace' },
      { path: '/repo/two', role: 'workspace' },
      { path: '/tmp', role: 'tmpdir' },
    ]);

    const withFallback = collectDaemonDiskSpaceTargets({
      qwenHomeDir: '/home/u/.qwen',
      tmpDir: '/tmp',
      fallbackWorkspaceCwd: '/fallback',
      getWorkspaces: () => [{ workspaceCwd: '/internal/live', internal: true }],
    });
    expect(withFallback).toEqual([
      { path: '/home/u/.qwen', role: 'qwen_home' },
      { path: '/fallback', role: 'workspace' },
      { path: '/tmp', role: 'tmpdir' },
    ]);

    const provenanceOnlyFallback = collectDaemonDiskSpaceTargets({
      qwenHomeDir: '/home/u/.qwen',
      tmpDir: '/tmp',
      fallbackWorkspaceCwd: '/fallback',
      // Registry candidates keep provenance rather than an internal flag;
      // excluding them must still allow the bound-workspace fallback.
      getWorkspaceRegistry: () => ({
        listAll: () => [
          {
            workspaceCwd: '/internal/only',
            provenance: 'live-conversation',
          },
        ],
      }),
    });
    expect(provenanceOnlyFallback).toEqual([
      { path: '/home/u/.qwen', role: 'qwen_home' },
      { path: '/fallback', role: 'workspace' },
      { path: '/tmp', role: 'tmpdir' },
    ]);
  });

  it('builds warning and critical issues with byte, inode, and extra-mount summaries', async () => {
    expect(buildDiskSpaceIssue(undefined)).toBeUndefined();
    expect(buildDiskSpaceIssue(DISABLED_DISK_SPACE_SNAPSHOT)).toBeUndefined();

    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/vol1', role: 'qwen_home' },
        { path: '/vol2', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/vol1' ? 1 : 2 }),
      statfs: async (p) =>
        p === '/vol1'
          ? statFsBytes(500 * MIB, 100 * GIB, {
              free: 200_000,
              total: 1_000_000,
            })
          : statFsBytes(80 * GIB, 200 * GIB, {
              free: 20_000,
              total: 2_000_000,
            }),
    });
    const critSnap = await monitor.refresh();
    expect(buildDiskSpaceIssue(critSnap)).toEqual({
      code: 'daemon_disk_critical',
      severity: 'error',
      message:
        'Disk space critically low on /vol1 (500 MB free of 100.0 GB) (+1 more).',
    });

    const inodeMonitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [{ path: '/vol2', role: 'workspace' }],
      stat: async () => ({ dev: 2 }),
      statfs: async () =>
        statFsBytes(80 * GIB, 200 * GIB, { free: 20_000, total: 2_000_000 }),
    });
    const warnSnap = await inodeMonitor.refresh();
    expect(buildDiskSpaceIssue(warnSnap)).toEqual({
      code: 'daemon_disk_low',
      severity: 'warning',
      message: 'Disk space low on /vol2 (20000 of 2000000 inodes free).',
    });
    monitor.dispose();
    inodeMonitor.dispose();
  });

  it('formats multi-TiB totals with a TB tier in daemon issues', () => {
    const tib = 1024 ** 4;
    const issue = buildDiskSpaceIssue({
      enabled: true,
      level: 'critical',
      sampledAtMs: 1,
      mounts: [
        {
          deviceKey: 'dev:t',
          probePath: '/big',
          paths: ['/big'],
          roles: ['workspace'],
          level: 'critical',
          reason: 'bytes',
          freeBytes: 420 * 1024 ** 2,
          totalBytes: 20 * tib,
          freeRatio: 0,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 0,
          warnExitBytes: 0,
          critEnterBytes: 0,
          critExitBytes: 0,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
        },
      ],
    });
    // The CLI copy must match Web Shell's `formatDiskBytes` above 1 TiB too,
    // rather than printing the total as thousands of GB.
    expect(issue?.message).toContain('20.0 TB');
    expect(issue?.message).not.toContain('20480.0 GB');
  });

  it('populates headroom with the tightest bytes and inode ratios across mounts', async () => {
    const GIB = 1024 ** 3;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/tight-bytes', role: 'workspace' },
        { path: '/tight-inodes', role: 'qwen_home' },
      ],
      stat: async (p) => ({ dev: p === '/tight-bytes' ? 11 : 12 }),
      statfs: async (p) =>
        p === '/tight-bytes'
          ? {
              bsize: 4096,
              blocks: (200 * GIB) / 4096,
              bavail: (30 * GIB) / 4096,
              files: 1_000_000,
              ffree: 800_000,
            }
          : {
              bsize: 4096,
              blocks: (500 * GIB) / 4096,
              bavail: (200 * GIB) / 4096,
              files: 1_000_000,
              ffree: 200_000,
            },
    });
    const snap = await monitor.refresh();
    expect(snap.level).toBe('ok');
    expect(snap.headroom).toEqual({
      minFreeBytes: 30 * GIB,
      minFreeTotalBytes: 200 * GIB,
      minFreeRatio: 0.15,
      minFreeInodeRatio: 0.2,
      minFreeInodes: 200_000,
    });
    monitor.dispose();
  });

  it('prefers a large volume near its warning floor over a small nearly-empty tmpfs mount', async () => {
    const GIB = 1024 ** 3;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/tmp', role: 'tmpdir' },
        { path: '/work', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/tmp' ? 21 : 22 }),
      statfs: async (p) =>
        p === '/tmp'
          ? {
              // 16 GiB tmpfs with 15 GiB free (93.75% free, warnEnter=1.6 GiB -> 9.4x margin)
              bsize: 4096,
              blocks: (16 * GIB) / 4096,
              bavail: (15 * GIB) / 4096,
              files: 1_000_000,
              ffree: 990_000,
            }
          : {
              // 1000 GiB root disk with 20 GiB free (2% free, warnEnter=5 GiB -> 4x margin)
              bsize: 4096,
              blocks: (1000 * GIB) / 4096,
              bavail: (20 * GIB) / 4096,
              files: 1_000_000,
              ffree: 500_000,
            },
    });
    const snap = await monitor.refresh();
    expect(snap.headroom).toEqual({
      minFreeBytes: 20 * GIB,
      minFreeTotalBytes: 1000 * GIB,
      minFreeRatio: 0.02,
      minFreeInodeRatio: 0.5,
      minFreeInodes: 500_000,
    });
    monitor.dispose();
  });

  it('keeps an inode-only critical mount from masking a byte-tight mount in headroom', async () => {
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/inode-only', role: 'qwen_home' },
        { path: '/bytes-tight', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/inode-only' ? 31 : 32 }),
      statfs: async (p) =>
        p === '/inode-only'
          ? statFsBytes(500 * GIB, 1000 * GIB, { free: 500, total: 100_000 })
          : statFsBytes(4 * GIB, 100 * GIB, { free: 90_000, total: 100_000 }),
    });
    const snap = await monitor.refresh();
    // Aggregate stays critical from the inode-only mount, while the byte
    // headroom must come from the byte-tight mount.
    expect(snap.level).toBe('critical');
    expect(snap.headroom).toEqual({
      minFreeBytes: 4 * GIB,
      minFreeTotalBytes: 100 * GIB,
      minFreeRatio: 0.04,
      minFreeInodeRatio: 0.005,
      minFreeInodes: 500,
    });
    // Serialized fallback (no per-device byte level map) must agree.
    expect(summarizeDiskHeadroom(snap.mounts)).toEqual(snap.headroom);
    monitor.dispose();
  });

  it('keeps an inode-only warning mount from masking the tightest byte mount when bytes are healthy', async () => {
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/inode-warning', role: 'qwen_home' },
        { path: '/bytes-ok', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/inode-warning' ? 41 : 42 }),
      statfs: async (p) =>
        p === '/inode-warning'
          ? statFsBytes(400 * GIB, 500 * GIB, { free: 400, total: 10_000 })
          : statFsBytes(18 * GIB, 80 * GIB, { free: 900, total: 1_000 }),
    });
    const snap = await monitor.refresh();
    expect(snap.level).toBe('warning');
    expect(snap.headroom).toEqual({
      minFreeBytes: 18 * GIB,
      minFreeTotalBytes: 80 * GIB,
      minFreeRatio: 0.225,
      minFreeInodeRatio: 0.04,
      minFreeInodes: 400,
    });
    expect(summarizeDiskHeadroom(snap.mounts)).toEqual(snap.headroom);
    monitor.dispose();
  });
});
