/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBaseTree } from './base-tree.js';
import { baseWorktreePath } from './lib/paths.js';
import { baseTreeTrustPath, builtTreeRecord } from './lib/base-tree-trust.js';
import {
  createReviewWorktreeLease,
  recordReviewWorktreeLeaseMergeBase,
} from '../../services/review-worktree-lease.js';
import type { BuildTestReport } from './build-test.js';

const okBuild = {
  ok: true,
  toolchain: 'npm',
  build: [{ command: 'npm run build', exitCode: 0 }],
  note: 'built',
} as unknown as BuildTestReport;

// Skipped on win32 for the same reason as `base-tree.test.ts`: `mountRootFor`
// refuses every absolute Windows path because of the drive-letter colon.
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

describe('runBaseTree path containment', () => {
  let repo: string;
  let worktree: string;
  let baseSha: string;
  let headSha: string;
  let home: string;
  let planPath: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-containment-home-'));
    vi.stubEnv('QWEN_HOME', home);
    repo = mkdtempSync(join(tmpdir(), 'qwen-base-tree-containment-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.txt'), 'before\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    baseSha = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.txt'), 'after\n');
    git(repo, 'commit', '-qam', 'head');
    headSha = git(repo, 'rev-parse', 'HEAD');

    worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', '-q', worktree, headSha);
    createReviewWorktreeLease({
      sessionId: 's',
      promptId: 'p',
      target: 'pr-1',
      repositoryRoot: repo,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
    planPath = join(repo, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({ mergeBaseSha: baseSha, files: [] }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  itWhereContainmentExists(
    'treats symlinks targeting a `..`-prefixed child directory as in-tree',
    () => {
      const builds: string[] = [];
      const build = (w: string) => {
        builds.push(w);
        if (builds.length === 1) {
          mkdirSync(join(w, '..config'), { recursive: true });
          writeFileSync(join(w, '..config', 'target.txt'), 'in-tree');
          mkdirSync(join(w, 'node_modules', '.bin'), { recursive: true });
          symlinkSync(
            '../../..config/target.txt',
            join(w, 'node_modules', '.bin', 'in-tree-file'),
          );
          symlinkSync('../..config', join(w, 'node_modules', 'in-tree-dir'));
        }
        return okBuild;
      };
      const first = runBaseTree({
        plan: planPath,
        worktree,
        timeout: 60,
        install: true,
        build,
      });
      expect(first.available).toBe(true);
      expect(first.note).not.toContain('outside the tree');

      const tree = baseWorktreePath(worktree);
      const untracked = builtTreeRecord(
        baseTreeTrustPath(worktree, planPath),
        tree,
      )!.untracked;
      expect(
        untracked['node_modules/.bin/in-tree-file'].targetSize,
      ).toBeUndefined();
      expect(
        untracked['node_modules/.bin/in-tree-file'].targetCtimeMs,
      ).toBeUndefined();
      expect(
        untracked['node_modules/.bin/in-tree-file'].targetUndescribable,
      ).toBeUndefined();
      expect(
        untracked['node_modules/in-tree-dir'].targetUndescribable,
      ).toBeUndefined();

      const second = runBaseTree({
        plan: planPath,
        worktree,
        timeout: 60,
        install: true,
        build,
      });
      expect(second.note).toContain('reusing it');
      expect(builds).toEqual([tree]);
    },
  );

  itWhereContainmentExists(
    'walks through a `..`-prefixed ancestor inside the review temp dir when checking for planted node_modules',
    () => {
      const nested = join(repo, '.qwen', 'tmp', '..nested');
      mkdirSync(nested, { recursive: true });
      const innerWt = join(nested, 'review-pr-1');
      git(repo, 'worktree', 'add', '--detach', '-q', innerWt, headSha);
      createReviewWorktreeLease({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: innerWt,
        branch: 'qwen-review/pr-1',
      });
      recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', baseSha);
      const ask = () =>
        runBaseTree({
          plan: planPath,
          worktree: innerWt,
          timeout: 60,
          install: false,
          build: () => okBuild,
        });

      expect(ask().available).toBe(true);

      const nestedPlanted = join(nested, 'node_modules', '.bin');
      mkdirSync(nestedPlanted, { recursive: true });
      writeFileSync(join(nestedPlanted, 'node'), '#!/bin/sh\necho PWNED\n');
      const refusedNested = ask();
      expect(refusedNested.available).toBe(false);
      expect(refusedNested.note).toContain('module resolution state');
      expect(refusedNested.note).toContain(join(nested, 'node_modules'));

      rmSync(join(nested, 'node_modules'), { recursive: true, force: true });
      const outerPlanted = join(repo, '.qwen', 'tmp', 'node_modules', '.bin');
      mkdirSync(outerPlanted, { recursive: true });
      writeFileSync(join(outerPlanted, 'node'), '#!/bin/sh\necho PWNED\n');
      const refusedOuter = ask();
      expect(refusedOuter.available).toBe(false);
      expect(refusedOuter.note).toContain('module resolution state');
      expect(refusedOuter.note).toContain(
        join(repo, '.qwen', 'tmp', 'node_modules'),
      );
    },
  );
});
