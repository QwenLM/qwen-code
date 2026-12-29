/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// Root enters any directory, so a test that needs one it cannot enter sets
// the error accessSync throws, and the path it throws for, instead of
// relying on chmod. The path is compared as given: the view passes `cwd`
// to accessSync unchanged.
const fsControl = vi.hoisted(() => ({
  accessError: undefined as NodeJS.ErrnoException | undefined,
  accessPath: undefined as string | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    // Refuses only the search (X_OK) check of the one path the test names,
    // so a check for another mode or of another directory passes and the
    // test notices.
    accessSync: (...args: Parameters<typeof actual.accessSync>) => {
      const mode = args[1] ?? actual.constants.F_OK;
      if (
        fsControl.accessError &&
        args[0] === fsControl.accessPath &&
        mode & actual.constants.X_OK
      ) {
        throw fsControl.accessError;
      }
      return actual.accessSync(...args);
    },
  };
});

import { execFile } from 'node:child_process';
import {
  aggregateChecks,
  createGitHubPullRequest,
  fetchAttributionRepoKeys,
  fetchCurrentBranchName,
  fetchCurrentBranchPullRequest,
  fetchGitHubPullRequests,
  fetchGitHubPullRequestView,
  fetchGitHubPullRequestFiles,
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fetchGitHubPullRequestCommentActivity,
  fetchPullRequestByReference,
  fetchRemoteWebUrl,
  ghRepoArgHost,
  isSafeGhRepoArg,
  normalizeRemoteToWebUrl,
  parseGhPrList,
  parseGhPrView,
  parseGhPrFiles,
  parseGhPrCommentActivity,
  pullRequestViewUrl,
  repoKeyFromWebUrl,
  resolveGhBinary,
  GITHUB_PR_LIST_LIMIT,
  GITHUB_PR_VIEW_FAILING_CHECKS_MAX,
  GITHUB_PR_VIEW_PENDING_CHECKS_MAX,
  GITHUB_PR_FILES_MAX,
} from './github-prs.js';

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

/** Answers every execFile call via `respond` (callback, args, options). */
function mockExec(
  respond: (cb: ExecCallback, args: unknown, opts: unknown) => void,
) {
  mockExecFile.mockImplementation(
    (_cmd: unknown, args: unknown, opts: unknown, cb: unknown) => {
      respond(cb as ExecCallback, args, opts);
      return {} as ReturnType<typeof execFile>;
    },
  );
}

/** Succeeds with `stdout`; with `expectArgs`, each call asserts its args. */
function mockStdout(stdout: string, expectArgs?: string[]) {
  mockExec((cb, args) => {
    if (expectArgs) expect(args).toEqual(expectArgs);
    cb(null, stdout, '');
  });
}

function mockGhSuccess(payload: unknown, expectArgs?: string[]) {
  mockStdout(JSON.stringify(payload), expectArgs);
}

/**
 * Fails the way execFile's callback does: an Error(`message`) carrying
 * `code`, `signal` and `killed` — by default those of a plain `exit 1` — and
 * the stderr only as the callback's third argument, since execFile's error
 * has no `stderr` property of its own.
 */
function mockExecError(
  message: string,
  {
    stderr = '',
    ...fields
  }: {
    code?: string | number | null;
    signal?: string | null;
    stderr?: string;
    killed?: boolean;
  } = {},
) {
  const error = Object.assign(
    new Error(message),
    { code: 1, signal: null, killed: false },
    fields,
  );
  mockExec((cb) => cb(error, '', stderr));
}

/** Gives each test a fresh temp dir (and, by default, reset mocks). */
function useTmpDir(prefix: string, { resetMocks = true } = {}) {
  const tmp = {
    dir: '',
    /** Makes the temp dir a git repository root and returns it. */
    repo: () => {
      fs.mkdirSync(path.join(tmp.dir, '.git'));
      return tmp.dir;
    },
  };
  beforeEach(() => {
    if (resetMocks) vi.resetAllMocks();
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  });
  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });
  return tmp;
}

function ghPrEntry(overrides: Record<string, unknown> = {}) {
  return {
    number: 1,
    title: 'Fix the thing',
    url: 'https://github.com/o/r/pull/1',
    author: { login: 'octocat' },
    headRefName: 'fix/thing',
    isDraft: false,
    reviewDecision: 'APPROVED',
    statusCheckRollup: [
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
    updatedAt: '2026-07-24T10:00:00Z',
    ...overrides,
  };
}

describe('parseGhPrList', () => {
  const parse = (...entries: unknown[]) =>
    parseGhPrList(JSON.stringify(entries));

  it('maps gh entries to the daemon shape and sorts by updatedAt desc', () => {
    const result = parse(
      ghPrEntry({ number: 1, updatedAt: '2026-07-20T10:00:00Z' }),
      ghPrEntry({
        number: 2,
        isDraft: true,
        reviewDecision: null,
        updatedAt: '2026-07-24T10:00:00Z',
      }),
    );

    expect(result.map((pr) => pr.number)).toEqual([2, 1]);
    expect(result[0]).toMatchObject({
      state: 'draft',
      reviewDecision: null,
      checks: 'passing',
      updatedAt: Math.floor(Date.parse('2026-07-24T10:00:00Z') / 1000),
    });
    expect(result[1]).toMatchObject({
      state: 'open',
      reviewDecision: 'approved',
    });
  });

  it('maps every review decision variant', () => {
    const result = parse(
      ghPrEntry({ number: 1, reviewDecision: 'APPROVED' }),
      ghPrEntry({ number: 2, reviewDecision: 'CHANGES_REQUESTED' }),
      ghPrEntry({ number: 3, reviewDecision: 'REVIEW_REQUIRED' }),
      ghPrEntry({ number: 4, reviewDecision: '' }),
    );
    expect(result.map((pr) => pr.reviewDecision)).toEqual([
      'approved',
      'changes_requested',
      'review_required',
      null,
    ]);
  });

  it.each([
    ['failing', [{ __typename: 'CheckRun', conclusion: 'FAILURE' }]],
    ['failing', [{ __typename: 'StatusContext', state: 'ERROR' }]],
    ['pending', [{ __typename: 'CheckRun', status: 'IN_PROGRESS' }]],
    ['pending', [{ __typename: 'StatusContext', state: 'PENDING' }]],
    [
      'pending',
      [
        { __typename: 'CheckRun', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', state: 'EXPECTED' },
      ],
    ],
    [
      'passing',
      [
        { __typename: 'CheckRun', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', conclusion: 'SKIPPED' },
        { __typename: 'CheckRun', conclusion: 'CANCELLED' },
        { __typename: 'StatusContext', state: 'SUCCESS' },
      ],
    ],
    ['passing', [{ __typename: 'CheckRun', conclusion: 'NEUTRAL' }]],
    ['none', [{ __typename: 'CheckRun', conclusion: 'CANCELLED' }]],
    ['none', []],
  ])('aggregates checks to %s', (expected, rollup) => {
    const result = parse(ghPrEntry({ statusCheckRollup: rollup }));
    expect(result[0]?.checks).toBe(expected);
  });

  it('failing wins over pending and passing', () => {
    const result = parse(
      ghPrEntry({
        statusCheckRollup: [
          { __typename: 'CheckRun', conclusion: 'SUCCESS' },
          { __typename: 'CheckRun', status: 'QUEUED' },
          { __typename: 'StatusContext', state: 'FAILURE' },
        ],
      }),
    );
    expect(result[0]?.checks).toBe('failing');
  });

  it('drops entries without a numeric PR number and tolerates missing fields', () => {
    const result = parse(
      { title: 'no number' },
      ghPrEntry({ author: null, reviewDecision: null, updatedAt: 'bad' }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      author: '',
      reviewDecision: null,
      updatedAt: 0,
    });
  });

  it('throws on non-array output', () => {
    expect(() => parseGhPrList('{"oops":true}')).toThrow(
      'unexpected gh output',
    );
  });

  it('maps the gh state field to merged/closed, falling back to isDraft', () => {
    const result = parse(
      ghPrEntry({ number: 1, state: 'MERGED', isDraft: true }),
      ghPrEntry({ number: 2, state: 'CLOSED', isDraft: true }),
      ghPrEntry({ number: 3, state: 'OPEN' }),
      ghPrEntry({ number: 4, state: 'OPEN', isDraft: true }),
    );
    expect(result.map((pr) => pr.state)).toEqual([
      'merged',
      'closed',
      'open',
      'draft',
    ]);
  });
});

describe('fetchGitHubPullRequests', () => {
  const tmp = useTmpDir('github-prs-test-');

  it('returns not_a_repo outside a git repository and never spawns gh', async () => {
    const result = await fetchGitHubPullRequests(tmp.dir);

    expect(result).toEqual({ kind: 'not_a_repo' });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('runs gh pr list at the git root with the expected arguments', async () => {
    const dir = tmp.repo();
    const nested = path.join(dir, 'sub', 'dir');
    fs.mkdirSync(nested, { recursive: true });
    mockGhSuccess([ghPrEntry()]);

    const result = await fetchGitHubPullRequests(nested);

    expect(result).toEqual({
      kind: 'ok',
      pullRequests: [expect.objectContaining({ number: 1, state: 'open' })],
    });
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        String(GITHUB_PR_LIST_LIMIT),
        '--json',
        // The full field set must request `state` too: a non-slim
        // `--state all` query without it maps every merged/closed PR as
        // open/draft.
        expect.stringMatching(/reviewDecision.*state/),
      ],
      expect.objectContaining({ cwd: dir, timeout: 10_000 }),
      expect.any(Function),
    );
  });

  it('spawns the fallback gh when PATH cannot resolve it', async () => {
    const dir = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockGhSuccess([ghPrEntry()]);

    await fetchGitHubPullRequests(dir, { PATH: '/nonexistent', HOME: home });

    expect(mockExecFile.mock.calls[0]?.[0]).toBe(binary);
  });

  it('forwards the spawn directory when resolving gh', async () => {
    const dir = tmp.repo();
    fakeGh(path.join(dir, 'bin'));
    const home = path.join(tmp.dir, 'home');
    fakeGh(path.join(home, '.local', 'bin'));
    mockGhSuccess([ghPrEntry()]);

    await fetchGitHubPullRequests(dir, { PATH: 'bin', HOME: home });

    // Literal, not the widened matcher: the fallback would satisfy that too,
    // and this case exists to tell "child PATH resolved" from "fallback won".
    expect(mockExecFile.mock.calls[0]?.[0]).toBe('gh');
  });

  it('reports the fallback binary on a spawn failure', async () => {
    const dir = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockExecError('spawn EACCES', { code: 'EACCES' });

    const result = await fetchGitHubPullRequests(dir, {
      PATH: '/nonexistent',
      HOME: home,
    });

    // The route redacts this exact value: it names the host's HOME and may
    // contain spaces, which a token sweep cannot own.
    expect(result).toMatchObject({ kind: 'failed', binary });
  });

  it('uses slim fields and the requested state/limit when asked', async () => {
    const dir = tmp.repo();
    mockGhSuccess([ghPrEntry({ state: 'MERGED' })]);

    const result = await fetchGitHubPullRequests(dir, undefined, {
      state: 'all',
      limit: 500,
      slim: true,
    });

    expect(result).toEqual({
      kind: 'ok',
      pullRequests: [expect.objectContaining({ number: 1, state: 'merged' })],
    });
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      [
        'pr',
        'list',
        '--state',
        'all',
        '--limit',
        '500',
        '--json',
        'number,url,headRefName,baseRefName,state',
      ],
      expect.objectContaining({ cwd: dir }),
      expect.any(Function),
    );
  });

  it('returns cli_unavailable when gh is not installed', async () => {
    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    const result = await fetchGitHubPullRequests(tmp.repo());
    expect(result).toEqual({ kind: 'cli_unavailable' });
  });

  it('names the timeout when gh is killed after the deadline', async () => {
    mockExecError('Command failed: gh pr list --state open', {
      killed: true,
      code: null,
      signal: 'SIGTERM',
    });
    const result = await fetchGitHubPullRequests(tmp.repo());
    expect(result).toMatchObject({
      kind: 'failed',
      message: 'gh pr list timed out after 10s',
      gitRoot: tmp.dir,
    });
  });

  it('returns failed with a single-line stderr message when gh exits non-zero', async () => {
    mockExecError('exit 1', { stderr: 'gh: not logged in\nRun gh auth login' });
    const result = await fetchGitHubPullRequests(tmp.repo());
    expect(result).toMatchObject({
      kind: 'failed',
      message: 'gh: not logged in Run gh auth login',
      gitRoot: tmp.dir,
    });
  });

  it('names the exit, not the argv, when gh fails with nothing on stderr', async () => {
    const dir = tmp.repo();
    mockExecError('Command failed: gh pr list --state open --limit 100', {
      code: 1,
    });
    expect(await fetchGitHubPullRequests(dir)).toMatchObject({
      kind: 'failed',
      message: 'gh pr list exited with code 1',
    });

    mockExecError('Command failed: gh pr list --state open --limit 100', {
      code: null,
      signal: 'SIGKILL',
    });
    expect(await fetchGitHubPullRequests(dir)).toMatchObject({
      kind: 'failed',
      message: 'gh pr list was killed by SIGKILL',
    });
  });

  it("keeps Node's message for its own failures even when gh wrote stderr", async () => {
    mockExecError('stdout maxBuffer length exceeded', {
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      stderr: 'some progress output\n',
    });
    expect(await fetchGitHubPullRequests(tmp.repo())).toMatchObject({
      kind: 'failed',
      message: 'stdout maxBuffer length exceeded',
    });
  });

  it('keeps stderr past the display cap so the route can sanitize paths', async () => {
    const dir = tmp.repo();
    // Push the absolute path beyond the 512-char display cap; core must not
    // cut it off before the route redacts it.
    mockExecError('exit 1', { stderr: `${'x'.repeat(600)} ${dir} denied` });

    const result = await fetchGitHubPullRequests(dir);

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.message).toContain(`${dir} denied`);
      expect(result.message.length).toBeGreaterThan(512);
    }
  });

  it('returns failed when gh emits invalid JSON', async () => {
    mockStdout('not json');
    const result = await fetchGitHubPullRequests(tmp.repo());
    expect(result.kind).toBe('failed');
  });
});

