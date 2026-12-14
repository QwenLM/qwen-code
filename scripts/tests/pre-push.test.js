/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildOfflineEnv,
  parsePrePushRefs,
  resolveBaseRef,
  selectTargetHeads,
} from '../pre-push.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ZERO_SHA = '0'.repeat(40);

function makeLines(count, prefix = 'export const v') {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(`${prefix}${i} = ${i};`);
  }
  return `${out.join('\n')}\n`;
}

function makeGitEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function setupFixtureRepo(tmp, { initialBranch = 'main' } = {}) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: tmp,
      encoding: 'utf8',
      env: makeGitEnv(),
    }).trim();

  mkdirSync(join(tmp, '.husky'), { recursive: true });
  mkdirSync(join(tmp, 'scripts'), { recursive: true });
  mkdirSync(join(tmp, '.github/scripts'), { recursive: true });
  mkdirSync(join(tmp, 'packages/cli/src'), { recursive: true });

  copyFileSync(
    resolve(REPO_ROOT, '.husky/pre-push'),
    join(tmp, '.husky/pre-push'),
  );
  copyFileSync(
    resolve(REPO_ROOT, 'scripts/pre-push.mjs'),
    join(tmp, 'scripts/pre-push.mjs'),
  );
  copyFileSync(
    resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs'),
    join(tmp, 'scripts/ts-file-size-ratchet.mjs'),
  );
  copyFileSync(
    resolve(REPO_ROOT, '.github/scripts/check-test-file-size.mjs'),
    join(tmp, '.github/scripts/check-test-file-size.mjs'),
  );
  copyFileSync(
    resolve(REPO_ROOT, '.github/scripts/check-test-growth.mjs'),
    join(tmp, '.github/scripts/check-test-growth.mjs'),
  );

  git('init', '-b', initialBranch);
  writeFileSync(
    join(tmp, 'packages/cli/src/huge-prod.ts'),
    makeLines(5100, 'export const p'),
  );
  writeFileSync(
    join(tmp, 'packages/cli/src/huge-suite.test.ts'),
    makeLines(2600, 'export const t'),
  );
  writeFileSync(
    join(tmp, 'packages/cli/src/small.ts'),
    makeLines(10, 'export const s'),
  );
  git('add', '.');
  git('commit', '-m', 'base');

  return { git };
}

