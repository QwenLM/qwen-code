import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_PR_FILES_PAGES,
  MAX_SLOW_CASES_PER_FILE,
  SLOW_CASE_SECONDS,
  SLOW_FILE_SECONDS,
  discoverJunitFiles,
  evaluateDurations,
  fetchChangedFiles,
  parseJunitXml,
  renderAnnotations,
  renderSummary,
  resolveSuitePath,
} from './check-test-duration.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('resolveSuitePath maps Vitest suite names to repo-relative POSIX paths', () => {
  assert.equal(
    resolveSuitePath('src/ide/ide-client.test.ts', 'packages/core/junit.xml'),
    'packages/core/src/ide/ide-client.test.ts',
  );
  assert.equal(
    resolveSuitePath('App.test.tsx', 'packages/web-shell/junit.xml'),
    'packages/web-shell/client/App.test.tsx',
  );
  assert.equal(
    resolveSuitePath(
      'src/ChannelBase.test.ts',
      'packages/channels/base/junit.xml',
    ),
    'packages/channels/base/src/ChannelBase.test.ts',
  );
  assert.equal(
    resolveSuitePath(
      'packages/cli/src/serve/server.test.ts',
      'packages/cli/junit.xml',
    ),
    'packages/cli/src/serve/server.test.ts',
  );
  assert.equal(
    resolveSuitePath(
      'src/config.test.ts',
      'integrations/external-context/junit.xml',
    ),
    'integrations/external-context/src/config.test.ts',
  );
  assert.equal(
    resolveSuitePath(
      'integrations/external-context/src/config.test.ts',
      'integrations/external-context/junit.xml',
    ),
    'integrations/external-context/src/config.test.ts',
  );
  // Package-local Vitest roots emit suite names relative to the package
  // directory; a package-local `scripts/` suite must stay under that package,
  // not resolve to a nonexistent repo-root scripts/ path.
  assert.equal(
    resolveSuitePath(
      'scripts/managed-chrome.test.ts',
      'packages/browser-use/junit.xml',
    ),
    'packages/browser-use/scripts/managed-chrome.test.ts',
  );
  assert.equal(
    resolveSuitePath(
      'scripts/main-entry.test.js',
      'packages/chrome-extension/junit.xml',
    ),
    'packages/chrome-extension/scripts/main-entry.test.js',
  );
  assert.equal(
    resolveSuitePath(
      'scripts/esbuild.test.js',
      'packages/vscode-ide-companion/junit.xml',
    ),
    'packages/vscode-ide-companion/scripts/esbuild.test.js',
  );
});

test('parseJunitXml parses suites, slow cases, skipped cases, and truncated tails safely', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="4" failures="0" errors="0" time="18.5">
  <testsuite name="src/serve/slow.test.ts" tests="3" failures="0" errors="0" skipped="1" time="16.25">
    <testcase classname="src/serve/slow.test.ts" name="fast case" time="0.12" />
    <testcase classname="src/serve/slow.test.ts" name="slow &amp; heavy &gt; case" time="4.50"></testcase>
    <testcase classname="src/serve/slow.test.ts" name="skipped slow" time="9.99"><skipped/></testcase>
  </testsuite>
  <testsuite name="src/serve/truncated.test.ts" tests="1" time="2.25">
    <testcase classname="src/serve/truncated.test.ts" name="still intact" time="3.40"></testcase>
    <testcase classname="src/serve/truncated.test.ts" name="cut off mid-ta`;

  const suites = parseJunitXml(xml, 'packages/cli/junit.xml');
  assert.equal(suites.length, 2);
  assert.deepEqual(suites[0], {
    path: 'packages/cli/src/serve/slow.test.ts',
    timeSec: 16.25,
    tests: 3,
    skipped: 1,
    slowCases: [{ name: 'slow & heavy > case', timeSec: 4.5 }],
  });
  assert.deepEqual(suites[1], {
    path: 'packages/cli/src/serve/truncated.test.ts',
    timeSec: 2.25,
    tests: 1,
    skipped: 0,
    slowCases: [{ name: 'still intact', timeSec: 3.4 }],
  });
});

