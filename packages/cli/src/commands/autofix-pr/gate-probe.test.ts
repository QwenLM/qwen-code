/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setGhHost } from '../review/lib/gh.js';
import {
  MAX_IDLE_BACKOFF_MS,
  buildProbeFingerprint,
  computeIdleBackoffMs,
  isProbeSettled,
  shouldSkipForBackoff,
  type GateProbeData,
} from './gate-probe.js';
import { runSnapshot, type PrData } from './snapshot.js';
import {
  autofixPrPaths,
  readGateCursor,
  writeState,
  type AutofixPrState,
} from './state.js';

const mockGh = vi.hoisted(() => vi.fn());
const mockLocalAuth = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  root: '',
  stdout: vi.fn((_line: string) => {}),
}));

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mockGh,
  ensureLocalAuth: mockLocalAuth,
}));
vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
    >()),
    watchRoot: () => mocks.root,
    resolveWatchRoot: () => mocks.root,
  }),
);
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);

function fullPr(overrides: Partial<PrData> = {}): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    updatedAt: '2026-12-13T00:00:00Z',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    author: { login: 'me' },
    commits: {
      nodes: [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              state: 'SUCCESS',
              contexts: {
                totalCount: 1,
                checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }],
                statusContextCountsByState: [],
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'Test',
                    status: 'COMPLETED',
                    conclusion: 'SUCCESS',
                    detailsUrl: 'https://github.com/o/r/actions/runs/10/job/1',
                    databaseId: 1,
                    checkSuite: {
                      status: 'COMPLETED',
                      app: { databaseId: 15368 },
                      workflowRun: {
                        event: 'pull_request',
                        workflow: { databaseId: 2 },
                      },
                    },
                  },
                ],
              },
            },
            checkSuites: {
              totalCount: 1,
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  databaseId: 1001,
                  status: 'COMPLETED',
                  conclusion: 'SUCCESS',
                  updatedAt: '2026-12-13T00:00:00Z',
                  app: { databaseId: 15368 },
                  workflowRun: {
                    databaseId: 10,
                    url: 'https://github.com/o/r/actions/runs/10',
                    event: 'pull_request',
                    workflow: { databaseId: 2, name: 'CI' },
                  },
                },
              ],
            },
            status: null,
          },
        },
      ],
    },
    reviewThreads: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'T1',
          isResolved: true,
          isOutdated: false,
          path: 'src/a.ts',
          line: 1,
          root: { nodes: [{ databaseId: 101 }] },
          comments: {
            totalCount: 2,
            pageInfo: { hasPreviousPage: false },
            nodes: [
              {
                id: 'PRRC_101',
                databaseId: 101,
                author: { __typename: 'User', login: 'alice' },
                authorAssociation: 'MEMBER',
                body: 'first',
                url: 'https://github.com/o/r/pull/7#PRRC_101',
              },
              {
                id: 'PRRC_102',
                databaseId: 102,
                author: { __typename: 'User', login: 'me' },
                authorAssociation: 'OWNER',
                body: 'done',
                url: 'https://github.com/o/r/pull/7#PRRC_102',
              },
            ],
          },
        },
      ],
    },
    reviews: {
      totalCount: 2,
      pageInfo: { hasPreviousPage: false },
      nodes: [
        {
          id: 'PRR_1',
          author: { __typename: 'User', login: 'alice' },
          authorAssociation: 'MEMBER',
          body: 'r1',
          url: 'https://github.com/o/r/pull/7#PRR_1',
          state: 'COMMENTED',
        },
        {
          id: 'PRR_2',
          author: { __typename: 'User', login: 'bob' },
          authorAssociation: 'MEMBER',
          body: 'r2',
          url: 'https://github.com/o/r/pull/7#PRR_2',
          state: 'APPROVED',
        },
      ],
    },
    comments: {
      totalCount: 2,
      pageInfo: { hasPreviousPage: false },
      nodes: [
        {
          id: 'IC_1',
          author: { __typename: 'User', login: 'alice' },
          authorAssociation: 'MEMBER',
          body: 'c1',
          url: 'https://github.com/o/r/pull/7#IC_1',
        },
        {
          id: 'IC_2',
          author: { __typename: 'User', login: 'bob' },
          authorAssociation: 'MEMBER',
          body: 'c2',
          url: 'https://github.com/o/r/pull/7#IC_2',
        },
      ],
    },
    ...overrides,
  };
}

