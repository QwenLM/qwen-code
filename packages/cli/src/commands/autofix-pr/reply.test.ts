/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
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
vi.mock('./snapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./snapshot.js')>()),
  fetchPrData: mocks.fetchPrData,
}));

import { parsePlan, runReply, type ReplyPlan } from './reply.js';
import {
  REPLY_MARKER,
  autofixPrPaths,
  readState,
  writeState,
  type AutofixPrState,
} from './state.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

const HEAD = 'a'.repeat(40);

function comment(id: string, login: string, association: string) {
  return {
    id,
    databaseId: Number(id.replace(/\D/g, '')) || undefined,
    author: { __typename: 'User', login },
    authorAssociation: association,
    body: `please fix ${id}`,
    url: `https://github.com/o/r/pull/7#${id}`,
  };
}

function thread(id: string, comments: Array<ReturnType<typeof comment>>) {
  return {
    id,
    isResolved: false,
    isOutdated: false,
    path: 'src/a.ts',
    line: 3,
    root: { nodes: [{ databaseId: comments[0].databaseId ?? 0 }] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: comments },
  };
}

function liveThreadResponse(
  t: ReturnType<typeof thread> | null,
  prOverrides: Partial<{
    number: number;
    state: string;
    headRefOid: string;
    author: { login: string } | null;
    repository: { nameWithOwner: string };
  }> = {},
): string {
  return JSON.stringify({
    data: {
      node: t
        ? {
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
          }
        : null,
    },
  });
}

function prData(overrides: Partial<PrData> = {}): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    commits: {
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
                    detailsUrl: 'https://github.com/o/r/actions/runs/50/job/1',
                  },
                ],
              },
            },
          },
        },
      ],
    },
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [
        thread('T1', [comment('PRRC_101', 'alice', 'COLLABORATOR')]),
        thread('T2', [comment('PRRC_201', 'stranger', 'NONE')]),
      ],
    },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        comment('IC_1', 'bob', 'MEMBER'),
        comment('IC_2', 'stranger', 'NONE'),
      ],
    },
    ...overrides,
  };
}

