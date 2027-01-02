/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackupSource } from './sources.js';

interface Snapshot {
  createdAt: string;
  files: ReadonlyArray<{ source: string; size: number }>;
}

// Each scheduled run reopens storage. Only immutable, authenticated manifest
// identities are reusable; always read the winning baseline again.
const MAX_REPOSITORIES = 16;
const MAX_INDEXED_SNAPSHOTS = 65536;
const indexes = new Map<string, Map<string, number | null>>();

function ordinary(snapshot: Snapshot) {
  return !snapshot.files.some(
    ({ source }) => source === ('managed' satisfies BackupSource),
  );
}

function totals(snapshot: Snapshot, includeSessions: boolean) {
  let count = 0;
  let bytes = 0;
  for (const file of snapshot.files) {
    if (!includeSessions && file.source === ('sessions' satisfies BackupSource))
      continue;
    count++;
    bytes += file.size;
  }
  return { count, bytes };
}

function compare(
  current: Snapshot,
  previous: Snapshot,
  includeSessions?: boolean,
) {
  const core = totals(current, false);
  const priorCore = totals(previous, false);
  const present = new Set(current.files.map((file) => file.source));
  if (
    previous.files.some(
      ({ source }) =>
        source !== ('sessions' satisfies BackupSource) && !present.has(source),
    )
  )
    throw new Error('Possible backup source loss');
  const pairs = [[core, priorCore]];
  // A scheduled opt-in distinguishes lost sessions from an intentional opt-out.
  if (
    includeSessions &&
    core.count === current.files.length &&
    priorCore.count < previous.files.length
  )
    throw new Error('Possible backup source loss');
  if (
    core.count < current.files.length &&
    priorCore.count < previous.files.length
  ) {
    pairs.push([totals(current, true), totals(previous, true)]);
  }
  for (const [next, prior] of pairs) {
    if (next.count * 2 < prior.count || next.bytes * 10 < prior.bytes * 3) {
      throw new Error('Possible backup source loss');
    }
  }
}

export async function checkBackupHealth(
  headerHash: string,
  current: Snapshot,
  ids: AsyncIterable<string>,
  read: (id: string) => Promise<Snapshot>,
  includeSessions?: boolean,
) {
  if (!ordinary(current)) throw new Error('Expected ordinary backup sources');
  const index = indexes.get(headerHash) ?? new Map<string, number | null>();
  indexes.delete(headerHash);
  indexes.set(headerHash, index);
  if (indexes.size > MAX_REPOSITORIES)
    indexes.delete(indexes.keys().next().value!);

  let latest = -Infinity;
  const winners: string[] = [];
  for await (const id of ids) {
    let time = index.get(id);
    if (time === undefined) {
      const snapshot = await read(id);
      time = ordinary(snapshot) ? Date.parse(snapshot.createdAt) : null;
      // Keep the cached prefix stable instead of evicting it on every scan.
      if (index.size < MAX_INDEXED_SNAPSHOTS) index.set(id, time);
    }
    if (time === null || time < latest) continue;
    if (time > latest) winners.length = 0;
    latest = time;
    winners.push(id);
  }
  // Millisecond timestamps can tie; a random snapshot ID cannot order them.
  for (const id of winners) {
    const baseline = await read(id);
    if (!ordinary(baseline) || Date.parse(baseline.createdAt) !== latest) {
      throw new Error('Backup baseline changed');
    }
    compare(current, baseline, includeSessions);
  }
}
