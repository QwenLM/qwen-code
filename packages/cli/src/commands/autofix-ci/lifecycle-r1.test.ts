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
  readFileSync,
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
import type { CiGuardConfig, CiWorkflowRun } from './types.js';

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
    reproCommand: 'node -e "process.exit(1)"',
    verifyCommand: 'node -e "process.exit(0)"',
    provider,
    configOverrides,
  });
}

function makeRun(
  input: Partial<CiWorkflowRun> & {
    id: number;
    name: string;
    headSha: string;
    status: string;
    conclusion: string | null;
    createdAt: string;
  },
): CiWorkflowRun {
  return {
    headBranch: 'main',
    event: 'push',
    runAttempt: 1,
    htmlUrl: `https://github.com/acme/demo/actions/runs/${input.id}`,
    updatedAt: input.createdAt,
    ...input,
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

  it('refuses re-preparing the same signature when the existing worktree has unfinished work', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    const first = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    writeFileSync(
      join(first.worktreePath, 'calc.js'),
      'export const add = (a, b) => a + b; // in-progress edit\n',
    );
    writeFileSync(
      join(first.worktreePath, 'scratch-untracked.txt'),
      'unsaved work\n',
    );

    await expect(
      runPrepare({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        provider,
      }),
    ).rejects.toMatchObject({ code: 'worktree_dirty', next: 'report' });

    expect(readFileSync(join(first.worktreePath, 'calc.js'), 'utf8')).toContain(
      '// in-progress edit',
    );
    expect(existsSync(join(first.worktreePath, 'scratch-untracked.txt'))).toBe(
      true,
    );
  });

  it('auto pushRemote ignores a same-named repository on another host', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const otherBare = join(repo.root, 'other-host.git');
    execFileSync('git', ['init', '--bare', otherBare], { stdio: 'ignore' });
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
      'review',
      'https://git.example.org/bob/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${otherBare}.insteadOf`,
      'https://git.example.org/bob/demo.git',
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (_input: {
        headRef: string;
      }): Promise<{
        number: number;
        url: string;
      }> => ({ number: 92, url: 'https://github.com/acme/demo/pull/92' }),
    );
    const published = await publishFix(
      repo,
      makeProvider(repo.brokenSha, { createDraftPr }),
    );
    expect(published.pushRemote).toBe('origin');
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      published.branchName,
    );
    expect(gitIn(repo.bareDir, 'branch', '--list')).toContain(
      published.branchName,
    );
    expect(gitIn(otherBare, 'for-each-ref', 'refs/heads')).toBe('');
  });

  it('auto pushRemote refuses ambiguous GitHub fork remotes before any push', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const forkOneBare = join(repo.root, 'fork-one.git');
    const forkTwoBare = join(repo.root, 'fork-two.git');
    execFileSync('git', ['init', '--bare', forkOneBare], { stdio: 'ignore' });
    execFileSync('git', ['init', '--bare', forkTwoBare], { stdio: 'ignore' });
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
      'fork-one',
      'https://github.com/bob/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'add',
      'fork-two',
      'https://github.com/carol/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${forkOneBare}.insteadOf`,
      'https://github.com/bob/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${forkTwoBare}.insteadOf`,
      'https://github.com/carol/demo.git',
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 93,
        url: 'https://github.com/acme/demo/pull/93',
      }),
    );
    await expect(
      publishFix(repo, makeProvider(repo.brokenSha, { createDraftPr })),
    ).rejects.toMatchObject({ code: 'push_failed' });
    expect(createDraftPr).not.toHaveBeenCalled();
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
    expect(gitIn(forkOneBare, 'for-each-ref', 'refs/heads')).toBe('');
    expect(gitIn(forkTwoBare, 'for-each-ref', 'refs/heads')).toBe('');
  });

  it('refuses publish before pushing when the pass-after verification command fails', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 94,
        url: 'https://github.com/acme/demo/pull/94',
      }),
    );
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        reproCommand: 'node -e "process.exit(1)"',
        verifyCommand: 'false',
        provider: makeProvider(repo.brokenSha, { createDraftPr }),
      }),
    ).rejects.toMatchObject({
      code: 'verification_failed',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
  });

  it('refuses publish when the fail-before repro command does not fail on the base', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 95,
        url: 'https://github.com/acme/demo/pull/95',
      }),
    );
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        reproCommand: 'node -e "process.exit(0)"',
        verifyCommand: 'node -e "process.exit(0)"',
        provider: makeProvider(repo.brokenSha, { createDraftPr }),
      }),
    ).rejects.toMatchObject({
      code: 'verification_failed',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
  });

  it('runs fail-before against the prepared base and pass-after against the candidate', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const prepared = await prepareFix(repo, makeProvider(repo.brokenSha));
    const candidateHead = gitIn(prepared.worktreePath, 'rev-parse', 'HEAD');
    const reproCommand = `node -e "const fs=require('fs'); process.exit(fs.readFileSync('calc.js','utf8').includes('a - b') ? 1 : 0)"`;
    const verifyCommand = `node -e "const fs=require('fs'); process.exit(fs.readFileSync('calc.js','utf8').includes('a + b') ? 0 : 1)"`;
    const createDraftPr = vi.fn(
      async (_input: {
        body: string;
      }): Promise<{
        number: number;
        url: string;
      }> => ({ number: 96, url: 'https://github.com/acme/demo/pull/96' }),
    );
    const published = await runPublish({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      reproCommand,
      verifyCommand,
      provider: makeProvider(repo.brokenSha, { createDraftPr }),
    });
    expect(published.published).toBe(true);
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    const evidence = readCiState(paths.statePath)?.activeWorktree?.verification;
    expect(evidence).toMatchObject({
      baseSha: repo.brokenSha,
      headSha: candidateHead,
      reproCommand,
      verifyCommand,
    });
    expect(evidence?.verifiedAt).toBeTruthy();
    expect(createDraftPr.mock.calls[0]?.[0]?.body).toContain(candidateHead);
    expect(
      readdirSync(paths.tmpDir).filter((name) => name.includes('-verify-')),
    ).toEqual([]);
    expect(gitIn(prepared.worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('rejects a forward commit adding a skipped test even when strategy is revert', async () => {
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
      join(prepared.worktreePath, 'calc.test.js'),
      'it.skip("adds", () => {});\n',
    );
    gitIn(prepared.worktreePath, 'add', 'calc.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'skip failing test');
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        strategy: 'revert',
        reproCommand: 'node -e "process.exit(1)"',
        verifyCommand: 'node -e "process.exit(0)"',
        provider,
      }),
    ).rejects.toMatchObject({ code: 'test_skip_detected' });
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
  });

  it('rejects a non-revert forward commit under strategy revert', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    await prepareFix(repo, provider);
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 97,
        url: 'https://github.com/acme/demo/pull/97',
      }),
    );
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        repo: 'acme/demo',
        branch: 'main',
        strategy: 'revert',
        reproCommand: 'node -e "process.exit(1)"',
        verifyCommand: 'node -e "process.exit(0)"',
        provider: makeProvider(repo.brokenSha, { createDraftPr }),
      }),
    ).rejects.toMatchObject({ code: 'invalid_revert', next: 'triage_only' });
    expect(createDraftPr).not.toHaveBeenCalled();
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
  });

  it('accepts a genuine single-commit git revert under strategy revert', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      provider,
    });
    gitIn(prepared.worktreePath, 'revert', '--no-edit', repo.brokenSha);
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 98,
        url: 'https://github.com/acme/demo/pull/98',
      }),
    );
    const published = await runPublish({
      cwd: repo.cloneDir,
      repo: 'acme/demo',
      branch: 'main',
      strategy: 'revert',
      reproCommand: 'node -e "process.exit(1)"',
      verifyCommand: 'node -e "process.exit(0)"',
      provider: makeProvider(repo.brokenSha, { createDraftPr }),
    });
    expect(published.published).toBe(true);
    expect(published.strategy).toBe('revert');
    expect(createDraftPr).toHaveBeenCalledTimes(1);
  });

  it('refuses publish as superseded when the branch tip moved with only the old failure exposed', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 99,
        url: 'https://github.com/acme/demo/pull/99',
      }),
    );
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          getBranchTipSha: async () => newTip,
          createDraftPr,
        }),
      ),
    ).rejects.toMatchObject({ code: 'superseded', next: 'retry' });
    expect(createDraftPr).not.toHaveBeenCalled();
    expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe(
      '',
    );
  });

  it('refuses publish as superseded when the moved tip only has a pending workflow run', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 100,
        url: 'https://github.com/acme/demo/pull/100',
      }),
    );
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          getBranchTipSha: async () => newTip,
          listBranchRuns: async () => [
            makeRun({
              id: 501,
              name: 'CI',
              headSha: repo.brokenSha,
              status: 'completed',
              conclusion: 'failure',
              createdAt: '2026-12-19T03:00:00Z',
            }),
            makeRun({
              id: 502,
              name: 'CI',
              headSha: newTip,
              status: 'in_progress',
              conclusion: null,
              createdAt: '2026-12-19T04:00:00Z',
            }),
          ],
          createDraftPr,
        }),
      ),
    ).rejects.toMatchObject({ code: 'superseded', next: 'retry' });
    expect(createDraftPr).not.toHaveBeenCalled();
  });

  it('refuses publish as already_green when the moved tip recovered the workflow', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 101,
        url: 'https://github.com/acme/demo/pull/101',
      }),
    );
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          getBranchTipSha: async () => newTip,
          listBranchRuns: async () => [
            makeRun({
              id: 501,
              name: 'CI',
              headSha: repo.brokenSha,
              status: 'completed',
              conclusion: 'failure',
              createdAt: '2026-12-19T03:00:00Z',
            }),
            makeRun({
              id: 503,
              name: 'CI',
              headSha: newTip,
              status: 'completed',
              conclusion: 'success',
              createdAt: '2026-12-19T04:00:00Z',
            }),
          ],
          createDraftPr,
        }),
      ),
    ).rejects.toMatchObject({ code: 'already_green', next: 'reconcile' });
    expect(createDraftPr).not.toHaveBeenCalled();
  });

  it('refuses publish as superseded when the newest run for the workflow is still pending on the same tip', async () => {
    const repo = setupRepo();
    tempRoots.push(repo.root);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const createDraftPr = vi.fn(
      async (): Promise<{ number: number; url: string }> => ({
        number: 102,
        url: 'https://github.com/acme/demo/pull/102',
      }),
    );
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          listBranchRuns: async () => [
            makeRun({
              id: 501,
              name: 'CI',
              headSha: repo.brokenSha,
              status: 'completed',
              conclusion: 'failure',
              createdAt: '2026-12-19T03:00:00Z',
            }),
            makeRun({
              id: 504,
              name: 'CI',
              headSha: repo.brokenSha,
              status: 'queued',
              conclusion: null,
              createdAt: '2026-12-19T04:00:00Z',
            }),
          ],
          createDraftPr,
        }),
      ),
    ).rejects.toMatchObject({ code: 'superseded', next: 'retry' });
    expect(createDraftPr).not.toHaveBeenCalled();
  });
});