describe('runReply', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;
  let planPath: string;
  let nextId: number;

  const state = () => readState(paths.statePath)!;
  const posts = () =>
    mocks.ghWithInput.mock.calls.map(([input, ...args]) => ({
      path: args[3],
      body: (JSON.parse(input) as { body: string }).body,
    }));
  const reply = (plan: ReplyPlan, post = true) => {
    writeFileSync(planPath, JSON.stringify(plan));
    return runReply({ pr: 7, planPath, post });
  };

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-reply-')));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    paths = autofixPrPaths(repo, 7);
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
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
    };
    execFileSync('mkdir', ['-p', join(repo, '.qwen', 'tmp')]);
    writeState(paths.statePath, initial);
    planPath = join(repo, '.qwen', 'tmp', 'autofix-pr-7-plan.json');
    nextId = 1;
    mocks.gh.mockReset();
    mocks.ghWithInput.mockReset();
    mocks.ghWithInput.mockImplementation(() => {
      const id = nextId++;
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    mocks.fetchPrData.mockReset();
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData(),
      viewer: 'me',
    }));
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(repo, { recursive: true, force: true });
  });

  it('posts thread replies and the summary with the marker, and records every id', () => {
    const outcome = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Fixed in abc1234: renamed.',
          handled: ['PRRC_101'],
        },
      ],
      summary: { body: 'Pushed abc1234: fixed Test.', handled: ['IC_1'] },
      handledChecks: [`Test@${HEAD}@#5`],
    });
    expect(posts()).toEqual([
      {
        path: 'repos/o/r/pulls/7/comments/101/replies',
        body: `Fixed in abc1234: renamed.\n\n${REPLY_MARKER}`,
      },
      {
        path: 'repos/o/r/issues/7/comments',
        body: `Pushed abc1234: fixed Test.\n\n${REPLY_MARKER}`,
      },
    ]);
    expect(outcome).toMatchObject({
      skipped: 0,
      handledCommentIds: 2,
      handledChecks: 1,
    });
    expect(outcome.posted.map((p) => p.kind)).toEqual(['thread', 'summary']);
    expect(state()).toMatchObject({
      postedCommentIds: ['POSTED_1', 'POSTED_2'],
      handledCommentIds: ['PRRC_101', 'IC_1'],
      handledChecks: [`Test@${HEAD}@#5`],
      summarizedSha: HEAD,
    });
  });

  it('keeps a single marker on a body that already ends with it', () => {
    reply({
      replies: [
        {
          replyTo: 101,
          body: `Not changed: by design.\n\n${REPLY_MARKER}\n`,
          handled: ['PRRC_101'],
        },
      ],
    });
    expect(posts()[0].body).toBe(`Not changed: by design.\n\n${REPLY_MARKER}`);
  });

  it('replies only to threads with a new trusted comment, and posts nothing when one is refused', () => {
    // A thread whose only comment is from an untrusted author.
    expect(() =>
      reply({
        replies: [
          { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] },
          { replyTo: 201, body: 'Fixed.', handled: ['PRRC_201'] },
        ],
      }),
    ).toThrow(
      refused(
        'plan_invalid',
        /thread 201 has no new comment from a trusted author/,
      ),
    );
    // A thread that does not exist.
    expect(() =>
      reply({ replies: [{ replyTo: 999, body: 'Fixed.', handled: ['X'] }] }),
    ).toThrow(/thread 999/);
    // A comment that is not in the thread named.
    expect(() =>
      reply({ replies: [{ replyTo: 101, body: 'Fixed.', handled: ['IC_1'] }] }),
    ).toThrow(refused('plan_invalid', /outside it or not actionable: IC_1/));
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(state().handledCommentIds).toEqual([]);
  });

  it('refuses to mark an untrusted comment, or an unknown failure of the head, as handled', () => {
    expect(() => reply({ handled: ['IC_2'] })).toThrow(
      refused('plan_invalid', /does not act on/),
    );
    expect(() => reply({ summary: { body: 'x', handled: ['IC_9'] } })).toThrow(
      refused('plan_invalid', /not a new comment from a trusted author/),
    );
    // No failure snapshot reported, earlier or later than the one it does.
    for (const key of [
      `Test@${HEAD}@#4`,
      `Test@${HEAD}@#6`,
      `Lint@${HEAD}@#on:1:pull_request_review`,
    ]) {
      expect(() => reply({ handledChecks: [key] })).toThrow(
        refused('plan_invalid', /not a failure snapshot reports/),
      );
    }
    // Not a key at all, rather than one of another head.
    for (const key of ['Test@#5', `Test@${HEAD}@#5@ended`]) {
      expect(() => reply({ handledChecks: [key] })).toThrow(
        refused('plan_invalid', /is not the `key` of a ci_failed event/),
      );
    }
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(state().handledChecks).toBeUndefined();
  });

  it("records a failure the round's snapshot reported, though the head moved on from it since", () => {
    const gate = `Gate@${HEAD}@#on:9:pull_request_review`;
    const startup = `CI@${HEAD}@#startup:3:pull_request`;
    const earlier = `Test@${HEAD}@#4`;
    const deferred = `Build@${HEAD}@#7`;
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({
        events: [
          { type: 'ci_failed', check: 'Gate', key: gate, runId: 90 },
          { type: 'ci_failed', check: 'CI', key: startup, runId: null },
          { type: 'ci_failed', check: 'Test', key: earlier, runId: 40 },
          { type: 'ci_failed', check: 'Build', key: deferred, runId: 70 },
        ],
      }),
    );
    // The round deferred Build's run: it is answered once the run ends.
    writeState(paths.statePath, {
      ...state(),
      deferredRuns: [70],
      heldChecks: [`70:run:15368:2:pull_request:Build@${HEAD}@7`],
    });
    // A stranger's review started Gate again while the round ran; CI
    // started this time; Test ran again (#5).
    const moved = prData();
    moved.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'CheckRun',
      databaseId: 9,
      name: 'Gate',
      status: 'QUEUED',
      conclusion: null,
      detailsUrl: 'https://github.com/o/r/actions/runs/90/job/9',
    });
    const build = (databaseId: number, run: number, suite: string) => ({
      __typename: 'CheckRun' as const,
      databaseId,
      name: 'Build',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/${databaseId}`,
      checkSuite: {
        status: suite,
        app: { databaseId: 15368 },
        workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
      },
    });
    const contexts = moved.commits.nodes[0]!.commit.statusCheckRollup!.contexts;
    contexts.nodes.push(build(7, 70, 'IN_PROGRESS'));
    mocks.fetchPrData.mockImplementation(() => ({ pr: moved, viewer: 'me' }));
    expect(
      reply({ handledChecks: [gate, startup, earlier, deferred] }),
    ).toMatchObject({
      handledChecks: 3,
      ignoredChecks: 1,
    });
    // Gate's next failure on this head carries the key: it stays handled.
    expect(state().handledChecks).toEqual([gate, startup, earlier]);
    // Lint failed in run 70 after the deferral, which held nothing of it:
    // the round answered it, and a review started its workflow again since.
    const lint = `Lint@${HEAD}@#on:3:pull_request_review`;
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({
        events: [
          { type: 'ci_failed', check: 'Lint', key: lint, runId: 70 },
          { type: 'ci_failed', check: 'Build', key: deferred, runId: 70 },
        ],
      }),
    );
    const job = (databaseId: number, run: number, status: string) => ({
      __typename: 'CheckRun' as const,
      databaseId,
      name: 'Lint',
      status,
      conclusion: status === 'COMPLETED' ? 'FAILURE' : null,
      detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/${databaseId}`,
      checkSuite: {
        status: 'IN_PROGRESS',
        app: { databaseId: 15368 },
        workflowRun: {
          event: 'pull_request_review',
          workflow: { databaseId: 3 },
        },
      },
    });
    contexts.nodes.push(job(8, 70, 'COMPLETED'), job(12, 90, 'QUEUED'));
    expect(reply({ handledChecks: [lint] })).toMatchObject({
      handledChecks: 1,
      ignoredChecks: 0,
    });
    // A later run of Build took the place of the deferred one, which the
    // gate will not report again: the round's answer stands.
    contexts.nodes.push(build(9, 71, 'IN_PROGRESS'));
    expect(reply({ handledChecks: [deferred] })).toMatchObject({
      handledChecks: 1,
      ignoredChecks: 0,
    });
    // A failure neither the file nor the head reports is still refused.
    expect(() => reply({ handledChecks: [`Test@${HEAD}@#3`] })).toThrow(
      /not a failure snapshot reports/,
    );
  });

  it("reads the round's snapshot a background fix claimed, until a round prepares another", () => {
    const gate = `Gate@${HEAD}@#on:9:pull_request_review`;
    const claimed = join(
      dirname(paths.statePath),
      'autofix-pr-7-fix-snapshot.json',
    );
    writeFileSync(
      claimed,
      JSON.stringify({
        events: [{ type: 'ci_failed', check: 'Gate', key: gate, runId: 90 }],
      }),
    );
    // Started again while the fix ran: the head no longer reports it.
    const moved = prData();
    moved.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'CheckRun',
      databaseId: 9,
      name: 'Gate',
      status: 'QUEUED',
      conclusion: null,
      detailsUrl: 'https://github.com/o/r/actions/runs/90/job/9',
    });
    mocks.fetchPrData.mockImplementation(() => ({ pr: moved, viewer: 'me' }));
    // A round prepared its own snapshot since: the claimed one says nothing.
    writeFileSync(paths.snapshotPath, JSON.stringify({ events: [] }));
    expect(() => reply({ handledChecks: [gate] })).toThrow(
      /not a failure snapshot reports/,
    );
    rmSync(paths.snapshotPath);
    expect(reply({ handledChecks: [gate] })).toMatchObject({
      handledChecks: 1,
    });
  });

  it("checks bot threads opened since the snapshot leniently: they are not the plan's", () => {
    reply({ handled: ['IC_1'] });
    expect(mocks.fetchPrData.mock.calls[0]![1]).toMatchObject({
      strict: false,
    });
  });

  it('records the comments a plan handled without a reply of their own, once', () => {
    expect(reply({ handled: ['IC_1'] })).toMatchObject({
      posted: [],
      handledCommentIds: 1,
    });
    expect(state().handledCommentIds).toEqual(['IC_1']);
    expect(reply({ handled: ['IC_1'] })).toMatchObject({
      handledCommentIds: 0,
    });
    expect(state().handledCommentIds).toEqual(['IC_1']);
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('after a push, judges the plan by the head the watch pushed, even while the API lags', () => {
    const pushed = 'b'.repeat(40);
    // `push` recorded the new head; the API still shows the old one.
    writeState(paths.statePath, {
      ...state(),
      lastKnownHeadSha: pushed,
      pushedShas: [pushed],
      summarizedSha: HEAD,
    });
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ mergeable: 'UNKNOWN' }),
      viewer: 'me',
    }));
    const outcome = reply({
      replies: [{ replyTo: 101, body: 'Fixed in bbb.', handled: ['PRRC_101'] }],
      summary: { body: 'Pushed bbb.' },
      handledChecks: [`Test@${HEAD}@#5`],
      handledConflict: true,
    });
    // The old head's failure is history; the push's summary is due.
    expect(outcome).toMatchObject({
      handledChecks: 0,
      ignoredChecks: 1,
      summarySkipped: false,
    });
    expect(posts().map((p) => p.path)).toEqual([
      'repos/o/r/pulls/7/comments/101/replies',
      'repos/o/r/issues/7/comments',
    ]);
    // GitHub reports UNKNOWN until it has recomputed the merge: the
    // conflict left for a human is recorded against the pushed head.
    expect(state()).toMatchObject({
      handledChecks: [],
      handledConflictSha: pushed,
      summarizedSha: pushed,
    });
  });

  it("ignores failures of the round's head when someone else pushed while it ran", () => {
    const theirs = 'c'.repeat(40);
    // The round declined Test on HEAD; the author pushed meanwhile.
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ headRefOid: theirs }),
      viewer: 'me',
    }));
    const outcome = reply({
      replies: [{ replyTo: 101, body: 'Not changed.', handled: ['PRRC_101'] }],
      handledChecks: [`Test@${HEAD}@#5`],
    });
    expect(outcome).toMatchObject({ ignoredChecks: 1, handledChecks: 0 });
    expect(posts()).toHaveLength(1);
  });

  it('records a conflict left for a human unless the head merges cleanly', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ mergeable: 'CONFLICTING' }),
      viewer: 'me',
    }));
    reply({ handledConflict: true });
    expect(state().handledConflictSha).toBe(HEAD);

    writeState(paths.statePath, { ...state(), handledConflictSha: null });
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ mergeable: 'MERGEABLE' }),
      viewer: 'me',
    }));
    reply({ handledConflict: true });
    expect(state().handledConflictSha).toBeNull();

    // UNKNOWN on a head the watch did not push says nothing of a conflict.
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ mergeable: 'UNKNOWN' }),
      viewer: 'me',
    }));
    reply({ handledConflict: true });
    expect(state().handledConflictSha).toBeNull();
  });

  it('answers the comments of a reply that are still open, not the ones answered already', () => {
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: ['PRRC_101'],
    });
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [
              comment('PRRC_101', 'alice', 'COLLABORATOR'),
              comment('PRRC_102', 'alice', 'COLLABORATOR'),
            ]),
          ],
        },
      }),
      viewer: 'me',
    }));
    const outcome = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101', 'PRRC_102'] },
      ],
    });
    // A comment that arrived while the round ran is not left unanswered.
    expect(outcome).toMatchObject({ skipped: 0, handledCommentIds: 1 });
    expect(posts()).toHaveLength(1);
    expect(state().handledCommentIds).toEqual(['PRRC_101', 'PRRC_102']);
  });

  it('with --no-post records the summary as given, so a later run does not post it', () => {
    reply({ summary: { body: 'Pushed.' } }, false);
    expect(state().summarizedSha).toBe(HEAD);
    expect(reply({ summary: { body: 'Pushed.' } })).toMatchObject({
      posted: [],
      skipped: 0,
      summarySkipped: true,
    });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('with --no-post records what was handled and posts nothing', () => {
    const outcome = reply(
      {
        replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
        summary: { body: 'Pushed.', handled: ['IC_1'] },
      },
      false,
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(outcome.posted).toEqual([]);
    expect(state()).toMatchObject({
      handledCommentIds: ['PRRC_101', 'IC_1'],
      postedCommentIds: [],
    });
  });

  it('lists what the round left for a person on its head, once, newest last', () => {
    const plan: ReplyPlan = {
      handledChecks: [`Test@${HEAD}@#5`],
      needsHuman: [
        'Test:   fails\u202e again\n after\u001b[2J its re-run',
        `${'😀'.repeat(400)}`,
      ],
    };
    reply(plan);
    const first = state().needsHuman!;
    expect(first.map(({ sha, text }) => ({ sha, text }))).toEqual([
      // Control and format characters do not reach the list.
      { sha: HEAD, text: 'Test: fails again after [2J its re-run' },
      // Cut by code point: no half of a surrogate pair is kept.
      { sha: HEAD, text: `${'😀'.repeat(299)}…` },
    ]);
    expect(Date.parse(first[0].at)).not.toBeNaN();
    expect(
      state().activity?.events.filter((e) => e.kind === 'needsHuman'),
    ).toHaveLength(1);
    // The same plan run again lists nothing twice.
    reply(plan);
    expect(state().needsHuman).toEqual(first);
    expect(
      state().activity?.events.filter((e) => e.kind === 'needsHuman'),
    ).toHaveLength(1);
    reply({ needsHuman: ['IC_9: a design call'] }, false);
    expect(
      state().activity?.events.filter((e) => e.kind === 'needsHuman'),
    ).toHaveLength(2);
    expect(state().needsHuman!.map(({ text }) => text)).toEqual([
      'Test: fails again after [2J its re-run',
      `${'😀'.repeat(299)}…`,
      'IC_9: a design call',
    ]);
  });

  // FIFOs are POSIX only.
  it.skipIf(process.platform === 'win32')(
    'never blocks on a snapshot that is not a regular file',
    () => {
      execFileSync('mkfifo', [paths.snapshotPath]);
      expect(reply({ handled: [] })).toMatchObject({ posted: [], skipped: 0 });
    },
  );

  it('posts nothing for a round its task no longer drives', () => {
    writeState(paths.statePath, {
      ...state(),
      watch: { every: 2, reply: false, instructions: '', task: 'bbbbbbbbbbbb' },
    });
    writeFileSync(
      planPath,
      JSON.stringify({
        replies: [{ replyTo: 101, body: 'x', handled: ['PRRC_101'] }],
      }),
    );
    // A later start turned replies off: the old task's round is not heard.
    expect(() =>
      runReply({ pr: 7, planPath, post: true, task: 'aaaaaaaaaaaa' }),
    ).toThrow(/task aaaaaaaaaaaa no longer drives/);
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('posts nothing on a watch started with --no-reply, whatever the round passes', () => {
    writeState(paths.statePath, {
      ...state(),
      watch: { every: 2, reply: false, instructions: '', task: 'aaaaaaaaaaaa' },
    });
    writeFileSync(
      planPath,
      JSON.stringify({
        replies: [{ replyTo: 101, body: 'x', handled: ['PRRC_101'] }],
      }),
    );
    expect(() =>
      runReply({ pr: 7, planPath, post: true, task: 'aaaaaaaaaaaa' }),
    ).toThrow(
      refused(
        'plan_invalid',
        /started with --no-reply: run reply with --no-post/,
      ),
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(() =>
      runReply({ pr: 7, planPath, post: false, task: 'aaaaaaaaaaaa' }),
    ).not.toThrow();
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    // A `--once` round, with no task, has options of its own.
    expect(() => runReply({ pr: 7, planPath, post: true })).not.toThrow(
      /--no-reply/,
    );
  });

  it('posts nothing for a watch cleanup ended', () => {
    writeState(paths.statePath, {
      ...state(),
      ended: { at: '2026-10-25T00:00:00.000Z', reason: 'kept' },
    });
    expect(() =>
      reply({ replies: [{ replyTo: 101, body: 'x', handled: ['PRRC_101'] }] }),
    ).toThrow(/watch was stopped/);
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('keeps only the newest items a person has to look at', () => {
    reply({
      needsHuman: Array.from({ length: 25 }, (_, i) => `item ${i}`),
    });
    const texts = state().needsHuman!.map(({ text }) => text);
    expect(texts).toHaveLength(20);
    expect(texts[0]).toBe('item 5');
    expect(texts.at(-1)).toBe('item 24');
  });

  it('after a failed post, a retry of the same plan posts only what is missing', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [comment('PRRC_101', 'alice', 'COLLABORATOR')]),
            thread('T3', [comment('PRRC_301', 'carol', 'OWNER')]),
          ],
        },
      }),
      viewer: 'me',
    }));
    const plan: ReplyPlan = {
      replies: [
        { replyTo: 101, body: 'Fixed in abc: one.', handled: ['PRRC_101'] },
        { replyTo: 301, body: 'Fixed in abc: two.', handled: ['PRRC_301'] },
      ],
      summary: { body: 'Pushed abc.' },
    };
    let calls = 0;
    mocks.ghWithInput.mockImplementation(() => {
      calls += 1;
      if (calls === 2) throw new Error('HTTP 502');
      return JSON.stringify({ node_id: `POSTED_${calls}`, html_url: '' });
    });
    expect(() => reply(plan)).toThrow(/HTTP 502/);
    expect(state()).toMatchObject({
      postedCommentIds: ['POSTED_1'],
      handledCommentIds: ['PRRC_101'],
    });

    const retry = reply(plan);
    expect(retry.skipped).toBe(1);
    expect(posts().map((p) => p.path)).toEqual([
      'repos/o/r/pulls/7/comments/101/replies',
      'repos/o/r/pulls/7/comments/301/replies',
      'repos/o/r/pulls/7/comments/301/replies',
      'repos/o/r/issues/7/comments',
    ]);
    // A third run finds everything posted.
    const third = reply(plan);
    expect(third).toMatchObject({
      posted: [],
      skipped: 2,
      summarySkipped: true,
    });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(4);
  });

  it('keeps what a round left for a person when a later post fails', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [comment('PRRC_101', 'alice', 'COLLABORATOR')]),
            thread('T3', [comment('PRRC_301', 'carol', 'OWNER')]),
          ],
        },
      }),
      viewer: 'me',
    }));
    let calls = 0;
    mocks.ghWithInput.mockImplementation(() => {
      calls += 1;
      if (calls === 2) throw new Error('HTTP 502');
      return JSON.stringify({ node_id: `POSTED_${calls}`, html_url: '' });
    });
    const second = {
      replyTo: 301,
      body: 'Fixed in abc: two.',
      handled: ['PRRC_301'],
    };
    expect(() =>
      reply({
        replies: [
          {
            replyTo: 101,
            body: 'Needs a human decision: the API.',
            handled: ['PRRC_101'],
          },
          second,
        ],
        needsHuman: ['PRRC_101: whether to keep the API'],
      }),
    ).toThrow(/HTTP 502/);
    // The first reply marked its comment handled: the next round answers
    // only the second, and has nothing to say about the first.
    expect(state()).toMatchObject({ handledCommentIds: ['PRRC_101'] });
    reply({ replies: [second] });
    expect(state().handledCommentIds).toEqual(['PRRC_101', 'PRRC_301']);
    expect(state().needsHuman!.map(({ text }) => text)).toEqual([
      'PRRC_101: whether to keep the API',
    ]);
  });

  it('recognizes a reply whose answer was lost by what it was posted for, not by the next plan', () => {
    // The POST reaches GitHub; its answer does not.
    mocks.ghWithInput.mockImplementation(() => {
      throw new Error('HTTP 502');
    });
    expect(() =>
      reply({
        replies: [
          { replyTo: 101, body: 'Fixed in abc.', handled: ['PRRC_101'] },
        ],
      }),
    ).toThrow(/HTTP 502/);
    expect(state().pendingPosts).toHaveLength(1);
    const landed = {
      ...comment('PRRC_150', 'me', 'OWNER'),
      body: `Fixed in abc.\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [
              comment('PRRC_101', 'alice', 'COLLABORATOR'),
              landed,
            ]),
          ],
        },
      }),
      viewer: 'me',
    }));
    mocks.ghWithInput.mockReset();
    // The next round words its answer differently.
    const outcome = reply({
      replies: [
        { replyTo: 101, body: 'Renamed as asked.', handled: ['PRRC_101'] },
      ],
    });
    expect(outcome).toMatchObject({ adopted: 1, skipped: 1, posted: [] });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(state()).toMatchObject({
      postedCommentIds: ['PRRC_150'],
      handledCommentIds: ['PRRC_101'],
      pendingPosts: [],
    });
  });

  it("counts an adopted summary for the head it reported, not a later push's", () => {
    // Round N's push summary on HEAD landed; its answer was lost.
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection reset');
    });
    expect(() => reply({ summary: { body: 'Pushed aaa.' } })).toThrow(
      /connection reset/,
    );
    const landed = {
      ...comment('IC_50', 'me', 'OWNER'),
      body: `Pushed aaa.\n\n${REPLY_MARKER}`,
    };
    // Round N+1 pushed bbb and reports it.
    const pushed = 'b'.repeat(40);
    writeState(paths.statePath, {
      ...state(),
      lastKnownHeadSha: pushed,
      pushedShas: [pushed],
    });
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        headRefOid: pushed,
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [landed],
        },
      }),
      viewer: 'me',
    }));
    const outcome = reply({ summary: { body: 'Pushed bbb.' } });
    expect(outcome).toMatchObject({ adopted: 1, summarySkipped: false });
    expect(outcome.posted.map((p) => p.kind)).toEqual(['summary']);
    expect(state().summarizedSha).toBe(pushed);
  });

  it("still summarizes a push when the summary's comments were answered meanwhile", () => {
    const pushed = 'b'.repeat(40);
    writeState(paths.statePath, {
      ...state(),
      lastKnownHeadSha: pushed,
      pushedShas: [pushed],
      summarizedSha: HEAD,
      handledCommentIds: ['IC_1'],
    });
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ headRefOid: pushed }),
      viewer: 'me',
    }));
    const outcome = reply({
      summary: { body: 'Pushed bbb: renamed.', handled: ['IC_1'] },
    });
    expect(outcome).toMatchObject({ summarySkipped: false });
    expect(posts().map((p) => p.path)).toEqual(['repos/o/r/issues/7/comments']);
    expect(state().summarizedSha).toBe(pushed);
    // Once.
    expect(
      reply({ summary: { body: 'Pushed bbb: renamed.', handled: ['IC_1'] } }),
    ).toMatchObject({
      summarySkipped: true,
    });
  });

  it('reports a blocked round even on a head an earlier round already summarized', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const plan: ReplyPlan = {
      summary: { body: 'Needs a human: Test fails outside the PR.' },
      needsHuman: ['Test: whether the runner image is ours to fix'],
    };
    expect(reply(plan)).toMatchObject({ summarySkipped: false });
    expect(posts().map((p) => p.path)).toEqual(['repos/o/r/issues/7/comments']);
    // What was reported is keyed apart from what was recorded for `status`.
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['Test: whether the runner image is ours to fix'],
    });
    // The same items never post it twice.
    expect(reply(plan)).toMatchObject({ summarySkipped: true });
    expect(posts()).toHaveLength(1);
    // Nothing new for a person on a head already summarized: quiet.
    expect(reply({ summary: { body: 'Still blocked.' } })).toMatchObject({
      summarySkipped: true,
    });
    // A new item on that same head is reported.
    expect(
      reply({
        summary: { body: 'Needs a human: the API change.' },
        needsHuman: ['PRRC_101: whether to keep the API'],
      }),
    ).toMatchObject({ summarySkipped: false });
    expect(posts()).toHaveLength(2);
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: [
        'Test: whether the runner image is ours to fix',
        'PRRC_101: whether to keep the API',
      ],
    });
  });

  it('with --no-post records a blocked summary and posts nothing', () => {
    // Summarized already: only the blocked items can make this summary due,
    // so the test cannot pass on the once-per-head path alone.
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const plan: ReplyPlan = {
      summary: { body: 'Needs a human: Test.' },
      needsHuman: ['Test: the runner image'],
    };
    expect(reply(plan, false).posted).toEqual([]);
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    expect(state().summarizedSha).toBe(HEAD);
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['Test: the runner image'],
    });
    expect(reply(plan)).toMatchObject({ summarySkipped: true });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('still owes the PR its blocked summary when the POST never reached it', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const plan: ReplyPlan = {
      summary: { body: 'Needs a human: Test fails outside the PR.' },
      needsHuman: ['Test: whether the runner image is ours to fix'],
      handledChecks: [`Test@${HEAD}@#5`],
    };
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection refused');
    });
    expect(() => reply(plan)).toThrow(/connection refused/);
    // The items are on disk for `status`, but no summary reported them.
    expect(state().needsHuman!.map(({ text }) => text)).toEqual([
      'Test: whether the runner image is ours to fix',
    ]);
    expect(state().reportedNeedsHuman).toBeUndefined();
    expect(state().summarizedSha).toBe(HEAD);
    expect(state().handledChecks ?? []).toEqual([]);

    // So the retry still owes the report, and posts it before recording the
    // failure handled — the gate must not go quiet on an unreported blocker.
    const retry = reply(plan);
    expect(retry).toMatchObject({
      summarySkipped: false,
      adopted: 0,
      handledChecks: 1,
    });
    expect(posts().map((p) => p.path)).toEqual([
      'repos/o/r/issues/7/comments',
      'repos/o/r/issues/7/comments',
    ]);
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['Test: whether the runner image is ours to fix'],
    });
    // A third run has nothing left to report.
    expect(reply(plan)).toMatchObject({ summarySkipped: true });
    expect(posts()).toHaveLength(2);
  });

  it('still posts the blocked summary when a thread reply failed before it', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const plan: ReplyPlan = {
      replies: [
        {
          replyTo: 101,
          body: 'Needs a human decision: the API.',
          handled: ['PRRC_101'],
        },
      ],
      summary: { body: 'Needs a human: the API.' },
      needsHuman: ['PRRC_101: whether to keep the API'],
    };
    // The thread reply fails first: no summary intent was even announced.
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('HTTP 502');
    });
    expect(() => reply(plan)).toThrow(/HTTP 502/);
    expect(state().reportedNeedsHuman).toBeUndefined();
    // The thread reply was announced; no summary intent exists yet.
    expect(state().pendingPosts!.map(({ where }) => where)).toEqual([101]);

    const retry = reply(plan);
    expect(retry).toMatchObject({ summarySkipped: false, adopted: 0 });
    expect(posts().map((p) => p.path)).toEqual([
      'repos/o/r/pulls/7/comments/101/replies',
      'repos/o/r/pulls/7/comments/101/replies',
      'repos/o/r/issues/7/comments',
    ]);
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['PRRC_101: whether to keep the API'],
    });
  });

  it('adopts a blocked summary whose answer was lost, and does not post it twice', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const plan: ReplyPlan = {
      summary: { body: 'Needs a human: Test.' },
      needsHuman: ['Test: the runner image'],
    };
    // The POST reaches GitHub; its answer does not.
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection reset');
    });
    expect(() => reply(plan)).toThrow(/connection reset/);
    expect(state().pendingPosts).toHaveLength(1);
    expect(state().pendingPosts![0].needsHuman).toEqual([
      'Test: the runner image',
    ]);
    expect(state().reportedNeedsHuman).toBeUndefined();

    const landed = {
      ...comment('IC_50', 'me', 'OWNER'),
      body: `Needs a human: Test.\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [landed],
        },
      }),
      viewer: 'me',
    }));
    const retry = reply(plan);
    expect(retry).toMatchObject({ adopted: 1, summarySkipped: true });
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['Test: the runner image'],
    });
    // Only the attempt that failed ever called GitHub.
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
  });

  it('keeps earlier reported items when it adopts a later summary', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const a: ReplyPlan = {
      summary: { body: 'Needs a human: A.' },
      needsHuman: ['A: the runner image'],
    };
    expect(reply(a)).toMatchObject({ summarySkipped: false });
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['A: the runner image'],
    });

    // A later round reports B; the POST lands, its answer does not.
    const b: ReplyPlan = {
      summary: { body: 'Needs a human: B.' },
      needsHuman: ['B: the API change'],
    };
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection reset');
    });
    expect(() => reply(b)).toThrow(/connection reset/);
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['A: the runner image'],
    });

    const landed = {
      ...comment('IC_60', 'me', 'OWNER'),
      body: `Needs a human: B.\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        comments: { pageInfo: { hasPreviousPage: false }, nodes: [landed] },
      }),
      viewer: 'me',
    }));
    expect(reply(b)).toMatchObject({ adopted: 1, summarySkipped: true });
    // Adopting B adds B; it does not replace A.
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['A: the runner image', 'B: the API change'],
    });

    // So replaying A reports nothing again.
    const calls = mocks.ghWithInput.mock.calls.length;
    expect(reply(a)).toMatchObject({ summarySkipped: true });
    expect(mocks.ghWithInput.mock.calls.length).toBe(calls);
  });

  it('keeps reported items when it adopts a summary that reported none', () => {
    writeState(paths.statePath, { ...state(), summarizedSha: HEAD });
    const a: ReplyPlan = {
      summary: { body: 'Needs a human: A.' },
      needsHuman: ['A: the runner image'],
    };
    reply(a);

    // A round that only answers a comment reports no blocked items.
    const answered: ReplyPlan = {
      summary: { body: 'Answered the review.', handled: ['IC_1'] },
    };
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection reset');
    });
    expect(() => reply(answered)).toThrow(/connection reset/);
    expect(state().pendingPosts![0].needsHuman).toBeUndefined();

    const landed = {
      ...comment('IC_61', 'me', 'OWNER'),
      body: `Answered the review.\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        comments: { pageInfo: { hasPreviousPage: false }, nodes: [landed] },
      }),
      viewer: 'me',
    }));
    expect(reply(answered)).toMatchObject({ adopted: 1, summarySkipped: true });
    // An empty report erases nothing.
    expect(state().reportedNeedsHuman).toEqual({
      sha: HEAD,
      texts: ['A: the runner image'],
    });
    const calls = mocks.ghWithInput.mock.calls.length;
    expect(reply(a)).toMatchObject({ summarySkipped: true });
    expect(mocks.ghWithInput.mock.calls.length).toBe(calls);
  });

  it('posts again when the reply an earlier run announced never reached the PR', () => {
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('connection refused');
    });
    expect(() =>
      reply({
        replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
      }),
    ).toThrow(/connection refused/);
    // An older reply of the tool's sits in the thread, unrecorded: it is
    // not the announced one, whatever comes after.
    const older = {
      ...comment('PRRC_140', 'me', 'OWNER'),
      body: `Not changed: earlier.\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [comment('PRRC_101', 'alice', 'COLLABORATOR'), older]),
          ],
        },
      }),
      viewer: 'me',
    }));
    const outcome = reply({
      replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
    });
    expect(outcome).toMatchObject({ adopted: 0 });
    expect(outcome.posted).toHaveLength(1);
    expect(state().pendingPosts).toEqual([]);
  });

  it('never takes an unannounced reply of the tool for the answer to other comments', () => {
    // The tool's own reply to PRRC_101 with a generic body, unrecorded and
    // not announced (posted before this state existed).
    const generic = {
      ...comment('PRRC_150', 'me', 'OWNER'),
      body: `Needs a human decision: which name?\n\n${REPLY_MARKER}`,
    };
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread('T1', [
              comment('PRRC_101', 'alice', 'COLLABORATOR'),
              comment('PRRC_102', 'alice', 'COLLABORATOR'),
              generic,
            ]),
          ],
        },
      }),
      viewer: 'me',
    }));
    const outcome = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Needs a human decision: which name?',
          handled: ['PRRC_101', 'PRRC_102'],
        },
      ],
    });
    expect(outcome).toMatchObject({ adopted: 0 });
    expect(posts()).toHaveLength(1);
  });

  it('holds the watch lock, so a second helper cannot interleave its write', () => {
    mocks.ghWithInput.mockImplementation(() => {
      // The model issued another helper call in parallel.
      expect(() => reply({ handled: ['IC_1'] })).toThrow(
        /another autofix-pr helper is working on PR #7/,
      );
      return JSON.stringify({ node_id: 'POSTED_1', html_url: '' });
    });
    reply({
      replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
    });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
    expect(state().handledCommentIds).toEqual(['PRRC_101']);
    // Released afterwards.
    expect(existsSync(join(repo, '.qwen', 'tmp', 'autofix-pr-7.lock'))).toBe(
      false,
    );
  });

  it('refuses to post on a PR that is no longer open', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({ state: 'MERGED' }),
      viewer: 'me',
    }));
    expect(() =>
      reply({
        replies: [{ replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'] }],
      }),
    ).toThrow(refused('pr_closed', /is merged/));
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('takes a plan that cannot be read, is no JSON, or is not shaped as a plan, for the plan to fix', () => {
    writeFileSync(planPath, '{"replies": [');
    expect(() => runReply({ pr: 7, planPath, post: true })).toThrow(
      refused('plan_invalid', /the reply plan is not JSON/),
    );
    expect(() =>
      reply({
        replies: [
          { replyTo: 101, body: 'x', handled: ['PRRC_101'] },
          { replyTo: 101, body: 'y', handled: ['PRRC_102'] },
        ],
      }),
    ).toThrow(refused('plan_invalid', /thread 101 has more than one reply/));
    // One that cannot be read: its write failed, and is the plan's to redo.
    expect(() =>
      runReply({ pr: 7, planPath: `${planPath}.missing`, post: true }),
    ).toThrow(refused('plan_invalid', /the reply plan cannot be read: ENOENT/));
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  it('resolves a fixed review thread fail-closed after posting and atomic single-response live recheck on a round-bound pushed head', () => {
    const PREV_HEAD = '0'.repeat(40);
    const ROUND_ID = 'round-1';
    const liveComments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    writeState(paths.statePath, {
      ...state(),
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({ headSha: PREV_HEAD, roundId: ROUND_ID, events: [] }),
    );
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread('T1', [...liveComments])],
        },
      }),
      viewer: 'me',
    }));
    mocks.gh.mockImplementation((...args) => {
      expect(args[0]).toBe('api');
      expect(args[1]).toBe('graphql');
      expect(args[3]).toContain('PullRequestReviewThread');
      expect(args[5]).toBe('id=T1');
      return liveThreadResponse(thread('T1', [...liveComments]));
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        const payload = JSON.parse(input) as {
          query: string;
          variables: { threadId: string };
        };
        expect(payload.query).toContain('resolveReviewThread');
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: payload.variables.threadId, isResolved: true },
            },
          },
        });
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      liveComments.push({
        ...comment(`POSTED_${id}`, 'me', 'OWNER'),
        body: parsed.body,
      });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    const outcome = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Fixed in aaaaaaa: handled.',
          handled: ['PRRC_101'],
          resolve: true,
        },
      ],
    });
    expect(outcome.resolvedThreads).toEqual(['T1']);
    expect(outcome.resolveSkipped).toEqual([]);
    // Initial PR read ran once; post-POST recheck used one single-response node(id) GraphQL read.
    expect(mocks.fetchPrData).toHaveBeenCalledTimes(1);
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    const graphqlCalls = mocks.ghWithInput.mock.calls.filter(
      ([, ...args]) => args[3] === 'graphql',
    );
    expect(graphqlCalls).toHaveLength(1);
    expect(
      (JSON.parse(graphqlCalls[0]![0]) as { variables: { threadId: string } })
        .variables,
    ).toEqual({ threadId: 'T1' });

    // Background-fix claimed snapshot (autofix-pr-7-fix-snapshot.json) also
    // proves the round pushed past the snapshot head when snapshot.json moved.
    rmSync(paths.snapshotPath);
    const BG_ROUND = 'round-bg';
    liveComments.splice(1);
    writeFileSync(
      join(repo, '.qwen', 'tmp', 'autofix-pr-7-fix-snapshot.json'),
      JSON.stringify({ headSha: PREV_HEAD, roundId: BG_ROUND, events: [] }),
    );
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: BG_ROUND },
    });
    const bgOutcome = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Fixed in aaaaaaa: handled.',
          handled: ['PRRC_101'],
          resolve: true,
        },
      ],
    });
    expect(bgOutcome.resolvedThreads).toEqual(['T1']);
  });

  it('rechecks candidate thread and PR head atomically in one GraphQL response and leaves the thread open on mid-POST follow-up, head drift (including 101st thread), PR close, missing/mismatched thread, or recheck error', () => {
    const PREV_HEAD = '0'.repeat(40);
    const ROUND_ID = 'round-race';
    const resetRound = () => {
      mocks.gh.mockReset();
      mocks.fetchPrData.mockReset();
      mocks.fetchPrData.mockImplementation(() => ({
        pr: prData(),
        viewer: 'me',
      }));
      writeState(paths.statePath, {
        ...state(),
        handledCommentIds: [],
        postedCommentIds: [],
        pushedShas: [HEAD],
        lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
      });
      writeFileSync(
        paths.snapshotPath,
        JSON.stringify({ headSha: PREV_HEAD, roundId: ROUND_ID, events: [] }),
      );
    };

    // 1. Collaborator adds PRRC_102 while our reply POST is in flight.
    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_1', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
          comment('PRRC_102', 'alice', 'COLLABORATOR'),
        ]),
      ),
    );
    const midFollowUp = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(midFollowUp.resolvedThreads).toEqual([]);
    expect(midFollowUp.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'new_comment_in_thread' },
    ]);
    expect(mocks.fetchPrData).toHaveBeenCalledTimes(1);
    expect(
      mocks.ghWithInput.mock.calls.filter(([, ...a]) => a[3] === 'graphql'),
    ).toHaveLength(0);

    // 2. PR head moves from HEAD to B on a 101-thread PR: single node(id) response
    // reports headRefOid B atomically with thread T101 -> head_mismatch.
    resetRound();
    const threads101 = Array.from({ length: 101 }, (_, idx) =>
      thread(`T${idx + 1}`, [
        comment(`PRRC_${idx + 101}`, 'alice', 'COLLABORATOR'),
      ]),
    );
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: threads101,
        },
      }),
      viewer: 'me',
    }));
    mocks.gh.mockImplementation((...args) => {
      expect(args[5]).toBe('id=T101');
      return liveThreadResponse(
        thread('T101', [
          comment('PRRC_201', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_2', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        { headRefOid: 'b'.repeat(40) },
      );
    });
    const headMoved = reply({
      replies: [
        { replyTo: 201, body: 'Fixed.', handled: ['PRRC_201'], resolve: true },
      ],
    });
    expect(mocks.fetchPrData).toHaveBeenCalledTimes(1);
    expect(headMoved.resolvedThreads).toEqual([]);
    expect(headMoved.resolveSkipped).toEqual([
      { replyTo: 201, reason: 'head_mismatch' },
    ]);

    // 3. PR closes/merges before resolve recheck.
    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_3', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        { state: 'MERGED' },
      ),
    );
    const closedMidway = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(closedMidway.resolvedThreads).toEqual([]);
    expect(closedMidway.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'pr_not_open' },
    ]);

    // 4. Candidate thread vanishes or fails any ownership check (wrong PR number,
    // foreign repository, mismatched thread id, mismatched root databaseId) -> thread_not_found.
    resetRound();
    mocks.gh.mockImplementation(() => liveThreadResponse(null));
    const gone = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(gone.resolvedThreads).toEqual([]);
    expect(gone.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'thread_not_found' },
    ]);

    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_4', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        { number: 999 },
      ),
    );
    const wrongPr = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(wrongPr.resolvedThreads).toEqual([]);
    expect(wrongPr.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'thread_not_found' },
    ]);

    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_5', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        { repository: { nameWithOwner: 'other/repo' } },
      ),
    );
    const foreignRepo = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(foreignRepo.resolvedThreads).toEqual([]);
    expect(foreignRepo.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'thread_not_found' },
    ]);
    expect(
      mocks.ghWithInput.mock.calls.filter(([, ...a]) => a[3] === 'graphql'),
    ).toHaveLength(0);

    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse({
        ...thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_6', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        id: 'T_OTHER',
      }),
    );
    const mismatchedId = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(mismatchedId.resolvedThreads).toEqual([]);
    expect(mismatchedId.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'thread_not_found' },
    ]);

    resetRound();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse({
        ...thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_7', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        root: { nodes: [{ databaseId: 999 }] },
      }),
    );
    const mismatchedRoot = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(mismatchedRoot.resolvedThreads).toEqual([]);
    expect(mismatchedRoot.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'thread_not_found' },
    ]);
    expect(
      mocks.ghWithInput.mock.calls.filter(([, ...a]) => a[3] === 'graphql'),
    ).toHaveLength(0);

    // 4b. Multi-candidate loop continues past a skipped first candidate to resolve the second.
    resetRound();
    const t1Comments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    const t2Comments = [comment('PRRC_201', 'alice', 'COLLABORATOR')];
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread('T1', [...t1Comments]), thread('T2', [...t2Comments])],
        },
      }),
      viewer: 'me',
    }));
    mocks.gh.mockImplementation((...args) => {
      const t1 = {
        ...thread('T1', [
          ...t1Comments,
          {
            ...comment('POSTED_A', 'me', 'OWNER'),
            body: `Fixed 1.\n\n${REPLY_MARKER}`,
          },
        ]),
        isResolved: true,
      };
      const t2 = thread('T2', [
        ...t2Comments,
        {
          ...comment('POSTED_B', 'me', 'OWNER'),
          body: `Fixed 2.\n\n${REPLY_MARKER}`,
        },
      ]);
      const ids = args
        .filter((a) => a.startsWith('ids[]='))
        .map((a) => a.slice('ids[]='.length));
      if (ids.length > 0) {
        const byId = new Map([
          ['T1', JSON.parse(liveThreadResponse(t1)).data.node],
          ['T2', JSON.parse(liveThreadResponse(t2)).data.node],
        ]);
        return JSON.stringify({
          data: { nodes: ids.map((id) => byId.get(id)) },
        });
      }
      return args[5] === 'id=T1'
        ? liveThreadResponse(t1)
        : liveThreadResponse(t2);
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        const payload = JSON.parse(input) as {
          variables: { threadId: string };
        };
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: payload.variables.threadId, isResolved: true },
            },
          },
        });
      }
      const id = nextId++;
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    const multi = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Fixed 1.',
          handled: ['PRRC_101'],
          resolve: true,
        },
        {
          replyTo: 201,
          body: 'Fixed 2.',
          handled: ['PRRC_201'],
          resolve: true,
        },
      ],
    });
    expect(multi.resolvedThreads).toEqual(['T2']);
    expect(multi.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'already_resolved' },
    ]);
    expect(
      mocks.ghWithInput.mock.calls.filter(([, ...a]) => a[3] === 'graphql'),
    ).toHaveLength(1);
    mocks.ghWithInput.mockImplementation(() => {
      const id = nextId++;
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });

    // 5. Live recheck read fails or returns GraphQL errors: fail-closed skip without losing posted reply.
    resetRound();
    mocks.gh.mockImplementation(() => {
      throw new Error('HTTP 502 Bad Gateway');
    });
    const recheckErr = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(recheckErr.posted).toHaveLength(1);
    expect(state().handledCommentIds).toEqual(['PRRC_101']);
    expect(recheckErr.resolvedThreads).toEqual([]);
    expect(recheckErr.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'recheck_failed' },
    ]);

    resetRound();
    mocks.gh.mockImplementation(() =>
      JSON.stringify({ data: { node: null }, errors: [{ message: 'denied' }] }),
    );
    const recheckGqlErr = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(recheckGqlErr.resolvedThreads).toEqual([]);
    expect(recheckGqlErr.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'recheck_failed' },
    ]);
  });

  it('never resolves threads not marked resolve: true, or under --no-resolve / --no-post / unpushed head / stale-round or rolled-back head / missing snapshot / head mismatch', () => {
    const PREV_HEAD = '0'.repeat(40);
    const ROUND_ID = 'round-guard';
    const writePriorSnapshot = (headSha = PREV_HEAD, roundId = ROUND_ID) =>
      writeFileSync(
        paths.snapshotPath,
        JSON.stringify({ headSha, roundId, events: [] }),
      );

    // 1. Not marked resolve: true (e.g. declined / needs_human): no GraphQL call.
    writeState(paths.statePath, {
      ...state(),
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    writePriorSnapshot();
    const plain = reply({
      replies: [
        {
          replyTo: 101,
          body: 'Not changed: by design.',
          handled: ['PRRC_101'],
        },
      ],
    });
    expect(plain.resolvedThreads).toEqual([]);
    expect(plain.resolveSkipped).toEqual([]);
    expect(
      mocks.ghWithInput.mock.calls.filter(([, ...a]) => a[3] === 'graphql'),
    ).toHaveLength(0);

    // 2. --no-resolve (resolve: false) skips resolution and enforces watch.resolve === false.
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
      watch: {
        every: 2,
        reply: true,
        resolve: false,
        instructions: '',
        task: 'feedc0ffee12',
      },
    });
    writeFileSync(
      planPath,
      JSON.stringify({
        replies: [
          {
            replyTo: 101,
            body: 'Fixed.',
            handled: ['PRRC_101'],
            resolve: true,
          },
        ],
      }),
    );
    expect(() =>
      runReply({
        pr: 7,
        planPath,
        post: true,
        resolve: true,
        task: 'feedc0ffee12',
      }),
    ).toThrow(refused('plan_invalid', /started with --no-resolve/));
    const disabled = runReply({
      pr: 7,
      planPath,
      post: true,
      resolve: false,
      task: 'feedc0ffee12',
    });
    expect(disabled.resolvedThreads).toEqual([]);
    expect(disabled.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'disabled' },
    ]);

    // 3. --no-post never resolves threads.
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      watch: undefined,
    });
    const noPost = reply(
      {
        replies: [
          {
            replyTo: 101,
            body: 'Fixed.',
            handled: ['PRRC_101'],
            resolve: true,
          },
        ],
      },
      false,
    );
    expect(noPost.resolvedThreads).toEqual([]);
    expect(noPost.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'no_post' },
    ]);

    // 4. Unpushed head (watch did not push current head): fail-closed skip.
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [],
    });
    const unpushed = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(unpushed.resolvedThreads).toEqual([]);
    expect(unpushed.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // 5. Same head as an earlier round's push (snapshot.headSha === head):
    // this round did not push a new fix after reading the comment -> fail-closed.
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
    });
    writePriorSnapshot(HEAD);
    const sameRoundHead = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(sameRoundHead.resolvedThreads).toEqual([]);
    expect(sameRoundHead.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // 6. Missing round snapshot cannot prove head advanced after reading the thread.
    rmSync(paths.snapshotPath);
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    const missingSnapshot = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(missingSnapshot.resolvedThreads).toEqual([]);
    expect(missingSnapshot.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // 7. Rolled-back branch: HEAD was pushed in an earlier round (`round-old`),
    // current round started from PREV_HEAD (`round-new`), and `sync` adopted
    // the rollback without this round pushing -> fail-closed not_pushed.
    writePriorSnapshot(PREV_HEAD, 'round-new');
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: 'round-old' },
    });
    const rolledBackStaleRound = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(rolledBackStaleRound.resolvedThreads).toEqual([]);
    expect(rolledBackStaleRound.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // Same rollback scenario when `withKnownHead` already cleared `lastPush`
    // (explicitly strip `lastPush` while keeping `snapshot.roundId === ROUND_ID`).
    writePriorSnapshot(PREV_HEAD, ROUND_ID);
    const { lastPush: _clearedLastPush, ...stateWithoutLastPush } = state();
    writeState(paths.statePath, {
      ...stateWithoutLastPush,
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
    });
    expect(state().lastPush).toBeUndefined();
    const rolledBackCleared = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(rolledBackCleared.resolvedThreads).toEqual([]);
    expect(rolledBackCleared.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // 7b. Same-round stale-push SHA (`lastPush.snapshotRoundId` matches, but
    // `lastPush.sha` names a different pushed commit than current `head`).
    writePriorSnapshot(PREV_HEAD, ROUND_ID);
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD, 'c'.repeat(40)],
      lastPush: { sha: 'c'.repeat(40), snapshotRoundId: ROUND_ID },
    });
    const staleLastPushSha = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(staleLastPushSha.resolvedThreads).toEqual([]);
    expect(staleLastPushSha.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_pushed' },
    ]);

    // 8. Live headRefOid lags or moved past lastKnownHeadSha: fail-closed skip.
    writePriorSnapshot();
    writeState(paths.statePath, {
      ...state(),
      handledCommentIds: [],
      postedCommentIds: [],
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_X', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        { headRefOid: 'b'.repeat(40) },
      ),
    );
    const mismatch = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(mismatch.resolvedThreads).toEqual([]);
    expect(mismatch.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'head_mismatch' },
    ]);
  });

  it('skips resolution fail-closed when comment history is truncated, a new unanswered trusted comment exists, the thread is already resolved, or previously got a different reply', () => {
    const ROUND_ID = 'round-thread-guards';
    const setupPushed = (handled: string[] = []) => {
      mocks.gh.mockReset();
      mocks.fetchPrData.mockReset();
      mocks.fetchPrData.mockImplementation(() => ({
        pr: prData(),
        viewer: 'me',
      }));
      writeState(paths.statePath, {
        ...state(),
        handledCommentIds: handled,
        postedCommentIds: [],
        pushedShas: [HEAD],
        lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
      });
      writeFileSync(
        paths.snapshotPath,
        JSON.stringify({
          headSha: '0'.repeat(40),
          roundId: ROUND_ID,
          events: [],
        }),
      );
    };

    // 1. Truncated thread comment history (`hasPreviousPage: true`): hidden
    // earlier comments may be unanswered -> leave open fail-closed.
    setupPushed();
    mocks.gh.mockImplementation(() => {
      const t = thread('T1', [
        comment('PRRC_101', 'alice', 'COLLABORATOR'),
        {
          ...comment('POSTED_1', 'me', 'OWNER'),
          body: `Fixed.\n\n${REPLY_MARKER}`,
        },
      ]);
      t.comments.pageInfo.hasPreviousPage = true;
      return liveThreadResponse(t);
    });
    const truncated = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(truncated.resolvedThreads).toEqual([]);
    expect(truncated.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'incomplete_history' },
    ]);

    // 2. New trusted follow-up PRRC_102 arrived in thread T1 while plan only handled PRRC_101.
    setupPushed();
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          comment('PRRC_102', 'alice', 'COLLABORATOR'),
          {
            ...comment('POSTED_2', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
      ),
    );
    const withFollowUp = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(withFollowUp.resolvedThreads).toEqual([]);
    expect(withFollowUp.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'new_comment_in_thread' },
    ]);

    // 3. Already resolved on GitHub: skipped without calling resolve mutation.
    setupPushed(['PRRC_101']);
    mocks.gh.mockImplementation(() =>
      liveThreadResponse({
        ...thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('PRRC_199', 'me', 'OWNER'),
            body: `Fixed.\n\n${REPLY_MARKER}`,
          },
        ]),
        isResolved: true,
      }),
    );
    const already = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(already.resolvedThreads).toEqual([]);
    expect(already.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'already_resolved' },
    ]);

    // 4. Old thread previously answered "Needs a human decision" cannot be resolved
    // on a later pushed head by re-submitting its already-handled comment id
    // with a different "Fixed." body.
    setupPushed(['PRRC_101']);
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(
        thread('T1', [
          comment('PRRC_101', 'alice', 'COLLABORATOR'),
          {
            ...comment('PRRC_198', 'me', 'OWNER'),
            body: `Needs a human decision: clarify?\n\n${REPLY_MARKER}`,
          },
        ]),
      ),
    );
    const mismatchedBody = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(mismatchedBody.resolvedThreads).toEqual([]);
    expect(mismatchedBody.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_replied' },
    ]);
  });

  it('isolates GraphQL resolve failures without losing posted replies, and resolves idempotently on retry', () => {
    const ROUND_ID = 'round-retry';
    const liveComments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    writeState(paths.statePath, {
      ...state(),
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({
        headSha: '0'.repeat(40),
        roundId: ROUND_ID,
        events: [],
      }),
    );
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread('T1', [...liveComments])],
        },
      }),
      viewer: 'me',
    }));
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(thread('T1', [...liveComments])),
    );
    // First attempt: thread reply POST succeeds, GraphQL resolve fails with error.
    let graphqlCalls = 0;
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        graphqlCalls += 1;
        if (graphqlCalls === 1) {
          return JSON.stringify({
            data: { resolveReviewThread: null },
            errors: [{ message: 'Resource not accessible by integration' }],
          });
        }
        if (graphqlCalls === 2) {
          return JSON.stringify({
            data: {
              resolveReviewThread: { thread: { id: 'T1', isResolved: false } },
            },
          });
        }
        if (graphqlCalls === 3) {
          // Non-transient error: stops immediately without retrying.
          throw new Error('gh: HTTP 403: Forbidden');
        }
        return JSON.stringify({
          data: {
            resolveReviewThread: { thread: { id: 'T1', isResolved: true } },
          },
        });
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      liveComments.push({
        ...comment(`POSTED_${id}`, 'me', 'OWNER'),
        body: parsed.body,
      });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });

    const plan: ReplyPlan = {
      replies: [
        {
          replyTo: 101,
          body: 'Fixed in aaaaaaa: done.',
          handled: ['PRRC_101'],
          resolve: true,
        },
      ],
    };
    const r1 = reply(plan);
    expect(r1.posted).toHaveLength(1);
    expect(state().handledCommentIds).toEqual(['PRRC_101']);
    expect(r1.resolvedThreads).toEqual([]);
    expect(r1.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'graphql_error' },
    ]);

    const r2 = reply(plan);
    expect(r2.posted).toEqual([]);
    expect(r2.skipped).toBe(1);
    expect(r2.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'not_resolved' },
    ]);

    const r3 = reply(plan);
    expect(r3.posted).toEqual([]);
    expect(r3.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'request_failed' },
    ]);

    const r4 = reply(plan);
    expect(r4.posted).toEqual([]);
    expect(r4.skipped).toBe(1);
    expect(r4.resolvedThreads).toEqual(['T1']);
    expect(r4.resolveSkipped).toEqual([]);
  });

  it('re-runs live checks before retrying a transient 502 resolve mutation, aborting if head or thread changed', () => {
    const ROUND_ID = 'round-502-recheck';
    const setup = () => {
      mocks.gh.mockReset();
      mocks.ghWithInput.mockReset();
      mocks.fetchPrData.mockReset();
      const comments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
      writeState(paths.statePath, {
        ...state(),
        handledCommentIds: [],
        postedCommentIds: [],
        pushedShas: [HEAD],
        lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
      });
      writeFileSync(
        paths.snapshotPath,
        JSON.stringify({
          headSha: '0'.repeat(40),
          roundId: ROUND_ID,
          events: [],
        }),
      );
      mocks.fetchPrData.mockImplementation(() => ({
        pr: prData({
          reviewThreads: {
            pageInfo: { hasNextPage: false },
            nodes: [thread('T1', [...comments])],
          },
        }),
        viewer: 'me',
      }));
      return comments;
    };

    // Case 1: Head moves from HEAD to B after the first mutation throws HTTP 502 ->
    // attempt 2 re-runs fetchLiveThread, detects head_mismatch, and NEVER sends a 2nd mutation.
    const c1 = setup();
    let liveReads = 0;
    let mutations = 0;
    mocks.gh.mockImplementation(() => {
      liveReads += 1;
      return liveThreadResponse(thread('T1', [...c1]), {
        headRefOid: liveReads === 1 ? HEAD : 'b'.repeat(40),
      });
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        mutations += 1;
        throw new Error('gh: HTTP 502: Bad Gateway');
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      c1.push({ ...comment(`POSTED_${id}`, 'me', 'OWNER'), body: parsed.body });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    const movedBetweenAttempts = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(liveReads).toBe(2);
    expect(mutations).toBe(1);
    expect(movedBetweenAttempts.resolvedThreads).toEqual([]);
    expect(movedBetweenAttempts.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'head_mismatch' },
    ]);

    // Case 2: Collaborator adds a follow-up comment after the first mutation throws HTTP 502 ->
    // attempt 2 re-runs fetchLiveThread, detects new_comment_in_thread, and sends 0 second mutations.
    const c2 = setup();
    liveReads = 0;
    mutations = 0;
    mocks.gh.mockImplementation(() => {
      liveReads += 1;
      return liveThreadResponse(
        thread(
          'T1',
          liveReads === 1
            ? [...c2]
            : [...c2, comment('PRRC_102', 'alice', 'COLLABORATOR')],
        ),
      );
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        mutations += 1;
        throw new Error('gh: HTTP 502: Bad Gateway');
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      c2.push({ ...comment(`POSTED_${id}`, 'me', 'OWNER'), body: parsed.body });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    const followUpBetweenAttempts = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(liveReads).toBe(2);
    expect(mutations).toBe(1);
    expect(followUpBetweenAttempts.resolvedThreads).toEqual([]);
    expect(followUpBetweenAttempts.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'new_comment_in_thread' },
    ]);

    // Case 3: Head and thread remain clean after transient 502 -> attempt 2 re-runs
    // live checks and resolves cleanly in the same `reply` call.
    const c3 = setup();
    liveReads = 0;
    mutations = 0;
    mocks.gh.mockImplementation(() => {
      liveReads += 1;
      return liveThreadResponse(thread('T1', [...c3]));
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        mutations += 1;
        if (mutations === 1) throw new Error('gh: HTTP 502: Bad Gateway');
        return JSON.stringify({
          data: {
            resolveReviewThread: { thread: { id: 'T1', isResolved: true } },
          },
        });
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      c3.push({ ...comment(`POSTED_${id}`, 'me', 'OWNER'), body: parsed.body });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });
    const recoveredCleanly = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });
    expect(liveReads).toBe(2);
    expect(mutations).toBe(2);
    expect(recoveredCleanly.resolvedThreads).toEqual(['T1']);
    expect(recoveredCleanly.resolveSkipped).toEqual([]);
  });

  it('stamps a resolve failure transient when both 502 attempts fail, so the round can retry', () => {
    const ROUND_ID = 'round-502-both';
    const liveComments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    writeState(paths.statePath, {
      ...state(),
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({
        headSha: '0'.repeat(40),
        roundId: ROUND_ID,
        events: [],
      }),
    );
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread('T1', [...liveComments])],
        },
      }),
      viewer: 'me',
    }));
    let liveReads = 0;
    let mutations = 0;
    mocks.gh.mockImplementation(() => {
      liveReads += 1;
      return liveThreadResponse(thread('T1', [...liveComments]));
    });
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        mutations += 1;
        throw new Error('gh: HTTP 502: Bad Gateway');
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      liveComments.push({
        ...comment(`POSTED_${id}`, 'me', 'OWNER'),
        body: parsed.body,
      });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });

    const outcome = reply({
      replies: [
        { replyTo: 101, body: 'Fixed.', handled: ['PRRC_101'], resolve: true },
      ],
    });

    expect(liveReads).toBe(2);
    expect(mutations).toBe(2);
    expect(outcome.resolvedThreads).toEqual([]);
    expect(outcome.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'request_failed', transient: true },
    ]);
  });

  it('resolves on a second run of the same plan once a transient head_mismatch settles, without reposting', () => {
    const ROUND_ID = 'round-lag';
    const liveComments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    writeState(paths.statePath, {
      ...state(),
      pushedShas: [HEAD],
      lastPush: { sha: HEAD, snapshotRoundId: ROUND_ID },
    });
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({
        headSha: '0'.repeat(40),
        roundId: ROUND_ID,
        events: [],
      }),
    );
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData({
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread('T1', [...liveComments])],
        },
      }),
      viewer: 'me',
    }));
    let settled = false;
    mocks.gh.mockImplementation(() =>
      liveThreadResponse(thread('T1', [...liveComments]), {
        headRefOid: settled ? HEAD : '0'.repeat(40),
      }),
    );
    mocks.ghWithInput.mockImplementation((input, ...args) => {
      if (args[3] === 'graphql') {
        return JSON.stringify({
          data: {
            resolveReviewThread: { thread: { id: 'T1', isResolved: true } },
          },
        });
      }
      const id = nextId++;
      const parsed = JSON.parse(input) as { body: string };
      liveComments.push({
        ...comment(`POSTED_${id}`, 'me', 'OWNER'),
        body: parsed.body,
      });
      return JSON.stringify({
        node_id: `POSTED_${id}`,
        html_url: `https://github.com/o/r/pull/7#posted-${id}`,
      });
    });

    const plan: ReplyPlan = {
      replies: [
        {
          replyTo: 101,
          body: 'Fixed in aaaaaaa: done.',
          handled: ['PRRC_101'],
          resolve: true,
        },
      ],
    };
    const first = reply(plan);
    expect(first.posted).toHaveLength(1);
    expect(first.resolvedThreads).toEqual([]);
    expect(first.resolveSkipped).toEqual([
      { replyTo: 101, reason: 'head_mismatch' },
    ]);

    settled = true;
    const second = reply(plan);
    expect(second.posted).toEqual([]);
    expect(second.skipped).toBe(1);
    expect(second.resolvedThreads).toEqual(['T1']);
    expect(second.resolveSkipped).toEqual([]);
  });
});

