/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubActionsCiProvider, type GhExecRunner } from './provider.js';
const BASE = { host: 'github.com', owner: 'acme', repo: 'demo' };
const execGh = vi.fn<GhExecRunner>();
beforeEach(() => {
  vi.clearAllMocks();
});
describe('GitHubActionsCiProvider', () => {
  it('lists run jobs with pagination, per_page=30, and per-call host isolation', async () => {
    execGh.mockImplementation(async (args, opts) => {
      expect(opts.host).toBe('ghe.corp');
      expect(opts.retry).toBe(true);
      expect(args).toContain('--paginate');
      expect(args).toContain(
        'repos/acme/demo/actions/runs/42/jobs?per_page=30',
      );
      return [
        '{"id":1,"name":"unit","status":"completed","conclusion":"failure","html_url":"https://x/1","steps":[{"name":"test","status":"completed","conclusion":"failure","number":1}]}',
        '{"id":2,"name":"lint","status":"completed","conclusion":"success","html_url":"https://x/2","steps":[]}',
      ].join('\n');
    });
    const jobs = await new GitHubActionsCiProvider(execGh).listRunJobs({
      ...BASE,
      host: 'ghe.corp',
      runId: 42,
    });
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ id: 1, name: 'unit' });
    expect(jobs[0]!.steps[0]).toMatchObject({ name: 'test' });
  });
  it('requests job logs with --allow-escape-sequences, strips ANSI, and falls back when unsupported', async () => {
    execGh
      .mockResolvedValueOnce(
        `\u001b[31mFAIL src/a.test.ts\u001b[0m\n${Array.from(
          { length: 40 },
          (_, i) => `line ${i}`,
        ).join('\n')}`,
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('failed'), {
          stderr: 'unknown flag: --allow-escape-sequences',
        }),
      )
      .mockResolvedValueOnce('ok line\n');
    const provider = new GitHubActionsCiProvider(execGh);
    const log = await provider.fetchJobLog({
      ...BASE,
      jobId: 5,
      jobName: 'tests',
      maxLines: Number.NaN,
    });
    expect(execGh.mock.calls[0]?.[0]).toContain('--allow-escape-sequences');
    expect(log).not.toContain('\u001b');
    expect(log).toContain('FAIL src/a.test.ts');
    const fallback = await provider.fetchJobLog({
      ...BASE,
      jobId: 5,
      jobName: 'tests',
      maxLines: 50,
    });
    expect(fallback).toContain('ok line');
    expect(execGh).toHaveBeenLastCalledWith(
      ['api', 'repos/acme/demo/actions/jobs/5/logs'],
      { host: 'github.com', retry: true },
    );
  });
  it('paginates open PRs/tip runs, fetches single runs/PRs, and never retries rerun POST', async () => {
    const mkRun = (id: number, wfId: number, concl: string) => ({
      id,
      workflow_id: wfId,
      path: `.github/workflows/${wfId}.yml`,
      name: 'CI',
      head_sha: 'abcd1234',
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: concl,
      run_attempt: 1,
      html_url: `https://x/${id}`,
      created_at: '2026-12-19T00:00:00Z',
      updated_at: '2026-12-19T00:01:00Z',
    });
    const page = (r: ReturnType<typeof mkRun>) =>
      JSON.stringify({ total_count: 2, workflow_runs: [r] });
    execGh
      .mockResolvedValueOnce(
        '{"number":12,"title":"fix","url":"https://x/12","isDraft":true,"headRefName":"autofix-ci/main-deadbeef-1234567","baseRefName":"main","headRefOid":"abc","body":"","authorLogin":"alice","authorAssociation":"MEMBER"}',
      )
      .mockResolvedValueOnce(JSON.stringify(mkRun(77, 901, 'failure')))
      .mockResolvedValueOnce('alice_corp\n')
      .mockResolvedValueOnce(page(mkRun(1, 10, 'success')))
      .mockResolvedValueOnce(page(mkRun(2, 20, 'failure')))
      .mockResolvedValueOnce(
        '{"number":12,"state":"open","draft":false,"title":"fix","html_url":"https://x/12","head":{"ref":"autofix-ci/main-1","sha":"abc"},"base":{"ref":"main"},"body":"","author_association":"MEMBER","user":{"login":"alice"}}',
      )
      .mockResolvedValueOnce('');
    const provider = new GitHubActionsCiProvider(execGh);
    const tipQuery = { ...BASE, branch: 'main', headSha: 'abcd1234' };
    const prs = await provider.listOpenPrs({ ...BASE, baseBranch: 'main' });
    expect(prs[0]).toMatchObject({
      number: 12,
      authorLogin: 'alice',
      authorAssociation: 'MEMBER',
    });
    expect(execGh.mock.calls[0]?.[0]).toContain('--paginate');
    expect(await provider.getWorkflowRun({ ...BASE, runId: 77 })).toMatchObject(
      { name: 'CI', workflowId: 901 },
    );
    expect(await provider.getAuthenticatedUser({ host: 'github.com' })).toBe(
      'alice_corp',
    );
    const tip = await provider.listTipRuns(tipQuery);
    expect([tip.complete, tip.runs.map((r) => [r.id, r.workflowId])]).toEqual([
      true,
      [
        [1, 10],
        [2, 20],
      ],
    ]);
    expect(
      await provider.getPullRequest({ ...BASE, prNumber: 12 }),
    ).toMatchObject({ number: 12, isDraft: false });
    await provider.rerunFailedJobs({ ...BASE, runId: 77 });
    expect(execGh).toHaveBeenLastCalledWith(
      [
        'api',
        '-X',
        'POST',
        'repos/acme/demo/actions/runs/77/rerun-failed-jobs',
      ],
      { host: 'github.com', input: '', retry: false },
    );
    execGh.mockResolvedValueOnce(
      JSON.stringify({
        total_count: 2,
        workflow_runs: [
          mkRun(1, 10, 'success'),
          { ...mkRun(9, 90, 'failure'), head_sha: 'bad' },
        ],
      }),
    );
    const incomplete = await provider.listTipRuns(tipQuery);
    expect(incomplete.complete).toBe(false);
    const paged = (ids: number[], total: number) =>
      JSON.stringify({
        total_count: total,
        workflow_runs: ids.map((id) => mkRun(id, 1, 'success')),
      });
    execGh
      .mockResolvedValueOnce(
        paged(
          Array.from({ length: 100 }, (_, i) => i + 1),
          140,
        ),
      )
      .mockResolvedValueOnce(
        paged(
          Array.from({ length: 41 }, (_, i) => i + 100),
          141,
        ),
      );
    const overlap = await provider.listTipRuns(tipQuery);
    expect([
      overlap.complete,
      new Set(overlap.runs.map((r) => r.id)).size,
    ]).toEqual([false, 140]);
    execGh.mockResolvedValueOnce(paged([1, 2], 3));
    execGh.mockResolvedValueOnce(paged([], 3));
    expect((await provider.listTipRuns(tipQuery)).complete).toBe(false);
  });
});
