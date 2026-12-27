/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { lstatSync, realpathSync, statSync, type Stats } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { isNodeError } from './errors.js';

export class FileWriteContentChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileWriteContentChangedError';
  }
}

export class FileWriteTargetChangedError extends Error {
  constructor() {
    super('File target changed before writing. Read it again before retrying.');
  }
}

/** Resolve existing parents without creating a new path or following a new link later. */
export function resolveFileWritePath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    // Dangling links must not silently become ordinary new-file targets.
    try {
      if (lstatSync(filePath).isSymbolicLink())
        throw new FileWriteTargetChangedError();
    } catch (e) {
      if (!isNodeError(e) || e.code !== 'ENOENT') throw e;
    }
    const parent = dirname(filePath);
    if (parent === filePath) throw error;
    return resolve(resolveFileWritePath(parent), basename(filePath));
  }
}

/** Keep delete and restore in the original checkout, with no redirected parents. */
export function resolveFileDeletionPath(cwd: string, filePath: string): string {
  const absolutePath = resolve(cwd, filePath);
  const checkoutPath = relative(cwd, absolutePath);
  if (
    !checkoutPath ||
    checkoutPath === '..' ||
    checkoutPath.startsWith(`..${sep}`) ||
    isAbsolute(checkoutPath)
  ) {
    throw new Error('The file must be inside the current checkout.');
  }
  const ioPath = resolve(
    realpathSync(dirname(absolutePath)),
    basename(absolutePath),
  );
  if (ioPath !== resolve(realpathSync(cwd), checkoutPath)) {
    throw new Error('The file parent is redirected through a symbolic link.');
  }
  return ioPath;
}

export function isSameRegularFileVersion(
  original: Stats,
  current: Stats,
): boolean {
  return (
    current.isFile() &&
    current.dev === original.dev &&
    current.ino === original.ino &&
    current.mode === original.mode &&
    current.size === original.size &&
    current.mtimeMs === original.mtimeMs &&
    current.ctimeMs === original.ctimeMs
  );
}

export function pinFileWriteTarget(filePath: string, expectedPath: string) {
  const ioPath = resolveFileWritePath(filePath);
  if (ioPath !== expectedPath) throw new FileWriteTargetChangedError();
  const readStats = () => {
    try {
      return statSync(ioPath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const original = readStats();
  return {
    ioPath,
    recheckBeforeWrite() {
      if (resolveFileWritePath(filePath) !== ioPath)
        throw new FileWriteTargetChangedError();
      const current = readStats();
      if (current?.dev !== original?.dev || current?.ino !== original?.ino)
        throw new FileWriteTargetChangedError();
      return current;
    },
  };
}

const writes = new Map<string, Promise<void>>();
/** Per-process path queue, independent of session-owned read records. */
export async function withFileWriteLock<T>(
  filePath: string,
  signal: AbortSignal | undefined,
  write: () => Promise<T>,
): Promise<T> {
  const key = resolve(filePath);
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => {
    release = done;
  });
  writes.set(key, current);
  await previous;
  try {
    signal?.throwIfAborted();
    return await write();
  } finally {
    release();
    if (writes.get(key) === current) writes.delete(key);
  }
}
