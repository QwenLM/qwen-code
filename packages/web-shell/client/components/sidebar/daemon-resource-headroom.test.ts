/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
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
