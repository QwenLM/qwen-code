/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const mergeScript = join(repoRoot, '.github/scripts/ci/merge-base-tip.sh');

function git(cwd, ...args) {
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
  }).trim();
}

function setupDivergedRepo(t, { conflict = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'merge-base-tip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(remote);
  mkdirSync(work);

  git(remote, 'init', '--bare', '--initial-branch=main');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(remote, 'config', 'uploadpack.allowFilter', 'true');

  git(work, 'init', '--initial-branch=main');
  writeFileSync(join(work, 'shared.txt'), 'base-line-1\nbase-line-2\n');
  writeFileSync(join(work, 'main-only.txt'), 'v1\n');
  writeFileSync(join(work, 'pr-only.txt'), 'v1\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'merge-base commit');
  const mergeBaseSha = git(work, 'rev-parse', 'HEAD');

  // PR branch modifies pr-only.txt (and shared.txt when conflict=true).
  git(work, 'checkout', '-b', 'pr-branch');
  writeFileSync(join(work, 'pr-only.txt'), 'v2-from-pr\n');
  if (conflict) {
    writeFileSync(join(work, 'shared.txt'), 'pr-side-change\nbase-line-2\n');
  }
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'pr commit');
  const headSha = git(work, 'rev-parse', 'HEAD');

  // Main advances independently after PR branched.
  git(work, 'checkout', 'main');
  writeFileSync(join(work, 'main-only.txt'), 'v2-from-main\n');
  writeFileSync(join(work, 'new-on-main.txt'), 'added-on-main\n');
  if (conflict) {
    writeFileSync(join(work, 'shared.txt'), 'main-side-change\nbase-line-2\n');
  }
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'main advance 1');
  writeFileSync(join(work, 'main-only.txt'), 'v3-from-main\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'main advance 2');
  const baseTipSha = git(work, 'rev-parse', 'HEAD');

  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', 'origin', 'main', 'pr-branch');

  const cloneShallowPr = (name) => {
    const dest = join(dir, name);
    git(
      dir,
      'clone',
      '--no-tags',
      '--depth=1',
      '-b',
      'pr-branch',
      pathToFileURL(remote).href,
      dest,
    );
    return dest;
  };

  return { dir, remote, mergeBaseSha, headSha, baseTipSha, cloneShallowPr };
}

function runMergeScript(cwd, env) {
  return spawnSync('bash', [mergeScript], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      MERGE_BASE_TIP_RETRY_DELAY_SECONDS: '0',
      ...env,
    },
  });
}

test('trial-merges base tip into depth-1 PR checkout deterministically and scopes diffs to base_tip', (t) => {
  const { dir, mergeBaseSha, headSha, baseTipSha, cloneShallowPr } =
    setupDivergedRepo(t);
  const shardA = cloneShallowPr('shard-a');
  const shardB = cloneShallowPr('shard-b');
  const githubEnv = join(dir, 'github.env');
  writeFileSync(githubEnv, '');

  const resA = runMergeScript(shardA, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: baseTipSha,
    MERGE_BASE_SHA: mergeBaseSha,
    BASE_REF: 'main',
    GITHUB_ENV: githubEnv,
  });
  assert.equal(resA.status, 0, resA.stdout + resA.stderr);

  const resB = runMergeScript(shardB, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: baseTipSha,
    MERGE_BASE_SHA: mergeBaseSha,
    BASE_REF: 'main',
  });
  assert.equal(resB.status, 0, resB.stdout + resB.stderr);

  const mergedA = git(shardA, 'rev-parse', 'HEAD');
  const mergedB = git(shardB, 'rev-parse', 'HEAD');
  assert.equal(
    mergedA,
    mergedB,
    'every CI job must synthesize the exact same merge commit SHA',
  );
  assert.notEqual(mergedA, headSha);
  assert.equal(git(shardA, 'rev-parse', 'HEAD^1'), headSha);
  assert.equal(git(shardA, 'rev-parse', 'HEAD^2'), baseTipSha);
  assert.equal(git(shardA, 'status', '--porcelain'), '');

  // Combined working tree contains both PR changes and latest main changes.
  assert.equal(
    readFileSync(join(shardA, 'pr-only.txt'), 'utf8'),
    'v2-from-pr\n',
  );
  assert.equal(
    readFileSync(join(shardA, 'main-only.txt'), 'utf8'),
    'v3-from-main\n',
  );
  assert.equal(
    readFileSync(join(shardA, 'new-on-main.txt'), 'utf8'),
    'added-on-main\n',
  );

  // GITHUB_ENV updates WORKFLOW_SIZE_BASE_SHA to baseTipSha.
  assert.match(
    readFileSync(githubEnv, 'utf8'),
    new RegExp(`^WORKFLOW_SIZE_BASE_SHA=${baseTipSha}$`, 'm'),
  );

  // Incremental lint diff against baseTipSha sees only the PR's changed file.
  git(
    shardA,
    '-c',
    'extensions.partialClone=origin',
    '-c',
    'remote.origin.promisor=true',
    'fetch',
    '--no-tags',
    '--depth=100',
    '--filter=blob:none',
    'origin',
    baseTipSha,
    headSha,
  );
  assert.equal(
    git(shardA, 'merge-base', '--all', baseTipSha, 'HEAD'),
    baseTipSha,
  );
  const changed = git(shardA, 'diff', '--name-only', baseTipSha, 'HEAD');
  assert.equal(changed, 'pr-only.txt');
});

