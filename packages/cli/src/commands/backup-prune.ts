/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackupService } from '@qwen-code/serve/backup/engine.js';
import { BACKUP_SOURCES } from '@qwen-code/serve/backup/sources.js';
import type { BackupSource } from '@qwen-code/serve/backup/sources.js';

const MS_PER_DAY = 86_400_000;

const knownSources = new Set<string>(BACKUP_SOURCES);

export class PreviewPolicyError extends Error {}

export type PruneRetentionPolicy = {
  keepLast?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
};

function utcMonthKey(date: Date): string {
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function utcDayKey(date: Date): string {
  return `${utcMonthKey(date)}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function utcIsoWeekKey(date: Date): string {
  const isoDay = date.getUTCDay() || 7;
  const thursday = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() + 4 - isoDay,
    ),
  );
  const year = thursday.getUTCFullYear();
  const dayOfYear = (thursday.getTime() - Date.UTC(year, 0, 1)) / MS_PER_DAY;
  const week = Math.floor(dayOfYear / 7) + 1;
  return `${String(year).padStart(4, '0')}-W${String(week).padStart(2, '0')}`;
}

function isPositiveSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function createBucketTracker(limit: number, keyOf: (date: Date) => string) {
  const kept = new Map<string, number>();
  return (date: Date, time: number): boolean => {
    const key = keyOf(date);
    const latest = kept.get(key);
    if (latest !== undefined) return latest === time;
    if (kept.size >= limit) return false;
    kept.set(key, time);
    return true;
  };
}

export async function previewPrune(
  service: Pick<BackupService, 'listStats'>,
  policy: PruneRetentionPolicy,
) {
  const { keepLast, keepDaily, keepWeekly, keepMonthly } = policy;
  const counts = [keepLast, keepDaily, keepWeekly, keepMonthly];
  if (
    counts.every((count) => count === undefined) ||
    counts.some((count) => count !== undefined && !isPositiveSafeInt(count))
  ) {
    throw new Error('Unexpected retention policy');
  }
  const startedAt = Date.now();
  const { snapshots } = await service.listStats();
  const now = Date.now();
  const lastCutoff =
    keepLast === undefined
      ? undefined
      : snapshots.length <= keepLast
        ? -Infinity
        : Date.parse(snapshots[snapshots.length - keepLast].createdAt);
  const trackers: Array<(date: Date, time: number) => boolean> = [];
  if (keepDaily !== undefined)
    trackers.push(createBucketTracker(keepDaily, utcDayKey));
  if (keepWeekly !== undefined)
    trackers.push(createBucketTracker(keepWeekly, utcIsoWeekKey));
  if (keepMonthly !== undefined)
    trackers.push(createBucketTracker(keepMonthly, utcMonthKey));
  const latest = new Map<string, number>();
  const skewedIds: string[] = [];
  const kept = [];
  const candidates = [];
  // listStats orders oldest first. Walk backwards to protect all latest ties
  // and select the most recent populated UTC buckets in reverse order.
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const { snapshotId, logicalBytes, createdAt, sources } = snapshots[i];
    const time = Date.parse(createdAt);
    const date = new Date(time);
    if (!(time > 0 && time <= now) || date.toISOString() !== createdAt)
      throw new PreviewPolicyError(
        `Unexpected backup creation time (${snapshotId})`,
      );
    if (time > startedAt) skewedIds.push(snapshotId);
    const managed = sources.includes('managed' satisfies BackupSource);
    if (
      sources.some((source) => !knownSources.has(source)) ||
      (managed && sources.length !== 1)
    )
      throw new PreviewPolicyError(`Unexpected backup sources (${snapshotId})`);
    const groups =
      managed || sources.includes('sessions' satisfies BackupSource)
        ? sources
        : [...sources, 'ordinary'];
    let keep = lastCutoff !== undefined && time >= lastCutoff;
    for (const track of trackers) {
      if (track(date, time)) keep = true;
    }
    for (const group of groups) {
      if (!latest.has(group)) latest.set(group, time);
      if (latest.get(group) === time) keep = true;
    }
    const row = { snapshotId, logicalBytes };
    if (keep) kept.push(row);
    else candidates.push(row);
  }
  return {
    dryRun: true as const,
    ...(keepLast !== undefined ? { keepLast } : {}),
    ...(keepDaily !== undefined ? { keepDaily } : {}),
    ...(keepWeekly !== undefined ? { keepWeekly } : {}),
    ...(keepMonthly !== undefined ? { keepMonthly } : {}),
    kept,
    candidates,
    dataBlocksVerified: false as const,
    warning:
      'Data blocks were not checked. Logical bytes do not estimate reclaimable space or OSS billing. Candidates are not guaranteed safe to delete.' +
      (skewedIds.length > 0
        ? ` Some snapshots have timestamps after the preview started (${skewedIds.length} affected, first ${Math.min(skewedIds.length, 10)} shown: ${skewedIds.slice(0, 10).join(', ')}); verify their timestamps before relying on retention order.`
        : ''),
  };
}
