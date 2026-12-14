/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const CLOSURE = [
  'scripts/check-file-sizes.mjs',
  'scripts/ts-file-size-ratchet.mjs',
  '.github/scripts/check-test-file-size.mjs',
  '.github/scripts/check-test-growth.mjs',
];

const MANIFEST = {
  largeFileThreshold: 5000,
  globalMaxLines: 10000,
  pins: { 'packages/core/src/pinned.ts': 6000 },
};

// Hermetic: the host's global core.hooksPath (an AK-scanning pre-push hook)
// otherwise rejects git operations in these throwaway repositories.
function seed() {
  const dir = mkdtempSync(join(tmpdir(), 'check-file-sizes-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'commit.gpgsign', 'false');
  for (const rel of CLOSURE) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(resolve(REPO_ROOT, rel), join(dir, rel));
  }
  mkdirSync(join(dir, 'packages/core/src'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/ts-file-size-ratchet.json'),
    JSON.stringify(MANIFEST),
  );
  const write = (rel, lines) =>
    writeFileSync(join(dir, rel), 'x\n'.repeat(lines));
  write('packages/core/src/pinned.ts', 6000);
  write('packages/core/src/big.test.ts', 2600);
  writeFileSync(join(dir, 'README.md'), 'doc\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('checkout', '-b', 'feature');
  return { dir, git, write };
}

function run(dir, args) {
  const result = spawnSync(
    process.execPath,
    [join(dir, 'scripts/check-file-sizes.mjs'), ...args],
    { cwd: dir, encoding: 'utf8' },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('check-file-sizes unified local entry', () => {
  it('passes an untouched branch without a token or network', () => {
    const { dir } = seed();
    try {
      const result = run(dir, []);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('File size guards passed.');
      expect(result.stdout).toContain('== production file sizes');
      expect(result.stdout).toContain('== tests file sizes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports BOTH guards when production and test files are over their limits', () => {
    const { dir, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6016);
      write('packages/core/src/big.test.ts', 2651);
      const result = run(dir, []);
      expect(result.status).toBe(1);
      // The load-bearing property: the first guard's failure must not hide the
      // second guard's findings, which is what CI's early exit used to do.
      expect(result.stdout).toContain('packages/core/src/pinned.ts');
      expect(result.stdout).toContain('packages/core/src/big.test.ts');
      expect(result.stdout).toContain(
        'File size guards FAILED: production, tests.',
      );
      expect(result.stdout).toContain('npm run check:file-sizes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still runs the second guard when only the first one fails', () => {
    const { dir, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6016);
      // A legal test-file edit, so the second guard demonstrably evaluated it
      // rather than reporting an empty diff.
      write('packages/core/src/big.test.ts', 2610);
      const result = run(dir, []);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('== tests file sizes');
      expect(result.stdout).toMatch(
        /Test file size check passed \(base [0-9a-f]{12}, 1 changed test file\(s\) within limits\)\./,
      );
      expect(result.stdout).toContain('File size guards FAILED: production.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails on a test-only violation while production stays green', () => {
    const { dir, write } = seed();
    try {
      write('packages/core/src/big.test.ts', 2651);
      const result = run(dir, []);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('File size guards FAILED: tests.');
      expect(result.stdout).toMatch(
        /Production file size check passed \(base [0-9a-f]{12}, 0 changed production file\(s\) within limits\)\./,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--base overrides the resolved merge base and --json aggregates both guards', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6016);
      write('packages/core/src/big.test.ts', 2651);
      git('commit', '-am', 'grow both');

      const explicit = run(dir, ['--base', 'main', '--json']);
      expect(explicit.status).toBe(1);
      const payload = JSON.parse(explicit.stdout);
      expect(payload.ok).toBe(false);
      expect(payload.guards.map((guard) => guard.name)).toEqual([
        'production',
        'tests',
      ]);
      expect(payload.guards.every((guard) => guard.status === 1)).toBe(true);
      expect(payload.guards[0].red[0].path).toBe('packages/core/src/pinned.ts');
      expect(payload.guards[1].red[0].path).toBe(
        'packages/core/src/big.test.ts',
      );

      // The committed growth is invisible to a base at the branch tip.
      const tip = run(dir, ['--base', 'HEAD', '--json']);
      expect(tip.status, tip.stderr).toBe(0);
      expect(JSON.parse(tip.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--staged forwards the lint-staged file list to both guards', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6001);
      write('packages/core/src/big.test.ts', 2601);
      git(
        'add',
        'packages/core/src/pinned.ts',
        'packages/core/src/big.test.ts',
      );
      // The formatter expands both files. lint-staged re-stages only after the
      // whole chain, so the guard must judge the working tree for these paths.
      write('packages/core/src/pinned.ts', 6016);
      write('packages/core/src/big.test.ts', 2651);

      const staged = run(dir, [
        '--staged',
        'packages/core/src/pinned.ts',
        'packages/core/src/big.test.ts',
        '--json',
      ]);
      expect(staged.status).toBe(1);
      const payload = JSON.parse(staged.stdout);
      expect(payload.guards[0].red[0].headLines).toBe(6016);
      expect(payload.guards[1].red[0].headLines).toBe(2651);

      const unrelated = run(dir, ['--staged', 'README.md', '--json']);
      expect(unrelated.status, unrelated.stderr).toBe(0);
      expect(JSON.parse(unrelated.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs after the formatters in lint-staged, so their rewrites are judged', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'),
    );
    expect(pkg.scripts['check:file-sizes']).toBe(
      'node scripts/check-file-sizes.mjs',
    );
    const chain = pkg['lint-staged']['*.{js,jsx,ts,tsx}'];
    const at = chain.indexOf('node scripts/check-file-sizes.mjs --staged');
    expect(at, 'guard missing from lint-staged').toBeGreaterThan(-1);
    // A guard ahead of the formatters would judge the pre-format content and
    // miss growth the formatting itself introduces.
    for (const task of [
      'prettier --write',
      'oxlint --fix --deny-warnings --no-error-on-unmatched-pattern',
      'eslint --fix --max-warnings 0 --no-warn-ignored',
    ]) {
      expect(chain.indexOf(task), task).toBeGreaterThan(-1);
      expect(
        chain.indexOf(task),
        `${task} must precede the guard`,
      ).toBeLessThan(at);
    }
  });

  it('rejects an unknown argument and a --base without a ref', () => {
    const { dir } = seed();
    try {
      const unknown = run(dir, ['--nope']);
      expect(unknown.status).not.toBe(0);
      expect(unknown.stderr).toContain('unknown argument: --nope');
      const missing = run(dir, ['--base']);
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain('--base requires a ref');
      const combined = run(dir, ['--base', 'main', '--staged']);
      expect(combined.status).not.toBe(0);
      expect(combined.stderr).toContain(
        '--base cannot be combined with --staged',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the guards when invoked through a symlinked checkout path', () => {
    const { dir, write } = seed();
    const alias = `${dir}-alias`;
    try {
      symlinkSync(dir, alias, 'dir');
      // The no-op signature is exit 0 with empty stdout; assert the guards
      // actually ran, not merely that the process exited cleanly.
      const clean = spawnSync(
        process.execPath,
        [join(alias, 'scripts/check-file-sizes.mjs')],
        { cwd: alias, encoding: 'utf8' },
      );
      expect(clean.status, clean.stderr).toBe(0);
      expect(clean.stdout).toContain('File size guards passed.');

      write('packages/core/src/pinned.ts', 6016);
      const red = spawnSync(
        process.execPath,
        [join(alias, 'scripts/check-file-sizes.mjs')],
        { cwd: alias, encoding: 'utf8' },
      );
      expect(red.status).toBe(1);
      expect(red.stdout).toContain('packages/core/src/pinned.ts');
    } finally {
      rmSync(alias, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--json carries the fail-closed reason when no base resolves', () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-file-sizes-nobase-'));
    try {
      // A single commit on a non-main branch with no origin: every ladder
      // candidate fails, so both guards must fail closed with a reason.
      const git = (...args) =>
        execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
      git('init', '--initial-branch=trunk');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('config', 'commit.gpgsign', 'false');
      for (const rel of CLOSURE) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        copyFileSync(resolve(REPO_ROOT, rel), join(dir, rel));
      }
      writeFileSync(
        join(dir, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify(MANIFEST),
      );
      writeFileSync(join(dir, 'README.md'), 'doc\n');
      git('add', '.');
      git('commit', '-m', 'base');

      const result = run(dir, ['--json']);
      expect(result.status).toBe(1);
      const payload = JSON.parse(result.stdout);
      expect(payload.ok).toBe(false);
      for (const guard of payload.guards) {
        expect(guard.status).toBe(1);
        expect(guard.output).toContain('no local base resolved');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--staged accepts the absolute paths lint-staged passes', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6001);
      git('add', 'packages/core/src/pinned.ts');
      write('packages/core/src/pinned.ts', 6016);
      const result = run(dir, [
        '--staged',
        join(dir, 'packages/core/src/pinned.ts'),
        '--json',
      ]);
      expect(result.status).toBe(1);
      const payload = JSON.parse(result.stdout);
      expect(payload.guards[0].red[0].headLines).toBe(6016);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
