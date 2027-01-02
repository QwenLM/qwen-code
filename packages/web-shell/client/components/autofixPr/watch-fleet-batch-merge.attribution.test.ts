/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonSessionPrMergeInfo,
} from '@qwen-code/sdk/daemon';
import {
  runWatchFleetBatchMerge,
  type BatchMergeClient,
  type BatchMergeTarget,
} from './watch-fleet-batch-merge';

const HEAD_1 = '1111111111111111111111111111111111111111';

function prKey(prNumber: number): string {
  return `github.com/acme/widgets#${prNumber}`;
}

function makeTarget(prNumber: number, headSha = HEAD_1): BatchMergeTarget {
  return {
    prKey: prKey(prNumber),
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    repo: 'acme/widgets',
    title: `PR #${prNumber}`,
    workspaceCwd: '/repo',
    expectedHeadSha: headSha,
  };
}

function makeCollisionGroup(
  prNumbers: number[],
): NonNullable<BatchMergeTarget['collision']> {
  return {
    collisionGroupId: prNumbers.map(prKey).join(','),
    collisionSize: prNumbers.length,
    sharedFiles: ['src/core.ts'],
    sharedFileCount: 1,
    siblingPrKeys: prNumbers.map(prKey),
  };
}

function withCollisionTarget(
  prNumber: number,
  groupPrNumbers: number[],
): BatchMergeTarget {
  const group = makeCollisionGroup(groupPrNumbers);
  return {
    ...makeTarget(prNumber),
    collision: {
      ...group,
      siblingPrKeys: groupPrNumbers.filter((n) => n !== prNumber).map(prKey),
    },
  };
}

function makeMergeInfo(
  prNumber: number,
  overrides: Partial<DaemonSessionPrMergeInfo> = {},
): DaemonSessionPrMergeInfo {
  return {
    prNumber,
    title: `PR #${prNumber}`,
    state: 'open',
    isDraft: false,
    headSha: HEAD_1,
    headRefName: `feat/${prNumber}`,
    baseRefName: 'main',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    ...overrides,
  };
}

function makeClient(
  overrides: Partial<BatchMergeClient> = {},
): BatchMergeClient {
  return {
    getMergeInfo: vi.fn(async (target) =>
      makeMergeInfo(target.prNumber, { headSha: target.expectedHeadSha }),
    ),
    merge: vi.fn(async (target, opts) => ({
      merged: true,
      method: opts.method,
      sha: `merged-${target.prNumber}`,
      message: 'Merged',
    })),
    enableAutoMerge: vi.fn(async (_target, opts) => ({
      autoMergeEnabled: true,
      method: opts.method,
    })),
    ...overrides,
  };
}

function mergeFailureError(failure: {
  code?: string;
  status?: number;
  body: Record<string, unknown>;
  message: string;
}): unknown {
  return new DaemonHttpError(
    failure.status ?? 409,
    failure.body,
    failure.message,
  );
}

