import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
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
  MAX_FILES,
  SOURCE_FILE,
  check,
} from './check-harness-direct-edits.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const HARNESS_FILE = { filename: 'packages/harness/core/src/index.ts' };
const OTHER_FILE = { filename: 'packages/core/src/index.ts' };
const others = (count) => Array.from({ length: count }, () => OTHER_FILE);

/** Runs the check against a fake API; `failures` maps a path part to a count. */
async function run({ files, labels = [], failures = {} }) {
  const calls = [];
  const remaining = { ...failures };
  const fetchJson = async (path) => {
    calls.push(path);
    const kind = path.includes('/files?') ? 'files' : 'labels';
    if (remaining[kind] > 0) {
      remaining[kind]--;
      throw new Error(`${kind} unavailable`);
    }
    if (kind === 'labels') return { labels: labels.map((name) => ({ name })) };
    const query = new URLSearchParams(path.split('?')[1]);
    const size = Number(query.get('per_page'));
    const start = (Number(query.get('page')) - 1) * size;
    return files.slice(start, start + size);
  };
  const result = await check({
    fetchJson,
    repo: 'QwenLM/qwen-code',
    prNumber: '1',
    retryDelayMs: 0,
  });
  return { ...result, calls };
}

for (const [name, files] of [
  ['a sync PR', [HARNESS_FILE, { filename: SOURCE_FILE }, OTHER_FILE]],
  ['a PR outside harness', [OTHER_FILE]],
  ['a sibling directory', [{ filename: 'packages/harness-tools/a.ts' }]],
]) {
  test(`passes ${name} without a label lookup`, async () => {
    const result = await run({ files });
    assert.equal(result.ok, true);
    assert.equal(result.annotation, null);
    assert.equal(result.calls.length, 1);
  });
}

for (const [name, files] of [
  ['a direct edit', [HARNESS_FILE]],
  ['a mixed edit', [OTHER_FILE, HARNESS_FILE]],
  [
    'a file moved out of harness',
    [
      {
        filename: 'packages/core/src/moved.ts',
        previous_filename: 'packages/harness/core/src/moved.ts',
      },
    ],
  ],
  ['an edit on the second page', [...others(100), HARNESS_FILE]],
]) {
  test(`blocks ${name}`, async () => {
    const result = await run({ files, labels: ['large-test-approved'] });
    assert.equal(result.ok, false);
    assert.match(result.annotation, /^::error .*edits packages\/harness\//);
    assert.match(result.annotation, /upstream Harness repository/);
    assert.ok(result.annotation.includes(BYPASS_LABEL));
    assert.match(result.annotation, /re-run 'Lint & Static'/);
    assert.doesNotMatch(result.annotation, /\n/);
  });
}

test('finds harness-source.json on a later page', async () => {
  const result = await run({
    files: [HARNESS_FILE, ...others(99), { filename: SOURCE_FILE }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.calls.length, 2);
});

test('blocks a file list cut off at the API limit', async () => {
  const result = await run({ files: others(MAX_FILES + 1) });
  assert.equal(result.ok, false);
  assert.match(result.annotation, /only the first 3000 files/);
  assert.equal(result.calls.length, MAX_FILES / 100 + 1);
});

test('the label turns the error into a warning', async () => {
  const result = await run({ files: [HARNESS_FILE], labels: [BYPASS_LABEL] });
  assert.equal(result.ok, true);
  assert.match(result.annotation, /^::warning /);
});

test('retries each failed request once, then rejects', async () => {
  const base = { files: [HARNESS_FILE], labels: [BYPASS_LABEL] };
  const retried = await run({ ...base, failures: { files: 1, labels: 1 } });
  assert.equal(retried.ok, true);
  assert.equal(retried.calls.length, 4);
  await assert.rejects(run({ ...base, failures: { files: 2 } }), /files/);
  await assert.rejects(run({ ...base, failures: { labels: 2 } }), /labels/);
});

/** Runs the real script with a stub `curl` that prints `body` or fails. */
function runCli({ body, env = {} }) {
  const bin = mkdtempSync(join(tmpdir(), 'harness-direct-edits-'));
  try {
    writeFileSync(
      join(bin, 'curl'),
      body === undefined
        ? '#!/bin/sh\necho "curl: (22) error: 502" >&2\nexit 22\n'
        : `#!/bin/sh\nfor url do :; done\ncase "$url" in\n  */files*) printf '%s' '${JSON.stringify(body)}' ;;\n  *) printf '%s' '{"labels":[]}' ;;\nesac\n`,
    );
    chmodSync(join(bin, 'curl'), 0o755);
    return spawnSync(
      process.execPath,
      [join(repoRoot, '.github/scripts/check-harness-direct-edits.mjs')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          PR_NUMBER: '1',
          ...env,
        },
      },
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('CLI exits 0 for a clean PR and 1 for a direct edit', () => {
  assert.equal(runCli({ body: [OTHER_FILE] }).status, 0);
  const blocked = runCli({ body: [HARNESS_FILE] });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /^::error title=Harness direct edit::/);
});

test('CLI fails closed when the API or its environment is unavailable', () => {
  for (const result of [
    runCli({}),
    runCli({ body: [OTHER_FILE], env: { PR_NUMBER: '' } }),
  ]) {
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error .*could not run.*failing closed/);
    assert.doesNotMatch(result.stdout, /test-token/);
  }
});

test('ci.yml runs the check in lint_and_static on pull requests', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const jobStart = ci.indexOf('\n  lint_and_static:');
  const jobEnd = ci.indexOf('\n  test_macos:', jobStart);
  assert.ok(jobStart > 0 && jobEnd > jobStart, 'lint_and_static job not found');
  const job = ci.slice(jobStart, jobEnd);

  const step = job.indexOf("- name: 'Check harness direct edits'");
  assert.ok(step > 0, 'harness direct edit step missing');
  const stepBlock = job.slice(step, job.indexOf('\n      - name:', step + 1));
  assert.equal(
    stepBlock.match(/^ {8}if: "(.*)"$/m)?.[1],
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' }}",
  );
  assert.doesNotMatch(stepBlock, /continue-on-error:\s*true/);
  for (const pattern of [
    /^ {10}GITHUB_TOKEN: '\$\{\{ secrets\.GITHUB_TOKEN \}\}'$/m,
    /^ {10}PR_NUMBER: '\$\{\{ github\.event\.pull_request\.number \}\}'$/m,
    /^ {8}run: 'node \.github\/scripts\/check-harness-direct-edits\.mjs'$/m,
  ]) {
    assert.match(stepBlock, pattern);
  }
  assert.ok(
    step < job.indexOf("- name: 'Install dependencies'"),
    'the check needs no dependencies and must run before the install',
  );

  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.split('\n').find((l) => l.trim().startsWith(`${list}:`));
    assert.ok(
      line?.includes('.github/scripts/check-harness-direct-edits.test.mjs'),
      `${list} must run this test`,
    );
  }
});
