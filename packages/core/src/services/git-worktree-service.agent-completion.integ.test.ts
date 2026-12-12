/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { GitWorktreeService, worktreeHasWork } from './gitWorktreeService.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
}

function initRepo(repo: string) {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
}

function status(cwd: string) {
  return git(
    cwd,
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignored=matching',
    '-z',
  );
}

describe('GitWorktreeService.hasAgentWorktreeChanges', () => {
  let root: string;
  let repo: string;
  let service: GitWorktreeService;

  beforeEach(async () => {
    root = await createTmpDir({
      repo: {
        '.gitignore': '*.csv\n**/dist/**\n/pkg/docs/\n',
        src: { coverage: { 'source.ts': 'export {};\n' } },
      },
      sub: { '.gitignore': '*.csv\n' },
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    repo = path.join(root, 'repo');
    initRepo(repo);
    service = new GitWorktreeService(repo, { worktreeRoot: 'docs' });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  async function createWorktree() {
    const result = await service.createUserWorktree('completion', 'main');
    expect(result).toMatchObject({ success: true });
    return result.worktree!.path;
  }

  it.each(['empty', 'uninitialized', 'initialized'])(
    'checks a submodule with clean outer status (%s)',
    async (state) => {
      const sub = path.join(root, 'sub');
      initRepo(sub);
      const local = ['-c', 'protocol.file.allow=always', 'submodule'];
      git(repo, ...local, 'add', '-q', sub, 'lib');
      git(repo, 'commit', '-qm', 'add submodule');
      const wt = await createWorktree();
      if (state === 'initialized') {
        git(wt, ...local, 'update', '--init', '-q', 'lib');
      } else {
        expect(await fs.readdir(path.join(wt, 'lib'))).toEqual([]);
      }
      if (state !== 'empty') {
        await fs.writeFile(path.join(wt, 'lib/report.csv'), 'report\n');
      }
      expect(status(wt)).toBe('');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(
        state !== 'empty',
      );
    },
  );

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'keeps an edit hidden by %s',
    async (flag) => {
      const wt = await createWorktree();
      git(wt, 'update-index', flag, 'src/coverage/source.ts');
      await fs.writeFile(path.join(wt, 'src/coverage/source.ts'), 'edited\n');
      expect(status(wt)).toBe('');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
    },
  );

  it('keeps a paused merge with no file changes', async () => {
    const wt = await createWorktree();
    git(repo, 'commit', '--allow-empty', '-qm', 'empty');
    git(wt, 'merge', '--no-commit', '--no-ff', 'main');
    expect(git(wt, 'rev-parse', 'MERGE_HEAD')).toBe(
      git(repo, 'rev-parse', 'HEAD'),
    );
    expect(status(wt)).toBe('');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
  });

  it.each([
    ['src/coverage/report.csv', true],
    ['pkg/dist/index.js', false],
    ['docs/result.csv', true],
  ] as const)(
    'classifies the ignored file %s at completion',
    async (file, keep) => {
      const wt = await createWorktree();
      const output = path.join(wt, file);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, 'output\n');
      expect(status(wt)).toBe(`!! ${file}\0`);
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(keep);
    },
  );

  it('does not treat nested pkg/docs/ as the configured docs root', async () => {
    const wt = await createWorktree();
    await fs.mkdir(path.join(wt, 'pkg/docs'), { recursive: true });
    await fs.writeFile(path.join(wt, 'pkg/docs/result.csv'), 'report\n');
    expect(status(wt)).toBe('!! pkg/docs/\0');
    await expect(
      worktreeHasWork(wt, undefined, { worktreeRoot: 'docs' }),
    ).resolves.toBe(true);
  });

  it.each(['Git_Config_Global', 'Xdg_Config_Home'])(
    'honors ignore rules from %s (mixed case on Windows)',
    async (key) => {
      const wt = await createWorktree();
      const xdg = path.join(root, 'xdg');
      await fs.mkdir(path.join(xdg, 'git'), { recursive: true });
      const config = path.join(xdg, 'git/config');
      const excludes = path.join(root, 'ignore');
      git(repo, 'config', '--file', config, 'core.excludesFile', excludes);
      await fs.writeFile(excludes, '**/output/coverage/**\n');
      await fs.mkdir(path.join(wt, 'output/coverage'), { recursive: true });
      await fs.writeFile(path.join(wt, 'output/coverage/app.js'), 'build\n');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
      vi.stubEnv(
        process.platform === 'win32' ? key : key.toUpperCase(),
        key === 'Git_Config_Global' ? config : xdg,
      );
      expect(status(wt)).toBe('!! output/coverage/app.js\0');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
    },
  );
});
