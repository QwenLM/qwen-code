/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import { OssBackupStorage } from './oss.js';
import { BackupScheduler, type BackupJob } from './scheduler.js';
import { isGlobalContextBackupPath, streamBackupFiles } from './sources.js';

export type BackupTarget = Pick<
  BackupJob,
  'id' | 'name' | 'intervalMinutes'
> & {
  repositoryId: string;
  includeSessions?: boolean;
  loadRecoveryKey(): Promise<Uint8Array>;
} & (
    | { type: 'directory'; directory: string }
    | {
        type: 'oss';
        bucket: string;
        region: string;
        prefix: string;
        loadCredentials(): Promise<
          ConstructorParameters<typeof OssBackupStorage>[0]['credentials']
        >;
      }
  );

interface BackupRoots {
  qwenHome: string;
  runtimeRoot: string;
  managedRoot?: string;
  sessionRoot?: string;
  memoryRoot?: string;
  conversationsRoot?: string;
  openaiLogRoots?: readonly string[];
}

export function protectedBackupRoots(roots: BackupRoots): string[] {
  const { openaiLogRoots, ...directories } = roots;
  const paths = new Set(openaiLogRoots);
  for (const root of Object.values(directories)) {
    if (root) paths.add(root);
  }
  paths.add(join(roots.memoryRoot ?? roots.runtimeRoot, 'memories'));
  return [...paths];
}

export function createBackupScheduler(
  targets: readonly BackupTarget[],
  roots: BackupRoots,
  onWarning?: ConstructorParameters<typeof BackupScheduler>[1],
  contextFileName?: string | string[],
) {
  const names = [contextFileName].flat().flatMap((name) => {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) return [];
    if (!isGlobalContextBackupPath(trimmed)) {
      throw new Error('Unsupported context.fileName for --backup-config');
    }
    return [trimmed];
  });
  const { qwenHome, runtimeRoot } = roots;
  const protectedRoots = protectedBackupRoots(roots);
  return new BackupScheduler(
    targets.map((input) => {
      const target = { ...input };
      const { id, name, type, intervalMinutes, repositoryId } = target;
      return {
        id,
        name,
        type,
        intervalMinutes,
        async run(signal: AbortSignal) {
          const storage =
            target.type === 'directory'
              ? await DirectoryBackupStorage.open({
                  directory: target.directory,
                  repositoryId,
                  protectedRoots,
                })
              : new OssBackupStorage(
                  {
                    bucket: target.bucket,
                    region: target.region,
                    prefix: target.prefix,
                    repositoryId,
                    credentials: await target.loadCredentials(),
                  },
                  (url, init) =>
                    fetch(url, {
                      ...init,
                      signal: init?.signal
                        ? AbortSignal.any([signal, init.signal])
                        : signal,
                    }),
                );
          const service = await BackupService.open(
            storage,
            repositoryId,
            await target.loadRecoveryKey(),
          );
          await service.createStream(
            streamBackupFiles({
              qwenHome,
              runtimeRoot,
              contextFileNames: names.length ? names : undefined,
              sessionRoot: roots.sessionRoot,
              memoryRoot: roots.memoryRoot,
              includeSessions: target.includeSessions,
            }),
            {
              protectAgainstLoss: true,
              signal,
              includeSessions: target.includeSessions,
            },
          );
        },
      };
    }),
    onWarning,
  );
}
