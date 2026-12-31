/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliSrcDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return listSourceFiles(fullPath);
      }
      if (
        entry.isFile() &&
        /\.(ts|tsx)$/.test(entry.name) &&
        !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
      ) {
        return [fullPath];
      }
      return [];
    }),
  );
  return files.flat();
}

describe('startup invariants', () => {
  it('flushes startup metrics only through the post-auth lifecycle', async () => {
    const sourceFiles = await listSourceFiles(cliSrcDir);
    const offenders: string[] = [];

    for (const file of sourceFiles) {
      const source = await fs.readFile(file, 'utf8');
      if (!source.includes('startupProfiler.flush(')) {
        continue;
      }
      offenders.push(path.relative(cliSrcDir, file));
    }

    expect(offenders).toEqual(['core/startupLifecycle.ts']);
  });
});
