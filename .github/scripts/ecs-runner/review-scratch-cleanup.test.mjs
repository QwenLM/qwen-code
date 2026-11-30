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
    spawnSync(
      'bash',
      ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script],
      {
        env: { ...env, ...extra },
        encoding: 'utf8',
      },
    );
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
    // Deeply nested (20-level) mode-000 trees created inside /tmp
    // (= REVIEW_SCRATCH) must be repaired in a single traversal and removed
    // without touching symlink targets or their contents outside scratch (R2-1, R2-5).
    const readonlyScratch = join(root, 'qwen-review-scratch.readonly');
    const externalLocked = join(outside, 'external-locked');
    mkdirSync(externalLocked);
    writeFileSync(join(externalLocked, 'keep'), 'external');
    chmodSync(externalLocked, 0o500);
    const deepDirs = [];
    let current = readonlyScratch;
    for (let level = 1; level <= 20; level += 1) {
      current = join(current, `d${level}`);
      deepDirs.push(current);
    }
    mkdirSync(current, { recursive: true });
    writeFileSync(join(current, 'file'), 'locked');
    symlinkSync(externalLocked, join(readonlyScratch, 'escape'));
    chmodSync(join(current, 'file'), 0o444);
    for (let i = deepDirs.length - 1; i >= 0; i -= 1) {
      chmodSync(deepDirs[i], 0o000);
    }
    chmodSync(readonlyScratch, 0o000);
    try {
      const roCleanup = run(cleanup.run, { REVIEW_SCRATCH: readonlyScratch });
      assert.equal(roCleanup.status, 0);
      assert.equal(existsSync(readonlyScratch), false);
      assert.equal(statSync(externalLocked).mode & 0o200, 0);
      assert.equal(existsSync(join(externalLocked, 'keep')), true);
      if (process.getuid?.() !== 0) {
        assert.match(roCleanup.stdout, /after repairing read-only permissions/);
      }
    } finally {
      chmodSync(externalLocked, 0o755);
      if (existsSync(readonlyScratch)) chmodSync(readonlyScratch, 0o755);
      for (const dir of deepDirs) {
        if (existsSync(dir)) chmodSync(dir, 0o755);
      }
    }
    // Missing/failing realpath must degrade to raw paths and still run the
    // read-only repair ladder rather than leaving scratch behind (R2-4).
    const noRealpathScratch = join(root, 'qwen-review-scratch.norealpath');
    const noRealpathNested = join(noRealpathScratch, 'locked');
    const noRealpathBin = join(root, 'no-realpath-bin');
    mkdirSync(noRealpathNested, { recursive: true });
    mkdirSync(noRealpathBin);
    writeFileSync(join(noRealpathNested, 'file'), 'locked');
    writeFileSync(join(noRealpathBin, 'realpath'), '#!/bin/bash\nexit 1\n', {
      mode: 0o755,
    });
    chmodSync(join(noRealpathNested, 'file'), 0o444);
    chmodSync(noRealpathNested, 0o000);
    try {
      const noRealpathCleanup = run(cleanup.run, {
        REVIEW_SCRATCH: noRealpathScratch,
        PATH: `${noRealpathBin}:${process.env.PATH}`,
      });
      assert.equal(noRealpathCleanup.status, 0);
      assert.equal(existsSync(noRealpathScratch), false);
      if (process.getuid?.() !== 0) {
        assert.match(
          noRealpathCleanup.stdout,
          /after repairing read-only permissions/,
        );
      }
    } finally {
      if (existsSync(noRealpathNested)) chmodSync(noRealpathNested, 0o755);
    }
    // When both realpath calls succeed and disagree (path resolves outside
    // RUNNER_TEMP), the refusal arm must warn and skip chmod/rm repair (R5-1).
    const refusedScratch = join(root, 'qwen-review-scratch.refused');
    const refusedNested = join(refusedScratch, 'locked');
    const refusedBin = join(root, 'refused-realpath-bin');
    mkdirSync(refusedNested, { recursive: true });
    mkdirSync(refusedBin);
    writeFileSync(join(refusedNested, 'file'), 'locked');
    writeFileSync(
      join(refusedBin, 'realpath'),
      [
        '#!/bin/bash',
        'if [ "${1:-}" = "--" ]; then shift; fi',
        'if [ "${1:-}" = "$REFUSED_SCRATCH" ]; then',
        '  printf "%s\\n" "$REFUSED_OUTSIDE/escaped"',
        'else',
        '  printf "%s\\n" "$1"',
        'fi',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    chmodSync(join(refusedNested, 'file'), 0o444);
    chmodSync(refusedNested, 0o000);
    try {
      const refusedCleanup = run(cleanup.run, {
        REVIEW_SCRATCH: refusedScratch,
        PATH: `${refusedBin}:${process.env.PATH}`,
        REFUSED_SCRATCH: refusedScratch,
        REFUSED_OUTSIDE: outside,
      });
      assert.equal(refusedCleanup.status, 0);
      if (process.getuid?.() !== 0) {
        assert.match(
          refusedCleanup.stdout,
          /::warning::Refusing to repair review scratch directory: path resolved outside runner temp/,
        );
        assert.doesNotMatch(
          refusedCleanup.stdout,
          /after repairing read-only permissions/,
        );
        assert.equal(existsSync(refusedScratch), true);
        assert.equal(statSync(refusedNested).mode & 0o777, 0o000);
      }
    } finally {
      if (existsSync(refusedNested)) chmodSync(refusedNested, 0o755);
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
    // Sudo escalation rung: when user-mode rm fails (e.g. foreign-owned
    // residue), passwordless sudo repairs ownership/permissions via find and
    // lets the follow-up rm succeed without traversing symlinks.
    const sudoScratch = join(root, 'qwen-review-scratch.sudorepair');
    const sudoBin = join(root, 'sudo-bin');
    const sudoLog = join(root, 'sudo.log');
    const sudoFlag = join(root, 'sudo-repaired');
    mkdirSync(sudoScratch);
    mkdirSync(sudoBin);
    writeFileSync(sudoLog, '');
    writeFileSync(
      join(sudoBin, 'sudo'),
      [
        '#!/bin/bash',
        'printf "%s\\n" "$*" >> "$SUDO_LOG"',
        'if [ "${1:-}" = "-n" ] && [ "${2:-}" = "true" ]; then exit 0; fi',
        'if [ "${1:-}" = "-n" ]; then shift; fi',
        'touch "$SUDO_FLAG"',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(sudoBin, 'rm'),
      [
        '#!/bin/bash',
        'if [ ! -f "$SUDO_FLAG" ]; then exit 1; fi',
        'exec /bin/rm "$@"',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const sudoCleanup = run(cleanup.run, {
      REVIEW_SCRATCH: sudoScratch,
      PATH: `${sudoBin}:${process.env.PATH}`,
      SUDO_LOG: sudoLog,
      SUDO_FLAG: sudoFlag,
    });
    assert.equal(sudoCleanup.status, 0);
    assert.equal(existsSync(sudoScratch), false);
    assert.match(sudoCleanup.stdout, /after sudo ownership\/permission repair/);
    const sudoCalls = readFileSync(sudoLog, 'utf8');
    assert.match(sudoCalls, /-n find .* -exec chown -h /);
    assert.match(sudoCalls, /-n chmod -R u\+rwX /);
    const failedScratch = join(root, 'qwen-review-scratch.failed');
    const bin = join(root, 'bin');
    mkdirSync(failedScratch);
    mkdirSync(bin);
    writeFileSync(join(bin, 'rm'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(bin, 'sudo'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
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
