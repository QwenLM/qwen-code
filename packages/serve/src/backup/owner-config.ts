/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { openNoFollowRegularFileForRead } from '../no-follow-open.js';
import type { BackupTarget } from './targets.js';

const absolute = z
  .string()
  .refine(
    (file) =>
      path.isAbsolute(file) &&
      path.resolve(file) === file &&
      !file.includes('\0'),
  );
const common = {
  id: z.string(),
  name: z.string(),
  intervalMinutes: z.number(),
  includeSessions: z.boolean().optional(),
  repositoryId: z.string().regex(/^[a-f0-9]{32}$/),
  keyFile: absolute,
};
const config = z.strictObject({
  targets: z
    .array(
      z.strictObject({
        ...common,
        type: z.literal('directory'),
        directory: absolute,
      }),
    )
    .min(1),
});

async function readPrivate(file: string, excluded: readonly string[]) {
  if (!process.geteuid) throw new Error();
  const parentBefore = await lstat(path.dirname(file));
  if (!parentBefore.isDirectory() || (await realpath(file)) !== file)
    throw new Error();
  for (const root of excluded) {
    const resolved = await realpath(root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return root;
      },
    );
    if (isWithinRoot(file, root) || isWithinRoot(file, resolved))
      throw new Error();
  }
  const opened = await openNoFollowRegularFileForRead(file);
  if (!opened.ok) throw new Error();
  const { handle, stat } = opened;
  try {
    const [parentAfter, leafAfter, resolved] = await Promise.all([
      lstat(path.dirname(file)),
      lstat(file),
      realpath(file),
    ]);
    if (
      parentAfter.dev !== parentBefore.dev ||
      parentAfter.ino !== parentBefore.ino ||
      resolved !== file ||
      !leafAfter.isFile() ||
      leafAfter.dev !== stat.dev ||
      leafAfter.ino !== stat.ino ||
      stat.uid !== process.geteuid() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 65536
    )
      throw new Error();
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data);
    if (
      bytesRead !== stat.size ||
      (await handle.stat()).ctimeMs !== stat.ctimeMs
    )
      throw new Error();
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function loadOwnerBackupTargets(
  file: string,
  excluded: readonly string[],
): Promise<BackupTarget[]> {
  try {
    const data = await readPrivate(absolute.parse(file), excluded);
    const { targets } = config.parse(JSON.parse(data.toString()));
    // Resolve aliases so a symlinked target spelling cannot hide a private file
    // stored inside that repository.
    const directories = await Promise.all(
      targets.map((target) =>
        realpath(target.directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return path.resolve(target.directory);
        }),
      ),
    );
    const inRepository = (name: string) =>
      directories.some((root) => isWithinRoot(name, root));
    if (inRepository(file)) throw new Error();
    return targets.map((target, index): BackupTarget => {
      const { id, name, intervalMinutes, repositoryId, keyFile } = target;
      return {
        type: target.type,
        directory: directories[index]!,
        id,
        name,
        intervalMinutes,
        includeSessions: target.includeSessions,
        repositoryId,
        async loadRecoveryKey() {
          try {
            if (keyFile === file || inRepository(keyFile)) throw new Error();
            const key = await readPrivate(keyFile, excluded);
            if (key.length !== 32) throw new Error();
            return key;
          } catch {
            throw new Error('Cannot read private backup recovery key');
          }
        },
      };
    });
  } catch {
    throw new Error('Invalid or inaccessible private --backup-config file');
  }
}
