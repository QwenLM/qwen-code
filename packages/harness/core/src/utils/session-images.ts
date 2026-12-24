/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const SESSION_IMAGE_REFERENCE_PREFIX = 'session-image:';

function isWithinDirectory(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return (
    Boolean(relative) &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

/**
 * Resolves a session-relative image path to an existing file. Check directory
 * containment before and after following symlinks to reject paths that escape
 * the session image directory. The caller verifies the image format.
 */
export async function resolveSessionImagePath(
  directory: string,
  sourcePath: string,
): Promise<string | undefined> {
  if (sourcePath.includes(':') || path.isAbsolute(sourcePath) || path.win32.isAbsolute(sourcePath)) {
    return undefined;
  }
  const candidate = path.resolve(directory, sourcePath);
  if (!isWithinDirectory(directory, candidate)) return undefined;
  try {
    const root = await realpath(directory);
    const file = await realpath(candidate);
    if (isWithinDirectory(root, file) && (await stat(file)).isFile()) return file;
  } catch {
    return undefined;
  }
  return undefined;
}