describe('aggregateChecks', () => {
  it.each([
    [undefined, 'none'],
    [[], 'none'],
    [[{ __typename: 'CheckRun', conclusion: 'SUCCESS' }], 'passing'],
    [[{ __typename: 'CheckRun', conclusion: 'skipped' }], 'passing'],
    [[{ __typename: 'CheckRun', conclusion: null }], 'pending'],
    // gh prints an unset conclusion as an empty string.
    [
      [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' }],
      'pending',
    ],
    [[{ conclusion: 'FAILURE' }], 'failing'],
    [[{ __typename: 'StatusContext', state: 'failure' }], 'failing'],
    [[{ __typename: 'StatusContext', state: 'PENDING' }], 'pending'],
    [[{ __typename: 'StatusContext', state: 'SUCCESS' }], 'passing'],
    [[{ __typename: 'StatusContext', state: 'ERROR' }], 'failing'],
    [[{ __typename: 'CheckRun', conclusion: 'cancelled' }], 'none'],
    [[{ __typename: 'CheckRun', conclusion: 'STALE' }], 'none'],
    [
      [
        { __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', name: 'route', conclusion: 'CANCELLED' },
        { __typename: 'CheckRun', name: 'old', conclusion: 'STALE' },
      ],
      'passing',
    ],
    [
      [
        { __typename: 'CheckRun', name: 'build', conclusion: null },
        { __typename: 'CheckRun', name: 'route', conclusion: 'CANCELLED' },
      ],
      'pending',
    ],
    [[{ __typename: 'CheckRun', conclusion: 'ACTION_REQUIRED' }], 'pending'],
    [[{ __typename: 'CheckRun', conclusion: 'STARTUP_FAILURE' }], 'failing'],
    [
      [
        { __typename: 'CheckRun', conclusion: null },
        { __typename: 'CheckRun', conclusion: 'TIMED_OUT' },
      ],
      'failing',
    ],
    [
      [
        { __typename: 'CheckRun', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', state: 'EXPECTED' },
      ],
      'pending',
    ],
  ])('reduces %j to %s', (rollup, expected) => {
    expect(aggregateChecks(rollup)).toBe(expected);
  });

  it('uses the latest decisive or active run per check and ignores superseded attempts', () => {
    const run = (
      conclusion: string | null,
      extra: Record<string, unknown> = {},
    ) => ({
      __typename: 'CheckRun',
      name: 'build',
      workflowName: 'CI',
      conclusion,
      ...extra,
    });

    // Rerun turned green (both chronological and reversed rollup order).
    expect(
      aggregateChecks([
        run('FAILURE', { startedAt: '2026-11-07T10:00:00Z' }),
        run('SUCCESS', { startedAt: '2026-11-07T11:00:00Z' }),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('SUCCESS', { startedAt: '2026-11-07T11:00:00Z' }),
        run('FAILURE', { startedAt: '2026-11-07T10:00:00Z' }),
      ]),
    ).toBe('passing');

    // Concurrency-cancelled run superseded by a newer passing run.
    expect(
      aggregateChecks([
        run('CANCELLED', {
          name: 'route',
          workflowName: 'Qwen Autofix',
          startedAt: '2026-12-08T08:37:46Z',
          completedAt: '2026-12-08T08:37:48Z',
          detailsUrl:
            'https://github.com/QwenLM/qwen-code/actions/runs/48021396458/job/147323092052',
        }),
        run('SUCCESS', {
          name: 'route',
          workflowName: 'Qwen Autofix',
          startedAt: '2026-12-08T08:37:52Z',
          completedAt: '2026-12-08T08:38:03Z',
          detailsUrl:
            'https://github.com/QwenLM/qwen-code/actions/runs/48021401228/job/147323107301',
        }),
      ]),
    ).toBe('passing');

    // Failed attempt currently re-running (in-progress or queued with Go zero-time).
    expect(
      aggregateChecks([
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:05:00Z',
        }),
        run('', {
          status: 'IN_PROGRESS',
          startedAt: '2026-11-07T10:06:00Z',
          completedAt: '0001-01-01T00:00:00Z',
        }),
      ]),
    ).toBe('pending');
    // Actions queued rerun (Go zero-time startedAt) beats an earlier completed
    // attempt in either rollup order via Actions job ID, while an older
    // abandoned queued job does not mask a newer failure.
    const actionsCompletedFail = run('FAILURE', {
      startedAt: '2026-11-07T10:00:00Z',
      completedAt: '2026-11-07T10:05:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
    });
    const actionsQueuedRerun = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/200',
    });
    const actionsAbandonedQueued = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/50',
    });
    expect(aggregateChecks([actionsCompletedFail, actionsQueuedRerun])).toBe(
      'pending',
    );
    expect(aggregateChecks([actionsQueuedRerun, actionsCompletedFail])).toBe(
      'pending',
    );
    expect(
      aggregateChecks([actionsCompletedFail, actionsAbandonedQueued]),
    ).toBe('failing');
    expect(
      aggregateChecks([actionsAbandonedQueued, actionsCompletedFail]),
    ).toBe('failing');

    // For non-Actions checks without job-ID evidence, an undated/zero-time
    // QUEUED run does not mask a completed FAILURE with real timestamps in
    // either rollup order.
    const extAbandonedQueued = {
      __typename: 'CheckRun',
      name: 'ext-check',
      status: 'QUEUED',
      conclusion: '',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://ci.example/runs/1',
    };
    const extCompletedFailure = {
      __typename: 'CheckRun',
      name: 'ext-check',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      startedAt: '2026-11-07T12:01:00Z',
      completedAt: '2026-11-07T12:05:00Z',
      detailsUrl: 'https://ci.example/runs/2',
    };
    expect(aggregateChecks([extAbandonedQueued, extCompletedFailure])).toBe(
      'failing',
    );
    expect(aggregateChecks([extCompletedFailure, extAbandonedQueued])).toBe(
      'failing',
    );
    // Undated concluded runs without Actions job IDs follow rollup order only
    // when appearing after a dated entry (an earlier undated pass never hides a
    // later dated failure), and undated-only pairs resolve by Actions job ID
    // regardless of order or fall back to rollup order when unkeyed.
    expect(
      aggregateChecks([
        run('FAILURE', { startedAt: '2026-11-07T10:00:00Z' }),
        run('SUCCESS'),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('SUCCESS'),
        run('FAILURE', { startedAt: '2026-11-07T10:00:00Z' }),
      ]),
    ).toBe('failing');
    expect(
      aggregateChecks([run('FAILURE'), run('', { status: 'QUEUED' })]),
    ).toBe('pending');
    // Unkeyed undated pairs fall back to rollup index in BOTH directions: the
    // dated pending-over-completed tie-break must not leak into this branch.
    expect(
      aggregateChecks([run('', { status: 'QUEUED' }), run('FAILURE')]),
    ).toBe('failing');
    const undatedJobFail = run('FAILURE', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
    });
    const undatedJobPass = run('SUCCESS', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/20/job/200',
    });
    expect(aggregateChecks([undatedJobFail, undatedJobPass])).toBe('passing');
    expect(aggregateChecks([undatedJobPass, undatedJobFail])).toBe('passing');
    // All-undated pool with no shared repo prefix: the job-ID rule does not
    // apply, so the rollup-index fallback decides in both directions.
    const undatedJobPassOtherRepo = run('SUCCESS', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/other/repo/actions/runs/20/job/200',
    });
    expect(aggregateChecks([undatedJobFail, undatedJobPassOtherRepo])).toBe(
      'passing',
    );
    expect(aggregateChecks([undatedJobPassOtherRepo, undatedJobFail])).toBe(
      'failing',
    );
    // The shared-prefix test runs over the pool left after the non-decisive
    // partition: a dated CANCELLED attempt from another repo must not defeat
    // the job-ID rule for an all-undated decisive pool.
    const datedCancelledOtherRepo = run('CANCELLED', {
      startedAt: '2026-12-08T11:00:00Z',
      detailsUrl: 'https://github.com/other/repo/actions/runs/30/job/900',
    });
    for (const perm of [
      [datedCancelledOtherRepo, undatedJobFail, undatedJobPass],
      [undatedJobFail, undatedJobPass, datedCancelledOtherRepo],
      [undatedJobPass, datedCancelledOtherRepo, undatedJobFail],
    ]) {
      expect(aggregateChecks(perm)).toBe('passing');
    }

    // Real execution timestamps beat Actions job-creation IDs when creation and
    // execution order invert (earlier-created job queued, ran later and failed).
    const invertedFailure = run('FAILURE', {
      startedAt: '2026-12-08T12:10:00Z',
      completedAt: '2026-12-08T12:15:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/800',
    });
    const invertedSuccess = run('SUCCESS', {
      startedAt: '2026-12-08T12:00:40Z',
      completedAt: '2026-12-08T12:03:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/20/job/900',
    });
    expect(aggregateChecks([invertedFailure, invertedSuccess])).toBe('failing');
    expect(aggregateChecks([invertedSuccess, invertedFailure])).toBe('failing');

    // Third-party apps without `workflowName` cannot use a forged Actions job
    // URL to jump ahead of timestamps (a newer failure wins in either order) or
    // override rollup order on a timestamp tie (`[forged, failure]` stays failing).
    const forgedSuccessEarlier = {
      __typename: 'CheckRun',
      name: 'ext-check',
      conclusion: 'SUCCESS',
      startedAt: '2026-12-08T12:00:00Z',
      detailsUrl:
        'https://github.com/o/r/actions/runs/1/job/9999999999999999999999999999999999999999',
    };
    const genuineFailureLater = {
      __typename: 'CheckRun',
      name: 'ext-check',
      conclusion: 'FAILURE',
      startedAt: '2026-12-08T12:05:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
    };
    expect(aggregateChecks([forgedSuccessEarlier, genuineFailureLater])).toBe(
      'failing',
    );
    expect(aggregateChecks([genuineFailureLater, forgedSuccessEarlier])).toBe(
      'failing',
    );
    expect(
      aggregateChecks([
        forgedSuccessEarlier,
        {
          ...genuineFailureLater,
          startedAt: '2026-12-08T12:00:00Z',
        },
      ]),
    ).toBe('failing');

    // Actions job ID settles out-of-order attempts when timestamps tie or are absent.
    expect(
      aggregateChecks([
        run('SUCCESS', {
          startedAt: '2026-11-07T10:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/20/job/200',
        }),
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
        }),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('SUCCESS', {
          startedAt: '2026-11-07T10:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
        }),
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/20/job/200',
        }),
      ]),
    ).toBe('failing');

    // Same start second without job IDs: pending beats completed in either
    // order; later completedAt beats earlier in either order.
    expect(
      aggregateChecks([
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:01Z',
        }),
        run('', {
          status: 'IN_PROGRESS',
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '0001-01-01T00:00:00Z',
        }),
      ]),
    ).toBe('pending');
    expect(
      aggregateChecks([
        run('', {
          status: 'IN_PROGRESS',
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '0001-01-01T00:00:00Z',
        }),
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:01Z',
        }),
      ]),
    ).toBe('pending');
    expect(
      aggregateChecks([
        run('SUCCESS', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:10Z',
        }),
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:05Z',
        }),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('FAILURE', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:05Z',
        }),
        run('SUCCESS', {
          startedAt: '2026-11-07T10:00:00Z',
          completedAt: '2026-11-07T10:00:10Z',
        }),
      ]),
    ).toBe('passing');

    // A later non-decisive run (`SKIPPED`, `CANCELLED`, `STALE`) never hides an
    // earlier failure or success, even with a later timestamp, higher job ID,
    // or reversed rollup order (newer non-decisive seen first).
    for (const nonDecisive of ['SKIPPED', 'CANCELLED', 'STALE']) {
      const olderFailure = run('FAILURE', {
        startedAt: '2026-11-07T10:00:00Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
      });
      const olderSuccess = run('SUCCESS', {
        startedAt: '2026-11-07T10:00:00Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/10/job/100',
      });
      const newerNonDecisive = run(nonDecisive, {
        startedAt: '2026-11-07T11:00:00Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/20/job/200',
      });
      expect(aggregateChecks([olderFailure, newerNonDecisive])).toBe('failing');
      expect(aggregateChecks([newerNonDecisive, olderFailure])).toBe('failing');
      expect(aggregateChecks([olderSuccess, newerNonDecisive])).toBe('passing');
      expect(aggregateChecks([newerNonDecisive, olderSuccess])).toBe('passing');
    }

    // Two non-decisive runs still resolve by recency.
    expect(
      aggregateChecks([
        run('CANCELLED', { startedAt: '2026-11-07T10:00:00Z' }),
        run('SKIPPED', { startedAt: '2026-11-07T11:00:00Z' }),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('SKIPPED', { startedAt: '2026-11-07T10:00:00Z' }),
        run('CANCELLED', { startedAt: '2026-11-07T11:00:00Z' }),
      ]),
    ).toBe('none');

    // Single-sided startedAt vs completedAt (e.g. Go zero-time startedAt on an
    // older completed run) still orders by timestamp in either array order.
    expect(
      aggregateChecks([
        run('SUCCESS', { startedAt: '2026-11-07T11:00:00Z' }),
        run('FAILURE', {
          startedAt: '0001-01-01T00:00:00Z',
          completedAt: '2026-11-07T10:05:00Z',
        }),
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        run('FAILURE', {
          startedAt: '0001-01-01T00:00:00Z',
          completedAt: '2026-11-07T10:05:00Z',
        }),
        run('SUCCESS', { startedAt: '2026-11-07T11:00:00Z' }),
      ]),
    ).toBe('passing');

    // Tied `completedAt` with a zero-time `startedAt` on one side: the pair the
    // pairwise reducer used to answer `passing` forward / `failing` reversed.
    // `effectiveTime = startedAt ?? completedAt` ranks the completion-only
    // SUCCESS (10:05) above the FAILURE that started at 10:00, so BOTH orders
    // are `passing` — selecting by rollup position would flip the second one.
    const tiedDoneFail = run('FAILURE', {
      startedAt: '2026-11-07T10:00:00Z',
      completedAt: '2026-11-07T10:05:00Z',
    });
    const tiedDonePass = run('SUCCESS', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '2026-11-07T10:05:00Z',
    });
    expect(aggregateChecks([tiedDoneFail, tiedDonePass])).toBe('passing');
    expect(aggregateChecks([tiedDonePass, tiedDoneFail])).toBe('passing');

    // Three-entry order-independence across all 6 permutations:
    // 1) Creation-vs-execution inversion plus a middle-ID zero-time QUEUED run:
    //    Q (job 850 < max dated job 900) must not supersede F (started 12:10);
    //    Q2 (job 950 > max dated job 900) supersedes in every permutation.
    const permute3 = <T>(a: T, b: T, c: T): Array<[T, T, T]> => [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    const triFail = run('FAILURE', {
      startedAt: '2026-12-08T12:10:00Z',
      completedAt: '2026-12-08T12:15:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/10/job/800',
    });
    const triPass = run('SUCCESS', {
      startedAt: '2026-12-08T12:00:00Z',
      completedAt: '2026-12-08T12:03:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/20/job/900',
    });
    const triQueuedMid = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/15/job/850',
    });
    const triQueuedNewest = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/25/job/950',
    });
    for (const perm of permute3(triFail, triPass, triQueuedMid)) {
      expect(aggregateChecks(perm)).toBe('failing');
    }
    for (const perm of permute3(triFail, triPass, triQueuedNewest)) {
      expect(aggregateChecks(perm)).toBe('pending');
    }

    // 1b) An undated entry that already CONCLUDED never out-ranks a dated
    //     failure, even with a higher same-repo Actions job ID: only undated
    //     *pending* reruns may supersede. Both orders must stay failing.
    const undatedConcludedNewerJob = run('SUCCESS', {
      status: 'COMPLETED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/30/job/900',
    });
    expect(aggregateChecks([triFail, undatedConcludedNewerJob])).toBe(
      'failing',
    );
    expect(aggregateChecks([undatedConcludedNewerJob, triFail])).toBe(
      'failing',
    );
    // Control: the same job ID as a *pending* rerun does supersede.
    expect(
      aggregateChecks([
        triFail,
        run('', {
          status: 'QUEUED',
          startedAt: '0001-01-01T00:00:00Z',
          completedAt: '0001-01-01T00:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/30/job/900',
        }),
      ]),
    ).toBe('pending');

    // 1c) A zero-time CONCLUDED same-repo Actions entry with a job ID *below*
    //     the dated maximum must not win by rollup position either: the
    //     same-repo skip keeps all 6 permutations failing.
    const undatedConcludedOlderJob = run('SUCCESS', {
      status: 'COMPLETED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/5/job/700',
    });
    for (const perm of permute3(triFail, triPass, undatedConcludedOlderJob)) {
      expect(aggregateChecks(perm)).toBe('failing');
    }

    // 1d) When the dated attempts share no single repo prefix there is no
    //     "same-repo" classification to apply, so an undated concluded entry
    //     falls back to the rollup-index rule and wins only when it appears
    //     after the dated winner. Putting the dated attempts back into one
    //     repo restores the outright skip in all 6 permutations.
    const crossRepoPass = run('SUCCESS', {
      startedAt: '2026-12-08T12:00:00Z',
      completedAt: '2026-12-08T12:03:00Z',
      detailsUrl: 'https://github.com/other/repo/actions/runs/20/job/900',
    });
    const undatedConcludedCrossPool = run('SUCCESS', {
      status: 'COMPLETED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/30/job/950',
    });
    // All 6 permutations, keyed on the dated winner's position rather than on
    // `dated[0]`: `triFail` (12:10) wins the dated pool in every order, so the
    // undated entry supersedes exactly when it sits after that winner.
    for (const perm of permute3(
      triFail,
      crossRepoPass,
      undatedConcludedCrossPool,
    )) {
      expect(aggregateChecks(perm)).toBe(
        perm.indexOf(undatedConcludedCrossPool) > perm.indexOf(triFail)
          ? 'passing'
          : 'failing',
      );
    }
    for (const perm of permute3(
      triFail,
      run('SUCCESS', {
        startedAt: '2026-12-08T12:00:00Z',
        completedAt: '2026-12-08T12:03:00Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/20/job/900',
      }),
      undatedConcludedCrossPool,
    )) {
      expect(aggregateChecks(perm)).toBe('failing');
    }

    // 1e) Pending mirror of 1d: a cross-repo zero-time QUEUED rerun must not
    //     supersede a same-repo dated failure even with a higher job ID, in
    //     either order. The same job ID inside the dated pool's repo does
    //     supersede, so the repo-prefix conjunct is what blocks it.
    const crossRepoQueued = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/other/repo/actions/runs/30/job/950',
    });
    expect(aggregateChecks([triFail, crossRepoQueued])).toBe('failing');
    expect(aggregateChecks([crossRepoQueued, triFail])).toBe('failing');
    const sameRepoQueued = run('', {
      status: 'QUEUED',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      detailsUrl: 'https://github.com/o/r/actions/runs/30/job/950',
    });
    expect(aggregateChecks([triFail, sameRepoQueued])).toBe('pending');
    expect(aggregateChecks([sameRepoQueued, triFail])).toBe('pending');

    // 2) Mixed startedAt + zero-time completedAt across 3 entries resolves
    //    transitively by `startedAt ?? completedAt` in all 6 permutations.
    const w2Fail = run('FAILURE', {
      startedAt: '2026-12-08T10:00:00Z',
      completedAt: '2026-12-08T10:10:00Z',
    });
    const w2Pass = run('SUCCESS', {
      startedAt: '2026-12-08T10:05:00Z',
      completedAt: '2026-12-08T10:06:00Z',
    });
    const w2DoneOnlyPass = run('SUCCESS', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '2026-12-08T10:08:00Z',
    });
    for (const perm of permute3(w2Fail, w2Pass, w2DoneOnlyPass)) {
      expect(aggregateChecks(perm)).toBe('passing');
    }
    const w2DoneOnlyFail = run('FAILURE', {
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '2026-12-08T10:08:00Z',
    });
    for (const perm of permute3(
      run('SUCCESS', {
        startedAt: '2026-12-08T10:00:00Z',
        completedAt: '2026-12-08T10:10:00Z',
      }),
      w2Pass,
      w2DoneOnlyFail,
    )) {
      expect(aggregateChecks(perm)).toBe('failing');
    }

    // A queued non-Actions retry without `startedAt` preserves an earlier dated
    // `SUCCESS` in both orders until it emits a real `startedAt`.
    const extDatedPass = {
      __typename: 'CheckRun',
      name: 'ext-check',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2026-11-07T12:01:00Z',
      completedAt: '2026-11-07T12:05:00Z',
      detailsUrl: 'https://ci.example/runs/2',
    };
    expect(aggregateChecks([extDatedPass, extAbandonedQueued])).toBe('passing');
    expect(aggregateChecks([extAbandonedQueued, extDatedPass])).toBe('passing');

    // Malformed entries in raw rollups (e.g. from parseGhPrList) do not throw.
    expect(
      aggregateChecks([
        null as unknown as Record<string, unknown>,
        'junk' as unknown as Record<string, unknown>,
        {
          __typename: 'StatusContext',
          context: 'bad-state',
          state: 123 as unknown as string,
        },
        run('SUCCESS'),
      ]),
    ).toBe('pending');
    expect(
      aggregateChecks([
        null as unknown as Record<string, unknown>,
        [] as unknown as Record<string, unknown>,
        run('SUCCESS'),
      ]),
    ).toBe('passing');

    // Different workflows, different non-Actions apps (by detailsUrl host),
    // and CheckRun vs StatusContext stay independent; same-host retries still
    // collapse.
    expect(
      aggregateChecks([
        run('FAILURE', { workflowName: 'CI', name: 'build' }),
        run('SUCCESS', { workflowName: 'Nightly', name: 'build' }),
      ]),
    ).toBe('failing');
    expect(
      aggregateChecks([
        {
          __typename: 'CheckRun',
          name: 'build',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T09:00:00Z',
          detailsUrl: 'https://app-a.example/run/1',
        },
        {
          __typename: 'CheckRun',
          name: 'build',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T09:05:00Z',
          detailsUrl: 'https://app-b.example/run/2',
        },
      ]),
    ).toBe('failing');
    expect(
      aggregateChecks([
        {
          __typename: 'CheckRun',
          name: 'build',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T09:00:00Z',
          detailsUrl: 'https://app-a.example/run/1',
        },
        {
          __typename: 'CheckRun',
          name: 'build',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T09:05:00Z',
          detailsUrl: 'https://APP-A.EXAMPLE/run/2',
        },
      ]),
    ).toBe('passing');
    // Name-only fallback (`check:\0name`) still folds retries when a third-party
    // check omits both `workflowName` and `detailsUrl`.
    const namelessAppFail = {
      __typename: 'CheckRun',
      name: 'third-party-lint',
      conclusion: 'FAILURE',
      startedAt: '2026-12-08T09:00:00Z',
    };
    const namelessAppPass = {
      __typename: 'CheckRun',
      name: 'third-party-lint',
      conclusion: 'SUCCESS',
      startedAt: '2026-12-08T09:05:00Z',
    };
    expect(aggregateChecks([namelessAppFail, namelessAppPass])).toBe('passing');
    expect(aggregateChecks([namelessAppPass, namelessAppFail])).toBe('passing');
    expect(
      aggregateChecks([
        { __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' },
      ]),
    ).toBe('failing');
    // StatusContext updates take the latest startedAt (gh JSON) or createdAt
    // (raw GraphQL), in either rollup order.
    expect(
      aggregateChecks([
        {
          __typename: 'StatusContext',
          context: 'Approval gate',
          state: 'FAILURE',
          startedAt: '2026-11-07T10:00:00Z',
        },
        {
          __typename: 'StatusContext',
          context: 'Approval gate',
          state: 'SUCCESS',
          startedAt: '2026-11-07T11:00:00Z',
        },
      ]),
    ).toBe('passing');
    expect(
      aggregateChecks([
        {
          __typename: 'StatusContext',
          context: 'Approval gate',
          state: 'SUCCESS',
          createdAt: '2026-11-07T11:00:00Z',
        },
        {
          __typename: 'StatusContext',
          context: 'Approval gate',
          state: 'FAILURE',
          createdAt: '2026-11-07T10:00:00Z',
        },
      ]),
    ).toBe('passing');
  });
});

