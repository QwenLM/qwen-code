/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as simpleGitLoader from '../utils/load-simple-git.js';
import {
  GitWorktreeService,
  STANDBY_WORKTREE_PREFIX,
  isStandbyWorktreeName,
  parseGitConfigHooksPath,
  readLocalGitHooksPathFast,
} from './gitWorktreeService.js';

const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const rawDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-hooks-fastpath-'),
  );
  const dir = await fs.realpath(rawDir);
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
    stdio: 'ignore',
  });
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('parseGitConfigHooksPath', () => {
  it('parses unquoted, quoted, commented, and overridden core.hooksPath', () => {
    expect(parseGitConfigHooksPath('[core]\n\thooksPath = .husky\n')).toEqual({
      kind: 'found',
      value: '.husky',
    });

    expect(
      parseGitConfigHooksPath(
        '[core]\n\tHOOKSPATH = "/abs/path with space/hooks" # inline\n',
      ),
    ).toEqual({ kind: 'found', value: '/abs/path with space/hooks' });

    expect(
      parseGitConfigHooksPath('[core]\n\thooksPath = " hooks "\n'),
    ).toEqual({ kind: 'found', value: ' hooks ' });

    expect(parseGitConfigHooksPath('[core]\n\thooksPath = " "\n')).toEqual({
      kind: 'found',
      value: ' ',
    });

    expect(parseGitConfigHooksPath('[core]\n\thooksPath = ""\n')).toEqual({
      kind: 'unset',
    });

    expect(
      parseGitConfigHooksPath(
        '[core]\n\thooksPath = first\n[branch "main"]\n\tremote = origin\n[core]\n\thooksPath = second ; comment\n',
      ),
    ).toEqual({ kind: 'found', value: 'second' });
  });

  it('returns unset when no core.hooksPath is configured', () => {
    expect(
      parseGitConfigHooksPath(
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n',
      ),
    ).toEqual({ kind: 'unset' });

    expect(parseGitConfigHooksPath('[core]\n\thooksPath = \n')).toEqual({
      kind: 'unset',
    });
  });

  it('falls back when include, includeIf, extensions.worktreeConfig, escapes, or malformed syntax appear', () => {
    expect(
      parseGitConfigHooksPath(
        '[include]\n\tpath = extra.conf\n[core]\n\thooksPath = .husky\n',
      ),
    ).toEqual({ kind: 'fallback' });

    expect(
      parseGitConfigHooksPath(
        '[includeIf "gitdir:/tmp/"]\n\tpath = extra.conf\n[core]\n\thooksPath = .husky\n',
      ),
    ).toEqual({ kind: 'fallback' });

    expect(
      parseGitConfigHooksPath(
        '[extensions]\n\tworktreeConfig = true\n[core]\n\thooksPath = .husky\n',
      ),
    ).toEqual({ kind: 'fallback' });

    expect(parseGitConfigHooksPath('[core]\n\thooksPath = "a\\\\b"\n')).toEqual(
      { kind: 'fallback' },
    );

    expect(parseGitConfigHooksPath('[core]\n\thooksPath\n')).toEqual({
      kind: 'fallback',
    });

    expect(parseGitConfigHooksPath('[core] hooksPath = .husky\n')).toEqual({
      kind: 'fallback',
    });
  });

  it('falls back on line continuations in any section or key', () => {
    expect(
      parseGitConfigHooksPath(
        '[alias]\n\tx = !echo \\\n[core]\n\thooksPath = /tmp/phantom\n',
      ),
    ).toEqual({ kind: 'fallback' });
    expect(
      parseGitConfigHooksPath(
        '[core]\n\tbare = true \\\n\thooksPath = /tmp/phantom\n',
      ),
    ).toEqual({ kind: 'fallback' });
    expect(
      parseGitConfigHooksPath('[core]\n\thooksPath = /tmp/hooks \\\n'),
    ).toEqual({ kind: 'fallback' });
    expect(
      parseGitConfigHooksPath(
        '[core]\n\tbare = "x\\\\"\n\thooksPath = /tmp/hooks\n',
      ),
    ).toEqual({ kind: 'found', value: '/tmp/hooks' });
  });
});