/** Project a full `PrData` fixture down to the exact `GATE_PROBE_QUERY` shape
 * (`last: 1` for thread comments and reviews; all issue comments). */
function toProbe(data: PrData): GateProbeData {
  return {
    state: data.state,
    updatedAt: data.updatedAt,
    headRefOid: data.headRefOid,
    mergeable: data.mergeable,
    commits: {
      nodes: data.commits.nodes.map(({ commit }) => ({
        commit: {
          oid: commit.oid,
          statusCheckRollup:
            commit.statusCheckRollup === null
              ? null
              : {
                  state: commit.statusCheckRollup.state,
                  contexts: {
                    totalCount: commit.statusCheckRollup.contexts.totalCount,
                    checkRunCountsByState:
                      commit.statusCheckRollup.contexts.checkRunCountsByState,
                    statusContextCountsByState:
                      commit.statusCheckRollup.contexts
                        .statusContextCountsByState,
                  },
                },
          checkSuites: commit.checkSuites
            ? {
                totalCount: commit.checkSuites.totalCount,
                pageInfo: commit.checkSuites.pageInfo
                  ? {
                      hasPreviousPage:
                        commit.checkSuites.pageInfo.hasPreviousPage,
                    }
                  : undefined,
                nodes: commit.checkSuites.nodes.map((s) => ({
                  databaseId: s.databaseId,
                  status: s.status,
                  conclusion: s.conclusion,
                  updatedAt: s.updatedAt,
                })),
              }
            : null,
          status: commit.status ?? null,
        },
      })),
    },
    reviewThreads: {
      totalCount: data.reviewThreads.totalCount,
      pageInfo: { hasNextPage: data.reviewThreads.pageInfo.hasNextPage },
      nodes: data.reviewThreads.nodes.map((t) => ({
        id: t.id,
        isResolved: t.isResolved,
        comments: {
          totalCount: t.comments.totalCount,
          nodes: t.comments.nodes.slice(-1).map((c) => ({
            id: c.id,
            ...(c.state !== undefined ? { state: c.state } : {}),
          })),
        },
      })),
    },
    reviews: {
      totalCount: data.reviews.totalCount,
      nodes: data.reviews.nodes
        .slice(-1)
        .map((r) => ({ id: r.id, state: r.state })),
    },
    comments: {
      totalCount: data.comments.totalCount,
      pageInfo: data.comments.pageInfo
        ? { hasPreviousPage: data.comments.pageInfo.hasPreviousPage }
        : undefined,
      nodes: data.comments.nodes.map((c) => ({
        id: c.id,
        ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
      })),
    },
  };
}

