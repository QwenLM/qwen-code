/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackupService } from '@qwen-code/serve/backup/engine.js';
import { loadOwnerBackupTargets } from '@qwen-code/serve/backup/owner-config.js';
import { isValidBackupInterval } from '@qwen-code/serve/backup/scheduler.js';
import { openBackupTarget } from '@qwen-code/serve/backup/targets.js';

export type BackupStatus =
  | 'empty'
  | 'available'
  | 'incomplete'
  | 'unavailable'
  | 'stale'
  | 'fresh';

export type BackupStatusResult =
  | { status: 'unavailable' }
  | { status: 'empty'; snapshotCount: 0 }
  | {
      status: Exclude<BackupStatus, 'empty' | 'unavailable'>;
      intervalMinutes?: number;
      snapshotCount: number;
      latest: {
        snapshotId: string;
        createdAt: string;
        ageSeconds: number | null;
      };
    };

const healthyStatuses: Record<BackupStatus, boolean> = {
  available: true,
  fresh: true,
  empty: false,
  incomplete: false,
  stale: false,
  unavailable: false,
};

export function isHealthyBackupStatus(status: BackupStatus): boolean {
  return healthyStatuses[status];
}

export async function backupStatus(
  service: BackupService,
  intervalMinutes?: number,
): Promise<Exclude<BackupStatusResult, { status: 'unavailable' }>> {
  let incomplete = false;
  const snapshots = await service.list(() => {
    incomplete = true;
  });
  const snapshotCount = snapshots.length;
  if (!snapshotCount) return { status: 'empty', snapshotCount: 0 };
  const { snapshotId, createdAt } = snapshots.reduce((latest, item) =>
    Date.parse(item.createdAt) > Date.parse(latest.createdAt) ? item : latest,
  );
  const age = Date.now() - Date.parse(createdAt);
  const ageSeconds = age >= 0 ? Math.floor(age / 1000) : null;
  let status: Exclude<BackupStatus, 'empty' | 'unavailable'> = 'available';
  if (incomplete || ageSeconds === null) status = 'incomplete';
  else if (intervalMinutes !== undefined)
    status = age > intervalMinutes * 60_000 ? 'stale' : 'fresh';
  return {
    status,
    intervalMinutes,
    snapshotCount,
    latest: { snapshotId, createdAt, ageSeconds },
  };
}

export async function configuredStatus(
  file: string,
  protectedRoots: string[],
): Promise<BackupStatusResult[]> {
  const targets = await loadOwnerBackupTargets(file, protectedRoots);
  const results: BackupStatusResult[] = [];
  for (const target of targets) {
    const { intervalMinutes } = target;
    try {
      if (!isValidBackupInterval(intervalMinutes)) throw new Error();
      const service = await openBackupTarget(target, protectedRoots);
      results.push(await backupStatus(service, intervalMinutes));
    } catch {
      results.push({ status: 'unavailable' });
    }
  }
  return results;
}
