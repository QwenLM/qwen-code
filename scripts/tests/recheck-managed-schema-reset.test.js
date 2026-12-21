/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BREAKING_RESET_LABEL,
  CI_WORKFLOW_FILE,
  LINT_JOB_NAME,
  SCHEMA_PREFIX,
  SIGNAL_WORKFLOW_PATH,
  extractNextLink,
  parseSignalTitle,
  recheckManagedSchemaReset,
} from '../recheck-managed-schema-reset.js';

const execFileAsync = promisify(execFile);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const signalPath = join(
  repoRoot,
  '.github/workflows/managed-schema-reset-signal.yml',
);
const recheckPath = join(
  repoRoot,
  '.github/workflows/managed-schema-reset-recheck.yml',
);
const ciPath = join(repoRoot, '.github/workflows/ci.yml');
const scriptPath = join(repoRoot, 'scripts/recheck-managed-schema-reset.js');

const REPO = 'QwenLM/qwen-code';
const HEAD_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const RUNS_PATH = `/repos/${REPO}/actions/workflows/${CI_WORKFLOW_FILE}/runs?event=pull_request&head_sha=${HEAD_SHA}&per_page=100`;

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const map = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const parsed = new URL(url);
    const key = `${method} ${parsed.pathname}${parsed.search}`;
    calls.push({ method, path: `${parsed.pathname}${parsed.search}`, init });
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected request: ${key}`);
    return typeof handler === 'function' ? handler(parsed, init) : handler;
  };
  return { fetchImpl, calls };
}

function openPr(overrides = {}) {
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
    log: () => {},
    ...extra,
  });
}

describe('managed-schema reset signal & recheck workflow contracts', () => {
  const signalText = readFileSync(signalPath, 'utf8');
  const recheckText = readFileSync(recheckPath, 'utf8');
  const signalDoc = parse(signalText);
  const recheckDoc = parse(recheckText);
  const ciDoc = parse(readFileSync(ciPath, 'utf8'));

  it('keeps the signal workflow powerless, label-scoped, immune to the 300-file paths cutoff, and isolated on unrelated labels', () => {
    expect(signalDoc.name).toBe('Managed Schema Reset Signal');
    expect(signalDoc.on.pull_request.types).toEqual(['labeled', 'unlabeled']);
    expect(signalDoc.on.pull_request.branches).toEqual(
      ciDoc.on.pull_request.branches,
    );
    expect(signalDoc.on.pull_request).not.toHaveProperty('paths');
    expect(signalDoc.on).not.toHaveProperty('pull_request_target');
    expect(signalDoc.permissions).toEqual({});
    expect(signalText).not.toContain('uses:');
    expect(signalDoc.jobs.signal['runs-on']).toBe('ubuntu-latest');
    expect(signalDoc.jobs.signal.if).toContain(
      `github.event.label.name == '${BREAKING_RESET_LABEL}'`,
    );
    expect(signalDoc.concurrency.group).toContain(BREAKING_RESET_LABEL);
    expect(signalDoc.concurrency.group).toContain('github.run_id');
    expect(signalDoc['run-name']).toBe(
      'managed-schema-reset: PR #${{ github.event.pull_request.number }} (${{ github.event.action }})',
    );
  });

  it('wires the recheck workflow to the signal workflow on the default branch without checking out PR code', () => {
    expect(recheckDoc.on.workflow_run.workflows).toEqual([signalDoc.name]);
    expect(recheckDoc.on.workflow_run.types).toEqual(['completed']);
    expect(recheckDoc.on).not.toHaveProperty('pull_request_target');
    expect(recheckDoc.permissions).toEqual({
      actions: 'write',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(recheckDoc.concurrency.group).toContain(
      'github.event.workflow_run.conclusion',
    );
    expect(recheckDoc.concurrency.group).toContain(
      'github.event.workflow_run.head_sha',
    );
    expect(recheckDoc.concurrency['cancel-in-progress']).toBe(false);
    expect(recheckDoc.jobs.recheck.if).toContain(
      "github.event.workflow_run.event == 'pull_request'",
    );
    expect(recheckDoc.jobs.recheck.if).toContain(
      "github.event.workflow_run.conclusion == 'success'",
    );
    expect(recheckDoc.jobs.recheck['runs-on']).toBe('ubuntu-latest');

    const checkout = recheckDoc.jobs.recheck.steps[0];
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(checkout.with.ref).toBe(
      '${{ github.event.repository.default_branch }}',
    );
    expect(checkout.with['persist-credentials']).toBe(false);
    expect(checkout.with['sparse-checkout']).toBe(
      'scripts/recheck-managed-schema-reset.js',
    );

    // Pin LINT_JOB_NAME to the actual job name in ci.yml so renames cannot silently break reruns.
    expect(ciDoc.jobs.lint_and_static.name).toBe(LINT_JOB_NAME);
  });

  it('does not add labeled/unlabeled triggers to ci.yml', () => {
    expect(ciDoc.on.pull_request.types).not.toContain('labeled');
    expect(ciDoc.on.pull_request.types).not.toContain('unlabeled');
  });
});

describe('recheck-managed-schema-reset logic', () => {
  it('parses signal titles and Link next headers strictly', () => {
    expect(
      parseSignalTitle('managed-schema-reset: PR #42 (unlabeled)'),
    ).toEqual({ prNumber: 42, action: 'unlabeled' });
    expect(parseSignalTitle('managed-schema-reset: PR #7 (labeled)')).toEqual({
      prNumber: 7,
      action: 'labeled',
    });
    expect(
      parseSignalTitle('managed-schema-reset: PR #0 (labeled)'),
    ).toBeNull();
    expect(
      parseSignalTitle('managed-schema-reset: PR #42 (edited)'),
    ).toBeNull();
    expect(parseSignalTitle('forged title')).toBeNull();

    const next = `https://api.github.com/repos/${REPO}/pulls/1/files?page=2`;
    expect(
      extractNextLink(
        `<${next}>; rel="next", <https://api.github.com/x>; rel="last"`,
      ),
    ).toBe(next);
    expect(extractNextLink(`<${next}>; foo="bar"; rel=next`)).toBe(next);
    expect(
      extractNextLink('<https://api.github.com/x>; rel="prev"'),
    ).toBeNull();
  });

  it('reruns the Lint & Static job when breaking-managed-schema-reset is removed from a green PR', async () => {
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(openPr()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 1001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            status: 'completed',
            pull_requests: [{ number: 42 }],
          },
          {
            id: 1002,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            status: 'completed',
            pull_requests: [{ number: 42 }],
          },
        ],
      }),
      [`GET /repos/${REPO}/actions/runs/1002/jobs?filter=latest&per_page=100`]:
        jsonResponse({
          jobs: [
            {
              id: 5001,
              name: 'Classify PR',
              status: 'completed',
              conclusion: 'success',
            },
            {
              id: 5002,
              name: LINT_JOB_NAME,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      [`POST /repos/${REPO}/actions/jobs/5002/rerun`]: jsonResponse(
        {},
        { status: 201 },
      ),
    });

    expect(await runRecheck(42, 'unlabeled', fetchImpl)).toEqual({
      actionTaken: 'rerun_job',
      runId: 1002,
      jobId: 5002,
    });
    expect(calls.at(-1).method).toBe('POST');
    expect(calls.at(-1).path).toBe(`/repos/${REPO}/actions/jobs/5002/rerun`);
  });

  it('reruns the Lint & Static job when breaking-managed-schema-reset is added to a failing PR', async () => {
    const { fetchImpl } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(
        openPr({ labels: [{ name: BREAKING_RESET_LABEL }] }),
      ),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 2001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/schema',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 42 }],
            status: 'completed',
          },
        ],
      }),
      [`GET /repos/${REPO}/actions/runs/2001/jobs?filter=latest&per_page=100`]:
        jsonResponse({
          jobs: [
            {
              id: 6001,
              name: LINT_JOB_NAME,
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        }),
      [`POST /repos/${REPO}/actions/jobs/6001/rerun`]: jsonResponse(
        {},
        { status: 201 },
      ),
    });

    expect(await runRecheck(42, 'labeled', fetchImpl)).toEqual({
      actionTaken: 'rerun_job',
      runId: 2001,
      jobId: 6001,
    });
  });

  it('no-ops when Lint & Static already matches the post-toggle direction', async () => {
    for (const [action, labels, conclusion, reason] of [
      ['labeled', [{ name: BREAKING_RESET_LABEL }], 'success', 'already_green'],
      ['unlabeled', [], 'failure', 'already_red'],
    ]) {
      const { fetchImpl } = makeMockFetch({
        [`GET /repos/${REPO}/pulls/42`]: jsonResponse(openPr({ labels })),
        [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
          { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
        ]),
        [`GET ${RUNS_PATH}`]: jsonResponse({
          workflow_runs: [
            {
              id: 3001,
              event: 'pull_request',
              head_sha: HEAD_SHA,
              head_branch: 'fix/schema',
              head_repository: { full_name: REPO },
              pull_requests: [{ number: 42 }],
              status: 'completed',
            },
          ],
        }),
        [`GET /repos/${REPO}/actions/runs/3001/jobs?filter=latest&per_page=100`]:
          jsonResponse({
            jobs: [
              {
                id: 7001,
                name: LINT_JOB_NAME,
                status: 'completed',
                conclusion,
              },
            ],
          }),
      });
      expect(await runRecheck(42, action, fetchImpl)).toEqual({
        actionTaken: 'noop',
        reason,
        jobId: 7001,
      });
    }
  });

  it('cancels and reruns an in-progress CI run to close the TOCTOU window', async () => {
    let polls = 0;
    const { fetchImpl, calls } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(openPr()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 4001,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/schema',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 42 }],
            status: 'in_progress',
          },
        ],
      }),
      [`POST /repos/${REPO}/actions/runs/4001/cancel`]: jsonResponse(
        {},
        { status: 202 },
      ),
      [`GET /repos/${REPO}/actions/runs/4001`]: () => {
        polls += 1;
        return jsonResponse({
          id: 4001,
          status: polls >= 2 ? 'completed' : 'in_progress',
        });
      },
      [`POST /repos/${REPO}/actions/runs/4001/rerun`]: jsonResponse(
        {},
        { status: 201 },
      ),
    });

    expect(
      await runRecheck(42, 'unlabeled', fetchImpl, { sleep: async () => {} }),
    ).toEqual({ actionTaken: 'cancel_and_rerun_run', runId: 4001 });
    expect(polls).toBe(2);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain(
      `POST /repos/${REPO}/actions/runs/4001/cancel`,
    );
    expect(calls.at(-1).path).toBe(`/repos/${REPO}/actions/runs/4001/rerun`);
  });

  it('fails closed when cancelling an in-progress CI run times out', async () => {
    let clock = 0;
    const { fetchImpl } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(openPr()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 4002,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/schema',
            head_repository: { full_name: REPO },
            pull_requests: [{ number: 42 }],
            status: 'in_progress',
          },
        ],
      }),
      [`POST /repos/${REPO}/actions/runs/4002/cancel`]: jsonResponse(
        {},
        { status: 202 },
      ),
      [`GET /repos/${REPO}/actions/runs/4002`]: jsonResponse({
        id: 4002,
        status: 'in_progress',
      }),
    });

    await expect(
      runRecheck(42, 'unlabeled', fetchImpl, {
        cancelTimeoutMs: 6000,
        cancelPollIntervalMs: 3000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow(/Timed out waiting for CI run 4002/);
  });

  it('refuses signals from a fork PR that modified the signal workflow itself', async () => {
    const { fetchImpl } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/55`]: jsonResponse(
        openPr({
          head: { sha: HEAD_SHA, repo: { full_name: 'attacker/qwen-code' } },
          changed_files: 2,
        }),
      ),
      [`GET /repos/${REPO}/pulls/55/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
        { filename: SIGNAL_WORKFLOW_PATH },
      ]),
    });

    expect(await runRecheck(55, 'unlabeled', fetchImpl)).toEqual({
      actionTaken: 'noop',
      reason: 'fork_modified_signal_workflow',
    });
  });

  it('verifies signal workflow blob SHA against merge-base on truncated fork PRs (rejects tampered, allows unmodified)', async () => {
    const BASE_SHA = 'c'.repeat(40);
    const MERGE_BASE_SHA = 'd'.repeat(40);
    const encodedPath = SIGNAL_WORKFLOW_PATH.split('/')
      .map(encodeURIComponent)
      .join('/');

    const { fetchImpl: tamperedFetch } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/56`]: jsonResponse(
        openPr({
          head: { sha: HEAD_SHA, repo: { full_name: 'attacker/qwen-code' } },
          base: { ref: 'main', sha: BASE_SHA },
          changed_files: 3500,
        }),
      ),
      [`GET /repos/${REPO}/pulls/56/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET /repos/${REPO}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=1`]:
        jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } }),
      [`GET /repos/${REPO}/contents/${encodedPath}?ref=${MERGE_BASE_SHA}`]:
        jsonResponse({ sha: '111111' }),
      [`GET /repos/attacker/qwen-code/contents/${encodedPath}?ref=${HEAD_SHA}`]:
        jsonResponse({ sha: '222222' }),
    });
    expect(await runRecheck(56, 'unlabeled', tamperedFetch)).toEqual({
      actionTaken: 'noop',
      reason: 'fork_unverified_signal_workflow',
    });

    const { fetchImpl: cleanForkFetch } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/57`]: jsonResponse(
        openPr({
          head: {
            sha: HEAD_SHA,
            ref: 'feat/fork-schema',
            repo: { full_name: 'contributor/qwen-code' },
          },
          base: { ref: 'main', sha: BASE_SHA },
          changed_files: 3500,
        }),
      ),
      [`GET /repos/${REPO}/pulls/57/files?per_page=100`]: jsonResponse([
        { filename: 'docs/a.md' },
      ]),
      [`GET /repos/${REPO}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=1`]:
        jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } }),
      [`GET /repos/${REPO}/contents/${encodedPath}?ref=${MERGE_BASE_SHA}`]:
        jsonResponse({ sha: 'same-sha' }),
      [`GET /repos/contributor/qwen-code/contents/${encodedPath}?ref=${HEAD_SHA}`]:
        jsonResponse({ sha: 'same-sha' }),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 5701,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'feat/fork-schema',
            head_repository: { full_name: 'contributor/qwen-code' },
            pull_requests: [],
            status: 'completed',
          },
        ],
      }),
      [`GET /repos/${REPO}/actions/runs/5701/jobs?filter=latest&per_page=100`]:
        jsonResponse({
          jobs: [
            {
              id: 5702,
              name: LINT_JOB_NAME,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      [`POST /repos/${REPO}/actions/jobs/5702/rerun`]: jsonResponse(
        {},
        { status: 201 },
      ),
    });
    expect(await runRecheck(57, 'unlabeled', cleanForkFetch)).toEqual({
      actionTaken: 'rerun_job',
      runId: 5701,
      jobId: 5702,
    });

    // Both 404 on contents, but headSha is missing from headRepo -> fail closed.
    const { fetchImpl: missingCommitFetch } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/57`]: jsonResponse(
        openPr({
          head: {
            sha: HEAD_SHA,
            repo: { full_name: 'deleted-fork/qwen-code' },
          },
          base: { ref: 'main', sha: BASE_SHA },
          changed_files: 3500,
        }),
      ),
      [`GET /repos/${REPO}/pulls/57/files?per_page=100`]: jsonResponse([
        { filename: 'docs/a.md' },
      ]),
      [`GET /repos/${REPO}/compare/${BASE_SHA}...${HEAD_SHA}?per_page=1`]:
        jsonResponse({ merge_base_commit: { sha: MERGE_BASE_SHA } }),
      [`GET /repos/${REPO}/contents/${encodedPath}?ref=${MERGE_BASE_SHA}`]:
        jsonResponse({ message: 'Not Found' }, { status: 404 }),
      [`GET /repos/deleted-fork/qwen-code/contents/${encodedPath}?ref=${HEAD_SHA}`]:
        jsonResponse({ message: 'Not Found' }, { status: 404 }),
      [`GET /repos/deleted-fork/qwen-code/commits/${HEAD_SHA}`]: jsonResponse(
        { message: 'Not Found' },
        { status: 404 },
      ),
    });
    expect(await runRecheck(57, 'unlabeled', missingCommitFetch)).toEqual({
      actionTaken: 'noop',
      reason: 'fork_unverified_signal_workflow',
    });
  });

  it('no-ops on action_required CI runs and falls back to full run rerun when Lint & Static was cancelled or skipped', async () => {
    const { fetchImpl: actionReqFetch } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/58`]: jsonResponse(
        openPr({
          head: {
            sha: HEAD_SHA,
            ref: 'fix/first-time-fork',
            repo: { full_name: 'first-time/qwen-code' },
          },
        }),
      ),
      [`GET /repos/${REPO}/pulls/58/files?per_page=100`]: jsonResponse([
        { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
      ]),
      [`GET ${RUNS_PATH}`]: jsonResponse({
        workflow_runs: [
          {
            id: 5801,
            event: 'pull_request',
            head_sha: HEAD_SHA,
            head_branch: 'fix/first-time-fork',
            head_repository: { full_name: 'first-time/qwen-code' },
            pull_requests: [],
            status: 'completed',
            conclusion: 'action_required',
          },
        ],
      }),
    });
    expect(await runRecheck(58, 'unlabeled', actionReqFetch)).toEqual({
      actionTaken: 'noop',
      reason: 'ci_run_action_required',
      runId: 5801,
    });

    for (const conclusion of ['cancelled', 'skipped']) {
      const { fetchImpl: fallbackFetch } = makeMockFetch({
        [`GET /repos/${REPO}/pulls/59`]: jsonResponse(openPr()),
        [`GET /repos/${REPO}/pulls/59/files?per_page=100`]: jsonResponse([
          { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
        ]),
        [`GET ${RUNS_PATH}`]: jsonResponse({
          workflow_runs: [
            {
              id: 5901,
              event: 'pull_request',
              head_sha: HEAD_SHA,
              head_branch: 'fix/schema',
              head_repository: { full_name: REPO },
              pull_requests: [{ number: 59 }],
              status: 'completed',
            },
          ],
        }),
        [`GET /repos/${REPO}/actions/runs/5901/jobs?filter=latest&per_page=100`]:
          jsonResponse({
            jobs: [
              {
                id: 5902,
                name: LINT_JOB_NAME,
                status: 'completed',
                conclusion,
              },
            ],
          }),
        [`POST /repos/${REPO}/actions/runs/5901/rerun`]: jsonResponse(
          {},
          { status: 201 },
        ),
      });
      expect(await runRecheck(59, 'unlabeled', fallbackFetch)).toEqual({
        actionTaken: 'rerun_run',
        runId: 5901,
      });
    }
  });

  it('fails closed when workflow runs pagination exceeds MAX_PAGES', async () => {
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === `/repos/${REPO}/pulls/60`) {
        return jsonResponse(openPr());
      }
      if (parsed.pathname === `/repos/${REPO}/pulls/60/files`) {
        return jsonResponse([
          { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
        ]);
      }
      if (
        parsed.pathname ===
        `/repos/${REPO}/actions/workflows/${CI_WORKFLOW_FILE}/runs`
      ) {
        const page = Number(parsed.searchParams.get('page') || '1');
        return jsonResponse(
          { workflow_runs: [] },
          {
            headers: {
              link: `<https://api.github.com${parsed.pathname}?event=pull_request&head_sha=${HEAD_SHA}&per_page=100&page=${page + 1}>; rel="next"`,
            },
          },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    await expect(runRecheck(60, 'unlabeled', fetchImpl)).rejects.toThrow(
      /Pagination limit exceeded/,
    );
  });

  it('skips stale heads, closed PRs, superseded label states, and PRs outside managed-schema', async () => {
    for (const [pr, action, expected] of [
      [
        { state: 'closed', head: { sha: HEAD_SHA }, labels: [] },
        'unlabeled',
        'pr_not_open',
      ],
      [
        { state: 'open', head: { sha: OTHER_SHA }, labels: [] },
        'unlabeled',
        'head_moved',
      ],
      [
        openPr({ labels: [{ name: BREAKING_RESET_LABEL }] }),
        'unlabeled',
        'label_state_changed',
      ],
      [openPr({ labels: [] }), 'labeled', 'label_state_changed'],
    ]) {
      const { fetchImpl } = makeMockFetch({
        [`GET /repos/${REPO}/pulls/42`]: jsonResponse(pr),
      });
      expect(await runRecheck(42, action, fetchImpl)).toEqual({
        actionTaken: 'noop',
        reason: expected,
      });
    }

    const { fetchImpl: noSchemaFetch } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(openPr()),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse([
        { filename: 'README.md' },
      ]),
    });
    expect(await runRecheck(42, 'unlabeled', noSchemaFetch)).toEqual({
      actionTaken: 'noop',
      reason: 'no_managed_schema_files',
    });
  });

  it('refuses cross-origin Link pagination URLs so the bearer token cannot leak', async () => {
    const { fetchImpl } = makeMockFetch({
      [`GET /repos/${REPO}/pulls/42`]: jsonResponse(
        openPr({ changed_files: 200 }),
      ),
      [`GET /repos/${REPO}/pulls/42/files?per_page=100`]: jsonResponse(
        [{ filename: 'README.md' }],
        {
          headers: { link: '<https://evil.example/steal?page=2>; rel="next"' },
        },
      ),
    });

    await expect(
      runRecheck(42, 'unlabeled', fetchImpl, { token: 'secret-token' }),
    ).rejects.toThrow(/cross-origin/i);
  });
});

