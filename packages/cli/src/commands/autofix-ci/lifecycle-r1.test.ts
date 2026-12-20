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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCleanup, runPrepare, runPublish } from './lifecycle.js';
import type { CiGuardProvider } from './provider.js';
import { autofixCiPaths, readCiState } from './state.js';
import type { CiGuardConfig } from './types.js';

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setupRepo(): {
  root: string;
  cloneDir: string;
  bareDir: string;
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
  return { root, cloneDir, bareDir, greenSha, brokenSha };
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

async function prepareFix(
  repo: ReturnType<typeof setupRepo>,
  provider: CiGuardProvider,
) {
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
  gitIn(prepared.worktreePath, 'add', 'calc.js');
  gitIn(prepared.worktreePath, 'commit', '-m', 'fix add');
  return prepared;
}

function publishFix(
  repo: ReturnType<typeof setupRepo>,
  provider: CiGuardProvider,
  configOverrides?: Partial<CiGuardConfig>,
) {
  return runPublish({
    cwd: repo.cloneDir,
    repo: 'acme/demo',
    branch: 'main',
    reproCommand: 'node -e "process.exit(0)"',
    verifyCommand: 'node -e "process.exit(0)"',
    provider,
    configOverrides,
  });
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
    await prepareFix(repo, provider);
    await expect(
      publishFix(repo, provider, { enabled: false }),
    ).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('prunes a missing-but-registered worktree before re-preparing', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    const first = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    rmSync(first.worktreePath, { recursive: true, force: true });
    const second = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    expect(second.baseSha).toBe(repo.brokenSha);
    expect(existsSync(second.worktreePath)).toBe(true);
  });

  it('prepares a locally present failing commit with no git remote', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    gitIn(repo.cloneDir, 'remote', 'remove', 'origin');
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider: makeProvider(repo.brokenSha),
    });
    expect(prepared.baseSha).toBe(repo.brokenSha);
    expect(existsSync(prepared.worktreePath)).toBe(true);
  });

  it('auto pushRemote picks the fork remote instead of canonical upstream', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const forkBare = join(repo.root, 'fork.git');
    execFileSync('git', ['init', '--bare', forkBare], { stdio: 'ignore' });
    gitIn(repo.cloneDir, 'remote', 'rename', 'origin', 'upstream');
    gitIn(
      repo.cloneDir,
      'config',
      `url.${repo.bareDir}.insteadOf`,
      'https://github.com/acme/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'set-url',
      'upstream',
      'https://github.com/acme/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'add',
      'origin',
      'https://github.com/alice/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${forkBare}.insteadOf`,
      'https://github.com/alice/demo.git',
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (_input: {
        headRef: string;
        baseBranch: string;
      }): Promise<{ number: number; url: string }> => ({
        number: 90,
        url: 'https://github.com/acme/demo/pull/90',
      }),
    );
    const published = await publishFix(
      repo,
      makeProvider(repo.brokenSha, { createDraftPr }),
    );
    expect(published.pushRemote).toBe('origin');
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      `alice:${published.branchName}`,
    );
  });

  it('auto pushRemote prefers canonical remote over same-owner mirror', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const mirrorBare = join(repo.root, 'mirror.git');
    execFileSync('git', ['init', '--bare', mirrorBare], { stdio: 'ignore' });
    gitIn(
      repo.cloneDir,
      'config',
      `url.${repo.bareDir}.insteadOf`,
      'https://github.com/acme/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'set-url',
      'origin',
      'https://github.com/acme/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'add',
      'backup',
      'https://github.com/acme/mirror.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${mirrorBare}.insteadOf`,
      'https://github.com/acme/mirror.git',
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (_input: {
        headRef: string;
        baseBranch: string;
      }): Promise<{ number: number; url: string }> => ({
        number: 91,
        url: 'https://github.com/acme/demo/pull/91',
      }),
    );
    const published = await publishFix(
      repo,
      makeProvider(repo.brokenSha, { createDraftPr }),
    );
    expect(published.pushRemote).toBe('origin');
    expect(gitIn(mirrorBare, 'for-each-ref', 'refs/heads')).toBe('');
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      published.branchName,
    );
  });

  it('refuses publish on duplicate remote PR or max_open_prs_reached', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    const sig12 = readCiState(paths.statePath)!.activeWorktree!.sig12;
    const openPr = (number: number, sig: string) => ({
      number,
      title: 'x',
      url: `https://github.com/acme/demo/pull/${number}`,
      isDraft: true,
      headRefName: `autofix-ci/main-${sig.slice(0, 8)}-1111111`,
      baseRefName: 'main',
      headRefOid: 'abc',
      body: `body\n<!-- qwen-autofix-ci:v1 branch=main sig=${sig} run=501 -->`,
    });
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          listOpenPrs: async () => [openPr(88, sig12)],
        }),
        { maxOpenFixPrs: 3 },
      ),
    ).rejects.toMatchObject({ code: 'duplicate_remote_pr' });
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          listOpenPrs: async () => [openPr(89, '000000000000')],
        }),
        { maxOpenFixPrs: 1 },
      ),
    ).rejects.toMatchObject({ code: 'max_open_prs_reached' });
  });

  it('prunes missing registered worktrees during cleanup', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const first = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider: makeProvider(repo.brokenSha),
    });
    rmSync(first.worktreePath, { recursive: true, force: true });
    await runCleanup({ cwd: repo.cloneDir, branch: 'main' });
    expect(gitIn(repo.cloneDir, 'worktree', 'list')).not.toContain(
      first.worktreePath,
    );
  });
});