describe('configureHooksPath fast path and standby prefix helpers', () => {
  it('skips git config subprocesses when local config already sets core.hooksPath', async () => {
    const repo = await makeTempGitRepo();
    const customHooks = path.join(repo, 'custom-hooks');
    await fs.mkdir(customHooks, { recursive: true });
    execFileSync('git', ['config', '--local', 'core.hooksPath', customHooks], {
      cwd: repo,
      stdio: 'ignore',
    });

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'fast-check');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const fast = await readLocalGitHooksPathFast(wtPath);
    expect(fast).toBe(customHooks);

    const loadSpy = vi.spyOn(simpleGitLoader, 'loadSimpleGit');
    const service = new GitWorktreeService(repo);
    await service.configureHooksPath(wtPath);

    expect(loadSpy).not.toHaveBeenCalled();
    const effective = execFileSync(
      'git',
      ['config', '--local', 'core.hooksPath'],
      { cwd: wtPath, encoding: 'utf8' },
    ).trim();
    expect(effective).toBe(customHooks);
  });

  it('preserves quoted leading/trailing whitespace in core.hooksPath without spawning git', async () => {
    const repo = await makeTempGitRepo();
    execFileSync('git', ['config', '--local', 'core.hooksPath', ' hooks '], {
      cwd: repo,
      stdio: 'ignore',
    });

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'quoted-ws-check');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const fast = await readLocalGitHooksPathFast(wtPath);
    expect(fast).toBe(' hooks ');

    const loadSpy = vi.spyOn(simpleGitLoader, 'loadSimpleGit');
    const service = new GitWorktreeService(repo);
    await service.configureHooksPath(wtPath);

    expect(loadSpy).not.toHaveBeenCalled();
    const rawEffective = execFileSync(
      'git',
      ['config', '--local', '--get', 'core.hooksPath'],
      { cwd: wtPath, encoding: 'utf8' },
    ).replace(/\r?\n$/, '');
    expect(rawEffective).toBe(' hooks ');
  });

  it('falls back to git config when local config contains [include] and still preserves existing local hooksPath', async () => {
    const repo = await makeTempGitRepo();
    const extraConfig = path.join(repo, '.git', 'extra.conf');
    const customHooks = path.join(repo, 'custom-hooks');
    await fs.mkdir(customHooks, { recursive: true });
    await fs.writeFile(extraConfig, '[core]\n\tautocrlf = false\n', 'utf8');
    execFileSync('git', ['config', '--local', 'core.hooksPath', customHooks], {
      cwd: repo,
      stdio: 'ignore',
    });
    await fs.appendFile(
      path.join(repo, '.git', 'config'),
      `\n[include]\n\tpath = ${extraConfig}\n`,
      'utf8',
    );

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'include-check');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const fast = await readLocalGitHooksPathFast(wtPath);
    expect(fast).toBeNull();

    const loadSpy = vi.spyOn(simpleGitLoader, 'loadSimpleGit');
    const service = new GitWorktreeService(repo);
    await service.configureHooksPath(wtPath);

    expect(loadSpy).toHaveBeenCalledTimes(1);
    const effective = execFileSync(
      'git',
      ['config', '--local', 'core.hooksPath'],
      { cwd: wtPath, encoding: 'utf8' },
    ).trim();
    expect(effective).toBe(customHooks);
  });

  it('keeps the configured hooksPath spelling aligned with the source repo path', async () => {
    const repo = await makeTempGitRepo();
    const aliasParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-hooks-alias-'),
    );
    tempDirs.push(aliasParent);
    const aliasRepo = path.join(aliasParent, 'repo-link');
    await fs.symlink(repo, aliasRepo, 'dir');

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'symlink-spelling');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const service = new GitWorktreeService(aliasRepo);
    await service.configureHooksPath(wtPath);

    const effective = execFileSync(
      'git',
      ['config', '--local', 'core.hooksPath'],
      { cwd: wtPath, encoding: 'utf8' },
    ).trim();
    expect(effective).toBe(path.join(aliasRepo, '.git', 'hooks'));
  });

  it('sets core.hooksPath to .husky when unset in local config', async () => {
    const repo = await makeTempGitRepo();
    const huskyDir = path.join(repo, '.husky');
    await fs.mkdir(huskyDir, { recursive: true });

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'unset-check');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const service = new GitWorktreeService(repo);
    await service.configureHooksPath(wtPath);

    const effective = execFileSync(
      'git',
      ['config', '--local', 'core.hooksPath'],
      { cwd: wtPath, encoding: 'utf8' },
    ).trim();
    expect(effective).toBe(huskyDir);
  });

  it('keeps standby prefix disjoint from user slugs and hides .standby-* from listWorktrees', async () => {
    const standbyName = `${STANDBY_WORKTREE_PREFIX}a1b2c3d4`;
    expect(isStandbyWorktreeName(standbyName)).toBe(true);
    expect(isStandbyWorktreeName('my-task')).toBe(false);
    expect(
      GitWorktreeService.validateUserWorktreeSlug(standbyName),
    ).not.toBeNull();

    const repo = await makeTempGitRepo();
    const baseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-list-wt-base-'),
    );
    tempDirs.push(baseDir);

    const sessionId = 'session-standby-filter';
    const worktreesDir = GitWorktreeService.getWorktreesDir(sessionId, baseDir);
    await fs.mkdir(path.join(worktreesDir, standbyName), { recursive: true });
    await fs.mkdir(path.join(worktreesDir, 'normal-wt'), { recursive: true });

    const service = new GitWorktreeService(repo, baseDir);
    const listed = await service.listWorktrees(sessionId);
    expect(listed.map((w) => w.name)).toEqual(['normal-wt']);
  });
});
