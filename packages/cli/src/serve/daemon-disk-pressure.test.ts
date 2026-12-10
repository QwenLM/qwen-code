/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildDiskPressureIssueMessage,
  classifyDiskMount,
  createDaemonDiskPressureMonitor,
  DEFAULT_DISK_PRESSURE_THRESHOLDS,
  resolveDiskPressureThresholds,
  sampleDaemonDiskPressure,
} from './daemon-disk-pressure.js';

const GIB = 1024 * 1024 * 1024;
const BSIZE = 4096;

function makeStats(opts: {
  totalGb: number;
  freeGb: number;
  totalInodes?: number;
  freeInodes?: number;
}) {
  return {
    bsize: BSIZE,
    blocks: Math.round((opts.totalGb * GIB) / BSIZE),
    bavail: Math.round((opts.freeGb * GIB) / BSIZE),
    files: opts.totalInodes ?? 1_000_000,
    ffree: opts.freeInodes ?? 900_000,
  };
}

describe('daemon-disk-pressure', () => {
  it('classifies healthy volumes and avoids false positives on small healthy disks', () => {
    // 100 GiB volume with 30 GiB free (70% used) -> normal
    const large = classifyDiskMount({
      path: '/',
      labels: ['qwenHome'],
      stats: makeStats({ totalGb: 100, freeGb: 30 }),
    });
    expect(large.level).toBe('normal');
    expect(large.source).toBe('space');

    // 15 GiB container volume with 9 GiB free (40% used): freeBytes < 10 GiB
    // soft floor, but totalBytes <= 20 GiB so absolute floor must NOT false-alarm.
    const smallContainer = classifyDiskMount({
      path: '/',
      labels: ['qwenHome'],
      stats: makeStats({ totalGb: 15, freeGb: 9 }),
    });
    expect(smallContainer.level).toBe('normal');
  });

  it('classifies soft, hard, and critical pressure by space ratio, absolute floor, and inode usage', () => {
    const softRatio = classifyDiskMount({
      path: '/',
      labels: ['qwenHome'],
      stats: makeStats({ totalGb: 100, freeGb: 14 }),
    });
    expect(softRatio.level).toBe('soft');
    expect(softRatio.source).toBe('space');

    const hardRatio = classifyDiskMount({
      path: '/',
      labels: ['qwenHome'],
      stats: makeStats({ totalGb: 1000, freeGb: 41 }),
    });
    expect(hardRatio.level).toBe('hard');
    expect(hardRatio.source).toBe('space');

    // Large 500 GiB volume with 4 GiB free -> hard via free floor (and critical ratio 99.2%)
    const criticalFloor = classifyDiskMount({
      path: '/',
      labels: ['qwenHome'],
      stats: makeStats({ totalGb: 500, freeGb: 1.5 }),
    });
    expect(criticalFloor.level).toBe('critical');
    expect(criticalFloor.source).toBe('space');

    // Space is 50% used, but inodes are 96% used -> critical from inodes
    const inodeCritical = classifyDiskMount({
      path: '/',
      labels: ['workspace'],
      stats: makeStats({
        totalGb: 200,
        freeGb: 100,
        totalInodes: 1_000_000,
        freeInodes: 40_000,
      }),
    });
    expect(inodeCritical.level).toBe('critical');
    expect(inodeCritical.source).toBe('inodes');

    const msg = buildDiskPressureIssueMessage({
      level: 'critical',
      source: 'inodes',
      sampledAt: '2026-12-10T00:00:00.000Z',
      mounts: [inodeCritical],
    });
    expect(msg).toContain('inodes used');
    expect(msg).toContain('qwen daemon cleanup');
  });

  it('reports unknown source when filesystem exposes neither blocks nor inodes', () => {
    const unknown = classifyDiskMount({
      path: '/virtual',
      labels: ['qwenHome'],
      stats: { bsize: 0, blocks: 0, bavail: 0, files: 0, ffree: 0 },
    });
    expect(unknown.level).toBe('normal');
    expect(unknown.source).toBe('unknown');
    expect(unknown.inodeUsedRatio).toBeNull();
  });

  it('normalizes inverted user thresholds monotonically', () => {
    const thresholds = resolveDiskPressureThresholds({
      softUsedPercent: 95,
      hardUsedPercent: 90,
      criticalUsedPercent: 88,
      softFreeGb: 3,
      hardFreeGb: 10,
      criticalFreeGb: 5,
    });
    expect(thresholds.softUsedRatio).toBe(0.95);
    expect(thresholds.hardUsedRatio).toBe(0.95);
    expect(thresholds.criticalUsedRatio).toBe(0.95);
    expect(thresholds.softFreeBytes).toBe(3 * GIB);
    expect(thresholds.hardFreeBytes).toBe(3 * GIB);
    expect(thresholds.criticalFreeBytes).toBe(3 * GIB);
  });

  it('deduplicates targets on the same filesystem dev and orders worst mount first', async () => {
    const statfs = vi.fn(async (p: string) => {
      if (p === '/data/repo') {
        return makeStats({ totalGb: 100, freeGb: 2 }); // critical
      }
      return makeStats({ totalGb: 100, freeGb: 50 }); // normal
    });
    const stat = vi.fn(async (p: string) => {
      if (p.startsWith('/data')) return { dev: 20 };
      if (p === '/home/user/.qwen/missing-leaf') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return { dev: 10 };
    });

    const snapshot = await sampleDaemonDiskPressure(
      [
        { path: '/home/user/.qwen/missing-leaf', label: 'qwenHome' },
        { path: '/home/user/ws1', label: 'workspace' },
        { path: '/data/repo', label: 'workspace' },
      ],
      DEFAULT_DISK_PRESSURE_THRESHOLDS,
      { stat, statfs, now: () => new Date('2026-12-10T10:00:00.000Z') },
    );

    expect(statfs).toHaveBeenCalledTimes(2);
    expect(snapshot.level).toBe('critical');
    expect(snapshot.mounts).toHaveLength(2);
    expect(snapshot.mounts[0]!.path).toBe('/data/repo');
    expect(snapshot.mounts[1]!.labels).toEqual(['qwenHome', 'workspace']);
  });

  it('coalesces concurrent sampleNow calls and delivers onSample callbacks', async () => {
    let calls = 0;
    const onSample = vi.fn();
    const monitor = createDaemonDiskPressureMonitor({
      getTargets: () => [{ path: '/root', label: 'qwenHome' }],
      onSample,
      deps: {
        stat: async () => ({ dev: 1 }),
        statfs: async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 10));
          return makeStats({ totalGb: 100, freeGb: 10 });
        },
      },
    });

    const [a, b] = await Promise.all([
      monitor.sampleNow(),
      monitor.sampleNow(),
    ]);
    expect(calls).toBe(1);
    expect(a.level).toBe('soft');
    expect(b).toBe(a);
    expect(monitor.snapshot()).toBe(a);
    expect(onSample).toHaveBeenCalledTimes(1);
    await monitor.stop();
  });
});