describe('end-to-end same-SHA label add/revoke cycle (real HTTP + real ci.yml step)', () => {
  const ciDoc = parse(readFileSync(ciPath, 'utf8'));
  const schemaStep = ciDoc.jobs.lint_and_static.steps.find(
    (s) => s.name === 'Check managed-schema migrations are immutable',
  );
  let root;
  let server;
  let apiBase;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'managed-schema-recheck-e2e-'));
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolveClose) => server.close(resolveClose));
      server = null;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'passes with label -> revoking label triggers same-SHA rerun that fails -> re-adding label triggers rerun that passes',
    async () => {
      const fakeHome = join(root, 'home');
      mkdirSync(fakeHome, { recursive: true });
      const work = join(root, 'repo');
      mkdirSync(join(work, SCHEMA_PREFIX), { recursive: true });
      const git = (...args) => {
        const r = spawnSync(
          'git',
          ['-c', 'core.hooksPath=/dev/null', ...args],
          {
            cwd: work,
            encoding: 'utf8',
            env: { ...process.env, HOME: fakeHome },
          },
        );
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      git('init');
      git('config', 'user.email', 'ci@example.com');
      git('config', 'user.name', 'CI');
      writeFileSync(
        join(work, SCHEMA_PREFIX, 'V1__managed_schema.sql'),
        'CREATE TABLE t1 (id BIGINT);\n',
      );
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      writeFileSync(
        join(work, SCHEMA_PREFIX, 'V1__managed_schema.sql'),
        'CREATE TABLE t1 (id BIGINT, breaking_col INT);\n',
      );
      git('add', '.');
      git('commit', '-m', 'edit V1');
      const prHeadSha = git('rev-parse', 'HEAD');
      symlinkSync(join(repoRoot, 'scripts'), join(work, 'scripts'), 'dir');

      const state = {
        labels: [BREAKING_RESET_LABEL],
        lintConclusion: null,
        reruns: 0,
      };

      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
node -e '
  const url = process.env.API_BASE + "/" + process.argv[1];
  fetch(url).then(r => r.json()).then(pr => {
    const has = (pr.labels || []).some(l => l.name === "${BREAKING_RESET_LABEL}");
    process.stdout.write(has ? "true\\n" : "false\\n");
  });
' "$2"
`,
      );
      chmodSync(join(bin, 'gh'), 0o755);

      const runLintSchemaStep = async () => {
        try {
          const { stdout, stderr } = await execFileAsync(
            'bash',
            ['-euo', 'pipefail', '-c', schemaStep.run],
            {
              cwd: work,
              encoding: 'utf8',
              env: {
                ...process.env,
                HOME: fakeHome,
                PATH: `${bin}:${process.env.PATH}`,
                API_BASE: apiBase,
                RUNNER_TEMP: join(root, 'runner-temp'),
                LINT_BASE_SHA: baseSha,
                GH_TOKEN: 'test-token',
                REPO,
                PR_NUMBER: '42',
              },
            },
          );
          state.lintConclusion = 'success';
          return { status: 0, stdout, stderr };
        } catch (err) {
          state.lintConclusion = 'failure';
          return {
            status: typeof err.code === 'number' ? err.code : 1,
            stdout: err.stdout ?? '',
            stderr: err.stderr ?? '',
          };
        }
      };

      const runRecheckCli = async (signalTitle) => {
        try {
          const { stdout, stderr } = await execFileAsync(
            process.execPath,
            [scriptPath],
            {
              encoding: 'utf8',
              env: {
                ...process.env,
                GH_TOKEN: 'test-token',
                GITHUB_API_URL: apiBase,
                REPO,
                SIGNAL_TITLE: signalTitle,
                SIGNAL_HEAD_SHA: prHeadSha,
              },
            },
          );
          return { status: 0, stdout, stderr };
        } catch (err) {
          return {
            status: typeof err.code === 'number' ? err.code : 1,
            stdout: err.stdout ?? '',
            stderr: err.stderr ?? '',
          };
        }
      };

      let pendingRerun = Promise.resolve();

      server = createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (
          req.method === 'GET' &&
          url.pathname === `/repos/${REPO}/pulls/42`
        ) {
          return send(200, {
            state: 'open',
            head: { sha: prHeadSha, repo: { full_name: REPO } },
            base: { ref: 'main' },
            labels: state.labels.map((name) => ({ name })),
            changed_files: 1,
          });
        }
        if (
          req.method === 'GET' &&
          url.pathname === `/repos/${REPO}/pulls/42/files`
        ) {
          return send(200, [
            { filename: `${SCHEMA_PREFIX}V1__managed_schema.sql` },
          ]);
        }
        if (
          req.method === 'GET' &&
          url.pathname ===
            `/repos/${REPO}/actions/workflows/${CI_WORKFLOW_FILE}/runs`
        ) {
          return send(200, {
            workflow_runs: [
              {
                id: 9001,
                event: 'pull_request',
                head_sha: prHeadSha,
                status: 'completed',
                pull_requests: [{ number: 42 }],
              },
            ],
          });
        }
        if (
          req.method === 'GET' &&
          url.pathname === `/repos/${REPO}/actions/runs/9001/jobs`
        ) {
          return send(200, {
            jobs: [
              {
                id: 9101,
                name: LINT_JOB_NAME,
                status: 'completed',
                conclusion: state.lintConclusion,
              },
            ],
          });
        }
        if (
          req.method === 'POST' &&
          url.pathname === `/repos/${REPO}/actions/jobs/9101/rerun`
        ) {
          state.reruns += 1;
          pendingRerun = runLintSchemaStep();
          return send(201, {});
        }
        return send(404, {
          message: `Unhandled ${req.method} ${url.pathname}`,
        });
      });

      await new Promise((resolveListen) =>
        server.listen(0, '127.0.0.1', resolveListen),
      );
      apiBase = `http://127.0.0.1:${server.address().port}`;

      // Step 1: With breaking-managed-schema-reset present, initial Lint & Static passes.
      const initial = await runLintSchemaStep();
      expect(initial.status, initial.stderr).toBe(0);
      expect(state.lintConclusion).toBe('success');

      // Step 2: Maintainer removes the label without pushing any new commit.
      state.labels = [];
      const revokeRun = await runRecheckCli(
        'managed-schema-reset: PR #42 (unlabeled)',
      );
      expect(revokeRun.status, revokeRun.stderr).toBe(0);
      await pendingRerun;
      expect(state.reruns).toBe(1);
      expect(state.lintConclusion).toBe('failure');

      // Step 3: Maintainer re-applies the label without pushing any new commit.
      state.labels = [BREAKING_RESET_LABEL];
      const restoreRun = await runRecheckCli(
        'managed-schema-reset: PR #42 (labeled)',
      );
      expect(restoreRun.status, restoreRun.stderr).toBe(0);
      await pendingRerun;
      expect(state.reruns).toBe(2);
      expect(state.lintConclusion).toBe('success');
    },
  );
});
