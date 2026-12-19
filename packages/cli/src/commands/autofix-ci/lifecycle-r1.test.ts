/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCleanup, runPrepare, runPublish } from './lifecycle.js';
import type { CiGuardProvider } from './provider.js';
import {
  autofixCiPaths,
  readCiState,
  worktreePathForSignature,
} from './state.js';

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setupRepo(): {
  root: string;
  cloneDir: string;
  greenSha: string;
  brokenSha: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'autofix-ci-r1-'));
  const bareDir = join(root, 'origin.git');
  const cloneDir = join(root, 'work');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  gitIn(cloneDir, 'checkout', '-b', 'main');
  gitIn(cloneDir, 'config', 'core.hooksPath', '/dev/null');
  gitIn(cloneDir, 'config', 'user.email', 'dev@example.com');
  gitIn(cloneDir, 'config', 'user.name', 'Dev');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  writeFileSync(
    join(cloneDir, 'calc.js'),
    'export const add = (a, b) => a + b;\n',
  );
  gitIn(cloneDir, 'add', 'calc.js');
  gitIn(cloneDir, 'commit', '-m', 'initial green');
  const greenSha = gitIn(cloneDir, 'rev-parse', 'HEAD');
  writeFileSync(
    join(cloneDir, 'calc.js'),
    'export const add = (a, b) => a - b;\n',
  );
  gitIn(cloneDir, 'add', 'calc.js');
  gitIn(cloneDir, 'commit', '-m', 'break add');
  const brokenSha = gitIn(cloneDir, 'rev-parse', 'HEAD');
  gitIn(cloneDir, 'push', '-u', 'origin', 'main');
  return { root, cloneDir, greenSha, brokenSha };
}

function makeProvider(
  brokenSha: string,
  overrides: Partial<CiGuardProvider> = {},
): CiGuardProvider {
  return {
    getDefaultBranch: async () => 'main',
    getBranchTipSha: async () => brokenSha,
    listBranchRuns: async () => [
      {
        id: 501,
        name: 'CI',
        headSha: brokenSha,
        headBranch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        runAttempt: 1,
        htmlUrl: 'https://github.com/acme/demo/actions/runs/501',
        createdAt: '2026-12-19T03:00:00Z',
        updatedAt: '2026-12-19T03:05:00Z',
      },
    ],
    listRunJobs: async () => [
      {
        id: 5011,
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        htmlUrl: 'https://x/5011',
        steps: [
          {
            name: 'Run tests',
            status: 'completed',
            conclusion: 'failure',
            number: 1,
          },
        ],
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
    ...overrides,
  };
}

const tempRoots: string[] = [];
afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('autofix-ci R1 lifecycle regressions', () => {
  it('refuses prepare when the failing headSha is absent locally after fetch', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const missingSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    await expect(
      runPrepare({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        provider: makeProvider(missingSha),
      }),
    ).rejects.toMatchObject({ code: 'no_failed_job' });

    const paths = autofixCiPaths(repo.cloneDir, 'main');
    const entries = existsSync(paths.tmpDir)
      ? readdirSync(paths.tmpDir).filter((name) =>
          name.startsWith('autofix-ci-'),
        )
      : [];
    expect(entries).toEqual([]);
    expect(readCiState(paths.statePath)).toBeNull();
  });

  it('refuses publish when ciGuard.enabled is false', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    writeFileSync(
      join(prepared.worktreePath, 'calc.js'),
      'export const add = (a, b) => a + b;\n',
    );
    writeFileSync(
      join(prepared.worktreePath, 'calc.test.js'),
      'export const noop = true;\n',
    );
    gitIn(prepared.worktreePath, 'add', 'calc.js', 'calc.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'fix add');

    await expect(
      runPublish({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        reproCommand: 'node -e "process.exit(0)"',
        verifyCommand: 'node -e "process.exit(0)"',
        configOverrides: { enabled: false },
        provider,
      }),
    ).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('removes a duplicate-signature worktree left from another signature during cleanup', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    const extraPath = worktreePathForSignature(paths, 'deadbeef1234');
    gitIn(
      repo.cloneDir,
      'worktree',
      'add',
      '--detach',
      extraPath,
      repo.brokenSha,
    );
    expect(existsSync(extraPath)).toBe(true);

    await runCleanup({ cwd: repo.cloneDir, branch: 'main' });

    expect(existsSync(prepared.worktreePath)).toBe(false);
    expect(existsSync(extraPath)).toBe(false);
  });
});
