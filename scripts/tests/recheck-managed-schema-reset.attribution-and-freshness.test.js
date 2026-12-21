/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  BREAKING_RESET_LABEL,
  CI_WORKFLOW_FILE,
  LINT_JOB_NAME,
  SCHEMA_PREFIX,
  recheckManagedSchemaReset,
  selectLatestCiRun,
} from '../recheck-managed-schema-reset.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const REPO = 'QwenLM/qwen-code';
const HEAD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const RUNS_PATH = `/repos/${REPO}/actions/workflows/${CI_WORKFLOW_FILE}/runs?event=pull_request&head_sha=${HEAD_SHA}&per_page=100`;

function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const parsed = new URL(url);
    const key = `${method} ${parsed.pathname}${parsed.search}`;
    calls.push({ method, path: `${parsed.pathname}${parsed.search}` });
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected request: ${key}`);
    return typeof handler === 'function' ? handler(parsed, init) : handler;
  };
  return { fetchImpl, calls };
}

function prFixture(overrides = {}) {
  return {
    state: 'open',
    head: { sha: HEAD_SHA, ref: 'fix/schema', repo: { full_name: REPO } },
    base: { ref: 'main' },
    labels: [],
    changed_files: 1,
    ...overrides,
  };
}

function runRecheck(prNumber, action, fetchImpl, extra = {}) {
  return recheckManagedSchemaReset({
    repo: REPO,
    signalTitle: `managed-schema-reset: PR #${prNumber} (${action})`,
    signalHeadSha: HEAD_SHA,
    token: 'tok',
    fetchImpl,
    sleep: async () => {},
    log: () => {},
    ...extra,
  });
}

describe('recheck-managed-schema-reset PR run attribution', () => {
  it('never selects, cancels, or reruns a CI run explicitly linked to another PR on the same SHA', async () => {
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(prFixture()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 4301,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'other-branch',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 43 }],
            status: 'in_progress',
          },
        ],
      }),
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({ actionTaken: 'noop', reason: 'no_ci_run' });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('matches fork runs with empty pull_requests by head_repository and head_branch while excluding other PRs on the same SHA', async () => {
    // Mirrors real GitHub fork run #50710378005: pull_requests is [] while
    // head_repository.full_name and head_branch identify the fork PR.
    const forkPr = prFixture({
      head: {
        sha: HEAD_SHA,
        ref: 'feat/managed-local-channels',
        repo: { full_name: 'Wenshao/qwen-code' },
      },
    });
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(forkPr),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 5001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'feat/managed-local-channels',
            head_repository: { full_name: 'wenshao/qwen-code' },
            pull_requests: [],
            status: 'completed',
            conclusion: 'success',
          },
          {
            id: 5099,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'someone-else',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 43 }],
            status: 'completed',
            conclusion: 'success',
          },
        ],
      }),
      [`GET /repos/${REPO}/actions/runs/5001/jobs?filter=latest&per_page=100`]:
        jsonResponse({
          jobs: [
            {
              id: 5101,
              name: LINT_JOB_NAME,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      [`POST /repos/${REPO}/actions/jobs/5101/rerun`]: jsonResponse(
        {},
        { status: 201 },
      ),
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({
      actionTaken: 'rerun_job',
      runId: 5001,
      jobId: 5101,
    });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', path: `/repos/${REPO}/actions/jobs/5101/rerun` },
    ]);
  });

  it('excludes empty-pull_requests runs whose head_repository or head_branch belongs to another fork or branch', () => {
    const pr = prFixture({
      head: {
        sha: HEAD_SHA,
        ref: 'feat/a',
        repo: { full_name: 'alice/qwen-code' },
      },
    });
    const res = selectLatestCiRun(
      [
        {
          id: 6001,
          event: 'pull_request',
          head_sha: HEAD_SHA,
          head_branch: 'feat/a',
          head_repository: { full_name: 'bob/qwen-code' },
          pull_requests: [],
        },
        {
          id: 6002,
          event: 'pull_request',
          head_sha: HEAD_SHA,
          head_branch: 'feat/A',
          head_repository: { full_name: 'alice/qwen-code' },
          pull_requests: [],
        },
      ],
      pr,
      42,
    );
    expect(res).toEqual({ status: 'none' });
  });

  it('stops and reports an error without guessing when run ownership is ambiguous (missing metadata or newer unattributed run)', async () => {
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(prFixture()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 7001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            pull_requests: [],
            status: 'completed',
          },
        ],
      }),
    });

    await expect(runRecheck(42, 'unlabeled', fetchImpl)).rejects.toThrow(
      /Ambiguous ci\.yml pull_request run attribution.*7001/,
    );
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);

    // Even when an older run matches PR #42, a newer unattributed run on the
    // same SHA must stop instead of guessing.
    const newerAmbiguous = selectLatestCiRun(
      [
        {
          id: 7001,
          event: 'pull_request',
          head_sha: HEAD_SHA,
          head_branch: 'fix/schema',
          head_repository: { full_name: REPO },
          pull_requests: [{ number: 42 }],
        },
        {
          id: 7002,
          event: 'pull_request',
          head_sha: HEAD_SHA,
          pull_requests: [],
        },
      ],
      prFixture(),
      42,
    );
    expect(newerAmbiguous).toEqual({ status: 'ambiguous', runIds: [7002] });
  });
});

