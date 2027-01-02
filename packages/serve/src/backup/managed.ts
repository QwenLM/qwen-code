/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  validateManagedLocalH2RestoreTarget,
  validateManagedLocalState,
} from '../managed-local-state.js';
import {
  restorePortableManagedH2,
  restorePortableManagedH2Stream,
  snapshotManagedLocalH2,
  streamPortableManagedH2,
  validatePortableManagedH2,
} from '../managed-local-storage-doctor.js';
import type { BackupFile, BackupStreamFile } from './engine.js';
import type { BackupSource } from './sources.js';

export async function* exportManagedBackupStream(
  dataDirectory: string,
): AsyncIterable<BackupStreamFile> {
  for await (const file of streamPortableManagedH2(
    dataDirectory,
    validateManagedLocalState,
  )) {
    yield { ...file, path: `managed/${file.path}` };
  }
}

export function importManagedBackupStream(
  dataDirectory: string,
  files: AsyncIterable<BackupStreamFile>,
): Promise<void> {
  return restorePortableManagedH2Stream(
    dataDirectory,
    files,
    validateManagedLocalState,
    validateManagedLocalH2RestoreTarget,
  );
}

export async function exportManagedBackup(
  dataDirectory: string,
): Promise<BackupFile[]> {
  const files = await snapshotManagedLocalH2(dataDirectory);
  validateManagedLocalState(validatePortableManagedH2(files));
  return Array.from(files, ([name, data]) => ({
    source: 'managed' satisfies BackupSource,
    path: `managed/${name}`,
    data,
  }));
}

export async function importManagedBackup(
  dataDirectory: string,
  files: readonly BackupFile[],
): Promise<void> {
  const snapshot = new Map<string, Uint8Array>();
  for (const { source, path, data } of files) {
    if (
      source !== ('managed' satisfies BackupSource) ||
      !path.startsWith('managed/')
    ) {
      throw new Error('Invalid managed backup source or path');
    }
    const name = path.slice('managed/'.length);
    if (snapshot.has(name)) throw new Error('Duplicate managed backup file');
    snapshot.set(name, data);
  }
  await restorePortableManagedH2(
    dataDirectory,
    snapshot,
    validateManagedLocalState,
    validateManagedLocalH2RestoreTarget,
  );
}
