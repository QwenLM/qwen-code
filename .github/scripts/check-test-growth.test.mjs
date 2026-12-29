import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BYPASS_LABEL,
  EXEMPT_PACKAGES,
  FLAG_THRESHOLD,
  HARD_LIMIT_THRESHOLD,
  classify,
  curlJson,
  hasBypassLabel,
  isBlocked,
  isFlagged,
  measure,
  packageOf,
  parseNumstat,
  renderAnnotation,
  renderSummary,
  tally,
} from './check-test-growth.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('classifies test, production and other files', () => {
  const cases = {
    'packages/core/src/a.test.ts': 'test',
    'packages/cli/src/ui/App.test.tsx': 'test',
    'packages/core/src/a.spec.ts': 'test',
    'packages/core/src/tools/shell.test-helper.ts': 'test',
    'packages/core/src/x/case.fixtures.json': 'test',
    'packages/core/src/utils/testUtils.ts': 'test',
    'packages/core/test-setup.ts': 'test',
    'packages/core/src/__tests__/a.ts': 'test',
    'packages/cli/src/__snapshots__/App.test.tsx.snap': 'test',
    'packages/core/src/test-utils/mock-tool.ts': 'test',
    'packages/cli/src/commands/review/lib/test-utils.ts': 'test',
    'packages/core/src/lsp/__e2e__/lsp-e2e-test.ts': 'test',
    'packages/web-shell/client/e2e/utils/mockDaemon.ts': 'test',
    'packages/web-shell/client/test/setup.ts': 'test',
    'packages/core/src/core/client.ts': 'production',
    'packages/web-shell/client/src/App.tsx': 'production',
    'packages/cli/src/index.mjs': 'production',
    'packages/core/src/config/settings.schema.ts': 'other',
    'packages/core/src/generated/git-commit.ts': 'other',
    'packages/core/src/x.generated.ts': 'other',
    'packages/core/package.json': 'other',
    'packages/web-shell/client/src/app.css': 'other',
    'packages/core/README.md': 'other',
  };
  for (const [path, kind] of Object.entries(cases)) {
    assert.equal(classify(path), kind, path);
  }
});

test('tracks all top-level packages under packages/ and ignores paths outside packages/', () => {
  assert.equal(packageOf('packages/core/src/a.ts'), 'core');
  assert.equal(packageOf('packages/serve/src/a.ts'), 'serve');
  assert.equal(packageOf('packages/settings/src/a.ts'), 'settings');
  assert.equal(packageOf('packages/web-shell/client/src/a.ts'), 'web-shell');
  assert.equal(
    packageOf('packages/acp-bridge/src/bridge.test.ts'),
    'acp-bridge',
  );
  assert.equal(
    packageOf('packages/channels/base/src/ChannelBase.test.ts'),
    'channels',
  );
  assert.equal(packageOf('packages/sdk-typescript/src/a.ts'), 'sdk-typescript');
  assert.equal(packageOf('scripts/build.js'), null);
});

