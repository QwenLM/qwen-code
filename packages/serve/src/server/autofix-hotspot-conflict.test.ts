/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeHotspotCollisionGroups,
  detectAutofixHotspotCollisions,
  isSafeGitBaseRef,
  listWorktreeChangedFiles,
} from './autofix-hotspot-conflict.js';

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('autofix-hotspot-conflict', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('computes deterministic connected components over shared hotspot files and isolates distinct repos', () => {
    const entries = [
      { prKey: 'github.com/org/repo#3', files: ['src/b.ts', 'src/only3.ts'] },
      {
        prKey: 'github.com/org/repo#1',
        files: ['src/app.ts', 'src/only1.ts'],
      },
      {
        prKey: 'github.com/org/repo#2',
        files: ['src/app.ts', 'src/b.ts'],
      },
      {
        prKey: 'github.com/org/repo#4',
        files: ['src/isolated.ts'],
      },
      {
        prKey: 'github.com/org/other#10',
        files: ['src/app.ts'],
      },
      {
        prKey: 'github.com/org/other#11',
        files: ['src/unique-other.ts'],
      },
    ];

    const forward = computeHotspotCollisionGroups(entries, {
      activePrKeys: new Set(['github.com/org/repo#2']),
    });
    const reversed = computeHotspotCollisionGroups([...entries].reverse(), {
      activePrKeys: new Set(['github.com/org/repo#2']),
    });

    expect(forward.collisionGroups).toEqual(reversed.collisionGroups);
    expect([...forward.groupKeyByPrKey.entries()].sort()).toEqual(
      [...reversed.groupKeyByPrKey.entries()].sort(),
    );

    expect(forward.collisionGroups).toHaveLength(1);
    const group = forward.collisionGroups[0]!;
    expect(group.groupKey).toMatch(/^hotspot:[0-9a-f]{12}$/);
    expect(group.prKeys).toEqual([
      'github.com/org/repo#1',
      'github.com/org/repo#2',
      'github.com/org/repo#3',
    ]);
    expect(group.sharedFiles).toEqual(['src/app.ts', 'src/b.ts']);
    expect(group.activePrKey).toBe('github.com/org/repo#2');

    expect(forward.groupKeyByPrKey.get('github.com/org/repo#1')).toBe(
      group.groupKey,
    );
    expect(forward.groupKeyByPrKey.get('github.com/org/repo#2')).toBe(
      group.groupKey,
    );
    expect(forward.groupKeyByPrKey.get('github.com/org/repo#3')).toBe(
      group.groupKey,
    );
    expect(forward.groupKeyByPrKey.has('github.com/org/repo#4')).toBe(false);
    expect(forward.groupKeyByPrKey.has('github.com/org/other#10')).toBe(false);
  });

  it('keeps collisionGroupKey stable when a new PR joins the same hotspot file', () => {
    const two = computeHotspotCollisionGroups([
      { prKey: 'github.com/org/repo#1', files: ['src/App.tsx'] },
      { prKey: 'github.com/org/repo#2', files: ['src/App.tsx'] },
    ]);
    const three = computeHotspotCollisionGroups([
      { prKey: 'github.com/org/repo#1', files: ['src/App.tsx'] },
      { prKey: 'github.com/org/repo#2', files: ['src/App.tsx'] },
      { prKey: 'github.com/org/repo#3', files: ['src/App.tsx', 'src/x.ts'] },
    ]);
    expect(two.groupKeyByPrKey.get('github.com/org/repo#1')).toBe(
      three.groupKeyByPrKey.get('github.com/org/repo#3'),
    );
  });

  it('validates base refs and filters malicious or escaping paths while sanitizing control chars in summaries', () => {
    const invalidRefs = [
      '',
      '-main',
      '--output=/tmp/pwn',
      'origin/main;rm -rf /',
      'origin/main..HEAD',
      '../etc/passwd',
      'refs/heads/.hidden',
      'refs/heads/branch.lock',
      'origin/main\n--exec',
      'origin/main@{0}',
      'origin/main~1',
      'origin/main^',
      'origin/main:file',
    ];
    for (const ref of invalidRefs) {
      expect(isSafeGitBaseRef(ref)).toBe(false);
    }
    expect(isSafeGitBaseRef('origin/main')).toBe(true);
    expect(isSafeGitBaseRef('main')).toBe(true);
    expect(isSafeGitBaseRef('release/v0.30')).toBe(true);

    const malicious = computeHotspotCollisionGroups([
      {
        prKey: 'github.com/org/repo#1',
        files: [
          '../escape.ts',
          '..\\escape.ts',
          'src\\..\\escape.ts',
          '\\\\server\\share\\file.ts',
          '/etc/passwd',
          'C:/Windows/win.ini',
          'src/a\x1b[31m-evil.ts',
        ],
      },
      {
        prKey: 'github.com/org/repo#2',
        files: [
          '../escape.ts',
          '..\\escape.ts',
          'src\\..\\escape.ts',
          '\\\\server\\share\\file.ts',
          '/etc/passwd',
          'C:/Windows/win.ini',
          'src/a\x1b[31m-evil.ts',
        ],
      },
    ]);
    expect(malicious.collisionGroups).toHaveLength(1);
    const shared = malicious.collisionGroups[0]!.sharedFiles;
    expect(shared).toHaveLength(1);
    // No escaping paths and no raw ESC control characters leak into summaries.
    expect(shared[0]).not.toContain('\x1b');
    expect(shared[0]).not.toContain('..');
    expect(shared[0]).toContain('src/a');
  });

  it('probes live git worktrees with spaces/unicode filenames and fails open on bad worktrees or refs', async () => {
    const root = makeTempDir('hotspot-git-');
    const mainRepo = path.join(root, 'repo');
    mkdirSync(mainRepo, { recursive: true });
    runGitSync(mainRepo, ['init', '-b', 'main']);
    mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    mkdirSync(path.join(mainRepo, 'docs'), { recursive: true });
    writeFileSync(path.join(mainRepo, 'src/app.ts'), 'export const v = 0;\n');
    writeFileSync(path.join(mainRepo, 'docs/my design 设计.md'), 'v0\n');
    writeFileSync(path.join(mainRepo, 'src/solo.ts'), 'export const s = 0;\n');
    runGitSync(mainRepo, ['add', '.']);
    runGitSync(mainRepo, ['commit', '-m', 'init']);

    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    const wt3 = path.join(root, 'wt-3');
    runGitSync(mainRepo, ['worktree', 'add', '-b', 'pr-1', wt1, 'main']);
    runGitSync(mainRepo, ['worktree', 'add', '-b', 'pr-2', wt2, 'main']);
    runGitSync(mainRepo, ['worktree', 'add', '-b', 'pr-3', wt3, 'main']);

    writeFileSync(path.join(wt1, 'docs/my design 设计.md'), 'v1\n');
    runGitSync(wt1, ['add', '.']);
    runGitSync(wt1, ['commit', '-m', 'pr1']);

    writeFileSync(path.join(wt2, 'docs/my design 设计.md'), 'v2\n');
    writeFileSync(path.join(wt2, 'src/app.ts'), 'export const v = 2;\n');
    runGitSync(wt2, ['add', '.']);
    runGitSync(wt2, ['commit', '-m', 'pr2']);

    writeFileSync(path.join(wt3, 'src/solo.ts'), 'export const s = 3;\n');
    runGitSync(wt3, ['add', '.']);
    runGitSync(wt3, ['commit', '-m', 'pr3']);

    // A fourth worktree renames src/solo.ts -> src/solo-renamed.ts; with
    // --no-renames both old and new paths appear so the collision with wt3 on
    // src/solo.ts is caught.
    const wtRename = path.join(root, 'wt-rename');
    runGitSync(mainRepo, [
      'worktree',
      'add',
      '-b',
      'pr-rename',
      wtRename,
      'main',
    ]);
    runGitSync(wtRename, ['mv', 'src/solo.ts', 'src/solo-renamed.ts']);
    runGitSync(wtRename, ['commit', '-m', 'rename solo']);

    // Direct listWorktreeChangedFiles fails open on bad ref / bad path / non-git dir.
    expect(
      await listWorktreeChangedFiles({
        worktreePath: wt1,
        baseRef: '--output=/tmp/evil',
      }),
    ).toBeUndefined();
    expect(
      await listWorktreeChangedFiles({
        worktreePath: 'relative/path',
        baseRef: 'main',
      }),
    ).toBeUndefined();
    expect(
      await listWorktreeChangedFiles({
        worktreePath: path.join(root, 'does-not-exist'),
        baseRef: 'main',
      }),
    ).toBeUndefined();

    const result = await detectAutofixHotspotCollisions(
      [
        {
          prKey: 'github.com/org/repo#1',
          worktreePath: wt1,
          baseRef: 'main',
        },
        {
          prKey: 'github.com/org/repo#2',
          worktreePath: wt2,
          baseRef: 'main',
        },
        {
          prKey: 'github.com/org/repo#3',
          worktreePath: wt3,
          baseRef: 'main',
        },
        {
          // Broken worktree must fail open without breaking #1/#2 grouping.
          prKey: 'github.com/org/repo#4',
          worktreePath: path.join(root, 'missing-wt'),
          baseRef: 'main',
        },
        {
          prKey: 'github.com/org/repo#5',
          worktreePath: wtRename,
          baseRef: 'main',
        },
      ],
      { defaultBaseRef: 'main' },
    );

    expect(result.collisionGroups).toHaveLength(2);
    expect(result.collisionGroups.map((g) => g.prKeys)).toEqual(
      expect.arrayContaining([
        ['github.com/org/repo#1', 'github.com/org/repo#2'],
        ['github.com/org/repo#3', 'github.com/org/repo#5'],
      ]),
    );
    const docsGroup = result.collisionGroups.find((g) =>
      g.prKeys.includes('github.com/org/repo#1'),
    )!;
    expect(docsGroup.sharedFiles).toEqual(['docs/my design 设计.md']);
    const renameGroup = result.collisionGroups.find((g) =>
      g.prKeys.includes('github.com/org/repo#3'),
    )!;
    expect(renameGroup.sharedFiles).toEqual(['src/solo.ts']);
    expect(result.groupKeyByPrKey.has('github.com/org/repo#4')).toBe(false);
  });

  it('fails open on runner timeout, abort, or exception without blocking healthy PRs', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await listWorktreeChangedFiles({
      worktreePath: os.tmpdir(),
      baseRef: 'main',
      signal: controller.signal,
    });
    expect(aborted).toBeUndefined();

    const detected = await detectAutofixHotspotCollisions(
      [
        { prKey: 'github.com/org/repo#1', worktreePath: '/wt/1' },
        { prKey: 'github.com/org/repo#2', worktreePath: '/wt/2' },
        { prKey: 'github.com/org/repo#3', worktreePath: '/wt/3' },
      ],
      {
        listChangedFiles: async ({ worktreePath }) => {
          if (worktreePath === '/wt/3') {
            throw new Error('ETIMEDOUT');
          }
          return ['packages/cli/src/index.ts'];
        },
      },
    );
    expect(detected.collisionGroups).toHaveLength(1);
    expect(detected.collisionGroups[0]!.prKeys).toEqual([
      'github.com/org/repo#1',
      'github.com/org/repo#2',
    ]);
    expect(detected.groupKeyByPrKey.has('github.com/org/repo#3')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'fails open when real git subprocess exceeds timeout',
    async () => {
      const binDir = makeTempDir('hotspot-fake-git-');
      const workDir = makeTempDir('hotspot-fake-wt-');
      const fakeGit = path.join(binDir, 'git');
      writeFileSync(fakeGit, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });

      const started = Date.now();
      const files = await listWorktreeChangedFiles({
        worktreePath: workDir,
        baseRef: 'origin/main',
        timeoutMs: 100,
        env: { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
      });
      const elapsedMs = Date.now() - started;
      expect(files).toBeUndefined();
      expect(elapsedMs).toBeLessThan(3000);
    },
  );
});
