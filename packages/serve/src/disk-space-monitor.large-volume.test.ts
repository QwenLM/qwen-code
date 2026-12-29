/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  advanceDiskMetricLevel,
  computeByteThresholds,
  createDiskSpaceMonitor,
  type DiskSpaceStatFsReading,
} from './disk-space-monitor.js';

const GIB = 1024 ** 3;

function statFsBytes(
  freeBytes: number,
  totalBytes: number,
): DiskSpaceStatFsReading {
  const bsize = 4096;
  return {
    bsize,
    blocks: Math.round(totalBytes / bsize),
    bavail: Math.round(freeBytes / bsize),
    files: 0,
    ffree: 0,
  };
}

it('scales thresholds from small containers through multi-terabyte volumes', () => {
  const gib = (value: number) => value * GIB;
  const cases = [
    {
      total: 20,
      warnEnter: 2,
      warnExit: 2.4,
      critEnter: 0.4,
      critExit: 0.6,
    },
    { total: 100, warnEnter: 5, warnExit: 6, critEnter: 2, critExit: 3 },
    { total: 500, warnEnter: 25, warnExit: 30, critEnter: 10, critExit: 15 },
    {
      total: 2048,
      warnEnter: 50,
      warnExit: 60,
      critEnter: 20,
      critExit: 25,
    },
    {
      total: 10240,
      warnEnter: 50,
      warnExit: 60,
      critEnter: 20,
      critExit: 25,
    },
  ];
  for (const c of cases) {
    const thresholds = computeByteThresholds(gib(c.total));
    expect(thresholds.warnEnter).toBeCloseTo(gib(c.warnEnter), 0);
    expect(thresholds.warnExit).toBeCloseTo(gib(c.warnExit), 0);
    expect(thresholds.critEnter).toBeCloseTo(gib(c.critEnter), 0);
    expect(thresholds.critExit).toBeCloseTo(gib(c.critExit), 0);
    expect(thresholds.warnEnter).toBeGreaterThan(thresholds.critExit);
    expect(thresholds.warnEnter).toBeLessThan(thresholds.warnExit);
    expect(thresholds.critEnter).toBeLessThan(thresholds.critExit);
  }
});

it('keeps byte thresholds monotonic across volume sizes', () => {
  let previous = computeByteThresholds(1 * GIB);
  for (let totalGib = 2; totalGib <= 20 * 1024; totalGib += 1) {
    const current = computeByteThresholds(totalGib * GIB);
    expect(current.warnEnter).toBeGreaterThanOrEqual(previous.warnEnter);
    expect(current.warnExit).toBeGreaterThanOrEqual(previous.warnExit);
    expect(current.critEnter).toBeGreaterThanOrEqual(previous.critEnter);
    expect(current.critExit).toBeGreaterThanOrEqual(previous.critExit);
    expect(current.warnEnter).toBeGreaterThan(current.critExit);
    expect(current.warnExit).toBeGreaterThan(current.warnEnter);
    previous = current;
  }
});

it('reports warning and critical on a 2 TB volume when only tens of GB remain', async () => {
  let freeBytes = 28 * GIB;
  const monitor = createDiskSpaceMonitor({
    autoStart: false,
    getTargets: () => [{ path: '/', role: 'workspace' }],
    stat: async () => ({ dev: 1 }),
    statfs: async () => statFsBytes(freeBytes, 2048 * GIB),
  });

  const warning = await monitor.refresh();
  expect(warning.level).toBe('warning');
  expect(warning.mounts[0]).toMatchObject({
    level: 'warning',
    warnEnterBytes: 50 * GIB,
    warnExitBytes: 60 * GIB,
    critEnterBytes: 20 * GIB,
    critExitBytes: 25 * GIB,
  });

  freeBytes = 18 * GIB;
  const critical = await monitor.refresh();
  expect(critical.level).toBe('critical');
  expect(critical.mounts[0]?.level).toBe('critical');
  monitor.dispose();
});

it('applies hysteresis boundaries at the large-volume caps', () => {
  const thresholds = computeByteThresholds(2048 * GIB);
  expect(advanceDiskMetricLevel('ok', 50 * GIB, thresholds)).toBe('ok');
  expect(advanceDiskMetricLevel('ok', 50 * GIB - 1, thresholds)).toBe(
    'warning',
  );
  expect(advanceDiskMetricLevel('warning', 20 * GIB, thresholds)).toBe(
    'warning',
  );
  expect(advanceDiskMetricLevel('warning', 20 * GIB - 1, thresholds)).toBe(
    'critical',
  );
  expect(advanceDiskMetricLevel('critical', 25 * GIB - 1, thresholds)).toBe(
    'critical',
  );
  expect(advanceDiskMetricLevel('critical', 25 * GIB, thresholds)).toBe(
    'warning',
  );
  expect(advanceDiskMetricLevel('warning', 60 * GIB, thresholds)).toBe('ok');
});
