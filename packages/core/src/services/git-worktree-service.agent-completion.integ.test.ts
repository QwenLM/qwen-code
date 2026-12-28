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
import { hasNonBuildEntries } from './worktree-status.js';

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
    ['*.csv', 'src/coverage/report.csv', true],
    ['**/dist/**', 'pkg/dist/index.js', false],
    ['dist/**', 'dist/assets/app.js', false, 'dist/assets/'],
    ['dist/assets', 'dist/assets/x.js', false, 'dist/assets/'],
    ['dist/assets', 'dist/assets', true],
    ['**/dist/**', 'pkg/dist/assets/app.js', false, 'pkg/dist/assets/'],
    ['*.csv', 'docs/result.csv', true],
    ['dist/**/*', 'dist/bundle.js', false],
    ['dist/*.js', 'dist/a.js', false],
    ['dist/*.ts', 'dist/a.d.ts', false],
    ['dist/*.map', 'dist/app.js.map', false],
    ['*.map', 'dist/report.map', true],
    ['/coverage/*.json', 'coverage/test.json', false],
    ['coverage/*.csv', 'coverage/report.csv', true],
    ['*.csv', 'dist/report.csv', true],
    ['coverage/lcov.info', 'coverage/lcov.info', false],
    [
      'node_modules/.package-lock.json',
      'node_modules/.package-lock.json',
      false,
    ],
    ['coverage\n!src/coverage/', 'src/coverage/coverage', true],
    ['src/coverage/*.csv', 'src/coverage/report.csv', true],
    ['target/', 'target/CACHEDIR.TAG', false],
    ['target/', 'target/report.csv', true],
    ['build/', 'build/report.csv', true],
    ['out/', 'out/report.csv', true],
    ['.turbo/', '.turbo/cache/task.tar.zst', false],
  ] as const)(
    'checks %s against %s',
    async (rule, file, keep, collapsed?: string) => {
      await fs.writeFile(path.join(repo, '.gitignore'), rule + '\n');
      git(repo, 'commit', '-qam', 'set ignore rule');
      const wt = await createWorktree();
      const output = path.join(wt, file);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, 'output\n');
      const entry =
        collapsed ?? (rule.endsWith('/') && !rule.includes('\n') ? rule : file);
      expect(status(wt)).toBe(`!! ${entry}\0`);
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(keep);
      await expect(worktreeHasWork(wt)).resolves.toBe(keep);
    },
  );

  it.each(['dist/assets/', 'dist/assets'])(
    'waives %s output beside a tracked manifest',
    async (rule) => {
      await fs.writeFile(path.join(repo, '.gitignore'), rule + '\n');
      await fs.mkdir(path.join(repo, 'dist/assets'), { recursive: true });
      await fs.writeFile(path.join(repo, 'dist/assets/manifest.json'), '{}');
      git(repo, 'add', '-f', 'dist/assets/manifest.json');
      git(repo, 'commit', '-qam', 'track build manifest');
      const wt = await createWorktree();
      await fs.writeFile(path.join(wt, 'dist/assets/chunk.js'), 'build');
      expect(status(wt)).toBe('!! dist/assets/chunk.js\0');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
      await expect(worktreeHasWork(wt)).resolves.toBe(false);
    },
  );

  it('waives recursive JS output relative to a package ignore file', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.csv\n');
    const pkg = path.join(repo, 'packages/a');
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, '.gitignore'), 'dist/**/*.js\n');
    git(repo, 'add', '.gitignore', 'packages/a/.gitignore');
    git(repo, 'commit', '-qm', 'ignore compiled JS in a package');
    const wt = await createWorktree();
    await fs.mkdir(path.join(wt, 'packages/a/dist'), { recursive: true });
    await fs.writeFile(path.join(wt, 'packages/a/dist/app.js'), 'build');
    expect(status(wt)).toBe('!! packages/a/dist/app.js\0');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
    await expect(worktreeHasWork(wt)).resolves.toBe(false);
  });

  it('waives an untracked provisioned link but keeps a replacement', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, 'commit', '-qam', 'ignore dependency directories');
    await fs.mkdir(path.join(repo, 'node_modules'));
    const result = await service.createUserWorktree('completion', 'main', {
      symlinkDirectories: ['node_modules'],
    });
    expect(result.success).toBe(true);
    const wt = result.worktree!.path;
    expect(status(wt)).toBe('?? node_modules\0');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
    const link = path.join(wt, 'node_modules');
    await fs.unlink(link);
    await fs.symlink(path.join(repo, 'src'), link, 'junction');
    expect(status(wt)).toBe('?? node_modules\0');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
  });

  it('keeps a directory that matches a build file glob', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), 'dist/*.js\n');
    git(repo, 'commit', '-qam', 'set ignore rule');
    const wt = await createWorktree();
    await fs.mkdir(path.join(wt, 'dist/app.js'), { recursive: true });
    await fs.writeFile(path.join(wt, 'dist/app.js/report.csv'), 'report');
    expect(status(wt)).toBe('!! dist/app.js/\0');
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
  });

  it.each(['report', 'cafe', 'abcdef1234567'])(
    'keeps an untracked .qwen-session.%s.tmp that resembles a marker transfer',
    async (suffix) => {
      const report = `.qwen-session.${suffix}.tmp`;
      await fs.writeFile(path.join(repo, '.gitignore'), `!${report}\n`);
      git(repo, 'commit', '-qam', 'keep report visible');
      const wt = await createWorktree();
      await fs.writeFile(path.join(wt, report), 'report');
      expect(status(wt)).toBe(`?? ${report}\0`);
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
      await expect(worktreeHasWork(wt)).resolves.toBe(true);
    },
  );

  it.each(['.qwen-session', '.qwen-session.abcdef123456.tmp'])(
    'waives untracked %s without waiving other untracked files',
    async (marker) => {
      const wt = await createWorktree();
      await fs.writeFile(path.join(wt, marker), 'session-1');
      expect(status(wt)).toBe(`?? ${marker}\0`);
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
      await fs.writeFile(path.join(wt, 'result.txt'), 'report');
      await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
    },
  );

  it('checks every file in one batch of ignored build output', async () => {
    const wt = await createWorktree();
    await fs.mkdir(path.join(wt, 'pkg/dist'), { recursive: true });
    await fs.writeFile(path.join(wt, 'pkg/dist/a.js'), 'a');
    await fs.writeFile(path.join(wt, 'pkg/dist/b.js'), 'b');
    expect(status(wt)).toBe('!! pkg/dist/a.js\0!! pkg/dist/b.js\0');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
    await fs.writeFile(path.join(wt, 'src/coverage/report.csv'), 'report');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(true);
  });

  it('keeps work when check-ignore returns only part of a batch', async () => {
    const wt = await createWorktree();
    // The second path no longer matches, so Git exits 0 with just one record.
    await expect(
      hasNonBuildEntries(wt, ['pkg/dist/a.js', 'coverage/report.txt']),
    ).resolves.toBe(true);
  });

  it('waives a collapsed ignored directory containing only a deep link', async () => {
    const wt = await createWorktree();
    const parent = path.join(wt, 'pkg/docs/a/b');
    await fs.mkdir(parent, { recursive: true });
    await fs.symlink(repo, path.join(parent, 'link'), 'junction');
    expect(status(wt)).toBe('!! pkg/docs/\0');
    await expect(service.hasAgentWorktreeChanges(wt)).resolves.toBe(false);
    await expect(worktreeHasWork(wt)).resolves.toBe(true);
  });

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
      await expect(worktreeHasWork(wt)).resolves.toBe(false);
      await expect(
        worktreeHasWork(wt, undefined, { mode: 'stale-sweep' }),
      ).resolves.toBe(false);
    },
  );
});