test('skips trial merge when PR head already contains latest base tip', (t) => {
  const { dir, headSha, cloneShallowPr } = setupDivergedRepo(t);
  const checkout = cloneShallowPr('up-to-date');
  const githubEnv = join(dir, 'github.env');
  writeFileSync(githubEnv, '');

  const res = runMergeScript(checkout, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: headSha,
    MERGE_BASE_SHA: headSha,
    BASE_REF: 'main',
    GITHUB_ENV: githubEnv,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /skipping trial merge/i);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), headSha);
  assert.equal(readFileSync(githubEnv, 'utf8'), '');
});

test('fails closed on merge conflicts and leaves the checkout clean at HEAD_SHA', (t) => {
  const { mergeBaseSha, headSha, baseTipSha, cloneShallowPr } =
    setupDivergedRepo(t, { conflict: true });
  const checkout = cloneShallowPr('conflicting');

  const res = runMergeScript(checkout, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: baseTipSha,
    MERGE_BASE_SHA: mergeBaseSha,
    BASE_REF: 'main',
  });
  assert.notEqual(res.status, 0, 'conflicting PR must fail closed');
  const output = res.stdout + res.stderr;
  assert.match(
    output,
    new RegExp(`::error::.*conflicts with latest main \\(${baseTipSha}\\)`),
  );
  assert.match(output, /shared\.txt/);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), headSha);
  assert.equal(git(checkout, 'status', '--porcelain'), '');
});

test('fails closed on HEAD mismatch or malformed SHA inputs', (t) => {
  const { mergeBaseSha, headSha, baseTipSha, cloneShallowPr } =
    setupDivergedRepo(t);
  const checkout = cloneShallowPr('mismatch');

  const wrongHead = runMergeScript(checkout, {
    HEAD_SHA: '0'.repeat(40),
    BASE_TIP_SHA: baseTipSha,
    MERGE_BASE_SHA: mergeBaseSha,
  });
  assert.notEqual(wrongHead.status, 0);
  assert.match(wrongHead.stdout + wrongHead.stderr, /expected HEAD=/);

  const badSha = runMergeScript(checkout, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: 'not-a-sha',
    MERGE_BASE_SHA: mergeBaseSha,
  });
  assert.notEqual(badSha.status, 0);
  assert.match(badSha.stdout + badSha.stderr, /40-character lowercase hex SHA/);
});

