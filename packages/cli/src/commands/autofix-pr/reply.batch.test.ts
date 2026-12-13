/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PrData } from './snapshot.js';

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]) => ''),
  ghWithInput: vi.fn((_input: string, ..._args: string[]) => ''),
  fetchPrData: vi.fn(),
}));

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  ghWithInput: mocks.ghWithInput,
  setGhHost: () => {},
  ensureLocalAuth: () => {},
}));
vi.mock('./snapshot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./snapshot.js')>();
  return {
    ...actual,
    fetchPrData: mocks.fetchPrData,
  };
});

import { MAX_RECHECK_BATCH_SIZE, runReply, type ReplyPlan } from './reply.js';
import { fetchPrData as actualFetchPrData } from './snapshot.js';
import {
  REPLY_MARKER,
  autofixPrPaths,
  writeState,
  type AutofixPrState,
} from './state.js';

const HEAD = 'a'.repeat(40);
const PREV_HEAD = '0'.repeat(40);
const ROUND_ID = 'round-batch-1';

function comment(
  id: string,
  databaseId: number,
  login = 'alice',
  association = 'COLLABORATOR',
  body = `please fix ${id}`,
) {
  return {
    id,
    databaseId,
    author: { __typename: 'User', login },
    authorAssociation: association,
    body,
    url: `https://github.com/o/r/pull/7#${id}`,
  };
}

function makeThread(
  idx: number,
  extraComments: Array<ReturnType<typeof comment>> = [],
  isResolved = false,
) {
  const rootDb = 100 + idx;
  return {
    id: `T${idx}`,
    isResolved,
    isOutdated: false,
    path: `src/f${idx}.ts`,
    line: idx,
    root: { nodes: [{ databaseId: rootDb }] },
    comments: {
      pageInfo: { hasPreviousPage: false },
      nodes: [comment(`PRRC_${rootDb}`, rootDb), ...extraComments],
    },
  };
}

function makeLiveNode(
  t: ReturnType<typeof makeThread>,
  prOverrides: Partial<{ state: string; headRefOid: string }> = {},
) {
  return {
    id: t.id,
    isResolved: t.isResolved,
    pullRequest: {
      number: 7,
      state: 'OPEN',
      headRefOid: HEAD,
      author: { login: 'me' },
      repository: { nameWithOwner: 'o/r' },
      ...prOverrides,
    },
    root: t.root,
    comments: t.comments,
  };
}

