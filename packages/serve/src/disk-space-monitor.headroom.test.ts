/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDiskSpaceMonitor,
  summarizeDiskHeadroom,
  type DiskSpaceStatFsReading,
} from './disk-space-monitor.js';

const GIB = 1024 ** 3;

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

describe('disk-space-monitor headroom summary', () => {
  it('populates headroom with the tightest bytes and inode ratios across mounts', async () => {
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/tight-bytes', role: 'workspace' },
        { path: '/tight-inodes', role: 'qwen_home' },
      ],
      stat: async (p) => ({ dev: p === '/tight-bytes' ? 11 : 12 }),
      statfs: async (p) =>
        p === '/tight-bytes'
          ? statFsBytes(30 * GIB, 200 * GIB, {
              free: 800_000,
              total: 1_000_000,
            })
          : statFsBytes(200 * GIB, 500 * GIB, {
              free: 200_000,
              total: 1_000_000,
            }),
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
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/tmp', role: 'tmpdir' },
        { path: '/work', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/tmp' ? 21 : 22 }),
      statfs: async (p) =>
        p === '/tmp'
          ? statFsBytes(15 * GIB, 16 * GIB, {
              free: 990_000,
              total: 1_000_000,
            })
          : statFsBytes(20 * GIB, 1000 * GIB, {
              free: 500_000,
              total: 1_000_000,
            }),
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

  it('ranks inode headroom by margin above warnEnterInodes rather than raw ratio', async () => {
    const monitor = createDiskSpaceMonitor({
      autoStart: false,
      getTargets: () => [
        { path: '/big-ok', role: 'qwen_home' },
        { path: '/small-tight', role: 'workspace' },
      ],
      stat: async (p) => ({ dev: p === '/big-ok' ? 51 : 52 }),
      statfs: async (p) =>
        p === '/big-ok'
          ? // ratio 0.0055, warnEnterInodes 50k -> margin 1.1 (healthy)
            statFsBytes(500 * GIB, 1000 * GIB, {
              free: 55_000,
              total: 10_000_000,
            })
          : // ratio 0.0475, warnEnterInodes 1k -> margin 0.95 (warning)
            statFsBytes(500 * GIB, 1000 * GIB, {
              free: 950,
              total: 20_000,
            }),
    });
    const snap = await monitor.refresh();
    expect(snap.level).toBe('warning');
    expect(snap.headroom?.minFreeInodeRatio).toBe(0.0475);
    expect(snap.headroom?.minFreeInodes).toBe(950);
    expect(summarizeDiskHeadroom(snap.mounts)?.minFreeInodeRatio).toBe(0.0475);
    monitor.dispose();
  });
});