test('tallies numstat across all packages, skipping binary and other files', () => {
  const numstat = [
    '120\t20\tpackages/core/src/a.test.ts',
    '30\t5\tpackages/core/src/a.ts',
    '-\t-\tpackages/cli/assets/logo.png',
    '40\t0\tpackages/cli/src/b.test.tsx',
    '9\t1\tpackages/cli/package.json',
    '70\t10\tpackages/acp-bridge/src/bridge.test.ts',
    '15\t5\tpackages/channels/base/src/ChannelBase.test.ts',
    '',
  ].join('\n');
  const entries = parseNumstat(numstat);
  assert.equal(entries.length, 6);
  const result = tally(entries);
  assert.deepEqual(result, {
    byPackage: {
      core: {
        test: { added: 120, deleted: 20 },
        production: { added: 30, deleted: 5 },
      },
      cli: {
        test: { added: 40, deleted: 0 },
        production: { added: 0, deleted: 0 },
      },
      serve: {
        test: { added: 0, deleted: 0 },
        production: { added: 0, deleted: 0 },
      },
      settings: {
        test: { added: 0, deleted: 0 },
        production: { added: 0, deleted: 0 },
      },
      'web-shell': {
        test: { added: 0, deleted: 0 },
        production: { added: 0, deleted: 0 },
      },
      'acp-bridge': {
        test: { added: 70, deleted: 10 },
        production: { added: 0, deleted: 0 },
      },
      channels: {
        test: { added: 15, deleted: 5 },
        production: { added: 0, deleted: 0 },
      },
    },
    total: {
      test: { added: 245, deleted: 35 },
      production: { added: 30, deleted: 5 },
    },
  });
  const summary = renderSummary(result);
  assert.match(summary, /\| acp-bridge \| \+70 \/ −10 \(net \+60\)/);
  assert.match(summary, /\| channels \| \+15 \/ −5 \(net \+10\)/);
});

test('exempts packages/harness and packages/qwen from test-growth totals and limits', () => {
  assert.deepEqual([...EXEMPT_PACKAGES].sort(), ['harness', 'qwen']);
  const result = tally([
    {
      added: 35_000,
      deleted: 1000,
      path: 'packages/harness/cli/src/acp/acpServer.test.ts',
    },
    {
      added: 20_000,
      deleted: 500,
      path: 'packages/harness/cli/src/acp/acpServer.ts',
    },
    {
      added: 5000,
      deleted: 0,
      path: 'packages/qwen/e2e/serve.e2e.test.ts',
    },
    {
      added: 1200,
      deleted: 0,
      path: 'packages/qwen/src/cli.ts',
    },
    {
      added: 50,
      deleted: 10,
      path: 'packages/core/src/a.test.ts',
    },
  ]);
  assert.equal(result.byPackage.harness, undefined);
  assert.equal(result.byPackage.qwen, undefined);
  assert.deepEqual(result.total, {
    test: { added: 50, deleted: 10 },
    production: { added: 0, deleted: 0 },
  });
  assert.equal(isFlagged(result), false);
  assert.equal(isBlocked(result), false);
  assert.equal(renderAnnotation(result), null);
});

test('flags at FLAG_THRESHOLD and blocks above HARD_LIMIT_THRESHOLD unless bypassed', () => {
  const withNet = (n) =>
    tally([
      { added: n + 100, deleted: 100, path: 'packages/core/src/a.test.ts' },
    ]);
  assert.equal(FLAG_THRESHOLD, 2000);
  assert.equal(HARD_LIMIT_THRESHOLD, 4000);

  const below = withNet(FLAG_THRESHOLD - 1);
  assert.equal(isFlagged(below), false);
  assert.equal(isBlocked(below), false);
  assert.equal(renderAnnotation(below), null);
  assert.doesNotMatch(renderSummary(below), /net test lines, at or above/);

  const atFlag = withNet(FLAG_THRESHOLD);
  assert.equal(isFlagged(atFlag), true);
  assert.equal(isBlocked(atFlag), false);
  assert.equal(
    renderAnnotation(atFlag),
    '::warning title=Test growth::This PR adds 2,000 net test lines across packages (flag at 2,000, hard limit 4,000). Consider shared fixtures or parameterized tables; see the job summary.',
  );
  assert.match(
    renderSummary(atFlag),
    /\| core \| \+2,100 \/ −100 \(net \+2,000\)/,
  );
  assert.match(
    renderSummary(atFlag),
    /2,000 net test lines, at or above the 2,000-line flag/,
  );

  const atHardLimit = withNet(HARD_LIMIT_THRESHOLD);
  assert.equal(isBlocked(atHardLimit), false);

  const aboveHardLimit = withNet(HARD_LIMIT_THRESHOLD + 1);
  assert.equal(isBlocked(aboveHardLimit), true);
  assert.match(
    renderAnnotation(aboveHardLimit),
    /^::error title=Test growth limit::This PR adds 4,001 net test lines across packages \(hard limit 4,000\)/,
  );
  assert.match(
    renderSummary(aboveHardLimit),
    /above the 4,000-line hard limit/,
  );
  assert.match(
    renderAnnotation(aboveHardLimit, { bypassed: true }),
    /^::warning title=Test growth \(bypassed\)::This PR adds 4,001 net test lines.*large-test-approved/,
  );
  assert.match(
    renderSummary(aboveHardLimit, { bypassed: true }),
    new RegExp(`bypassed by the \`${BYPASS_LABEL}\` label`),
  );
});