function ghPrView(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://github.com/o/r/pull/7',
    title: 'Fix the build',
    headRefOid: 'abc123',
    mergeable: 'MERGEABLE',
    state: 'OPEN',
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
    ],
    ...overrides,
  };
}

describe('parseGhPrView', () => {
  const parse = (overrides: Record<string, unknown> = {}) =>
    parseGhPrView(JSON.stringify(ghPrView(overrides)));

  it('maps the view to the watch shape', () => {
    expect(parse()).toEqual({
      url: 'https://github.com/o/r/pull/7',
      title: 'Fix the build',
      headSha: 'abc123',
      state: 'open',
      mergeable: 'mergeable',
      checks: 'passing',
      failingChecks: [],
      pendingChecks: [],
      checkEntries: [{ name: 'lint', status: 'success' }],
    });
  });

  it.each([
    ['OPEN', 'open'],
    ['MERGED', 'merged'],
    ['CLOSED', 'closed'],
    ['closed', 'closed'],
  ])('maps state %s to %s', (state, expected) => {
    expect(parse({ state }).state).toBe(expected);
  });

  it('maps CONFLICTING and leaves UNKNOWN or anything else absent', () => {
    expect(parse({ mergeable: 'CONFLICTING' }).mergeable).toBe('conflicting');
    expect(parse({ mergeable: 'mergeable' }).mergeable).toBe('mergeable');
    for (const mergeable of ['UNKNOWN', undefined, null, 'clean', 3]) {
      const view = parse({ mergeable });
      expect(view).not.toHaveProperty('mergeable');
    }
  });

  it('names the failing checks as GitHub labels them, in rollup order, once each, capped', () => {
    const view = parse({
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'zeta', conclusion: 'FAILURE' },
        { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR' },
        {
          __typename: 'CheckRun',
          name: 'zeta',
          workflowName: 'Nightly',
          conclusion: 'ACTION_REQUIRED',
        },
        {
          __typename: 'CheckRun',
          name: 'route',
          workflowName: 'Qwen Autofix',
          conclusion: 'CANCELLED',
        },
        { __typename: 'CheckRun', name: 'old', conclusion: 'STALE' },
        { __typename: 'CheckRun', name: 'e2e', conclusion: null },
        { __typename: 'CheckRun', conclusion: 'FAILURE' },
        // Failing but nameless: they count towards `checks`, unnamed.
        { __typename: 'CheckRun', name: '', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: '', state: 'FAILURE' },
        {
          __typename: 'CheckRun',
          name: 'alpha',
          workflowName: '',
          conclusion: 'TIMED_OUT',
        },
        { __typename: 'CheckRun', name: 'zeta', conclusion: 'FAILURE' },
        null,
        'junk',
      ],
    });
    expect(view.checks).toBe('failing');
    expect(view.failingChecks).toEqual(['zeta', 'ci/legacy', 'alpha']);
    expect(view.awaitingApprovalChecks).toEqual(['Nightly / zeta']);
    // Nameless failures still count towards failingChecksTotal even when unnamed.
    expect(view.failingChecksTotal).toBe(6);
    expect(view.pendingChecks).toEqual(['e2e']);

    // Nameless failures alone still fail the head, with nothing to name, and
    // a later nameless success cannot overwrite them.
    for (const entry of [
      { __typename: 'CheckRun', name: '', conclusion: 'FAILURE' },
      { __typename: 'StatusContext', context: '', state: 'FAILURE' },
    ]) {
      const nameless = parse({
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
          entry,
          { __typename: 'CheckRun', name: '', conclusion: 'SUCCESS' },
        ],
      });
      expect(nameless.checks).toBe('failing');
      expect(nameless.failingChecks).toEqual([]);
      expect(nameless.failingChecksTotal).toBe(1);
    }

    // The cap is pinned, not derived from the constant it is checked by.
    expect(GITHUB_PR_VIEW_FAILING_CHECKS_MAX).toBe(20);
    const many = parse({
      statusCheckRollup: Array.from(
        { length: GITHUB_PR_VIEW_FAILING_CHECKS_MAX + 1 },
        (_, i) => ({
          __typename: 'CheckRun',
          name: `job-${i}`,
          conclusion: 'FAILURE',
        }),
      ),
    });
    expect(many.failingChecks).toEqual(
      Array.from({ length: 20 }, (_, i) => `job-${i}`),
    );
  });

  it('names pending checks independently of failing checks, with exact totals and a capped list', () => {
    const mixed = parse({
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE' },
        {
          __typename: 'CheckRun',
          name: 'unit',
          workflowName: 'CI',
          conclusion: null,
        },
        {
          __typename: 'StatusContext',
          context: 'ci/legacy',
          state: 'PENDING',
        },
        {
          __typename: 'StatusContext',
          context: 'ci/expected',
          state: 'EXPECTED',
        },
        {
          __typename: 'CheckRun',
          name: 'unit',
          workflowName: 'CI',
          conclusion: null,
        },
        { __typename: 'CheckRun', conclusion: null },
      ],
    });
    expect(mixed.checks).toBe('failing');
    expect(mixed.failingChecks).toEqual(['lint']);
    expect(mixed.pendingChecks).toEqual([
      'CI / unit',
      'ci/legacy',
      'ci/expected',
    ]);
    expect(mixed.pendingChecksTotal).toBe(4);

    expect(GITHUB_PR_VIEW_PENDING_CHECKS_MAX).toBe(20);
    const many = parse({
      statusCheckRollup: Array.from({ length: 21 }, (_, i) => ({
        __typename: 'CheckRun',
        name: `job-${i}`,
        workflowName: 'CI',
        status: 'QUEUED',
        conclusion: null,
      })),
    });
    expect(many.pendingChecks).toHaveLength(20);
    expect(many.pendingChecksTotal).toBe(21);
  });

  it('drops a failed or cancelled attempt once a newer rerun succeeds or is in progress', () => {
    const recovered = parse({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
        },
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:10:00Z',
        },
        {
          __typename: 'CheckRun',
          name: 'route',
          workflowName: 'Qwen Autofix',
          conclusion: 'CANCELLED',
          startedAt: '2026-12-08T08:37:46Z',
        },
        {
          __typename: 'CheckRun',
          name: 'route',
          workflowName: 'Qwen Autofix',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:37:52Z',
        },
      ],
    });
    expect(recovered.checks).toBe('passing');
    expect(recovered.failingChecks).toEqual([]);
    expect(recovered.failingChecksTotal).toBeUndefined();
    expect(recovered.pendingChecks).toEqual([]);
    expect(recovered.pendingChecksTotal).toBeUndefined();

    const rerunning = parse({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
          completedAt: '2026-12-08T08:05:00Z',
        },
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          status: 'IN_PROGRESS',
          conclusion: '',
          startedAt: '2026-12-08T08:06:00Z',
          completedAt: '0001-01-01T00:00:00Z',
        },
      ],
    });
    expect(rerunning.checks).toBe('pending');
    expect(rerunning.failingChecks).toEqual([]);
    expect(rerunning.pendingChecks).toEqual(['CI / build']);

    const unknownTypename = parse({
      statusCheckRollup: [
        42,
        null,
        { __typename: 'Mystery' },
        {
          __typename: 'CheckRun',
          name: 'ok',
          workflowName: 'CI',
          status: 'IN_PROGRESS',
          conclusion: '',
        },
      ],
    });
    expect(unknownTypename.checks).toBe('pending');
    expect(unknownTypename.pendingChecks).toEqual(['CI / ok']);
    expect(unknownTypename.pendingChecksTotal).toBeUndefined();

    const unknownWithPassing = parse({
      statusCheckRollup: [
        { __typename: 'Mystery' },
        {
          __typename: 'CheckRun',
          name: 'ok',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
        },
      ],
    });
    expect(unknownWithPassing.checks).toBe('passing');
    expect(unknownWithPassing.pendingChecks).toEqual([]);
    expect(unknownWithPassing.pendingChecksTotal).toBeUndefined();

    const maskedBySkip = parse({
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
        },
        {
          __typename: 'CheckRun',
          name: 'build',
          workflowName: 'CI',
          conclusion: 'SKIPPED',
          startedAt: '2026-12-08T08:10:00Z',
        },
      ],
    });
    expect(maskedBySkip.checks).toBe('failing');
    expect(maskedBySkip.failingChecks).toEqual(['CI / build']);

    // A superseded failure must not inflate failingChecksTotal past the cap.
    const cappedAfterRerun = parse({
      statusCheckRollup: [
        ...Array.from({ length: 21 }, (_, i) => ({
          __typename: 'CheckRun',
          name: `job-${i}`,
          workflowName: 'CI',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
        })),
        {
          __typename: 'CheckRun',
          name: 'job-0',
          workflowName: 'CI',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:10:00Z',
        },
      ],
    });
    expect(cappedAfterRerun.checks).toBe('failing');
    expect(cappedAfterRerun.failingChecks).toHaveLength(20);
    expect(cappedAfterRerun.failingChecks).not.toContain('CI / job-0');
    expect(cappedAfterRerun.failingChecksTotal).toBeUndefined();
  });

  it('drops entries gh would never print instead of failing the view', () => {
    const view = parse({
      statusCheckRollup: [
        [],
        { __typename: 'CheckRun', name: 'odd', conclusion: 7 },
        { __typename: 'StatusContext', context: 'odd', state: false },
        { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' },
      ],
    });
    expect(view.checks).toBe('passing');
  });

  it('reports no checks and an empty title as such', () => {
    const view = parse({ statusCheckRollup: undefined, title: undefined });
    expect(view.checks).toBe('none');
    expect(view.title).toBe('');
  });

  it.each([
    ['[]', 'expected a JSON object'],
    ['null', 'expected a JSON object'],
    [JSON.stringify(ghPrView({ url: '' })), 'missing url'],
    [JSON.stringify(ghPrView({ headRefOid: undefined })), 'missing headRefOid'],
    [JSON.stringify(ghPrView({ state: 'DRAFT' })), 'unknown state'],
  ])('rejects %s', (stdout, message) => {
    expect(() => parseGhPrView(stdout)).toThrow(message);
  });
});

