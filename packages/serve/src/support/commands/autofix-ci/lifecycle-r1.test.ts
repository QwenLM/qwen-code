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
import {
  computeRevertTreeInDisposableWorktree,
  runCleanup,
  runPrepare,
  runPublish,
} from './lifecycle.js';
import type { CiGuardProvider } from './provider.js';
import { autofixCiPaths, readCiState } from './state.js';
import type { CiWorkflowRun } from './types.js';
const ADD = 'export const add = (a, b) => a + b;\n';
const SUB = 'export const add = (a, b) => a - b;\n';
const REPO = { repo: 'acme/demo', branch: 'main' } as const;
const GITHUB_URL = 'https://github.com/acme/demo.git';
const CALC_CHECK =
  "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('a + b')?0:1)\"";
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
  gitIn(cloneDir, 'config', 'core.hooksPath', '/dev/null');
  gitIn(cloneDir, 'config', 'user.email', 'dev@example.com');
  gitIn(cloneDir, 'config', 'user.name', 'Dev');
  gitIn(cloneDir, 'checkout', '-b', 'main');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  const greenSha = writeCalc(cloneDir, ADD, 'initial green');
  const brokenSha = writeCalc(cloneDir, SUB, 'break add');
  gitIn(cloneDir, 'push', '-u', 'origin', 'main');
  gitIn(cloneDir, 'remote', 'set-url', 'origin', GITHUB_URL);
  gitIn(cloneDir, 'config', `url.${bareDir}.insteadOf`, GITHUB_URL);
  return { root, cloneDir, bareDir, greenSha, brokenSha };
}
function makeProvider(
  brokenSha: string,
  overrides: Partial<CiGuardProvider> = {},
): CiGuardProvider {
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
      ciRun(501, brokenSha, 'completed', 'failure', '2026-12-19T03:00:00Z'),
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
    ...overrides,
  };
}
const draftPr = (number: number) =>
  vi.fn(
    async (_input: {
      baseBranch?: string;
      headRef?: string;
      body?: string;
    }) => ({
      number,
      url: `https://github.com/acme/demo/pull/${number}`,
    }),
  );
