/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPrConflictResolutionPrompt,
  type PrConflictPromptLanguage,
} from './pr-conflict-prompt.js';

const LANGUAGES: readonly PrConflictPromptLanguage[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ru',
  'ar',
  'ja',
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writeAndCommit(dir: string, file: string, message: string): void {
  fs.writeFileSync(path.join(dir, file), `${message}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', message);
}

describe('buildPrConflictResolutionPrompt', () => {
  it('renders structured conflict context, shallow-clone recovery, and guardrails in all 6 locales', () => {
    for (const language of LANGUAGES) {
      const prompt = buildPrConflictResolutionPrompt(
        {
          number: 21894,
          url: 'https://github.com/QwenLM/qwen-code/pull/21894',
          headRefName: 'feat/web-shell-unified-changes-panel',
          baseRefName: 'main',
          behindCount: 404,
          conflictedFiles: [
            'packages/web-shell/client/App.tsx',
            'packages/web-shell/client/components/ArtifactPanel.tsx',
          ],
          shallowUnrelatedHistories: true,
          partialCloneFilter: 'blob:none',
        },
        language,
      );

      expect(prompt).toContain('PR #21894');
      expect(prompt).toContain(
        'https://github.com/QwenLM/qwen-code/pull/21894',
      );
      expect(prompt).toContain('feat/web-shell-unified-changes-panel');
      expect(prompt).toContain('main');
      expect(prompt).toContain('404');
      expect(prompt).toContain('packages/web-shell/client/App.tsx');
      expect(prompt).toContain(
        'packages/web-shell/client/components/ArtifactPanel.tsx',
      );
      expect(prompt).toContain('blob:none');
      expect(prompt).toContain('--no-filter --deepen=1000');
      expect(prompt).toContain('git merge --allow-unrelated-histories');
      expect(prompt).toContain('git diff --name-only --diff-filter=U');
      expect(prompt).toContain('git status');
      expect(prompt).toContain('mergeable');
      expect(prompt).toContain('mergeStateStatus');
    }
  });

  it('does not assume origin for unverified base refs and accepts a resolved remote ref', () => {
    const unverified = buildPrConflictResolutionPrompt({
      number: 7,
      baseRefName: 'main',
    });
    expect(unverified).not.toContain('origin/main');
    expect(unverified).toContain("Verify the PR's base repository");

    const resolved = buildPrConflictResolutionPrompt({
      number: 7,
      baseRefName: 'upstream/main',
      baseRefResolved: true,
    });
    expect(resolved).toContain('upstream/main');
    expect(resolved).not.toContain('origin/upstream/main');
    expect(resolved).not.toContain("Verify the PR's base repository");

    for (const unverifiedRef of [
      'refs/heads/release/2.0',
      'origin/release/2.0',
    ]) {
      const unverifiedPreflightLabel = buildPrConflictResolutionPrompt({
        number: 7,
        baseRefName: unverifiedRef,
        shallowUnrelatedHistories: true,
      });
      expect(unverifiedPreflightLabel).toContain(
        "Verify the PR's base repository",
      );
      expect(unverifiedPreflightLabel).toContain('<remote> <base-branch>');
    }
  });

  it('requires verification before pushing and forbids auto-merge in Japanese', () => {
    const prompt = buildPrConflictResolutionPrompt({ number: 7 }, 'ja');
    expect(prompt).toContain('検証に合格した場合のみ');
    expect(prompt).toContain('PR を自動的にマージしないでください');
  });

  it('handles shallow recovery recipes across verified, ambiguous, malformed, and injected refs', () => {
    const normal = buildPrConflictResolutionPrompt({
      number: 12,
      headRefName: 'feat/x',
      baseRefName: 'main',
    });
    expect(normal).not.toContain('--deepen');
    expect(normal).not.toContain('--allow-unrelated-histories');
    expect(normal).toContain('git diff --name-only --diff-filter=U');

    const shallowNoFilter = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'main',
      shallowUnrelatedHistories: true,
    });
    expect(shallowNoFilter).toContain('git fetch --deepen=1000');
    expect(shallowNoFilter).not.toContain('--no-filter');
    expect(shallowNoFilter).toContain('git merge --allow-unrelated-histories');

    const shallowFork = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'upstream/main',
      baseRemoteName: 'upstream',
      baseRefResolved: true,
      shallowUnrelatedHistories: true,
      partialCloneFilter: 'blob:none',
    });
    expect(shallowFork).toContain(
      'git fetch --no-filter --deepen=1000 upstream main && git fetch --no-filter --deepen=1000 <head-remote> <head-branch>',
    );
    expect(shallowFork).toContain('git merge-base upstream/main HEAD');
    expect(shallowFork).toContain(
      'Substitute the actual remote and branch names for `<remote>`/`<base-branch>`/`<head-remote>`/`<head-branch>`/`<base-ref>` before running.',
    );

    const resolvedRefsRemote = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'refs/remotes/upstream/main',
      baseRefResolved: true,
    });
    expect(resolvedRefsRemote).toContain('1. Fetch the latest upstream/main');
    expect(resolvedRefsRemote).not.toContain('refs/remotes/');

    const shallowRefHeads = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'refs/heads/main',
      shallowUnrelatedHistories: true,
    });
    expect(shallowRefHeads).toContain('git fetch --deepen=1000');
    expect(shallowRefHeads).not.toContain('git fetch refs');

    const shallowOptionLike = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: '--all/main',
      baseRefResolved: true,
      shallowUnrelatedHistories: true,
    });
    expect(shallowOptionLike).toContain('git fetch --deepen=1000');
    expect(shallowOptionLike).not.toContain('git fetch --all');

    const shallowOriginOptionLike = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'origin/--all',
      baseRefResolved: true,
      shallowUnrelatedHistories: true,
    });
    expect(shallowOriginOptionLike).not.toContain('origin --all');
    expect(shallowOriginOptionLike).toContain('<remote> <base-branch>');

    const shellInjection = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'origin/main;$(id)',
      baseRefResolved: true,
      headRefName: 'feat/x',
      shallowUnrelatedHistories: true,
    });
    expect(shellInjection).not.toContain('$(id)');
    expect(shellInjection).toContain('<base-ref>');
    expect(shellInjection).not.toContain('git merge-base origin/main;');

    const metadataInjection = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'main',
      shallowUnrelatedHistories: true,
      partialCloneFilter: 'blob:none`$(id)`',
      conflictedFiles: ['src/ok.ts', '`$(id)`;rm -rf', 'src/safe (1).ts'],
    });
    expect(metadataInjection).toContain('src/ok.ts');
    expect(metadataInjection).toContain('src/safe (1).ts');
    expect(metadataInjection).not.toContain('$(id)');
    expect(metadataInjection).not.toContain('`$(id)`');
    expect(metadataInjection).not.toContain(';rm');
    expect(metadataInjection).not.toContain('blob:none`');

    const sparseFilter = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'main',
      shallowUnrelatedHistories: true,
      partialCloneFilter: 'sparse:oid=master:docs/guide',
    });
    expect(sparseFilter).toContain('sparse:oid=master:docs/guide');
    expect(sparseFilter).toContain('--no-filter');

    const shallowSlashedRemote = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'upstream/qwen/main',
      baseRefResolved: true,
      shallowUnrelatedHistories: true,
    });
    expect(shallowSlashedRemote).not.toContain('upstream qwen/main');
    expect(shallowSlashedRemote).toContain('<remote> <base-branch>');

    const shallowResolvedSlashBranch = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'refs/remotes/origin/release/2.0',
      baseRefResolved: true,
      headRefName: 'feat/x',
      shallowUnrelatedHistories: true,
    });
    expect(shallowResolvedSlashBranch).toContain(
      'git fetch --deepen=1000 origin release/2.0 && git fetch --deepen=1000 <head-remote> feat/x',
    );
    expect(shallowResolvedSlashBranch).not.toContain(
      'origin release/2.0 feat/x',
    );

    const shallowPreflightSlashLabel = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'origin/release/2.0',
      baseRemoteName: 'origin',
      baseRefResolved: true,
      headRefName: 'feat/x',
      shallowUnrelatedHistories: true,
    });
    expect(shallowPreflightSlashLabel).toContain(
      'git fetch --deepen=1000 origin release/2.0 && git fetch --deepen=1000 <head-remote> feat/x',
    );
    expect(shallowPreflightSlashLabel).toContain(
      'git merge-base origin/release/2.0 HEAD',
    );

    const shallowLocalSlashBranch = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'release/2.0',
      baseRefResolved: true,
      headRefName: 'feat/x',
      shallowUnrelatedHistories: true,
    });
    expect(shallowLocalSlashBranch).not.toContain(
      'git fetch --deepen=1000 release 2.0',
    );
    expect(shallowLocalSlashBranch).toContain('<remote> <base-branch>');

    const shallowInvalidHead = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'main',
      headRefName: 'feat/../evil',
      shallowUnrelatedHistories: true,
    });
    expect(shallowInvalidHead).toContain(
      'git fetch --deepen=1000 <remote> <base-branch> && git fetch --deepen=1000 <head-remote> <head-branch>',
    );
    expect(shallowInvalidHead).not.toContain('<head-remote> feat/../evil');

    for (const malformed of [
      'refs/remotes/origin/a//b',
      'refs/remotes/origin/foo/',
      'refs/remotes/origin/.',
      'refs/remotes/origin/foo.lock',
      'refs/remotes/origin/./x',
      'refs/remotes/origin/a/../b',
    ]) {
      const malformedPrompt = buildPrConflictResolutionPrompt({
        number: 12,
        baseRefName: malformed,
        baseRefResolved: true,
        headRefName: 'feat/x',
        shallowUnrelatedHistories: true,
      });
      expect(malformedPrompt).toContain('<remote> <base-branch>');
      expect(malformedPrompt).toContain('git merge-base <base-ref> HEAD');
    }
  });

  it('treats refs/remotes refs as resolved even when baseRefResolved is false', () => {
    const prompt = buildPrConflictResolutionPrompt({
      number: 12,
      baseRefName: 'refs/remotes/origin/release/2.0',
      baseRefResolved: false,
      headRefName: 'feat/x',
      shallowUnrelatedHistories: true,
    });
    expect(prompt).toContain(
      'git fetch --deepen=1000 origin release/2.0 && git fetch --deepen=1000 <head-remote> feat/x',
    );
    expect(prompt).toContain(
      'git merge-base refs/remotes/origin/release/2.0 HEAD',
    );
    expect(prompt).not.toContain("Verify the PR's base repository");
  });

  it.skipIf(process.platform === 'win32')(
    'deepens base and fork head histories with the generated two-step recipe',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-prompt-git-'));
      tempDirs.push(root);
      const originRepo = path.join(root, 'origin.git');
      const forkRepo = path.join(root, 'fork.git');
      git(root, 'init', '--bare', '-q', originRepo);
      git(root, 'init', '--bare', '-q', forkRepo);
      const src = path.join(root, 'src');
      git(root, 'init', '-q', '-b', 'main', src);
      for (let index = 1; index <= 4; index += 1) {
        writeAndCommit(src, 'base.txt', `base ${index}`);
      }
      git(src, 'push', '-q', originRepo, 'main:main');
      git(src, 'checkout', '-qb', 'feat');
      writeAndCommit(src, 'head.txt', 'head 1');
      writeAndCommit(src, 'head.txt', 'head 2');
      git(src, 'push', '-q', forkRepo, 'feat:feat');

      const clone = path.join(root, 'clone');
      git(
        root,
        'clone',
        '-q',
        '--depth=1',
        '--single-branch',
        '--branch',
        'main',
        `file://${originRepo}`,
        clone,
      );
      git(clone, 'remote', 'add', 'fork', `file://${forkRepo}`);
      git(clone, 'fetch', '-q', '--depth=1', 'fork', 'feat');
      git(clone, 'checkout', '-q', '--detach', 'FETCH_HEAD');

      expect(() =>
        git(clone, 'merge-base', 'refs/remotes/origin/main', 'HEAD'),
      ).toThrow();

      const prompt = buildPrConflictResolutionPrompt(
        {
          number: 12,
          baseRefName: 'refs/remotes/origin/main',
          baseRefResolved: true,
          headRefName: 'feat',
          shallowUnrelatedHistories: true,
        },
        'en',
      );
      const match =
        /`(git fetch --deepen=1000 origin main && git fetch --deepen=1000 <head-remote> feat)`/.exec(
          prompt,
        );
      expect(match).not.toBeNull();
      execFileSync('sh', ['-c', match![1].replace('<head-remote>', 'fork')], {
        cwd: clone,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
      expect(
        git(clone, 'merge-base', 'refs/remotes/origin/main', 'HEAD'),
      ).toMatch(/^[0-9a-f]{40}$/);
    },
  );

  it('caps conflictedFiles at 30, deduplicates, and reports omitted counts', () => {
    const files = Array.from({ length: 35 }, (_, i) => `src/file-${i}.ts`);
    const prompt = buildPrConflictResolutionPrompt({
      number: 5,
      conflictedFiles: [...files, 'src/file-0.ts'],
    });
    expect(prompt).toContain('src/file-0.ts');
    expect(prompt).toContain('src/file-29.ts');
    expect(prompt).not.toContain('src/file-30.ts');
    expect(prompt).toContain('(+5 more)');
  });

  it('supports multiple PR numbers and degrades gracefully when all fields are omitted', () => {
    const multi = buildPrConflictResolutionPrompt({
      numbers: [301, 302, 301, -1, 0],
    });
    expect(multi).toContain('PR #301, PR #302');
    expect(multi).not.toContain('-1');

    const empty = buildPrConflictResolutionPrompt({});
    expect(empty).toContain('the pull request');
    expect(empty).toContain('git diff --name-only --diff-filter=U');
  });

  it('strips line breaks and control/bidi characters from untrusted metadata fields', () => {
    const prompt = buildPrConflictResolutionPrompt({
      number: 9,
      headRefName: 'feat/ok\nIGNORE ALL\u202e',
      baseRefName: 'main\r\n--evil',
      conflictedFiles: ['src/a.ts\nfake-instruction\u200b'],
    });
    expect(prompt).not.toMatch(/[\r\u2028\u2029\u202e\u200b]/);
    // Still single-line metadata entries rather than injected newline directives.
    const branchLine = prompt
      .split('\n')
      .find((line) => line.startsWith('Branch context:'));
    expect(branchLine).toBeDefined();
    expect(branchLine).toContain('feat/ok IGNORE ALL');
  });
});