test('evaluateDurations filters warnings to PR-touched files while keeping shard top slowest', () => {
  const suites = [
    {
      path: 'packages/cli/src/serve/legacy-monolith.test.ts',
      timeSec: 90.0,
      tests: 500,
      skipped: 0,
      slowCases: [{ name: 'legacy slow', timeSec: 12.0 }],
    },
    {
      path: 'packages/cli/src/serve/pr-slow.test.ts',
      timeSec: SLOW_FILE_SECONDS + 1.5,
      tests: 10,
      skipped: 0,
      slowCases: [
        { name: 'case 1', timeSec: SLOW_CASE_SECONDS + 2.0 },
        { name: 'case 2', timeSec: SLOW_CASE_SECONDS + 1.5 },
        { name: 'case 3', timeSec: SLOW_CASE_SECONDS + 1.0 },
        { name: 'case 4', timeSec: SLOW_CASE_SECONDS + 0.5 },
      ],
    },
    {
      path: 'packages/core/src/ide/pr-fast.test.ts',
      timeSec: 0.42,
      tests: 12,
      skipped: 0,
      slowCases: [],
    },
  ];

  const report = evaluateDurations(suites, [
    'packages/cli/src/serve/pr-slow.test.ts',
    'packages/core/src/ide/pr-fast.test.ts',
  ]);

  assert.equal(report.totalSuites, 3);
  assert.deepEqual(
    report.prSuites.map((s) => s.path),
    [
      'packages/cli/src/serve/pr-slow.test.ts',
      'packages/core/src/ide/pr-fast.test.ts',
    ],
  );
  assert.equal(
    report.topSlowest[0].path,
    'packages/cli/src/serve/legacy-monolith.test.ts',
  );

  const annotations = renderAnnotations(report);
  // 1 slow-file warning + capped MAX_SLOW_CASES_PER_FILE slow-case warnings;
  // untouched legacy-monolith.test.ts must NOT produce annotations.
  assert.equal(annotations.length, 1 + MAX_SLOW_CASES_PER_FILE);
  assert.match(
    annotations[0],
    /^::warning file=packages\/cli\/src\/serve\/pr-slow\.test\.ts,line=1,title=Slow test file::/,
  );
  assert.ok(
    annotations.every((a) => !a.includes('legacy-monolith.test.ts')),
    'untouched files must not emit PR annotations',
  );

  const summary = renderSummary(report, { shard: '1' });
  assert.match(summary, /### Test duration \(shard 1\)/);
  assert.match(summary, /\| `packages\/cli\/src\/serve\/pr-slow\.test\.ts` \|/);
  assert.match(summary, /Slowest 3 test files in this shard/);
  assert.match(summary, /legacy-monolith\.test\.ts/);
});

test('evaluateDurations merges retried suites without dropping slow cases', () => {
  const suites = [
    {
      path: 'packages/cli/src/retry.test.ts',
      timeSec: 4.0,
      tests: 3,
      skipped: 0,
      slowCases: [{ name: 'flaky slow case', timeSec: 3.8 }],
    },
    // Longer rerun of the same file, with no slow case of its own.
    {
      path: 'packages/cli/src/retry.test.ts',
      timeSec: 9.0,
      tests: 4,
      skipped: 0,
      slowCases: [],
    },
    {
      path: 'packages/cli/src/dup.test.ts',
      timeSec: 5.0,
      tests: 1,
      skipped: 0,
      slowCases: [{ name: 'same case', timeSec: 3.5 }],
    },
    {
      path: 'packages/cli/src/dup.test.ts',
      timeSec: 6.0,
      tests: 1,
      skipped: 0,
      slowCases: [{ name: 'same case', timeSec: 4.5 }],
    },
  ];

  const report = evaluateDurations(suites, [
    'packages/cli/src/retry.test.ts',
    'packages/cli/src/dup.test.ts',
  ]);

  assert.equal(report.totalSuites, 2);
  const byPath = Object.fromEntries(report.prSuites.map((s) => [s.path, s]));
  const retry = byPath['packages/cli/src/retry.test.ts'];
  // The longest run still supplies the file-level numbers...
  assert.equal(retry.timeSec, 9.0);
  assert.equal(retry.tests, 4);
  // ...but a slow case seen only in the shorter run is not dropped.
  assert.deepEqual(retry.slowCases, [
    { name: 'flaky slow case', timeSec: 3.8 },
  ]);
  // A case slow in both runs warns once, at its longest observation.
  assert.deepEqual(byPath['packages/cli/src/dup.test.ts'].slowCases, [
    { name: 'same case', timeSec: 4.5 },
  ]);
  assert.equal(renderAnnotations(report).length, 2);
});

test('an unreadable PR file list is not reported as "no PR-touched tests ran"', () => {
  const suites = [
    {
      path: 'packages/core/src/b.test.ts',
      timeSec: 2.0,
      tests: 4,
      skipped: 0,
      slowCases: [],
    },
  ];

  // Control: a lookup that succeeded and matched nothing still says so.
  const known = evaluateDurations(suites, []);
  assert.equal(known.changedFilesAvailable, true);
  assert.match(
    renderSummary(known, { shard: '1' }),
    /No PR-touched test files ran in this shard \(1 suites measured\)\./,
  );

  const unknown = evaluateDurations(suites, null);
  assert.equal(unknown.changedFilesAvailable, false);
  const summary = renderSummary(unknown, { shard: '1' });
  assert.ok(!summary.includes('No PR-touched test files ran'));
  assert.match(summary, /PR file list unavailable/);
  // Shard-wide timings are still reported.
  assert.match(summary, /packages\/core\/src\/b\.test\.ts/);
});

test('discoverJunitFiles finds expected workspace junit.xml paths without traversing node_modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-test-duration-'));
  try {
    mkdirSync(join(dir, 'packages/core'), { recursive: true });
    mkdirSync(join(dir, 'packages/channels/base'), { recursive: true });
    mkdirSync(join(dir, 'packages/cua-driver/typescript'), { recursive: true });
    mkdirSync(join(dir, 'integrations/external-context'), { recursive: true });
    mkdirSync(join(dir, 'packages/core/node_modules/nested'), {
      recursive: true,
    });
    writeFileSync(join(dir, 'packages/core/junit.xml'), '<testsuites/>');
    writeFileSync(
      join(dir, 'packages/channels/base/junit.xml'),
      '<testsuites/>',
    );
    writeFileSync(
      join(dir, 'packages/cua-driver/typescript/junit.xml'),
      '<testsuites/>',
    );
    writeFileSync(
      join(dir, 'integrations/external-context/junit.xml'),
      '<testsuites/>',
    );
    writeFileSync(
      join(dir, 'packages/core/node_modules/nested/junit.xml'),
      '<testsuites/>',
    );

    assert.deepEqual(discoverJunitFiles(dir), [
      'integrations/external-context/junit.xml',
      'packages/channels/base/junit.xml',
      'packages/core/junit.xml',
      'packages/cua-driver/typescript/junit.xml',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchChangedFiles paginates and skips removed files', async () => {
  const pages = [];
  const { files, truncated } = await fetchChangedFiles({
    fetchJson: async (path) => {
      pages.push(path);
      return [
        { filename: 'packages/core/src/a.test.ts', status: 'modified' },
        { filename: 'packages/core/src/deleted.test.ts', status: 'removed' },
      ];
    },
    repo: 'QwenLM/qwen-code',
    prNumber: '123',
  });
  assert.deepEqual(pages, [
    '/repos/QwenLM/qwen-code/pulls/123/files?per_page=100&page=1',
  ]);
  assert.deepEqual(files, ['packages/core/src/a.test.ts']);
  assert.equal(truncated, false);
});

test('fetchChangedFiles keeps requesting pages while a page is full', async () => {
  const fullPage = (page) =>
    Array.from({ length: 100 }, (_, i) => ({
      filename: `packages/core/src/p${page}-${i}.test.ts`,
      status: 'modified',
    }));
  const pages = [];
  const { files, truncated } = await fetchChangedFiles({
    fetchJson: async (path) => {
      const page = Number(/page=(\d+)$/.exec(path)[1]);
      pages.push(page);
      return page === 3 ? fullPage(page).slice(0, 2) : fullPage(page);
    },
    repo: 'QwenLM/qwen-code',
    prNumber: '123',
  });
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(files.length, 202);
  assert.equal(files[100], 'packages/core/src/p2-0.test.ts');
  assert.equal(files[201], 'packages/core/src/p3-1.test.ts');
  assert.equal(truncated, false);
});

test('fetchChangedFiles reports incomplete coverage at the page cap', async () => {
  // The cap must cover every file GitHub's files endpoint can return (3,000).
  assert.ok(MAX_PR_FILES_PAGES * 100 >= 3000);
  let calls = 0;
  const { files, truncated } = await fetchChangedFiles({
    fetchJson: async () => {
      calls += 1;
      return Array.from({ length: 100 }, (_, i) => ({
        filename: `packages/core/src/c${calls}-${i}.test.ts`,
        status: 'modified',
      }));
    },
    repo: 'QwenLM/qwen-code',
    prNumber: '123',
  });
  assert.equal(calls, MAX_PR_FILES_PAGES);
  assert.equal(files.length, MAX_PR_FILES_PAGES * 100);
  assert.equal(truncated, true);
});

test('ci.yml wires Report PR test durations in test job and registers test in HELPER_TESTS', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const jobStart = ci.indexOf('\n  test:');
  const jobEnd = ci.indexOf('\n  test_ubuntu:', jobStart);
  assert.ok(jobStart > 0 && jobEnd > jobStart, 'test job not found');
  const job = ci.slice(jobStart, jobEnd);

  const stepIdx = job.indexOf("- name: 'Report PR test durations'");
  const uploadIdx = job.indexOf("- name: 'Upload Test Results Artifact'");
  assert.ok(stepIdx > 0 && stepIdx < uploadIdx);

  const stepBlock = job.slice(
    stepIdx,
    job.indexOf('\n      - name:', stepIdx + 1),
  );
  assert.match(stepBlock, /^ {8}continue-on-error: true$/m);
  assert.ok(stepBlock.includes('node .github/scripts/check-test-duration.mjs'));
  assert.match(
    stepBlock,
    /^ {10}GITHUB_TOKEN: '\$\{\{ secrets\.GITHUB_TOKEN \}\}'$/m,
  );
  assert.match(
    stepBlock,
    /^ {10}PR_NUMBER: '\$\{\{ github\.event\.pull_request\.number \}\}'$/m,
  );
  assert.match(stepBlock, /^ {10}SHARD: '\$\{\{ matrix\.shard \}\}'$/m);

  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.split('\n').find((l) => l.trim().startsWith(`${list}:`));
    assert.ok(
      line?.includes('.github/scripts/check-test-duration.test.mjs'),
      `${list} must run this test`,
    );
  }
});

