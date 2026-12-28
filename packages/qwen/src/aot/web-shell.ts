/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export interface EmbeddedWebShell {
  /** Changes with the version and with the contents of any file. */
  key: string;
  /** Size of each file, by its path below the Web Shell directory. */
  files: Record<string, number>;
}

/** Creates `dir`, or closes it to others if it exists. */
function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!()) {
    throw new Error(`${dir} is not a directory of this user`);
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Writes the files that `cacheDir` does not hold yet and returns their
 * directory. Every file is renamed into place complete, so processes can do
 * this at the same time, and the next start repairs an interrupted one.
 */
export function unpackWebShell(
  { key, files }: EmbeddedWebShell,
  source: string,
  cacheDir: string,
): string {
  const dir = path.join(cacheDir, `web-shell-${key}`);
  const names = Object.keys(files);
  // Sorted, so that a directory is checked before the ones inside it.
  for (const parent of [...new Set(names.map(path.dirname))].sort()) {
    ensurePrivateDirectory(path.join(dir, parent));
  }

  for (const [name, size] of Object.entries(files)) {
    const file = path.join(dir, name);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing?.isFile() && existing.size === size) continue;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, readFileSync(path.join(source, name)), {
        mode: 0o600,
        flag: 'wx',
      });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
  return dir;
}
