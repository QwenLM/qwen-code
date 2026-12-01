import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SIGNAL_WORKFLOW,
  approvers,
  changesSignal,
  evaluate,
} from './approval-gate.mjs';

const review = (login, state, commit_id = 'head') => ({
  user: { login },
  state,
  commit_id,
});

test('requires one human approval for harness_only', () => {
  assert.equal(evaluate('harness_only', ['alice']).ok, true);
  assert.equal(evaluate('harness_only', ['qwen-code-review-bot']).ok, false);
  assert.equal(evaluate('harness_only', ['renovate[bot]']).ok, false);
  assert.equal(
    evaluate('harness_only', ['qwen-code-review-bot', 'alice']).ok,
    true,
  );
  assert.equal(
    evaluate('harness_only', ['qwen-code-review-bot']).summary,
    '0/1 human approvals',
  );
});

test('requires two approvals otherwise, where the bot may be one', () => {
  for (const profile of ['full', 'docs_only', 'github_ci_only', 'java_only']) {
    assert.equal(evaluate(profile, ['alice']).ok, false, profile);
    assert.equal(
      evaluate(profile, ['qwen-code-review-bot', 'alice']).ok,
      true,
      profile,
    );
  }
});

// Runs the real script against a stub `gh` that records every status post.
function runGate({ permissionFails }) {
  const dir = mkdtempSync(join(tmpdir(), 'approval-gate-'));
  const log = join(dir, 'statuses.log');
  // An earlier run already found two approvals on this head.
  writeFileSync(log, 'state=success\n');
  const reviews = [
    review('alice', 'APPROVED'),
    review('bob', 'APPROVED'),
    review('alice', 'DISMISSED'),
  ];
  writeFileSync(
    join(dir, 'gh'),
    [
      '#!/usr/bin/env bash',
      'case "$*" in',
      `  *statuses/*) echo "$4" >> '${log}' ;;`,
      `  *collaborators/*) ${permissionFails ? 'exit 1' : 'echo write'} ;;`,
      '  *pulls/7/files*) echo \'[[{"filename":"a.ts"}]]\' ;;',
      `  *pulls/7/reviews*) echo '[${JSON.stringify(reviews)}]' ;;`,
      '  *--jq*) exit 1 ;;',
      '  *pulls/7) echo \'{"state":"open","head":{"sha":"head"},"changed_files":1}\' ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./approval-gate.mjs', import.meta.url)),
      'o/r',
      '7',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    },
  );
  const states = readFileSync(log, 'utf8').trim().split('\n');
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, last: states.at(-1) };
}

test('a dismissal followed by a permission outage leaves pending, not the earlier success', () => {
  const failed = runGate({ permissionFails: true });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.last, 'state=pending');
  // Control: the same dismissal with a healthy API also ends pending (1/2).
  const healthy = runGate({ permissionFails: false });
  assert.equal(healthy.status, 0);
  assert.equal(healthy.last, 'state=pending');
});

test('counts each reviewer once, by their latest decisive review', () => {
  assert.deepEqual(
    approvers(
      [
        review('a', 'APPROVED'),
        review('a', 'APPROVED'),
        review('b', 'APPROVED'),
        review('b', 'COMMENTED'),
        review('c', 'APPROVED'),
        review('c', 'CHANGES_REQUESTED'),
        review('d', 'CHANGES_REQUESTED'),
        review('d', 'APPROVED'),
      ],
      'head',
    ),
    ['a', 'b', 'd'],
  );
});

test('ignores dismissed approvals and approvals of an older head', () => {
  assert.deepEqual(
    approvers(
      [
        review('a', 'APPROVED'),
        review('a', 'DISMISSED'),
        review('b', 'APPROVED', 'old'),
        { state: 'APPROVED', commit_id: 'head', user: null },
      ],
      'head',
    ),
    [],
  );
});

test('blocks success when a PR changes, deletes or renames the signal workflow', () => {
  assert.equal(changesSignal([{ filename: SIGNAL_WORKFLOW }]), true);
  assert.equal(
    changesSignal([
      {
        filename: '.github/workflows/other.yml',
        previous_filename: SIGNAL_WORKFLOW,
      },
    ]),
    true,
  );
  assert.equal(
    changesSignal([
      { filename: 'packages/qwen/src/main.ts' },
      { filename: '.github/workflows/approval-gate.yml' },
    ]),
    false,
  );
});
