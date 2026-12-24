/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setGhHost } from '../review/lib/gh.js';
import { runSnapshot, type PrData } from './snapshot.js';
import {
  autofixPrPaths,
  readState,
  writeState,
  type AutofixPrState,
} from './state.js';

const mockGh = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  root: '',
  stdout: vi.fn((_line: string) => {}),
  onBeforeLock: null as (() => void) | null,
}));

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mockGh,
  ensureLocalAuth: () => {},
}));
vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
      >();
    return {
      ...actual,
      watchRoot: () => mocks.root,
      resolveWatchRoot: () => mocks.root,
      withWatchLock: <T>(
        ...args: Parameters<typeof actual.withWatchLock<T>>
      ): T => {
        mocks.onBeforeLock?.();
        return actual.withWatchLock(...args);
      },
    };
  },
);
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);

type Contexts = NonNullable<
  PrData['commits']['nodes'][number]['commit']['statusCheckRollup']
>['contexts']['nodes'];

function pr(overrides: Partial<PrData> = {}, contexts: Contexts = []): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    author: { login: 'me' },
    commits: {
      nodes: [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              contexts: { pageInfo: { hasNextPage: false }, nodes: contexts },
            },
          },
        },
      ],
    },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    ...overrides,
  };
}

function comment(id: string, login: string, association = 'MEMBER') {
  return {
    id,
    author: { __typename: 'User', login },
    authorAssociation: association,
    body: `note ${id}`,
    url: `https://github.com/o/r/pull/7#${id}`,
  };
}

function failedCheck(name: string, id = 1): Contexts[number] {
  return {
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl: `https://github.com/o/r/actions/runs/123/job/${id}`,
    databaseId: id,
    checkSuite: {
      status: 'COMPLETED',
      app: { databaseId: 15368 },
      workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
    },
  };
}

describe('runSnapshot --gate activity recording', () => {
  let savedHost: string | undefined;

  const paths = () => autofixPrPaths(mocks.root, 7);
  const respond = (data: PrData) =>
    mockGh.mockReturnValueOnce(
      JSON.stringify({
        data: { viewer: { login: 'me' }, repository: { pullRequest: data } },
      }),
    );
  const seedWatch = (task = 'aaaaaaaaaaaa') => {
    const p = paths();
    mkdirSync(dirname(p.statePath), { recursive: true });
    const state: AutofixPrState = {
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
      worktreePath: join(dirname(p.statePath), 'autofix-pr-7'),
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      watch: { every: 2, reply: true, instructions: '', task },
    };
    writeState(p.statePath, state);
    return state;
  };
  const gate = (task = 'aaaaaaaaaaaa') =>
    runSnapshot({ pr: 7, repo: 'o/r', gate: true, session: 'session-a', task });
  const lastEventTypes = () =>
    (
      JSON.parse(mocks.stdout.mock.calls.at(-1)![0]) as {
        events: Array<{ type: string }>;
      }
    ).events.map((event) => event.type);
  const activityKinds = () =>
    readState(paths().statePath)?.activity?.events.map((event) => event.kind);

  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-gate-act-'));
    mockGh.mockReset();
    mocks.stdout.mockReset();
    mocks.onBeforeLock = null;
    savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    setGhHost(undefined);
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
    if (savedHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedHost;
    setGhHost(undefined);
  });

  it('rechecks task ownership under the watch lock before appending activity', () => {
    const state = seedWatch('aaaaaaaaaaaa');
    respond(pr({}, [failedCheck('Lint', 1)]));
    // Simulate schedule --again replacing the task in the TOCTOU window after
    // restale passed and right before the activity lock is acquired.
    mocks.onBeforeLock = () => {
      writeState(paths().statePath, {
        ...state,
        watch: { ...state.watch!, task: 'bbbbbbbbbbbb' },
      });
    };
    gate('aaaaaaaaaaaa');
    expect(lastEventTypes()).toEqual(['ci_failed']);
    expect(activityKinds()).toBeUndefined();
  });

  it('maps review, review_thread, abandoned_fix, and closed events, while ignoring unmapped events', () => {
    seedWatch();

    // Establish the gate cursor on HEAD with a quiet pending check: silent, no activity.
    respond(
      pr({}, [
        {
          __typename: 'CheckRun',
          name: 'Build',
          status: 'IN_PROGRESS',
          conclusion: null,
          detailsUrl: null,
          databaseId: 10,
        },
      ]),
    );
    gate();
    expect(mocks.stdout).not.toHaveBeenCalled();
    expect(activityKinds()).toBeUndefined();

    // Unmapped events (head_moved_externally, conflict, untrusted_comment)
    // wake a round but produce no activity entries.
    respond(
      pr({
        headRefOid: NEXT_HEAD,
        mergeable: 'CONFLICTING',
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [comment('U1', 'stranger', 'NONE')],
        },
      }),
    );
    gate();
    expect(lastEventTypes()).toEqual([
      'head_moved_externally',
      'conflict',
      'untrusted_comment',
    ]);
    expect(activityKinds()).toBeUndefined();

    // Bare review (CHANGES_REQUESTED with body) -> review.
    respond(
      pr({
        headRefOid: NEXT_HEAD,
        mergeable: 'CONFLICTING',
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              ...comment('R1', 'alice', 'MEMBER'),
              state: 'CHANGES_REQUESTED',
            },
          ],
        },
      }),
    );
    gate();
    expect(lastEventTypes()).toEqual(['review']);
    expect(activityKinds()).toEqual(['review']);

    // Review thread -> review.
    respond(
      pr({
        headRefOid: NEXT_HEAD,
        mergeable: 'CONFLICTING',
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              id: 'T1',
              isResolved: false,
              isOutdated: false,
              path: 'src/a.ts',
              line: 3,
              root: { nodes: [{ databaseId: 1 }] },
              comments: {
                pageInfo: { hasPreviousPage: false },
                nodes: [comment('RC1', 'alice', 'MEMBER')],
              },
            },
          ],
        },
      }),
    );
    gate();
    expect(lastEventTypes()).toEqual(['review_thread']);
    expect(activityKinds()).toEqual(['review', 'review']);

    // Stale fix marker -> abandoned_fix -> abandoned (and sets lastFix).
    const startedAt = new Date().toISOString();
    writeFileSync(
      paths().fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'aaaaaaaaaaaa',
        head: NEXT_HEAD,
        startedAt,
      }),
    );
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(paths().fixPath, old, old);
    respond(pr({ headRefOid: NEXT_HEAD, mergeable: 'CONFLICTING' }));
    gate();
    expect(lastEventTypes()).toEqual(['abandoned_fix']);
    expect(activityKinds()).toEqual(['review', 'review', 'abandoned']);
    expect(readState(paths().statePath)?.activity?.lastFix?.kind).toBe(
      'abandoned',
    );

    // Closed PR -> closed.
    respond(pr({ state: 'CLOSED', headRefOid: NEXT_HEAD }));
    gate();
    expect(lastEventTypes()).toEqual(['closed']);
    expect(activityKinds()).toEqual([
      'review',
      'review',
      'abandoned',
      'closed',
    ]);
  });
});