describe('buildProbeFingerprint — equivalence and zero-miss sensitivity', () => {
  it('produces the exact same fingerprint from full PR_QUERY data and GATE_PROBE_QUERY data', () => {
    const data = fullPr();
    const fpFull = buildProbeFingerprint(data, '10|');
    const fpProbe = buildProbeFingerprint(toProbe(data), '10|');
    expect(fpFull).toBeDefined();
    expect(fpProbe).toBe(fpFull);
  });

  it('changes fingerprint on every single actionable PR, CI, checkSuite, status, thread, review, comment, and deferral mutation', () => {
    const baselineData = fullPr();
    const baseFp = buildProbeFingerprint(toProbe(baselineData), '');
    expect(baseFp).toBeDefined();

    const mutate = (
      label: string,
      fn: (p: GateProbeData) => void,
      def = '',
    ) => {
      const copy = structuredClone(toProbe(baselineData));
      fn(copy);
      const next = buildProbeFingerprint(copy, def);
      expect(next, `mutation ${label} must change fingerprint`).not.toBe(
        baseFp,
      );
    };

    mutate(
      'thread comment state PENDING -> SUBMITTED with identical updatedAt/count/id',
      (p) => {
        const pending = structuredClone(p);
        pending.reviewThreads.nodes[0]!.comments.nodes = [
          { id: 'PRRC_102', state: 'PENDING' },
        ];
        const fpPending = buildProbeFingerprint(pending, '');
        const submitted = structuredClone(pending);
        submitted.reviewThreads.nodes[0]!.comments.nodes = [
          { id: 'PRRC_102', state: 'SUBMITTED' },
        ];
        const fpSubmitted = buildProbeFingerprint(submitted, '');
        expect(fpSubmitted).not.toBe(fpPending);
        p.reviewThreads.nodes[0]!.comments.nodes = [
          { id: 'PRRC_102', state: 'SUBMITTED' },
        ];
      },
    );
    mutate('state -> MERGED', (p) => {
      p.state = 'MERGED';
    });
    mutate('state -> CLOSED', (p) => {
      p.state = 'CLOSED';
    });
    mutate('updatedAt changed', (p) => {
      p.updatedAt = '2026-12-13T00:02:00Z';
    });
    mutate('headRefOid changed', (p) => {
      p.headRefOid = NEXT_HEAD;
    });
    mutate('mergeable -> CONFLICTING', (p) => {
      p.mergeable = 'CONFLICTING';
    });
    mutate('2nd CI failure while rollup.state stays FAILURE', (p) => {
      const c1 = structuredClone(toProbe(baselineData));
      c1.commits.nodes[0]!.commit.statusCheckRollup!.state = 'FAILURE';
      c1.commits.nodes[0]!.commit.statusCheckRollup!.contexts.totalCount = 2;
      c1.commits.nodes[0]!.commit.statusCheckRollup!.contexts.checkRunCountsByState =
        [
          { state: 'FAILURE', count: 1 },
          { state: 'IN_PROGRESS', count: 1 },
        ];
      const fp1 = buildProbeFingerprint(c1, '');
      const c2 = structuredClone(c1);
      c2.commits.nodes[0]!.commit.statusCheckRollup!.contexts.checkRunCountsByState =
        [{ state: 'FAILURE', count: 2 }];
      const fp2 = buildProbeFingerprint(c2, '');
      expect(fp2).not.toBe(fp1);
      // Also mutate p so outer assertion passes.
      p.commits.nodes[0]!.commit.statusCheckRollup!.state = 'FAILURE';
    });
    mutate('checkSuite STARTUP_FAILURE with null rollup', (p) => {
      p.commits.nodes[0]!.commit.statusCheckRollup = null;
      p.commits.nodes[0]!.commit.checkSuites!.nodes[0]!.conclusion =
        'STARTUP_FAILURE';
    });
    mutate(
      'checkSuite re-run updatedAt changes while counts stay identical',
      (p) => {
        p.commits.nodes[0]!.commit.checkSuites!.nodes[0]!.updatedAt =
          '2026-12-13T00:01:30Z';
      },
    );
    mutate('checkSuite finishes (status IN_PROGRESS -> COMPLETED)', (p) => {
      p.commits.nodes[0]!.commit.checkSuites!.nodes[0]!.status = 'IN_PROGRESS';
    });
    mutate('legacy StatusContext re-posted with newer createdAt', (p) => {
      p.commits.nodes[0]!.commit.status = {
        contexts: [
          {
            context: 'external/ci',
            state: 'FAILURE',
            createdAt: '2026-12-13T00:01:00Z',
          },
        ],
      };
      const fp1 = buildProbeFingerprint(p, '');
      p.commits.nodes[0]!.commit.status.contexts[0]!.createdAt =
        '2026-12-13T00:02:00Z';
      const fp2 = buildProbeFingerprint(p, '');
      expect(fp2).not.toBe(fp1);
    });
    mutate(
      'thread unresolved (isResolved true -> false, counts unchanged)',
      (p) => {
        p.reviewThreads.nodes[0]!.isResolved = false;
      },
    );
    mutate(
      'thread delete+add reply (totalCount unchanged, last comment id changes)',
      (p) => {
        p.reviewThreads.nodes[0]!.comments.nodes = [{ id: 'PRRC_103' }];
      },
    );
    mutate(
      'review delete+add (totalCount unchanged, last review id changes)',
      (p) => {
        p.reviews.nodes = [{ id: 'PRR_3', state: 'APPROVED' }];
      },
    );
    mutate(
      'issue comment delete+add (totalCount unchanged, last comment id changes)',
      (p) => {
        p.comments.nodes = [{ id: 'IC_3' }];
      },
    );
    mutate('local deferredRuns/heldChecks changed', () => {}, '99|');

    // Older (non-last) issue comment edited in place must invalidate the probe.
    const withTimestamps = fullPr({
      comments: {
        totalCount: 2,
        pageInfo: { hasPreviousPage: false },
        nodes: [
          {
            id: 'IC_old',
            author: { __typename: 'Bot', login: 'bot[bot]' },
            authorAssociation: 'NONE',
            body: 'placeholder',
            url: 'https://github.com/o/r/pull/7#IC_old',
            updatedAt: '2026-12-15T01:00:00Z',
          },
          {
            id: 'IC_new',
            author: { __typename: 'User', login: 'bob' },
            authorAssociation: 'MEMBER',
            body: 'later comment',
            url: 'https://github.com/o/r/pull/7#IC_new',
            updatedAt: '2026-12-15T01:02:00Z',
          },
        ],
      },
    });
    const fpBefore = buildProbeFingerprint(toProbe(withTimestamps));
    const editedOlder = structuredClone(withTimestamps);
    editedOlder.comments.nodes[0]!.updatedAt = '2026-12-15T01:30:00Z';
    const fpAfter = buildProbeFingerprint(toProbe(editedOlder));
    expect(fpBefore).toBeDefined();
    expect(fpAfter).toBeDefined();
    expect(fpAfter).not.toBe(fpBefore);
    // Full PR_QUERY data and probe projection still agree.
    expect(buildProbeFingerprint(editedOlder)).toBe(fpAfter);
  });

  it('fails closed (returns undefined) on page-1 overflow or missing metadata', () => {
    const overflowThreads = toProbe(fullPr());
    overflowThreads.reviewThreads.pageInfo.hasNextPage = true;
    expect(buildProbeFingerprint(overflowThreads)).toBeUndefined();

    const overflowSuites = toProbe(fullPr());
    overflowSuites.commits.nodes[0]!.commit.checkSuites!.pageInfo!.hasPreviousPage = true;
    expect(buildProbeFingerprint(overflowSuites)).toBeUndefined();

    const overflowComments = toProbe(fullPr());
    overflowComments.comments.pageInfo = { hasPreviousPage: true };
    expect(buildProbeFingerprint(overflowComments)).toBeUndefined();

    const legacyMock = toProbe(fullPr());
    delete legacyMock.updatedAt;
    expect(buildProbeFingerprint(legacyMock)).toBeUndefined();

    expect(buildProbeFingerprint(toProbe(fullPr()), '', false)).toBeUndefined();
  });

  it('collapses closed/merged PRs cleanly and mismatches immediately on reopen', () => {
    const closed = toProbe(fullPr({ state: 'CLOSED' }));
    closed.reviewThreads.pageInfo.hasNextPage = true; // still safe when closed
    const closedFp = buildProbeFingerprint(closed);
    expect(closedFp).toBe('closed:CLOSED');

    const reopened = toProbe(fullPr({ state: 'OPEN' }));
    expect(buildProbeFingerprint(reopened)).not.toBe(closedFp);
  });
});

