/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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
  it('uses the scrubbed environment for unset driver lookup', async () => {
    const scratch = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'qwen-filter-env-')),
    );
    const repo = path.join(scratch, 'repo');
    const other = path.join(scratch, 'other');
    try {
      await fs.mkdir(repo);
      await fs.mkdir(other);
      git(repo, 'init', '-q');
      git(other, 'init', '-q');
      await fs.writeFile(
        path.join(repo, '.gitattributes'),
        '*.bin filter=unset\n',
      );
      git(repo, 'config', 'filter.unset.clean', 'true');
      vi.stubEnv('GIT_DIR', path.join(other, '.git'));
      expect(await hasFilterAttributes(repo, ['a.bin'])).toBe(true);
      vi.unstubAllEnvs();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });
});
