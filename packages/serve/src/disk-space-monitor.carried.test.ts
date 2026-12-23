/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  buildDiskSpaceIssue,
  createDiskSpaceMonitor,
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

it('renames a carried mount to a path this tick still monitors', async () => {
  let targets = [
    { path: '/data/old', role: 'workspace' as const },
    { path: '/data/keep', role: 'workspace' as const },
  ];
  let failing = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => targets,
    stat: async () => ({ dev: 7 }),
    statfs: async () => {
      if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(500 * MIB, 200 * GIB);
    },
  });
  // The group is founded by /data/old, so that is the cached probePath.
  expect((await monitor.refresh()).mounts[0]?.probePath).toBe('/data/old');

  targets = [{ path: '/data/keep', role: 'workspace' }];
  failing = true;
  const carried = await monitor.refresh();
  const mount = carried.mounts[0]!;
  expect(mount.paths).toEqual(['/data/keep']);
  // probePath is what issue text and copied diagnostics print: it must not keep
  // naming a path that left the target set.
  expect(mount.probePath).toBe('/data/keep');
  expect(mount.paths).toContain(mount.probePath);
  expect(buildDiskSpaceIssue(carried)?.message).toContain('/data/keep');
  expect(buildDiskSpaceIssue(carried)?.message).not.toContain('/data/old');
  monitor.dispose();
});

it('keeps every role of a multi-role path when the mount is carried', async () => {
  let failing = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    // `qwen serve --workspace /tmp` targets one path under two roles.
    getTargets: () => [
      { path: '/tmp', role: 'tmpdir' },
      { path: '/tmp', role: 'workspace' },
    ],
    stat: async () => ({ dev: 9 }),
    statfs: async () => {
      if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(500 * MIB, 200 * GIB);
    },
  });
  const sampled = await monitor.refresh();
  expect(sampled.mounts[0]?.roles).toEqual(['workspace', 'tmpdir']);
  failing = true;
  const carried = await monitor.refresh();
  expect(carried.mounts[0]?.roles).toEqual(['workspace', 'tmpdir']);
  monitor.dispose();
});

it('stamps carried inode figures with their own reading time at warning and critical', async () => {
  for (const [free, level] of [
    [20_000, 'warning'],
    [8_000, 'critical'],
  ] as const) {
    let clock = 1_700_000_000_000;
    let inodes: { free: number; total: number } | undefined = {
      free,
      total: 2_000_000,
    };
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      now: () => clock,
      getTargets: () => [{ path: '/w', role: 'workspace' }],
      stat: async () => ({ dev: 1 }),
      statfs: async () => statFsBytes(100 * GIB, 200 * GIB, inodes),
    });
    const first = await monitor.refresh();
    expect(first.level).toBe(level);
    expect(first.mounts[0]?.inodesSampledAtMs).toBe(1_700_000_000_000);

    // Bytes re-read successfully; inode data unusable, so figures are carried.
    clock = 1_700_000_030_000;
    inodes = undefined;
    const carried = await monitor.refresh();
    const mount = carried.mounts[0]!;
    expect(carried.level).toBe(level);
    expect(mount.reason).toBe('inodes');
    expect(mount.freeInodes).toBe(free);
    expect(mount.sampledAtMs).toBe(1_700_000_030_000);
    // The inode stamp must stay behind the byte stamp, so no surface can print
    // a tick-1 inode count as a tick-2 reading.
    expect(mount.inodesSampledAtMs).toBe(1_700_000_000_000);
    monitor.dispose();
  }
});

it('advances the attempt clock on a tick where every probe fails', async () => {
  let clock = 1_700_000_000_000;
  let failing = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    now: () => clock,
    getTargets: () => [{ path: '/home', role: 'qwen_home' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => {
      if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(2 * GIB, 200 * GIB);
    },
  });
  const complete = await monitor.refresh();
  expect(complete.sampledAtMs).toBe(1_700_000_000_000);
  expect(complete.tickSampledAtMs).toBe(1_700_000_000_000);

  clock += 6 * 3600 * 1000;
  failing = true;
  const stalled = await monitor.refresh();
  // The complete-sample sentinel stays put, but consumers must still be able to
  // tell that nothing has been read for six hours.
  expect(stalled.sampledAtMs).toBe(1_700_000_000_000);
  expect(stalled.tickSampledAtMs).toBe(clock);
  expect(stalled.mounts[0]?.sampledAtMs).toBe(1_700_000_000_000);
  monitor.dispose();
});