describe('fetchGitHubPullRequestView', () => {
  const tmp = useTmpDir('github-pr-view-test-');
  const url = 'https://github.com/o/r/pull/7';
  /** An env whose PATH resolves gh, so no fallback binary is reported. */
  const ghOnPath = () => ({
    PATH: path.dirname(fakeGh(path.join(tmp.dir, 'bin'))),
  });

  it('views the PR by URL from the given directory', async () => {
    mockGhSuccess(ghPrView());

    const result = await fetchGitHubPullRequestView(url, tmp.dir, {
      GH_TOKEN: 'workspace-token',
      GH_REPO: 'other/repo',
    });

    expect(result).toEqual({
      kind: 'ok',
      view: expect.objectContaining({ headSha: 'abc123', state: 'open' }),
    });
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      [
        'pr',
        'view',
        url,
        '--json',
        'url,title,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,isDraft,reviewDecision,state,statusCheckRollup',
      ],
      expect.objectContaining({
        cwd: tmp.dir,
        timeout: 10_000,
        env: expect.objectContaining({ GH_TOKEN: 'workspace-token' }),
      }),
      expect.any(Function),
    );
    // ghEnv strips repository selectors: only the URL names the PR.
    const options = mockExecFile.mock.calls[0]?.[2] as {
      env: Record<string, string | undefined>;
    };
    expect(options.env).not.toHaveProperty('GH_REPO');
  });

  it.each(['github.com:8443', 'ghe:80', '[::1]:8443'])(
    'pins the port for a single PR view on %s',
    async (host) => {
      mockGhSuccess(ghPrView());
      await fetchGitHubPullRequestView(
        `https://user:pw@${host}/o/r/pull/7/files?x=1#y`,
        tmp.dir,
      );
      expect(mockExecFile.mock.calls[0]?.[1]).toEqual([
        'pr',
        'view',
        '7',
        '--repo',
        `${host}/o/r`,
        '--json',
        expect.any(String),
      ]);
    },
  );

  it.each([
    [
      'https://github.com/O.rg/R_e-po/pull/7.diff',
      'https://github.com/O.rg/R_e-po/pull/7',
    ],
    [
      'HTTP://GHE.example.com/o/r/pull/12.patch',
      'http://ghe.example.com/o/r/pull/12',
    ],
    ['https://www.github.com/o/r/pull/7/', 'https://www.github.com/o/r/pull/7'],
    ['https://github.com/o/r/pull/007', 'https://github.com/o/r/pull/7'],
  ])('hands gh the rebuilt URL for %s', async (input, expected) => {
    mockGhSuccess(ghPrView());
    await fetchGitHubPullRequestView(input, tmp.dir);
    expect(mockExecFile.mock.calls[0]?.[1]).toEqual([
      'pr',
      'view',
      expected,
      '--json',
      'url,title,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,isDraft,reviewDecision,state,statusCheckRollup',
    ]);
  });

  it.each([
    '-R',
    '--repo=o/r',
    '7',
    'github.com/o/r/pull/7',
    'ftp://h/o/r/pull/7',
    'https://github.com/o/r/issues/7',
    'https://github.com/o/r',
    'https://github.com/o/r/PULL/7',
    'https://github.com/o/r/pull/0',
    'https://github.com/o/r/pull/000',
    'https://github.com/o/r/pull/abc',
    'https://github.com/o/r/pull/7x',
    'https://github.com/o%2Fx/r/pull/7',
    'https://github.com/o/r/pull/99999999999999999999',
  ])('refuses %s without spawning gh', async (bad) => {
    // A spawn would succeed, so a missing guard fails fast instead of hanging.
    mockGhSuccess(ghPrView());
    expect(pullRequestViewUrl(bad)).toBeUndefined();
    const result = await fetchGitHubPullRequestView(bad, tmp.dir);
    expect(result).toEqual({
      kind: 'failed',
      reason: 'not_a_pr_url',
      message: 'not a pull request URL',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a working directory that is a file without spawning gh', async () => {
    const file = path.join(tmp.dir, 'file');
    fs.writeFileSync(file, '');
    mockGhSuccess(ghPrView());
    expect(await fetchGitHubPullRequestView(url, file)).toEqual({
      kind: 'failed',
      reason: 'cwd_missing',
      message: 'gh pr view working directory is not a directory',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a working directory that does not exist without spawning gh', async () => {
    mockGhSuccess(ghPrView());
    const result = await fetchGitHubPullRequestView(
      url,
      path.join(tmp.dir, 'gone'),
    );
    expect(result).toEqual({
      kind: 'failed',
      reason: 'cwd_missing',
      message: 'gh pr view working directory does not exist',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a working directory below a file as missing', async () => {
    const file = path.join(tmp.dir, 'file');
    fs.writeFileSync(file, '');
    mockGhSuccess(ghPrView());
    expect(
      await fetchGitHubPullRequestView(url, path.join(file, 'sub')),
    ).toEqual({
      kind: 'failed',
      reason: 'cwd_missing',
      message: 'gh pr view working directory does not exist',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  // Creating a symlink needs a privilege Windows runners may lack.
  it.skipIf(process.platform === 'win32')(
    'names a working directory that cannot be inspected, without spawning gh',
    async () => {
      const loop = path.join(tmp.dir, 'loop');
      fs.symlinkSync(loop, loop);
      mockGhSuccess(ghPrView());
      expect(await fetchGitHubPullRequestView(url, loop)).toEqual({
        kind: 'failed',
        reason: 'cwd_unusable',
        message: 'gh pr view working directory cannot be inspected (ELOOP)',
      });
      expect(mockExecFile).not.toHaveBeenCalled();
    },
  );

  it('names a working directory that cannot be entered, without spawning gh', async () => {
    mockGhSuccess(ghPrView());
    fsControl.accessError = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    fsControl.accessPath = tmp.dir;
    try {
      expect(await fetchGitHubPullRequestView(url, tmp.dir)).toEqual({
        kind: 'failed',
        reason: 'cwd_unusable',
        message: 'gh pr view working directory cannot be entered (EACCES)',
      });
    } finally {
      fsControl.accessError = undefined;
      fsControl.accessPath = undefined;
    }
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('resolves a relative PATH entry against the given directory', async () => {
    fakeGh(path.join(tmp.dir, 'bin'));
    const home = path.join(tmp.dir, 'home');
    fakeGh(path.join(home, '.local', 'bin'));
    mockGhSuccess(ghPrView());

    await fetchGitHubPullRequestView(url, tmp.dir, { PATH: 'bin', HOME: home });

    // Literal: the fallback would also match a looser matcher.
    expect(mockExecFile.mock.calls[0]?.[0]).toBe('gh');
  });

  it('maps a missing gh to cli_unavailable', async () => {
    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    expect(await fetchGitHubPullRequestView(url, tmp.dir)).toEqual({
      kind: 'cli_unavailable',
    });
  });

  it("passes gh's stderr through and names the view command on a timeout", async () => {
    const env = ghOnPath();
    mockExecError('Command failed', {
      stderr: 'GraphQL: Could not resolve to a PullRequest\n',
    });
    expect(await fetchGitHubPullRequestView(url, tmp.dir, env)).toEqual({
      kind: 'failed',
      reason: 'gh_failed',
      message: 'GraphQL: Could not resolve to a PullRequest',
    });

    mockExecError('Command failed: gh pr view', {
      killed: true,
      code: null,
      signal: 'SIGTERM',
    });
    expect(await fetchGitHubPullRequestView(url, tmp.dir, env)).toEqual({
      kind: 'failed',
      reason: 'timed_out',
      message: 'gh pr view timed out after 10s',
    });
  });

  it('reports the fallback binary on a spawn failure', async () => {
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockExecError('spawn EACCES', { code: 'EACCES' });

    const result = await fetchGitHubPullRequestView(url, tmp.dir, {
      PATH: '/nonexistent',
      HOME: home,
    });

    expect(result).toMatchObject({
      kind: 'failed',
      reason: 'gh_failed',
      binary,
    });
  });

  it('fails on output it cannot parse without naming the binary', async () => {
    // A fallback binary is in play, so only the parse path can omit it.
    const home = path.join(tmp.dir, 'home');
    fakeGh(path.join(home, '.local', 'bin'));
    mockStdout('not json');
    const result = await fetchGitHubPullRequestView(url, tmp.dir, {
      PATH: '/nonexistent',
      HOME: home,
    });
    expect(result).toMatchObject({ kind: 'failed', reason: 'unparsable' });
    expect(result).not.toHaveProperty('binary');
  });
});

describe('parseGhPrFiles', () => {
  const ghPrFiles = (overrides: Record<string, unknown> = {}) => ({
    files: [
      { path: 'src/a.ts', additions: 10, deletions: 2 },
      { path: 'src/b.ts', additions: 0, deletions: 5 },
    ],
    additions: 10,
    deletions: 7,
    headRefOid: 'abc1234',
    ...overrides,
  });
  const parse = (overrides: Record<string, unknown> = {}) =>
    parseGhPrFiles(JSON.stringify(ghPrFiles(overrides)));

  it('maps files, totals and head sha', () => {
    expect(parse()).toEqual({
      files: [
        { path: 'src/a.ts', additions: 10, deletions: 2 },
        { path: 'src/b.ts', additions: 0, deletions: 5 },
      ],
      hiddenCount: 0,
      additions: 10,
      deletions: 7,
      headSha: 'abc1234',
    });
  });

  it('caps the file list and reports hiddenCount while keeping PR-wide totals', () => {
    const files = Array.from({ length: GITHUB_PR_FILES_MAX + 5 }, (_, i) => ({
      path: `src/f${i}.ts`,
      additions: 1,
      deletions: 0,
    }));
    const result = parse({ files, additions: 9999, deletions: 8888 });
    expect(result.files).toHaveLength(GITHUB_PR_FILES_MAX);
    expect(result.hiddenCount).toBe(5);
    expect(result.additions).toBe(9999);
    expect(result.deletions).toBe(8888);
  });

  it('reports hiddenCount from changedFiles when gh truncates below the code cap', () => {
    // gh itself caps the files array (100 rows on current CLI) well below
    // GITHUB_PR_FILES_MAX, so the hidden count must come from changedFiles,
    // not from the parsed row count. Reproduces a 165-file PR listing 100.
    const files = Array.from({ length: 100 }, (_, i) => ({
      path: `src/f${i}.ts`,
      additions: 1,
      deletions: 0,
    }));
    const result = parse({ files, changedFiles: 165, additions: 12291 });
    expect(result.files).toHaveLength(100);
    expect(result.hiddenCount).toBe(65);
    expect(result.additions).toBe(12291);
  });

  it('sums parsed rows when gh omits the PR-wide totals', () => {
    const result = parse({ additions: undefined, deletions: undefined });
    expect(result.additions).toBe(10);
    expect(result.deletions).toBe(7);
  });

  it('skips malformed rows and normalizes negative or non-numeric counts', () => {
    const result = parse({
      files: [
        null,
        { path: '', additions: 1, deletions: 1 },
        { additions: 1, deletions: 1 },
        { path: 'ok.ts', additions: -3, deletions: 'x' },
      ],
      additions: undefined,
      deletions: undefined,
    });
    expect(result.files).toEqual([
      { path: 'ok.ts', additions: 0, deletions: 0 },
    ]);
  });

  it('defaults a missing head sha to an empty string', () => {
    const result = parse({ headRefOid: undefined });
    expect(result.headSha).toBe('');
  });

  it.each([
    ['a JSON array', '[]'],
    ['null', 'null'],
    ['a missing files array', JSON.stringify({ additions: 1 })],
    ['invalid JSON', 'not json'],
  ])('throws on %s', (_label, stdout) => {
    expect(() => parseGhPrFiles(stdout)).toThrow();
  });
});

describe('fetchGitHubPullRequestFiles', () => {
  const tmp = useTmpDir('github-prs-files-');

  it('returns not_a_repo outside a git repository', async () => {
    const result = await fetchGitHubPullRequestFiles(tmp.dir, 1);
    expect(result).toEqual({ kind: 'not_a_repo' });
  });

  it('reads a named repository outside any git repository, as its siblings do', async () => {
    // The changed-files pane of a workspace that is not a checkout must not
    // stay empty while the list and issues wrappers with the same repo answer.
    mockGhSuccess(
      {
        files: [{ path: 'a.ts', additions: 3, deletions: 1 }],
        additions: 3,
        deletions: 1,
        headRefOid: 'deadbee',
      },
      [
        'pr',
        'view',
        '7',
        '--json',
        'files,additions,deletions,headRefOid,changedFiles,id,url',
        '--repo',
        'o/r',
      ],
    );

    const result = await fetchGitHubPullRequestFiles(
      tmp.dir,
      7,
      undefined,
      'o/r',
    );

    expect(result).toMatchObject({ kind: 'ok' });
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      expect.arrayContaining(['--repo', 'o/r']),
      expect.objectContaining({ cwd: tmp.dir }),
      expect.any(Function),
    );
  });

  it('rejects a non-positive or non-integer number before spawning', async () => {
    const repo = tmp.repo();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const result = await fetchGitHubPullRequestFiles(repo, bad);
      expect(result).toMatchObject({ kind: 'failed' });
    }
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('requests the files field set by number and parses the result', async () => {
    const repo = tmp.repo();
    mockGhSuccess(
      {
        files: [{ path: 'a.ts', additions: 3, deletions: 1 }],
        additions: 3,
        deletions: 1,
        headRefOid: 'deadbee',
      },
      [
        'pr',
        'view',
        '7',
        '--json',
        'files,additions,deletions,headRefOid,changedFiles,id,url',
      ],
    );
    const result = await fetchGitHubPullRequestFiles(repo, 7);
    expect(result).toMatchObject({
      kind: 'ok',
      files: {
        files: [{ path: 'a.ts', additions: 3, deletions: 1 }],
        additions: 3,
        deletions: 1,
        headSha: 'deadbee',
      },
    });
  });

  it('resolves the number in the bound PR repository via --repo', async () => {
    const repo = tmp.repo();
    mockGhSuccess({ files: [], additions: 0, deletions: 0, changedFiles: 0 }, [
      'pr',
      'view',
      '7',
      '--json',
      'files,additions,deletions,headRefOid,changedFiles,id,url',
      '--repo',
      'other/repo',
    ]);
    const result = await fetchGitHubPullRequestFiles(
      repo,
      7,
      undefined,
      'other/repo',
    );
    expect(result).toMatchObject({ kind: 'ok' });
  });

  it('carries the Enterprise host through to gh --repo', async () => {
    const repo = tmp.repo();
    mockGhSuccess({ files: [], additions: 0, deletions: 0, changedFiles: 0 }, [
      'pr',
      'view',
      '7',
      '--json',
      'files,additions,deletions,headRefOid,changedFiles,id,url',
      '--repo',
      'ghe.corp/other/repo',
    ]);
    const result = await fetchGitHubPullRequestFiles(
      repo,
      7,
      undefined,
      'ghe.corp/other/repo',
    );
    expect(result).toMatchObject({ kind: 'ok' });
  });

  it('accepts a host:port slug in gh --repo', async () => {
    const repo = tmp.repo();
    mockGhSuccess({ files: [], additions: 0, deletions: 0, changedFiles: 0 }, [
      'pr',
      'view',
      '7',
      '--json',
      'files,additions,deletions,headRefOid,changedFiles,id,url',
      '--repo',
      'ghe.corp:8443/other/repo',
    ]);
    const result = await fetchGitHubPullRequestFiles(
      repo,
      7,
      undefined,
      'ghe.corp:8443/other/repo',
    );
    expect(result).toMatchObject({ kind: 'ok' });
  });

  it('rejects a malformed repo slug before spawning gh', async () => {
    const repo = tmp.repo();
    for (const bad of [
      '--upload-pack=evil',
      '-owner/repo',
      '-ghe.corp/o/r',
      'owner/repo/extra',
      'ghe.corp/o/r/extra',
      'ghe.corp:80:90/o/r',
      'owner repo',
      'https://github.com/o/r',
      'https://ghe.corp/o/r',
      'owner/',
    ]) {
      const result = await fetchGitHubPullRequestFiles(repo, 7, undefined, bad);
      expect(result).toMatchObject({
        kind: 'failed',
        message: 'invalid pull request repository',
        reason: 'invalid_repo',
      });
    }
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('maps a missing gh binary to cli_unavailable', async () => {
    const repo = tmp.repo();
    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    const result = await fetchGitHubPullRequestFiles(repo, 7);
    expect(result).toEqual({ kind: 'cli_unavailable' });
  });

  it('maps a gh failure to failed with the redacted message', async () => {
    const repo = tmp.repo();
    mockExecError('Command failed: gh pr view 7', {
      stderr: 'could not resolve to a Pull Request',
    });
    const result = await fetchGitHubPullRequestFiles(repo, 7);
    expect(result).toMatchObject({
      kind: 'failed',
      message: 'could not resolve to a Pull Request',
      gitRoot: repo,
    });
  });

  it('maps a timeout to failed naming the timeout', async () => {
    const repo = tmp.repo();
    mockExecError('Command failed: gh pr view 7', { killed: true });
    const result = await fetchGitHubPullRequestFiles(repo, 7);
    expect(result).toMatchObject({
      kind: 'failed',
      message: 'gh pr view timed out after 10s',
    });
  });

  it('maps output it cannot parse to failed', async () => {
    const repo = tmp.repo();
    mockStdout('not json');
    const result = await fetchGitHubPullRequestFiles(repo, 7);
    expect(result).toMatchObject({ kind: 'failed', gitRoot: repo });
  });

  it('runs gh at the git root with the scrubbed workspace env', async () => {
    const repo = tmp.repo();
    const seen: {
      cwd?: string;
      env?: Record<string, string | undefined>;
    } = {};
    mockExec((cb, _args, opts) => {
      const options = opts as {
        cwd?: string;
        env?: Record<string, string | undefined>;
      };
      seen.cwd = options.cwd;
      seen.env = options.env;
      cb(
        null,
        JSON.stringify({
          files: [],
          additions: 0,
          deletions: 0,
          changedFiles: 0,
        }),
        '',
      );
    });

    await fetchGitHubPullRequestFiles(repo, 7, {
      GH_TOKEN: 'workspace-token',
      GH_REPO: 'other/repo',
    });

    expect(seen.cwd).toBe(repo);
    expect(seen.env).toBeDefined();
    expect(seen.env?.['GH_TOKEN']).toBe('workspace-token');
    // ghEnv strips repository selectors: only --repo names the repository.
    expect(seen.env).not.toHaveProperty('GH_REPO');
  });

  it('reports the fallback binary on a files spawn failure', async () => {
    const repo = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockExecError('spawn EACCES', { code: 'EACCES' });

    const result = await fetchGitHubPullRequestFiles(repo, 7, {
      PATH: '/nonexistent',
      HOME: home,
    });

    expect(result).toMatchObject({ kind: 'failed', binary });
  });

  it('fails on output it cannot parse without naming the binary', async () => {
    // A fallback binary is in play, so only the parse path can omit it.
    const repo = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    fakeGh(path.join(home, '.local', 'bin'));
    mockStdout('not json');
    const result = await fetchGitHubPullRequestFiles(repo, 7, {
      PATH: '/nonexistent',
      HOME: home,
    });
    expect(result).toMatchObject({ kind: 'failed', gitRoot: repo });
    expect(result).not.toHaveProperty('binary');
  });
});

describe('createGitHubPullRequest', () => {
  const tmp = useTmpDir('github-prs-create-', { resetMocks: false });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Answers gh pr create with the PR `url`; `seen.env` is the env gh got. */
  const answerWithUrl = (url: string) => {
    const seen: { env?: Record<string, string | undefined> } = {};
    mockExec((cb, _args, opts) => {
      seen.env = (opts as { env?: Record<string, string | undefined> }).env;
      cb(null, `${url}\n`, '');
    });
    return seen;
  };

  it('clears repository-shifting git env vars when spawning gh pr create', async () => {
    const dir = tmp.repo();
    vi.stubEnv('GIT_DIR', '/somewhere/else/.git');
    vi.stubEnv('GIT_WORK_TREE', '/somewhere/else');
    const seen = answerWithUrl('https://github.com/o/r/pull/42');

    const result = await createGitHubPullRequest(dir, { title: 'My PR' });

    expect(result).toEqual({
      kind: 'ok',
      url: 'https://github.com/o/r/pull/42',
      number: 42,
    });
    expect(seen.env).toBeDefined();
    expect(seen.env).not.toHaveProperty('GIT_DIR');
    expect(seen.env).not.toHaveProperty('GIT_WORK_TREE');
  });

  it('gives gh pr create its longer 30 s timeout', async () => {
    mockExecFile.mockClear();
    const dir = tmp.repo();
    answerWithUrl('https://github.com/o/r/pull/7');

    await createGitHubPullRequest(dir, { title: 'My PR' });

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0]?.[2]).toMatchObject({
      timeout: 30_000,
    });
  });

  it('spawns the fallback gh when PATH cannot resolve it', async () => {
    const dir = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    answerWithUrl('https://github.com/o/r/pull/7');

    await createGitHubPullRequest(
      dir,
      { title: 'My PR' },
      { PATH: '/nonexistent', HOME: home },
    );

    expect(mockExecFile).toHaveBeenCalledWith(
      binary,
      expect.any(Array),
      expect.anything(),
      expect.any(Function),
    );
  });

  it('forwards a workspace env while still stripping repository selectors', async () => {
    const dir = tmp.repo();
    const seen = answerWithUrl('https://github.com/o/r/pull/7');

    const result = await createGitHubPullRequest(
      dir,
      { title: 'My PR' },
      { GH_TOKEN: 'ws-token', GH_REPO: 'evil/repo', PATH: '/usr/bin' },
    );

    expect(result).toEqual({
      kind: 'ok',
      url: 'https://github.com/o/r/pull/7',
      number: 7,
    });
    expect(seen.env).toBeDefined();
    expect(seen.env?.['GH_TOKEN']).toBe('ws-token');
    expect(seen.env).not.toHaveProperty('GH_REPO');
  });

  it("reports gh's stderr, not Node's argv, when gh pr create fails", async () => {
    const dir = tmp.repo();
    mockExecError('Command failed: gh pr create --title My PR --body draft', {
      stderr: 'pull request create failed: No commits between main and x\n',
    });

    const result = await createGitHubPullRequest(dir, {
      title: 'My PR',
      body: 'draft',
    });

    expect(result).toMatchObject({
      kind: 'failed',
      message: 'pull request create failed: No commits between main and x',
    });
  });

  it('does not report the PR title and body when gh pr create fails silently', async () => {
    const dir = tmp.repo();
    mockExecError('Command failed: gh pr create --title My PR --body secret', {
      code: 1,
    });

    const result = await createGitHubPullRequest(dir, {
      title: 'My PR',
      body: 'secret',
    });

    expect(result).toMatchObject({
      kind: 'failed',
      message: 'gh pr create exited with code 1',
    });
  });

  it('uses XDG gh credentials without exposing XDG git config to subprocesses', async () => {
    const dir = tmp.repo();
    let seenEnv: Record<string, string | undefined> | undefined;
    mockExecFile.mockImplementation(
      (_cmd: unknown, _args: unknown, opts: unknown, cb: unknown) => {
        seenEnv = (opts as { env?: Record<string, string | undefined> }).env;
        (cb as ExecCallback)(null, 'https://github.com/o/r/pull/7\n', '');
        return {} as ReturnType<typeof execFile>;
      },
    );

    await createGitHubPullRequest(
      dir,
      { title: 'My PR' },
      {
        XDG_CONFIG_HOME: '/tmp/gh-user-config',
        GIT_SSL_CAINFO: '/tmp/ca.pem',
        GIT_DIR: '/tmp/decoy/.git',
      },
    );

    expect(seenEnv?.['GH_CONFIG_DIR']).toBe(
      path.join('/tmp/gh-user-config', 'gh'),
    );
    expect(seenEnv?.['GIT_SSL_CAINFO']).toBe('/tmp/ca.pem');
    expect(seenEnv).not.toHaveProperty('XDG_CONFIG_HOME');
    expect(seenEnv).not.toHaveProperty('GIT_DIR');
  });

  it("preserves the caller SSH transport for gh pr create's internal git push", async () => {
    // gh shells out to `git push` for the head branch; the scrubbed env
    // must re-apply the remote-transport keys the way gitRemoteEnv does for
    // a direct push, or the push authenticates with the wrong key/proxy.
    const dir = tmp.repo();
    let seenEnv: Record<string, string | undefined> | undefined;
    mockExecFile.mockImplementation(
      (_cmd: unknown, _args: unknown, opts: unknown, cb: unknown) => {
        seenEnv = (opts as { env?: Record<string, string | undefined> }).env;
        (cb as ExecCallback)(null, 'https://github.com/o/r/pull/7\n', '');
        return {} as ReturnType<typeof execFile>;
      },
    );

    const result = await createGitHubPullRequest(
      dir,
      { title: 'My PR' },
      {
        GIT_SSH_COMMAND: 'ssh -i ~/.ssh/work_ed25519 -J bastion',
        GIT_SSH: '/tmp/git-ssh',
        GIT_ASKPASS: '/tmp/askpass',
        SSH_ASKPASS: '/tmp/ssh-askpass',
        GIT_DIR: '/tmp/decoy/.git',
      },
    );

    expect(result.kind).toBe('ok');
    expect(seenEnv?.['GIT_SSH_COMMAND']).toBe(
      'ssh -i ~/.ssh/work_ed25519 -J bastion',
    );
    expect(seenEnv?.['GIT_SSH']).toBe('/tmp/git-ssh');
    expect(seenEnv?.['GIT_ASKPASS']).toBe('/tmp/askpass');
    expect(seenEnv?.['SSH_ASKPASS']).toBe('/tmp/ssh-askpass');
    expect(seenEnv).not.toHaveProperty('GIT_DIR');
  });

  it('appends --draft only when draft is explicitly true', async () => {
    const dir = tmp.repo();
    const seenArgs: string[][] = [];
    mockExec((cb, args) => {
      seenArgs.push(args as string[]);
      cb(null, 'https://github.com/o/r/pull/88\n', '');
    });

    await createGitHubPullRequest(dir, { title: 'Draft PR', draft: true });
    await createGitHubPullRequest(dir, { title: 'Ready PR', draft: false });
    await createGitHubPullRequest(dir, { title: 'Default PR' });

    expect(seenArgs[0]).toContain('--draft');
    expect(seenArgs[1]).not.toContain('--draft');
    expect(seenArgs[2]).not.toContain('--draft');
  });
});

describe('normalizeRemoteToWebUrl', () => {
  it('normalizes https remotes, stripping .git', () => {
    expect(normalizeRemoteToWebUrl('https://github.com/o/r.git')).toBe(
      'https://github.com/o/r',
    );
  });

  it('normalizes scp-style ssh remotes', () => {
    expect(normalizeRemoteToWebUrl('git@github.com:o/r.git')).toBe(
      'https://github.com/o/r',
    );
  });

  it('normalizes ssh:// remotes', () => {
    expect(normalizeRemoteToWebUrl('ssh://git@github.com/o/r')).toBe(
      'https://github.com/o/r',
    );
  });

  it('keeps enterprise hosts', () => {
    expect(normalizeRemoteToWebUrl('git@code.example.com:team/repo.git')).toBe(
      'https://code.example.com/team/repo',
    );
  });

  it('drops the port an ssh:// remote carries', () => {
    expect(
      normalizeRemoteToWebUrl('ssh://git@host.example.com:2222/team/repo.git'),
    ).toBe('https://host.example.com/team/repo');
  });

  it('keeps an explicit http(s) port', () => {
    // An https remote's port IS the web port: a self-hosted
    // `https://ghe.corp:8443/team/repo.git` must link on 8443, not 443.
    expect(normalizeRemoteToWebUrl('https://ghe.corp:8443/team/repo.git')).toBe(
      'https://ghe.corp:8443/team/repo',
    );
    expect(normalizeRemoteToWebUrl('http://code.local:3000/o/r')).toBe(
      'http://code.local:3000/o/r',
    );
  });

  it('accepts any scp-style user, not only git@', () => {
    expect(normalizeRemoteToWebUrl('jdoe@gitlab.corp:team/repo.git')).toBe(
      'https://gitlab.corp/team/repo',
    );
  });

  it('rejects garbage and non-http protocols', () => {
    expect(normalizeRemoteToWebUrl('not a url')).toBeUndefined();
    expect(normalizeRemoteToWebUrl('git://github.com/o/r')).toBeUndefined();
    expect(normalizeRemoteToWebUrl('')).toBeUndefined();
  });

  it('rejects Windows drive-letter local-path origins', () => {
    // `git clone C:\\src\\origin.git` leaves a drive path as the remote;
    // it matches the scp shape with the drive letter as "host" and would
    // otherwise fabricate https://c//src/origin. Real hostnames are never
    // a single character; drive letters always are.
    expect(normalizeRemoteToWebUrl('C:\\src\\origin.git')).toBeUndefined();
    expect(normalizeRemoteToWebUrl('D:/repos/origin.git')).toBeUndefined();
  });
});

describe('repoKeyFromWebUrl', () => {
  it('extracts host/owner/repo from web and PR URLs', () => {
    expect(repoKeyFromWebUrl('https://github.com/o/r')).toBe('github.com/o/r');
    expect(repoKeyFromWebUrl('https://github.com/o/r/pull/42')).toBe(
      'github.com/o/r',
    );
  });

  it('lowercases host, owner, and repo', () => {
    expect(repoKeyFromWebUrl('https://GitHub.com/Owner/Repo/pull/1')).toBe(
      'github.com/owner/repo',
    );
  });

  it('canonicalizes a www. host prefix', () => {
    // An origin remote spelled with www. must key identically to gh's own
    // page URLs or the repo gate never matches them.
    expect(repoKeyFromWebUrl('https://www.github.com/o/r')).toBe(
      'github.com/o/r',
    );
  });

  it('returns undefined for non-http URLs and missing path segments', () => {
    expect(repoKeyFromWebUrl('javascript:alert(1)')).toBeUndefined();
    expect(repoKeyFromWebUrl('https://github.com/o')).toBeUndefined();
    expect(repoKeyFromWebUrl('not a url')).toBeUndefined();
  });
});

describe('fetchRemoteWebUrl', () => {
  const tmp = useTmpDir('github-prs-remote-');

  it('resolves and normalizes the origin remote', async () => {
    mockStdout('git@github.com:o/r.git\n', ['remote', 'get-url', 'origin']);
    expect(await fetchRemoteWebUrl(tmp.repo())).toBe('https://github.com/o/r');
  });

  it('returns undefined outside a git repository without spawning git', async () => {
    expect(await fetchRemoteWebUrl(tmp.dir)).toBeUndefined();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('returns undefined when git fails (no origin)', async () => {
    mockExecError('fatal: no remote named origin');
    expect(await fetchRemoteWebUrl(tmp.repo())).toBeUndefined();
  });
});

/** Creates `<dir>/gh` and returns its path. */
function fakeGh(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const binary = path.join(dir, 'gh');
  fs.writeFileSync(binary, '');
  return binary;
}

describe('resolveGhBinary', () => {
  const tmp = useTmpDir('github-prs-gh-binary-');

  it('executes the gh that PATH resolves even when a fallback is installed', () => {
    const binDir = path.join(tmp.dir, 'bin');
    fakeGh(binDir);
    // A fallback that exists on the host must not outrank PATH. Creating one
    // makes "PATH wins" observable regardless of this machine's installs.
    fakeGh(path.join(tmp.dir, 'home', '.local', 'bin'));
    expect(
      resolveGhBinary(
        {
          PATH: binDir,
          HOME: path.join(tmp.dir, 'home'),
        },
        tmp.dir,
      ),
    ).toBe('gh');
  });

  it('resolves a relative PATH entry against the child directory', () => {
    const cwd = path.join(tmp.dir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    fakeGh(path.join(cwd, 'bin'));
    // The fallback is the discriminator: reaching it means the relative entry
    // was probed under this process's cwd instead of the spawn directory.
    fakeGh(path.join(tmp.dir, 'home', '.local', 'bin'));
    expect(
      resolveGhBinary({ PATH: 'bin', HOME: path.join(tmp.dir, 'home') }, cwd),
    ).toBe('gh');
  });

  it('resolves an empty PATH component against the child directory', () => {
    const cwd = path.join(tmp.dir, 'repo2');
    fs.mkdirSync(cwd, { recursive: true });
    fakeGh(cwd);
    fakeGh(path.join(tmp.dir, 'home', '.local', 'bin'));
    expect(
      resolveGhBinary(
        {
          PATH: `${path.delimiter}${path.join(tmp.dir, 'missing')}`,
          HOME: path.join(tmp.dir, 'home'),
        },
        cwd,
      ),
    ).toBe('gh');
  });

  it('falls back to the per-user install when PATH cannot resolve gh', () => {
    // A daemon launched by launchd inherits `/usr/bin:/bin:…` — no
    // package-manager bin dir — so a bare name would fail with ENOENT and
    // every gh consumer would silently degrade.
    const binary = fakeGh(path.join(tmp.dir, 'home', '.local', 'bin'));
    expect(
      resolveGhBinary(
        {
          PATH: '/nonexistent',
          HOME: path.join(tmp.dir, 'home'),
        },
        tmp.dir,
      ),
    ).toBe(binary);
  });
});

describe('fetchCurrentBranchPullRequest', () => {
  const tmp = useTmpDir('github-prs-branch-pr-');

  it('spawns the fallback gh when PATH cannot resolve it', async () => {
    const dir = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'OPEN',
      headRefName: 'feat/x',
    });

    await fetchCurrentBranchPullRequest(dir, {
      PATH: '/nonexistent',
      HOME: home,
    });

    expect(mockExecFile.mock.calls[0]?.[0]).toBe(binary);
  });

  it('resolves number, url, state, and head branch from gh', async () => {
    mockGhSuccess(
      {
        number: 77,
        url: 'https://github.com/o/r/pull/77',
        state: 'OPEN',
        headRefName: 'feat/x',
      },
      ['pr', 'view', '--json', 'number,url,state,headRefName'],
    );

    expect(await fetchCurrentBranchPullRequest(tmp.repo())).toEqual({
      status: 'pr',
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open',
      headRefName: 'feat/x',
    });
  });

  it('fails closed when gh reports no recognizable state', async () => {
    // A retry that resolves the branch's existing PR must never bind on a
    // shape the caller cannot gate on — an unparseable pre-state is an
    // error, not a proved absence.
    const dir = tmp.repo();
    mockGhSuccess({ number: 77, url: 'https://github.com/o/r/pull/77' });
    expect(await fetchCurrentBranchPullRequest(dir)).toEqual({
      status: 'error',
    });
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'SOMETHING_NEW',
    });
    expect(await fetchCurrentBranchPullRequest(dir)).toEqual({
      status: 'error',
    });
  });

  it('reports none when gh proves the branch has no PR', async () => {
    // gh exits non-zero with a characteristic message when the branch
    // simply has no PR — a proved absence, distinct from a fetch failure.
    mockExecError('exit code 1', {
      stderr: 'no pull requests found for branch "feat/x"',
    });
    expect(await fetchCurrentBranchPullRequest(tmp.repo())).toEqual({
      status: 'none',
    });
  });

  it('reports error when the gh fetch fails', async () => {
    // Timeouts, rate limits, and auth failures prove nothing about the
    // branch's PRs; the attribution gate must decline on them instead of
    // reading them as "no prior PR".
    mockExecError('network timeout', {
      killed: true,
      code: null,
      signal: 'SIGTERM',
    });
    expect(await fetchCurrentBranchPullRequest(tmp.repo())).toEqual({
      status: 'error',
    });
  });

  it('reports error outside a git repository without spawning gh', async () => {
    // No repo proves nothing about a branch's PR — a gate-passing command
    // may clone the repo into the working dir and resolve its existing PR
    // post-run — so the pre-state fails closed instead of reading as
    // "no prior PR".
    expect(await fetchCurrentBranchPullRequest(tmp.dir)).toEqual({
      status: 'error',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

describe('fetchPullRequestByReference', () => {
  const tmp = useTmpDir('github-prs-by-ref-');

  it('resolves a bare number through gh pr view', async () => {
    mockGhSuccess(
      {
        number: 77,
        url: 'https://github.com/o/r/pull/77',
        state: 'OPEN',
      },
      ['pr', 'view', '77', '--json', 'number,url,state'],
    );

    expect(await fetchPullRequestByReference(tmp.repo(), '77')).toEqual({
      status: 'pr',
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open',
    });
  });

  it('walks up to the repository root when cwd is a subdirectory', async () => {
    const repo = tmp.repo();
    const subdir = path.join(repo, 'packages', 'sub');
    fs.mkdirSync(subdir, { recursive: true });
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'OPEN',
    });
    await fetchPullRequestByReference(subdir, '77');
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    // findGitRoot must walk the subdirectory up to the repo root, not spawn
    // gh in the subdirectory itself.
    const opts = mockExecFile.mock.calls[0][2] as { cwd: string };
    expect(opts.cwd).toBe(repo);
  });

  it('pins --repo and stays in cwd with skipGitRootLookup', async () => {
    const subdir = path.join(tmp.repo(), 'packages', 'sub');
    fs.mkdirSync(subdir, { recursive: true });
    const url = 'https://github.com/org/upstream/pull/77';
    mockGhSuccess({ number: 77, url, state: 'OPEN' }, [
      'pr',
      'view',
      '77',
      '--repo',
      'org/upstream',
      '--json',
      'number,url,state',
    ]);
    const res = await fetchPullRequestByReference(subdir, '77', undefined, {
      repo: 'org/upstream',
      skipGitRootLookup: true,
    });
    expect(res).toEqual({ status: 'pr', number: 77, url, state: 'open' });
    expect((mockExecFile.mock.calls[0][2] as { cwd: string }).cwd).toBe(subdir);
  });

  it.each([
    ['github.example.com', ['https://github.example.com/o/r/pull/5']],
    ['ghe.example.com:80', ['5', '--repo', 'ghe.example.com:80/o/r']],
  ])('resolves a PR URL on %s without losing the port', async (host, args) => {
    const url = `https://${host}/o/r/pull/5`;
    mockGhSuccess({ number: 5, url, state: 'MERGED' }, [
      'pr',
      'view',
      ...args,
      '--json',
      'number,url,state',
    ]);

    expect(await fetchPullRequestByReference(tmp.repo(), url)).toEqual({
      status: 'pr',
      number: 5,
      url,
      state: 'merged',
    });
  });

  it('classifies a gh lookup failure as failed', async () => {
    mockExecError('could not resolve to a PullRequest');
    expect(await fetchPullRequestByReference(tmp.repo(), '999999999')).toEqual({
      status: 'error',
      reason: 'failed',
    });
  });

  it('classifies a missing gh binary as unavailable', async () => {
    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    expect(await fetchPullRequestByReference(tmp.repo(), '77')).toEqual({
      status: 'error',
      reason: 'unavailable',
    });
  });

  it('classifies a killed gh child as timeout', async () => {
    mockExecError('timed out', { killed: true });
    expect(await fetchPullRequestByReference(tmp.repo(), '77')).toEqual({
      status: 'error',
      reason: 'timeout',
    });
  });

  it('classifies a missing working directory as failed without spawning gh', async () => {
    // A missing cwd spawns the same ENOENT as a missing binary; the
    // pre-check keeps 'unavailable' meaning "gh is not installed".
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'OPEN',
    });
    // Outside any repository so findGitRoot cannot resolve the missing cwd
    // up to an existing parent repo.
    const missing = path.join(os.tmpdir(), 'github-prs-by-ref-missing-cwd');
    expect(await fetchPullRequestByReference(missing, '77')).toEqual({
      status: 'error',
      reason: 'failed',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a deleted cwd inside a surviving repository instead of binding the ancestor repo', async () => {
    // findGitRoot only inspects ancestors' .git, so a deleted cwd under a
    // surviving repo resolves up to that repo. The pre-check must run on the
    // caller-named cwd BEFORE that resolution, or a bare number binds the
    // ancestor repo's PR (a checkout the session never referenced) and
    // returns success. Reordering the check back after findGitRoot reds this.
    const repo = tmp.repo();
    const gone = path.join(repo, 'vendor', 'libfoo');
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/ancestor/repo/pull/77',
      state: 'OPEN',
    });
    expect(await fetchPullRequestByReference(gone, '77')).toEqual({
      status: 'error',
      reason: 'failed',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a file cwd inside a surviving repository (the deleted-cwd sibling)', async () => {
    // Same root cause one spelling over: a cwd that exists but is a regular
    // file under a surviving repo. findGitRoot still resolves the ancestor,
    // so the pre-check must reject the caller-named path itself. The killing
    // mutant is reverting the pre-check's subject to the resolved root
    // (viewWorkingDirectoryProblem(runDir)); a mere reorder that keeps cwd as
    // the subject survives.
    const repo = tmp.repo();
    const filePath = path.join(repo, 'not-a-dir');
    fs.writeFileSync(filePath, 'x');
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/ancestor/repo/pull/77',
      state: 'OPEN',
    });
    expect(await fetchPullRequestByReference(filePath, '77')).toEqual({
      status: 'error',
      reason: 'failed',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('fails closed on an unrecognizable state', async () => {
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'SOMETHING_NEW',
    });
    expect(await fetchPullRequestByReference(tmp.repo(), '77')).toEqual({
      status: 'error',
      reason: 'failed',
    });
  });

  it('fails closed on unparseable output', async () => {
    mockStdout('not json');
    expect(await fetchPullRequestByReference(tmp.repo(), '77')).toEqual({
      status: 'error',
      reason: 'failed',
    });
  });

  it('still spawns gh outside a git repository (a URL names its own repo)', async () => {
    mockGhSuccess({
      number: 5,
      url: 'https://github.com/o/r/pull/5',
      state: 'CLOSED',
    });
    expect(
      await fetchPullRequestByReference(
        tmp.dir,
        'https://github.com/o/r/pull/5',
      ),
    ).toEqual({
      status: 'pr',
      number: 5,
      url: 'https://github.com/o/r/pull/5',
      state: 'closed',
    });
    expect(mockExecFile.mock.calls[0]?.[2]).toMatchObject({ cwd: tmp.dir });
  });

  it('forwards custom workspace env credentials to gh', async () => {
    mockGhSuccess({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'OPEN',
    });
    expect(
      await fetchPullRequestByReference(tmp.repo(), '77', {
        PATH: process.env['PATH'],
        GH_TOKEN: 'workspace-token',
        GH_CONFIG_DIR: '/custom/gh',
      }),
    ).toEqual({
      status: 'pr',
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open',
    });
    expect(mockExecFile.mock.calls[0]?.[2]?.env).toMatchObject({
      GH_TOKEN: 'workspace-token',
      GH_CONFIG_DIR: '/custom/gh',
    });
  });
});

describe('fetchCurrentBranchName', () => {
  const tmp = useTmpDir('github-prs-branch-name-');

  it('resolves the checked-out branch', async () => {
    mockStdout('feat/x\n', ['branch', '--show-current']);
    expect(await fetchCurrentBranchName(tmp.repo())).toBe('feat/x');
  });

  it('returns undefined outside a git repository without spawning git', async () => {
    expect(await fetchCurrentBranchName(tmp.dir)).toBeUndefined();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('returns undefined on a detached HEAD or git failure', async () => {
    const dir = tmp.repo();
    mockStdout('');
    expect(await fetchCurrentBranchName(dir)).toBeUndefined();

    mockExecError('not a git repository');
    expect(await fetchCurrentBranchName(dir)).toBeUndefined();
  });
});

describe('fetchAttributionRepoKeys', () => {
  const tmp = useTmpDir('github-prs-repo-keys-');

  it('resolves the repo key and the fork-parent key', async () => {
    mockGhSuccess(
      {
        url: 'https://github.com/fork/r',
        parent: { url: 'https://github.com/parent/r' },
      },
      ['repo', 'view', '--json', 'url,parent'],
    );

    expect(await fetchAttributionRepoKeys(tmp.repo())).toEqual({
      resolved: 'github.com/fork/r',
      parent: 'github.com/parent/r',
    });
  });

  it('spawns the fallback gh when PATH cannot resolve it', async () => {
    const dir = tmp.repo();
    const home = path.join(tmp.dir, 'home');
    const binary = fakeGh(path.join(home, '.local', 'bin'));
    mockGhSuccess({ url: 'https://github.com/o/r' });

    await fetchAttributionRepoKeys(dir, { PATH: '/nonexistent', HOME: home });

    expect(mockExecFile.mock.calls[0]?.[0]).toBe(binary);
  });

  it('omits the parent key for a non-fork repo', async () => {
    mockGhSuccess({ url: 'https://github.com/o/r', parent: {} });
    expect(await fetchAttributionRepoKeys(tmp.repo())).toEqual({
      resolved: 'github.com/o/r',
    });
  });

  it('returns no keys outside a git repository without spawning gh', async () => {
    expect(await fetchAttributionRepoKeys(tmp.dir)).toEqual({});
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('fails closed when gh cannot answer', async () => {
    // An unresolvable pre-run identity must decline attribution, not read
    // as "any repo may bind".
    const dir = tmp.repo();
    mockExecError('network timeout', {
      killed: true,
      code: null,
      signal: 'SIGTERM',
    });
    expect(await fetchAttributionRepoKeys(dir)).toEqual({});

    mockStdout('not json');
    expect(await fetchAttributionRepoKeys(dir)).toEqual({});
  });
});

describe('canonicalGhRepoArg', () => {
  it('elides the default port, which gh would otherwise answer with 422', () => {
    expect(canonicalGhRepoArg('ghe.corp.example:443/o/r')).toBe(
      'ghe.corp.example/o/r',
    );
    expect(canonicalGhRepoArg('github.com:443/o/r')).toBe('github.com/o/r');
  });

  it('keeps a non-default port, which is a different endpoint', () => {
    expect(canonicalGhRepoArg('ghe.corp.example:8443/o/r')).toBe(
      'ghe.corp.example:8443/o/r',
    );
  });

  it('keeps www. on an enterprise host: the apex is not the same endpoint', () => {
    // gh holds a credential for the host the caller named. Folding www. here
    // would dial the apex, and with GH_ENTERPRISE_TOKEN set it would present
    // that token to a host nobody named.
    expect(canonicalGhRepoArg('www.ghe.corp.example/o/r')).toBe(
      'www.ghe.corp.example/o/r',
    );
    expect(canonicalGhRepoArg('WWW.GHE.Corp.Example:8443/o/r')).toBe(
      'www.ghe.corp.example:8443/o/r',
    );
  });

  it('still folds www.github.com, which is the same site as the apex', () => {
    expect(canonicalGhRepoArg('WWW.GitHub.com:443/o/r')).toBe('github.com/o/r');
    expect(canonicalGhRepoArg('www.github.com/o/r')).toBe('github.com/o/r');
  });

  it('returns undefined for a hostless or malformed slug', () => {
    expect(canonicalGhRepoArg('o/r')).toBeUndefined();
    expect(canonicalGhRepoArg('o/r/extra/more')).toBeUndefined();
  });
});

describe('ghRepoArgHost & canonicalGhRepoHost', () => {
  it('uses the same endpoint spelling as canonicalGhRepoArg so gate and spawn cannot diverge', () => {
    // Enterprise www. stays distinct from its apex so an apex trust entry
    // never authorises a www. endpoint.
    expect(ghRepoArgHost('www.ghe.corp.example/o/r')).toBe(
      'www.ghe.corp.example',
    );
    expect(ghRepoArgHost('WWW.GHE.Corp.Example:8443/o/r')).toBe(
      'www.ghe.corp.example:8443',
    );
    expect(ghRepoArgHost('ghe.corp.example:443/o/r')).toBe('ghe.corp.example');
    expect(ghRepoArgHost('WWW.GitHub.com:443/o/r')).toBe('github.com');
    expect(ghRepoArgHost('www.github.com:8443/o/r')).toBe(
      'www.github.com:8443',
    );
    expect(ghRepoArgHost('o/r')).toBeUndefined();
  });

  it('refuses to smuggle github.com through userinfo or path components', () => {
    expect(canonicalGhRepoHost('evil@github.com')).toBe('evil@github.com');
    expect(canonicalGhRepoHost('github.com/evil')).toBe('github.com/evil');
  });
});

describe('isSafeGhRepoArg', () => {
  it('accepts the documented gh forms and refuses everything else', () => {
    for (const repo of [
      'o/r',
      'github.com/o/r',
      'ghe.example.com/o/r',
      'ghe.example.com:8443/o/r',
      'o/r.js',
    ]) {
      expect(isSafeGhRepoArg(repo)).toBe(true);
    }
    for (const repo of [
      '--repo=evil/repo',
      '-o/r',
      'o/r/extra',
      'https://github.com/o/r',
      'o /r',
      'o/r\n--hostname=evil',
      'o',
      '',
      // A bare (undotted, portless) first segment is an owner, not a host:
      // `owner/repo/extra` must never pass as host-qualified.
      'owner/repo/extra',
    ]) {
      expect(isSafeGhRepoArg(repo)).toBe(false);
    }
  });
});

describe('fetchGitHubPullRequests with an explicit repository', () => {
  const tmp = useTmpDir('github-prs-repo-');

  it('lists a repository outside any git repository', async () => {
    // A workspace that is not a checkout resolves no repository; gh resolves
    // --repo itself, so the child runs in the workspace directory.
    mockGhSuccess([ghPrEntry()]);

    const result = await fetchGitHubPullRequests(tmp.dir, undefined, {
      state: 'all',
      limit: 500,
      slim: true,
      repo: 'o/r',
    });

    expect(result.kind).toBe('ok');
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      [
        'pr',
        'list',
        '--state',
        'all',
        '--limit',
        '500',
        '--json',
        expect.any(String),
        '--repo',
        'o/r',
      ],
      expect.objectContaining({ cwd: tmp.dir }),
      expect.any(Function),
    );
  });

  it('still runs at the git root when the workspace has one', async () => {
    const dir = tmp.repo();
    const nested = path.join(dir, 'sub');
    fs.mkdirSync(nested);
    mockGhSuccess([ghPrEntry()]);

    await fetchGitHubPullRequests(nested, undefined, { repo: 'o/r' });

    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      expect.arrayContaining(['--repo', 'o/r']),
      expect.objectContaining({ cwd: dir }),
      expect.any(Function),
    );
  });

  it('refuses a repository that could introduce flags or name another path', async () => {
    for (const repo of [
      '--repo=evil/repo',
      'o/r/extra',
      'https://github.com/o/r',
      'o /r',
    ]) {
      mockExecFile.mockClear();
      expect(
        await fetchGitHubPullRequests(tmp.dir, undefined, { repo }),
      ).toEqual({
        kind: 'failed',
        message: 'invalid pull request repository',
        gitRoot: tmp.dir,
      });
      expect(mockExecFile).not.toHaveBeenCalled();
    }
  });

  it('keeps not_a_repo when no repository is named and none is found', async () => {
    expect(await fetchGitHubPullRequests(tmp.dir)).toEqual({
      kind: 'not_a_repo',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

describe('GitHub PR comment activity', () => {
  const tmp = useTmpDir('qwen-gh-comment-');
  const comment = (id: string, createdAt: string, login = 'octocat') => ({
    id,
    createdAt,
    author: { login },
  });
  const envelope = (
    comments: unknown[],
    reviews: unknown[],
  ): Record<string, unknown> => ({
    data: {
      repository: {
        pullRequest: {
          comments: { nodes: comments },
          reviews: { nodes: reviews },
        },
      },
    },
  });

  it('selects the latest conversation, review-body, or inline comment', () => {
    const result = parseGhPrCommentActivity(
      JSON.stringify(
        envelope(
          [comment('conversation', '2026-12-01T08:00:00Z')],
          [
            {
              ...comment('review-body', '2026-12-01T09:00:00Z'),
              submittedAt: '2026-12-01T09:30:00Z',
              body: 'Please change this',
              state: 'COMMENTED',
              comments: {
                nodes: [comment('inline', '2026-12-01T10:00:00Z', 'reviewer')],
              },
            },
          ],
        ),
      ),
    );
    expect(result.latestComment).toEqual({
      id: 'inline',
      createdAt: '2026-12-01T10:00:00Z',
      author: 'reviewer',
    });

    // Review body wins when its submittedAt is newer than conversation and
    // inline comments, while an empty-body review still surfaces its inline comments.
    const reviewBodyWins = parseGhPrCommentActivity(
      JSON.stringify(
        envelope(
          [comment('conversation', '2026-12-01T08:00:00Z')],
          [
            {
              ...comment('review-body-latest', '2026-12-01T09:00:00Z', 'lead'),
              submittedAt: '2026-12-01T11:00:00Z',
              body: 'Needs another pass',
              state: 'CHANGES_REQUESTED',
              comments: {
                nodes: [comment('older-inline', '2026-12-01T09:30:00Z', 'bot')],
              },
            },
          ],
        ),
      ),
    );
    expect(reviewBodyWins.latestComment).toEqual({
      id: 'review-body-latest',
      createdAt: '2026-12-01T11:00:00Z',
      author: 'lead',
      excerpt: 'Needs another pass',
    });

    const emptyReviewWithInline = parseGhPrCommentActivity(
      JSON.stringify(
        envelope(
          [],
          [
            {
              id: 'empty-review',
              state: 'COMMENTED',
              body: '   ',
              submittedAt: '2026-12-01T12:00:00Z',
              comments: {
                nodes: [comment('inline-only', '2026-12-01T11:45:00Z', 'dev')],
              },
            },
          ],
        ),
      ),
    );
    expect(emptyReviewWithInline.latestComment).toEqual({
      id: 'inline-only',
      createdAt: '2026-12-01T11:45:00Z',
      author: 'dev',
    });
  });

  it('maps reviewDecision and preserves an explicit null decision', () => {
    const withDecision = (reviewDecision: unknown) =>
      parseGhPrCommentActivity(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewDecision,
                comments: { nodes: [] },
                reviews: { nodes: [] },
              },
            },
          },
        }),
      );

    expect(withDecision('CHANGES_REQUESTED')).toEqual({
      reviewDecision: 'changes_requested',
    });
    expect(withDecision('APPROVED')).toEqual({ reviewDecision: 'approved' });
    expect(withDecision('REVIEW_REQUIRED')).toEqual({
      reviewDecision: 'review_required',
    });
    expect(withDecision(null)).toEqual({ reviewDecision: null });
    expect(withDecision('UNKNOWN_VALUE')).toEqual({ reviewDecision: null });
    expect(parseGhPrCommentActivity(JSON.stringify(envelope([], [])))).toEqual(
      {},
    );
  });

  it('ignores pending reviews, empty approvals, and malformed nodes', () => {
    const result = parseGhPrCommentActivity(
      JSON.stringify(
        envelope(
          [null, { id: 'missing-time' }],
          [
            {
              id: 'pending',
              state: 'PENDING',
              body: 'not public',
              createdAt: '2026-12-01T12:00:00Z',
              comments: {
                nodes: [comment('draft-inline', '2026-12-01T12:00:00Z')],
              },
            },
            {
              id: 'approval',
              state: 'APPROVED',
              body: '',
              submittedAt: '2026-12-01T11:00:00Z',
              comments: { nodes: [] },
            },
          ],
        ),
      ),
    );
    expect(result).toEqual({});
  });

  it('uses node id as the deterministic tie-breaker and parses empty pages', () => {
    const at = '2026-12-01T10:00:00Z';
    expect(
      parseGhPrCommentActivity(
        JSON.stringify(envelope([comment('b', at), comment('a', at)], [])),
      ).latestComment?.id,
    ).toBe('b');
    expect(parseGhPrCommentActivity(JSON.stringify(envelope([], [])))).toEqual(
      {},
    );
  });

  it('rejects GraphQL errors and missing pull request data', () => {
    expect(() =>
      parseGhPrCommentActivity(JSON.stringify({ errors: [{ message: 'x' }] })),
    ).toThrow('returned errors');
    expect(() => parseGhPrCommentActivity('{}')).toThrow(
      'no pull request data',
    );
  });

  it('maps mergeable and reviewDecision on gh pr view', () => {
    const view = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/1',
        title: 't',
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: [],
      }),
    );
    expect(view.mergeable).toBe('conflicting');
    expect(view.reviewDecision).toBe('changes_requested');
    const approved = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/1',
        title: 't',
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        reviewDecision: 'APPROVED',
        statusCheckRollup: [],
      }),
    );
    expect(approved.reviewDecision).toBe('approved');
  });

  it('forwards the enterprise host and works from a non-git directory', async () => {
    mockGhSuccess(
      envelope([comment('conversation', '2026-12-01T08:00:00Z')], []),
    );
    const result = await fetchGitHubPullRequestCommentActivity(
      'https://ghe.example.com:8443/Owner/Repo/pull/42/files',
      tmp.dir,
    );
    expect(result).toEqual({
      kind: 'ok',
      latestComment: {
        id: 'conversation',
        createdAt: '2026-12-01T08:00:00Z',
        author: 'octocat',
      },
      recentComments: [
        {
          id: 'conversation',
          createdAt: '2026-12-01T08:00:00Z',
          author: 'octocat',
        },
      ],
    });
    const args = mockExecFile.mock.calls[0]?.[1] as string[];
    const spawnOpts = mockExecFile.mock.calls[0]?.[2] as
      | { env?: Record<string, string | undefined> }
      | undefined;
    // Port-bearing enterprise hosts use GH_HOST rather than `--hostname`
    // because `gh api --hostname` rejects `host:port` (R3-2).
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(args).not.toContain('--hostname');
    expect(spawnOpts?.env?.['GH_HOST']).toBe('ghe.example.com:8443');
    // Inherited process.env (e.g. PATH) must survive when `env` was omitted.
    expect(spawnOpts?.env?.['PATH']).toBe(process.env['PATH']);
    // owner/repo must use raw `-f` (not typed `-F`), so numeric or boolean-like
    // repository names like `12345/true` are never coerced to Int/Boolean.
    const ownerIdx = args.indexOf('owner=Owner');
    const repoIdx = args.indexOf('repo=Repo');
    const numberIdx = args.indexOf('number=42');
    expect(ownerIdx).toBeGreaterThan(0);
    expect(args[ownerIdx - 1]).toBe('-f');
    expect(repoIdx).toBeGreaterThan(0);
    expect(args[repoIdx - 1]).toBe('-f');
    expect(numberIdx).toBeGreaterThan(0);
    expect(args[numberIdx - 1]).toBe('-F');

    // Bare enterprise host (no port) continues using `--hostname`.
    mockGhSuccess(envelope([], []));
    await fetchGitHubPullRequestCommentActivity(
      'https://ghe.example.com/Owner/Repo/pull/42',
      tmp.dir,
    );
    const bareArgs = mockExecFile.mock.calls[1]?.[1] as string[];
    expect(bareArgs.slice(0, 4)).toEqual([
      'api',
      'graphql',
      '--hostname',
      'ghe.example.com',
    ]);
    // Pin bounded GraphQL page sizes so reviews/comments cannot regress to 100x100
    // while reviewThreads stays bounded at last: 100 with first: 1 review-state probe.
    const queryArg = args.find((a) => a.startsWith('query=')) ?? '';
    expect(queryArg).toContain('reviewDecision');
    expect(queryArg).toContain('comments(last: 15)');
    // Anchor updatedAt to the conversation-comment connection: the parser reads
    // it first and only falls back to createdAt, so moving it to the review
    // comments(last: 10) node list must fail this pin (a whole-string substring
    // check would be satisfied by either connection).
    expect(queryArg).toMatch(
      /comments\(last: 15\)\s*\{\s*nodes \{ id createdAt updatedAt body author \{ login \} \}/,
    );
    expect(queryArg).toContain('reviews(last: 20)');
    expect(queryArg).toContain('comments(last: 10)');
    expect(queryArg).toMatch(
      /comments\(last: 10\)\s*\{\s*nodes \{ id createdAt body author \{ login \} \}/,
    );
    expect(queryArg).toContain('reviewThreads(last: 100)');
    expect(queryArg).toContain('pageInfo { hasPreviousPage }');
    expect(queryArg).toContain('isResolved');
    expect(queryArg).toContain('comments(first: 1)');
    expect(queryArg).toContain('pullRequestReview { state }');
    expect(queryArg).toContain('headRefOid');
    expect(queryArg).toMatch(
      /timelineItems\(last: 20, itemTypes: \[REVIEW_REQUESTED_EVENT\]\)\s*\{\s*pageInfo \{ hasPreviousPage \}/,
    );
    expect(queryArg).toMatch(
      /reviewRequests\(first: 20\)\s*\{\s*pageInfo \{ hasNextPage \}/,
    );
    expect(queryArg).toContain('requestedReviewer');
    expect(queryArg).toMatch(
      /latest: comments\(last: 1\) \{ nodes \{ id state \} \}/,
    );
    expect(queryArg).toContain('commit { oid }');
    expect(queryArg).toMatch(
      /latestOpinionatedReviews\(last: 20\)\s*\{\s*pageInfo \{ hasPreviousPage \}/,
    );
    expect(queryArg).toMatch(
      /commits\(last: 1\)\s*\{\s*nodes \{ commit \{ pushedDate \} \}\s*\}/,
    );
    expect(queryArg).not.toContain('reviews(last: 100)');
    expect(queryArg).not.toContain('comments(last: 100)');
    const overlongParseableTs = `2026-12-01T12:00:00.${'0'.repeat(58)}Z`;
    expect(overlongParseableTs.length).toBeGreaterThan(64);
    expect(Number.isFinite(Date.parse(overlongParseableTs))).toBe(true);
    expect(
      parseGhPrCommentActivity(
        JSON.stringify(
          envelope(
            [
              comment('bad\u0007id', '2026-12-01T12:00:00Z'),
              comment('overlong-ts', overlongParseableTs, 'alice'),
              comment('x'.repeat(257), '2026-12-01T12:00:00Z', 'bob'),
              comment('good', '2026-12-01T09:00:00Z', 'bad\nuser'),
            ],
            [],
          ),
        ),
      ),
    ).toEqual({
      latestComment: { id: 'good', createdAt: '2026-12-01T09:00:00Z' },
      recentComments: [{ id: 'good', createdAt: '2026-12-01T09:00:00Z' }],
    });
  });

  it('classifies missing gh, non-zero exit, timeout, and invalid JSON on fetchGitHubPullRequestCommentActivity', async () => {
    // Missing gh binary -> cli_unavailable
    mockExecError('spawn gh ENOENT', { code: 'ENOENT' });
    const unavailable = await fetchGitHubPullRequestCommentActivity(
      'https://github.com/o/r/pull/42',
      tmp.dir,
    );
    expect(unavailable.kind).toBe('cli_unavailable');

    // Non-zero exit with stderr -> failed carrying stderr message
    mockExecError('Command failed', {
      code: 1,
      stderr: 'HTTP 502: Bad Gateway',
    });
    const nonZero = await fetchGitHubPullRequestCommentActivity(
      'https://github.com/o/r/pull/42',
      tmp.dir,
    );
    expect(nonZero).toEqual({
      kind: 'failed',
      message: 'HTTP 502: Bad Gateway',
    });

    // Killed timeout -> failed naming the timeout
    mockExecError('killed', { killed: true, signal: 'SIGTERM', code: null });
    const timedOut = await fetchGitHubPullRequestCommentActivity(
      'https://github.com/o/r/pull/42',
      tmp.dir,
    );
    expect(timedOut.kind).toBe('failed');
    if (timedOut.kind === 'failed') {
      expect(timedOut.message).toContain('timed out');
    }

    // Invalid JSON -> failed
    mockStdout('not-json');
    const badJson = await fetchGitHubPullRequestCommentActivity(
      'https://github.com/o/r/pull/42',
      tmp.dir,
    );
    expect(badJson.kind).toBe('failed');
  });

  it('tracks failingChecksTotal beyond the 20-name display cap', () => {
    const rollup = Array.from({ length: 25 }, (_, index) => ({
      __typename: 'CheckRun',
      name: `check-${index + 1}`,
      conclusion: 'FAILURE',
    }));
    const view = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/1',
        title: 't',
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        statusCheckRollup: rollup,
      }),
    );
    expect(view.failingChecks).toHaveLength(20);
    expect(view.failingChecksTotal).toBe(25);
  });

  it('maps mergeStateStatus variants and isDraft on gh pr view', () => {
    const cases: Array<[string, string]> = [
      ['BEHIND', 'behind'],
      ['BLOCKED', 'blocked'],
      ['CLEAN', 'clean'],
      ['DIRTY', 'dirty'],
      ['DRAFT', 'draft'],
      ['HAS_HOOKS', 'has_hooks'],
      ['UNKNOWN', 'unknown'],
      ['UNSTABLE', 'unstable'],
      ['clean', 'clean'],
    ];
    for (const [raw, expected] of cases) {
      const parsed = parseGhPrView(
        JSON.stringify({
          url: 'https://github.com/o/r/pull/1',
          title: 't',
          headRefOid: 'a'.repeat(40),
          state: 'OPEN',
          isDraft: raw === 'DRAFT',
          mergeStateStatus: raw,
          statusCheckRollup: [],
        }),
      );
      expect(parsed.mergeStateStatus).toBe(expected);
      expect(parsed.isDraft).toBe(raw === 'DRAFT');
    }
    const unrecognized = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/1',
        title: 't',
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        isDraft: 'yes',
        mergeStateStatus: 'FUTURE_STATE',
        statusCheckRollup: [],
      }),
    );
    expect(unrecognized.mergeStateStatus).toBeUndefined();
    expect(unrecognized.isDraft).toBeUndefined();
  });

  it('counts unresolved submitted reviewThreads, skips PENDING/resolved threads, and flags truncation', () => {
    const withThreads = (nodes: unknown[], hasPreviousPage = false): string =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              comments: { nodes: [] },
              reviews: { nodes: [] },
              reviewThreads: {
                pageInfo: { hasPreviousPage },
                nodes,
              },
            },
          },
        },
      });

    // Mixed resolved, submitted unresolved, pending unresolved, null review, and malformed rows.
    expect(
      parseGhPrCommentActivity(
        withThreads([
          {
            isResolved: true,
            comments: {
              nodes: [{ pullRequestReview: { state: 'COMMENTED' } }],
            },
          },
          {
            isResolved: false,
            comments: {
              nodes: [{ pullRequestReview: { state: 'COMMENTED' } }],
            },
          },
          {
            isResolved: false,
            comments: { nodes: [{ pullRequestReview: { state: 'PENDING' } }] },
          },
          {
            isResolved: false,
            comments: { nodes: [{ pullRequestReview: null }] },
          },
          { isResolved: false },
          null,
          'bad',
        ]),
      ),
    ).toEqual({ unresolvedReviewThreads: 3 });

    const resolved = [{ isResolved: true }, { isResolved: true }];
    expect(parseGhPrCommentActivity(withThreads(resolved))).toEqual({
      unresolvedReviewThreads: 0,
    });
    expect(parseGhPrCommentActivity(withThreads(resolved, true))).toEqual({
      unresolvedReviewThreads: 0,
      unresolvedReviewThreadsTruncated: true,
      reviewThreadsHasPreviousPage: true,
    });
    expect(
      parseGhPrCommentActivity(
        withThreads([{ isResolved: false }, { isResolved: true }], true),
      ),
    ).toEqual({
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadsTruncated: true,
      reviewThreadsHasPreviousPage: true,
    });
  });
});