test('hasBypassLabel checks live PR labels for large-test-approved', async () => {
  assert.equal(
    await hasBypassLabel({
      fetchJson: async (path) => {
        assert.equal(path, '/repos/o/r/pulls/99');
        return { labels: [{ name: 'ci' }, { name: BYPASS_LABEL }] };
      },
      repo: 'o/r',
      prNumber: '99',
    }),
    true,
  );
  assert.equal(
    await hasBypassLabel({
      fetchJson: async () => ({ labels: [{ name: 'ci' }] }),
      repo: 'o/r',
      prNumber: '99',
    }),
    false,
  );
  assert.equal(
    await hasBypassLabel({
      fetchJson: async () => {
        throw new Error('should not fetch');
      },
      repo: 'o/r',
      prNumber: '',
    }),
    false,
  );

  let retryAttempts = 0;
  assert.equal(
    await hasBypassLabel({
      fetchJson: async (path) => {
        assert.equal(path, '/repos/o/r/pulls/99');
        retryAttempts += 1;
        if (retryAttempts === 1) throw new Error('502 Bad Gateway');
        return { labels: [{ name: BYPASS_LABEL }] };
      },
      repo: 'o/r',
      prNumber: '99',
      retryDelayMs: 0,
    }),
    true,
  );
  assert.equal(retryAttempts, 2);

  let failingAttempts = 0;
  await assert.rejects(
    hasBypassLabel({
      fetchJson: async () => {
        failingAttempts += 1;
        throw new Error(`503 attempt ${failingAttempts}`);
      },
      repo: 'o/r',
      prNumber: '99',
      retryDelayMs: 0,
    }),
    /503 attempt 2/,
  );
  assert.equal(failingAttempts, 2);
});

test('measures from the merge base across packages/, fetching it only when missing', async () => {
  const [base, head, mergeBase] = ['b', 'h', 'm'].map((c) => c.repeat(40));
  const run = async ({ present, partialFails = false }) => {
    const calls = [];
    const result = await measure({
      repo: 'QwenLM/qwen-code',
      baseSha: base,
      headSha: head,
      fetchJson: async (path) => {
        assert.equal(
          path,
          `/repos/QwenLM/qwen-code/compare/${base}...${head}?per_page=1`,
        );
        return { merge_base_commit: { sha: mergeBase } };
      },
      runGit: async (...args) => {
        calls.push(args.join(' '));
        if (args[0] === 'cat-file' && !present) throw new Error('missing');
        if (partialFails && args.includes('--filter=blob:none')) {
          throw new Error('no partial clone');
        }
        // The diff must start at the merge base, not the base tip.
        if (args.includes('diff')) return '3\t1\tpackages/core/src/a.test.ts\n';
        return '';
      },
    });
    assert.deepEqual(result.tallied.total.test, { added: 3, deleted: 1 });
    return calls;
  };
  const PARTIAL =
    '-c extensions.partialClone=origin -c remote.origin.promisor=true';
  const DIFF = `diff --numstat --no-renames ${mergeBase} ${head} -- packages`;

  assert.deepEqual(await run({ present: true }), [
    `cat-file -e ${mergeBase}^{commit}`,
    DIFF,
  ]);
  assert.deepEqual(await run({ present: false }), [
    `cat-file -e ${mergeBase}^{commit}`,
    `${PARTIAL} fetch --no-tags --depth=1 --filter=blob:none origin ${mergeBase}`,
    `${PARTIAL} ${DIFF}`,
    'config --unset remote.origin.partialclonefilter',
  ]);
  assert.deepEqual(
    (await run({ present: false, partialFails: true })).slice(2),
    [`fetch --no-tags --depth=1 origin ${mergeBase}`, DIFF],
  );
});