test('ci.yml pins base tip once in classify_pr and wires trial merge into all 5 Linux PR jobs', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');

  const getJob = (name) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    assert.ok(start > 0, `job ${name} not found`);
    const next = ci.slice(start + 1).search(/\n {2}[a-z][a-z0-9_]*:\n/);
    return next === -1 ? ci.slice(start) : ci.slice(start, start + 1 + next);
  };

  const classify = getJob('classify_pr');
  assert.match(
    classify,
    /merge_base_tip_sha: '\$\{\{ steps\.ci_profile\.outputs\.merge_base_tip_sha \}\}'/,
  );
  assert.match(
    classify,
    /merge_base_sha: '\$\{\{ steps\.ci_profile\.outputs\.merge_base_sha \}\}'/,
  );

  for (const jobName of [
    'test_build',
    'test',
    'lint_and_static',
    'web_shell_e2e_smoke',
    'integration_no_ak',
  ]) {
    const job = getJob(jobName);
    const verifyAt = job.indexOf(
      "- name: 'Verify checkout includes expected head commit'",
    );
    const mergeAt = job.indexOf(
      "- name: 'Merge latest base branch into checkout'",
    );
    assert.ok(verifyAt > 0, `${jobName}: missing verify-checkout-head`);
    assert.ok(
      mergeAt > verifyAt,
      `${jobName}: Merge latest base branch into checkout must follow verify-checkout-head`,
    );
    const mergeBlock = job.slice(
      mergeAt,
      job.indexOf('\n      - name:', mergeAt + 1),
    );
    assert.doesNotMatch(
      mergeBlock,
      /uses:\s*'\.\/\.github\/actions\/merge-base-tip'/,
      `${jobName}: must not depend on a local action absent from pre-#20540 PR checkouts`,
    );
    assert.match(mergeBlock, /shell: 'bash'/);
    assert.match(
      mergeBlock,
      /HEAD_SHA: '\$\{\{ github\.event\.pull_request\.head\.sha \}\}'/,
    );
    assert.match(
      mergeBlock,
      /BASE_TIP_SHA: '\$\{\{ needs\.classify_pr\.outputs\.merge_base_tip_sha \}\}'/,
    );
    assert.match(
      mergeBlock,
      /MERGE_BASE_SHA: '\$\{\{ needs\.classify_pr\.outputs\.merge_base_sha \}\}'/,
    );
    assert.match(
      mergeBlock,
      /BASE_REF: '\$\{\{ github\.event\.pull_request\.base\.ref \}\}'/,
    );
    assert.match(
      mergeBlock,
      /git show "\$\{BASE_TIP_SHA\}:\.github\/scripts\/ci\/merge-base-tip\.sh" \| bash/,
    );
  }

  const testBuild = getJob('test_build');
  assert.match(
    testBuild,
    /BASE_SHA: '\$\{\{ needs\.classify_pr\.outputs\.merge_base_tip_sha \|\| github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}'/,
  );

  const lintJob = getJob('lint_and_static');
  assert.match(
    lintJob,
    /LINT_BASE_SHA: "\$\{\{ github\.event_name == 'pull_request' && \(needs\.classify_pr\.outputs\.merge_base_tip_sha \|\| github\.event\.pull_request\.base\.sha\) \|\| '' \}\}"/,
  );

  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.split('\n').find((l) => l.trim().startsWith(`${list}:`));
    assert.ok(
      line?.includes('.github/scripts/ci/merge-base-tip.test.mjs'),
      `${list} must run merge-base-tip.test.mjs`,
    );
  }
});