describe('recheck-managed-schema-reset live PR freshness before cancel and rerun', () => {
  it('aborts without rerunning old SHA A if a new commit B is pushed while polling cancellation', async () => {
    let currentSha = HEAD_SHA;
    let polls = 0;

    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: () =>
        jsonResponse(
          prFixture({
            head: {
              sha: currentSha,
              ref: 'fix/schema',
              repo: { full_name: REPO },
            },
          }),
        ),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 8001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/schema',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 42 }],
            status: 'in_progress',
          },
        ],
      }),
      [`POST /repos/${REPO}/actions/runs/8001/cancel`]: jsonResponse(
        {},
        { status: 202 },
      ),
      [`GET /repos/${REPO}/actions/runs/8001`]: () => {
        polls += 1;
        if (polls === 1) {
          return jsonResponse({ id: 8001, status: 'in_progress' });
        }
        // New commit B arrives before the second poll reports completion.
        currentSha = NEW_SHA;
        return jsonResponse({ id: 8001, status: 'completed' });
      },
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({ actionTaken: 'noop', reason: 'head_moved' });
    expect(polls).toBe(2);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', path: `/repos/${REPO}/actions/runs/8001/cancel` },
    ]);
  });

  it('aborts before issuing cancel if the PR head moved or closed after the initial read', async () => {
    let prReads = 0;
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: () => {
        prReads += 1;
        return jsonResponse(
          prFixture({
            head: {
              sha: prReads === 1 ? HEAD_SHA : NEW_SHA,
              ref: 'fix/schema',
              repo: { full_name: REPO },
            },
          }),
        );
      },
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 8002,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/schema',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 42 }],
            status: 'in_progress',
          },
        ],
      }),
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({ actionTaken: 'noop', reason: 'head_moved' });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('aborts before job rerun or full rerun on a completed run if the PR head moved, closed, or label flipped', async () => {
    for (const [mutation, expectedReason, lintConclusion] of [
      [
        () => ({
          head: { sha: NEW_SHA, ref: 'fix/schema', repo: { full_name: REPO } },
        }),
        'head_moved',
        'success',
      ],
      [() => ({ state: 'closed' }), 'pr_not_open', 'success'],
      [
        () => ({ labels: [{ name: BREAKING_RESET_LABEL }] }),
        'label_state_changed',
        'cancelled',
      ],
    ]) {
      let reads = 0;
      const { fetchImpl, calls } = makeMockFetch({
        [`GET /repos/${REPO}/pulls/42`]: () => {
          reads += 1;
          return jsonResponse(
            reads === 1 ? prFixture() : prFixture(mutation()),
          );
        },
        [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
          { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
        ]),
        [`GET ${RUNS_PATH}`]: jsonResponse({
          workflow_runs: [
            {
              id: 8100,
              event: 'pull_request',
              head_sha: HEAD_SHA,
              head_branch: 'fix/schema',
              head_repository: { full_name: REPO },
              pull_requests: [{ number: 42 }],
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
        [`GET /repos/${REPO}/actions/runs/8100/jobs?filter=latest&per_page=100`]:
          jsonResponse({
            jobs: [
              {
                id: 8101,
                name: LINT_JOB_NAME,
                status: 'completed',
                conclusion: lintConclusion,
              },
            ],
          }),
      });

      const result = await runRecheck(42, 'unlabeled', fetchImpl);
      expect(result).toEqual({ actionTaken: 'noop', reason: expectedReason });
      expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    }
  });
});

describe('recheck-managed-schema-reset real action_required shape', () => {
  it('replays real GitHub run #50720277126 (status=completed, conclusion=action_required, jobs=[]) without fetching jobs or rerunning', async () => {
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(
        prFixture({
          head: {
            sha: HEAD_SHA,
            ref: 'fix/14465-mcp-glob-enable',
            repo: { full_name: '2SinceJuly/qwen-code' },
          },
        }),
      ),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 50720277126,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/14465-mcp-glob-enable',
            head_repository: { full_name: '2SinceJuly/qwen-code' },
            pull_requests: [],
            status: 'completed',
            conclusion: 'action_required',
          },
        ],
      }),
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({
      actionTaken: 'noop',
      reason: 'ci_run_action_required',
      runId: 50720277126,
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).not.toContain(
      `GET /repos/${REPO}/actions/runs/50720277126/jobs?filter=latest&per_page=100`,
    );
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('skips rerun if an in-progress/queued run settles as conclusion=action_required during cancel polling', async () => {
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(
        prFixture({
          head: {
            sha: HEAD_SHA,
            ref: 'fix/queued-fork',
            repo: { full_name: 'first-time/qwen-code' },
          },
        }),
      ),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 9201,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/queued-fork',
            head_repository: { full_name: 'first-time/qwen-code' },
            pull_requests: [],
            status: 'queued',
            conclusion: null,
          },
        ],
      }),
      [`POST /repos/${REPO}/actions/runs/9201/cancel`]: jsonResponse(
        {},
        { status: 409 },
      ),
      [`GET /repos/${REPO}/actions/runs/9201`]: jsonResponse({
        id: 9201,
        status: 'completed',
        conclusion: 'action_required',
      }),
    });

    const result = await runRecheck(42, 'unlabeled', fetchImpl);
    expect(result).toEqual({
      actionTaken: 'noop',
      reason: 'ci_run_action_required',
      runId: 9201,
    });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', path: `/repos/${REPO}/actions/runs/9201/cancel` },
    ]);
  });

  it('returns none when selectLatestCiRun receives a missing/invalid PR head SHA and isolates recheck concurrency by head repo and branch', () => {
    expect(
      selectLatestCiRun([{ id: 1, event: 'pull_request' }], { head: {} }, 42),
    ).toEqual({ status: 'none' });

    const recheckDoc = parse(
      readFileSync(
        join(repoRoot, '.github/workflows/managed-schema-reset-recheck.yml'),
        'utf8',
      ),
    );
    expect(recheckDoc.concurrency.group).toContain(
      'github.event.workflow_run.head_repository.full_name',
    );
    expect(recheckDoc.concurrency.group).toContain(
      'github.event.workflow_run.head_branch',
    );
  });
});
