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
    const provider = makeProvider({
      tipSha: '111111111111111111111111',
      runs: [ciRun({ id: 10, headSha: '111111111111111111111111' })],
    });
    const res = await probe(provider);
    expect(res.action).toBe('healthy');
    expect(res.actionable).toBe(false);
    expect(res.lastGreenSha).toBe('111111111111111111111111');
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
      const provider = makeProvider({
        tipSha,
        runs: [ciRun({ id: 77, headSha: tipSha })],
      });
      const res = await probe(provider, { cwd: linkedDir, branch: 'release' });
      expect(res.branch).toBe('release');
      expect(
        readCiState(autofixCiPaths(linkedDir, 'release').statePath),
      ).not.toBeNull();
      expect(
        readCiState(autofixCiPaths(repoDir, 'release').statePath),
      ).toBeNull();
      const status = await runStatus({ cwd: linkedDir, branch: 'release' });
      expect(status.stateExists).toBe(true);
    } finally {
      rmSync(linkedDir, { recursive: true, force: true });
    }
  });

  it('returns reconcile when tip is green and an autofix-ci draft PR is still open', async () => {
    const marker = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'deadbeef1234',
      runId: 12,
    });
    const provider = makeProvider({
      tipSha: '222222222222222222222222',
      runs: [
        ciRun({
          id: 12,
          headSha: '222222222222222222222222',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:05:00Z',
        }),
      ],
      openPrs: [openPr(42, { body: `body\n${marker}` })],
    });
    const res = await probe(provider);
    expect(res.action).toBe('reconcile');
    expect(res.actionable).toBe(true);
    expect(res.staleDraftPrs).toHaveLength(1);
    expect(res.staleDraftPrs?.[0]?.number).toBe(42);
  });

  it('returns waiting while another watched workflow on tip is still in progress', async () => {
    const provider = makeProvider({
      tipSha: '333333333333333333333333',
      runs: [
        ciRun({
          id: 20,
          headSha: '333333333333333333333333',
          name: 'Lint',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:02:00Z',
        }),
        ciRun({
          id: 21,
          headSha: '333333333333333333333333',
          name: 'Unit Tests',
          status: 'in_progress',
          conclusion: null,
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:03:00Z',
        }),
      ],
    });
    const res = await probe(provider);
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
  });

  it('suppresses older commit failures once branch tip has moved on', async () => {
    const provider = makeProvider({
      tipSha: '444444444444444444444444',
      runs: [
        ciRun({
          id: 30,
          headSha: '333333333333333333333333',
          conclusion: 'failure',
        }),
      ],
    });
    const res = await probe(provider);
    expect(res.action).toBe('superseded');
    expect(res.actionable).toBe(false);
  });

  it('classifies attempt-1 infrastructure failures as rerun_infra and executes rerun when --apply-rerun is set', async () => {
    const rerunSpy = vi.fn(async () => undefined);
    const provider = makeProvider({
      tipSha: '555555555555555555555555',
      runs: [
        ciRun({
          id: 40,
          headSha: '555555555555555555555555',
          conclusion: 'failure',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:02:00Z',
        }),
      ],
      jobs: [
        ciJob({
          id: 401,
          name: 'Build',
          htmlUrl: 'https://github.com/acme/demo/actions/runs/40/job/401',
          steps: [
            {
              name: 'Checkout',
              status: 'completed',
              conclusion: 'failure',
              number: 1,
            },
          ],
        }),
      ],
      log: 'Build\tfatal: RPC failed; curl 56 Connection reset by peer',
      rerunFn: rerunSpy,
    });

    const first = await probe(provider, { applyRerun: true });
    expect(first.action).toBe('rerun_infra');
    expect(first.rerunApplied).toBe(true);
    expect(first.actionable).toBe(false);
    expect(rerunSpy).toHaveBeenCalledTimes(1);

    const second = await probe(provider, { applyRerun: true });
    expect(second.action).toBe('fix');
    expect(second.actionable).toBe(true);
    expect(rerunSpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates against remote open autofix-ci PR matching signature and enforces maxOpenFixPrs', async () => {
    const failingRun: CiWorkflowRun = ciRun({
      id: 50,
      headSha: '666666666666666666666666',
      conclusion: 'failure',
      createdAt: '2026-12-19T04:00:00Z',
      updatedAt: '2026-12-19T04:05:00Z',
    });
    const failingJobs: CiRunJob[] = [
      ciJob({
        id: 501,
        name: 'Unit',
        htmlUrl: 'https://github.com/acme/demo/actions/runs/50/job/501',
        steps: [
          {
            name: 'vitest',
            status: 'completed',
            conclusion: 'failure',
            number: 2,
          },
        ],
      }),
    ];
    const log = 'Unit\tFAIL src/calc.test.ts > adds two numbers';
    const failingProvider = (openPrs: CiOpenPr[] = []) =>
      makeProvider({
        tipSha: failingRun.headSha,
        runs: [failingRun],
        jobs: failingJobs,
        log,
        openPrs,
      });

    const actionable = await probe(failingProvider());
    expect(actionable.action).toBe('fix');
    expect(actionable.actionable).toBe(true);
    const sig12 = actionable.failure!.sig12;

    const dupRes = await probe(
      failingProvider([
        openPr(77, {
          headRefName: `autofix-ci/main-${sig12.slice(0, 8)}-6666666`,
          headRefOid: 'fff',
          body: formatAutofixCiMarker({ branch: 'main', sig12, runId: 50 }),
        }),
      ]),
    );
    expect(dupRes.action).toBe('deduped_remote_pr');
    expect(dupRes.actionable).toBe(false);
    expect(dupRes.existingPr?.number).toBe(77);

    const capRes = await probe(
      failingProvider([
        openPr(88, {
          title: 'fix(ci): other failure',
          headRefName: 'autofix-ci/main-00000000-6666666',
          headRefOid: 'eee',
          body: formatAutofixCiMarker({
            branch: 'main',
            sig12: '000000000000',
            runId: 49,
          }),
        }),
      ]),
    );
    expect(capRes.action).toBe('deduped_max_open_prs');
    expect(capRes.actionable).toBe(false);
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

  it('skips remediation when ciGuard.enabled is false', async () => {
    const getBranchTipSha = vi.fn(async () => '111111111111111111111111');
    const provider: CiGuardProvider = {
      ...makeProvider(),
      getBranchTipSha,
    };
    setCiGuardSettings(repoDir, { enabled: false });
    const res = await probe(provider);
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
    expect(res.reason).toContain('disabled');
    expect(getBranchTipSha).not.toHaveBeenCalled();
  });

  it('reports the newest green run per workflow as lastGreenSha', async () => {
    const olderGreen = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const newerGreen = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const tip = 'cccccccccccccccccccccccc';
    const provider = makeProvider({
      tipSha: tip,
      runs: [
        ciRun({
          id: 30,
          headSha: tip,
          conclusion: 'failure',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:05:00Z',
        }),
        ciRun({
          id: 20,
          headSha: newerGreen,
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:05:00Z',
        }),
        ciRun({ id: 10, headSha: olderGreen }),
      ],
      jobs: [
        ciJob({
          id: 301,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/30/job/301',
        }),
      ],
      log: 'unit\tFAIL src/math.test.ts > adds',
    });
    const res = await probe(provider);
    expect(res.action).toBe('fix');
    expect(res.lastGreenSha).toBe(newerGreen);
  });

  it('shows rerun_infra actionable when applyRerun is false', async () => {
    const tip = '111111111111111111111111';
    const provider = makeProvider({
      tipSha: tip,
      runs: [ciRun({ id: 40, headSha: tip, conclusion: 'failure' })],
      jobs: [ciJob({ id: 401 })],
      log: 'unit\tError: No space left on device (ENOSPC)',
    });
    const res = await probe(provider);
    expect(res.action).toBe('rerun_infra');
    expect(res.actionable).toBe(true);
    expect(res.rerunApplied).toBe(false);
  });

  it('refuses runCiLog when the run id is absent and records runRerunCi idempotently', async () => {
    const provider = makeProvider({ runs: [] });
    await expect(ciLog(999, provider)).rejects.toMatchObject({
      code: 'no_failed_job',
    });

    let reruns = 0;
    const rerunProvider = makeProvider({
      rerunFn: async () => {
        reruns += 1;
      },
    });
    const result = await ciRerun(55, rerunProvider);
    expect(result).toEqual({ rerun: true, runId: 55, branch: 'main' });
    expect(reruns).toBe(1);
    const paths = autofixCiPaths(repoDir, 'main');
    const state = readCiState(paths.statePath) as AutofixCiState;
    expect(state.rerunRunIds).toEqual([55]);

    await expect(ciRerun(55, rerunProvider)).rejects.toBeInstanceOf(
      AutofixCiRefusal,
    );
    expect(reruns).toBe(1);

    const tip = '111111111111111111111111';
    const logProvider = makeProvider({
      tipSha: tip,
      runs: [ciRun({ id: 56, headSha: tip, conclusion: 'failure' })],
      jobs: [ciJob({ id: 561, htmlUrl: 'https://x/561' })],
      log: 'unit\tFAIL src/math.test.ts > adds',
    });
    const logged = await ciLog(56, logProvider);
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
    const provider = makeProvider({
      tipSha: '111111111111111111111111',
      runs: [ciRun({ id: 10, headSha: '111111111111111111111111' })],
    });
    setCiGuardSettings(repoDir, { enabled: true, pollIntervalMinutes: 60 });

    const first = await probe(provider, { respectPollInterval: true });
    expect(first.action).toBe('healthy');

    const throttled = await probe(provider, { respectPollInterval: true });
    expect(throttled.action).toBe('waiting');
    expect(throttled.actionable).toBe(false);
    expect(throttled.reason).toContain('pollIntervalMinutes');

    const manual = await probe(provider);
    expect(manual.action).toBe('healthy');

    const forced = await probe(provider, {
      respectPollInterval: true,
      force: true,
    });
    expect(forced.action).toBe('healthy');
  });
});
