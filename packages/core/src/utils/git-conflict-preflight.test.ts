/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyMergeTreeFailure,
  isSafeGitBaseRef,
  parseMergeTreeConflictedFiles,
  preflightMergeConflicts,
} from './git-conflict-preflight.js';

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      LC_ALL: 'C',
      LANG: 'C',
    },
  }).trim();
}

function initRepo(defaultBranch = 'main'): string {
  const dir = mkTempDir('git-conflict-preflight-');
  git(dir, 'init', '-b', defaultBranch);
  git(dir, 'config', 'user.name', 'Test Author');
  git(dir, 'config', 'user.email', 'test@example.com');
  return dir;
}

function realGitSupportsNoLazyFetch(): boolean {
  const output = execFileSync('git', ['--version'], { encoding: 'utf8' });
  const match = /^git version (\d+)\.(\d+)/.exec(output.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 45);
}

function fakeGitEnv(body: string): NodeJS.ProcessEnv {
  const dir = mkTempDir('git-conflict-shim-');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim();
  const shim = path.join(dir, 'git');
  fs.writeFileSync(
    shim,
    `#!/bin/sh\n${body.replaceAll('__REAL_GIT__', realGit)}\n`,
    { mode: 0o755 },
  );
  return { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}` };
}

function writeAndCommit(
  dir: string,
  files: Record<string, string>,
  message: string,
): string {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('isSafeGitBaseRef', () => {
  it('accepts valid branch and remote refs while rejecting flag injection and malformed refs', () => {
    for (const valid of [
      'main',
      'origin/main',
      'refs/remotes/origin/main',
      'release/v1.2.3',
      'upstream/feat_branch-1',
    ]) {
      expect({ ref: valid, ok: isSafeGitBaseRef(valid) }).toEqual({
        ref: valid,
        ok: true,
      });
    }

    for (const invalid of [
      '',
      ' ',
      ' main',
      'main ',
      '-main',
      '--upload-pack=evil',
      '-c',
      'HEAD',
      '@',
      'main@{0}',
      'main..other',
      'main:file',
      'main~1',
      'main^',
      'a\nb',
      'bad/.hidden',
      'branch.lock',
    ]) {
      expect({ ref: invalid, ok: isSafeGitBaseRef(invalid) }).toEqual({
        ref: invalid,
        ok: false,
      });
    }
  });
});

describe('parseMergeTreeConflictedFiles & classifyMergeTreeFailure', () => {
  it('deduplicates, sorts, and bounds conflicted files from NUL-delimited merge-tree stdout', () => {
    const stdout = [
      'a'.repeat(40),
      'src/z.ts',
      'src/a.ts',
      'src/z.ts',
      'docs/with space.md',
      'src/m.ts',
      '',
      'Auto-merging src/a.ts',
    ].join('\0');

    expect(parseMergeTreeConflictedFiles(stdout, 3)).toEqual({
      files: ['docs/with space.md', 'src/a.ts', 'src/m.ts'],
      total: 4,
      truncated: true,
    });
    expect(parseMergeTreeConflictedFiles(stdout, 10)).toEqual({
      files: ['docs/with space.md', 'src/a.ts', 'src/m.ts', 'src/z.ts'],
      total: 4,
      truncated: false,
    });
  });

  it('classifies unrelated histories, shallow unrelated histories, old git, and generic errors', () => {
    expect(
      classifyMergeTreeFailure(
        128,
        'fatal: refusing to merge unrelated histories',
        true,
      ),
    ).toBe('shallow_unrelated_histories');
    expect(
      classifyMergeTreeFailure(
        128,
        'fatal: refusing to merge unrelated histories',
        false,
      ),
    ).toBe('unrelated_histories');
    expect(
      classifyMergeTreeFailure(
        129,
        "error: unknown option `write-tree'",
        false,
      ),
    ).toBe('git_too_old');
    expect(
      classifyMergeTreeFailure(
        128,
        'usage: git merge-tree <base-tree> <branch1> <branch2>',
        false,
      ),
    ).toBe('git_too_old');
    expect(classifyMergeTreeFailure(128, 'fatal: bad object', false)).toBe(
      'error',
    );
    expect(
      classifyMergeTreeFailure(
        128,
        'warning: lazy fetching disabled; some objects may not be available\nfatal: could not fetch 5626abf0 from promisor remote',
        false,
      ),
    ).toBe('missing_objects');
  });
});