it('names the resolved probe path on both the sampled and the carried tick', async () => {
  // The leaf does not exist, so resolveStatTarget ascends to the parent. The
  // carried fold must name that same resolved path, not the raw target.
  let failing = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [{ path: '/data/ws/repo', role: 'workspace' }],
    stat: async (p: string) => {
      if (p === '/data/ws/repo') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return { dev: 11 };
    },
    statfs: async () => {
      if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(500 * MIB, 200 * GIB);
    },
  });

  const sampled = await monitor.refresh();
  expect(sampled.mounts[0]?.probePath).toBe('/data/ws');
  const sampledIssue = buildDiskSpaceIssue(sampled)?.message ?? '';
  expect(sampledIssue).toContain('/data/ws');

  failing = true;
  const carried = await monitor.refresh();
  expect(carried.mounts[0]?.probePath).toBe('/data/ws');
  expect(carried.mounts[0]?.paths).toEqual(['/data/ws/repo']);
  const carriedIssue = buildDiskSpaceIssue(carried)?.message ?? '';
  expect(carriedIssue).toContain('/data/ws');
  expect(carriedIssue).not.toContain('/data/ws/repo');
  monitor.dispose();
});

it('keeps a still-monitored sibling path and its role on a fresh mount when its own stat fails', async () => {
  let failWorkspaceStat = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [
      { path: '/data/ws', role: 'workspace' },
      { path: '/data/tmp', role: 'tmpdir' },
    ],
    stat: async (p: string) => {
      if (p === '/data/ws' && failWorkspaceStat) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return { dev: 12 };
    },
    statfs: async () => statFsBytes(500 * MIB, 200 * GIB),
  });

  const first = await monitor.refresh();
  expect(first.mounts[0]?.paths).toEqual(['/data/ws', '/data/tmp']);
  expect(first.mounts[0]?.roles).toEqual(['workspace', 'tmpdir']);

  // The device is still read through the sibling, so the failing path is still
  // monitored and must stay attributed on the FRESH mount too.
  failWorkspaceStat = true;
  const second = await monitor.refresh();
  expect(second.mounts).toHaveLength(1);
  expect(second.mounts[0]?.paths).toEqual(['/data/tmp', '/data/ws']);
  expect(second.mounts[0]?.roles).toEqual(['workspace', 'tmpdir']);
  monitor.dispose();
});

it('names the carried inode reading time in the issue message', async () => {
  let clock = 1_700_000_000_000;
  let inodes: { free: number; total: number } | undefined = {
    free: 20_000,
    total: 2_000_000,
  };
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    now: () => clock,
    getTargets: () => [{ path: '/vol2', role: 'workspace' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => statFsBytes(100 * GIB, 200 * GIB, inodes),
  });
  const first = await monitor.refresh();
  expect(buildDiskSpaceIssue(first)?.message).not.toContain('inodes last read');

  clock = 1_700_000_030_000;
  inodes = undefined;
  const carried = await monitor.refresh();
  const message = buildDiskSpaceIssue(carried)?.message ?? '';
  // Clients that only read the issue must see the same age the copies print.
  expect(message).toContain('20000 of 2000000 inodes free');
  expect(message).toContain('inodes last read 2023-11-14T22:13:20.000Z');
  monitor.dispose();
});