test('ci.yml inline merge step bootstraps merge-base-tip.sh from BASE_TIP_SHA for older PR branches', (t) => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const stepMatch = ci.match(
    /- name: 'Merge latest base branch into checkout'[\s\S]*?run: \|-\n((?: {10}.*\n)+)/,
  );
  assert.ok(stepMatch, 'could not extract inline run block from ci.yml');
  const inlineRun = stepMatch[1].replace(/^ {10}/gm, '');

  const dir = mkdtempSync(join(tmpdir(), 'merge-base-tip-bootstrap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(remote);
  mkdirSync(work);

  git(remote, 'init', '--bare', '--initial-branch=main');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');

  git(work, 'init', '--initial-branch=main');
  writeFileSync(join(work, 'shared.txt'), 'base\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'pre-20540 base');
  const mergeBaseSha = git(work, 'rev-parse', 'HEAD');

  // Older PR branch does NOT have .github/scripts/ci/merge-base-tip.sh.
  git(work, 'checkout', '-b', 'older-pr');
  writeFileSync(join(work, 'pr-only.txt'), 'from-older-pr\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'older pr commit');
  const headSha = git(work, 'rev-parse', 'HEAD');

  // Main later lands merge-base-tip.sh (as in #20540).
  git(work, 'checkout', 'main');
  mkdirSync(join(work, '.github/scripts/ci'), { recursive: true });
  writeFileSync(
    join(work, '.github/scripts/ci/merge-base-tip.sh'),
    readFileSync(mergeScript, 'utf8'),
  );
  writeFileSync(join(work, 'main-only.txt'), 'from-main\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'add merge-base-tip on main');
  const baseTipSha = git(work, 'rev-parse', 'HEAD');

  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', 'origin', 'main', 'older-pr');

  const checkout = join(dir, 'checkout');
  git(
    dir,
    'clone',
    '--no-tags',
    '--depth=1',
    '-b',
    'older-pr',
    pathToFileURL(remote).href,
    checkout,
  );
  const githubEnv = join(dir, 'github.env');
  writeFileSync(githubEnv, '');

  const res = spawnSync('bash', ['-euo', 'pipefail', '-c', inlineRun], {
    cwd: checkout,
    encoding: 'utf8',
    env: {
      ...process.env,
      HEAD_SHA: headSha,
      BASE_TIP_SHA: baseTipSha,
      MERGE_BASE_SHA: mergeBaseSha,
      BASE_REF: 'main',
      GITHUB_ENV: githubEnv,
      MERGE_BASE_TIP_RETRY_DELAY_SECONDS: '0',
    },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(
    readFileSync(join(checkout, 'pr-only.txt'), 'utf8'),
    'from-older-pr\n',
  );
  assert.equal(
    readFileSync(join(checkout, 'main-only.txt'), 'utf8'),
    'from-main\n',
  );
  assert.equal(
    readFileSync(
      join(checkout, '.github/scripts/ci/merge-base-tip.sh'),
      'utf8',
    ),
    readFileSync(mergeScript, 'utf8'),
  );
  assert.equal(
    readFileSync(githubEnv, 'utf8').trim(),
    `WORKFLOW_SIZE_BASE_SHA=${baseTipSha}`,
  );
});

test('trial-merges cleanly into a blobless non-cone sparse checkout (docs_only)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-base-tip-sparse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(remote);
  mkdirSync(work);

  git(remote, 'init', '--bare', '--initial-branch=main');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(remote, 'config', 'uploadpack.allowFilter', 'true');

  git(work, 'init', '--initial-branch=main');
  mkdirSync(join(work, 'docs'), { recursive: true });
  mkdirSync(join(work, 'packages/core'), { recursive: true });
  writeFileSync(join(work, 'docs/guide.md'), '# Guide v1\n');
  writeFileSync(join(work, 'packages/core/index.ts'), 'export const v = 1;\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'base');
  const mergeBaseSha = git(work, 'rev-parse', 'HEAD');

  // PR edits only docs/guide.md.
  git(work, 'checkout', '-b', 'docs-pr');
  writeFileSync(join(work, 'docs/guide.md'), '# Guide v2\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'update docs');
  const headSha = git(work, 'rev-parse', 'HEAD');

  // Main advances both a sparse-excluded package file and a docs file.
  git(work, 'checkout', 'main');
  writeFileSync(join(work, 'packages/core/index.ts'), 'export const v = 2;\n');
  writeFileSync(join(work, 'docs/other.md'), '# Other\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'main advance');
  const baseTipSha = git(work, 'rev-parse', 'HEAD');

  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', 'origin', 'main', 'docs-pr');

  // Replicate actions/checkout with filter: blob:none + non-cone sparse-checkout.
  const checkout = join(dir, 'checkout');
  git(
    dir,
    'clone',
    '--no-tags',
    '--depth=1',
    '--filter=blob:none',
    '--no-checkout',
    '-b',
    'docs-pr',
    pathToFileURL(remote).href,
    checkout,
  );
  git(checkout, 'sparse-checkout', 'init', '--no-cone');
  git(checkout, 'sparse-checkout', 'set', '/docs/');
  git(checkout, 'checkout', headSha);

  const res = runMergeScript(checkout, {
    HEAD_SHA: headSha,
    BASE_TIP_SHA: baseTipSha,
    MERGE_BASE_SHA: mergeBaseSha,
    BASE_REF: 'main',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^1'), headSha);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^2'), baseTipSha);
  assert.equal(
    readFileSync(join(checkout, 'docs/guide.md'), 'utf8'),
    '# Guide v2\n',
  );
  assert.equal(
    readFileSync(join(checkout, 'docs/other.md'), 'utf8'),
    '# Other\n',
  );
  // Sparse-excluded packages/core/index.ts stays unmaterialized on disk.
  assert.throws(() => readFileSync(join(checkout, 'packages/core/index.ts')));
});