test('ci.yml runs the check in lint_and_static on pull requests', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const jobStart = ci.indexOf('\n  lint_and_static:');
  const jobEnd = ci.indexOf('\n  test_macos:', jobStart);
  assert.ok(jobStart > 0 && jobEnd > jobStart, 'lint_and_static job not found');
  const job = ci.slice(jobStart, jobEnd);

  const step = job.indexOf("- name: 'Report test growth'");
  assert.ok(step > 0, 'test growth step missing');
  const stepBlock = job.slice(step, job.indexOf('\n      - name:', step + 1));
  assert.equal(
    stepBlock.match(/^ {8}if: "(.*)"$/m)?.[1],
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' }}",
    'test growth gate drifted',
  );
  assert.doesNotMatch(
    stepBlock,
    /continue-on-error:\s*true/,
    'hard-limit violations must fail the step',
  );
  assert.ok(
    stepBlock.includes('node .github/scripts/check-test-growth.mjs'),
    'step must run the test growth script',
  );
  for (const [line, label] of [
    [
      /^ {10}GITHUB_TOKEN: '\$\{\{ secrets\.GITHUB_TOKEN \}\}'$/m,
      'the GitHub token',
    ],
    [
      /^ {10}BASE_SHA: '\$\{\{ github\.event\.pull_request\.base\.sha \}\}'$/m,
      'BASE_SHA',
    ],
    [
      /^ {10}HEAD_SHA: '\$\{\{ github\.event\.pull_request\.head\.sha \}\}'$/m,
      'HEAD_SHA',
    ],
    [
      /^ {10}PR_NUMBER: '\$\{\{ github\.event\.pull_request\.number \}\}'$/m,
      'PR_NUMBER',
    ],
  ]) {
    assert.match(stepBlock, line, `test growth step must pass ${label}`);
  }
  assert.ok(
    step < job.indexOf("- name: 'Install dependencies'"),
    'the check needs no dependencies and must run before the install',
  );

  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.split('\n').find((l) => l.trim().startsWith(`${list}:`));
    assert.ok(
      line?.includes('.github/scripts/check-test-growth.test.mjs'),
      `${list} must run this test`,
    );
  }
});

test('API errors never carry the token', async () => {
  const failing = async () => {
    throw Object.assign(
      new Error('Command failed: curl -H Authorization: Bearer secret-token'),
      {
        code: 22,
        stderr: 'curl: (22) The requested URL returned error: 401\n',
      },
    );
  };
  await assert.rejects(
    curlJson('/repos/o/r/compare/a...b', 'secret-token', failing),
    (error) => {
      assert.doesNotMatch(error.message, /secret-token/);
      assert.match(error.message, /curl exit 22\): curl: \(22\).*401$/);
      return true;
    },
  );
});

