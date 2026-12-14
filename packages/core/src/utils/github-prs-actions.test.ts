/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubActionsJobFailure,
  parseGhActionsJobFailure,
  parseGhPrView,
  type GitHubPullRequestActionsFailure,
} from './github-prs.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function mockExec(error: Error | null, stdout: string, stderr: string) {
  mockExecFile.mockImplementation(
    (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      (cb as ExecCallback)(error, stdout, stderr);
      return {} as ReturnType<typeof execFile>;
    },
  );
}

function mockGhSuccess(payload: unknown) {
  mockExec(null, JSON.stringify(payload), '');
}

function mockExecError(
  message: string,
  { code = 1, stderr = '' }: { code?: string | number; stderr?: string },
) {
  const error = Object.assign(new Error(message), {
    code,
    signal: null,
    killed: false,
  });
  mockExec(error, '', stderr);
}

function useTmpDir(prefix: string) {
  const tmp = { dir: '' };
  beforeEach(() => {
    vi.resetAllMocks();
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  });
  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });
  return tmp;
}

describe('singleActionsFailure and fetchGitHubActionsJobFailure', () => {
  const tmp = useTmpDir('github-prs-actions-job-');
  const headSha = 'a'.repeat(40);
  const actionsCheck = (overrides: Record<string, unknown> = {}) => ({
    __typename: 'CheckRun',
    workflowName: 'CI',
    name: 'Unit',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    startedAt: '2026-12-12T08:00:00Z',
    completedAt: '2026-12-12T08:05:00Z',
    detailsUrl: 'https://github.com/Owner/Repo/actions/runs/9001/job/202',
    ...overrides,
  });
  const parseView = (overrides: Record<string, unknown> = {}) =>
    parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/Owner/Repo/pull/42',
        title: 'PR',
        headRefOid: headSha,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        statusCheckRollup: [actionsCheck()],
        ...overrides,
      }),
    );
  const baseCandidate: GitHubPullRequestActionsFailure = {
    headSha,
    host: 'github.com',
    repo: 'Owner/Repo',
    runId: 9001,
    jobId: 202,
    workflowName: 'CI',
    checkName: 'Unit',
    conclusion: 'FAILURE',
  };
  const validJobPayload = (overrides: Record<string, unknown> = {}) => ({
    id: 202,
    run_id: 9001,
    run_attempt: 2,
    head_sha: headSha,
    status: 'completed',
    conclusion: 'failure',
    name: 'Unit',
    workflow_name: 'CI',
    html_url: 'https://github.com/owner/repo/actions/runs/9001/job/202',
    url: 'https://api.github.com/repos/owner/repo/actions/jobs/202',
    run_url: 'https://api.github.com/repos/owner/repo/actions/runs/9001',
    ...overrides,
  });

  it('extracts singleActionsFailure for a single completed same-repo Actions failure', () => {
    const view = parseView({
      url: 'https://www.github.com/Owner/Repo/pull/42',
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          workflowName: 'CI',
          name: 'Lint',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'CI',
          name: 'Build',
          status: 'IN_PROGRESS',
          conclusion: null,
        },
        actionsCheck({
          startedAt: '2026-12-12T07:50:00Z',
          completedAt: '2026-12-12T07:55:00Z',
          detailsUrl: 'https://github.com/owner/repo/actions/runs/9001/job/101',
        }),
        actionsCheck({
          conclusion: 'TIMED_OUT',
          detailsUrl:
            'https://github.com/owner/repo/actions/runs/9001/job/202?check_suite_focus=true',
        }),
      ],
    });
    expect(view.singleActionsFailure).toEqual({
      ...baseCandidate,
      conclusion: 'TIMED_OUT',
    });

    const gheView = parseView({
      url: 'https://127.0.0.1:54321/acme/demo/pull/42',
      statusCheckRollup: [
        actionsCheck({
          detailsUrl:
            'https://127.0.0.1:54321/acme/demo/actions/runs/9001/job/202',
        }),
      ],
    });
    expect(gheView.singleActionsFailure).toEqual({
      ...baseCandidate,
      host: '127.0.0.1:54321',
      repo: 'acme/demo',
    });
  });

  it.each([
    [
      'two failing Actions checks',
      {
        statusCheckRollup: [
          actionsCheck(),
          actionsCheck({
            name: 'Lint',
            detailsUrl:
              'https://github.com/Owner/Repo/actions/runs/9001/job/203',
          }),
        ],
      },
    ],
    [
      'Actions failure plus StatusContext failure',
      {
        statusCheckRollup: [
          actionsCheck(),
          { __typename: 'StatusContext', context: 'codecov', state: 'FAILURE' },
        ],
      },
    ],
    [
      'Actions failure plus nameless failure',
      {
        statusCheckRollup: [
          actionsCheck(),
          { __typename: 'CheckRun', name: '', conclusion: 'FAILURE' },
        ],
      },
    ],
    [
      'single StatusContext failure',
      {
        statusCheckRollup: [
          { __typename: 'StatusContext', context: 'travis', state: 'FAILURE' },
        ],
      },
    ],
    [
      'missing workflowName (third-party check app forging Actions URL)',
      { statusCheckRollup: [actionsCheck({ workflowName: '' })] },
    ],
    [
      'missing __typename',
      { statusCheckRollup: [actionsCheck({ __typename: undefined })] },
    ],
    [
      'non-COMPLETED status',
      { statusCheckRollup: [actionsCheck({ status: 'IN_PROGRESS' })] },
    ],
    [
      'cross-repo detailsUrl',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl:
              'https://github.com/other/repo/actions/runs/9001/job/202',
          }),
        ],
      },
    ],
    [
      'cross-host detailsUrl',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl:
              'https://evil.example/Owner/Repo/actions/runs/9001/job/202',
          }),
        ],
      },
    ],
    [
      'protocol mismatch on detailsUrl',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl:
              'http://github.com/Owner/Repo/actions/runs/9001/job/202',
          }),
        ],
      },
    ],
    [
      'userinfo in detailsUrl',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl:
              'https://u:p@github.com/Owner/Repo/actions/runs/9001/job/202',
          }),
        ],
      },
    ],
    [
      'detailsUrl without job id',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl: 'https://github.com/Owner/Repo/actions/runs/9001',
          }),
        ],
      },
    ],
    [
      'unsafe integer job id',
      {
        statusCheckRollup: [
          actionsCheck({
            detailsUrl:
              'https://github.com/Owner/Repo/actions/runs/9001/job/99999999999999999999',
          }),
        ],
      },
    ],
    ['non-40-hex headRefOid', { headRefOid: 'abc123' }],
    [
      'malformed dropped rollup entry present',
      { statusCheckRollup: [actionsCheck(), null] },
    ],
  ])('omits singleActionsFailure when ambiguous: %s', (_label, overrides) => {
    expect(parseView(overrides).singleActionsFailure).toBeUndefined();
  });

  it('cross-verifies the Actions job REST payload and returns the real runAttempt', () => {
    expect(
      parseGhActionsJobFailure(
        JSON.stringify(validJobPayload()),
        baseCandidate,
      ),
    ).toEqual({
      kind: 'ok',
      failure: {
        headSha,
        runId: 9001,
        runAttempt: 2,
        workflowName: 'CI',
        checkName: 'Unit',
      },
    });

    // Supports GHES /api/v3 and data-residency api.<tenant>.ghe.com endpoints.
    const gheCandidate: GitHubPullRequestActionsFailure = {
      ...baseCandidate,
      host: 'tenant.ghe.com',
    };
    expect(
      parseGhActionsJobFailure(
        JSON.stringify(
          validJobPayload({
            html_url:
              'https://tenant.ghe.com/Owner/Repo/actions/runs/9001/job/202',
            url: 'https://api.tenant.ghe.com/repos/Owner/Repo/actions/jobs/202',
            run_url:
              'https://api.tenant.ghe.com/repos/Owner/Repo/actions/runs/9001',
          }),
        ),
        gheCandidate,
      ),
    ).toMatchObject({ kind: 'ok', failure: { runAttempt: 2 } });

    const portCandidate: GitHubPullRequestActionsFailure = {
      ...baseCandidate,
      host: '127.0.0.1:54321',
    };
    expect(
      parseGhActionsJobFailure(
        JSON.stringify(
          validJobPayload({
            html_url:
              'https://127.0.0.1:54321/Owner/Repo/actions/runs/9001/job/202',
            url: 'http://127.0.0.1:54321/api/v3/repos/Owner/Repo/actions/jobs/202',
            run_url:
              'http://127.0.0.1:54321/repos/Owner/Repo/actions/runs/9001',
          }),
        ),
        portCandidate,
      ),
    ).toMatchObject({ kind: 'ok', failure: { runAttempt: 2 } });

    // Self-hosted GHES does not get an implicit `api.<host>` alias.
    const selfHostedCandidate: GitHubPullRequestActionsFailure = {
      ...baseCandidate,
      host: 'ghe.corp.example',
    };
    expect(
      parseGhActionsJobFailure(
        JSON.stringify(
          validJobPayload({
            html_url:
              'https://ghe.corp.example/Owner/Repo/actions/runs/9001/job/202',
            url: 'https://api.ghe.corp.example/repos/Owner/Repo/actions/jobs/202',
            run_url:
              'https://ghe.corp.example/api/v3/repos/Owner/Repo/actions/runs/9001',
          }),
        ),
        selfHostedCandidate,
      ).kind,
    ).toBe('ambiguous');
  });

  it.each([
    ['missing run_attempt', { run_attempt: undefined }],
    ['zero run_attempt', { run_attempt: 0 }],
    ['fractional run_attempt', { run_attempt: 1.5 }],
    ['string run_attempt', { run_attempt: '2' }],
    ['mismatched job id', { id: 999 }],
    ['mismatched run_id', { run_id: 9999 }],
    ['mismatched head_sha', { head_sha: 'b'.repeat(40) }],
    ['in_progress status', { status: 'in_progress' }],
    ['non-failing conclusion', { conclusion: 'success' }],
    ['different failing conclusion', { conclusion: 'timed_out' }],
    ['mismatched check name', { name: 'Other' }],
    ['missing workflow_name', { workflow_name: null }],
    ['mismatched workflow_name', { workflow_name: 'Nightly' }],
    ['missing html_url', { html_url: null }],
    [
      'redirected repo in html_url',
      {
        html_url: 'https://github.com/other/repo/actions/runs/9001/job/202',
      },
    ],
    [
      'different host in html_url',
      {
        html_url: 'https://ghe.example/Owner/Repo/actions/runs/9001/job/202',
      },
    ],
    [
      'mismatched repo in url',
      {
        url: 'https://api.github.com/repos/other/repo/actions/jobs/202',
      },
    ],
    [
      'mismatched host in url',
      {
        url: 'https://evil.example/repos/Owner/Repo/actions/jobs/202',
      },
    ],
    [
      'mismatched run_id in run_url',
      {
        run_url: 'https://api.github.com/repos/Owner/Repo/actions/runs/9002',
      },
    ],
  ])(
    'rejects ambiguous Actions job payload when %s',
    (_label, payloadOverrides) => {
      const result = parseGhActionsJobFailure(
        JSON.stringify(validJobPayload(payloadOverrides)),
        baseCandidate,
      );
      expect(result.kind).toBe('ambiguous');
    },
  );

  it('rejects non-object JSON and invalid candidates in parseGhActionsJobFailure', () => {
    expect(parseGhActionsJobFailure('not json', baseCandidate).kind).toBe(
      'ambiguous',
    );
    expect(parseGhActionsJobFailure('[]', baseCandidate).kind).toBe(
      'ambiguous',
    );
    expect(
      parseGhActionsJobFailure(JSON.stringify(validJobPayload()), {
        ...baseCandidate,
        repo: '../evil',
      }).kind,
    ).toBe('ambiguous');
  });

  it('calls gh api with --hostname for bare hosts and GH_HOST for port-bearing hosts', async () => {
    mockGhSuccess(validJobPayload());
    const bare = await fetchGitHubActionsJobFailure(baseCandidate, tmp.dir);
    expect(bare).toEqual({
      kind: 'ok',
      failure: {
        headSha,
        runId: 9001,
        runAttempt: 2,
        workflowName: 'CI',
        checkName: 'Unit',
      },
    });
    expect(mockExecFile.mock.calls[0]?.[1]).toEqual([
      'api',
      '--hostname',
      'github.com',
      'repos/Owner/Repo/actions/jobs/202',
    ]);

    mockGhSuccess(
      validJobPayload({
        html_url:
          'https://127.0.0.1:54321/Owner/Repo/actions/runs/9001/job/202',
        url: 'http://127.0.0.1:54321/repos/Owner/Repo/actions/jobs/202',
        run_url: 'http://127.0.0.1:54321/repos/Owner/Repo/actions/runs/9001',
      }),
    );
    const withPort = await fetchGitHubActionsJobFailure(
      { ...baseCandidate, host: '127.0.0.1:54321' },
      tmp.dir,
    );
    expect(withPort).toMatchObject({ kind: 'ok', failure: { runAttempt: 2 } });
    const portArgs = mockExecFile.mock.calls[1]?.[1] as string[];
    const portOpts = mockExecFile.mock.calls[1]?.[2] as {
      env?: Record<string, string | undefined>;
    };
    expect(portArgs).toEqual(['api', 'repos/Owner/Repo/actions/jobs/202']);
    expect(portOpts.env?.['GH_HOST']).toBe('127.0.0.1:54321');
    expect(portOpts.env?.['PATH']).toBe(process.env['PATH']);

    const callsBeforeAbort = mockExecFile.mock.calls.length;
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await fetchGitHubActionsJobFailure(
      baseCandidate,
      tmp.dir,
      undefined,
      { signal: aborted.signal },
    );
    expect(cancelled.kind).toBe('failed');
    expect(mockExecFile.mock.calls.length).toBe(callsBeforeAbort);
  });

  it('fails closed without spawning gh for invalid candidates or missing cwd, and maps gh errors', async () => {
    expect(
      (
        await fetchGitHubActionsJobFailure(
          { ...baseCandidate, repo: '../escape' },
          tmp.dir,
        )
      ).kind,
    ).toBe('ambiguous');
    expect(
      (
        await fetchGitHubActionsJobFailure(
          { ...baseCandidate, host: '-flag' },
          tmp.dir,
        )
      ).kind,
    ).toBe('ambiguous');
    expect(
      (
        await fetchGitHubActionsJobFailure(
          baseCandidate,
          path.join(tmp.dir, 'missing'),
        )
      ).kind,
    ).toBe('failed');
    expect(mockExecFile).not.toHaveBeenCalled();

    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    expect(
      (await fetchGitHubActionsJobFailure(baseCandidate, tmp.dir)).kind,
    ).toBe('cli_unavailable');

    mockExecError('HTTP 429', { stderr: 'HTTP 429 Too Many Requests' });
    const rateLimited = await fetchGitHubActionsJobFailure(
      baseCandidate,
      tmp.dir,
    );
    expect(rateLimited.kind).toBe('failed');
    if (rateLimited.kind === 'failed') {
      expect(rateLimited.message).toContain('429');
    }
  });
});