describe('watch-fleet-batch-merge structured attribution', () => {
  it.each([
    [
      'pr_merge_conflict',
      409,
      'merge conflict',
      'Merge conflict on protected branch (HTTP 409)',
      prKey(1000),
    ],
    [
      'pr_head_mismatch',
      409,
      'Head branch was modified.',
      'Head branch was modified.',
      undefined,
    ],
    [
      'pr_action_unprocessable',
      422,
      'gh: Pull Request is not mergeable (HTTP 405)',
      'gh: Pull Request is not mergeable (HTTP 405)',
      prKey(1000),
    ],
    [
      'pr_action_unprocessable',
      422,
      'gh: Pull request is a draft (HTTP 422)',
      'gh: Pull request is a draft (HTTP 422)',
      undefined,
    ],
    [
      'pr_not_found',
      404,
      'Could not resolve to a PullRequest with the number of 409.',
      'Could not resolve to a PullRequest with the number of 409.',
      undefined,
    ],
    ['pr_action_forbidden', 403, 'merge conflict', 'merge conflict', undefined],
    [
      'github_action_failed',
      502,
      'gh: Base branch was modified. Review and try the merge again. (HTTP 409)',
      'gh: Base branch was modified. Review and try the merge again. (HTTP 409)',
      prKey(1000),
    ],
    [
      'github_action_failed',
      502,
      'gh: Could not resolve to a PullRequest with the number of 409. (HTTP 404)',
      'gh: Could not resolve to a PullRequest with the number of 409. (HTTP 404)',
      undefined,
    ],
  ] as Array<[string, number, string, string, string | undefined]>)(
    'classifies %s by daemon error code, not prose: %s',
    async (code, status, error, message, expectedCause) => {
      const client = makeClient({
        merge: vi.fn(async (target, opts) => {
          if (target.prNumber === 1001) {
            throw mergeFailureError({
              status,
              body: { error, code, retryable: false },
              message: `POST /workspaces/repo/github/prs/1001/merge: ${message}`,
            });
          }
          return {
            merged: true,
            method: opts.method,
            sha: 'merged-1000',
            message: 'Merged',
          };
        }),
      });
      const summary = await runWatchFleetBatchMerge(
        [
          withCollisionTarget(1000, [1000, 1001]),
          withCollisionTarget(1001, [1000, 1001]),
        ],
        client,
      );
      expect(summary.results[0]?.status).toBe('merged');
      expect(summary.results[1]?.status).toBe('failed');
      expect(summary.results[1]?.affectedByMergedPrKey).toBe(expectedCause);
    },
  );

  it('does not attribute a bare HTTP 409 daemon error and honors shaped structured errors', async () => {
    const bare409 = makeClient({
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 1011) {
          throw new DaemonHttpError(409, {}, ': HTTP 409');
        }
        return {
          merged: true,
          method: opts.method,
          sha: 'merged-1010',
          message: 'Merged',
        };
      }),
    });
    const bareSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1010, [1010, 1011]),
        withCollisionTarget(1011, [1010, 1011]),
      ],
      bare409,
    );
    expect(bareSummary.results[1]?.status).toBe('failed');
    expect(bareSummary.results[1]?.reason).toContain('HTTP 409');
    expect(bareSummary.results[1]?.affectedByMergedPrKey).toBeUndefined();

    const shapedConflict = makeClient({
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 1021) {
          throw {
            status: 409,
            body: {
              code: 'pr_merge_conflict',
              error: 'conflict',
              retryable: false,
            },
          };
        }
        return {
          merged: true,
          method: opts.method,
          sha: 'merged-1020',
          message: 'Merged',
        };
      }),
    });
    const shapedSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1020, [1020, 1021]),
        withCollisionTarget(1021, [1020, 1021]),
      ],
      shapedConflict,
    );
    expect(shapedSummary.results[1]?.affectedByMergedPrKey).toBe(prKey(1020));

    const shapedNoCode = makeClient({
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 1031) {
          throw { status: 409, body: { error: 'conflict' } };
        }
        return {
          merged: true,
          method: opts.method,
          sha: 'merged-1030',
          message: 'Merged',
        };
      }),
    });
    const noCodeSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1030, [1030, 1031]),
        withCollisionTarget(1031, [1030, 1031]),
      ],
      shapedNoCode,
    );
    expect(noCodeSummary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });

  it('fails closed for an unknown structured error even when its message mentions a conflict', async () => {
    const client = makeClient({
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 1041) {
          throw new DaemonHttpError(
            409,
            { error: 'merge conflict' },
            'POST /github/prs/1041/merge: merge conflict (HTTP 409)',
          );
        }
        return {
          merged: true,
          method: opts.method,
          sha: 'merged-1040',
          message: 'Merged',
        };
      }),
    });
    const summary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1040, [1040, 1041]),
        withCollisionTarget(1041, [1040, 1041]),
      ],
      client,
    );
    expect(summary.results[1]?.status).toBe('failed');
    expect(summary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });

  it('marks closed PR failures with a structured failureKind', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async () => makeMergeInfo(1040, { state: 'closed' })),
    });
    const summary = await runWatchFleetBatchMerge([makeTarget(1040)], client);
    expect(summary.results[0]?.status).toBe('failed');
    expect(summary.results[0]?.failureKind).toBe('pr_closed');
  });

  it.each([
    ['behind', prKey(1100)],
    ['unstable', undefined],
    ['blocked', undefined],
  ] as Array<[string, string | undefined]>)(
    'only attributes %s in the non-fallback protection branch when stale',
    async (mergeStateStatus, expectedCause) => {
      const client = makeClient({
        getMergeInfo: vi.fn(async (target) =>
          target.prNumber === 1100
            ? makeMergeInfo(1100)
            : makeMergeInfo(target.prNumber, { mergeStateStatus }),
        ),
      });
      const summary = await runWatchFleetBatchMerge(
        [
          withCollisionTarget(1100, [1100, 1101]),
          withCollisionTarget(1101, [1100, 1101]),
        ],
        client,
        { allowAutoMergeFallback: false },
      );
      expect(summary.results[0]?.status).toBe('merged');
      expect(summary.results[1]?.status).toBe('failed');
      expect(summary.results[1]?.affectedByMergedPrKey).toBe(expectedCause);
    },
  );

  it.each([
    ['behind', prKey(1110)],
    ['unstable', undefined],
    ['blocked', undefined],
  ] as Array<[string, string | undefined]>)(
    'only attributes %s when repository disallows Auto-Merge and the target is stale',
    async (mergeStateStatus, expectedCause) => {
      const client = makeClient({
        getMergeInfo: vi.fn(async (target) =>
          target.prNumber === 1110
            ? makeMergeInfo(1110)
            : makeMergeInfo(target.prNumber, {
                mergeStateStatus,
                autoMergeAllowed: false,
              }),
        ),
      });
      const summary = await runWatchFleetBatchMerge(
        [
          withCollisionTarget(1110, [1110, 1111]),
          withCollisionTarget(1111, [1110, 1111]),
        ],
        client,
        { allowAutoMergeFallback: true },
      );
      expect(summary.results[0]?.status).toBe('merged');
      expect(summary.results[1]?.status).toBe('failed');
      expect(summary.results[1]?.reason).toContain('does not allow Auto-Merge');
      expect(summary.results[1]?.affectedByMergedPrKey).toBe(expectedCause);
    },
  );

  it('attributes retry failures caught by the initial pre-check when the blocking reason reports a conflict', async () => {
    const client = makeClient();
    const summary = await runWatchFleetBatchMerge([makeTarget(1201)], client, {
      previouslyMergedTargets: [withCollisionTarget(1200, [1200, 1201])],
      resolveBlockingReason: () => 'PR has merge conflicts',
    });
    expect(client.getMergeInfo).not.toHaveBeenCalled();
    expect(summary.results[0]?.status).toBe('failed');
    expect(summary.results[0]?.reason).toBe('PR has merge conflicts');
    expect(summary.results[0]?.affectedByMergedPrKey).toBe(prKey(1200));
  });

  it('uses the live conflict signal rather than the shared needs_human message on retry', async () => {
    const client = makeClient();
    const reason = 'PR is no longer ready to merge (needs_human)';
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(1202), makeTarget(1203)],
      client,
      {
        previouslyMergedTargets: [
          withCollisionTarget(1200, [1200, 1202, 1203]),
        ],
        resolveBlockingReason: (target) =>
          target.prNumber === 1202 ? { reason, signal: 'collision' } : reason,
      },
    );
    expect(client.getMergeInfo).not.toHaveBeenCalled();
    expect(summary.failed).toBe(2);
    expect(summary.results[0]?.affectedByMergedPrKey).toBe(prKey(1200));
    expect(summary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });

  it('attributes pre-merge blocking failures when live state reports a conflict', async () => {
    let checks = 0;
    const client = makeClient();
    const summary = await runWatchFleetBatchMerge(
      [withCollisionTarget(1211, [1210, 1211])],
      client,
      {
        previouslyMergedTargets: [withCollisionTarget(1210, [1210, 1211])],
        resolveBlockingReason: () => {
          checks += 1;
          return checks === 1 ? undefined : 'PR has merge conflicts';
        },
      },
    );
    expect(client.merge).not.toHaveBeenCalled();
    expect(summary.results[0]?.status).toBe('failed');
    expect(summary.results[0]?.affectedByMergedPrKey).toBe(prKey(1210));
  });

  it('attributes blockedByProtection enableAutoMerge failures by rejection and resolved state', async () => {
    const rejected = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 1300
          ? makeMergeInfo(1300)
          : makeMergeInfo(1301, {
              mergeStateStatus: 'blocked',
              autoMergeAllowed: true,
            }),
      ),
      enableAutoMerge: vi.fn(async () => {
        throw new DaemonHttpError(
          409,
          {
            error: 'merge conflict',
            code: 'pr_merge_conflict',
            retryable: false,
          },
          'POST .../auto-merge: merge conflict',
        );
      }),
    });
    const rejectedSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1300, [1300, 1301]),
        withCollisionTarget(1301, [1300, 1301]),
      ],
      rejected,
      { allowAutoMergeFallback: true },
    );
    expect(rejectedSummary.results[1]?.status).toBe('failed');
    expect(rejectedSummary.results[1]?.affectedByMergedPrKey).toBe(prKey(1300));

    const resolvedBehind = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 1310
          ? makeMergeInfo(1310)
          : makeMergeInfo(1311, {
              mergeStateStatus: 'behind',
              autoMergeAllowed: true,
            }),
      ),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: false,
        method: 'squash' as const,
      })),
    });
    const behindSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1310, [1310, 1311]),
        withCollisionTarget(1311, [1310, 1311]),
      ],
      resolvedBehind,
      { allowAutoMergeFallback: true },
    );
    expect(behindSummary.results[1]?.status).toBe('failed');
    expect(behindSummary.results[1]?.reason).toBe('Auto-Merge was not enabled');
    expect(behindSummary.results[1]?.affectedByMergedPrKey).toBe(prKey(1310));

    const resolvedBlocked = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 1320
          ? makeMergeInfo(1320)
          : makeMergeInfo(1321, {
              mergeStateStatus: 'blocked',
              autoMergeAllowed: true,
            }),
      ),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: false,
        method: 'squash' as const,
      })),
    });
    const blockedSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1320, [1320, 1321]),
        withCollisionTarget(1321, [1320, 1321]),
      ],
      resolvedBlocked,
      { allowAutoMergeFallback: true },
    );
    expect(blockedSummary.results[1]?.status).toBe('failed');
    expect(blockedSummary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });

  it('attributes resolved merged:false failures on collision-linked siblings', async () => {
    const client = makeClient({
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 1401) {
          return {
            merged: false,
            method: opts.method,
            message: 'Pull Request has merge conflicts',
          };
        }
        return {
          merged: true,
          method: opts.method,
          sha: 'merged-1400',
          message: 'Merged',
        };
      }),
    });
    const summary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1400, [1400, 1401]),
        withCollisionTarget(1401, [1400, 1401]),
      ],
      client,
    );
    expect(summary.results[0]?.status).toBe('merged');
    expect(summary.results[1]?.status).toBe('failed');
    expect(summary.results[1]?.affectedByMergedPrKey).toBe(prKey(1400));
  });

  it('attributes merge-catch Auto-Merge fallback exits consistently', async () => {
    const rejecting = makeClient({
      getMergeInfo: vi.fn(async (target) => makeMergeInfo(target.prNumber)),
      merge: vi.fn(async (target) => {
        if (target.prNumber === 1501) {
          throw new Error('405 Merge is blocked by protected branch');
        }
        return {
          merged: true,
          method: 'squash' as const,
          message: 'Merged',
        };
      }),
      enableAutoMerge: vi.fn(async () => {
        throw new DaemonHttpError(
          409,
          {
            error: 'merge conflict',
            code: 'pr_merge_conflict',
            retryable: false,
          },
          'POST .../auto-merge: merge conflict',
        );
      }),
    });
    const rejectingSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1500, [1500, 1501]),
        withCollisionTarget(1501, [1500, 1501]),
      ],
      rejecting,
      { allowAutoMergeFallback: true },
    );
    expect(rejectingSummary.results[1]?.status).toBe('failed');
    expect(rejectingSummary.results[1]?.affectedByMergedPrKey).toBe(
      prKey(1500),
    );

    const resolved = makeClient({
      getMergeInfo: vi.fn(async (target) => makeMergeInfo(target.prNumber)),
      merge: vi.fn(async (target) => {
        if (target.prNumber === 1511) {
          throw new Error('405 Merge is blocked by protected branch');
        }
        return {
          merged: true,
          method: 'squash' as const,
          message: 'Merged',
        };
      }),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: false,
        method: 'squash' as const,
      })),
    });
    const resolvedSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1510, [1510, 1511]),
        withCollisionTarget(1511, [1510, 1511]),
      ],
      resolved,
      { allowAutoMergeFallback: true },
    );
    expect(resolvedSummary.results[1]?.status).toBe('failed');
    expect(resolvedSummary.results[1]?.reason).toBe(
      'Auto-Merge was not enabled',
    );
    expect(resolvedSummary.results[1]?.affectedByMergedPrKey).toBeUndefined();

    const resolvedConflictProse = makeClient({
      getMergeInfo: vi.fn(async (target) => makeMergeInfo(target.prNumber)),
      merge: vi.fn(async (target) => {
        if (target.prNumber === 1521) {
          throw new Error('405 Pull Request is not mergeable (dirty)');
        }
        return {
          merged: true,
          method: 'squash' as const,
          message: 'Merged',
        };
      }),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: false,
        method: 'squash' as const,
      })),
    });
    const conflictProseSummary = await runWatchFleetBatchMerge(
      [
        withCollisionTarget(1520, [1520, 1521]),
        withCollisionTarget(1521, [1520, 1521]),
      ],
      resolvedConflictProse,
      { allowAutoMergeFallback: true },
    );
    expect(conflictProseSummary.results[1]?.status).toBe('failed');
    expect(conflictProseSummary.results[1]?.reason).toBe(
      'Auto-Merge was not enabled',
    );
    expect(conflictProseSummary.results[1]?.affectedByMergedPrKey).toBe(
      prKey(1520),
    );
  });
});
