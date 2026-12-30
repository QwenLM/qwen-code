/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { spaceStats } from './space-stats.js';

function row(snapshotId: string, logicalBytes: number, day = 1) {
  return {
    snapshotId,
    logicalBytes,
    createdAt: `2026-01-0${day}T00:00:00.000Z`,
    fileCount: 1,
    sources: ['global'],
  };
}

it('compares chronological neighbors, breaking ties by ID', () => {
  const a = row('a', 1, 2);
  const b = row('b', 2);
  const c = row('c', 5);
  expect(spaceStats([a, c, b])).toEqual({
    snapshotCount: 3,
    totalLogicalBytes: 8,
    dataBlocksVerified: false,
    snapshots: [
      { ...b, growthBytes: null },
      { ...c, growthBytes: 3 },
      { ...a, growthBytes: -4 },
    ],
  });
});

it('never rounds an unsafe total', () => {
  const max = row('a', Number.MAX_SAFE_INTEGER);
  expect(spaceStats([max]).totalLogicalBytes).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => spaceStats([max, row('b', 1)])).toThrow('safe integer');
});
