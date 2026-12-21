/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The producer side of `resolveSkipped[].transient`: the stamp `round-finish`
 * gates its resolve retry on. Split out of `reply.test.ts` so that file stays
 * under the test-size ceiling.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

import { runReply, type ReplyPlan } from './reply.js';
import {
  autofixPrPaths,
  readState,
  writeState,
  type AutofixPrState,
} from './state.js';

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

function liveThreadResponse(t: ReturnType<typeof thread>): string {
  return JSON.stringify({
    data: {
      node: {
        id: t.id,
        isResolved: t.isResolved,
        pullRequest: {
          number: 7,
          state: 'OPEN',
          headRefOid: HEAD,
          author: { login: 'me' },
          repository: { nameWithOwner: 'o/r' },
        },
        root: t.root,
        comments: t.comments,
      },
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
    commits: { nodes: [] },
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [thread('T1', [comment('PRRC_101', 'alice', 'COLLABORATOR')])],
    },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    ...overrides,
  } as PrData;
}

describe('runReply resolve transient stamp', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;
  let planPath: string;
  let nextId: number;

  const reply = (plan: ReplyPlan) => {
    writeFileSync(planPath, JSON.stringify(plan));
    return runReply({ pr: 7, planPath, post: true });
  };

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-transient-')));
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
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
      pushedShas: [HEAD],
      handledCommentIds: [],
      postedCommentIds: [],
    };
    execFileSync('mkdir', ['-p', join(repo, '.qwen', 'tmp')]);
    writeState(paths.statePath, initial);
    planPath = join(repo, '.qwen', 'tmp', 'autofix-pr-7-plan.json');
    nextId = 1;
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

  it('stamps a resolve failure transient when both 502 attempts fail, so the round can retry', () => {
    const ROUND_ID = 'round-502-both';
    const liveComments = [comment('PRRC_101', 'alice', 'COLLABORATOR')];
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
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
});
