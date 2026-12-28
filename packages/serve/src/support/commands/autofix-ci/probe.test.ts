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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runStatus } from './lifecycle.js';
import type { CiGuardProvider } from './provider.js';
import {
  runCiLog,
  runProbe,
  runRerunCi,
  shouldEmitProbeOutput,
} from './probe.js';
import { AutofixCiRefusal } from './refusal.js';
import { formatAutofixCiMarker } from './signature.js';
import { autofixCiPaths, readCiState } from './state.js';
import type {
  AutofixCiState,
  CiOpenPr,
  CiRunJob,
  CiWorkflowRun,
} from './types.js';
function setCiGuardSettings(
  repoDir: string,
  ciGuard: Record<string, unknown>,
): void {
  mkdirSync(join(repoDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(repoDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard }),
  );
}
function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'autofix-ci-probe-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  setCiGuardSettings(dir, { enabled: true });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  return dir;
}
function makeProvider(
  overrides: {
    tipSha?: string;
    runs?: CiWorkflowRun[];
    jobs?: CiRunJob[];
    log?: string;
    openPrs?: CiOpenPr[];
    rerunFn?: () => Promise<void>;
  } = {},
): CiGuardProvider {
  return {
    getDefaultBranch: async () => 'main',
    getBranchTipSha: async () => overrides.tipSha ?? 'aaaa1111bbbb2222cccc3333',
    listBranchRuns: async () => overrides.runs ?? [],
    listRunJobs: async () => overrides.jobs ?? [],
    fetchJobLog: async () => overrides.log ?? '',
    listOpenPrs: async () => overrides.openPrs ?? [],
    rerunFailedJobs: overrides.rerunFn ?? (async () => undefined),
    createDraftPr: async () => ({
      number: 99,
      url: 'https://github.com/acme/demo/pull/99',
    }),
    commentAndClosePr: async () => undefined,
  };
}
function ciRun(
  over: Partial<CiWorkflowRun> & { id: number; headSha: string },
): CiWorkflowRun {
  return {
    name: 'CI',
    headBranch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    runAttempt: 1,
    htmlUrl: `https://github.com/acme/demo/actions/runs/${over.id}`,
    createdAt: '2026-12-19T01:00:00Z',
    updatedAt: '2026-12-19T01:05:00Z',
    ...over,
  };
}
function ciJob(over: Partial<CiRunJob> & { id: number }): CiRunJob {
  return {
    name: 'unit',
    status: 'completed',
    conclusion: 'failure',
    htmlUrl: `https://github.com/acme/demo/actions/runs/501/job/${over.id}`,
    steps: [
      {
        name: 'Run tests',
        status: 'completed',
        conclusion: 'failure',
        number: 1,
      },
    ],
    ...over,
  };
}
describe('autofix-ci probe funnel', () => {
  let repoDir: string;
  const probe = (
    provider: CiGuardProvider,
    over: Partial<Parameters<typeof runProbe>[0]> = {},
  ) => runProbe({ cwd: repoDir, branch: 'main', provider, ...over });
  const ciLog = (runId: number, provider: CiGuardProvider) =>
    runCiLog({ cwd: repoDir, branch: 'main', runId, provider });
  const ciRerun = (runId: number, provider: CiGuardProvider) =>
    runRerunCi({ cwd: repoDir, branch: 'main', runId, provider });
  const openPr = (number: number, over: Partial<CiOpenPr> = {}): CiOpenPr => ({
    number,
    title: 'fix(ci): restore main CI',
    url: `https://github.com/acme/demo/pull/${number}`,
    isDraft: true,
    headRefName: 'autofix-ci/main-deadbeef-1111111',
    baseRefName: 'main',
    headRefOid: 'abc',
    body: 'body',
    authorAssociation: 'COLLABORATOR',
    ...over,
  });
  beforeEach(() => {
    repoDir = createTempRepo();
  });
  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  it('handles healthy, waiting, superseded, and rerun_infra states', async () => {
    const tip = '111111111111111111111111';
    expect(
      await probe(
        makeProvider({ tipSha: tip, runs: [ciRun({ id: 10, headSha: tip })] }),
      ),
    ).toMatchObject({
      action: 'healthy',
      actionable: false,
      lastGreenSha: tip,
    });
    const tip3 = '333333333333333333333333';
    expect(
      await probe(
        makeProvider({
          tipSha: tip3,
          runs: [
            ciRun({ id: 20, headSha: tip3, name: 'Lint' }),
            ciRun({
              id: 21,
              headSha: tip3,
              name: 'Unit Tests',
              status: 'in_progress',
              conclusion: null,
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'waiting', actionable: false });
    expect(
      await probe(
        makeProvider({
          tipSha: '444444444444444444444444',
          runs: [ciRun({ id: 30, headSha: tip3, conclusion: 'failure' })],
        }),
      ),
    ).toMatchObject({ action: 'superseded', actionable: false });
    expect(
      await probe(
        makeProvider({
          tipSha: tip,
          runs: [ciRun({ id: 40, headSha: tip, conclusion: 'failure' })],
          jobs: [ciJob({ id: 401 })],
          log: 'unit\tError: No space left on device (ENOSPC)',
        }),
      ),
    ).toMatchObject({
      action: 'rerun_infra',
      actionable: true,
      rerunApplied: false,
    });
    const marker = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'deadbeef1234',
      runId: 12,
    });
    const rec = await probe(
      makeProvider({
        tipSha: '222222222222222222222222',
        runs: [ciRun({ id: 12, headSha: '222222222222222222222222' })],
        openPrs: [openPr(42, { body: `body\n${marker}` })],
      }),
    );
    expect(rec).toMatchObject({ action: 'reconcile', actionable: true });
    expect(rec.staleDraftPrs?.map((p) => p.number)).toEqual([42]);
  });
  it('keeps workspace-scoped probe state inside the selected linked worktree', async () => {
    const linkedDir = `${repoDir}-linked`;
    execFileSync('git', ['worktree', 'add', '-b', 'release', linkedDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    try {
      setCiGuardSettings(linkedDir, { enabled: true, branch: 'release' });
      const tipSha = '222222222222222222222222';
      const res = await probe(
        makeProvider({ tipSha, runs: [ciRun({ id: 77, headSha: tipSha })] }),
        {
          cwd: linkedDir,
          branch: 'release',
        },
      );
      expect(res.branch).toBe('release');
      expect(
        readCiState(autofixCiPaths(linkedDir, 'release').statePath),
      ).not.toBeNull();
      expect(
        readCiState(autofixCiPaths(repoDir, 'release').statePath),
      ).toBeNull();
      expect(
        (await runStatus({ cwd: linkedDir, branch: 'release' })).stateExists,
      ).toBe(true);
    } finally {
      rmSync(linkedDir, { recursive: true, force: true });
    }
  });
  it('classifies attempt-1 infrastructure failures as rerun_infra and executes rerun when --apply-rerun is set', async () => {
    const rerunSpy = vi.fn(async () => undefined);
    const tip = '555555555555555555555555';
    const provider = makeProvider({
      tipSha: tip,
      runs: [ciRun({ id: 40, headSha: tip, conclusion: 'failure' })],
      jobs: [ciJob({ id: 401, name: 'Build' })],
      log: 'Build\tfatal: RPC failed; curl 56 Connection reset by peer',
      rerunFn: rerunSpy,
    });
    expect(await probe(provider, { applyRerun: true })).toMatchObject({
      action: 'rerun_infra',
      rerunApplied: true,
      actionable: false,
    });
    expect(await probe(provider, { applyRerun: true })).toMatchObject({
      action: 'fix',
      actionable: true,
    });
    expect(rerunSpy).toHaveBeenCalledTimes(1);
  });
  it('deduplicates against remote open autofix-ci PR matching signature and enforces maxOpenFixPrs', async () => {
    const tip = '666666666666666666666666';
    const failingProvider = (openPrs: CiOpenPr[] = []) =>
      makeProvider({
        tipSha: tip,
        runs: [ciRun({ id: 50, headSha: tip, conclusion: 'failure' })],
        jobs: [ciJob({ id: 501, name: 'Unit' })],
        log: 'Unit\tFAIL src/calc.test.ts > adds two numbers',
        openPrs,
      });
    const actionable = await probe(failingProvider());
    expect(actionable).toMatchObject({ action: 'fix', actionable: true });
    const sig12 = actionable.failure!.sig12;
    const mkPr = (num: number, sig: string, runId: number) =>
      openPr(num, {
        headRefName: `autofix-ci/main-${sig.slice(0, 8)}-6666666`,
        body: formatAutofixCiMarker({ branch: 'main', sig12: sig, runId }),
      });
    expect(await probe(failingProvider([mkPr(77, sig12, 50)]))).toMatchObject({
      action: 'deduped_remote_pr',
      actionable: false,
      existingPr: { number: 77 },
    });
    expect(
      await probe(failingProvider([mkPr(88, '000000000000', 49)])),
    ).toMatchObject({ action: 'deduped_max_open_prs', actionable: false });
  });
  it('rejects flag-like or invalid branch names before invoking provider', async () => {
    for (const branch of ['--upload-pack=evil', 'main..other']) {
      await expect(probe(makeProvider(), { branch })).rejects.toThrow(
        /Invalid git branch name/,
      );
    }
  });
  it('does not starve a second failing workflow on tipSha when the newest failed workflow is already deduped', async () => {
    const tipSha = '777777777777777777777777';
    const runs: CiWorkflowRun[] = [
      ciRun({
        id: 601,
        headSha: tipSha,
        name: 'Lint',
        conclusion: 'failure',
        createdAt: '2026-12-19T05:05:00Z',
        updatedAt: '2026-12-19T05:06:00Z',
      }),
      ciRun({
        id: 600,
        headSha: tipSha,
        name: 'Unit',
        conclusion: 'failure',
        createdAt: '2026-12-19T05:00:00Z',
        updatedAt: '2026-12-19T05:04:00Z',
      }),
    ];
    const provider: CiGuardProvider = {
      ...makeProvider({ tipSha, runs }),
      listRunJobs: async ({ runId }) => [
        ciJob({ id: runId * 10, name: runId === 601 ? 'eslint' : 'vitest' }),
      ],
      fetchJobLog: async ({ jobId }) =>
        jobId === 6010
          ? 'eslint\tFAIL src/lint.test.ts > lint rule'
          : 'vitest\tFAIL src/unit.test.ts > math',
    };
    const lintProbe = await probe(provider);
    expect(lintProbe.failure?.workflowName).toBe('Lint');
    const lintSig = lintProbe.failure!.sig12;
    setCiGuardSettings(repoDir, { enabled: true, maxOpenFixPrs: 2 });
    const nextProbe = await probe({
      ...provider,
      listOpenPrs: async () => [
        openPr(99, {
          title: 'fix(ci): lint',
          headRefName: `autofix-ci/main-${lintSig.slice(0, 8)}-7777777`,
          body: formatAutofixCiMarker({
            branch: 'main',
            sig12: lintSig,
            runId: 601,
          }),
        }),
      ],
    });
    expect(nextProbe).toMatchObject({
      action: 'fix',
      actionable: true,
      failure: { workflowName: 'Unit' },
    });
  });
  it('skips remediation when ciGuard.enabled is false without network or locks', async () => {
    const getBranchTipSha = vi.fn(async () => '111111111111111111111111');
    const getDefaultBranch = vi.fn(async () => 'main');
    setCiGuardSettings(repoDir, { enabled: false });
    const res = await runProbe({
      cwd: repoDir,
      repo: 'acme/demo',
      provider: { ...makeProvider(), getBranchTipSha, getDefaultBranch },
    });
    expect(res).toMatchObject({ action: 'waiting', actionable: false });
    expect(res.reason).toContain('disabled');
    expect(getBranchTipSha).not.toHaveBeenCalled();
    expect(getDefaultBranch).not.toHaveBeenCalled();
  });
  it('keeps a single zero-job startup failure waiting and non-actionable', async () => {
    const tipSha = '7777777777777777777777777777777777777777';
    const provider: CiGuardProvider = {
      ...makeProvider({ tipSha }),
      listBranchRuns: async () => [
        ciRun({
          id: 701,
          name: 'BrokenYaml',
          headSha: tipSha,
          conclusion: 'startup_failure',
        }),
      ],
      listRunJobs: async () => [],
    };
    expect(await probe(provider)).toMatchObject({
      action: 'waiting',
      actionable: false,
    });
  });
  it('ignores untrusted external PRs, separates same-name workflows by workflowId, and defers incomplete tip listings', async () => {
    const tipSha = '9999999999999999999999999999999999999999';
    const runs = [
      ciRun({
        id: 701,
        name: 'BrokenYaml',
        headSha: tipSha,
        conclusion: 'startup_failure',
      }),
      ciRun({ id: 702, name: 'Unit', headSha: tipSha, conclusion: 'failure' }),
    ];
    const provider: CiGuardProvider = {
      ...makeProvider({ tipSha, runs }),
      listRunJobs: async ({ runId }) =>
        runId === 701 ? [] : [ciJob({ id: 7020, name: 'vitest' })],
      fetchJobLog: async () => 'vitest\tFAIL src/unit.test.ts > math',
      listOpenPrs: async () => [
        openPr(888, {
          headRefName: 'autofix-ci/main-deadbeef-1111111',
          authorAssociation: 'NONE',
        }),
      ],
    };
    expect(await probe(provider)).toMatchObject({
      action: 'fix',
      failure: { workflowName: 'Unit' },
    });
    const sameNameRuns = [
      ciRun({
        id: 711,
        name: 'CI',
        workflowId: 101,
        headSha: tipSha,
        conclusion: 'success',
        createdAt: '2026-12-19T05:05:00Z',
      }),
      ciRun({
        id: 712,
        name: 'CI',
        workflowId: 202,
        headSha: tipSha,
        conclusion: 'failure',
        createdAt: '2026-12-19T05:00:00Z',
      }),
    ];
    expect(
      await probe(
        makeProvider({
          tipSha,
          runs: sameNameRuns,
          jobs: [ciJob({ id: 7120, name: 'mac' })],
          log: 'mac\tFAIL src/mac.test.ts > darwin',
        }),
      ),
    ).toMatchObject({
      action: 'fix',
      failure: { runId: 712, workflowId: 202 },
    });
    const greenRun = ciRun({ id: 713, headSha: tipSha });
    expect(
      await probe({
        ...makeProvider({ tipSha, runs: [greenRun] }),
        listTipRuns: async () => ({ runs: [greenRun], complete: false }),
      }),
    ).toMatchObject({ action: 'waiting', actionable: false });
  });
  it('reports the newest green run per workflow as lastGreenSha', async () => {
    const olderGreen = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const newerGreen = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const tip = 'cccccccccccccccccccccccc';
    const res = await probe(
      makeProvider({
        tipSha: tip,
        runs: [
          ciRun({
            id: 30,
            headSha: tip,
            conclusion: 'failure',
            createdAt: '2026-12-19T03:00:00Z',
          }),
          ciRun({
            id: 20,
            headSha: newerGreen,
            createdAt: '2026-12-19T02:00:00Z',
          }),
          ciRun({ id: 10, headSha: olderGreen }),
        ],
        jobs: [ciJob({ id: 301 })],
        log: 'unit\tFAIL src/math.test.ts > adds',
      }),
    );
    expect(res).toMatchObject({ action: 'fix', lastGreenSha: newerGreen });
    const baseline = 'dddddddddddddddddddddddd';
    const baselineRun = ciRun({ id: 31, headSha: baseline });
    expect(
      await probe(makeProvider({ tipSha: baseline, runs: [baselineRun] })),
    ).toMatchObject({ action: 'healthy', lastGreenSha: baseline });
    const nextTip = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const nextRun = ciRun({ id: 32, headSha: nextTip });
    expect(
      await probe({
        ...makeProvider({ tipSha: nextTip, runs: [nextRun] }),
        listTipRuns: async () => ({ runs: [nextRun], complete: false }),
      }),
    ).toMatchObject({ action: 'waiting', lastGreenSha: baseline });
    const previous = 'ffffffffffffffffffffffffffffffffffffffff';
    const failingTip = 'abababababababababababababababababababab';
    const tipFailing = Array.from({ length: 39 }, (_, i) =>
      ciRun({ id: 500 + i, headSha: failingTip, conclusion: 'failure' }),
    );
    const docsGreen = ciRun({ id: 600, name: 'Docs', headSha: previous });
    const previousRun = ciRun({ id: 602, headSha: previous });
    const previousRuns = [
      docsGreen,
      ciRun({ id: 601, name: 'CI', headSha: previous, conclusion: 'failure' }),
    ];
    const truncatedProvider: CiGuardProvider = {
      ...makeProvider({
        tipSha: failingTip,
        runs: [...tipFailing, docsGreen],
        jobs: [ciJob({ id: 5000 })],
        log: 'unit\tFAIL src/math.test.ts > adds',
      }),
      listTipRuns: async ({ headSha }) =>
        headSha === failingTip
          ? { runs: tipFailing, complete: true }
          : { runs: previousRuns, complete: true },
    };
    expect(await probe(truncatedProvider)).toMatchObject({
      action: 'fix',
      lastGreenSha: baseline,
    });
    expect(
      await probe(
        makeProvider({
          tipSha: previous,
          runs: [previousRun, docsGreen],
        }),
      ),
    ).toMatchObject({ action: 'healthy', lastGreenSha: previous });
    expect(await probe(truncatedProvider)).toMatchObject({
      action: 'fix',
      lastGreenSha: null,
    });
    await probe(
      makeProvider({
        tipSha: failingTip,
        runs: [ciRun({ id: 700, headSha: failingTip })],
      }),
    );
    expect(await probe(truncatedProvider)).toMatchObject({
      action: 'fix',
      lastGreenSha: null,
    });
  });
  it('clears a cached green baseline when branch history shows its rerun failed', async () => {
    const base = 'a'.repeat(24);
    const tip = 'b'.repeat(24);
    const green = ciRun({ id: 1, headSha: base });
    const failed = ciRun({ id: 2, headSha: base, conclusion: 'failure' });
    failed.runAttempt = 2;
    const tipRuns = Array.from({ length: 39 }, (_, i) =>
      ciRun({ id: 10 + i, headSha: tip, conclusion: 'failure' }),
    );
    const failing = {
      tipSha: tip,
      runs: [...tipRuns, failed],
      jobs: [ciJob({ id: 5000 })],
      log: 'unit\tFAIL src/math.test.ts > adds',
    };
    const listing =
      (runs: CiWorkflowRun[], complete: boolean) =>
      async ({ headSha }: { headSha: string }) =>
        headSha === tip
          ? { runs: tipRuns, complete: true }
          : { runs, complete };
    const withListing = (runs: CiWorkflowRun[], complete: boolean) => ({
      ...makeProvider(failing),
      listTipRuns: listing(runs, complete),
    });
    await probe(makeProvider({ tipSha: base, runs: [green] }));
    const missing = await probe(makeProvider(failing));
    expect(missing).toMatchObject({ action: 'fix', lastGreenSha: null });
    await probe(makeProvider({ tipSha: base, runs: [green] }));
    const kept = await probe(withListing([], false));
    expect(kept).toMatchObject({ action: 'fix', lastGreenSha: base });
    const dropped = await probe(withListing([failed], true));
    expect(dropped).toMatchObject({ action: 'fix', lastGreenSha: null });
  });
  it('refuses runCiLog when the run id is absent and records runRerunCi idempotently', async () => {
    await expect(ciLog(999, makeProvider({ runs: [] }))).rejects.toMatchObject({
      code: 'no_failed_job',
    });
    let reruns = 0;
    const tip = '111111111111111111111111';
    const rerunProvider = makeProvider({
      tipSha: tip,
      runs: [ciRun({ id: 55, headSha: tip, conclusion: 'failure' })],
      jobs: [ciJob({ id: 551 })],
      log: 'runner\tThe runner has received a shutdown signal',
      rerunFn: async () => void (reruns += 1),
    });
    expect(await ciRerun(55, rerunProvider)).toEqual({
      rerun: true,
      runId: 55,
      branch: 'main',
    });
    expect(
      (readCiState(autofixCiPaths(repoDir, 'main').statePath) as AutofixCiState)
        .rerunRunIds,
    ).toEqual([55]);
    await expect(ciRerun(55, rerunProvider)).rejects.toBeInstanceOf(
      AutofixCiRefusal,
    );
    expect(reruns).toBe(1);
    const logged = await ciLog(
      56,
      makeProvider({
        tipSha: tip,
        runs: [ciRun({ id: 56, headSha: tip, conclusion: 'failure' })],
        jobs: [ciJob({ id: 561 })],
        log: 'unit\tFAIL src/math.test.ts > adds',
      }),
    );
    expect(logged.jobs).toBe(1);
    expect(logged.sig12).toHaveLength(12);
    expect(readFileSync(logged.logPath, 'utf8')).toContain(
      'FAIL src/math.test.ts',
    );
  });
  it('honors pollIntervalMinutes and quiet gate output contract', async () => {
    expect([
      shouldEmitProbeOutput(true, false),
      shouldEmitProbeOutput(true, true),
      shouldEmitProbeOutput(false, false),
    ]).toEqual([false, true, true]);
    const tip = '111111111111111111111111';
    const provider = makeProvider({
      tipSha: tip,
      runs: [ciRun({ id: 10, headSha: tip })],
    });
    setCiGuardSettings(repoDir, { enabled: true, pollIntervalMinutes: 60 });
    expect((await probe(provider, { respectPollInterval: true })).action).toBe(
      'healthy',
    );
    expect(await probe(provider, { respectPollInterval: true })).toMatchObject({
      action: 'waiting',
      actionable: false,
      reason: expect.stringContaining('pollIntervalMinutes'),
    });
    expect([
      (await probe(provider)).action,
      (await probe(provider, { respectPollInterval: true, force: true }))
        .action,
    ]).toEqual(['healthy', 'healthy']);
  });
});
