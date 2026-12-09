/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export async function copyExtension(
  source: string,
  destination: string,
  options: {
    skipSymlinks?: boolean;
    excludeRootGitDirectory?: boolean;
    filter?: (relativePath: string) => boolean;
  } = {},
): Promise<void> {
  const copySource = options.skipSymlinks
    ? await fs.promises.realpath(source)
    : source;
  await fs.promises.cp(copySource, destination, {
    recursive: true,
    dereference: !options.skipSymlinks,
    filter: async (src: string) => {
      try {
        const relativePath = path.relative(copySource, src);
        if (
          (options.excludeRootGitDirectory && relativePath === '.git') ||
          options.filter?.(relativePath) === false
        ) {
          return false;
        }
        const stats = options.skipSymlinks
          ? await fs.promises.lstat(src)
          : await fs.promises.stat(src);
        if (options.skipSymlinks && stats.isSymbolicLink()) return false;
        // Only copy regular files and directories
        // Skip sockets, FIFOs, block devices, and character devices
        return stats.isFile() || stats.isDirectory();
      } catch {
        // If we can't stat the file, skip it
        return false;
      }
    },
  });
}
