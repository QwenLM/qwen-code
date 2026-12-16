import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BYPASS_LABEL,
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
