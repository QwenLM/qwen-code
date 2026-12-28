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
import { MAX_OSS_PREFIX_BYTES } from './oss.js';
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
      z.discriminatedUnion('type', [
        z.strictObject({
          ...common,
          type: z.literal('directory'),
          directory: absolute,
        }),
        z.strictObject({
          ...common,
          type: z.literal('oss'),
          bucket: z.string(),
          region: z.string(),
          // ASCII only; reserve 117 bytes for the longest CLI block suffix.
          prefix: z
            .string()
            .max(MAX_OSS_PREFIX_BYTES)
            .refine((prefix) =>
              prefix
                .split('/')
                .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)),
            ),
          credentialsFile: absolute,
        }),
      ]),
    )
    .min(1),
});

const sts = z.object({
  accessKeyId: z.string().min(1),
  accessKeySecret: z.string().min(1),
  securityToken: z.string().min(1),
});

class PrivateFileError extends Error {}

function privateFailure(message: string, error: unknown) {
  const cause =
    error instanceof PrivateFileError
      ? error
      : new Error(
          error instanceof z.ZodError || error instanceof SyntaxError
            ? 'Invalid configuration format'
            : 'Private file access failed',
        );
  return new Error(message, { cause });
}

async function readPrivate(file: string, excluded: readonly string[]) {
  if (!process.geteuid)
    throw new PrivateFileError('POSIX ownership checks required');
  const uid = process.geteuid();
  const parent = path.dirname(file);
  const parentBefore = await lstat(parent);
  for (let dir = parent; ; dir = path.dirname(dir)) {
    const info = dir === parent ? parentBefore : await lstat(dir);
    if (
      !info.isDirectory() ||
      (info.uid !== uid && info.uid !== 0) ||
      ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
    )
      throw new PrivateFileError('Unsafe private directory');
    if (dir === path.dirname(dir)) break;
  }
  const leafBefore = await lstat(file);
  if (!leafBefore.isFile() || (await realpath(file)) !== file)
    throw new PrivateFileError('Expected canonical regular file');
  for (const root of excluded) {
    const resolved = await realpath(root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return root;
      },
    );
    if (isWithinRoot(file, root) || isWithinRoot(file, resolved))
      throw new PrivateFileError('Private file overlaps protected root');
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
      leafBefore.dev !== stat.dev ||
      leafBefore.ino !== stat.ino ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 65536
    )
      throw new PrivateFileError(
        'Invalid private file identity, permissions or size',
      );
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
      targets.map((target) => {
        if (target.type !== 'directory') return undefined;
        return realpath(target.directory).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return path.resolve(target.directory);
          },
        );
      }),
    );
    const inRepository = (name: string) =>
      directories.some(
        (root) => root !== undefined && isWithinRoot(name, root),
      );
    if (inRepository(file)) throw new Error();
    return targets.map((target, index): BackupTarget => {
      const { id, name, intervalMinutes, repositoryId, keyFile } = target;
      const base = {
        id,
        name,
        intervalMinutes,
        includeSessions: target.includeSessions,
        repositoryId,
        async loadRecoveryKey() {
          try {
            if (keyFile === file || inRepository(keyFile)) throw new Error();
            const key = await readPrivate(keyFile, excluded);
            if (key.length !== 32)
              throw new PrivateFileError('Expected a 32-byte recovery key');
            return key;
          } catch (error) {
            throw privateFailure(
              'Cannot read private backup recovery key',
              error,
            );
          }
        },
      };
      if (target.type === 'directory') {
        return { ...base, type: 'directory', directory: directories[index]! };
      }
      const { bucket, region, prefix, credentialsFile } = target;
      return {
        ...base,
        type: 'oss',
        bucket,
        region,
        prefix,
        async loadCredentials() {
          try {
            if (
              credentialsFile === file ||
              credentialsFile === keyFile ||
              inRepository(credentialsFile)
            )
              throw new Error();
            const bytes = await readPrivate(credentialsFile, excluded);
            return sts.parse(JSON.parse(bytes.toString()));
          } catch (error) {
            throw privateFailure(
              'Cannot read private backup STS credentials',
              error,
            );
          }
        },
      };
    });
  } catch (error) {
    throw privateFailure(
      'Invalid or inaccessible private --backup-config file',
      error,
    );
  }
}