describe('computeIdleBackoffMs & isProbeSettled', () => {
  it('follows 2m -> 4m -> 8m cap for normal idle and accelerates for waitingHuman', () => {
    expect(computeIdleBackoffMs(2, 0, false)).toBe(2 * 60_000);
    expect(computeIdleBackoffMs(2, 1, false)).toBe(2 * 60_000);
    expect(computeIdleBackoffMs(2, 2, false)).toBe(4 * 60_000);
    expect(computeIdleBackoffMs(2, 3, false)).toBe(8 * 60_000);
    expect(computeIdleBackoffMs(2, 10, false)).toBe(MAX_IDLE_BACKOFF_MS);

    expect(computeIdleBackoffMs(2, 1, true)).toBe(4 * 60_000);
    expect(computeIdleBackoffMs(2, 2, true)).toBe(8 * 60_000);
    expect(computeIdleBackoffMs(10, 5, false)).toBe(10 * 60_000);
  });

  it('treats pending checks, pending suites, UNKNOWN mergeable, and deferredRuns as unsettled', () => {
    expect(isProbeSettled(toProbe(fullPr()))).toBe(true);
    expect(isProbeSettled(toProbe(fullPr({ mergeable: 'UNKNOWN' })))).toBe(
      false,
    );
    expect(isProbeSettled(toProbe(fullPr()), [123])).toBe(false);

    const runningCheck = toProbe(fullPr());
    runningCheck.commits.nodes[0]!.commit.statusCheckRollup!.contexts.checkRunCountsByState =
      [{ state: 'IN_PROGRESS', count: 1 }];
    expect(isProbeSettled(runningCheck)).toBe(false);

    const runningSuite = toProbe(fullPr());
    runningSuite.commits.nodes[0]!.commit.checkSuites!.nodes[0]!.status =
      'IN_PROGRESS';
    expect(isProbeSettled(runningSuite)).toBe(false);
  });
});