describe('preflightMergeConflicts (real git repositories)', () => {
  it('reports clean merge with accurate behind/ahead counts', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'a.txt': 'base\n', 'b.txt': 'base\n' }, 'base');
    git(repo, 'checkout', '-b', 'feat/clean');
    writeAndCommit(repo, { 'a.txt': 'feat-a-1\n' }, 'feat 1');
    writeAndCommit(repo, { 'a.txt': 'feat-a-2\n' }, 'feat 2');
    git(repo, 'checkout', 'main');
    writeAndCommit(repo, { 'b.txt': 'main-b\n' }, 'main 1');
    git(repo, 'checkout', 'feat/clean');

    const result = await preflightMergeConflicts(repo);
    expect(result).toMatchObject({
      status: 'clean',
      baseRef: 'main',
      headRef: 'feat/clean',
      behindCount: 1,
      aheadCount: 2,
      isShallow: false,
      conflictedFiles: [],
      truncated: false,
    });
    expect(result.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('detects real merge conflicts, sorts files, bounds via maxFiles, and leaves the working tree untouched', async () => {
    const repo = initRepo('main');
    writeAndCommit(
      repo,
      {
        'src/alpha.ts': 'export const a = 1;\n',
        'src/beta.ts': 'export const b = 1;\n',
        'src/gamma.ts': 'export const c = 1;\n',
        'src/clean.ts': 'export const ok = 1;\n',
      },
      'base',
    );
    git(repo, 'checkout', '-b', 'feat/conflict');
    writeAndCommit(
      repo,
      {
        'src/alpha.ts': 'export const a = 2;\n',
        'src/beta.ts': 'export const b = 2;\n',
        'src/gamma.ts': 'export const c = 2;\n',
      },
      'feat changes',
    );
    git(repo, 'checkout', 'main');
    writeAndCommit(
      repo,
      {
        'src/alpha.ts': 'export const a = 3;\n',
        'src/beta.ts': 'export const b = 3;\n',
        'src/gamma.ts': 'export const c = 3;\n',
        'src/clean.ts': 'export const ok = 3;\n',
      },
      'main changes',
    );
    git(repo, 'checkout', 'feat/conflict');

    const full = await preflightMergeConflicts(repo, { baseRef: 'main' });
    expect(full).toMatchObject({
      status: 'conflicting',
      baseRef: 'main',
      headRef: 'feat/conflict',
      behindCount: 1,
      aheadCount: 1,
      isShallow: false,
      conflictedFiles: ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts'],
      totalConflictedFiles: 3,
      truncated: false,
    });

    const capped = await preflightMergeConflicts(repo, {
      baseRef: 'main',
      maxFiles: 2,
    });
    expect(capped).toMatchObject({
      status: 'conflicting',
      conflictedFiles: ['src/alpha.ts', 'src/beta.ts'],
      totalConflictedFiles: 3,
      truncated: true,
    });

    // Zero working tree side effects.
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'neutralizes repository-configured merge drivers before running merge-tree',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(
        repo,
        {
          'victim.txt': 'base\n',
          '.gitattributes': 'victim.txt merge=evil\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat/conflict');
      writeAndCommit(repo, { 'victim.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'victim.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat/conflict');

      const markerDir = mkTempDir('git-conflict-driver-marker-');
      const marker = path.join(markerDir, 'ran');
      git(
        repo,
        'config',
        'merge.evil.driver',
        `sh -c 'printf ran > "${marker}"; exit 1'`,
      );
      git(repo, 'config', 'merge.default', 'evil');

      // Control: raw merge-tree executes the repository's merge driver.
      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          '-z',
          'main',
          'feat/conflict',
        ),
      ).toThrow();
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
        baseRef: 'main',
        conflictedFiles: [],
        truncated: false,
      });
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed instead of fabricating conflicts when a custom merge driver is neutralized',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(
        repo,
        {
          'ours.txt': 'base\n',
          '.gitattributes': 'ours.txt merge=ours\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(repo, { 'ours.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'ours.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat');
      git(repo, 'config', 'merge.ours.driver', 'true');

      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          '-z',
          'main',
          'feat',
        ),
      ).not.toThrow();

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
        baseRef: 'main',
        conflictedFiles: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reports genuine conflicts when configured merge drivers are not selected by conflicted paths',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'f.txt': 'base\n' }, 'base');
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(repo, { 'f.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'f.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat');
      git(repo, 'config', 'merge.unused.driver', 'true');

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'conflicting',
        baseRef: 'main',
        conflictedFiles: ['f.txt'],
        totalConflictedFiles: 1,
        truncated: false,
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'checks every check-attr chunk when a conflicted path beyond the first chunk selects a neutralized driver',
    async () => {
      const repo = initRepo('main');
      const paths = Array.from(
        { length: 56 },
        (_, index) => `conflicts/${String(index).padStart(2, '0')}.txt`,
      );
      writeAndCommit(
        repo,
        Object.fromEntries(paths.map((file) => [file, 'base\n'])),
        'base',
      );
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(
        repo,
        Object.fromEntries(paths.map((file) => [file, 'feat\n'])),
        'feat',
      );
      git(repo, 'checkout', 'main');
      writeAndCommit(
        repo,
        Object.fromEntries(paths.map((file) => [file, 'main\n'])),
        'main',
      );
      git(repo, 'checkout', 'feat');
      const lastPath = paths[paths.length - 1]!;
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        `${lastPath} merge=evil\n`,
      );
      git(repo, 'config', 'merge.evil.driver', 'true');

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
      });

      git(repo, 'config', '--unset', 'merge.evil.driver');
      fs.rmSync(path.join(repo, '.gitattributes'));
      const control = await preflightMergeConflicts(repo, {
        baseRef: 'main',
        maxFiles: 60,
      });
      expect(control).toMatchObject({
        status: 'conflicting',
        totalConflictedFiles: 56,
        truncated: false,
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when merge.default routes conflicted paths to a neutralized driver',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'f.txt': 'base\n' }, 'base');
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(repo, { 'f.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'f.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat');
      git(repo, 'config', 'merge.default', 'ours');
      git(repo, 'config', 'merge.ours.driver', 'true');

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
        baseRef: 'main',
        conflictedFiles: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'honors the built-in merge.default union driver without fabricating a conflict',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'f.txt': 'base\n' }, 'base');
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(repo, { 'f.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'f.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat');
      git(repo, 'config', 'merge.default', 'union');

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'clean',
        baseRef: 'main',
        conflictedFiles: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'neutralizes merge drivers whose names contain =, are empty, or contain line separators',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(
        repo,
        {
          'eq.txt': 'base\n',
          'empty.txt': 'base\n',
          'line.txt': 'base\n',
          '.gitattributes':
            'eq.txt merge=a=b\nempty.txt merge=\nline.txt merge=a\u2028b\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat/conflict');
      writeAndCommit(
        repo,
        { 'eq.txt': 'feat\n', 'empty.txt': 'feat\n', 'line.txt': 'feat\n' },
        'feat',
      );
      git(repo, 'checkout', 'main');
      writeAndCommit(
        repo,
        { 'eq.txt': 'main\n', 'empty.txt': 'main\n', 'line.txt': 'main\n' },
        'main',
      );
      git(repo, 'checkout', 'feat/conflict');

      const markerDir = mkTempDir('git-conflict-driver-marker-');
      const eqMarker = path.join(markerDir, 'eq');
      const emptyMarker = path.join(markerDir, 'empty');
      const lineMarker = path.join(markerDir, 'line');
      git(
        repo,
        'config',
        'merge.a=b.driver',
        `sh -c 'printf eq > "${eqMarker}"; exit 1'`,
      );
      git(
        repo,
        'config',
        'merge..driver',
        `sh -c 'printf empty > "${emptyMarker}"; exit 1'`,
      );
      git(
        repo,
        'config',
        'merge.a\u2028b.driver',
        `sh -c 'printf line > "${lineMarker}"; exit 1'`,
      );

      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          '-z',
          'main',
          'feat/conflict',
        ),
      ).toThrow();
      expect(fs.existsSync(eqMarker)).toBe(true);
      expect(fs.existsSync(emptyMarker)).toBe(true);
      expect(fs.existsSync(lineMarker)).toBe(true);
      fs.rmSync(eqMarker, { force: true });
      fs.rmSync(emptyMarker, { force: true });
      fs.rmSync(lineMarker, { force: true });

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
        baseRef: 'main',
        conflictedFiles: [],
        truncated: false,
      });
      expect(fs.existsSync(eqMarker)).toBe(false);
      expect(fs.existsSync(emptyMarker)).toBe(false);
      expect(fs.existsSync(lineMarker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed for merge driver keys that are not valid UTF-8',
    async () => {
      const repo = initRepo('main');
      const badName = Buffer.from([0x61, 0xff, 0x62]);
      fs.writeFileSync(path.join(repo, 'victim.txt'), 'base\n');
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        Buffer.concat([
          Buffer.from('victim.txt merge='),
          badName,
          Buffer.from('\n'),
        ]),
      );
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'base');
      git(repo, 'checkout', '-b', 'feat/conflict');
      writeAndCommit(repo, { 'victim.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'victim.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat/conflict');

      const markerDir = mkTempDir('git-conflict-driver-marker-');
      const marker = path.join(markerDir, 'ran');
      fs.appendFileSync(
        path.join(repo, '.git', 'config'),
        Buffer.concat([
          Buffer.from('\n[merge "a'),
          badName,
          Buffer.from('"]\n\tdriver = '),
          Buffer.from(`sh -c 'printf ran > "${marker}"; exit 1'`),
          Buffer.from('\n'),
        ]),
      );

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({ status: 'unavailable', reason: 'error' });
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when the merge driver override budget is exceeded',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'victim.txt': 'base\n' }, 'base');
      fs.appendFileSync(
        path.join(repo, '.git', 'config'),
        Array.from(
          { length: 257 },
          (_, index) => `[merge "d${index}"]\n\tdriver = false\n`,
        ).join(''),
      );

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({ status: 'unavailable', reason: 'error' });
    },
  );

  it('avoids a false clean result when renormalization needs a custom filter', async () => {
    const repo = initRepo();
    writeAndCommit(
      repo,
      {
        '.gitattributes': 'doc.txt filter=sorted\n',
        'doc.txt': 'A\nB\nC\nD\nE\nF\nG\n',
      },
      'base',
    );
    git(repo, 'checkout', '-b', 'topic');
    writeAndCommit(repo, { 'doc.txt': 'A\nB\nC\nD\nE\nF\nH\n' }, 'topic');
    git(repo, 'checkout', 'main');
    writeAndCommit(repo, { 'doc.txt': 'Z\nB\nC\nD\nE\nF\nG\n' }, 'main');
    git(repo, 'checkout', 'topic');

    const probe = () => preflightMergeConflicts(repo, { baseRef: 'main' });
    git(repo, 'config', 'merge.renormalize', 'true');
    git(repo, 'config', 'filter.unrelated.clean', 'sort');
    expect((await probe()).status).toBe('clean');

    // Sorting moves main's first-line edit to the last line changed by topic.
    git(repo, 'config', 'filter.sorted.clean', 'LC_ALL=C sort');
    git(repo, 'config', 'filter.sorted.required', 'false');
    expect(() =>
      git(repo, 'merge-tree', '--write-tree', 'main', 'HEAD'),
    ).toThrow(
      expect.objectContaining({
        status: 1,
        stdout: expect.stringContaining('doc.txt'),
      }),
    );
    expect(await probe()).toMatchObject({
      status: 'unavailable',
      reason: 'filter_unavailable',
      aheadCount: 1,
      behindCount: 1,
    });
    git(repo, 'config', 'merge.renormalize', 'false');
    expect((await probe()).status).toBe('clean');
  });

  it.skipIf(process.platform === 'win32')(
    'does not run clean or smudge commands during renormalization',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(
        repo,
        {
          'victim.txt': 'base\n',
          '.gitattributes': 'victim.txt filter=evil\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat/conflict');
      writeAndCommit(repo, { 'victim.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'victim.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat/conflict');

      const markerDir = mkTempDir('git-conflict-filter-marker-');
      const marker = path.join(markerDir, 'ran');
      git(repo, 'config', 'merge.renormalize', 'true');
      git(
        repo,
        'config',
        'filter.evil.clean',
        `sh -c 'printf clean >> "${marker}"; cat'`,
      );
      git(
        repo,
        'config',
        'filter.evil.smudge',
        `sh -c 'printf smudge >> "${marker}"; cat'`,
      );
      git(repo, 'config', 'filter.evil.required', 'true');

      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          '-z',
          'main',
          'feat/conflict',
        ),
      ).toThrow();
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'filter_unavailable',
        baseRef: 'main',
        conflictedFiles: [],
        truncated: false,
      });
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'neutralizes filter process commands during merge-tree',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(
        repo,
        {
          'victim.txt': 'base\n',
          '.gitattributes': 'victim.txt filter=evil\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat/conflict');
      writeAndCommit(repo, { 'victim.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'victim.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat/conflict');

      const markerDir = mkTempDir('git-conflict-filter-marker-');
      const marker = path.join(markerDir, 'process');
      git(repo, 'config', 'merge.renormalize', 'true');
      git(
        repo,
        'config',
        'filter.evil.process',
        `sh -c 'printf process >> "${marker}"; exit 1'`,
      );

      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          '-z',
          'main',
          'feat/conflict',
        ),
      ).toThrow();
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'filter_unavailable',
        baseRef: 'main',
        conflictedFiles: [],
        truncated: false,
      });
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves merge.renormalize so EOL-sensitive merges match git merge',
    async () => {
      const repo = initRepo('main');
      git(repo, 'config', 'core.autocrlf', 'false');
      writeAndCommit(
        repo,
        {
          'doc.txt': 'one\nkeep\ntwo\n',
          '.gitattributes': 'doc.txt text\n',
        },
        'base',
      );
      git(repo, 'checkout', '-b', 'feat/renorm');
      fs.writeFileSync(
        path.join(repo, 'doc.txt'),
        Buffer.from('one\r\nkeep\r\nfeature\r\n'),
      );
      const crlfBlob = git(
        repo,
        'hash-object',
        '-w',
        '--no-filters',
        path.join(repo, 'doc.txt'),
      );
      git(repo, 'update-index', '--cacheinfo', `100644,${crlfBlob},doc.txt`);
      git(repo, 'commit', '-m', 'feat raw crlf');
      git(repo, 'checkout', '-f', 'main');
      writeAndCommit(repo, { 'doc.txt': 'main\nkeep\ntwo\n' }, 'main');
      git(repo, 'checkout', '-f', 'feat/renorm');
      git(repo, 'config', 'merge.renormalize', 'true');

      expect(() =>
        git(
          repo,
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          'main',
          'feat/renorm',
        ),
      ).not.toThrow();
      expect(() =>
        git(
          repo,
          '-c',
          'merge.renormalize=false',
          'merge-tree',
          '--write-tree',
          '--name-only',
          '--no-messages',
          'main',
          'feat/renorm',
        ),
      ).toThrow();

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'clean',
        baseRef: 'main',
        conflictedFiles: [],
        truncated: false,
      });
    },
  );

  it('does not lazily fetch missing promisor blobs during preflight', async () => {
    const upstream = initRepo('main');
    git(upstream, 'config', 'uploadpack.allowfilter', 'true');
    writeAndCommit(upstream, { 'a.txt': 'base\n' }, 'base');
    git(upstream, 'checkout', '-b', 'feature');
    writeAndCommit(
      upstream,
      { 'a.txt': 'feature\n', 'b.txt': 'feature\n' },
      'feature',
    );
    git(upstream, 'checkout', 'main');
    writeAndCommit(upstream, { 'a.txt': 'main\n', 'c.txt': 'main\n' }, 'main2');

    const cloneParent = mkTempDir('git-conflict-partial-');
    const cloneDir = path.join(cloneParent, 'clone');
    git(
      cloneParent,
      'clone',
      '--filter=blob:none',
      '--no-single-branch',
      pathToFileURL(upstream).href,
      cloneDir,
    );
    git(cloneDir, 'checkout', '-q', '-b', 'feature', 'origin/feature');
    const missingBlobs = () =>
      git(cloneDir, 'rev-list', '--objects', '--missing=print', '--all')
        .split('\n')
        .filter((line) => line.startsWith('?')).length;
    const missingBefore = missingBlobs();
    expect(missingBefore).toBeGreaterThan(0);

    const result = await preflightMergeConflicts(cloneDir, {
      baseRef: 'origin/main',
    });
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: realGitSupportsNoLazyFetch() ? 'missing_objects' : 'git_too_old',
      baseRef: 'origin/main',
      partialCloneFilter: 'blob:none',
      conflictedFiles: [],
      truncated: false,
    });
    expect(missingBlobs()).toBe(missingBefore);

    const oldGitEnv = fakeGitEnv(
      'case " $* " in *" --version "*) echo "git version 2.43.0"; exit 0;; esac\nexec __REAL_GIT__ "$@"',
    );
    const oldGitResult = await preflightMergeConflicts(cloneDir, {
      baseRef: 'origin/main',
      env: oldGitEnv,
    });
    expect(oldGitResult).toMatchObject({
      status: 'unavailable',
      reason: 'git_too_old',
      baseRef: 'origin/main',
      partialCloneFilter: 'blob:none',
    });
    expect(missingBlobs()).toBe(missingBefore);
  });

  it('treats multi-valued promisor config with any true value as a partial clone', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'a.txt': 'a\n' }, 'base');
    git(repo, 'config', '--add', 'remote.origin.promisor', 'true');
    git(repo, 'config', '--add', 'remote.origin.promisor', 'false');
    const oldGitEnv = fakeGitEnv(
      'case " $* " in *" --version "*) echo "git version 2.43.0"; exit 0;; esac\nexec __REAL_GIT__ "$@"',
    );
    const result = await preflightMergeConflicts(repo, {
      baseRef: 'main',
      env: oldGitEnv,
    });
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: 'git_too_old',
    });
  });

  it('detects shallow_unrelated_histories and partialCloneFilter in a real shallow-clone repo with disconnected history', async () => {
    const upstream = initRepo('main');
    writeAndCommit(upstream, { 'file.txt': 'v1\n' }, 'c1');
    git(upstream, 'checkout', '-b', 'feat/old');
    writeAndCommit(upstream, { 'file.txt': 'feat-v1\n' }, 'feat c1');
    writeAndCommit(upstream, { 'file.txt': 'feat-v2\n' }, 'feat c2');

    git(upstream, 'checkout', 'main');
    writeAndCommit(upstream, { 'file.txt': 'main-v2\n' }, 'main c2');
    writeAndCommit(upstream, { 'file.txt': 'main-v3\n' }, 'main c3');
    writeAndCommit(upstream, { 'file.txt': 'main-v4\n' }, 'main c4');

    // Clone shallowly with depth=1 on feat/old, then fetch main with depth=1
    // so both branch tips are shallow roots with no common ancestor in the clone.
    const cloneParent = mkTempDir('git-conflict-shallow-');
    const shallowDir = path.join(cloneParent, 'clone');
    const upstreamUrl = pathToFileURL(upstream).href;
    git(
      cloneParent,
      'clone',
      '--depth=1',
      '--branch',
      'feat/old',
      upstreamUrl,
      shallowDir,
    );
    git(
      shallowDir,
      'fetch',
      '--depth=1',
      'origin',
      'main:refs/remotes/origin/main',
    );
    git(shallowDir, 'config', 'remote.origin.partialclonefilter', 'blob:none');

    const result = await preflightMergeConflicts(shallowDir, {
      baseRef: 'main',
    });
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: realGitSupportsNoLazyFetch()
        ? 'shallow_unrelated_histories'
        : 'git_too_old',
      baseRef: 'origin/main',
      headRef: 'feat/old',
      isShallow: true,
      partialCloneFilter: 'blob:none',
      conflictedFiles: [],
      truncated: false,
    });
  });

  it('reads multi-line partialclonefilter values without fabricating config entries', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'a.txt': 'base\n' }, 'base');
    const filter = 'blob:none\nremote.origin.partialclonefilter blob:limit=1';
    git(repo, 'config', 'remote.origin.partialclonefilter', filter);

    const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
    expect(result.partialCloneFilter).toBe(filter);
  });

  it('distinguishes non-shallow unrelated_histories (orphan branch) from shallow clones', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'main.txt': 'main\n' }, 'main commit');
    git(repo, 'checkout', '--orphan', 'orphan-branch');
    git(repo, 'rm', '-rf', '.');
    writeAndCommit(repo, { 'orphan.txt': 'orphan\n' }, 'orphan commit');

    const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: 'unrelated_histories',
      baseRef: 'main',
      headRef: 'orphan-branch',
      isShallow: false,
      conflictedFiles: [],
      truncated: false,
    });
  });

  it('falls back through origin/HEAD -> origin/main -> origin/master -> main -> master when baseRef is omitted', async () => {
    const repo = initRepo('master');
    writeAndCommit(repo, { 'f.txt': 'base\n' }, 'base');
    git(repo, 'checkout', '-b', 'topic');
    writeAndCommit(repo, { 'f.txt': 'topic\n' }, 'topic');
    git(repo, 'checkout', 'master');
    writeAndCommit(repo, { 'f.txt': 'master\n' }, 'master');
    git(repo, 'checkout', 'topic');

    const resMaster = await preflightMergeConflicts(repo);
    expect(resMaster).toMatchObject({
      status: 'conflicting',
      baseRef: 'master',
      conflictedFiles: ['f.txt'],
    });

    // When origin/HEAD points to origin/trunk, default resolution prefers it.
    const trunkSha = git(repo, 'rev-parse', 'master');
    git(repo, 'update-ref', 'refs/remotes/origin/trunk', trunkSha);
    git(
      repo,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/trunk',
    );
    const resOriginHead = await preflightMergeConflicts(repo);
    expect(resOriginHead).toMatchObject({
      status: 'conflicting',
      baseRef: 'origin/trunk',
      conflictedFiles: ['f.txt'],
    });
  });

  it('rejects unsafe baseRef inputs and handles non-repo, unborn HEAD, missing baseRef, and aborted signals', async () => {
    const nonRepo = mkTempDir('git-conflict-nonrepo-');
    expect(await preflightMergeConflicts(nonRepo)).toMatchObject({
      status: 'unavailable',
      reason: 'not_a_git_repo',
      isShallow: false,
    });

    const emptyRepo = initRepo('main');
    expect(await preflightMergeConflicts(emptyRepo)).toMatchObject({
      status: 'unavailable',
      reason: 'no_head',
      isShallow: false,
    });

    writeAndCommit(emptyRepo, { 'a.txt': 'a\n' }, 'init');
    expect(
      await preflightMergeConflicts(emptyRepo, {
        baseRef: '--upload-pack=evil',
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'invalid_base_ref',
    });

    expect(
      await preflightMergeConflicts(emptyRepo, { baseRef: 'nonexistent' }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'base_ref_not_found',
    });

    const controller = new AbortController();
    controller.abort();
    expect(
      await preflightMergeConflicts(emptyRepo, { signal: controller.signal }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'aborted',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'aborts or times out an in-flight merge-tree git process',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'a.txt': 'base\n' }, 'base');
      git(repo, 'checkout', '-b', 'feat');
      writeAndCommit(repo, { 'a.txt': 'feat\n' }, 'feat');
      git(repo, 'checkout', 'main');
      writeAndCommit(repo, { 'a.txt': 'main\n' }, 'main');
      git(repo, 'checkout', 'feat');
      const slowEnv = fakeGitEnv(
        'case " $* " in *" merge-tree "*) sleep 5;; esac\nexec __REAL_GIT__ "$@"',
      );

      const timedOut = await preflightMergeConflicts(repo, {
        baseRef: 'main',
        timeoutMs: 80,
        env: slowEnv,
      });
      expect(timedOut).toMatchObject({
        status: 'unavailable',
        reason: 'timeout',
      });

      const controller = new AbortController();
      const abortedPromise = preflightMergeConflicts(repo, {
        baseRef: 'main',
        signal: controller.signal,
        env: slowEnv,
      });
      setTimeout(() => controller.abort(), 60);
      await expect(abortedPromise).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'aborted',
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'fails closed when merge-tree reports a non-UTF-8 conflict path',
    async () => {
      const repo = initRepo('main');
      const rawName = Buffer.from([0x61, 0xff, 0x2e, 0x74, 0x78, 0x74]);
      const rawPath = Buffer.concat([Buffer.from(`${repo}/`), rawName]);
      fs.writeFileSync(rawPath, 'base\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'base');
      git(repo, 'checkout', '-b', 'feat');
      fs.writeFileSync(rawPath, 'feat\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'feat');
      git(repo, 'checkout', 'main');
      fs.writeFileSync(rawPath, 'main\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'main');
      git(repo, 'checkout', 'feat');

      const result = await preflightMergeConflicts(repo, { baseRef: 'main' });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not classify a repository ownership error as an unborn HEAD',
    async () => {
      const repo = initRepo('main');
      writeAndCommit(repo, { 'a.txt': 'a\n' }, 'base');
      const ownershipEnv = fakeGitEnv(
        'case " $* " in *" rev-parse --verify HEAD^{commit} "*|*" symbolic-ref --quiet HEAD "*) echo "fatal: detected dubious ownership in repository" >&2; exit 128;; esac\nexec __REAL_GIT__ "$@"',
      );
      const result = await preflightMergeConflicts(repo, {
        baseRef: 'main',
        env: ownershipEnv,
      });
      expect(result).toMatchObject({
        status: 'unavailable',
        reason: 'error',
      });
    },
  );

  it('reports the resolved remote name for slash-named remote branches but not local branches', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'a.txt': 'base\n' }, 'base');
    git(repo, 'checkout', '-qb', 'release/2.0');
    writeAndCommit(repo, { 'a.txt': 'release\n' }, 'release');
    git(repo, 'checkout', '-q', 'main');
    writeAndCommit(repo, { 'a.txt': 'main\n' }, 'main2');
    git(
      repo,
      'update-ref',
      'refs/remotes/origin/release/2.0',
      git(repo, 'rev-parse', 'release/2.0'),
    );
    git(repo, 'checkout', '-qb', 'feature');
    writeAndCommit(repo, { 'a.txt': 'feature\n' }, 'feature');

    const remoteResult = await preflightMergeConflicts(repo, {
      baseRef: 'refs/remotes/origin/release/2.0',
    });
    expect(remoteResult).toMatchObject({
      status: 'conflicting',
      baseRef: 'origin/release/2.0',
      baseRefRemoteName: 'origin',
      conflictedFiles: ['a.txt'],
    });

    const localResult = await preflightMergeConflicts(repo, {
      baseRef: 'refs/heads/release/2.0',
    });
    expect(localResult).toMatchObject({
      status: 'conflicting',
      baseRef: 'release/2.0',
      conflictedFiles: ['a.txt'],
    });
    expect(localResult).not.toHaveProperty('baseRefRemoteName');
  });

  it('does not mark a local origin/... branch as a resolved remote ref', async () => {
    const repo = initRepo('main');
    writeAndCommit(repo, { 'a.txt': 'base\n' }, 'base');
    git(repo, 'checkout', '-qb', 'origin/release/2.0');
    writeAndCommit(repo, { 'a.txt': 'release\n' }, 'release');
    git(repo, 'checkout', '-q', 'main');
    writeAndCommit(repo, { 'a.txt': 'main\n' }, 'main2');
    git(repo, 'checkout', '-qb', 'feature');
    writeAndCommit(repo, { 'a.txt': 'feature\n' }, 'feature');

    const result = await preflightMergeConflicts(repo, {
      baseRef: 'origin/release/2.0',
    });
    expect(result).toMatchObject({
      status: 'conflicting',
      baseRef: 'origin/release/2.0',
      conflictedFiles: ['a.txt'],
    });
    expect(result).not.toHaveProperty('baseRefRemoteName');
  });

  it('prefers a matching refs/remotes branch over a shadowing local branch name', async () => {
    const repo = initRepo('main');
    const localSha = writeAndCommit(repo, { 'a.txt': 'base\n' }, 'base');
    git(repo, 'branch', 'upstream/main', localSha);
    const remoteSha = writeAndCommit(
      repo,
      { 'a.txt': 'upstream\n' },
      'upstream',
    );
    git(repo, 'update-ref', 'refs/remotes/upstream/main', remoteSha);
    git(repo, 'checkout', '-qb', 'feature', 'refs/heads/upstream/main');
    writeAndCommit(repo, { 'a.txt': 'feature\n' }, 'feature');

    const result = await preflightMergeConflicts(repo, {
      baseRef: 'upstream/main',
    });
    expect(result).toMatchObject({
      status: 'conflicting',
      baseRef: 'upstream/main',
      baseRefRemoteName: 'upstream',
      conflictedFiles: ['a.txt'],
    });
  });
});
