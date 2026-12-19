/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const AUTO_MEMORY_ARCHIVE_DIRNAME = 'archive';

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(comparable(root), comparable(candidate));
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function comparable(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export interface TrustedMemoryAccessOptions {
  /**
   * Read/scan paths follow a symlinked memory ROOT: it is the user's own
   * layout (e.g. `~/.qwen/memories` linked into a synced dotfiles dir), which
   * the pre-trust scans followed. Migration and write-commit callers omit
   * this and keep the strict rejection. Within-root entries stay
   * symlink-screened either way.
   */
  followRootSymlink?: boolean;
  /**
   * Called once per subdirectory whose readdir fails with EACCES. Without
   * this hook the walk skips an unreadable directory silently, so callers
   * would report a partial scan as complete. ENOENT (entry unlinked
   * mid-walk) stays silent.
   */
  onUnreadableDir?: (relativeDir: string) => void;
  /**
   * Called once per readable directory entered during the walk (root and
   * non-archive subdirectories) with its resolved absolute path.
   */
  onVisitedDir?: (resolvedDirPath: string) => void;
  /**
   * Called when the walk observes a transient ENOENT/EACCES error or an
   * out-of-root entry so listing caches know not to persist a partial result.
   */
  onTransientError?: () => void;
}

export async function resolveTrustedMemoryRoot(
  root: string,
  trustedAnchor: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<string | undefined> {
  const stats = await fs.lstat(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats) return undefined;
  if (options.followRootSymlink && stats.isSymbolicLink()) {
    const target = await fs.stat(root).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!target?.isDirectory()) {
      throw new Error(
        `Refusing symlinked memory root or non-directory: ${root}`,
      );
    }
    return fs.realpath(root);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Refusing symlinked memory root or non-directory: ${root}`);
  }

  const relative = path.relative(trustedAnchor, root);
  if (!isWithin(path.resolve(trustedAnchor), path.resolve(root))) {
    throw new Error(`Memory root is outside its trusted anchor: ${root}`);
  }
  const resolvedAnchor = await fs.realpath(trustedAnchor);
  const resolved = await fs.realpath(root);
  const [scopeDirectory] = relative.split(path.sep);
  const resolvedScope = await fs.realpath(
    path.join(resolvedAnchor, scopeDirectory),
  );
  if (
    !isWithin(resolvedAnchor, resolvedScope) ||
    !isWithin(resolvedScope, resolved)
  ) {
    throw new Error(
      `Memory root resolves outside its trusted boundary: ${root}`,
    );
  }
  return resolved;
}

export interface TrustedMemoryFile {
  relativePath: string;
  resolvedPath: string;
}

export async function listTrustedMemoryMarkdownFiles(
  root: string,
  trustedAnchor: string,
  excludedFilename: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<TrustedMemoryFile[]> {
  const resolvedRoot = await resolveTrustedMemoryRoot(
    root,
    trustedAnchor,
    options,
  );
  if (!resolvedRoot) return [];
  const files: TrustedMemoryFile[] = [];

  const visit = async (
    directory: string,
    relativeDir: string,
  ): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    options.onVisitedDir?.(
      relativeDir === '' ? resolvedRoot : path.join(resolvedRoot, relativeDir),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (
        relativeDir === '' &&
        entry.isDirectory() &&
        entry.name.toLowerCase() === AUTO_MEMORY_ARCHIVE_DIRNAME
      ) {
        continue;
      }
      const relativePath = relativeDir
        ? path.join(relativeDir, entry.name)
        : entry.name;
      const absolutePath = path.join(directory, entry.name);
      try {
        if (entry.isDirectory()) {
          await visit(absolutePath, relativePath);
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.md') &&
          entry.name !== excludedFilename
        ) {
          const resolvedPath = await fs.realpath(absolutePath);
          if (isWithin(resolvedRoot, resolvedPath)) {
            files.push({
              relativePath:
                path.sep === '\\'
                  ? relativePath.replaceAll('\\', '/')
                  : relativePath,
              resolvedPath,
            });
          } else {
            options.onTransientError?.();
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES') throw error;
        options.onTransientError?.();
        // A subdirectory this process cannot read leaves the walk silently
        // partial; surface it so scan callers can mark the scope incomplete.
        // File-entry EACCES (a realpath race) stays quiet — the per-file
        // read failure counter covers those.
        if (code === 'EACCES' && entry.isDirectory()) {
          options.onUnreadableDir?.(relativePath);
        }
      }
    }
  };

  await visit(root, '');
  return files.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
}

export async function resolveTrustedMemoryFile(
  root: string,
  trustedAnchor: string,
  relativePath: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<string | undefined> {
  const resolvedRoot = await resolveTrustedMemoryRoot(
    root,
    trustedAnchor,
    options,
  );
  if (!resolvedRoot) return undefined;
  const candidate = path.join(root, relativePath);
  const stats = await fs.lstat(candidate).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats?.isFile() || stats.isSymbolicLink()) return undefined;
  const resolved = await fs.realpath(candidate);
  return isWithin(resolvedRoot, resolved) ? resolved : undefined;
}