describe('runSnapshot --gate two-stage probe & stepped idle backoff', () => {
  let savedHost: string | undefined;

  const paths = () => autofixPrPaths(mocks.root, 7);
  const seedWatch = (
    overrides: Partial<AutofixPrState> = {},
  ): AutofixPrState => {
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
      handledCommentIds: ['IC_1', 'IC_2', 'PRR_1', 'PRR_2'],
      postedCommentIds: [],
      watch: { every: 2, reply: true, instructions: '', task: 'aaaaaaaaaaaa' },
      ...overrides,
    };
    writeState(p.statePath, state);
    return state;
  };
  const ownGate = () =>
    runSnapshot({
      pr: 7,
      repo: 'o/r',
      gate: true,
      session: 'session-a',
      task: 'aaaaaaaaaaaa',
    });

  const isProbeQuery = (args: unknown[]) =>
    args.some(
      (a) =>
        typeof a === 'string' &&
        a.startsWith('query=') &&
        a.includes('comments(last: 100)') &&
        !a.includes('viewer { login }'),
    );
  const isFullPrQuery = (args: unknown[]) =>
    args.some(
      (a) =>
        typeof a === 'string' &&
        a.startsWith('query=') &&
        a.includes('viewer { login }') &&
        a.includes('comments(last: 100)'),
    );

  const wireGh = (getData: () => PrData) => {
    mockGh.mockImplementation((...args: unknown[]) => {
      const data = getData();
      if (isProbeQuery(args)) {
        return JSON.stringify({
          data: { repository: { pullRequest: toProbe(data) } },
        });
      }
      if (isFullPrQuery(args)) {
        return JSON.stringify({
          data: { viewer: { login: 'me' }, repository: { pullRequest: data } },
        });
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
  };

  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-gate-probe-'));
    mockGh.mockReset();
    mockLocalAuth.mockReset();
    mocks.stdout.mockReset();
    savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    setGhHost(undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(mocks.root, { recursive: true, force: true });
    if (savedHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedHost;
    setGhHost(undefined);
  });

  it('uses 1-point probe on quiet ticks, backs off 2m -> 4m -> 8m with 0 gh calls on skipped ticks, and still refreshes checkedPath', () => {
    seedWatch();
    const live = fullPr();
    wireGh(() => live);

    // T=0m: Cold start runs Stage 2 full PR_QUERY and stores probeFingerprint.
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isFullPrQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(readGateCursor(paths().gatePath)?.probeFingerprint).toMatch(
      /^open:/,
    );

    // T=2m: Quiet #1 -> Stage 1 probe only (0 full PR_QUERY), quietStreak=1 (still checks at 4m).
    vi.setSystemTime(new Date('2026-12-13T10:02:00.000Z'));
    mockGh.mockClear();
    mockLocalAuth.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(readGateCursor(paths().gatePath)?.backoff?.quietStreak).toBe(1);

    // T=4m: Quiet #2 -> Stage 1 probe only, backs off to 4m (nextRemoteCheckAt = 10:08).
    vi.setSystemTime(new Date('2026-12-13T10:04:00.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(readGateCursor(paths().gatePath)?.backoff?.quietStreak).toBe(2);

    // T=6m: Backed off! 0 gh calls, 0 ensureLocalAuth calls, checkedPath IS refreshed!
    const oldChecked = new Date('2026-12-13T09:00:00.000Z');
    utimesSync(paths().checkedPath, oldChecked, oldChecked);
    vi.setSystemTime(new Date('2026-12-13T10:06:00.000Z'));
    mockGh.mockClear();
    mockLocalAuth.mockClear();
    ownGate();
    expect(mockGh).not.toHaveBeenCalled();
    expect(mockLocalAuth).not.toHaveBeenCalled();
    expect(statSync(paths().checkedPath).mtimeMs).toBeGreaterThan(
      oldChecked.getTime(),
    );

    // T=7m50s (10s early cron jitter inside 15s grace): Stage 1 probe runs -> backs off to 8m cap.
    vi.setSystemTime(new Date('2026-12-13T10:07:50.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(readGateCursor(paths().gatePath)?.backoff?.quietStreak).toBe(3);

    // T=10m, 12m, 14m: all 3 skipped (0 gh calls), each refreshes checkedPath.
    for (const min of ['10', '12', '14']) {
      utimesSync(paths().checkedPath, oldChecked, oldChecked);
      vi.setSystemTime(new Date(`2026-12-13T10:${min}:00.000Z`));
      mockGh.mockClear();
      ownGate();
      expect(mockGh).not.toHaveBeenCalled();
      expect(statSync(paths().checkedPath).mtimeMs).toBeGreaterThan(
        oldChecked.getTime(),
      );
    }

    // T=16m: backoff window elapsed -> Stage 1 probe runs again!
    vi.setSystemTime(new Date('2026-12-13T10:16:00.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(mocks.stdout).not.toHaveBeenCalled();
  });

  it('accelerates backoff when waiting on needsHuman, and resets immediately on state change, manual refresh, or change detected', () => {
    const st = seedWatch({
      needsHuman: [
        { sha: HEAD, at: '2026-12-13T10:00:00Z', text: 'check failing' },
      ],
    });
    let live = fullPr();
    wireGh(() => live);

    ownGate(); // T=0m cold start
    vi.setSystemTime(new Date('2026-12-13T10:02:00.000Z'));
    ownGate(); // T=2m quiet #1 -> waitingHuman jumps straight to 4m (next = 10:06)

    // T=4m: skipped!
    vi.setSystemTime(new Date('2026-12-13T10:04:00.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).not.toHaveBeenCalled();

    // Local state changes (e.g. user ran a round / pushed): T=4m30s immediately bypasses backoff!
    writeState(paths().statePath, { ...st, pushedShas: [HEAD] });
    vi.setSystemTime(new Date('2026-12-13T10:04:30.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);

    // Backed off again at T=5m -> manual probe (no session) bypasses & clears backoff!
    vi.setSystemTime(new Date('2026-12-13T10:05:00.000Z'));
    mockGh.mockClear();
    runSnapshot({ pr: 7, repo: 'o/r', gate: true });
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(readGateCursor(paths().gatePath)?.backoff).toBeUndefined();

    // New comment arrives -> Stage 1 probe mismatches -> Stage 2 wakes and clears backoff!
    live = fullPr({
      comments: {
        totalCount: 3,
        pageInfo: { hasPreviousPage: false },
        nodes: [
          ...live.comments.nodes,
          {
            id: 'IC_NEW',
            author: { __typename: 'User', login: 'alice' },
            authorAssociation: 'MEMBER',
            body: 'Please fix this',
            url: 'https://github.com/o/r/pull/7#IC_NEW',
          },
        ],
      },
    });
    vi.setSystemTime(new Date('2026-12-13T10:07:00.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(2);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(isFullPrQuery(mockGh.mock.calls[1]!)).toBe(true);
    expect(JSON.parse(mocks.stdout.mock.calls[0]![0] as string)).toMatchObject({
      action: 'fix',
      events: [{ type: 'issue_comment', id: 'IC_NEW' }],
    });
    expect(readGateCursor(paths().gatePath)?.backoff).toBeUndefined();
  });

  it('never backs off while CI checks are pending, and bypasses backoff/probe on unreported abandonedFix or clock-backward jump', () => {
    const st = seedWatch();
    const pendingPr = fullPr();
    pendingPr.commits.nodes[0]!.commit.statusCheckRollup!.state = 'PENDING';
    pendingPr.commits.nodes[0]!.commit.statusCheckRollup!.contexts.checkRunCountsByState =
      [{ state: 'IN_PROGRESS', count: 1 }];
    wireGh(() => pendingPr);

    ownGate();
    for (const min of ['02', '04', '06']) {
      vi.setSystemTime(new Date(`2026-12-13T10:${min}:00.000Z`));
      mockGh.mockClear();
      ownGate();
      expect(mockGh).toHaveBeenCalledTimes(1);
      expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
      expect(readGateCursor(paths().gatePath)?.backoff).toBeUndefined();
    }

    // Switch to settled PR and establish backoff; then plant abandoned fix marker.
    const settledPr = fullPr();
    wireGh(() => settledPr);
    vi.setSystemTime(new Date('2026-12-13T10:08:00.000Z'));
    ownGate(); // Stage 1 mismatch -> Stage 2
    vi.setSystemTime(new Date('2026-12-13T10:10:00.000Z'));
    ownGate(); // quiet #1
    vi.setSystemTime(new Date('2026-12-13T10:12:00.000Z'));
    ownGate(); // quiet #2 -> backed off until 10:16

    // Clock-backward guard: if clock jumped back > MAX_IDLE_BACKOFF_MS, do not skip.
    expect(
      shouldSkipForBackoff({
        session: 'session-a',
        state: st,
        backoff: readGateCursor(paths().gatePath)?.backoff,
        hasProbeFingerprint: true,
        hasUnreportedAbandonedFix: false,
        nowMs: Date.parse('2026-12-13T10:00:00.000Z'),
      }),
    ).toBe(false);

    // Plant abandoned fix marker while backed off -> bypasses BOTH backoff and Stage 1!
    const startedAt = '2026-12-13T10:00:00.000Z';
    writeFileSync(
      paths().fixPath,
      JSON.stringify({
        version: 1,
        attempt: 'abcdef012345',
        task: 'aaaaaaaaaaaa',
        head: HEAD,
        startedAt,
      }),
    );
    const oldMarker = new Date('2026-12-13T10:05:00.000Z');
    utimesSync(paths().fixPath, oldMarker, oldMarker);

    vi.setSystemTime(new Date('2026-12-13T10:14:00.000Z'));
    mockGh.mockClear();
    ownGate();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(isFullPrQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(
      JSON.parse(mocks.stdout.mock.calls.at(-1)![0] as string),
    ).toMatchObject({
      action: 'fix',
      events: [{ type: 'abandoned_fix', startedAt }],
    });
  });

  it('falls back to legacy PR_QUERY on older GHES rejecting probe fields (cold start + warm downgrade) and remembers legacySchema for subsequent ticks', () => {
    seedWatch();
    const live = fullPr();
    const rejectNewFields = (...args: unknown[]) => {
      const q = args.find(
        (a): a is string => typeof a === 'string' && a.startsWith('query='),
      );
      if (q && q.includes('checkRunCountsByState')) {
        throw Object.assign(new Error('graphql error'), {
          stderr:
            "Field 'checkRunCountsByState' doesn't exist on type 'StatusCheckRollupContextConnection'",
        });
      }
      return JSON.stringify({
        data: { viewer: { login: 'me' }, repository: { pullRequest: live } },
      });
    };

    // 1. Cold start on older GHES: PR_QUERY rejected -> retries PR_QUERY_LEGACY (no checkRunCountsByState) and succeeds.
    mockGh.mockImplementation(rejectNewFields);
    expect(() => ownGate()).not.toThrow();
    expect(mockGh).toHaveBeenCalledTimes(2);
    expect(
      String(mockGh.mock.calls[0]!.find((a) => String(a).startsWith('query='))),
    ).toContain('checkRunCountsByState');
    expect(
      String(mockGh.mock.calls[1]!.find((a) => String(a).startsWith('query='))),
    ).not.toContain('checkRunCountsByState');
    const cursor1 = readGateCursor(paths().gatePath);
    expect(cursor1?.legacySchema).toBe(true);
    expect(cursor1?.probeFingerprint).toBeUndefined();

    // 2. Subsequent tick: skips Stage 1 probe AND goes straight to PR_QUERY_LEGACY (1 call, 0 rejections!).
    vi.setSystemTime(new Date('2026-12-13T10:02:00.000Z'));
    mockGh.mockClear();
    expect(() => ownGate()).not.toThrow();
    expect(mockGh).toHaveBeenCalledTimes(1);
    expect(
      String(mockGh.mock.calls[0]!.find((a) => String(a).startsWith('query='))),
    ).not.toContain('checkRunCountsByState');

    // 3. Warm cursor with cached probeFingerprint hitting an older host: Stage 1 fails -> Stage 2 immediately uses PR_QUERY_LEGACY (2 calls, 0 double rejection!).
    rmSync(paths().gatePath, { force: true });
    wireGh(() => live);
    ownGate(); // caches probeFingerprint
    expect(readGateCursor(paths().gatePath)?.probeFingerprint).toMatch(
      /^open:/,
    );

    mockGh.mockReset();
    mockGh.mockImplementation(rejectNewFields);
    vi.setSystemTime(new Date('2026-12-13T10:04:00.000Z'));
    expect(() => ownGate()).not.toThrow();
    expect(mockGh).toHaveBeenCalledTimes(2);
    expect(isProbeQuery(mockGh.mock.calls[0]!)).toBe(true);
    expect(
      String(mockGh.mock.calls[1]!.find((a) => String(a).startsWith('query='))),
    ).not.toContain('checkRunCountsByState');
    expect(readGateCursor(paths().gatePath)?.legacySchema).toBe(true);
    expect(readGateCursor(paths().gatePath)?.probeFingerprint).toBeUndefined();
  });

  it('does not cache probeFingerprint when gate output has deferred events', () => {
    seedWatch();
    // Create enough large comments to overflow GATE_OUTPUT_BUDGET_BYTES and defer some.
    const bigBody = 'x'.repeat(2_000);
    const manyComments = Array.from({ length: 40 }, (_, i) => ({
      id: `IC_BIG_${i}`,
      author: { __typename: 'User', login: 'alice' },
      authorAssociation: 'MEMBER',
      body: bigBody,
      url: `https://github.com/o/r/pull/7#IC_BIG_${i}`,
    }));
    const live = fullPr({
      comments: {
        totalCount: manyComments.length,
        pageInfo: { hasPreviousPage: false },
        nodes: manyComments,
      },
    });
    wireGh(() => live);

    ownGate();
    const first = JSON.parse(mocks.stdout.mock.calls[0]![0] as string) as {
      deferred?: number;
    };
    expect(first.deferred).toBeGreaterThan(0);
    const cursor = readGateCursor(paths().gatePath);
    expect(cursor?.probeFingerprint).toBeUndefined();
    expect(readFileSync(paths().gatePath, 'utf8')).not.toContain(
      'probeFingerprint',
    );
  });
});
