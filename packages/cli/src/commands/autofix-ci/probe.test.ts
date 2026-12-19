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
import type { CiGuardProvider } from './provider.js';
import {
  runCiLog,
  runProbe,
  runRerunCi,
  shouldEmitProbeOutput,
} from './probe.js';
import { AutofixCiRefusal } from './refusal.js';
import { formatAutofixCiMarker } from './signature.js';
import { autofixCiPaths, readCiState, writeCiState } from './state.js';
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
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'],
    { cwd: dir },
  );
  mkdirSync(join(dir, '.qwen'), { recursive: true });
  writeFileSync(
    join(dir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeProvider(overrides: {
  tipSha?: string;
  runs?: CiWorkflowRun[];
  jobs?: CiRunJob[];
  log?: string;
  openPrs?: CiOpenPr[];
  rerunFn?: () => Promise<void>;
}): CiGuardProvider {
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

describe('autofix-ci probe funnel', () => {
  let repoDir: string;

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
      runs: [
        {
          id: 10,
          name: 'CI',
          headSha: '111111111111111111111111',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/10',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('healthy');
    expect(res.actionable).toBe(false);
    expect(res.lastGreenSha).toBe('111111111111111111111111');
  });

  it('returns reconcile when tip is green and an autofix-ci draft PR is still open', async () => {
    const marker = formatAutofixCiMarker({
      branch: 'main',
      sig12: 'deadbeef1234',
      runId: 9,
    });
    const provider = makeProvider({
      tipSha: '222222222222222222222222',
      runs: [
        {
          id: 12,
          name: 'CI',
          headSha: '222222222222222222222222',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/12',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:05:00Z',
        },
      ],
      openPrs: [
        {
          number: 42,
          title: 'fix(ci): restore main CI',
          url: 'https://github.com/acme/demo/pull/42',
          isDraft: true,
          headRefName: 'autofix-ci/main-deadbeef-1111111',
          baseRefName: 'main',
          headRefOid: 'abc',
          body: `body\n${marker}`,
        },
      ],
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('reconcile');
    expect(res.actionable).toBe(true);
    expect(res.staleDraftPrs).toHaveLength(1);
    expect(res.staleDraftPrs?.[0]?.number).toBe(42);
  });

  it('returns waiting while another watched workflow on tip is still in progress', async () => {
    const provider = makeProvider({
      tipSha: '333333333333333333333333',
      runs: [
        {
          id: 20,
          name: 'Lint',
          headSha: '333333333333333333333333',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/20',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:02:00Z',
        },
        {
          id: 21,
          name: 'Unit Tests',
          headSha: '333333333333333333333333',
          headBranch: 'main',
          event: 'push',
          status: 'in_progress',
          conclusion: null,
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/21',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:03:00Z',
        },
      ],
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
  });

  it('suppresses older commit failures once branch tip has moved on', async () => {
    const provider = makeProvider({
      tipSha: '444444444444444444444444',
      runs: [
        {
          id: 30,
          name: 'CI',
          headSha: '333333333333333333333333',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/30',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('superseded');
    expect(res.actionable).toBe(false);
  });

  it('classifies attempt-1 infrastructure failures as rerun_infra and executes rerun when --apply-rerun is set', async () => {
    const rerunSpy = vi.fn(async () => undefined);
    const provider = makeProvider({
      tipSha: '555555555555555555555555',
      runs: [
        {
          id: 40,
          name: 'CI',
          headSha: '555555555555555555555555',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/40',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:02:00Z',
        },
      ],
      jobs: [
        {
          id: 401,
          name: 'Build',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://github.com/acme/demo/actions/runs/40/job/401',
          steps: [
            {
              name: 'Checkout',
              status: 'completed',
              conclusion: 'failure',
              number: 1,
            },
          ],
        },
      ],
      log: 'Build\tfatal: RPC failed; curl 56 Connection reset by peer',
      rerunFn: rerunSpy,
    });

    const first = await runProbe({
      cwd: repoDir,
      branch: 'main',
      applyRerun: true,
      provider,
    });
    expect(first.action).toBe('rerun_infra');
    expect(first.rerunApplied).toBe(true);
    expect(first.actionable).toBe(false);
    expect(rerunSpy).toHaveBeenCalledTimes(1);

    // Same run failing again after already being re-run must escalate to `fix`, not loop reruns.
    const second = await runProbe({
      cwd: repoDir,
      branch: 'main',
      applyRerun: true,
      provider,
    });
    expect(second.action).toBe('fix');
    expect(second.actionable).toBe(true);
    expect(rerunSpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates against remote open autofix-ci PR matching signature and enforces maxOpenFixPrs', async () => {
    const failingRun: CiWorkflowRun = {
      id: 50,
      name: 'CI',
      headSha: '666666666666666666666666',
      headBranch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'failure',
      runAttempt: 1,
      htmlUrl: 'https://github.com/acme/demo/actions/runs/50',
      createdAt: '2026-12-19T04:00:00Z',
      updatedAt: '2026-12-19T04:05:00Z',
    };
    const failingJobs: CiRunJob[] = [
      {
        id: 501,
        name: 'Unit',
        status: 'completed',
        conclusion: 'failure',
        htmlUrl: 'https://github.com/acme/demo/actions/runs/50/job/501',
        steps: [
          {
            name: 'vitest',
            status: 'completed',
            conclusion: 'failure',
            number: 2,
          },
        ],
      },
    ];
    const log = 'Unit\tFAIL src/calc.test.ts > adds two numbers';

    // First probe with no open PRs -> actionable `fix` and reveals exact sig12.
    const actionable = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: makeProvider({
        tipSha: failingRun.headSha,
        runs: [failingRun],
        jobs: failingJobs,
        log,
      }),
    });
    expect(actionable.action).toBe('fix');
    expect(actionable.actionable).toBe(true);
    const sig12 = actionable.failure!.sig12;

    // Second probe with matching remote open PR -> deduped_remote_pr.
    const dupRes = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: makeProvider({
        tipSha: failingRun.headSha,
        runs: [failingRun],
        jobs: failingJobs,
        log,
        openPrs: [
          {
            number: 77,
            title: 'fix(ci): restore main CI',
            url: 'https://github.com/acme/demo/pull/77',
            isDraft: true,
            headRefName: `autofix-ci/main-${sig12.slice(0, 8)}-6666666`,
            baseRefName: 'main',
            headRefOid: 'fff',
            body: formatAutofixCiMarker({ branch: 'main', sig12, runId: 50 }),
          },
        ],
      }),
    });
    expect(dupRes.action).toBe('deduped_remote_pr');
    expect(dupRes.actionable).toBe(false);
    expect(dupRes.existingPr?.number).toBe(77);

    // Third probe with a DIFFERENT open autofix-ci PR hitting maxOpenFixPrs=1 -> deduped_max_open_prs.
    const capRes = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: makeProvider({
        tipSha: failingRun.headSha,
        runs: [failingRun],
        jobs: failingJobs,
        log,
        openPrs: [
          {
            number: 88,
            title: 'fix(ci): other failure',
            url: 'https://github.com/acme/demo/pull/88',
            isDraft: true,
            headRefName: 'autofix-ci/main-00000000-6666666',
            baseRefName: 'main',
            headRefOid: 'eee',
            body: formatAutofixCiMarker({
              branch: 'main',
              sig12: '000000000000',
              runId: 49,
            }),
          },
        ],
      }),
    });
    expect(capRes.action).toBe('deduped_max_open_prs');
    expect(capRes.actionable).toBe(false);
  });

  it('rejects flag-like or invalid branch names before invoking provider', async () => {
    await expect(
      runProbe({
        cwd: repoDir,
        branch: '--upload-pack=evil',
        provider: makeProvider({}),
      }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(
      runProbe({
        cwd: repoDir,
        branch: 'main..other',
        provider: makeProvider({}),
      }),
    ).rejects.toThrow(/Invalid git branch name/);
  });

  it('does not starve a second failing workflow on tipSha when the newest failed workflow is already deduped', async () => {
    const tipSha = '777777777777777777777777';
    const runs: CiWorkflowRun[] = [
      {
        id: 601,
        name: 'Lint',
        headSha: tipSha,
        headBranch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        runAttempt: 1,
        htmlUrl: 'https://github.com/acme/demo/actions/runs/601',
        createdAt: '2026-12-19T05:05:00Z',
        updatedAt: '2026-12-19T05:06:00Z',
      },
      {
        id: 600,
        name: 'Unit',
        headSha: tipSha,
        headBranch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        runAttempt: 1,
        htmlUrl: 'https://github.com/acme/demo/actions/runs/600',
        createdAt: '2026-12-19T05:00:00Z',
        updatedAt: '2026-12-19T05:04:00Z',
      },
    ];
    const provider: CiGuardProvider = {
      ...makeProvider({ tipSha, runs }),
      listRunJobs: async ({ runId }) => [
        {
          id: runId * 10,
          name: runId === 601 ? 'eslint' : 'vitest',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: `https://github.com/acme/demo/actions/runs/${runId}/job/${runId * 10}`,
          steps: [
            {
              name: runId === 601 ? 'lint' : 'test',
              status: 'completed',
              conclusion: 'failure',
              number: 1,
            },
          ],
        },
      ],
      fetchJobLog: async ({ jobId }) =>
        jobId === 6010
          ? 'eslint\tFAIL src/lint.test.ts > lint rule'
          : 'vitest\tFAIL src/unit.test.ts > math',
    };

    // Discover Lint signature first.
    const lintProbe = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
    });
    expect(lintProbe.failure?.workflowName).toBe('Lint');
    const lintSig = lintProbe.failure!.sig12;

    // Now Lint already has an open PR, while maxOpenFixPrs=2 -> Unit must NOT be masked.
    setCiGuardSettings(repoDir, { enabled: true, maxOpenFixPrs: 2 });
    const nextProbe = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: {
        ...provider,
        listOpenPrs: async () => [
          {
            number: 99,
            title: 'fix(ci): lint',
            url: 'https://github.com/acme/demo/pull/99',
            isDraft: true,
            headRefName: `autofix-ci/main-${lintSig.slice(0, 8)}-7777777`,
            baseRefName: 'main',
            headRefOid: 'aaa',
            body: formatAutofixCiMarker({
              branch: 'main',
              sig12: lintSig,
              runId: 601,
            }),
          },
        ],
      },
    });
    expect(nextProbe.action).toBe('fix');
    expect(nextProbe.actionable).toBe(true);
    expect(nextProbe.failure?.workflowName).toBe('Unit');
  });

  it('skips remediation when ciGuard.enabled is false', async () => {
    const getBranchTipSha = vi.fn(async () => '111111111111111111111111');
    const provider: CiGuardProvider = {
      ...makeProvider({}),
      getBranchTipSha,
    };
    setCiGuardSettings(repoDir, { enabled: false });
    const res = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
    });
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
    expect(res.reason).toContain('disabled');
    expect(getBranchTipSha).not.toHaveBeenCalled();
  });

  it('treats a tip with a cancelled workflow alongside green ones as waiting, not healthy', async () => {
    const provider = makeProvider({
      tipSha: '111111111111111111111111',
      runs: [
        {
          id: 10,
          name: 'CI',
          headSha: '111111111111111111111111',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/10',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
        {
          id: 11,
          name: 'Lint',
          headSha: '111111111111111111111111',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'cancelled',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/11',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('waiting');
    expect(res.actionable).toBe(false);
    expect(res.reason).toContain('cancelled');
  });

  it('reports the newest green run per workflow as lastGreenSha', async () => {
    const olderGreen = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const newerGreen = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const tip = 'cccccccccccccccccccccccc';
    const provider = makeProvider({
      tipSha: tip,
      runs: [
        {
          id: 30,
          name: 'CI',
          headSha: tip,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/30',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:05:00Z',
        },
        {
          id: 20,
          name: 'CI',
          headSha: newerGreen,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/20',
          createdAt: '2026-12-19T02:00:00Z',
          updatedAt: '2026-12-19T02:05:00Z',
        },
        {
          id: 10,
          name: 'CI',
          headSha: olderGreen,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/10',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
      jobs: [
        {
          id: 301,
          name: 'unit',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://github.com/acme/demo/actions/runs/30/job/301',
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
      log: 'unit\tFAIL src/math.test.ts > adds',
    });
    const res = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(res.action).toBe('fix');
    expect(res.lastGreenSha).toBe(newerGreen);
  });

  it('shows rerun_infra actionable when applyRerun is false, then dedupes cooldown unless forced', async () => {
    const tip = '111111111111111111111111';
    const provider = makeProvider({
      tipSha: tip,
      runs: [
        {
          id: 40,
          name: 'CI',
          headSha: tip,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/40',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:05:00Z',
        },
      ],
      jobs: [
        {
          id: 401,
          name: 'unit',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://x/401',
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
      log: 'unit\tError: No space left on device (ENOSPC)',
    });
    const noApply = await runProbe({ cwd: repoDir, branch: 'main', provider });
    expect(noApply.action).toBe('rerun_infra');
    expect(noApply.actionable).toBe(true);
    expect(noApply.rerunApplied).toBe(false);

    const fixProvider = makeProvider({
      tipSha: tip,
      runs: [
        {
          id: 41,
          name: 'CI',
          headSha: tip,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 2,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/41',
          createdAt: '2026-12-19T04:00:00Z',
          updatedAt: '2026-12-19T04:05:00Z',
        },
      ],
      jobs: [
        {
          id: 411,
          name: 'unit',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://x/411',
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
      log: 'unit\tFAIL src/math.test.ts > adds',
    });
    const first = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: fixProvider,
    });
    expect(first.action).toBe('fix');
    const paths = autofixCiPaths(repoDir, 'main');
    const state = readCiState(paths.statePath)!;
    state.attempts.push({
      sig12: first.failure!.sig12,
      signatureKey: first.failure!.signatureKey,
      headSha: tip,
      runId: 41,
      status: 'prepared',
      at: new Date().toISOString(),
    });
    writeCiState(paths.statePath, state);

    const cooled = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: fixProvider,
    });
    expect(cooled.action).toBe('deduped_cooldown');
    expect(cooled.actionable).toBe(false);

    const forced = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider: fixProvider,
      force: true,
    });
    expect(forced.action).toBe('fix');
    expect(forced.actionable).toBe(true);
  });

  it('refuses runCiLog when the run id is absent and records runRerunCi idempotently', async () => {
    const provider = makeProvider({ runs: [] });
    await expect(
      runCiLog({ cwd: repoDir, branch: 'main', runId: 999, provider }),
    ).rejects.toMatchObject({ code: 'no_failed_job' });

    let reruns = 0;
    const rerunProvider = makeProvider({
      rerunFn: async () => {
        reruns += 1;
      },
    });
    const result = await runRerunCi({
      cwd: repoDir,
      branch: 'main',
      runId: 55,
      provider: rerunProvider,
    });
    expect(result).toEqual({ rerun: true, runId: 55, branch: 'main' });
    expect(reruns).toBe(1);
    const paths = autofixCiPaths(repoDir, 'main');
    const state = readCiState(paths.statePath) as AutofixCiState;
    expect(state.rerunRunIds).toEqual([55]);

    await expect(
      runRerunCi({
        cwd: repoDir,
        branch: 'main',
        runId: 55,
        provider: rerunProvider,
      }),
    ).rejects.toBeInstanceOf(AutofixCiRefusal);
    expect(reruns).toBe(1);

    const tip = '111111111111111111111111';
    const logProvider = makeProvider({
      tipSha: tip,
      runs: [
        {
          id: 56,
          name: 'CI',
          headSha: tip,
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/56',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
      jobs: [
        {
          id: 561,
          name: 'unit',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://x/561',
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
      log: 'unit\tFAIL src/math.test.ts > adds',
    });
    const logged = await runCiLog({
      cwd: repoDir,
      branch: 'main',
      runId: 56,
      provider: logProvider,
    });
    expect(logged.jobs).toBe(1);
    expect(logged.sig12).toHaveLength(12);
    expect(readFileSync(logged.logPath, 'utf8')).toContain(
      'FAIL src/math.test.ts',
    );
  });

  it('emits probe JSON only for non-gate or actionable results', () => {
    expect(shouldEmitProbeOutput(false, false)).toBe(true);
    expect(shouldEmitProbeOutput(undefined, true)).toBe(true);
    expect(shouldEmitProbeOutput(true, true)).toBe(true);
    expect(shouldEmitProbeOutput(true, false)).toBe(false);
  });

  it('honors pollIntervalMinutes for scheduled (respectPollInterval) probes unless forced', async () => {
    const provider = makeProvider({
      tipSha: '111111111111111111111111',
      runs: [
        {
          id: 10,
          name: 'CI',
          headSha: '111111111111111111111111',
          headBranch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/10',
          createdAt: '2026-12-19T01:00:00Z',
          updatedAt: '2026-12-19T01:05:00Z',
        },
      ],
    });
    setCiGuardSettings(repoDir, { enabled: true, pollIntervalMinutes: 60 });

    const first = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
      respectPollInterval: true,
    });
    expect(first.action).toBe('healthy');

    const throttled = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
      respectPollInterval: true,
    });
    expect(throttled.action).toBe('waiting');
    expect(throttled.actionable).toBe(false);
    expect(throttled.reason).toContain('pollIntervalMinutes');

    const manual = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
    });
    expect(manual.action).toBe('healthy');

    const forced = await runProbe({
      cwd: repoDir,
      branch: 'main',
      provider,
      respectPollInterval: true,
      force: true,
    });
    expect(forced.action).toBe('healthy');
  });
});