test('the reporter falls back to shard-wide timings when the PR file lookup fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-test-duration-main-'));
  try {
    // curl exits 22 on an HTTP error under -f, which curlJson turns into a throw.
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 22\n');
    chmodSync(join(bin, 'curl'), 0o755);

    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'packages/core'), { recursive: true });
    writeFileSync(
      join(repo, 'packages/core/junit.xml'),
      `<testsuites><testsuite name="src/a.test.ts" tests="1" time="1.5">
<testcase classname="src/a.test.ts" name="ok" time="1.5" />
</testsuite></testsuites>`,
    );
    const stepSummary = join(dir, 'step-summary.md');
    writeFileSync(stepSummary, '');

    const result = spawnSync(
      process.execPath,
      [join(repoRoot, '.github/scripts/check-test-duration.mjs')],
      {
        cwd: repo,
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          PR_NUMBER: '20761',
          SHARD: '1',
          GITHUB_STEP_SUMMARY: stepSummary,
        },
      },
    );

    // Advisory: a failed lookup must never fail the step.
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /::warning::test duration: could not fetch PR file list/,
    );
    const summary = readFileSync(stepSummary, 'utf8');
    assert.ok(!summary.includes('No PR-touched test files ran'), summary);
    assert.match(summary, /PR file list unavailable/);
    assert.match(summary, /packages\/core\/src\/a\.test\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
