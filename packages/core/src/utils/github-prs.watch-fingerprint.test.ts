/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitHubPullRequestWatchFingerprint,
  fetchGitHubPullRequestViewsBatch,
  fetchGitHubPullRequestWatchFingerprintsBatch,
  fetchGitHubWorkflowRunSupplements,
  mergeWorkflowRunSupplements,
  type GitHubPullRequestCheckEntry,
} from './github-prs.js';
import { extractAliasedNumbers } from '../test-utils/github-prs-batch-fixtures.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(),
  };
});

const mockExecFile = vi.mocked(execFile);

type GhExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function fingerprintNode(overrides: Record<string, unknown> = {}) {
  return {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    headRefOid: 'a'.repeat(40),
    comments: {
      totalCount: 2,
      nodes: [{ lastEditedAt: '2026-12-16T01:00:00Z' }],
    },
    reviews: { totalCount: 1, nodes: [{ lastEditedAt: null }] },
    reviewThreads: { totalCount: 3 },
    reviewRequests: { totalCount: 0 },
    timelineItems: { totalCount: 0, nodes: [] },
    mergeQueueRemovals: { filteredCount: 0 },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                checkRunCountsByState: [{ state: 'SUCCESS', count: 4 }],
                statusContextCountsByState: [],
              },
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

describe('github-prs watch fingerprints & workflow supplements', () => {
  let tmpDir: string;
  const baseEnv = { PATH: '/usr/bin:/bin', GH_TOKEN: 'test-token' };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gh-watch-fp-'));
    mockExecFile.mockReset();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('builds canonical status and remarks fingerprints and flags inFlight accurately', () => {
    const quiet = buildGitHubPullRequestWatchFingerprint(fingerprintNode());
    expect(quiet).toBeDefined();
    expect(quiet?.inFlight).toBe(false);
    expect(quiet?.status).toContain('OPEN MERGEABLE');
    expect(quiet?.status).toContain('SUCCESS:4');
    expect(quiet?.remarks).toBe('2 2026-12-16T01:00:00Z 1  3 0 0 ');

    const pending = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    checkRunCountsByState: [
                      { state: 'IN_PROGRESS', count: 1 },
                      { state: 'SUCCESS', count: 2 },
                    ],
                    statusContextCountsByState: [],
                  },
                },
              },
            },
          ],
        },
      }),
    );
    expect(pending?.inFlight).toBe(true);
    expect(pending?.status).not.toBe(quiet?.status);
    expect(pending?.remarks).toBe(quiet?.remarks);

    const unknownMergeable = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({ mergeable: 'UNKNOWN' }),
    );
    expect(unknownMergeable?.inFlight).toBe(true);
  });

  it('changes remarks when only pending or newly requested reviews change', () => {
    const base = buildGitHubPullRequestWatchFingerprint(fingerprintNode())!;
    const pending = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 1 },
        timelineItems: {
          totalCount: 1,
          nodes: [
            {
              createdAt: '2026-12-16T02:00:00Z',
              requestedReviewer: { login: 'alice' },
            },
          ],
        },
      }),
    )!;
    expect(pending.status).toBe(base.status);
    expect(pending.remarks).not.toBe(base.remarks);
    const rerequested = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 1 },
        timelineItems: {
          totalCount: 2,
          nodes: [
            {
              createdAt: '2026-12-16T02:05:00Z',
              requestedReviewer: { login: 'alice' },
            },
          ],
        },
      }),
    )!;
    expect(rerequested.status).toBe(base.status);
    expect(rerequested.remarks).not.toBe(pending.remarks);
    const otherReviewer = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 1 },
        timelineItems: {
          totalCount: 2,
          nodes: [
            {
              createdAt: '2026-12-16T02:05:00Z',
              requestedReviewer: { login: 'bob' },
            },
          ],
        },
      }),
    )!;
    expect(otherReviewer.remarks).not.toBe(rerequested.remarks);

    const pendingEvent = {
      createdAt: '2026-12-16T02:00:00Z',
      requestedReviewer: { login: 'alice' },
    };
    const pendingOne = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 1 },
        timelineItems: { totalCount: 1, nodes: [pendingEvent] },
      }),
    )!;
    const clearedPending = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 0 },
        timelineItems: { totalCount: 1, nodes: [pendingEvent] },
      }),
    )!;
    expect(clearedPending.remarks).not.toBe(pendingOne.remarks);
    const extraEventCount = buildGitHubPullRequestWatchFingerprint(
      fingerprintNode({
        reviewRequests: { totalCount: 1 },
        timelineItems: { totalCount: 2, nodes: [pendingEvent] },
      }),
    )!;
    expect(extraEventCount.remarks).not.toBe(pendingOne.remarks);
  });

  it('batches 25 PRs into a single GraphQL fingerprint request on github.com and omits mergeQueueRemovals on GHES', async () => {
    const urls = Array.from(
      { length: 25 },
      (_, i) => `https://github.com/o/r/pull/${i + 1}`,
    );
    const repoMap: Record<string, unknown> = {};
    for (let i = 0; i < urls.length; i += 1) {
      repoMap[`pr${i}`] = fingerprintNode({
        headRefOid: `${String(i + 1).padStart(40, '0')}`,
      });
    }

    const queries: string[] = [];
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const qArg = args.find((a) => a.startsWith('query='));
      if (qArg) queries.push(qArg);
      (cb as GhExecCallback)(
        null,
        JSON.stringify({ data: { repository: repoMap } }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestWatchFingerprintsBatch(
      urls,
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(queries[0]).toContain('mergeQueueRemovals');
    expect(queries[0]).toContain('reviewRequests');
    expect(queries[0]).toContain('REVIEW_REQUESTED_EVENT');
    expect(queries[0]).toMatch(
      /timelineItems\(last: 1, itemTypes: \[REVIEW_REQUESTED_EVENT\]\)\s*\{\s*totalCount\s*nodes\s*\{\s*\.\.\. on ReviewRequestedEvent \{/,
    );
    expect(queries[0]).not.toContain('pushedDate');
    expect(extractAliasedNumbers(queries[0]!)).toHaveLength(25);
    expect(results.size).toBe(25);
    expect(results.get(urls[0]!)?.kind).toBe('ok');

    // GHES omits mergeQueueRemovals and falls back to unsupported when older schema rejects fields.
    mockExecFile.mockReset();
    queries.length = 0;
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const qArg = args.find((a) => a.startsWith('query='));
      if (qArg) queries.push(qArg);
      const err = Object.assign(new Error('exit 1'), { code: 1 });
      (cb as GhExecCallback)(
        err,
        JSON.stringify({
          errors: [
            {
              message:
                "Field 'checkRunCountsByState' doesn't exist on type 'StatusCheckRollupContextConnection'",
            },
          ],
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const ghesUrl = 'https://ghe.example.com/o/r/pull/9';
    const ghesResults = await fetchGitHubPullRequestWatchFingerprintsBatch(
      [ghesUrl],
      tmpDir,
      baseEnv,
    );
    expect(queries[0]).not.toContain('mergeQueueRemovals');
    expect(ghesResults.get(ghesUrl)?.kind).toBe('unsupported');
  });

  it('requests isRequired and mergeQueueRemovals on github.com batch views', async () => {
    const queries: string[] = [];
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const qArg = args.find((a) => a.startsWith('query='));
      if (qArg) queries.push(qArg);
      (cb as GhExecCallback)(
        null,
        JSON.stringify({
          data: {
            repository: {
              pr0: {
                url: 'https://github.com/o/r/pull/1',
                title: 'PR 1',
                headRefOid: 'a'.repeat(40),
                headRefName: 'feat',
                baseRefName: 'main',
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                isDraft: false,
                reviewDecision: null,
                state: 'OPEN',
                isCrossRepository: true,
                headRepositoryOwner: { login: 'fork-user' },
                mergeQueueRemovals: {
                  nodes: [
                    {
                      id: 'MQ_1',
                      createdAt: '2026-12-16T02:00:00Z',
                      reason: 'CHECKS_FAILED',
                    },
                  ],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: 'a'.repeat(40),
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              {
                                __typename: 'CheckRun',
                                name: 'unit',
                                status: 'COMPLETED',
                                conclusion: 'SUCCESS',
                                detailsUrl:
                                  'https://github.com/o/r/actions/runs/5/job/9',
                                isRequired: true,
                              },
                            ],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        },
                      },
                    },
                  ],
                },
              },
              pr1: {
                url: 'https://github.com/o/r/pull/2',
                title: 'PR 2',
                headRefOid: 'b'.repeat(40),
                mergeable: 'MERGEABLE',
                state: 'OPEN',
                mergeQueueRemovals: { nodes: [] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: 'b'.repeat(40),
                        statusCheckRollup: {
                          contexts: {
                            nodes: [],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(queries[0]).toContain('isRequired(pullRequestNumber: 1)');
    expect(queries[0]).toContain('mergeQueueRemovals');
    expect(queries[0]).toContain('isCrossRepository');
    expect(queries[0]).toContain('headRepositoryOwner');
    expect(queries[0]).not.toContain('viewer');
    const pr1 = results.get('https://github.com/o/r/pull/1');
    expect(pr1?.kind).toBe('ok');
    if (pr1?.kind === 'ok') {
      expect(pr1.view.isCrossRepository).toBe(true);
      expect(pr1.view.headRepositoryOwner).toBe('fork-user');
      expect(pr1.view.mergeQueueRemoval).toEqual({
        id: 'MQ_1',
        removedAt: '2026-12-16T02:00:00Z',
        reason: 'CHECKS_FAILED',
      });
      expect(pr1.view.checkEntries).toEqual([
        {
          name: 'unit',
          status: 'success',
          required: true,
          url: 'https://github.com/o/r/actions/runs/5/job/9',
        },
      ]);
    }
    const pr2 = results.get('https://github.com/o/r/pull/2');
    expect(pr2?.kind).toBe('ok');
    if (pr2?.kind === 'ok') {
      expect(pr2.view.mergeQueueRemoval).toBeNull();
    }
  });

  it('fetches cross-repo approval runs, inserts placeholder on failure, and merges unfinished runs without duplicating present runs', async () => {
    const sha = 'c'.repeat(40);
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const endpoint = args[args.length - 1] ?? '';
      if (endpoint.includes('status=action_required')) {
        (cb as GhExecCallback)(
          null,
          JSON.stringify({
            workflow_runs: [
              {
                id: 77,
                name: 'CI',
                html_url: 'https://github.com/o/r/actions/runs/77',
                status: 'action_required',
                head_sha: sha,
                head_branch: 'fix',
                head_repository: { owner: { login: 'ForkUser' } },
              },
              {
                id: 88,
                name: 'Other Fork',
                html_url: 'https://github.com/o/r/actions/runs/88',
                status: 'action_required',
                head_sha: sha,
                head_branch: 'fix',
                head_repository: { owner: { login: 'different-user' } },
              },
            ],
          }),
          '',
        );
      } else {
        (cb as GhExecCallback)(
          null,
          JSON.stringify({
            workflow_runs: [
              {
                id: 99,
                name: 'Queued Build',
                html_url: 'https://github.com/o/r/actions/runs/99',
                status: 'queued',
                head_sha: sha,
              },
              {
                id: 100,
                name: 'Done Build',
                html_url: 'https://github.com/o/r/actions/runs/100',
                status: 'completed',
                head_sha: sha,
              },
            ],
          }),
          '',
        );
      }
      return {} as ReturnType<typeof execFile>;
    });

    const result = await fetchGitHubWorkflowRunSupplements(
      {
        url: 'https://github.com/o/r/pull/5',
        headSha: sha,
        headRefName: 'fix',
        headRepositoryOwner: 'forkuser',
        isCrossRepository: true,
        checkApprovals: true,
        checkUnfinished: true,
      },
      tmpDir,
      baseEnv,
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.supplements.approvalLookupFailed).toBe(false);
      expect(result.supplements.approvalChecks).toEqual([
        {
          name: 'CI',
          status: 'action-required',
          url: 'https://github.com/o/r/actions/runs/77',
        },
      ]);
      expect(result.supplements.unfinishedChecks).toEqual([
        {
          name: 'Queued Build',
          status: 'pending',
          url: 'https://github.com/o/r/actions/runs/99',
        },
      ]);
      const base: GitHubPullRequestCheckEntry[] = [
        {
          name: 'Done Build',
          status: 'success',
          url: 'https://github.com/o/r/actions/runs/100/job/1',
        },
      ];
      expect(mergeWorkflowRunSupplements(base, result.supplements)).toEqual([
        ...base,
        {
          name: 'Queued Build',
          status: 'pending',
          url: 'https://github.com/o/r/actions/runs/99',
        },
        {
          name: 'CI',
          status: 'action-required',
          url: 'https://github.com/o/r/actions/runs/77',
        },
      ]);

      // A completed run with the same workflow name but a different run id
      // must not hide a queued rerun or an approval-gated run.
      const sameNameDifferentRun = [
        {
          name: 'Queued Build',
          status: 'success' as const,
          url: 'https://github.com/o/r/actions/runs/101/job/1',
        },
        {
          name: 'CI',
          status: 'success' as const,
          url: 'https://github.com/o/r/actions/runs/100/job/1',
        },
      ];
      expect(
        mergeWorkflowRunSupplements(sameNameDifferentRun, result.supplements),
      ).toEqual([
        ...sameNameDifferentRun,
        {
          name: 'Queued Build',
          status: 'pending',
          url: 'https://github.com/o/r/actions/runs/99',
        },
        {
          name: 'CI',
          status: 'action-required',
          url: 'https://github.com/o/r/actions/runs/77',
        },
      ]);
    }

    // A completed job from an earlier attempt must not hide another job that
    // is still in flight or an approval-gated run sharing the run key; only an
    // existing pending/action-required entry suppresses the supplement.
    const runKeyedBase: GitHubPullRequestCheckEntry[] = [
      {
        name: 'Queued Build',
        status: 'success',
        url: 'https://github.com/o/r/actions/runs/99/job/1',
      },
      {
        name: 'CI',
        status: 'success',
        url: 'https://github.com/o/r/actions/runs/77/job/1',
      },
    ];
    const runKeyedSupplements = {
      approvalChecks: [
        {
          name: 'CI',
          status: 'action-required' as const,
          url: 'https://github.com/o/r/actions/runs/77',
        },
      ],
      unfinishedChecks: [
        {
          name: 'Queued Build',
          status: 'pending' as const,
          url: 'https://github.com/o/r/actions/runs/99',
        },
      ],
      approvalLookupFailed: false,
      unfinishedLookupFailed: false,
    };
    expect(
      mergeWorkflowRunSupplements(runKeyedBase, runKeyedSupplements),
    ).toEqual([
      ...runKeyedBase,
      ...runKeyedSupplements.unfinishedChecks,
      ...runKeyedSupplements.approvalChecks,
    ]);

    const alreadyPendingBase: GitHubPullRequestCheckEntry[] = [
      {
        name: 'Queued Build',
        status: 'pending',
        url: 'https://github.com/o/r/actions/runs/99/job/1',
      },
      {
        name: 'CI',
        status: 'action-required',
        url: 'https://github.com/o/r/actions/runs/77/job/1',
      },
    ];
    expect(
      mergeWorkflowRunSupplements(alreadyPendingBase, runKeyedSupplements),
    ).toEqual(alreadyPendingBase);

    // Approval lookup failure produces a placeholder entry.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      const err = Object.assign(new Error('500 internal error'), { code: 1 });
      (cb as GhExecCallback)(err, '', 'HTTP 500');
      return {} as ReturnType<typeof execFile>;
    });
    const failed = await fetchGitHubWorkflowRunSupplements(
      {
        url: 'https://github.com/o/r/pull/5',
        headSha: sha,
        isCrossRepository: true,
        checkApprovals: true,
        checkUnfinished: false,
      },
      tmpDir,
      baseEnv,
    );
    expect(failed.kind).toBe('ok');
    if (failed.kind === 'ok') {
      expect(failed.supplements.approvalLookupFailed).toBe(true);
      expect(failed.supplements.unfinishedLookupFailed).toBe(false);
      expect(failed.supplements.approvalChecks).toEqual([
        {
          name: 'Workflow approval status',
          status: 'action-required',
          placeholder: true,
        },
      ]);
    }

    // Same-repo unfinished-run lookup failure also fails closed with a
    // pending placeholder so queued runs are not silently dropped or turned
    // into a spurious `no_checks` timeout.
    const unfinishedFailed = await fetchGitHubWorkflowRunSupplements(
      {
        url: 'https://github.com/o/r/pull/5',
        headSha: sha,
        isCrossRepository: false,
        checkApprovals: false,
        checkUnfinished: true,
      },
      tmpDir,
      baseEnv,
    );
    expect(unfinishedFailed.kind).toBe('ok');
    if (unfinishedFailed.kind === 'ok') {
      expect(unfinishedFailed.supplements.approvalLookupFailed).toBe(false);
      expect(unfinishedFailed.supplements.unfinishedLookupFailed).toBe(true);
      expect(unfinishedFailed.supplements.unfinishedChecks).toEqual([
        {
          name: 'Workflow run status',
          status: 'pending',
          placeholder: true,
        },
      ]);
      // Placeholder entries must survive merge even if a real check shares the name.
      const collidingBase: GitHubPullRequestCheckEntry[] = [
        { name: 'Workflow run status', status: 'pending' },
      ];
      expect(
        mergeWorkflowRunSupplements(
          collidingBase,
          unfinishedFailed.supplements,
        ),
      ).toEqual([
        ...collidingBase,
        {
          name: 'Workflow run status',
          status: 'pending',
          placeholder: true,
        },
      ]);
    }
  });
});
