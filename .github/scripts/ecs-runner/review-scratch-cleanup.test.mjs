import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(
    new URL('../../workflows/qwen-code-pr-review.yml', import.meta.url),
    'utf8',
  ),
);
const steps = workflow.jobs['review-pr'].steps;
const prepare = steps.find((s) => s.id === 'review_scratch');
const cleanup = steps.find((s) => s.name === 'Clean review scratch directory');
const review = steps.find((s) => s.name === 'Run review');
const worktreeCleanup = steps.find((s) => s.name === 'Clean review worktrees');

test('review scratch cleanup runs after artifacts and only removes its own directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-cleanup-test-'));
  const outside = mkdtempSync(join(tmpdir(), 'review-cleanup-outside-'));
  const output = join(root, 'output');
  const env = { ...process.env, RUNNER_TEMP: root, GITHUB_OUTPUT: output };
  const run = (script, extra = {}) =>
    spawnSync('bash', ['-e', '-c', script], {
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
  try {
    assert.equal(run(prepare.run).status, 0);
    const scratch = readFileSync(output, 'utf8').trim().slice(4);
    const sibling = join(root, 'qwen-review-scratch.other');
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'keep'), 'other job');
    mkdirSync(join(scratch, 'verify-copy'));
    writeFileSync(join(scratch, 'verify-copy', 'data'), 'test');
    symlinkSync(sibling, join(scratch, 'outside'));
    assert.equal(run(cleanup.run, { REVIEW_SCRATCH: scratch }).status, 0);
    assert.equal(existsSync(scratch), false);
    assert.equal(existsSync(join(sibling, 'keep')), true);
    assert.equal(run(cleanup.run, { REVIEW_SCRATCH: scratch }).status, 0);
    // Read-only / 0000 nested trees created inside /tmp (= REVIEW_SCRATCH)
    // must be repaired and removed without touching symlink targets outside
    // the scratch dir.
    const readonlyScratch = join(root, 'qwen-review-scratch.readonly');
    const readonlyOuter = join(readonlyScratch, 'locked');
    const readonlyInner = join(readonlyOuter, 'inner');
    const externalLocked = join(outside, 'external-locked');
    mkdirSync(readonlyInner, { recursive: true });
    writeFileSync(join(readonlyInner, 'file'), 'locked');
    mkdirSync(externalLocked);
    chmodSync(externalLocked, 0o500);
    symlinkSync(externalLocked, join(readonlyScratch, 'escape'));
    chmodSync(join(readonlyInner, 'file'), 0o444);
    chmodSync(readonlyInner, 0o000);
    chmodSync(readonlyOuter, 0o000);
    try {
      const roCleanup = run(cleanup.run, { REVIEW_SCRATCH: readonlyScratch });
      assert.equal(roCleanup.status, 0);
      assert.equal(existsSync(readonlyScratch), false);
      assert.equal(statSync(externalLocked).mode & 0o200, 0);
      if (process.getuid?.() !== 0) {
        assert.match(roCleanup.stdout, /after repairing read-only permissions/);
      }
    } finally {
      chmodSync(externalLocked, 0o755);
      if (existsSync(readonlyOuter)) chmodSync(readonlyOuter, 0o755);
      if (existsSync(readonlyInner)) chmodSync(readonlyInner, 0o755);
    }
    for (const invalid of [
      root,
      outside,
      `${root}/qwen-review-scratch.x/../qwen-review-scratch.other`,
    ]) {
      assert.notEqual(run(cleanup.run, { REVIEW_SCRATCH: invalid }).status, 0);
    }
    // A replaced top-level directory must unlink the symlink, not its target.
    symlinkSync(sibling, scratch);
    assert.equal(run(cleanup.run, { REVIEW_SCRATCH: scratch }).status, 0);
    assert.equal(existsSync(join(sibling, 'keep')), true);
    const failedScratch = join(root, 'qwen-review-scratch.failed');
    const bin = join(root, 'bin');
    mkdirSync(failedScratch);
    mkdirSync(bin);
    writeFileSync(join(bin, 'rm'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
    const failedCleanup = run(cleanup.run, {
      REVIEW_SCRATCH: failedScratch,
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(failedCleanup.status, 0);
    assert.match(failedCleanup.stdout, /::error::Could not remove/);
    assert.equal(
      cleanup.if,
      "always() && steps.review_scratch.outputs.dir != ''",
    );
    const uploadIndex = steps.findIndex(
      (s) => s.name === 'Upload review artifacts',
    );
    assert.notEqual(uploadIndex, -1);
    assert.ok(steps.indexOf(cleanup) > uploadIndex);
    assert.equal(review.env.TMPDIR, '${{ steps.review_scratch.outputs.dir }}');
    assert.match(
      review.run,
      /--append-system-prompt .*TMPDIR=\$\{TMPDIR:-\/tmp\}/,
    );
    assert.match(
      worktreeCleanup.run,
      /"\$\{RUNNER_TEMP:-\/tmp\}"\/qwen-review-scratch\.\*/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