describe('pre-push helper unit tests', () => {
  it('parses pre-push ref lines and filters deletions, main pushes, and tags', () => {
    const refs = parsePrePushRefs(
      [
        `refs/heads/feat/a ${'a'.repeat(40)} refs/heads/feat/a ${ZERO_SHA}`,
        `(delete) ${ZERO_SHA} refs/heads/old ${'b'.repeat(40)}`,
        `refs/heads/main ${'c'.repeat(40)} refs/heads/main ${'d'.repeat(40)}`,
        `refs/tags/v1.0.0 ${'e'.repeat(40)} refs/tags/v1.0.0 ${ZERO_SHA}`,
        `refs/heads/feat/dup ${'a'.repeat(40)} refs/heads/feat/dup ${ZERO_SHA}`,
      ].join('\n'),
    );
    expect(refs).toHaveLength(5);
    expect(selectTargetHeads(refs)).toEqual(['a'.repeat(40)]);
    expect(
      selectTargetHeads([
        {
          localRef: '(delete)',
          localSha: ZERO_SHA,
          remoteRef: 'refs/heads/old',
          remoteSha: 'b'.repeat(40),
        },
      ]),
    ).toEqual([]);
    expect(selectTargetHeads([])).toEqual([]);
  });

  it('checks pushes whose destination is a feature branch even when the source is main or a tag', () => {
    expect(
      selectTargetHeads([
        {
          localRef: 'refs/heads/main',
          localSha: 'c'.repeat(40),
          remoteRef: 'refs/heads/feat/from-main',
          remoteSha: ZERO_SHA,
        },
        {
          localRef: 'refs/tags/v1.0.0',
          localSha: 'e'.repeat(40),
          remoteRef: 'refs/heads/feat/from-tag',
          remoteSha: ZERO_SHA,
        },
      ]),
    ).toEqual(['c'.repeat(40), 'e'.repeat(40)]);
  });

  it('resolves the base to a commit SHA and reports which candidate won', () => {
    expect(
      resolveBaseRef((...args) => {
        if (args.includes('refs/remotes/upstream/main^{commit}')) return 'up';
        if (args.includes('refs/remotes/origin/main^{commit}')) return 'org';
        throw new Error('missing');
      }),
    ).toEqual({ sha: 'up', rev: 'refs/remotes/upstream/main^{commit}' });

    expect(
      resolveBaseRef((...args) => {
        if (args.includes('refs/remotes/origin/main^{commit}')) return 'abc';
        throw new Error('missing');
      }),
    ).toEqual({ sha: 'abc', rev: 'refs/remotes/origin/main^{commit}' });

    expect(
      resolveBaseRef((...args) => {
        if (args.includes('refs/heads/main^{commit}')) return 'def';
        throw new Error('missing');
      }),
    ).toEqual({ sha: 'def', rev: 'refs/heads/main^{commit}' });

    expect(
      resolveBaseRef(() => {
        throw new Error('missing');
      }),
    ).toBeNull();
  });

  it('resolves the base to the branch commit when a same-named tag shadows it', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pre-push-ambiguous-base-'));
    try {
      const { git } = setupFixtureRepo(tmp);
      const tagged = git('rev-parse', 'HEAD');
      writeFileSync(
        join(tmp, 'packages/cli/src/small.ts'),
        makeLines(12, 'export const s'),
      );
      git('commit', '-am', 'branch tip');
      const branchTip = git('rev-parse', 'HEAD');
      git('tag', 'main', tagged);
      expect(branchTip).not.toBe(tagged);
      expect(resolveBaseRef((...args) => git(...args))).toEqual({
        sha: branchTip,
        rev: 'refs/heads/main^{commit}',
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('strips GitHub/CI environment variables so child guards stay offline', () => {
    const clean = buildOfflineEnv({
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'secret-token',
      GITHUB_REPOSITORY: 'QwenLM/qwen-code',
      GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: '/tmp/summary',
      PR_NUMBER: '42',
      BASE_SHA: 'old',
      HEAD_SHA: 'new',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.GIT_NO_LAZY_FETCH).toBe('1');
    expect(clean.GIT_ALLOW_PROTOCOL).toBe('none');
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.GITHUB_REPOSITORY).toBeUndefined();
    expect(clean.GITHUB_ACTIONS).toBeUndefined();
    expect(clean.GITHUB_STEP_SUMMARY).toBeUndefined();
    expect(clean.PR_NUMBER).toBeUndefined();
    expect(clean.BASE_SHA).toBeUndefined();
    expect(clean.HEAD_SHA).toBeUndefined();
  });
});

describe('pre-push end-to-end file-size guard', () => {
  it('passes small edits, blocks oversized prod (>+30) and test (>+50) growth, and supports bypass and skip cases', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pre-push-guard-'));
    try {
      const { git } = setupFixtureRepo(tmp);
      const baseSha = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/main', baseSha);

      // 1. Small edit on a feature branch -> passes silently
      git('checkout', '-b', 'feat/check');
      writeFileSync(
        join(tmp, 'packages/cli/src/small.ts'),
        makeLines(25, 'export const s'),
      );
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-prod.ts'),
        makeLines(5110, 'export const p'),
      );
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-suite.test.ts'),
        makeLines(2610, 'export const t'),
      );
      git('commit', '-am', 'small edits within budget');
      const okSha = git('rev-parse', 'HEAD');

      const runPrePush = (stdin, extraEnv = {}) =>
        spawnSync(process.execPath, [join(tmp, 'scripts/pre-push.mjs')], {
          cwd: tmp,
          encoding: 'utf8',
          input: stdin,
          env: {
            ...process.env,
            // Deliberately set GitHub env vars to prove offline execution.
            GITHUB_TOKEN: 'invalid-token-must-not-be-used',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            ...extraEnv,
          },
        });

      const passRes = runPrePush(
        `refs/heads/feat/check ${okSha} refs/heads/feat/check ${ZERO_SHA}\n`,
      );
      expect(passRes.status, passRes.stderr).toBe(0);

      // 2. Grow oversized production file by > +30 -> blocked
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-prod.ts'),
        makeLines(5140, 'export const p'),
      );
      git('commit', '-am', 'grow oversized prod');
      const badProdSha = git('rev-parse', 'HEAD');

      const failProd = runPrePush(
        `refs/heads/feat/check ${badProdSha} refs/heads/feat/check ${ZERO_SHA}\n`,
      );
      expect(failProd.status).toBe(1);
      expect(failProd.stdout).toContain(
        '::error file=packages/cli/src/huge-prod.ts',
      );

      // 3. Grow oversized test file by > +50 as well -> blocks and reports both
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-suite.test.ts'),
        makeLines(2660, 'export const t'),
      );
      git('commit', '-am', 'grow oversized test');
      const badBothSha = git('rev-parse', 'HEAD');

      const failBoth = runPrePush(
        `refs/heads/feat/check ${badBothSha} refs/heads/feat/check ${ZERO_SHA}\n`,
      );
      expect(failBoth.status).toBe(1);
      expect(failBoth.stdout).toContain(
        '::error file=packages/cli/src/huge-prod.ts',
      );
      expect(failBoth.stdout).toContain(
        '::error file=packages/cli/src/huge-suite.test.ts',
      );
      // The failure names the base that was actually selected, and the remedy
      // that refreshes it.
      expect(failBoth.stderr).toContain('refs/remotes/origin/main');
      expect(failBoth.stderr).toContain('git fetch origin main');

      // 4. Bypass via SKIP_PRE_PUSH_FILE_SIZE_CHECK=1 -> exits 0
      const bypassRes = runPrePush(
        `refs/heads/feat/check ${badBothSha} refs/heads/feat/check ${ZERO_SHA}\n`,
        { SKIP_PRE_PUSH_FILE_SIZE_CHECK: '1' },
      );
      expect(bypassRes.status, bypassRes.stderr).toBe(0);

      // 5. Already-up-to-date push: git still runs the hook but feeds it empty
      // stdin, and nothing is being transferred, so a violating HEAD must not
      // re-block a push the developer already bypassed.
      const upToDateRes = runPrePush('');
      expect(upToDateRes.status, upToDateRes.stderr).toBe(0);
      expect(upToDateRes.stdout).toBe('');

      // 6. Branch deletion (zero SHA) -> exits 0 silently
      const deleteRes = runPrePush(
        `(delete) ${ZERO_SHA} refs/heads/feat/check ${badBothSha}\n`,
      );
      expect(deleteRes.status, deleteRes.stderr).toBe(0);
      expect(deleteRes.stdout).toBe('');

      // 7. Pushing main itself -> exits 0 silently
      const pushMainRes = runPrePush(
        `refs/heads/main ${badBothSha} refs/heads/main ${baseSha}\n`,
      );
      expect(pushMainRes.status, pushMainRes.stderr).toBe(0);
      expect(pushMainRes.stdout).toBe('');

      // 8. `.husky/pre-push` hook wrapper prints emergency bypass guidance
      const hookContent = readFileSync(
        resolve(REPO_ROOT, '.husky/pre-push'),
        'utf8',
      );
      expect(hookContent).toContain('git push --no-verify');
      expect(hookContent).toContain('SKIP_PRE_PUSH_FILE_SIZE_CHECK');
      // The wrapper cannot know which base candidate won, so it must not
      // hard-code a remote the helper did not select.
      expect(hookContent).not.toContain('git fetch');

      if (process.platform !== 'win32') {
        const mode = statSync(resolve(REPO_ROOT, '.husky/pre-push')).mode;
        expect(mode & 0o111).not.toBe(0);

        const hookFail = spawnSync('sh', [join(tmp, '.husky/pre-push')], {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/feat/check ${badBothSha} refs/heads/feat/check ${ZERO_SHA}\n`,
        });
        expect(hookFail.status).toBe(1);
        expect(hookFail.stdout).toContain('git push --no-verify');

        const hookSkip = spawnSync('sh', [join(tmp, '.husky/pre-push')], {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/feat/check ${badBothSha} refs/heads/feat/check ${ZERO_SHA}\n`,
          env: { ...process.env, SKIP_PRE_PUSH_FILE_SIZE_CHECK: '1' },
        });
        expect(hookSkip.status, hookSkip.stderr).toBe(0);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exits 0 silently when neither origin/main nor main exists', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pre-push-no-base-'));
    try {
      const { git } = setupFixtureRepo(tmp, { initialBranch: 'trunk' });
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-prod.ts'),
        makeLines(5150, 'export const p'),
      );
      git('commit', '-am', 'grow on non-main repo');
      const headSha = git('rev-parse', 'HEAD');

      const res = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/pre-push.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/trunk ${headSha} refs/heads/trunk ${ZERO_SHA}\n`,
        },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe('');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('diffs against upstream/main, not a stale fork origin/main', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pre-push-fork-base-'));
    try {
      const { git } = setupFixtureRepo(tmp);
      const forkMain = git('rev-parse', 'HEAD');

      // Upstream grows an oversized test file past the hard limit; the fork's
      // origin/main never receives that commit.
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-suite.test.ts'),
        makeLines(2640, 'export const t'),
      );
      git('commit', '-am', 'upstream grows oversized test');
      git('update-ref', 'refs/remotes/upstream/main', git('rev-parse', 'HEAD'));
      git('update-ref', 'refs/remotes/origin/main', forkMain);

      git('checkout', '-qb', 'feat/fork');
      writeFileSync(
        join(tmp, 'packages/cli/src/own-change.ts'),
        makeLines(10, 'export const o'),
      );
      git('add', '.');
      git('commit', '-qm', 'author change touching neither oversized file');
      const headSha = git('rev-parse', 'HEAD');

      const res = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/pre-push.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/feat/fork ${headSha} refs/heads/feat/fork ${ZERO_SHA}\n`,
        },
      );
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toBe('');

      // A real violation from this branch must name the upstream base it was
      // compared against, not the fork's origin/main.
      writeFileSync(
        join(tmp, 'packages/cli/src/huge-suite.test.ts'),
        makeLines(2700, 'export const t'),
      );
      git('commit', '-aqm', 'grow oversized test on the feature branch');
      const badRes = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/pre-push.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/feat/fork ${git('rev-parse', 'HEAD')} refs/heads/feat/fork ${ZERO_SHA}\n`,
        },
      );
      expect(badRes.status, badRes.stdout + badRes.stderr).toBe(1);
      expect(badRes.stderr).toContain('refs/remotes/upstream/main');
      expect(badRes.stderr).toContain('git fetch upstream main');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails closed when the base and the pushed head share no history', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pre-push-no-merge-base-'));
    try {
      const { git } = setupFixtureRepo(tmp);
      const headSha = git('rev-parse', 'HEAD');

      // A second root commit as the base: both tips resolve, but their common
      // ancestor does not exist locally, as in a shallow checkout.
      git('checkout', '-q', '--orphan', 'unrelated');
      git('commit', '-qm', 'unrelated root');
      git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));

      const res = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/pre-push.mjs')],
        {
          cwd: tmp,
          encoding: 'utf8',
          input: `refs/heads/feat/x ${headSha} refs/heads/feat/x ${ZERO_SHA}\n`,
        },
      );
      expect(res.status, res.stdout + res.stderr).toBe(1);
      expect(res.stderr).toContain('could not compare');
      expect(res.stderr).toContain('refs/remotes/origin/main');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
