/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The reply check's budget as a composite hands it: one absolute deadline for
 * the whole call, so a round that spent its time on earlier stages must not
 * let this read take a budget sized for a call of its own. Split out of
 * `snapshot.gate.test.ts`, which is over the test-size ceiling.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]): string => ''),
  root: '',
}));

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  setGhHost: () => {},
  ensureLocalAuth: () => {},
}));

vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
    >()),
    resolveWatchRoot: () => mocks.root,
  }),
);

import { fetchPrData, roundReplyCheck } from './snapshot.js';
import type { AutofixPrState } from './state.js';

const HEAD = 'a'.repeat(40);
const target = { owner: 'o', repo: 'r', prNumber: 7 };

function state(): AutofixPrState {
  return {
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
    branch: 'qwen-autofix/pr-7',
    worktreePath: join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7'),
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
  };
}

/** One open thread a bot's comment opens, with no `replyTo`: the shape the
 * orphan check asks REST about. */
function prPayload() {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'T1',
          isResolved: false,
          isOutdated: false,
          path: 'src/a.ts',
          line: 3,
          root: { nodes: [{ databaseId: 11 }] },
          comments: {
            pageInfo: { hasPreviousPage: false },
            nodes: [
              {
                id: 'ORPHAN',
                databaseId: 11,
                author: { __typename: 'Bot', login: 'review-bot' },
                authorAssociation: 'NONE',
                body: 'please fix',
                url: 'https://github.com/o/r/pull/7#ORPHAN',
                replyTo: null,
              },
            ],
          },
        },
      ],
    },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  };
}

const graphqlAnswer = () =>
  JSON.stringify({
    data: {
      viewer: { login: 'me' },
      repository: { pullRequest: prPayload() },
    },
  });

/** A round's reply check: not strict, so a read it has no time for leaves the
 * comment unknown rather than failing the round. */
const check = (deadlineMs?: number) =>
  roundReplyCheck(state(), false, deadlineMs);

const read = (deadlineMs?: number) =>
  fetchPrData(target, check(deadlineMs), Number.POSITIVE_INFINITY, {
    includeChecks: false,
  });

describe('the reply check under a composite deadline', () => {
  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-reply-deadline-'));
    mkdirSync(join(mocks.root, '.qwen', 'tmp'), { recursive: true });
    mocks.gh.mockReset();
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
  });

  it('asks nothing once the deadline the composite handed it has passed, and asks with time left', () => {
    // The call's time is spent: the PR read itself still goes out (the round
    // needs its state), but the orphan check takes no budget of its own.
    mocks.gh.mockReturnValueOnce(graphqlAnswer());
    const cut = read(Date.now() - 1);
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(cut.pr.reviewThreads.nodes[0]!.comments.nodes[0]!.replyUnknown).toBe(
      true,
    );
    expect(cut.hasUnknownReplies).toBe(true);

    // Control: the same state with time left asks, so the arm above is the
    // deadline's doing and not a comment the check would skip anyway. Asked
    // second on purpose — an answer kept in the cache would silence both.
    mocks.gh.mockReset();
    mocks.gh
      .mockReturnValueOnce(graphqlAnswer())
      .mockReturnValue('3763973590\n');
    const live = read(Date.now() + 60_000);
    expect(mocks.gh).toHaveBeenCalledTimes(2);
    expect(mocks.gh.mock.calls[1]).toContain('repos/o/r/pulls/comments/11');
    expect(live.pr.reviewThreads.nodes[0]!.comments.nodes[0]!.replyTo).toEqual({
      id: '#3763973590',
    });
    expect(live.hasUnknownReplies).toBe(false);
  });
});
