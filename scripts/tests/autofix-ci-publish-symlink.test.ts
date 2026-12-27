/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runPrepare,
  runPublish,
} from '../../packages/serve/src/support/commands/autofix-ci/lifecycle.js';
import type { CiGuardProvider } from '../../packages/serve/src/support/commands/autofix-ci/provider.js';
import { prepareSourceLines } from '../../packages/serve/src/support/commands/autofix-ci/signature-test-calls.js';

const ADD = 'export const add = (a, b) => a + b;\n';
const SUB = 'export const add = (a, b) => a - b;\n';
const REPO = { repo: 'acme/demo', branch: 'main' } as const;
const GITHUB_URL = 'https://github.com/acme/demo.git';
const CALC_CHECK =
  "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('a + b')?0:1)\"";

const roots: string[] = [];

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeCalc(dir: string, src: string, msg: string): string {
  writeFileSync(join(dir, 'calc.js'), src);
  gitIn(dir, 'add', 'calc.js');
  gitIn(dir, 'commit', '-m', msg);
  return gitIn(dir, 'rev-parse', 'HEAD');
}

function setupRepo() {
  const root = mkdtempSync(join(tmpdir(), 'autofix-ci-symlink-'));
  roots.push(root);
  const bareDir = join(root, 'origin.git');
  const cloneDir = join(root, 'work');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  gitIn(cloneDir, 'config', 'core.hooksPath', '/dev/null');
  gitIn(cloneDir, 'config', 'user.email', 'dev@example.com');
  gitIn(cloneDir, 'config', 'user.name', 'Dev');
  gitIn(cloneDir, 'checkout', '-b', 'main');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  writeCalc(cloneDir, ADD, 'initial green');
  writeFileSync(
    join(cloneDir, 'alias.test.js'),
    "import { test as foo } from 'vitest';\nfoo('keeps', () => {});\n",
  );
  gitIn(cloneDir, 'add', 'alias.test.js');
  gitIn(cloneDir, 'commit', '-m', 'add alias test');
  const brokenSha = writeCalc(cloneDir, SUB, 'break add');
  gitIn(cloneDir, 'push', '-u', 'origin', 'main');
  gitIn(cloneDir, 'remote', 'set-url', 'origin', GITHUB_URL);
  gitIn(cloneDir, 'config', `url.${bareDir}.insteadOf`, GITHUB_URL);
  return { cloneDir, brokenSha };
}

function makeProvider(brokenSha: string): CiGuardProvider {
  const step = {
    name: 'Run tests',
    status: 'completed',
    conclusion: 'failure',
    number: 1,
  };
  return {
    getDefaultBranch: async () => 'main',
    getBranchTipSha: async () => brokenSha,
    listBranchRuns: async () => [
      {
        id: 501,
        name: 'CI',
        headBranch: 'main',
        headSha: brokenSha,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        runAttempt: 1,
        htmlUrl: 'https://github.com/acme/demo/actions/runs/501',
        createdAt: '2026-12-19T03:00:00Z',
        updatedAt: '2026-12-19T03:00:00Z',
      },
    ],
    listRunJobs: async () => [
      {
        id: 5011,
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        htmlUrl: 'https://x/5011',
        steps: [step],
      },
    ],
    fetchJobLog: async () => 'unit\tFAIL src/calc.test.ts > adds',
    listOpenPrs: async () => [],
    rerunFailedJobs: async () => undefined,
    createDraftPr: async () => ({
      number: 77,
      url: 'https://github.com/acme/demo/pull/77',
    }),
    commentAndClosePr: async () => undefined,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('autofix-ci publish symlink guard', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses publish when the candidate diff contains a symbolic link',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      symlinkSync('calc.js', join(prepared.worktreePath, 'link.js'));
      gitIn(prepared.worktreePath, 'add', 'link.js');
      gitIn(prepared.worktreePath, 'commit', '-m', 'add symlink');
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
          provider,
        }),
      ).rejects.toMatchObject({
        code: 'invalid_config',
        message: expect.stringContaining('symbolic link'),
      });
    },
  );

  it('passes candidate source into the diff guard for zero-context patches', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeFileSync(join(prepared.worktreePath, 'calc.js'), ADD);
    writeFileSync(
      join(prepared.worktreePath, 'alias.test.js'),
      "import { test as foo } from 'vitest';\nfoo('keeps', () => {});\nfoo.skip('x', () => {});\n",
    );
    gitIn(prepared.worktreePath, 'add', 'calc.js', 'alias.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'skip alias');
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
        provider,
      }),
    ).rejects.toMatchObject({ code: 'test_skip_detected' });
  });

  it('rejects node:test alias skips from complete declarations', async () => {
    for (const source of [
      "import {\n  test as check,\n  describe,\n} from 'node:test';\ncheck.skip('x', () => {});\n",
      "import check from 'node:test';\ncheck.skip('x', () => {});\n",
      "const { test: check } = require('node:test');\ncheck.skip('x', () => {});\n",
      "const { test: check } =\nrequire('node:test');\ncheck.skip('x', () => {});\n",
    ]) {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      writeFileSync(join(prepared.worktreePath, 'alias.test.js'), source);
      gitIn(prepared.worktreePath, 'add', 'calc.js', 'alias.test.js');
      gitIn(prepared.worktreePath, 'commit', '-m', 'skip alias');
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
          provider,
        }),
      ).rejects.toMatchObject({ code: 'test_skip_detected' });
    }
  });

  it('scans a hostile bracket-slash line in linear time', () => {
    const hostile = 'x = ' + '[/]'.repeat(70_000);
    const source = `import { test as foo } from 'vitest';\n${hostile}\nfoo.skip('x');`;
    const started = performance.now();
    expect(prepareSourceLines(source, new Set(['foo'])).length).toBe(3);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('scans a class field whose brace window starts with a closing paren', () => {
    const pad = ' '.repeat(390);
    const source = `import { test as foo } from 'vitest';\nfunction outer() {\n  class C {\n    x = call(${'A'.repeat(410)})\n    ${pad}y = {\n    };\n  }\n  foo.skip('added');\n}\n`;
    const started = performance.now();
    expect(prepareSourceLines(source, new Set(['foo'])).length).toBe(10);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('scans a real repo file with closing-paren brace windows', () => {
    const source = readFileSync(
      new URL(
        '../../packages/serve/src/__tests__/fake-live-host-socket.ts',
        import.meta.url,
      ),
      'utf8',
    );
    const started = performance.now();
    expect(prepareSourceLines(source, new Set(['foo'])).length).toBeGreaterThan(
      1,
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
