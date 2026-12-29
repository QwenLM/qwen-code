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
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./review-pr-trust.mjs', import.meta.url));

/**
 * Run the oracle. The planted `gh` ignores nothing: it records its argv, so a
 * wrong lookup target fails here instead of being answered (R3-8).
 */
function run({ event, pr = {}, ghFails = false, env: extraEnv = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'review-pr-trust-'));
  try {
    writeFileSync(
      join(dir, 'gh'),
      ghFails
        ? '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_ARGV"\nexit 1\n'
        : '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_ARGV"\nprintf \'%s\\n\' "$PR_JSON"\n',
      { mode: 0o755 },
    );
    chmodSync(join(dir, 'gh'), 0o755);
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const argvLog = join(dir, 'argv');
    writeFileSync(argvLog, '');
    const run = spawnSync(process.execPath, [script], {
      env: {
        ...process.env,
        PATH: `${dir}:/usr/bin:/bin`,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_EVENT_JSON: JSON.stringify(event),
        GITHUB_OUTPUT: output,
        GH_ARGV: argvLog,
        PR_JSON: JSON.stringify(pr),
        VERIFIED_WRITE_PERMISSION: '',
        ...extraEnv,
      },
      encoding: 'utf8',
    });
    return {
      status: run.status,
      output: readFileSync(output, 'utf8'),
      argv: readFileSync(argvLog, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const basePr = {
  number: 7,
  state: 'open',
  head: {
    sha: 'a'.repeat(40),
    repo: { full_name: 'FORK/qwen-code' },
  },
};
const reviewRequest = {
  issue: { number: 7, pull_request: {} },
  comment: { body: '@qwen-code /review' },
};

test('classifies trust and safely ignores unrelated events', () => {
  assert.deepEqual(run({ event: reviewRequest, pr: basePr }), {
    status: 0,
    output: `untrusted=true\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
    argv: 'api repos/QwenLM/qwen-code/pulls/7\n',
  });
  const sameRepo = {
    pull_request: {
      ...basePr,
      head: { ...basePr.head, repo: { full_name: 'qwenlm/QWEN-CODE' } },
    },
  };
  assert.deepEqual(run({ event: sameRepo }), {
    status: 0,
    output: `untrusted=false\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
    argv: '',
  });
  for (const event of [
    { ...reviewRequest, comment: { body: 'LGTM' } },
    { pull_request: { ...basePr, state: 'CLOSED' } },
  ]) {
    const { status, output } = run({ event, pr: basePr });
    assert.equal(status, 0);
    assert.match(output, /untrusted=true/);
    assert.match(output, /head_sha=\n/);
  }
});

test('a failed PR lookup fails the job instead of ending all-green', () => {
  const { status, output, argv } = run({
    event: reviewRequest,
    ghFails: true,
  });
  // The fail-safe OUTPUTS still never read as trusted or name a head…
  assert.equal(output, 'untrusted=true\npr_number=\nhead_sha=\n');
  // …but the run is red, so the requested review is visibly owed (R3-1).
  assert.notEqual(status, 0);
  // The unrelated-comment control above stays exit 0 with the same outputs.
  assert.equal(argv, 'api repos/QwenLM/qwen-code/pulls/7\n');
});

test('trusts API-verified write-permission authors on their own fork only', () => {
  const ownForkPr = {
    ...basePr,
    user: { login: 'Maintainer' },
    head: {
      ...basePr.head,
      repo: {
        full_name: 'maintainer/qwen-code',
        owner: { login: 'maintainer' },
      },
    },
  };
  assert.deepEqual(
    run({
      event: { pull_request: ownForkPr },
      env: { VERIFIED_WRITE_PERMISSION: 'true' },
    }),
    {
      status: 0,
      output: `untrusted=false\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
      argv: '',
    },
  );
  assert.deepEqual(
    run({
      event: { pull_request: ownForkPr },
      env: { VERIFIED_WRITE_PERMISSION: 'false' },
    }),
    {
      status: 0,
      output: `untrusted=true\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
      argv: '',
    },
  );
  const thirdPartyForkPr = {
    ...ownForkPr,
    head: {
      ...basePr.head,
      repo: {
        full_name: 'stranger/qwen-code',
        owner: { login: 'stranger' },
      },
    },
  };
  assert.deepEqual(
    run({
      event: { pull_request: thirdPartyForkPr },
      env: { VERIFIED_WRITE_PERMISSION: 'true' },
    }),
    {
      status: 0,
      output: `untrusted=true\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
      argv: '',
    },
  );
});

test('a dispatched review reads the pr_number input', () => {
  const { status, output, argv } = run({
    event: { inputs: { pr_number: 7 } },
    pr: basePr,
  });
  assert.equal(status, 0);
  assert.equal(
    output,
    `untrusted=true\npr_number=7\nhead_sha=${basePr.head.sha}\n`,
  );
  assert.equal(argv, 'api repos/QwenLM/qwen-code/pulls/7\n');
});
