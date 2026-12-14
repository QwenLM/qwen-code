/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BYPASS_LABEL,
  MAX_LARGE_FILE_NET_GROWTH,
  SOURCE_ROOTS,
  countNewlines,
  evaluateProductionFileDiff,
  evaluateRatchet,
  isMeasuredProductionFile,
  loadDefaultManifest,
  measureProductionFiles,
} from '../ts-file-size-ratchet.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// The CLI shares its diff plumbing with the test-file guard, so an isolated
// run needs the whole import closure, not just the entry script.
const CLI_CLOSURE = [
  'scripts/ts-file-size-ratchet.mjs',
  '.github/scripts/check-test-file-size.mjs',
  '.github/scripts/check-test-growth.mjs',
];

function installCli(tmp) {
  for (const rel of CLI_CLOSURE) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true });
    copyFileSync(resolve(REPO_ROOT, rel), join(tmp, rel));
  }
}

// Hermetic: the host's global core.hooksPath (an AK-scanning pre-push hook)
// otherwise rejects pushes to these throwaway remotes.
function initFixture(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'commit.gpgsign', 'false');
  return git;
}

function runCli(cwd, args, env = {}) {
  const run = spawnSync(
    process.execPath,
    [join(cwd, 'scripts/ts-file-size-ratchet.mjs'), ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, ...env } },
  );
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe('ts-file-size-ratchet helpers', () => {
  it('counts newline bytes like wc -l', () => {
    expect(countNewlines('')).toBe(0);
    expect(countNewlines('single line without newline')).toBe(0);
    expect(countNewlines('a\nb\nc\n')).toBe(3);
    expect(countNewlines(Buffer.from('a\r\nb\r\n'))).toBe(2);
  });

  it('includes in-scope production TS/TSX files and excludes tests, fixtures, i18n, and data tables', () => {
    expect(isMeasuredProductionFile('packages/core/src/config/config.ts')).toBe(
      true,
    );
    expect(isMeasuredProductionFile('packages/web-shell/client/App.tsx')).toBe(
      true,
    );
    expect(
      isMeasuredProductionFile('packages/channels/base/src/ChannelBase.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/bridgeClient.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/sdk-typescript/src/daemon/types.ts'),
    ).toBe(true);

    // Out of scope or non-production files
    expect(
      isMeasuredProductionFile('packages/harness/core/src/config/config.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/channels/base/dist/ChannelBase.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/config/config.test.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/App.spec.tsx'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/foo.test-helper.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/types.d.ts')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/__tests__/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/generated/client.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/web-shell/client/i18n.tsx')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/web-shell/client/i18n-zh-tw.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/utils/unicodeConfusables.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/i18n/locales/en.js'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/lsp/__e2e__/smoke.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/e2e/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/test/setup.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/internal/testUtils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/core/src/telemetry/loggers.test.circular.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/managed/managed-diagnostics.test-fixtures.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/channels/qr-login-contract.type-test.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/core/src/agents/runtime/agent-core-test-mock.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/utils/bun-pty-test-utils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/test-tls-cert.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/mocks/msw.ts')).toBe(
      false,
    );
    // Production files containing "test" or "stub" in their name stay measured
    expect(
      isMeasuredProductionFile(
        'packages/cli/src/commands/review/test-efficacy.ts',
      ),
    ).toBe(true);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/sidebar/pr-attention-messages.transcript-stub.ts',
      ),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages\\core\\src\\config\\config.ts'),
    ).toBe(true);
  });

  it('walks configured source roots, skips test dirs, and throws on missing roots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-'));
    try {
      mkdirSync(join(tmp, 'packages/core/src/nested'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/__tests__'), { recursive: true });
      writeFileSync(join(tmp, 'packages/core/src/nested/live.ts'), 'a\nb\nc\n');
      writeFileSync(
        join(tmp, 'packages/core/src/nested/live.test.ts'),
        'x\ny\n',
      );
      writeFileSync(join(tmp, 'packages/core/src/__tests__/fixture.ts'), 'x\n');

      const sizes = measureProductionFiles(tmp, ['packages/core/src']);
      expect([...sizes.entries()]).toEqual([
        ['packages/core/src/nested/live.ts', 3],
      ]);

      expect(() =>
        measureProductionFiles(tmp, ['packages/does-not-exist/src']),
      ).toThrow('Configured source root does not exist');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces all four ratchet rules and manifest invariants', () => {
    const baseManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/cli/src/big.ts': 7000,
        'packages/core/src/huge.ts': 10000,
      },
    };
    const baseSizes = new Map([
      ['packages/cli/src/big.ts', 7000],
      ['packages/cli/src/small.ts', 4999],
      ['packages/core/src/huge.ts', 9500],
    ]);

    expect(evaluateRatchet(baseManifest, baseSizes)).toEqual([]);

    // Rule 1: global ceiling exceeded
    const globalViolations = evaluateRatchet(
      {
        ...baseManifest,
        globalMaxLines: 9000,
        pins: {
          'packages/cli/src/big.ts': 7000,
          'packages/core/src/huge.ts': 9000,
        },
      },
      baseSizes,
    );
    expect(
      globalViolations.some((v) => v.includes('above the global ceiling 9000')),
    ).toBe(true);

    // Rule 2: pinned file grew past its ceiling
    const grewSizes = new Map(baseSizes);
    grewSizes.set('packages/cli/src/big.ts', 7001);
    expect(evaluateRatchet(baseManifest, grewSizes)).toEqual([
      expect.stringContaining(
        'packages/cli/src/big.ts grew to 7001 lines, above its ratchet ceiling 7000',
      ),
    ]);

    // Rule 3: unpinned file reached largeFileThreshold
    const unpinnedSizes = new Map(baseSizes);
    unpinnedSizes.set('packages/cli/src/small.ts', 5000);
    expect(evaluateRatchet(baseManifest, unpinnedSizes)).toEqual([
      expect.stringContaining(
        'packages/cli/src/small.ts reached 5000 lines (>= 5000) without a pin',
      ),
    ]);

    // Rule 4: stale pin pointing to removed file
    const deletedSizes = new Map(baseSizes);
    deletedSizes.delete('packages/cli/src/big.ts');
    expect(evaluateRatchet(baseManifest, deletedSizes)).toEqual([
      expect.stringContaining('stale ratchet pin "packages/cli/src/big.ts"'),
    ]);

    // Manifest invariant: unsorted pin keys and pin above globalMaxLines
    const badManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/core/src/huge.ts': 10001,
        'packages/cli/src/big.ts': 7000,
      },
    };
    const manifestViolations = evaluateRatchet(badManifest, baseSizes);
    expect(
      manifestViolations.some((v) =>
        v.includes('must be sorted in ascending ASCII order'),
      ),
    ).toBe(true);
    expect(
      manifestViolations.some((v) =>
        v.includes('ceiling 10001 exceeds globalMaxLines 10000'),
      ),
    ).toBe(true);
  });

  it('keeps pins below largeFileThreshold enforced and rejects malformed manifests or non-normalized pin keys', () => {
    const shrunkManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/cli/src/shrunk.ts': 4500,
      },
    };
    expect(
      evaluateRatchet(
        shrunkManifest,
        new Map([['packages/cli/src/shrunk.ts', 4500]]),
      ),
    ).toEqual([]);
    expect(
      evaluateRatchet(
        shrunkManifest,
        new Map([['packages/cli/src/shrunk.ts', 4501]]),
      ),
    ).toEqual([
      expect.stringContaining(
        'packages/cli/src/shrunk.ts grew to 4501 lines, above its ratchet ceiling 4500',
      ),
    ]);

    expect(evaluateRatchet(null, new Map())).toEqual([
      expect.stringContaining('must be an object containing a `pins` map'),
    ]);
    const invalidFields = evaluateRatchet(
      {
        largeFileThreshold: 0,
        globalMaxLines: 100.5,
        pins: {
          'packages\\cli\\src\\win.ts': -5,
        },
      },
      new Map([['packages/cli/src/win.ts', 10]]),
    );
    expect(
      invalidFields.some((v) =>
        v.includes('largeFileThreshold must be a positive integer'),
      ),
    ).toBe(true);
    expect(
      invalidFields.some((v) =>
        v.includes('globalMaxLines must be an integer >= largeFileThreshold'),
      ),
    ).toBe(true);
    expect(
      invalidFields.some((v) =>
        v.includes('must have a positive integer ceiling'),
      ),
    ).toBe(true);

    const nonNormalizedPin = evaluateRatchet(
      {
        largeFileThreshold: 5000,
        globalMaxLines: 10000,
        pins: {
          'packages\\cli\\src\\win.ts': 6000,
        },
      },
      new Map([['packages/cli/src/win.ts', 5500]]),
    );
    expect(
      nonNormalizedPin.some((v) =>
        v.includes('stale ratchet pin "packages\\cli\\src\\win.ts"'),
      ),
    ).toBe(true);

    // Rejects an empty pins map even when all measured files sit below threshold
    expect(
      evaluateRatchet(
        {
          largeFileThreshold: 5000,
          globalMaxLines: 10000,
          pins: {},
        },
        new Map([['packages/core/src/small.ts', 100]]),
      ),
    ).toEqual(['ratchet manifest `pins` must not be empty']);

    // Rejects an integer globalMaxLines below largeFileThreshold independently of integer validation
    expect(
      evaluateRatchet(
        {
          largeFileThreshold: 5000,
          globalMaxLines: 4000,
          pins: {
            'packages/core/src/small.ts': 4000,
          },
        },
        new Map([['packages/core/src/small.ts', 4000]]),
      ),
    ).toEqual([
      'globalMaxLines must be an integer >= largeFileThreshold (got 4000)',
    ]);
  });

  it('exits non-zero with actionable diagnostics when the standalone CLI detects a violation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-cli-'));
    try {
      mkdirSync(join(tmp, 'scripts'), { recursive: true });
      for (const root of SOURCE_ROOTS) {
        mkdirSync(join(tmp, root), { recursive: true });
      }
      installCli(tmp);
      writeFileSync(
        join(tmp, 'packages/core/src/overgrown.ts'),
        'export const x = 1;\n'.repeat(12),
      );
      writeFileSync(
        join(tmp, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify({
          largeFileThreshold: 10,
          globalMaxLines: 20,
          pins: {
            'packages/core/src/overgrown.ts': 10,
          },
        }),
      );

      const failRun = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        { cwd: tmp, encoding: 'utf8' },
      );
      expect(failRun.status).toBe(1);
      expect(failRun.stderr).toContain(
        'packages/core/src/overgrown.ts grew to 12 lines, above its ratchet ceiling 10',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('repository TypeScript production file-size ratchet', () => {
  it('verifies all configured source roots exist', () => {
    for (const root of SOURCE_ROOTS) {
      expect(existsSync(resolve(REPO_ROOT, root)), `missing ${root}`).toBe(
        true,
      );
    }
  });

  // The repo-wide scan is deliberately NOT asserted here. With no merge queue
  // and dozens of concurrent PRs, a pin exhausted by someone else's merge made
  // this suite red on `main` and on every unrelated PR's Linux unit shard. CI
  // enforces the diff-scoped guard instead; repo-wide drift is tracked by the
  // hygiene lane, and `node scripts/ts-file-size-ratchet.mjs` still runs the
  // full scan on demand.
  it('loads a manifest whose own invariants hold', () => {
    const manifest = loadDefaultManifest(REPO_ROOT);
    expect(Number.isInteger(manifest.largeFileThreshold)).toBe(true);
    expect(manifest.largeFileThreshold).toBeGreaterThan(0);
    const pins = Object.entries(manifest.pins);
    expect(pins.length).toBeGreaterThan(0);
    expect(pins.map(([path]) => path)).toEqual(
      [...pins.map(([path]) => path)].sort(),
    );
    for (const [path, ceiling] of pins) {
      expect(isMeasuredProductionFile(path), path).toBe(true);
      expect(Number.isInteger(ceiling), path).toBe(true);
      expect(ceiling, path).toBeGreaterThan(0);
      expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
    }
    expect(manifest.globalMaxLines).toBeGreaterThanOrEqual(
      Math.max(...pins.map(([, ceiling]) => ceiling)),
    );
    expect(evaluateProductionFileDiff(manifest, [])).toEqual({
      red: [],
      green: [],
    });
  });
});

describe('evaluateProductionFileDiff', () => {
  const manifest = {
    largeFileThreshold: 5000,
    globalMaxLines: 10000,
    pins: { 'packages/cli/src/pinned.ts': 6000 },
  };
  const record = (overrides) => ({
    path: 'packages/cli/src/pinned.ts',
    status: 'M',
    headLines: 6000,
    added: 0,
    deleted: 0,
    ...overrides,
  });
  const evaluate = (...records) =>
    evaluateProductionFileDiff(manifest, records);

  it('allows a pinned file to grow by exactly +15 and blocks +16', () => {
    expect(MAX_LARGE_FILE_NET_GROWTH).toBe(15);
    const at = evaluate(record({ headLines: 6015, added: 15 }));
    expect(at.red).toEqual([]);
    expect(at.green).toHaveLength(1);
    expect(at.green[0]).toMatchObject({ baseLines: 6000, netDelta: 15 });

    const over = evaluate(record({ headLines: 6016, added: 16 }));
    expect(over.red).toHaveLength(1);
    expect(over.red[0].netDelta).toBe(16);
    expect(over.red[0].reason).toContain('+15 allowance');
  });

  it('always allows shrinking or leaving a pinned file untouched', () => {
    expect(
      evaluate(record({ headLines: 5905, added: 5, deleted: 100 })).red,
    ).toEqual([]);
    expect(evaluate(record()).red).toEqual([]);
  });

  it('blocks an unpinned file this change pushes across the threshold', () => {
    const crossed = evaluate(
      record({
        path: 'packages/cli/src/small.ts',
        headLines: 5000,
        added: 10,
      }),
    );
    expect(crossed.red).toHaveLength(1);
    expect(crossed.red[0].reason).toContain(
      'crossed the 5000-line threshold (4990 -> 5000)',
    );
    expect(
      evaluate(
        record({
          path: 'packages/cli/src/small.ts',
          headLines: 4999,
          added: 9,
        }),
      ).red,
    ).toEqual([]);
  });

  it('blocks a new file at or above the threshold and allows one below it', () => {
    const added = evaluate(
      record({
        path: 'packages/cli/src/added.ts',
        status: 'A',
        headLines: 5000,
      }),
    );
    expect(added.red).toHaveLength(1);
    expect(added.red[0]).toMatchObject({ isNew: true, baseLines: 0 });
    expect(added.red[0].netDelta).toBe(5000);
    expect(added.red[0].reason).toContain('new file has 5000 lines');
    expect(
      evaluate(
        record({
          path: 'packages/cli/src/added.ts',
          status: 'A',
          headLines: 4999,
        }),
      ).red,
    ).toEqual([]);
  });

  it('does not redden an unrelated PR for a large file the manifest never pinned', () => {
    // Main-side drift: already above the threshold with no pin. Small edits
    // stay green; only this change's own net growth is judged.
    const drifted = { path: 'packages/cli/src/drifted.ts', headLines: 5110 };
    expect(evaluate(record({ ...drifted, added: 10 })).red).toEqual([]);
    expect(evaluate(record({ ...drifted, added: 16 })).red).toHaveLength(1);
  });

  it('ignores deleted files and everything outside the measured production scope', () => {
    expect(
      evaluate(
        record({ status: 'D', headLines: 0, deleted: 9000 }),
        record({
          path: 'packages/cli/src/huge.test.ts',
          headLines: 9000,
          added: 9000,
        }),
        record({
          path: 'scripts/check-file-sizes.mjs',
          headLines: 9000,
          added: 9000,
        }),
        record({ path: 'docs/design/big.ts', headLines: 9000, added: 9000 }),
      ),
    ).toEqual({ red: [], green: [] });
  });

  it('fails closed on a manifest without a usable threshold', () => {
    for (const bad of [
      null,
      {},
      { largeFileThreshold: 0 },
      { largeFileThreshold: 1.5 },
    ]) {
      expect(() => evaluateProductionFileDiff(bad, [])).toThrow(
        'positive integer largeFileThreshold',
      );
    }
  });
});

describe('ts-file-size-ratchet diff modes on a real repository', () => {
  const MANIFEST = {
    largeFileThreshold: 5000,
    globalMaxLines: 10000,
    pins: { 'packages/core/src/pinned.ts': 6000 },
  };

  function seed() {
    const dir = mkdtempSync(join(tmpdir(), 'ts-ratchet-diff-'));
    const git = initFixture(dir);
    installCli(dir);
    mkdirSync(join(dir, 'packages/core/src'), { recursive: true });
    writeFileSync(
      join(dir, 'scripts/ts-file-size-ratchet.json'),
      JSON.stringify(MANIFEST),
    );
    const write = (rel, lines) =>
      writeFileSync(join(dir, rel), 'x\n'.repeat(lines));
    write('packages/core/src/pinned.ts', 6000);
    write('packages/core/src/small.ts', 4990);
    write('packages/core/src/drifted.ts', 5100);
    write('packages/core/src/huge.test.ts', 9000);
    writeFileSync(join(dir, 'README.md'), 'doc\n');
    git('add', '.');
    git('commit', '-m', 'base');
    git('checkout', '-b', 'feature');
    return { dir, git, write };
  }

  it('--local passes on an untouched branch and judges working-tree growth', () => {
    const { dir, write } = seed();
    try {
      const clean = runCli(dir, ['--local', '--json']);
      expect(clean.status, clean.stderr).toBe(0);
      expect(JSON.parse(clean.stdout)).toMatchObject({ red: [], green: [] });

      write('packages/core/src/pinned.ts', 6015);
      const at = runCli(dir, ['--local', '--json']);
      expect(at.status, at.stderr).toBe(0);
      expect(JSON.parse(at.stdout).green).toHaveLength(1);

      write('packages/core/src/pinned.ts', 6016);
      const over = runCli(dir, ['--local', '--json']);
      expect(over.status).toBe(1);
      expect(JSON.parse(over.stdout).red[0]).toMatchObject({
        path: 'packages/core/src/pinned.ts',
        baseLines: 6000,
        headLines: 6016,
        netDelta: 16,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--local blocks crossing the threshold, a new large file, and ignores test files', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/small.ts', 5000);
      const crossed = runCli(dir, ['--local', '--json']);
      expect(crossed.status).toBe(1);
      expect(JSON.parse(crossed.stdout).red[0].reason).toContain(
        'crossed the 5000-line threshold',
      );
      write('packages/core/src/small.ts', 4990);

      write('packages/core/src/added.ts', 5000);
      git('add', 'packages/core/src/added.ts');
      const added = runCli(dir, ['--local', '--json']);
      expect(added.status).toBe(1);
      expect(JSON.parse(added.stdout).red[0].reason).toContain('new file');
      git('rm', '--quiet', '-f', 'packages/core/src/added.ts');

      // A 9,000-line test file is the other guard's account, not this one's.
      write('packages/core/src/huge.test.ts', 9500);
      write('packages/core/src/drifted.ts', 5110);
      const quiet = runCli(dir, ['--local', '--json']);
      expect(quiet.status, quiet.stderr).toBe(0);
      expect(JSON.parse(quiet.stdout).red).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--staged reads the index so unstaged edits cannot mask the pending commit', () => {
    const { dir, git, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6016);
      git('add', 'packages/core/src/pinned.ts');
      write('packages/core/src/pinned.ts', 6000);

      const staged = runCli(dir, ['--staged', '--json']);
      expect(staged.status).toBe(1);
      expect(JSON.parse(staged.stdout).red[0]).toMatchObject({
        headLines: 6016,
        netDelta: 16,
      });
      // The working tree alone would pass: the index is what is judged.
      expect(runCli(dir, ['--local', '--json']).status).toBe(0);

      const unrelated = runCli(dir, ['--staged', 'README.md', '--json']);
      expect(unrelated.status, unrelated.stderr).toBe(0);
      expect(JSON.parse(unrelated.stdout).red).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--staged with a file list judges the working tree, catching a formatter rewrite not yet re-staged', () => {
    const { dir, git, write } = seed();
    try {
      // lint-staged mid-chain: a small staged edit, then prettier --write
      // expands the working tree. The index is updated only after the chain.
      write('packages/core/src/pinned.ts', 6001);
      git('add', 'packages/core/src/pinned.ts');
      write('packages/core/src/pinned.ts', 6016);

      const listed = runCli(dir, [
        '--staged',
        'packages/core/src/pinned.ts',
        '--json',
      ]);
      expect(listed.status).toBe(1);
      expect(JSON.parse(listed.stdout).red[0]).toMatchObject({
        headLines: 6016,
        netDelta: 16,
      });

      // Bare --staged still reads the index, which is within the allowance.
      const bare = runCli(dir, ['--staged', '--json']);
      expect(bare.status, bare.stderr).toBe(0);
      expect(JSON.parse(bare.stdout).red).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--diff fails closed without the CI environment', () => {
    const { dir } = seed();
    try {
      const run = runCli(dir, ['--diff'], {
        GITHUB_TOKEN: '',
        BASE_SHA: '',
        HEAD_SHA: '',
        GITHUB_REPOSITORY: '',
      });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('::error::production file size:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The curl interception is a POSIX PATH shim; on Windows execFile resolves
  // the real curl.exe through PATHEXT and the case would call api.github.com.
  it.skipIf(process.platform === 'win32')(
    '--diff measures the PR range and honours only the large-file-approved label',
    () => {
      const { dir, git, write } = seed();
      try {
        // The guard shells out to curl for the compare and label endpoints; a
        // PATH shim answers them so the real CLI runs end to end offline.
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(
          join(bin, 'curl'),
          [
            '#!/usr/bin/env node',
            'const url = process.argv.at(-1);',
            "if (url.includes('/compare/')) {",
            '  console.log(JSON.stringify({ merge_base_commit: { sha: process.env.FAKE_MERGE_BASE } }));',
            "} else if (url.includes('/pulls/')) {",
            "  const names = (process.env.FAKE_PR_LABELS || '').split(',').filter(Boolean);",
            '  console.log(JSON.stringify({ labels: names.map((name) => ({ name })) }));',
            '} else { process.exit(22); }',
          ].join('\n'),
        );
        chmodSync(join(bin, 'curl'), 0o755);

        const baseSha = git('rev-parse', 'main');
        write('packages/core/src/pinned.ts', 6016);
        git('commit', '-am', 'grow pinned by 16');
        const headSha = git('rev-parse', 'HEAD');
        const summaryPath = join(dir, 'step-summary.md');
        const env = {
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_MERGE_BASE: baseSha,
          GITHUB_TOKEN: 'token',
          BASE_SHA: baseSha,
          HEAD_SHA: headSha,
          GITHUB_REPOSITORY: 'o/r',
          PR_NUMBER: '42',
          GITHUB_STEP_SUMMARY: summaryPath,
        };

        const blocked = runCli(dir, ['--diff', '--json'], {
          ...env,
          FAKE_PR_LABELS: '',
        });
        expect(blocked.status).toBe(1);
        expect(JSON.parse(blocked.stdout)).toMatchObject({
          base: baseSha,
          bypassed: false,
        });
        expect(JSON.parse(blocked.stdout).red[0].netDelta).toBe(16);

        // The sibling guard's label must not bypass this one.
        const wrongLabel = runCli(dir, ['--diff', '--json'], {
          ...env,
          FAKE_PR_LABELS: 'large-test-approved',
        });
        expect(wrongLabel.status).toBe(1);
        expect(JSON.parse(wrongLabel.stdout).bypassed).toBe(false);

        const approved = runCli(dir, ['--diff', '--json'], {
          ...env,
          FAKE_PR_LABELS: BYPASS_LABEL,
        });
        expect(approved.status, approved.stderr).toBe(0);
        expect(JSON.parse(approved.stdout).bypassed).toBe(true);

        const annotated = runCli(dir, ['--diff'], {
          ...env,
          FAKE_PR_LABELS: '',
        });
        expect(annotated.status).toBe(1);
        expect(annotated.stdout).toContain(
          '::error file=packages/core/src/pinned.ts,line=1,title=Production file size limit::',
        );
        expect(annotated.stdout).toContain('npm run check:file-sizes');
        expect(readFileSync(summaryPath, 'utf8')).toContain(
          '### Production file size',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    '--diff fails closed when the compare API is unreachable',
    () => {
      const { dir, git, write } = seed();
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(
          join(bin, 'curl'),
          ['#!/usr/bin/env node', 'process.exit(22);'].join('\n'),
        );
        chmodSync(join(bin, 'curl'), 0o755);
        write('packages/core/src/pinned.ts', 6016);
        git('commit', '-am', 'grow');
        const run = runCli(dir, ['--diff'], {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_TOKEN: 'token',
          BASE_SHA: git('rev-parse', 'main'),
          HEAD_SHA: git('rev-parse', 'HEAD'),
          GITHUB_REPOSITORY: 'o/r',
          PR_NUMBER: '42',
        });
        expect(run.status).toBe(1);
        expect(run.stdout).toContain(
          '::error::production file size check could not run',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('--local fails closed when no base candidate resolves', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-ratchet-nobase-'));
    try {
      const git = initFixture(dir);
      installCli(dir);
      writeFileSync(
        join(dir, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify({
          largeFileThreshold: 5000,
          globalMaxLines: 10000,
          pins: {},
        }),
      );
      // One commit on a non-main branch, no origin: HEAD~1 has no parent.
      git('checkout', '-b', 'trunk');
      writeFileSync(join(dir, 'README.md'), 'doc\n');
      git('add', '.');
      git('commit', '-m', 'base');
      const run = runCli(dir, ['--local']);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('no local base resolved');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('judges a pure move of a pinned file as zero growth, with or without the pin', () => {
    const { dir, git, write } = seed();
    try {
      git('mv', 'packages/core/src/pinned.ts', 'packages/core/src/moved.ts');
      git('commit', '-m', 'move');
      // Pin removed, as the design doc prescribes for renames.
      writeFileSync(
        join(dir, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify({
          largeFileThreshold: 5000,
          globalMaxLines: 10000,
          pins: {},
        }),
      );
      const removed = runCli(dir, ['--local', '--json']);
      expect(removed.status, removed.stderr).toBe(0);
      expect(JSON.parse(removed.stdout).red).toEqual([]);

      // Pin carried to the new path: still zero growth, not a 6,000-line add.
      writeFileSync(
        join(dir, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify({
          largeFileThreshold: 5000,
          globalMaxLines: 10000,
          pins: { 'packages/core/src/moved.ts': 6000 },
        }),
      );
      const moved = runCli(dir, ['--local', '--json']);
      expect(moved.status, moved.stderr).toBe(0);
      expect(JSON.parse(moved.stdout).green[0]).toMatchObject({
        path: 'packages/core/src/moved.ts',
        netDelta: 0,
        baseLines: 6000,
      });

      // An edited move is judged against the source size: +16 blocks.
      write('packages/core/src/moved.ts', 6016);
      const edited = runCli(dir, ['--local', '--json']);
      expect(edited.status).toBe(1);
      expect(JSON.parse(edited.stdout).red[0].netDelta).toBe(16);

      // Mixed control: a plain modification alongside the rename must not be
      // mis-paired by the rename-status stride, and must still be judged.
      write('packages/core/src/moved.ts', 6000);
      write('packages/core/src/small.ts', 5000);
      const mixed = runCli(dir, ['--local', '--json']);
      expect(mixed.status).toBe(1);
      const mixedRed = JSON.parse(mixed.stdout).red;
      expect(mixedRed.map((r) => r.path)).toEqual([
        'packages/core/src/small.ts',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('measures the same change from a subdirectory as from the root', () => {
    const { dir, write } = seed();
    try {
      write('packages/core/src/pinned.ts', 6016);
      mkdirSync(join(dir, 'packages/core/src/sub'), { recursive: true });
      const fromSub = spawnSync(
        process.execPath,
        [join(dir, 'scripts/ts-file-size-ratchet.mjs'), '--local', '--json'],
        { cwd: join(dir, 'packages/core/src/sub'), encoding: 'utf8' },
      );
      expect(fromSub.status).toBe(1);
      expect(JSON.parse(fromSub.stdout).red[0]).toMatchObject({
        path: 'packages/core/src/pinned.ts',
        netDelta: 16,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('judges an untracked oversized new file before it is staged', () => {
    const { dir, write } = seed();
    try {
      write('packages/core/src/BrandNew.ts', 5200);
      const run = runCli(dir, ['--local', '--json']);
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stdout).red[0]).toMatchObject({
        path: 'packages/core/src/BrandNew.ts',
        isNew: true,
        headLines: 5200,
      });
      // Negative control: the pending commit does not contain untracked files,
      // so bare --staged must not judge it.
      const staged = runCli(dir, ['--staged', '--json']);
      expect(staged.status, staged.stderr).toBe(0);
      expect(JSON.parse(staged.stdout).red).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('judges a -diff-attributed file instead of dropping its numstat row', () => {
    const { dir, git, write } = seed();
    try {
      writeFileSync(
        join(dir, '.gitattributes'),
        'packages/core/src/** -diff\n',
      );
      write('packages/core/src/pinned.ts', 6016);
      git('add', '.gitattributes');
      const run = runCli(dir, ['--local', '--json']);
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stdout).red[0]).toMatchObject({
        path: 'packages/core/src/pinned.ts',
        netDelta: 16,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escapes pipes and backticks in summary cells so a path cannot forge rows', () => {
    const { dir, write } = seed();
    try {
      const crafted = 'packages/core/src/a|b`c.ts';
      write(crafted, 5200);
      const summaryPath = join(dir, 'summary.md');
      const run = runCli(dir, ['--local'], {
        GITHUB_STEP_SUMMARY: summaryPath,
      });
      expect(run.status).toBe(1);
      const summary = readFileSync(summaryPath, 'utf8');
      expect(summary).toContain('a\\|b\\`c.ts');
      // An unescaped pipe would open a forged cell on the same row.
      expect(summary).not.toContain('`packages/core/src/a|b');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