describe('parsePlan', () => {
  it('refuses malformed plans before anything is read from GitHub', () => {
    expect(() => parsePlan([])).toThrow(/JSON object/);
    expect(() => parsePlan({ resolve: true })).toThrow(
      /unknown reply plan field/,
    );
    expect(() =>
      parsePlan({
        replies: [{ replyTo: 1, body: 'x', handled: ['a'], resolved: true }],
      }),
    ).toThrow(/unknown field\(s\) in replies\[0\]: resolved/);
    expect(() =>
      parsePlan({
        replies: [{ replyTo: 1, body: 'x', handled: ['a'], resolve: 'yes' }],
      }),
    ).toThrow(/resolve must be a boolean/);
    expect(
      parsePlan({
        replies: [
          { replyTo: 1, body: 'Fixed.', handled: ['a'], resolve: true },
        ],
      }).replies[0],
    ).toMatchObject({ replyTo: 1, resolve: true });
    expect(() =>
      parsePlan({ replies: [{ replyTo: 0, body: 'x', handled: ['a'] }] }),
    ).toThrow(/replyTo must be a positive integer/);
    expect(() =>
      parsePlan({ replies: [{ replyTo: 1, body: 'x', handled: [] }] }),
    ).toThrow(/must name the thread comments/);
    expect(() =>
      parsePlan({ replies: [{ replyTo: 1, body: '  ', handled: ['a'] }] }),
    ).toThrow(/body must be a non-empty string/);
    expect(() => parsePlan({ summary: { body: 'x'.repeat(65_536) } })).toThrow(
      /GitHub takes at most/,
    );
    expect(() =>
      parsePlan({
        replies: [
          { replyTo: 1, body: 'x', handled: ['a'] },
          { replyTo: 1, body: 'y', handled: ['b'] },
        ],
      }),
    ).toThrow(/thread 1 has more than one reply/);
    expect(() =>
      parsePlan({
        replies: [{ replyTo: 1, body: 'x', handled: ['a'] }],
        summary: { body: 'y', handled: ['a'] },
      }),
    ).toThrow(/handled more than once in the plan: a/);
    expect(() => parsePlan({ needsHuman: ['ok', 3] })).toThrow(
      /needsHuman must be an array of non-empty strings/,
    );
    expect(parsePlan({})).toEqual({
      replies: [],
      summary: null,
      handled: [],
      handledChecks: [],
      handledConflict: false,
      needsHuman: [],
    });
  });
});
