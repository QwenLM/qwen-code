import { validateManagedLocalState } from '../managed-local-state.js';
import {
  restorePortableManagedH2,
  restorePortableManagedH2Stream,
  snapshotManagedLocalH2,
  streamPortableManagedH2,
  validatePortableManagedH2,
} from '../managed-local-storage-doctor.js';
import type { BackupStreamFile } from './engine.js';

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
  );
}

interface ManagedFile {
  source: string;
  path: string;
  data: Uint8Array;
}

export async function exportManagedBackup(
  dataDirectory: string,
): Promise<ManagedFile[]> {
  const files = await snapshotManagedLocalH2(dataDirectory);
  validateManagedLocalState(validatePortableManagedH2(files));
  return Array.from(files, ([name, data]) => ({
    source: 'managed',
    path: `managed/${name}`,
    data,
  }));
}

export async function importManagedBackup(
  dataDirectory: string,
  files: readonly ManagedFile[],
): Promise<void> {
  if (files.length !== 4) throw new Error('Expected four managed backup files');
  const snapshot = new Map<string, Uint8Array>();
  for (const { source, path, data } of files) {
    if (source !== 'managed' || !path.startsWith('managed/')) {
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
  );
}