describe('reply.ts lightweight check-skip and batched nodes(ids) recheck', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;
  let planPath: string;
  let nextId: number;

  const seed = (
    threads: Array<ReturnType<typeof makeThread>>,
    stateOverrides: Partial<AutofixPrState> = {},
  ) => {
    const initial: AutofixPrState = {
      version: 1,
      sessionId: 'session-a',
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: 'feat',
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: HEAD,
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
      handledCommentIds: [],
      postedCommentIds: [],
      ...stateOverrides,
    };
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, initial);
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({ headSha: PREV_HEAD, roundId: ROUND_ID, events: [] }),
    );
    const pr: PrData = {
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/o/r/pull/7',
      headRefOid: HEAD,
      mergeable: 'MERGEABLE',
      commits: { nodes: [] },
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads },
      reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    };
    mocks.fetchPrData.mockReturnValue({ pr, viewer: 'me' });
    return pr;
  };

  const runPlan = (plan: ReplyPlan) => {
    writeFileSync(planPath, JSON.stringify(plan));
    return runReply({ pr: 7, planPath, post: true });
  };

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-reply-batch-')));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    paths = autofixPrPaths(repo, 7);
    planPath = join(repo, 'plan.json');
    nextId = 900;
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.chdir(repo);
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    mocks.gh.mockReset();
    mocks.ghWithInput.mockReset();
    mocks.fetchPrData.mockReset();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(repo, { recursive: true, force: true });
  });

  it('passes includeChecks: false when handledChecks needs no live check validation, and true when an unhandled current-head check is present', () => {
    seed([makeThread(1)]);
    mocks.ghWithInput.mockImplementation(() =>
      JSON.stringify({ node_id: `P_${nextId++}`, html_url: 'https://x' }),
    );

    // Empty handledChecks -> includeChecks: false
    runPlan({
      replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
    });
    expect(mocks.fetchPrData.mock.calls[0]![3]).toEqual({
      includeChecks: false,
    });

    // Already-handled or stale-head handledChecks -> still includeChecks: false
    mocks.fetchPrData.mockClear();
    seed([makeThread(1)], { handledChecks: [`Test@${HEAD}@#5`] });
    runPlan({
      handledChecks: [`Test@${HEAD}@#5`, `Test@${PREV_HEAD}@#4`],
    });
    expect(mocks.fetchPrData.mock.calls[0]![3]).toEqual({
      includeChecks: false,
    });

    // Unhandled current-head check -> includeChecks: true!
    mocks.fetchPrData.mockClear();
    const prWithCheck = seed([makeThread(1)]);
    prWithCheck.commits = {
      nodes: [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    __typename: 'CheckRun',
                    databaseId: 5,
                    name: 'Test',
                    status: 'COMPLETED',
                    conclusion: 'FAILURE',
                    detailsUrl: 'https://github.com/o/r/actions/runs/50/job/5',
                  },
                ],
              },
            },
          },
        },
      ],
    };
    runPlan({
      handledChecks: [`Test@${HEAD}@#5`],
    });
    expect(mocks.fetchPrData.mock.calls[0]![3]).toEqual({
      includeChecks: true,
    });
  });

  it('batches 5 resolve candidates into 1 nodes(ids: [...]) GraphQL call instead of 5 serial calls', () => {
    const threads = [1, 2, 3, 4, 5].map((i) => makeThread(i));
    seed(threads);
    const liveById = new Map(threads.map((t) => [t.id, structuredClone(t)]));

    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        const { variables } = JSON.parse(input) as {
          variables: { threadId: string };
        };
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: variables.threadId, isResolved: true },
            },
          },
        });
      }
      const m = /comments\/(\d+)\/replies$/.exec(args[3] ?? '');
      const rootDb = Number(m?.[1]);
      const t = [...liveById.values()].find(
        (x) => x.root.nodes[0]!.databaseId === rootDb,
      )!;
      const body = (JSON.parse(input) as { body: string }).body;
      const id = `POSTED_${nextId++}`;
      t.comments.nodes.push(comment(id, nextId, 'me', 'OWNER', body));
      return JSON.stringify({ node_id: id, html_url: `https://x/${id}` });
    });

    mocks.gh.mockImplementation((...args) => {
      const ids = args
        .filter((a) => a.startsWith('ids[]='))
        .map((a) => a.slice('ids[]='.length));
      expect(ids).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
      return JSON.stringify({
        data: { nodes: ids.map((id) => makeLiveNode(liveById.get(id)!)) },
      });
    });

    const outcome = runPlan({
      replies: [1, 2, 3, 4, 5].map((i) => ({
        replyTo: 100 + i,
        body: `Fixed #${i}.`,
        handled: [`PRRC_${100 + i}`],
        resolve: true,
      })),
    });

    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(outcome.resolvedThreads).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
    expect(outcome.resolveSkipped).toEqual([]);
  });

  it('enforces independent fail-closed guards per thread within a single batch', () => {
    const threads = [1, 2, 3, 4].map((i) => makeThread(i));
    seed(threads);
    const liveById = new Map(threads.map((t) => [t.id, structuredClone(t)]));

    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        const { variables } = JSON.parse(input) as {
          variables: { threadId: string };
        };
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: variables.threadId, isResolved: true },
            },
          },
        });
      }
      const m = /comments\/(\d+)\/replies$/.exec(args[3] ?? '');
      const rootDb = Number(m?.[1]);
      const t = [...liveById.values()].find(
        (x) => x.root.nodes[0]!.databaseId === rootDb,
      )!;
      const body = (JSON.parse(input) as { body: string }).body;
      const id = `POSTED_${nextId++}`;
      t.comments.nodes.push(comment(id, nextId, 'me', 'OWNER', body));
      return JSON.stringify({ node_id: id, html_url: `https://x/${id}` });
    });

    mocks.gh.mockImplementation((...args) => {
      const ids = args
        .filter((a) => a.startsWith('ids[]='))
        .map((a) => a.slice('ids[]='.length));
      // T1: clean; T2: new follow-up; T3: already resolved; T4: truncated history.
      liveById
        .get('T2')!
        .comments.nodes.push(comment('PRRC_FOLLOW', 999, 'alice', 'MEMBER'));
      liveById.get('T3')!.isResolved = true;
      liveById.get('T4')!.comments.pageInfo.hasPreviousPage = true;
      return JSON.stringify({
        data: { nodes: ids.map((id) => makeLiveNode(liveById.get(id)!)) },
      });
    });

    const outcome = runPlan({
      replies: [1, 2, 3, 4].map((i) => ({
        replyTo: 100 + i,
        body: `Fixed #${i}.`,
        handled: [`PRRC_${100 + i}`],
        resolve: true,
      })),
    });

    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(outcome.resolvedThreads).toEqual(['T1']);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 102, reason: 'new_comment_in_thread' },
      { replyTo: 103, reason: 'already_resolved' },
      { replyTo: 104, reason: 'incomplete_history' },
    ]);
  });

  it('isolates a partial NOT_FOUND batch error via per-thread fallback without poisoning valid siblings', () => {
    const threads = [1, 2, 3].map((i) => makeThread(i));
    seed(threads);
    const liveById = new Map(threads.map((t) => [t.id, structuredClone(t)]));

    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        const { variables } = JSON.parse(input) as {
          variables: { threadId: string };
        };
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: variables.threadId, isResolved: true },
            },
          },
        });
      }
      const m = /comments\/(\d+)\/replies$/.exec(args[3] ?? '');
      const rootDb = Number(m?.[1]);
      const t = [...liveById.values()].find(
        (x) => x.root.nodes[0]!.databaseId === rootDb,
      )!;
      const body = (JSON.parse(input) as { body: string }).body;
      const id = `POSTED_${nextId++}`;
      t.comments.nodes.push(comment(id, nextId, 'me', 'OWNER', body));
      return JSON.stringify({ node_id: id, html_url: `https://x/${id}` });
    });

    mocks.gh.mockImplementation((...args) => {
      if (args.some((a) => a.startsWith('ids[]='))) {
        // Simulate real gh api graphql exit 1 on partial NOT_FOUND for T2.
        const err = Object.assign(
          new Error(
            "gh: Could not resolve to a node with the global id of 'T2'",
          ),
          {
            stdout: JSON.stringify({
              data: {
                nodes: [
                  makeLiveNode(liveById.get('T1')!),
                  null,
                  makeLiveNode(liveById.get('T3')!),
                ],
              },
              errors: [
                {
                  type: 'NOT_FOUND',
                  path: ['nodes', 1],
                  message:
                    "Could not resolve to a node with the global id of 'T2'",
                },
              ],
            }),
            stderr:
              "gh: Could not resolve to a node with the global id of 'T2'",
          },
        );
        throw err;
      }
      const idArg = args.find((a) => a.startsWith('id='))!.slice('id='.length);
      if (idArg === 'T2') {
        return JSON.stringify({ data: { node: null } });
      }
      return JSON.stringify({
        data: { node: makeLiveNode(liveById.get(idArg)!) },
      });
    });

    const outcome = runPlan({
      replies: [1, 2, 3].map((i) => ({
        replyTo: 100 + i,
        body: `Fixed #${i}.`,
        handled: [`PRRC_${100 + i}`],
        resolve: true,
      })),
    });

    expect(outcome.resolvedThreads).toEqual(['T1', 'T3']);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 102, reason: 'thread_not_found' },
    ]);
  });

  it('fails closed on whole-field path:["nodes"] (e.g. FORBIDDEN/INTERNAL) and indexed INTERNAL errors without fanning out', () => {
    for (const errors of [
      [
        {
          type: 'FORBIDDEN',
          path: ['nodes'],
          message: 'Resource protected by organization SAML enforcement',
        },
      ],
      [{ type: 'INTERNAL', path: ['nodes', 0], message: 'Internal error' }],
    ]) {
      mocks.gh.mockReset();
      mocks.ghWithInput.mockReset();
      const threads = [1, 2, 3].map((i) => makeThread(i));
      seed(threads);
      mocks.ghWithInput.mockImplementation(() =>
        JSON.stringify({ node_id: `P_${nextId++}`, html_url: 'https://x' }),
      );
      mocks.gh.mockImplementation(() => JSON.stringify({ errors }));

      const outcome = runPlan({
        replies: [1, 2, 3].map((i) => ({
          replyTo: 100 + i,
          body: `Fixed #${i}.`,
          handled: [`PRRC_${100 + i}`],
          resolve: true,
        })),
      });

      expect(mocks.gh).toHaveBeenCalledTimes(1);
      expect(outcome.resolvedThreads).toEqual([]);
      expect(outcome.resolveSkipped).toEqual([
        { replyTo: 101, reason: 'recheck_failed' },
        { replyTo: 102, reason: 'recheck_failed' },
        { replyTo: 103, reason: 'recheck_failed' },
      ]);
    }
  });

  it('fails closed on global RATE_LIMITED GraphQL errors without fanning out into N fallback calls', () => {
    const threads = [1, 2, 3].map((i) => makeThread(i));
    seed(threads);
    mocks.ghWithInput.mockImplementation(() =>
      JSON.stringify({ node_id: `P_${nextId++}`, html_url: 'https://x' }),
    );
    mocks.gh.mockImplementation(() =>
      JSON.stringify({
        errors: [
          { type: 'RATE_LIMITED', message: 'API rate limit already exceeded' },
        ],
      }),
    );

    const outcome = runPlan({
      replies: [1, 2, 3].map((i) => ({
        replyTo: 100 + i,
        body: `Fixed #${i}.`,
        handled: [`PRRC_${100 + i}`],
        resolve: true,
      })),
    });

    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(outcome.resolvedThreads).toEqual([]);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'recheck_failed' },
      { replyTo: 102, reason: 'recheck_failed' },
      { replyTo: 103, reason: 'recheck_failed' },
    ]);
  });

  it('fails closed on pure transport error without amplifying into N individual calls', () => {
    const threads = [1, 2, 3].map((i) => makeThread(i));
    seed(threads);
    mocks.ghWithInput.mockImplementation(() =>
      JSON.stringify({ node_id: `P_${nextId++}`, html_url: 'https://x' }),
    );
    mocks.gh.mockImplementation(() => {
      throw new Error('ECONNRESET');
    });

    const outcome = runPlan({
      replies: [1, 2, 3].map((i) => ({
        replyTo: 100 + i,
        body: `Fixed #${i}.`,
        handled: [`PRRC_${100 + i}`],
        resolve: true,
      })),
    });

    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(outcome.resolvedThreads).toEqual([]);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'recheck_failed' },
      { replyTo: 102, reason: 'recheck_failed' },
      { replyTo: 103, reason: 'recheck_failed' },
    ]);
  });

  it('chunks batches past MAX_RECHECK_BATCH_SIZE and re-runs single-thread live recheck on 502 retry', () => {
    const count = MAX_RECHECK_BATCH_SIZE + 5;
    const threads = Array.from({ length: count }, (_, idx) =>
      makeThread(idx + 1, [
        comment(
          `P_${idx + 1}`,
          5000 + idx,
          'me',
          'OWNER',
          `Fixed.\n\n${REPLY_MARKER}`,
        ),
      ]),
    );
    seed(threads, {
      handledCommentIds: threads.map((t) => t.comments.nodes[0]!.id),
    });
    const liveById = new Map(threads.map((t) => [t.id, structuredClone(t)]));

    const batchSizes: number[] = [];
    const singleIds: string[] = [];
    mocks.gh.mockImplementation((...args) => {
      const ids = args
        .filter((a) => a.startsWith('ids[]='))
        .map((a) => a.slice('ids[]='.length));
      if (ids.length > 0) {
        batchSizes.push(ids.length);
        return JSON.stringify({
          data: { nodes: ids.map((id) => makeLiveNode(liveById.get(id)!)) },
        });
      }
      const id = args.find((a) => a.startsWith('id='))!.slice('id='.length);
      singleIds.push(id);
      return JSON.stringify({
        data: {
          node: makeLiveNode(liveById.get(id)!, { headRefOid: 'b'.repeat(40) }),
        },
      });
    });

    let failedT2Once = false;
    mocks.ghWithInput.mockImplementation((input) => {
      const { variables } = JSON.parse(input) as {
        variables: { threadId: string };
      };
      if (variables.threadId === 'T2' && !failedT2Once) {
        failedT2Once = true;
        throw new Error('gh: HTTP 502: Bad Gateway');
      }
      return JSON.stringify({
        data: {
          resolveReviewThread: {
            thread: { id: variables.threadId, isResolved: true },
          },
        },
      });
    });

    const outcome = runPlan({
      replies: threads.map((t) => ({
        replyTo: t.root.nodes[0]!.databaseId,
        body: 'Fixed.',
        handled: [t.comments.nodes[0]!.id],
        resolve: true,
      })),
    });

    // 55 threads -> 2 batch calls (50 + 5) + 1 single-thread retry recheck for T2 = 3 total reads!
    expect(batchSizes).toEqual([MAX_RECHECK_BATCH_SIZE, 5]);
    expect(singleIds).toEqual(['T2']);
    expect(outcome.resolvedThreads).toHaveLength(count - 1);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 102, reason: 'head_mismatch' },
    ]);
  });

  it('fetchPrData with includeChecks: false omits commits/statusCheckRollup/checkSuites from the GraphQL query', async () => {
    const actual =
      await vi.importActual<typeof import('./snapshot.js')>('./snapshot.js');
    expect(actualFetchPrData).toBe(mocks.fetchPrData);
    mocks.gh.mockReturnValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: 'me' },
          repository: {
            pullRequest: {
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/o/r/pull/7',
              headRefOid: HEAD,
              mergeable: 'MERGEABLE',
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
              reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
              comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            },
          },
        },
      }),
    );

    const res = actual.fetchPrData(
      { owner: 'o', repo: 'r', prNumber: 7 },
      undefined,
      Number.POSITIVE_INFINITY,
      { includeChecks: false },
    );
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    const queryArg = mocks.gh.mock.calls[0]!.find((a) =>
      a.startsWith('query='),
    );
    expect(queryArg).not.toContain('statusCheckRollup');
    expect(queryArg).not.toContain('checkSuites');
    expect(queryArg).not.toContain('commits(');
    expect(res.pr.commits.nodes).toEqual([]);
  });
});
