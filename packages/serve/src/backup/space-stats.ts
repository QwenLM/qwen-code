/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SnapshotInfo } from './engine.js';

export function spaceStats(
  rows: Array<SnapshotInfo & { logicalBytes: number }>,
) {
  rows.sort((a, b) => {
    const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (byTime) return byTime;
    return a.snapshotId < b.snapshotId
      ? -1
      : a.snapshotId > b.snapshotId
        ? 1
        : 0;
  });
  let totalLogicalBytes = 0;
  const snapshots = rows.map((row, index) => {
    totalLogicalBytes += row.logicalBytes;
    if (!Number.isSafeInteger(totalLogicalBytes))
      throw new Error('Logical backup bytes exceed safe integer range');
    return {
      ...row,
      growthBytes: index
        ? row.logicalBytes - rows[index - 1].logicalBytes
        : null,
    };
  });
  return {
    snapshotCount: snapshots.length,
    totalLogicalBytes,
    dataBlocksVerified: false,
    snapshots,
  };
}
