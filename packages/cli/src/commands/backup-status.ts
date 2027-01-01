/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DirectoryBackupStorage } from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { OssBackupStorage } from '@qwen-code/serve/backup/oss.js';
import { loadOwnerBackupTargets } from '@qwen-code/serve/backup/owner-config.js';

export async function backupStatus(
  service: BackupService,
  intervalMinutes?: number,
) {
  let incomplete = false;
  const snapshots = await service.list(() => {
    incomplete = true;
  });
  const snapshotCount = snapshots.length;
  if (!snapshotCount) return { status: 'empty', snapshotCount };
  const { snapshotId, createdAt } = snapshots.reduce((latest, item) =>
    Date.parse(item.createdAt) > Date.parse(latest.createdAt) ? item : latest,
  );
  const age = Date.now() - Date.parse(createdAt);
  const ageSeconds = age >= 0 ? Math.floor(age / 1000) : null;
  let status = 'available';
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

export async function configuredStatus(file: string, protectedRoots: string[]) {
  const targets = await loadOwnerBackupTargets(file, protectedRoots);
  const results = [];
  for (const target of targets) {
    const { intervalMinutes, repositoryId } = target;
    try {
      if (
        !Number.isInteger(intervalMinutes) ||
        intervalMinutes < 1 ||
        intervalMinutes * 60_000 > 0x7fffffff
      )
        throw new Error();
      const storage =
        target.type === 'directory'
          ? await DirectoryBackupStorage.open({
              directory: target.directory,
              repositoryId,
              protectedRoots,
            })
          : new OssBackupStorage({
              bucket: target.bucket,
              region: target.region,
              prefix: target.prefix,
              repositoryId,
              credentials: await target.loadCredentials(),
            });
      const key = await target.loadRecoveryKey();
      const service = await BackupService.open(
        storage,
        repositoryId,
        key,
      ).finally(() => key.fill(0));
      results.push(await backupStatus(service, intervalMinutes));
    } catch {
      results.push({ status: 'unavailable' });
    }
  }
  return results;
}
