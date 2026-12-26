/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  lstat,
  mkdtemp,
  readFile,
  rm,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PathMutexRegistry } from './path-mutex-registry.js';
import { createWorkspaceFileSystemFactory } from './workspace-file-system.js';

async function importedFile() {
  const root = await mkdtemp(join(tmpdir(), 'qwen-conditional-delete-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pathLocks = new PathMutexRegistry();
  const fs = createWorkspaceFileSystemFactory({
    boundWorkspaces: [root],
    trusted: true,
    pathLocks,
    emit: () => undefined,
  }).forRequest({ route: 'TEST /rollback' });
  const target = await fs.resolve('keep.txt', 'write');
  const { hash } = await fs.writeBytesAtomic(target, Buffer.from('imported'));
  const { dev, ino, ctimeNs } = await lstat(target, { bigint: true });
  const expected = {
    dev: String(dev),
    ino: String(ino),
    ctime: String(ctimeNs),
    digest: hash.slice('sha256:'.length),
  };
  return { fs, target, expected, pathLocks };
}

describe('conditional workspace file deletion', () => {
  it.each(['replacement', 'in-place edit'])(
    'preserves a queued %s while rollback waits for the path lock',
    async (saveMode) => {
      const { fs, target, expected, pathLocks } = await importedFile();
      const { deletion } = await pathLocks.runExclusive(target, async () => {
        const lock = vi.spyOn(pathLocks, 'runExclusive');
        const deletion = fs.deleteFileIfUnchanged!(target, expected);
        await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
        if (saveMode === 'replacement') {
          await writeFile(target + '.tmp', 'modified');
          await rename(target + '.tmp', target);
        } else {
          await writeFile(target, 'modified');
        }
        return { deletion };
      });
      await expect(deletion).rejects.toMatchObject({
        kind: 'hash_mismatch',
        status: 409,
      });
      expect(await readFile(target, 'utf8')).toBe('modified');
    },
  );

  it('preserves different bytes even if the timestamp matches', async () => {
    const { fs, target, expected } = await importedFile();
    await writeFile(target, 'modified');
    expected.ctime = String((await lstat(target, { bigint: true })).ctimeNs);
    await expect(
      fs.deleteFileIfUnchanged!(target, expected),
    ).rejects.toMatchObject({
      kind: 'hash_mismatch',
    });
    expect(await readFile(target, 'utf8')).toBe('modified');
  });

  it('reports a missing target separately from a changed one', async () => {
    const { fs, target, expected } = await importedFile();
    await unlink(target);
    await expect(
      fs.deleteFileIfUnchanged!(target, expected),
    ).rejects.toMatchObject({
      kind: 'path_not_found',
      status: 404,
    });
  });

  it('deletes an unchanged file', async () => {
    const { fs, target, expected } = await importedFile();
    await expect(fs.deleteFileIfUnchanged!(target, expected)).resolves.toBe(
      target,
    );
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
