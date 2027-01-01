/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Where the child has saved the session. The child can remove a file or a
 * directory meanwhile, so try the whole of what needs the files again.
 */
export async function sessionFiles(
  { home, runtimeDir }: { home: string; runtimeDir: string },
  sessionId: string,
): Promise<string[]> {
  const files: string[] = [];
  for (const dir of [home, runtimeDir]) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (path.basename(file) === `${sessionId}.jsonl`) {
        files.push(path.join(dir, file));
      }
    }
  }
  return files;
}
