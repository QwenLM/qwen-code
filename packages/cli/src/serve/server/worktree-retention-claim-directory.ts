/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

export class RetentionClaimDirectoryChangedError extends Error {}

export class RetentionClaimDirectory {
  private constructor(
    private readonly handle: fs.FileHandle,
    readonly path: string,
    private readonly dev: number,
    private readonly ino: number,
  ) {}

  static async open(directoryPath: string): Promise<RetentionClaimDirectory> {
    const handle = await fs.open(
      directoryPath,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const identity = await handle.stat();
      if (
        !identity.isDirectory() ||
        (await fs.realpath(directoryPath)) !== path.resolve(directoryPath)
      ) {
        throw new Error('retention claim directory escapes the gitdir');
      }
      return new RetentionClaimDirectory(
        handle,
        path.resolve(directoryPath),
        identity.dev,
        identity.ino,
      );
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw new RetentionClaimDirectoryChangedError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }

  private descriptorPath(): string | undefined {
    // Descriptor-relative traversal is Linux-only. On darwin/BSD the fdesc
    // mount resolves just the numeric fd entry at its root and binds the
    // resulting vnode to an error, so `/dev/fd/<fd>/<name>` is unopenable even
    // though opening `/dev/fd/<fd>` alone succeeds. Those platforms take the
    // path-based fallback, where `assertIntact()` still fences identity.
    if (process.platform === 'linux') return `/proc/self/fd/${this.handle.fd}`;
    return undefined;
  }

  file(filePath: string): string {
    if (path.dirname(filePath) !== this.path) {
      throw new Error('retention claim filename is outside its directory');
    }
    const directory = this.descriptorPath();
    return directory === undefined
      ? path.join(this.path, path.basename(filePath))
      : path.join(directory, path.basename(filePath));
  }

  async entries(): Promise<string[]> {
    const directory = await fs.opendir(this.descriptorPath() ?? this.path);
    const names: string[] = [];
    try {
      for await (const entry of directory) {
        names.push(String(entry.name));
      }
    } finally {
      await directory.close().catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_DIR_CLOSED') {
          throw error;
        }
      });
    }
    return names;
  }

  async assertIntact(): Promise<void> {
    const current = await fs.lstat(this.path);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== this.dev ||
      current.ino !== this.ino
    ) {
      throw new Error('retention claim directory identity changed');
    }
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}
