/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackupService } from '@qwen-code/serve/backup/engine.js';

const knownSources = new Set([
  'global',
  'user-memory',
  'project-memory',
  'sessions',
  'managed',
]);

export async function previewPrune(
  service: Pick<BackupService, 'listStats'>,
  keepLast: number,
) {
  const now = Date.now();
  const { snapshots } = await service.listStats();
  const cutoff = snapshots.at(-keepLast)?.createdAt;
  const latest = new Map<string, string>();
  const kept = [];
  const candidates = [];
  // listStats orders oldest first. Walk backwards to protect all latest ties.
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const { snapshotId, logicalBytes, createdAt, sources } = snapshots[i];
    const time = Date.parse(createdAt);
    if (
      !(time > 0 && time <= now) ||
      new Date(time).toISOString() !== createdAt
    )
      throw new Error('Unexpected backup creation time');
    const managed = sources.includes('managed');
    if (
      sources.some((source) => !knownSources.has(source)) ||
      (managed && sources.length !== 1)
    )
      throw new Error('Unexpected backup sources');
    const groups =
      managed || sources.includes('sessions')
        ? sources
        : [...sources, 'ordinary'];
    let keep = cutoff === undefined || createdAt >= cutoff;
    for (const group of groups) {
      if (!latest.has(group)) latest.set(group, createdAt);
      if (latest.get(group) === createdAt) keep = true;
    }
    const row = { snapshotId, logicalBytes };
    if (keep) kept.push(row);
    else candidates.push(row);
  }
  return {
    dryRun: true,
    keepLast,
    kept,
    candidates,
    dataBlocksVerified: false,
    warning:
      'Data blocks were not checked. Logical bytes do not estimate reclaimable space or OSS billing. Candidates are not guaranteed safe to delete.',
  };
}
