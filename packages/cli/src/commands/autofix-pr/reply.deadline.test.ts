/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The deadline a composite hands `reply`: it has to reach the reply check, or
 * a round that spent its call on earlier stages lets this pass take a budget
 * sized for a call of its own. Split out of `reply.test.ts`, which is over the
 * test-size ceiling.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrData } from './snapshot.js';

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]) => ''),
  ghWithInput: vi.fn((_input: string, ..._args: string[]) => ''),
  fetchPrData: vi.fn(),
  root: '',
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

vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
    >()),
    resolveWatchRoot: () => mocks.root,
  }),
);

import { runReply } from './reply.js';
import { autofixPrPaths, writeState, type AutofixPrState } from './state.js';

const HEAD = 'a'.repeat(40);

function prData(): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    commits: { nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  } as PrData;
}

describe('runReply under a composite deadline', () => {
  let planPath: string;

  beforeEach(() => {
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'session-a');
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-reply-deadline-'));
    mkdirSync(join(mocks.root, '.qwen', 'tmp'), { recursive: true });
    const paths = autofixPrPaths(mocks.root, 7);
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
    writeState(paths.statePath, initial);
    planPath = join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-plan.json');
    writeFileSync(planPath, JSON.stringify({ replies: [] }));
    mocks.gh.mockReset();
    mocks.ghWithInput.mockReset();
    mocks.fetchPrData.mockReset();
    mocks.fetchPrData.mockReturnValue({ pr: prData(), viewer: 'me' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(mocks.root, { recursive: true, force: true });
  });

  it('hands the reply check the deadline it was given, and none when it was given none', () => {
    const deadline = Date.now() + 45_000;
    runReply({ pr: 7, planPath, post: true, deadlineMs: deadline });
    const check = mocks.fetchPrData.mock.calls[0]![1] as {
      strict: boolean;
      deadlineMs?: number;
    };
    expect(check.strict).toBe(false);
    expect(check.deadlineMs).toBe(deadline);

    // A pass of its own keeps its own budget: the field is absent rather than
    // a deadline this pass invented.
    mocks.fetchPrData.mockClear();
    runReply({ pr: 7, planPath, post: true });
    expect(
      (mocks.fetchPrData.mock.calls[0]![1] as { deadlineMs?: number })
        .deadlineMs,
    ).toBeUndefined();
  });
});
