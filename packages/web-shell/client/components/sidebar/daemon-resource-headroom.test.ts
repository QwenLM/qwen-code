/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonDiskSpaceMountSnapshot } from '../../daemon/index.js';
import {
  buildDaemonResourceHeadroom,
  formatCompactBytes,
  hasActiveHostMemoryAlert,
} from './daemon-resource-headroom';

const GiB = 1024 ** 3;

describe('daemon-resource-headroom', () => {
  it('returns empty headroom when no snapshots are reported (older daemon)', () => {
    const result = buildDaemonResourceHeadroom({});
    expect(result.hasAny).toBe(false);
    expect(result.hasAttention).toBe(false);
    expect(result.highestLevel).toBe('normal');
  });

  it('normalizes healthy load, host memory, and disk headroom readings', () => {
    const result = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.78,
        eventLoopLagP99Ms: 12,
        sampledAtMs: 5_000,
      },
      hostMemory: {
        enabled: true,
        level: 'ok',
        source: 'meminfo',
        scope: 'host',
        usedBytes: 40 * GiB,
        availableBytes: 24 * GiB,
        totalBytes: 64 * GiB,
        usedRatio: 0.625,
        sampledAtMs: 5_000,
        warnEnterRatio: 0.85,
        critEnterRatio: 0.92,
      },
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 132 * GiB,
          minFreeTotalBytes: 1000 * GiB,
          minFreeRatio: 0.132,
          minFreeInodeRatio: 0.41,
          minFreeInodes: 26_000_000,
        },
      },
    });
    expect(result.hasAny).toBe(true);
    expect(result.load?.displayValue).toBe('0.8x');
    expect(result.load?.level).toBe('normal');
    expect(result.memory?.displayValue).toBe('63%');
    expect(result.memory?.level).toBe('normal');
    expect(result.disk?.displayValue).toBe('132G');
    // 13.2% free is below the 15% pre-threshold headroom mark.
    expect(result.disk?.level).toBe('elevated');
    expect(result.hasAttention).toBe(true);
    expect(result.highestLevel).toBe('elevated');
  });

  it('marks pre-threshold elevated load, memory, and large-volume disk tightness', () => {
    const elevatedLoad = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 1.55,
        eventLoopLagP99Ms: 25,
        sampledAtMs: 5_000,
      },
    });
    expect(elevatedLoad.load?.level).toBe('elevated');

    const elevatedMem = buildDaemonResourceHeadroom({
      hostMemory: {
        enabled: true,
        level: 'ok',
        source: 'meminfo',
        scope: 'host',
        usedBytes: 52 * GiB,
        availableBytes: 12 * GiB,
        totalBytes: 64 * GiB,
        usedRatio: 0.8125,
        sampledAtMs: 5_000,
      },
    });
    expect(elevatedMem.memory?.level).toBe('elevated');

    // Large volume (>= 40 GiB) with < 20 GiB free trips elevated even if ratio >= 15%.
    const tightLargeDisk = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 18 * GiB,
          minFreeTotalBytes: 80 * GiB,
          minFreeRatio: 0.225,
        },
      },
    });
    expect(tightLargeDisk.disk?.level).toBe('elevated');

    // Small volume (< 40 GiB) with 18 GiB free (60% free) stays normal.
    const smallHealthyDisk = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 18 * GiB,
          minFreeTotalBytes: 30 * GiB,
          minFreeRatio: 0.6,
        },
      },
    });
    expect(smallHealthyDisk.disk?.level).toBe('normal');

    // Tight inodes (< 25% free) trips elevated even with plenty of bytes.
    const tightInodesDisk = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 300 * GiB,
          minFreeTotalBytes: 500 * GiB,
          minFreeRatio: 0.6,
          minFreeInodeRatio: 0.2,
          minFreeInodes: 200_000,
        },
      },
    });
    expect(tightInodesDisk.disk?.level).toBe('elevated');
  });

  it('never elevates or alerts daemon_tree fallback memory readings', () => {
    const snap = {
      enabled: true,
      level: 'ok' as const,
      source: 'daemon_tree' as const,
      scope: 'daemon_tree' as const,
      usedBytes: 15 * GiB,
      availableBytes: 1 * GiB,
      totalBytes: 16 * GiB,
      usedRatio: 0.9375,
      sampledAtMs: 5_000,
    };
    const result = buildDaemonResourceHeadroom({ hostMemory: snap });
    expect(result.memory?.level).toBe('normal');
    expect(result.memory?.scope).toBe('daemon_tree');
    expect(hasActiveHostMemoryAlert(snap)).toBe(false);
    expect(
      hasActiveHostMemoryAlert({ ...snap, level: 'warning' as const }),
    ).toBe(false);
    expect(
      hasActiveHostMemoryAlert({ ...snap, level: 'critical' as const }),
    ).toBe(false);
  });

  it('mirrors the daemon fallback lag threshold for old daemons without thresholds', () => {
    const build = (eventLoopLagP99Ms: number) =>
      buildDaemonResourceHeadroom({
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.5,
          eventLoopLagP99Ms,
          sampledAtMs: 5_000,
        },
      });
    expect(build(500).load?.level).toBe('normal');
    expect(build(800).load?.level).toBe('elevated');
  });

  it('elevates on high event-loop lag with a sub-threshold load ratio', () => {
    const result = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.5,
        eventLoopLagP99Ms: 900,
        sampledAtMs: 5_000,
      },
    });
    expect(result.load?.level).toBe('elevated');
  });

  it('passes hard tiers through the load, memory, and disk resolvers', () => {
    const overloaded = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: true,
        reason: 'cpu_load',
        loadRatio: 2.5,
        eventLoopLagP99Ms: 20,
        sampledAtMs: 5_000,
      },
    });
    expect(overloaded.load?.level).toBe('critical');

    for (const level of ['warning', 'critical'] as const) {
      const memory = buildDaemonResourceHeadroom({
        hostMemory: {
          enabled: true,
          level,
          source: 'meminfo',
          scope: 'host',
          usedBytes: 60 * GiB,
          availableBytes: 4 * GiB,
          totalBytes: 64 * GiB,
          usedRatio: 0.9375,
          sampledAtMs: 5_000,
        },
      });
      expect(memory.memory?.level).toBe(level);
    }

    const disk = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'critical',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 300 * GiB,
          minFreeTotalBytes: 500 * GiB,
          minFreeRatio: 0.6,
        },
      },
    });
    expect(disk.disk?.level).toBe('critical');
  });

  it('ignores enabled-but-unsampled sentinel snapshots except an active overload', () => {
    const unsampled = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0,
        eventLoopLagP99Ms: 0,
        sampledAtMs: 0,
      },
      hostMemory: {
        enabled: true,
        level: 'ok',
        source: 'meminfo',
        scope: 'host',
        usedBytes: 0,
        availableBytes: 64 * GiB,
        totalBytes: 64 * GiB,
        usedRatio: 0,
        sampledAtMs: 0,
      },
    });
    expect(unsampled.load).toBeUndefined();
    expect(unsampled.memory).toBeUndefined();

    const unsampledOverload = buildDaemonResourceHeadroom({
      loadAdmission: {
        enabled: true,
        overloaded: true,
        reason: 'cpu_load',
        loadRatio: 2.5,
        eventLoopLagP99Ms: 0,
        sampledAtMs: 0,
      },
    });
    expect(unsampledOverload.load?.level).toBe('critical');
  });

  it('ignores disk snapshots that have not completed a sample yet', () => {
    const result = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 0,
        tickSampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 300 * GiB,
          minFreeTotalBytes: 500 * GiB,
          minFreeRatio: 0.6,
        },
      },
    });
    expect(result.disk).toBeUndefined();
  });

  it('ranks client-side inode headroom by margin above warnEnterInodes', () => {
    const baseMount = (
      overrides: Partial<DaemonDiskSpaceMountSnapshot>,
    ): DaemonDiskSpaceMountSnapshot => ({
      deviceKey: 'dev:1',
      probePath: '/mnt',
      paths: ['/mnt'],
      roles: ['workspace'],
      level: 'ok',
      reason: null,
      freeBytes: 500 * GiB,
      totalBytes: 1000 * GiB,
      freeRatio: 0.5,
      freeInodes: 55_000,
      totalInodes: 10_000_000,
      freeInodeRatio: 0.0055,
      warnEnterBytes: 100 * GiB,
      warnExitBytes: 120 * GiB,
      critEnterBytes: 20 * GiB,
      critExitBytes: 30 * GiB,
      warnEnterInodes: 50_000,
      warnExitInodes: 60_000,
      critEnterInodes: 10_000,
      critExitInodes: 15_000,
      ...overrides,
    });
    const result = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'warning',
        sampledAtMs: 5_000,
        mounts: [
          baseMount({ deviceKey: 'dev:big-ok' }),
          baseMount({
            deviceKey: 'dev:small-tight',
            level: 'warning',
            reason: 'inodes',
            freeInodes: 950,
            totalInodes: 20_000,
            freeInodeRatio: 0.0475,
            warnEnterInodes: 1_000,
            warnExitInodes: 1_200,
            critEnterInodes: 200,
            critExitInodes: 300,
          }),
        ],
      },
    });
    expect(result.disk?.minFreeInodeRatio).toBe(0.0475);
  });

  it('derives disk headroom from older-daemon mounts without letting inode alerts mask byte-tight mounts', () => {
    const mount = (
      overrides: Partial<DaemonDiskSpaceMountSnapshot> &
        Pick<
          DaemonDiskSpaceMountSnapshot,
          | 'deviceKey'
          | 'level'
          | 'reason'
          | 'freeBytes'
          | 'totalBytes'
          | 'freeRatio'
          | 'freeInodes'
          | 'totalInodes'
          | 'freeInodeRatio'
          | 'warnEnterBytes'
        >,
    ): DaemonDiskSpaceMountSnapshot => ({
      probePath: `/${overrides.deviceKey}`,
      paths: [`/${overrides.deviceKey}`],
      roles: ['workspace'],
      warnExitBytes: overrides.warnEnterBytes * 1.2,
      critEnterBytes: overrides.warnEnterBytes / 5,
      critExitBytes: overrides.warnEnterBytes * 0.3,
      warnEnterInodes: null,
      warnExitInodes: null,
      critEnterInodes: null,
      critExitInodes: null,
      ...overrides,
    });
    const inodeTight = mount({
      deviceKey: 'dev:1',
      level: 'critical',
      reason: 'inodes',
      freeBytes: 500 * GiB,
      totalBytes: 1000 * GiB,
      freeRatio: 0.5,
      freeInodes: 500,
      totalInodes: 100_000,
      freeInodeRatio: 0.005,
      warnEnterBytes: 5 * GiB,
    });
    const bytesTight = mount({
      deviceKey: 'dev:2',
      level: 'warning',
      reason: 'bytes',
      freeBytes: 4 * GiB,
      totalBytes: 100 * GiB,
      freeRatio: 0.04,
      freeInodes: 90_000,
      totalInodes: 100_000,
      freeInodeRatio: 0.9,
      warnEnterBytes: 5 * GiB,
    });
    const result = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'critical',
        sampledAtMs: 5_000,
        mounts: [inodeTight, bytesTight],
      },
    });
    expect(result.disk?.level).toBe('critical');
    expect(result.disk?.minFreeBytes).toBe(4 * GiB);
    expect(result.disk?.minFreeTotalBytes).toBe(100 * GiB);
    expect(result.disk?.minFreeInodeRatio).toBe(0.005);
    expect(result.disk?.displayValue).toBe('4.0G');
  });

  it('ranks older-daemon byte mounts by headroom margin before raw free bytes', () => {
    const mount = (
      deviceKey: string,
      freeBytes: number,
      totalBytes: number,
      warnEnterBytes: number,
    ): DaemonDiskSpaceMountSnapshot => ({
      deviceKey,
      probePath: `/${deviceKey}`,
      paths: [`/${deviceKey}`],
      roles: ['workspace'],
      level: 'ok',
      reason: null,
      freeBytes,
      totalBytes,
      freeRatio: freeBytes / totalBytes,
      freeInodes: 50_000,
      totalInodes: 100_000,
      freeInodeRatio: 0.5,
      warnEnterBytes,
      warnExitBytes: warnEnterBytes * 1.2,
      critEnterBytes: warnEnterBytes / 5,
      critExitBytes: warnEnterBytes * 0.3,
      warnEnterInodes: null,
      warnExitInodes: null,
      critEnterInodes: null,
      critExitInodes: null,
    });
    // Small tmpfs: 18G free (smaller raw bytes) but 6x margin above its 3G floor.
    // Big disk: 20G free (larger raw bytes) but tighter 4x margin above its 5G floor.
    const result = buildDaemonResourceHeadroom({
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [
          mount('dev:tmp', 18 * GiB, 30 * GiB, 3 * GiB),
          mount('dev:big', 20 * GiB, 1000 * GiB, 5 * GiB),
        ],
      },
    });
    expect(result.disk?.minFreeBytes).toBe(20 * GiB);
    expect(result.disk?.minFreeTotalBytes).toBe(1000 * GiB);
    expect(result.disk?.displayValue).toBe('20G');
  });

  it('formats compact byte sizes cleanly across magnitudes', () => {
    expect(formatCompactBytes(512)).toBe('512B');
    expect(formatCompactBytes(8 * 1024)).toBe('8K');
    expect(formatCompactBytes(420 * 1024 ** 2)).toBe('420M');
    expect(formatCompactBytes(4.2 * GiB)).toBe('4.2G');
    expect(formatCompactBytes(132 * GiB)).toBe('132G');
    expect(formatCompactBytes(1.5 * 1024 ** 4)).toBe('1.5T');
  });
});