it('names the reading age when the whole alerting mount was carried', async () => {
  // Both figures are carried together here, so the inode-vs-byte differential
  // stays silent. Without an age the message is byte-identical to a live alert
  // and a client that only reads it cannot tell a six-hour-old reading.
  const T0 = 1_700_000_000_000;
  const iso = new Date(T0).toISOString();

  for (const arm of [
    {
      // Byte-critical, no inode data at all.
      reading: () => statFsBytes(500 * MIB, 200 * GIB),
      figures: '500 MB free of 200.0 GB',
    },
    {
      // Inode-warning with healthy bytes: reason `inodes`, both stamps equal.
      reading: () =>
        statFsBytes(100 * GIB, 200 * GIB, { free: 20_000, total: 2_000_000 }),
      figures: '20000 of 2000000 inodes free',
    },
  ]) {
    let clock = T0;
    let failing = false;
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      now: () => clock,
      getTargets: () => [{ path: '/vol', role: 'workspace' }],
      stat: async () => ({ dev: 3 }),
      statfs: async () => {
        if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return arm.reading();
      },
    });

    const live = await monitor.refresh();
    const liveMessage = buildDiskSpaceIssue(live)?.message ?? '';
    expect(liveMessage).toContain(arm.figures);
    // Control: a genuinely fresh tick carries no age clause at all.
    expect(liveMessage).not.toContain('last real reading');

    clock = T0 + 6 * 3600 * 1000;
    failing = true;
    const carried = await monitor.refresh();
    expect(carried.mounts[0]?.sampledAtMs).toBe(T0);
    expect(carried.mounts[0]?.inodesSampledAtMs).toBe(
      live.mounts[0]?.inodesSampledAtMs,
    );
    const carriedMessage = buildDiskSpaceIssue(carried)?.message ?? '';
    expect(carriedMessage).toContain(arm.figures);
    expect(carriedMessage).toContain(`last real reading ${iso}`);
    expect(carriedMessage).not.toBe(liveMessage);
    monitor.dispose();
  }

  // The two clauses compose: a carried mount whose inode figures are older
  // than its own byte reading must name both ages, not let one shadow the other.
  const composed = buildDiskSpaceIssue({
    enabled: true,
    level: 'warning',
    sampledAtMs: T0,
    tickSampledAtMs: T0 + 6 * 3600 * 1000,
    mounts: [
      {
        deviceKey: 'dev:3',
        probePath: '/vol',
        paths: ['/vol'],
        roles: ['workspace'],
        level: 'warning',
        reason: 'inodes',
        sampledAtMs: T0 + 3600 * 1000,
        inodesSampledAtMs: T0,
        freeBytes: 100 * GIB,
        totalBytes: 200 * GIB,
        freeRatio: 0.5,
        freeInodes: 20_000,
        totalInodes: 2_000_000,
        freeInodeRatio: 0.01,
        warnEnterBytes: 1,
        warnExitBytes: 1,
        critEnterBytes: 1,
        critExitBytes: 1,
        warnEnterInodes: 1,
        warnExitInodes: 1,
        critEnterInodes: 1,
        critExitInodes: 1,
      },
    ],
  })?.message;
  expect(composed).toContain(`inodes last read ${iso}`);
  expect(composed).toContain(
    `last real reading ${new Date(T0 + 3600 * 1000).toISOString()}`,
  );
});

it('keeps the probe name stable across a sibling stat failure and a carried tick', async () => {
  let failFirstStat = false;
  let failStatFs = false;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [
      { path: '/aa', role: 'workspace' },
      { path: '/bb', role: 'tmpdir' },
    ],
    stat: async (p: string) => {
      if (p === '/aa' && failFirstStat) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return { dev: 21 };
    },
    statfs: async () => {
      if (failStatFs) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return statFsBytes(500 * MIB, 200 * GIB);
    },
  });
  expect((await monitor.refresh()).mounts[0]?.probePath).toBe('/aa');

  // /aa's own stat fails, so the fresh mount is named after the sibling.
  failFirstStat = true;
  const fresh = await monitor.refresh();
  expect(fresh.mounts[0]?.probePath).toBe('/bb');

  // The next tick carries: it must not flip back to the path that failed.
  failStatFs = true;
  const carried = await monitor.refresh();
  expect(carried.mounts[0]?.probePath).toBe(fresh.mounts[0]?.probePath);
  expect(carried.mounts[0]?.paths).toContain(carried.mounts[0]!.probePath);
  monitor.dispose();
});