function runCheckTestGrowthCli({
  netTestLines,
  compareFails = false,
  prLabels = [],
  labelFailuresBeforeSuccess = 0,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-test-growth-main-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'packages/core/src'), { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();

    git('init', '-b', 'main');
    const testFile = join(repo, 'packages/core/src/a.test.ts');
    writeFileSync(testFile, '// base\n');
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    const addedLines = Array.from(
      { length: netTestLines },
      (_, i) => `// line ${i + 1}`,
    ).join('\n');
    writeFileSync(testFile, `// base\n${addedLines}\n`);
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-m', 'head');
    const headSha = git('rev-parse', 'HEAD');

    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const labelCountFile = join(dir, 'label-calls.txt');
    writeFileSync(labelCountFile, '0');
    const labelsJson = JSON.stringify({
      labels: prLabels.map((name) => ({ name })),
    });
    const compareJson = JSON.stringify({
      merge_base_commit: { sha: baseSha },
    });

    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh
for url do :; done
case "$url" in
  */compare/*)
    if [ "${compareFails ? '1' : '0'}" = "1" ]; then
      echo "curl: (22) The requested URL returned error: 502" >&2
      exit 22
    fi
    printf '%s' '${compareJson}'
    ;;
  */pulls/*)
    count=$(cat "${labelCountFile}")
    count=$((count + 1))
    printf '%s' "$count" > "${labelCountFile}"
    if [ "$count" -le "${labelFailuresBeforeSuccess}" ]; then
      echo "curl: (22) The requested URL returned error: 503" >&2
      exit 22
    fi
    printf '%s' '${labelsJson}'
    ;;
  *)
    echo "unexpected curl URL: $url" >&2
    exit 22
    ;;
esac
`,
    );
    chmodSync(join(bin, 'curl'), 0o755);

    const stepSummary = join(dir, 'step-summary.md');
    writeFileSync(stepSummary, '');

    const result = spawnSync(
      process.execPath,
      [join(repoRoot, '.github/scripts/check-test-growth.mjs')],
      {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          BASE_SHA: baseSha,
          HEAD_SHA: headSha,
          PR_NUMBER: '20891',
          GITHUB_STEP_SUMMARY: stepSummary,
        },
      },
    );

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: readFileSync(stepSummary, 'utf8'),
      labelCalls: Number(readFileSync(labelCountFile, 'utf8')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('CLI exits 1 above HARD_LIMIT_THRESHOLD without bypass label', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD + 1,
  });
  assert.equal(res.status, 1, res.stderr);
  assert.equal(res.labelCalls, 1);
  assert.match(res.stdout, /::error title=Test growth limit::/);
  assert.match(res.summary, /above the 4,000-line hard limit/);
});

test('CLI exits 0 at HARD_LIMIT_THRESHOLD with advisory warning', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.labelCalls, 0);
  assert.match(res.stdout, /::warning title=Test growth::/);
  assert.doesNotMatch(res.stdout, /::error/);
});

test('CLI exits 0 above HARD_LIMIT_THRESHOLD when large-test-approved label is present', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD + 1,
    prLabels: [BYPASS_LABEL],
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.labelCalls, 1);
  assert.match(res.stdout, /::warning title=Test growth \(bypassed\)::/);
  assert.match(
    res.summary,
    new RegExp(`bypassed by the \`${BYPASS_LABEL}\` label`),
  );
});

test('CLI fails open and exits 0 when compare API fails', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD + 1,
    compareFails: true,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.labelCalls, 0);
  assert.match(
    res.stdout,
    /::warning::test growth check could not run.*skipping it/,
  );
  assert.doesNotMatch(res.stdout, /test-token/);
});

test('CLI retries transient PR label lookup failure once before bypassing', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD + 1,
    prLabels: [BYPASS_LABEL],
    labelFailuresBeforeSuccess: 1,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.labelCalls, 2);
  assert.match(res.stdout, /::warning title=Test growth \(bypassed\)::/);
});

test('CLI fails closed with explicit error when PR label lookup keeps failing', () => {
  const res = runCheckTestGrowthCli({
    netTestLines: HARD_LIMIT_THRESHOLD + 1,
    prLabels: [BYPASS_LABEL],
    labelFailuresBeforeSuccess: 2,
  });
  assert.equal(res.status, 1, res.stderr);
  assert.equal(res.labelCalls, 2);
  assert.match(
    res.stdout,
    /::error::test growth: could not verify 'large-test-approved' label after retry.*failing closed/,
  );
  assert.match(res.stdout, /::error title=Test growth limit::/);
});
