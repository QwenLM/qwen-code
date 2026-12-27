/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasFilterAttributes } from './git-safe-exec.js';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
describe.runIf(process.platform === 'linux')('hasFilterAttributes', () => {
  it('allows -filter but keeps bare, set and explicit unset assignments unsafe', async () => {
    const repo = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'qwen-filter-attr-')),
    );
    try {
      git(repo, 'init', '-q');
      await fs.writeFile(path.join(repo, 'a.bin'), 'x');
      await fs.writeFile(path.join(repo, '.gitattributes'), '*.bin -filter\n');
      expect(await hasFilterAttributes(repo, ['a.bin'])).toBe(false);
      git(repo, 'config', 'filter.unset.clean', 'true');
      for (const assignment of ['filter', 'filter=set', 'filter=unset']) {
        await fs.writeFile(
          path.join(repo, '.gitattributes'),
          `*.bin ${assignment}\n`,
        );
        expect(await hasFilterAttributes(repo, ['a.bin'])).toBe(true);
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});
