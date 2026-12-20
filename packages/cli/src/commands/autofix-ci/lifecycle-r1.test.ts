/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCleanup, runPrepare, runPublish } from './lifecycle.js';
import type { CiGuardProvider } from './provider.js';
import { autofixCiPaths, readCiState } from './state.js';
import type { CiWorkflowRun } from './types.js';

const ADD = 'export const add = (a, b) => a + b;\n';
const SUB = 'export const add = (a, b) => a - b;\n';
const REPO = { repo: 'acme/demo', branch: 'main' } as const;
const GITHUB_URL = 'https://github.com/acme/demo.git';
const FAIL_CMD = 'node -e "process.exit(1)"';
const PASS_CMD = 'node -e "process.exit(0)"';

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeCalc(dir: string, src: string, msg: string): string {
  writeFileSync(join(dir, 'calc.js'), src);
  gitIn(dir, 'add', 'calc.js');
  gitIn(dir, 'commit', '-m', msg);
  return gitIn(dir, 'rev-parse', 'HEAD');
}

type Repo = {
  root: string;
  cloneDir: string;
  bareDir: string;
  greenSha: string;
  brokenSha: string;
};

let repo: Repo;

function setupRepo(): Repo {
  const root = mkdtempSync(join(tmpdir(), 'autofix-ci-r1-'));
  const bareDir = join(root, 'origin.git');
  const cloneDir = join(root, 'work');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  for (const [key, value] of [
    ['core.hooksPath', '/dev/null'],
    ['user.email', 'dev@example.com'],
    ['user.name', 'Dev'],
  ] as const) {
    gitIn(cloneDir, 'config', key, value);
  }
  gitIn(cloneDir, 'checkout', '-b', 'main');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  const greenSha = writeCalc(cloneDir, ADD, 'initial green');
  const brokenSha = writeCalc(cloneDir, SUB, 'break add');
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
      ciRun(
        501,
        brokenSha,
        'completed',
        'failure',
        '2026-12-19T03:00:00Z',
        '2026-12-19T03:05:00Z',
      ),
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

function draftPr(number: number) {
  return vi.fn(
    async (_input: {
      baseBranch?: string;
      headRef?: string;
      body?: string;
    }) => ({
      number,
      url: `https://github.com/acme/demo/pull/${number}`,
    }),
  );
}

function ciRun(
  id: number,
  headSha: string,
  status: string,
  conclusion: string | null,
  createdAt = '2026-12-19T04:00:00Z',
  updatedAt = createdAt,
): CiWorkflowRun {
  return {
    id,
    name: 'CI',
    headBranch: 'main',
    headSha,
    event: 'push',
    status,
    conclusion,
    runAttempt: 1,
    htmlUrl: `https://github.com/acme/demo/actions/runs/${id}`,
    createdAt,
    updatedAt,
  };
}

function prepare(repo: Repo, provider: CiGuardProvider) {
  return runPrepare({ cwd: repo.cloneDir, ...REPO, provider });
}

async function prepareFix(repo: Repo, provider: CiGuardProvider) {
  const prepared = await prepare(repo, provider);
  writeCalc(prepared.worktreePath, ADD, 'fix add');
  return prepared;
}

function publishFix(
  repo: Repo,
  provider: CiGuardProvider,
  overrides: Partial<Parameters<typeof runPublish>[0]> = {},
) {
  return runPublish({
    cwd: repo.cloneDir,
    ...REPO,
    reproCommand: FAIL_CMD,
    verifyCommand: PASS_CMD,
    provider,
    ...overrides,
  });
}

function draftSetup(
  number: number,
  providerOverrides: Partial<CiGuardProvider> = {},
) {
  const createDraftPr = draftPr(number);
  return {
    createDraftPr,
    publish: (overrides: Partial<Parameters<typeof runPublish>[0]> = {}) =>
      publishFix(
        repo,
        makeProvider(repo.brokenSha, { createDraftPr, ...providerOverrides }),
        overrides,
      ),
  };
}

const oldFailure = () =>
  ciRun(501, repo.brokenSha, 'completed', 'failure', '2026-12-19T03:00:00Z');

const expectNoAutofixBranches = (repo: Repo) =>
  expect(gitIn(repo.bareDir, 'for-each-ref', 'refs/heads/autofix-ci')).toBe('');
const expectNoRefs = (bareDir: string) =>
  expect(gitIn(bareDir, 'for-each-ref', 'refs/heads')).toBe('');

function addRemote(repo: Repo, name: string, url: string, bare: string) {
  gitIn(repo.cloneDir, 'remote', 'add', name, url);
  gitIn(repo.cloneDir, 'config', `url.${bare}.insteadOf`, url);
}

function pointRemote(repo: Repo, remote: string, bare: string, url: string) {
  gitIn(repo.cloneDir, 'remote', 'set-url', remote, url);
  gitIn(repo.cloneDir, 'config', `url.${bare}.insteadOf`, url);
}

function initBare(repo: Repo, name: string): string {
  const dir = join(repo.root, name);
  execFileSync('git', ['init', '--bare', dir], { stdio: 'ignore' });
  return dir;
}

const tempRoots: string[] = [];
beforeEach(() => {
  repo = setupRepo();
  tempRoots.push(repo.root);
});
afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('autofix-ci R1 lifecycle regressions', () => {
  it('refuses prepare when the failing headSha is absent locally after fetch', async () => {
    const missingSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    await expect(prepare(repo, makeProvider(missingSha))).rejects.toMatchObject(
      { code: 'no_failed_job' },
    );

    const paths = autofixCiPaths(repo.cloneDir, 'main');
    const entries = existsSync(paths.tmpDir) ? readdirSync(paths.tmpDir) : [];
    expect(entries.filter((n) => n.startsWith('autofix-ci-'))).toEqual([]);
    expect(readCiState(paths.statePath)).toBeNull();
  });

  it('refuses publish when ciGuard.enabled is false', async () => {
    const provider = makeProvider(repo.brokenSha);
    await prepareFix(repo, provider);
    await expect(
      publishFix(repo, provider, { configOverrides: { enabled: false } }),
    ).rejects.toMatchObject({ code: 'invalid_config' });
  });

  it('prunes a missing-but-registered worktree before re-preparing', async () => {
    const provider = makeProvider(repo.brokenSha);
    const first = await prepare(repo, provider);
    rmSync(first.worktreePath, { recursive: true, force: true });
    const second = await prepare(repo, provider);
    expect(second.baseSha).toBe(repo.brokenSha);
    expect(existsSync(second.worktreePath)).toBe(true);
  });

  it('prepares a locally present failing commit with no git remote', async () => {
    gitIn(repo.cloneDir, 'remote', 'remove', 'origin');
    const prepared = await prepare(repo, makeProvider(repo.brokenSha));
    expect(prepared.baseSha).toBe(repo.brokenSha);
    expect(existsSync(prepared.worktreePath)).toBe(true);
  });

  it('auto pushRemote picks the fork remote instead of canonical upstream', async () => {
    const forkBare = initBare(repo, 'fork.git');
    gitIn(repo.cloneDir, 'remote', 'rename', 'origin', 'upstream');
    pointRemote(repo, 'upstream', repo.bareDir, GITHUB_URL);
    addRemote(repo, 'origin', 'https://github.com/alice/demo.git', forkBare);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(90);
    const published = await publish();
    expect(published.pushRemote).toBe('origin');
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      `alice:${published.branchName}`,
    );
  });

  it('auto pushRemote prefers canonical remote over same-owner mirror', async () => {
    const mirrorBare = initBare(repo, 'mirror.git');
    pointRemote(repo, 'origin', repo.bareDir, GITHUB_URL);
    addRemote(repo, 'backup', 'https://github.com/acme/mirror.git', mirrorBare);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(91);
    const published = await publish();
    expect(published.pushRemote).toBe('origin');
    expectNoRefs(mirrorBare);
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      published.branchName,
    );
  });

  it('refuses publish on duplicate remote PR or max_open_prs_reached', async () => {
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
        { configOverrides: { maxOpenFixPrs: 3 } },
      ),
    ).rejects.toMatchObject({ code: 'duplicate_remote_pr' });
    await expect(
      publishFix(
        repo,
        makeProvider(repo.brokenSha, {
          listOpenPrs: async () => [openPr(89, '000000000000')],
        }),
        { configOverrides: { maxOpenFixPrs: 1 } },
      ),
    ).rejects.toMatchObject({ code: 'max_open_prs_reached' });
  });

  it('prunes missing registered worktrees during cleanup', async () => {
    const first = await prepare(repo, makeProvider(repo.brokenSha));
    rmSync(first.worktreePath, { recursive: true, force: true });
    await runCleanup({ cwd: repo.cloneDir, branch: 'main' });
    expect(gitIn(repo.cloneDir, 'worktree', 'list')).not.toContain(
      first.worktreePath,
    );
  });

  it('refuses re-preparing the same signature when the existing worktree has unfinished work', async () => {
    const provider = makeProvider(repo.brokenSha);
    const first = await prepare(repo, provider);
    writeFileSync(
      join(first.worktreePath, 'calc.js'),
      `${ADD.slice(0, -1)} // in-progress edit\n`,
    );
    writeFileSync(
      join(first.worktreePath, 'scratch-untracked.txt'),
      'unsaved work\n',
    );

    await expect(prepare(repo, provider)).rejects.toMatchObject({
      code: 'worktree_dirty',
      next: 'report',
    });

    expect(readFileSync(join(first.worktreePath, 'calc.js'), 'utf8')).toContain(
      '// in-progress edit',
    );
    expect(existsSync(join(first.worktreePath, 'scratch-untracked.txt'))).toBe(
      true,
    );
  });

  it('auto pushRemote ignores a same-named repository on another host', async () => {
    const otherBare = initBare(repo, 'other-host.git');
    pointRemote(repo, 'origin', repo.bareDir, GITHUB_URL);
    addRemote(
      repo,
      'review',
      'https://git.example.org/bob/demo.git',
      otherBare,
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(92);
    const published = await publish();
    expect(published.pushRemote).toBe('origin');
    expect(createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      published.branchName,
    );
    expect(gitIn(repo.bareDir, 'branch', '--list')).toContain(
      published.branchName,
    );
    expectNoRefs(otherBare);
  });

  it('auto pushRemote refuses ambiguous GitHub fork remotes before any push', async () => {
    const forkOneBare = initBare(repo, 'fork-one.git');
    const forkTwoBare = initBare(repo, 'fork-two.git');
    pointRemote(repo, 'origin', repo.bareDir, GITHUB_URL);
    addRemote(repo, 'fork-one', 'https://github.com/bob/demo.git', forkOneBare);
    addRemote(
      repo,
      'fork-two',
      'https://github.com/carol/demo.git',
      forkTwoBare,
    );
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(93);
    await expect(publish()).rejects.toMatchObject({ code: 'push_failed' });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
    expectNoRefs(forkOneBare);
    expectNoRefs(forkTwoBare);
  });

  it('refuses publish before pushing when the pass-after verification command fails', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(94);
    await expect(publish({ verifyCommand: 'false' })).rejects.toMatchObject({
      code: 'verification_failed',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });

  it('refuses publish when the fail-before repro command does not fail on the base', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(95);
    await expect(publish({ reproCommand: PASS_CMD })).rejects.toMatchObject({
      code: 'verification_failed',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });

  it('runs fail-before against the prepared base and pass-after against the candidate', async () => {
    const prepared = await prepareFix(repo, makeProvider(repo.brokenSha));
    const candidateHead = gitIn(prepared.worktreePath, 'rev-parse', 'HEAD');
    const reproCommand = `node -e "const fs=require('fs'); process.exit(fs.readFileSync('calc.js','utf8').includes('a - b') ? 1 : 0)"`;
    const verifyCommand = `node -e "const fs=require('fs'); process.exit(fs.readFileSync('calc.js','utf8').includes('a + b') ? 0 : 1)"`;
    const { createDraftPr, publish } = draftSetup(96);
    const published = await publish({ reproCommand, verifyCommand });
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
    const provider = makeProvider(repo.brokenSha);
    const prepared = await prepare(repo, provider);
    writeFileSync(
      join(prepared.worktreePath, 'calc.test.js'),
      'it.skip("adds", () => {});\n',
    );
    gitIn(prepared.worktreePath, 'add', 'calc.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'skip failing test');
    await expect(
      publishFix(repo, provider, { strategy: 'revert' }),
    ).rejects.toMatchObject({ code: 'test_skip_detected' });
    expectNoAutofixBranches(repo);
  });

  it('rejects a non-revert forward commit under strategy revert', async () => {
    const provider = makeProvider(repo.brokenSha);
    await prepareFix(repo, provider);
    const { createDraftPr, publish } = draftSetup(97);
    await expect(publish({ strategy: 'revert' })).rejects.toMatchObject({
      code: 'invalid_revert',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });

  it('accepts a genuine single-commit git revert under strategy revert', async () => {
    const prepared = await prepare(repo, makeProvider(repo.brokenSha));
    gitIn(prepared.worktreePath, 'revert', '--no-edit', repo.brokenSha);
    const { createDraftPr, publish } = draftSetup(98);
    const published = await publish({ strategy: 'revert' });
    expect(published.published).toBe(true);
    expect(published.strategy).toBe('revert');
    expect(createDraftPr).toHaveBeenCalledTimes(1);
  });

  it('refuses publish as superseded when the branch tip moved with only the old failure exposed', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const { createDraftPr, publish } = draftSetup(99, {
      getBranchTipSha: async () => newTip,
    });
    await expect(publish()).rejects.toMatchObject({
      code: 'superseded',
      next: 'retry',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });

  it('refuses publish as superseded when the moved tip only has a pending workflow run', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const { createDraftPr, publish } = draftSetup(100, {
      getBranchTipSha: async () => newTip,
      listBranchRuns: async () => [
        oldFailure(),
        ciRun(502, newTip, 'in_progress', null),
      ],
    });
    await expect(publish()).rejects.toMatchObject({
      code: 'superseded',
      next: 'retry',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
  });

  it('refuses publish as already_green when the moved tip recovered the workflow', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const { createDraftPr, publish } = draftSetup(101, {
      getBranchTipSha: async () => newTip,
      listBranchRuns: async () => [
        oldFailure(),
        ciRun(503, newTip, 'completed', 'success'),
      ],
    });
    await expect(publish()).rejects.toMatchObject({
      code: 'already_green',
      next: 'reconcile',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
  });

  it('accepts a genuine revert of a commit that added a file', async () => {
    writeFileSync(join(repo.cloneDir, 'extra.js'), 'export const x = 1;\n');
    gitIn(repo.cloneDir, 'add', 'extra.js');
    gitIn(repo.cloneDir, 'commit', '-m', 'add extra');
    const addedSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    const provider = makeProvider(addedSha);
    const prepared = await prepare(repo, provider);
    gitIn(prepared.worktreePath, 'revert', '--no-edit', addedSha);
    const published = await publishFix(repo, provider, {
      strategy: 'revert',
    });
    expect(published.published).toBe(true);
  });

  it('rechecks the branch tip after verification before pushing', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const marker = join(repo.root, 'verified-flag');
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    const { publish } = draftSetup(103, {
      getBranchTipSha: async () =>
        existsSync(marker) ? newTip : repo.brokenSha,
    });
    const verifyCommand = `node -e 'require("fs").writeFileSync(${JSON.stringify(marker)},"1")'`;
    await expect(publish({ verifyCommand })).rejects.toMatchObject({
      code: 'superseded',
      next: 'retry',
    });
  });

  it('rejects a revert candidate that leaves a file mode change in place', async () => {
    const prepared = await prepare(repo, makeProvider(repo.brokenSha));
    gitIn(prepared.worktreePath, 'revert', '--no-edit', repo.brokenSha);
    chmodSync(join(prepared.worktreePath, 'calc.js'), 0o755);
    gitIn(prepared.worktreePath, 'add', 'calc.js');
    gitIn(prepared.worktreePath, 'commit', '--amend', '--no-edit');
    const { createDraftPr, publish } = draftSetup(104);
    await expect(publish({ strategy: 'revert' })).rejects.toMatchObject({
      code: 'invalid_revert',
      next: 'triage_only',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
  });

  it('refuses publish as superseded when the newest run for the workflow is still pending on the same tip', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const { createDraftPr, publish } = draftSetup(102, {
      listBranchRuns: async () => [
        oldFailure(),
        ciRun(504, repo.brokenSha, 'queued', null),
      ],
    });
    await expect(publish()).rejects.toMatchObject({
      code: 'superseded',
      next: 'retry',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
  });
});
