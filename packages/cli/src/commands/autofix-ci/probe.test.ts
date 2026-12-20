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
  for (const [key, value] of [
    ['core.hooksPath', '/dev/null'],
    ['user.email', 'test@example.com'],
    ['user.name', 'Test User'],
  ]) {
    git('config', key, value);
  }
  git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  mkdirSync(join(dir, '.qwen'), { recursive: true });
  writeFileSync(
    join(dir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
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

  it('returns healthy when all tip workflows succeeded and no stale draft PR exists', async () => {
    const tip = '111111111111111111111111';
    const res = await probe(
      makeProvider({ tipSha: tip, runs: [ciRun({ id: 10, headSha: tip })] }),
    );
    expect(res).toMatchObject({
      action: 'healthy',
      actionable: false,
      lastGreenSha: tip,
    });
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
        { cwd: linkedDir, branch: 'release' },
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

  it('returns reconcile when tip is green and an autofix-ci draft PR is still open', async () => {
    const tip = '222222222222222222222222';
    const marker = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'deadbeef1234',
      runId: 12,
    });
    const res = await probe(
      makeProvider({
        tipSha: tip,
        runs: [ciRun({ id: 12, headSha: tip })],
        openPrs: [openPr(42, { body: `body\n${marker}` })],
      }),
    );
    expect(res).toMatchObject({ action: 'reconcile', actionable: true });
    expect(res.staleDraftPrs?.map((p) => p.number)).toEqual([42]);
  });

  it('returns waiting while another watched workflow on tip is still in progress', async () => {
    const tip = '333333333333333333333333';
    const res = await probe(
      makeProvider({
        tipSha: tip,
        runs: [
          ciRun({ id: 20, headSha: tip, name: 'Lint' }),
          ciRun({
            id: 21,
            headSha: tip,
            name: 'Unit Tests',
            status: 'in_progress',
            conclusion: null,
          }),
        ],
      }),
    );
    expect(res).toMatchObject({ action: 'waiting', actionable: false });
  });

  it('suppresses older commit failures once branch tip has moved on', async () => {
    const res = await probe(
      makeProvider({
        tipSha: '444444444444444444444444',
        runs: [
          ciRun({
            id: 30,
            headSha: '333333333333333333333333',
            conclusion: 'failure',
          }),
        ],
      }),
    );
    expect(res).toMatchObject({ action: 'superseded', actionable: false });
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

    expect(
      await probe(
        failingProvider([
          openPr(77, {
            headRefName: `autofix-ci/main-${sig12.slice(0, 8)}-6666666`,
            body: formatAutofixCiMarker({ branch: 'main', sig12, runId: 50 }),
          }),
        ]),
      ),
    ).toMatchObject({
      action: 'deduped_remote_pr',
      actionable: false,
      existingPr: { number: 77 },
    });

    expect(
      await probe(
        failingProvider([
          openPr(88, {
            headRefName: 'autofix-ci/main-00000000-6666666',
            body: formatAutofixCiMarker({
              branch: 'main',
              sig12: '000000000000',
              runId: 49,
            }),
          }),
        ]),
      ),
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
        ciJob({
          id: runId * 10,
          name: runId === 601 ? 'eslint' : 'vitest',
          htmlUrl: `https://github.com/acme/demo/actions/runs/${runId}/job/${runId * 10}`,
          steps: [
            {
              name: runId === 601 ? 'lint' : 'test',
              status: 'completed',
              conclusion: 'failure',
              number: 1,
            },
          ],
        }),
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
          headRefOid: 'aaa',
          body: formatAutofixCiMarker({
            branch: 'main',
            sig12: lintSig,
            runId: 601,
          }),
        }),
      ],
    });
    expect(nextProbe.action).toBe('fix');
    expect(nextProbe.actionable).toBe(true);
    expect(nextProbe.failure?.workflowName).toBe('Unit');
  });

  it('skips remediation when ciGuard.enabled is false without network or locks', async () => {
    const getBranchTipSha = vi.fn(async () => '111111111111111111111111');
    const getDefaultBranch = vi.fn(async () => 'main');
    const provider: CiGuardProvider = {
      ...makeProvider(),
      getBranchTipSha,
      getDefaultBranch,
    };
    setCiGuardSettings(repoDir, { enabled: false });
    const res = await runProbe({ cwd: repoDir, repo: 'acme/demo', provider });
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
    expect(res.reason).toContain('disabled');
    expect(getBranchTipSha).not.toHaveBeenCalled();
    expect(getDefaultBranch).not.toHaveBeenCalled();
  });

  it('ignores untrusted external PRs and 0-job failed runs so real failures are not starved', async () => {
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
    const res = await probe(provider);
    expect(res.action).toBe('fix');
    expect(res.failure?.workflowName).toBe('Unit');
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
  });

  it('shows rerun_infra actionable when applyRerun is false', async () => {
    const tip = '111111111111111111111111';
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

  it('keeps gate output quiet unless actionable', () => {
    expect(shouldEmitProbeOutput(true, false)).toBe(false);
    expect(shouldEmitProbeOutput(true, true)).toBe(true);
    expect(shouldEmitProbeOutput(false, false)).toBe(true);
  });

  it('honors pollIntervalMinutes for scheduled (respectPollInterval) probes unless forced', async () => {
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
    expect((await probe(provider)).action).toBe('healthy');
    expect(
      (await probe(provider, { respectPollInterval: true, force: true }))
        .action,
    ).toBe('healthy');
  });
});
