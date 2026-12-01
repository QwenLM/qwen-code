import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SIGNAL_WORKFLOW,
  approvers,
  changesSignal,
  requiredApprovals,
} from './approval-gate.mjs';

const review = (login, state, commit_id = 'head') => ({
  user: { login },
  state,
  commit_id,
});

test('requires one approval for harness_only and two otherwise', () => {
  assert.equal(requiredApprovals('harness_only'), 1);
  for (const profile of [
    'full',
    'docs_only',
    'github_ci_only',
    'java_only',
    '',
  ]) {
    assert.equal(requiredApprovals(profile), 2, profile);
  }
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