const ciRun = (
  id: number,
  headSha: string,
  status: string,
  conclusion: string | null,
  createdAt = '2026-12-19T04:00:00Z',
): CiWorkflowRun => ({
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
  updatedAt: createdAt,
});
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
    reproCommand: CALC_CHECK,
    verifyCommand: CALC_CHECK,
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
  it('auto pushRemote picks confirmed fork, avoids unverified fork fallback, and ignores mirror/reviewer remotes', async () => {
    const forkBare = initBare(repo, 'fork.git');
    gitIn(repo.cloneDir, 'remote', 'rename', 'origin', 'upstream');
    pointRemote(repo, 'upstream', repo.bareDir, GITHUB_URL);
    addRemote(repo, 'origin', 'https://github.com/alice/demo.git', forkBare);
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const r0 = draftSetup(89, { getAuthenticatedUser: async () => null });
    const p0 = await r0.publish();
    expect(p0.pushRemote).toBe('upstream');
    expectNoRefs(forkBare);
    gitIn(repo.bareDir, 'update-ref', '-d', `refs/heads/${p0.branchName}`);
    const r1 = draftSetup(90, { getAuthenticatedUser: async () => 'alice' });
    const p1 = await r1.publish();
    expect(p1.pushRemote).toBe('origin');
    expect(r1.createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      `alice:${p1.branchName}`,
    );
    gitIn(repo.cloneDir, 'remote', 'remove', 'origin');
    gitIn(repo.cloneDir, 'remote', 'rename', 'upstream', 'origin');
    const mirrorBare = initBare(repo, 'mirror.git');
    const reviewerBare = initBare(repo, 'reviewer.git');
    addRemote(repo, 'backup', 'https://github.com/acme/mirror.git', mirrorBare);
    addRemote(
      repo,
      'reviewer',
      'https://github.com/bob/demo.git',
      reviewerBare,
    );
    const r2 = draftSetup(91, { getAuthenticatedUser: async () => 'alice' });
    const p2 = await r2.publish();
    expect(p2.pushRemote).toBe('origin');
    expect(r2.createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(p2.branchName);
    expectNoRefs(mirrorBare);
    expectNoRefs(reviewerBare);
  }, 15_000);
  it('auto pushRemote checks effective pushurl, rejects multi-pushurl, and rejects wrong-host origin', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const pushA = initBare(repo, 'push-a.git');
    const pushB = initBare(repo, 'push-b.git');
    gitIn(
      repo.cloneDir,
      'remote',
      'set-url',
      '--add',
      '--push',
      'origin',
      pushA,
    );
    gitIn(
      repo.cloneDir,
      'remote',
      'set-url',
      '--add',
      '--push',
      'origin',
      pushB,
    );
    await expect(draftSetup(92).publish()).rejects.toMatchObject({
      code: 'push_failed',
    });
    expectNoRefs(pushA);
    expectNoRefs(pushB);
    const forkPushBare = initBare(repo, 'fork-push.git');
    gitIn(repo.cloneDir, 'config', '--unset-all', 'remote.origin.pushurl');
    gitIn(
      repo.cloneDir,
      'remote',
      'set-url',
      '--push',
      'origin',
      'https://github.com/alice/demo.git',
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.${forkPushBare}.insteadOf`,
      'https://github.com/alice/demo.git',
    );
    const rPush = draftSetup(921, {
      getAuthenticatedUser: async () => 'alice',
    });
    const pPush = await rPush.publish();
    expect(pPush.pushRemote).toBe('origin');
    expect(rPush.createDraftPr.mock.calls[0]?.[0]?.headRef).toBe(
      `alice:${pPush.branchName}`,
    );
    const otherBare = initBare(repo, 'other-host.git');
    gitIn(repo.cloneDir, 'remote', 'remove', 'origin');
    addRemote(
      repo,
      'origin',
      'https://git.example.org/bob/demo.git',
      otherBare,
    );
    await expect(draftSetup(930).publish()).rejects.toMatchObject({
      code: 'push_failed',
    });
    expectNoRefs(otherBare);
  }, 15_000);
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
      authorAssociation: 'COLLABORATOR',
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
    await expect(publishFix(repo, provider)).rejects.toMatchObject({
      code: 'worktree_dirty',
      next: 'report',
    });
    await expect(
      runCleanup({ cwd: repo.cloneDir, branch: 'main' }),
    ).rejects.toMatchObject({ code: 'worktree_dirty', next: 'report' });
    expect(
      readCiState(autofixCiPaths(repo.cloneDir, 'main').statePath)
        ?.activeWorktree?.path,
    ).toBe(first.worktreePath);
    const lintProvider = makeProvider(repo.brokenSha, {
      listBranchRuns: async () => [{ ...oldFailure(), id: 602, name: 'Lint' }],
      fetchJobLog: async () => 'lint\tFAIL src/other.ts > unused',
    });
    const second = await prepare(repo, lintProvider);
    await runCleanup({ cwd: repo.cloneDir, branch: 'main' });
    expect(existsSync(second.worktreePath)).toBe(false);
    expect(readFileSync(join(first.worktreePath, 'calc.js'), 'utf8')).toContain(
      '// in-progress edit',
    );
    expect(existsSync(join(first.worktreePath, 'scratch-untracked.txt'))).toBe(
      true,
    );
  });
  it('refuses publish before pushing when repro does not fail on base or verify fails on candidate', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    for (const [n, overrides] of [
      [94, { verifyCommand: 'false' }],
      [95, { reproCommand: PASS_CMD }],
    ] as const) {
      const { createDraftPr, publish } = draftSetup(n);
      await expect(publish(overrides)).rejects.toMatchObject({
        code: 'verification_failed',
        next: 'triage_only',
      });
      expect(createDraftPr).not.toHaveBeenCalled();
    }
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
    const tail = '\n// line 2\n// line 3\n// line 4\n';
    writeCalc(repo.cloneDir, `${ADD}${tail}`, 'multiline base');
    const badSha = writeCalc(repo.cloneDir, `${SUB}${tail}`, 'break add');
    const withFooter = writeCalc(
      repo.cloneDir,
      `${SUB}${tail}// unrelated footer\n`,
      'append unrelated footer',
    );
    gitIn(repo.cloneDir, 'push', 'origin', 'main');
    const provider = makeProvider(withFooter);
    const prepared = await prepare(repo, provider);
    gitIn(prepared.worktreePath, 'revert', '--no-edit', badSha);
    expect(
      readFileSync(join(prepared.worktreePath, 'calc.js'), 'utf8'),
    ).toContain('// unrelated footer');
    const createDraftPr = draftPr(98);
    const published = await publishFix(
      repo,
      makeProvider(withFooter, { createDraftPr }),
      { strategy: 'revert' },
    );
    expect(published.published).toBe(true);
    expect(published.strategy).toBe('revert');
    expect(createDraftPr).toHaveBeenCalledTimes(1);
  });
  it('computes revert trees via disposable worktree fallback', async () => {
    const prepared = await prepare(repo, makeProvider(repo.brokenSha));
    gitIn(prepared.worktreePath, 'revert', '--no-edit', repo.brokenSha);
    expect(
      computeRevertTreeInDisposableWorktree(
        prepared.worktreePath,
        repo.brokenSha,
        repo.brokenSha,
      ),
    ).toBe(gitIn(prepared.worktreePath, 'rev-parse', 'HEAD^{tree}'));
  });
  it('refuses publish when the moved tip is unrecovered, pending, or already green, or same tip is pending', async () => {
    const newTip = 'abcdef1234567890abcdef1234567890abcdef12';
    await prepareFix(repo, makeProvider(repo.brokenSha));
    for (const [n, over, expected] of [
      [
        99,
        { getBranchTipSha: async () => newTip },
        { code: 'superseded', next: 'retry' },
      ],
      [
        100,
        {
          getBranchTipSha: async () => newTip,
          listBranchRuns: async () => [
            oldFailure(),
            ciRun(502, newTip, 'in_progress', null),
          ],
        },
        { code: 'superseded', next: 'retry' },
      ],
      [
        101,
        {
          getBranchTipSha: async () => newTip,
          listBranchRuns: async () => [
            oldFailure(),
            ciRun(503, newTip, 'completed', 'success'),
          ],
        },
        { code: 'already_green', next: 'reconcile' },
      ],
      [
        102,
        {
          listBranchRuns: async () => [
            oldFailure(),
            ciRun(504, repo.brokenSha, 'queued', null),
          ],
        },
        { code: 'superseded', next: 'retry' },
      ],
      [
        1021,
        {
          listBranchRuns: async () => [
            oldFailure(),
            ciRun(505, repo.brokenSha, 'completed', 'cancelled'),
          ],
        },
        { code: 'superseded', next: 'retry' },
      ],
      [
        1022,
        { listBranchRuns: async () => [] },
        { code: 'superseded', next: 'retry' },
      ],
    ] as const) {
      const { createDraftPr, publish } = draftSetup(n, over);
      await expect(publish()).rejects.toMatchObject(expected);
      expect(createDraftPr).not.toHaveBeenCalled();
    }
    expectNoAutofixBranches(repo);
  });
  it('accepts a genuine revert of a commit that added a file', async () => {
    writeFileSync(join(repo.cloneDir, 'extra.js'), 'export const x = 1;\n');
    gitIn(repo.cloneDir, 'add', 'extra.js');
    gitIn(repo.cloneDir, 'commit', '-m', 'add extra');
    const addedSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    const provider = makeProvider(addedSha);
    const prepared = await prepare(repo, provider);
    gitIn(prepared.worktreePath, 'revert', '--no-edit', addedSha);
    const extraGone =
      "node -e \"process.exit(require('fs').existsSync('extra.js')?1:0)\"";
    const published = await publishFix(repo, provider, {
      strategy: 'revert',
      reproCommand: extraGone,
      verifyCommand: extraGone,
    });
    expect(published.published).toBe(true);
    const attempts = readCiState(
      autofixCiPaths(repo.cloneDir, 'main').statePath,
    )!.attempts;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.status).toBe('published');
  });
  it('rejects decoupled repro, stale ignored artifacts, amended history, and empty commits before pushing', async () => {
    writeFileSync(join(repo.cloneDir, '.gitignore'), 'dist/\n');
    gitIn(repo.cloneDir, 'add', '.gitignore');
    gitIn(repo.cloneDir, 'commit', '-m', 'ignore dist');
    const baseSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    gitIn(repo.cloneDir, 'push', 'origin', 'main');
    const provider = makeProvider(baseSha);
    const prepared = await prepare(repo, provider);
    mkdirSync(join(prepared.worktreePath, 'dist'), { recursive: true });
    writeFileSync(join(prepared.worktreePath, 'dist', 'ok.txt'), 'stale\n');
    writeFileSync(join(prepared.worktreePath, 'README.md'), 'doc only\n');
    gitIn(prepared.worktreePath, 'add', 'README.md');
    gitIn(prepared.worktreePath, 'commit', '-m', 'readme only');
    const staleCmd =
      "node -e \"process.exit(require('fs').existsSync('dist/ok.txt')?0:1)\"";
    await expect(
      publishFix(repo, provider, {
        reproCommand: staleCmd,
        verifyCommand: staleCmd,
      }),
    ).rejects.toMatchObject({ code: 'verification_failed' });
    await expect(
      publishFix(repo, provider, {
        reproCommand: 'node -e "process.exit(1)"',
        verifyCommand: PASS_CMD,
      }),
    ).rejects.toMatchObject({ code: 'verification_failed' });
    gitIn(prepared.worktreePath, 'reset', '--hard', baseSha);
    gitIn(prepared.worktreePath, 'commit', '--allow-empty', '-m', 'empty');
    await expect(publishFix(repo, provider)).rejects.toMatchObject({
      code: 'no_commits',
    });
    gitIn(prepared.worktreePath, 'reset', '--hard', baseSha);
    writeFileSync(
      join(prepared.worktreePath, 'calc.js'),
      'export const add = (a, b) => a + b + 0;\n',
    );
    gitIn(prepared.worktreePath, 'add', 'calc.js');
    gitIn(prepared.worktreePath, 'commit', '--amend', '--no-edit');
    await expect(publishFix(repo, provider)).rejects.toMatchObject({
      code: 'no_commits',
    });
  });
  it('rechecks the branch tip and candidate HEAD after verification before pushing', async () => {
    const prepared = await prepareFix(repo, makeProvider(repo.brokenSha));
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
    const incomplete = draftSetup(1032, {
      listTipRuns: async () => ({ runs: [], complete: false }),
    });
    await expect(incomplete.publish()).rejects.toMatchObject({
      code: 'superseded',
      next: 'retry',
    });
    let prLookups = 0;
    const race = draftSetup(1031, {
      listOpenPrs: async () => {
        if (++prLookups === 2) {
          writeCalc(prepared.worktreePath, SUB, 'sneak broken head');
        }
        return [];
      },
    });
    await expect(race.publish()).rejects.toMatchObject({
      code: 'verification_failed',
      next: 'triage_only',
    });
    expect(race.createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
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
  it('detects untracked files even when status.showUntrackedFiles is disabled', async () => {
    gitIn(repo.cloneDir, 'config', 'status.showUntrackedFiles', 'no');
    const provider = makeProvider(repo.brokenSha);
    const first = await prepare(repo, provider);
    writeFileSync(join(first.worktreePath, 'draft-fix.ts'), 'export {};\n');
    const dirty = { code: 'worktree_dirty', next: 'report' };
    await expect(publishFix(repo, provider)).rejects.toMatchObject(dirty);
    await expect(
      runCleanup({ cwd: repo.cloneDir, branch: 'main' }),
    ).rejects.toMatchObject(dirty);
    await expect(prepare(repo, provider)).rejects.toMatchObject(dirty);
    const lintProvider = makeProvider(repo.brokenSha, {
      listBranchRuns: async () => [{ ...oldFailure(), id: 602, name: 'Lint' }],
      fetchJobLog: async () => 'lint\tFAIL src/other.ts > unused',
    });
    const second = await prepare(repo, lintProvider);
    expect(existsSync(join(first.worktreePath, 'draft-fix.ts'))).toBe(true);
    expect(existsSync(second.worktreePath)).toBe(true);
  });
  it('rejects a multiline skipped test in a zero-context publish diff', async () => {
    const baseTest = 'test(\n  "adds",\n  () => {}\n);\n';
    writeFileSync(join(repo.cloneDir, 'calc.test.js'), baseTest);
    gitIn(repo.cloneDir, 'add', 'calc.test.js');
    gitIn(repo.cloneDir, 'commit', '-m', 'add test');
    const baseSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    gitIn(repo.cloneDir, 'push', 'origin', 'main');
    const provider = makeProvider(baseSha);
    const prepared = await prepare(repo, provider);
    writeFileSync(join(prepared.worktreePath, 'calc.js'), ADD);
    writeFileSync(
      join(prepared.worktreePath, 'calc.test.js'),
      'test(\n  "adds",\n  { skip: true },\n  () => {}\n);\n',
    );
    gitIn(prepared.worktreePath, 'add', 'calc.js', 'calc.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'fix and skip');
    const { createDraftPr, publish } = draftSetup(106);
    await expect(publish()).rejects.toMatchObject({
      code: 'test_skip_detected',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });
  it('refuses publish when a verification command mutates the candidate checkout', async () => {
    await prepareFix(repo, makeProvider(repo.brokenSha));
    const reproCommand =
      "node -e \"const fs=require('fs'),s=fs.readFileSync('calc.js','utf8');if(s.includes('a + b'))fs.writeFileSync('calc.js',s+'// touched\\n');process.exit(s.includes('a + b')?0:1)\"";
    const verifyCommand =
      "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('a + b')?0:1)\"";
    const { createDraftPr, publish } = draftSetup(105);
    const verificationFailure = {
      code: 'verification_failed',
      next: 'triage_only',
    };
    await expect(
      publish({ reproCommand, verifyCommand }),
    ).rejects.toMatchObject(verificationFailure);
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });
  it('uses the SHA-specific tip listing as the source of truth for publish', async () => {
    const listTipRuns = async () => ({ runs: [], complete: true });
    const provider = makeProvider(repo.brokenSha, { listTipRuns });
    await prepareFix(repo, provider);
    const { createDraftPr, publish } = draftSetup(107, { listTipRuns });
    const superseded = { code: 'superseded', next: 'retry' };
    await expect(publish()).rejects.toMatchObject(superseded);
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });
  it('rejects enabling a skip value or literal reason through publish', async () => {
    const skipFalse =
      "test(\n  'adds',\n  {\n    skip:\n      false,\n  },\n  () => {},\n);\n";
    writeFileSync(join(repo.cloneDir, 'value.test.js'), skipFalse);
    writeFileSync(
      join(repo.cloneDir, 'reason.test.js'),
      "test(\n  'docs',\n  { skip: false },\n  () => {},\n);\n",
    );
    gitIn(repo.cloneDir, 'add', 'value.test.js', 'reason.test.js');
    gitIn(repo.cloneDir, 'commit', '-m', 'add tests');
    const baseSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    gitIn(repo.cloneDir, 'push', 'origin', 'main');
    const provider = makeProvider(baseSha);
    const prepared = await prepare(repo, provider);
    writeFileSync(
      join(prepared.worktreePath, 'value.test.js'),
      skipFalse.replace('false', 'true'),
    );
    writeFileSync(
      join(prepared.worktreePath, 'reason.test.js'),
      "test(\n  'docs',\n  { skip: 'flaky on macOS' },\n  () => {},\n);\n",
    );
    gitIn(prepared.worktreePath, 'add', 'value.test.js', 'reason.test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'skip both');
    const { createDraftPr, publish } = draftSetup(108);
    await expect(publish()).rejects.toMatchObject({
      code: 'test_skip_detected',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });
  it('rejects skipped tests in the default root test.js entry point', async () => {
    const baseTest = "test('root', () => {});\n";
    writeFileSync(join(repo.cloneDir, 'test.js'), baseTest);
    gitIn(repo.cloneDir, 'add', 'test.js');
    gitIn(repo.cloneDir, 'commit', '-m', 'add root test');
    const baseSha = gitIn(repo.cloneDir, 'rev-parse', 'HEAD');
    gitIn(repo.cloneDir, 'push', 'origin', 'main');
    const provider = makeProvider(baseSha);
    const prepared = await prepare(repo, provider);
    writeFileSync(
      join(prepared.worktreePath, 'test.js'),
      baseTest.replace('test(', 'test.skip('),
    );
    gitIn(prepared.worktreePath, 'add', 'test.js');
    gitIn(prepared.worktreePath, 'commit', '-m', 'skip root');
    const { createDraftPr, publish } = draftSetup(109);
    await expect(publish()).rejects.toMatchObject({
      code: 'test_skip_detected',
    });
    expect(createDraftPr).not.toHaveBeenCalled();
    expectNoAutofixBranches(repo);
  });
});
