/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrMergeInfo } from '@qwen-code/sdk/daemon';
import type { ClassifiedFleetPr } from './watch-fleet-model';
import {
  createWorkspaceBatchMergeClient,
  isMergeableFleetPr,
  runWatchFleetBatchMerge,
  selectBatchMergeTargets,
  selectFailedBatchMergeTargets,
  type BatchMergeClient,
  type BatchMergeTarget,
} from './watch-fleet-batch-merge';
const HEAD_1 = '1111111111111111111111111111111111111111';
const HEAD_2 = '2222222222222222222222222222222222222222';
const HEAD_3 = '3333333333333333333333333333333333333333';
function makeFleetPr(
  overrides: Partial<ClassifiedFleetPr> = {},
): ClassifiedFleetPr {
  return {
    prKey: 'github.com/acme/widgets#101',
    prNumber: 101,
    prUrl: 'https://github.com/acme/widgets/pull/101',
    repo: 'acme/widgets',
    title: 'Ready PR',
    workspaceCwd: '/repo',
    canStart: true,
    headSha: HEAD_1,
    bucket: 'ready_to_merge',
    isActivelyWatched: false,
    isQueued: false,
    isAutonomous: false,
    hasConflict: false,
    hasFailingVerification: false,
    needsHumanCount: 0,
    pendingStart: false,
    ...overrides,
  };
}
function makeTarget(
  prNumber: number,
  expectedHeadSha?: string,
): BatchMergeTarget {
  return {
    prKey: `github.com/acme/widgets#${prNumber}`,
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    repo: 'acme/widgets',
    title: `PR #${prNumber}`,
    workspaceCwd: '/repo',
    ...(expectedHeadSha ? { expectedHeadSha } : {}),
  };
}
function makeMergeInfo(
  prNumber: number,
  overrides: Partial<DaemonSessionPrMergeInfo> = {},
): DaemonSessionPrMergeInfo {
  return {
    prNumber,
    title: 'Ready PR',
    state: 'open',
    isDraft: false,
    headSha: HEAD_1,
    headRefName: 'feat/ready',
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
    getMergeInfo: vi.fn(),
    merge: vi.fn(),
    enableAutoMerge: vi.fn(),
    ...overrides,
  };
}
describe('watch-fleet-batch-merge', () => {
  it('filters merge targets strictly to ready_to_merge PRs with workspaceCwd and prNumber, deduplicating by prKey', () => {
    const valid = makeFleetPr({ prNumber: 101 });
    const duplicate = makeFleetPr({ prNumber: 101, title: 'Duplicate' });
    const needsHuman = makeFleetPr({
      prKey: 'github.com/acme/widgets#102',
      prNumber: 102,
      bucket: 'needs_human',
    });
    const missingCwd = makeFleetPr({
      prKey: 'github.com/acme/widgets#103',
      prNumber: 103,
      workspaceCwd: undefined,
    });
    const invalidNumber = makeFleetPr({
      prKey: 'github.com/acme/widgets#0',
      prNumber: 0,
    });
    expect(isMergeableFleetPr(valid)).toBe(true);
    expect(isMergeableFleetPr(needsHuman)).toBe(false);
    expect(isMergeableFleetPr(missingCwd)).toBe(false);
    expect(isMergeableFleetPr(invalidNumber)).toBe(false);
    const targets = selectBatchMergeTargets([
      needsHuman,
      valid,
      duplicate,
      missingCwd,
      invalidNumber,
    ]);
    expect(targets).toEqual([
      {
        prKey: 'github.com/acme/widgets#101',
        prNumber: 101,
        prUrl: 'https://github.com/acme/widgets/pull/101',
        repo: 'acme/widgets',
        title: 'Ready PR',
        workspaceCwd: '/repo',
        expectedHeadSha: HEAD_1,
      },
    ]);
  });
  it('executes merges sequentially, verifies headSha before merging, and continues past single-item failures', async () => {
    const events: string[] = [];
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        events.push(`info:${target.prNumber}`);
        if (target.prNumber === 101) {
          return makeMergeInfo(101, { headSha: HEAD_1 });
        }
        if (target.prNumber === 102) {
          // Stale HEAD SHA mismatch -> fail closed without calling merge.
          return makeMergeInfo(102, { headSha: HEAD_3 });
        }
        return makeMergeInfo(103, { headSha: HEAD_3 });
      }),
      merge: vi.fn(async (target, opts) => {
        events.push(`merge:${target.prNumber}:${opts.method}`);
        return {
          merged: true,
          method: opts.method,
          sha: `merged-${target.prNumber}`,
          message: 'Pull Request successfully merged',
        };
      }),
    });
    const transitions: Array<[number, string]> = [];
    const summary = await runWatchFleetBatchMerge(
      [
        makeTarget(101, HEAD_1.slice(0, 7)),
        makeTarget(102, HEAD_2),
        makeTarget(103, HEAD_3),
      ],
      client,
      {
        method: 'squash',
        onItemUpdate: (idx, result) => {
          transitions.push([idx, result.status]);
        },
      },
    );
    expect(events).toEqual([
      'info:101',
      'merge:101:squash',
      'info:102',
      'info:103',
      'merge:103:squash',
    ]);
    expect(transitions).toEqual([
      [0, 'running'],
      [0, 'merged'],
      [1, 'running'],
      [1, 'failed'],
      [2, 'running'],
      [2, 'merged'],
    ]);
    expect(summary.total).toBe(3);
    expect(summary.merged).toBe(2);
    expect(summary.autoMerged).toBe(0);
    expect(summary.failed).toBe(1);
    expect(summary.cancelled).toBe(false);
    expect(summary.results[1]?.reason).toContain('HEAD SHA changed');
    expect(
      selectFailedBatchMergeTargets(summary.results).map((t) => t.prNumber),
    ).toEqual([102]);
  });
  it('fails closed when PR is blocked, draft, conflicting, or disallows selected merge method', async () => {
    const cases: Array<[number, Partial<DaemonSessionPrMergeInfo>, string]> = [
      [201, { isDraft: true }, 'draft'],
      [202, { mergeable: 'conflicting' }, 'conflict'],
      [203, { allowedMergeMethods: ['merge'] }, 'not allowed'],
      [204, { mergeStateStatus: 'blocked' }, 'blocked'],
      [205, { state: 'closed' }, 'no longer open'],
      [206, { mergeStateStatus: 'unknown' }, 'calculated'],
    ];
    const byNumber = new Map(
      cases.map(([prNumber, override]) => [prNumber, override]),
    );
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        makeMergeInfo(target.prNumber, { ...byNumber.get(target.prNumber) }),
      ),
    });
    const summary = await runWatchFleetBatchMerge(
      cases.map(([prNumber]) => makeTarget(prNumber, HEAD_1)),
      client,
      { method: 'squash', allowAutoMergeFallback: false },
    );
    expect(client.merge).not.toHaveBeenCalled();
    expect(client.enableAutoMerge).not.toHaveBeenCalled();
    expect(summary.failed).toBe(6);
    expect(summary.results.map((r) => r.reason)).toEqual(
      cases.map(([, , reason]) => expect.stringContaining(reason)),
    );
  });
  it('enables Auto-Merge fallback when blocked by branch protection and allowed by user & repo', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 301) {
          return makeMergeInfo(301, {
            mergeStateStatus: 'blocked',
            autoMergeAllowed: true,
          });
        }
        // Clean merge-info but GitHub rejects merge due to protected branch.
        return makeMergeInfo(302, {
          mergeStateStatus: 'clean',
          autoMergeAllowed: true,
        });
      }),
      merge: vi.fn(async () => {
        throw new Error(
          '405 Required status check has not succeeded (protected branch)',
        );
      }),
      enableAutoMerge: vi.fn(async (_target, opts) => ({
        autoMergeEnabled: true,
        method: opts.method,
      })),
    });
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(301, HEAD_1), makeTarget(302, HEAD_1)],
      client,
      { method: 'rebase', allowAutoMergeFallback: true },
    );
    expect(summary.autoMerged).toBe(2);
    expect(summary.failed).toBe(0);
    expect(client.enableAutoMerge).toHaveBeenCalledTimes(2);
    expect(client.enableAutoMerge).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ prNumber: 301 }),
      { method: 'rebase', expectedHeadSha: HEAD_1 },
      undefined,
    );
  });
  it('recognizes existing autoMergeRequest without calling enableAutoMerge again', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async () =>
        makeMergeInfo(303, {
          mergeStateStatus: 'blocked',
          autoMergeAllowed: true,
          autoMergeRequest: {
            enabledAt: '2026-12-19T00:00:00Z',
            mergeMethod: 'squash',
          },
        }),
      ),
      merge: vi.fn(),
    });
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(303, HEAD_1)],
      client,
      { method: 'squash', allowAutoMergeFallback: true },
    );
    expect(summary.autoMerged).toBe(1);
    expect(summary.results[0]?.method).toBe('squash');
    expect(client.merge).not.toHaveBeenCalled();
    expect(client.enableAutoMerge).not.toHaveBeenCalled();
  });
  it('stops processing remaining items when cancelled via AbortSignal', async () => {
    const controller = new AbortController();
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 401) {
          return makeMergeInfo(401, { headSha: HEAD_1 });
        }
        return makeMergeInfo(target.prNumber, { headSha: HEAD_2 });
      }),
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 401) controller.abort();
        return { merged: true, method: opts.method, message: 'Merged' };
      }),
    });
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(401, HEAD_1), makeTarget(402, HEAD_2)],
      client,
      { signal: controller.signal },
    );
    expect(summary.cancelled).toBe(true);
    expect(summary.merged).toBe(1);
    expect(summary.results[0]?.status).toBe('merged');
    expect(summary.results[1]?.status).toBe('pending');
    expect(client.getMergeInfo).toHaveBeenCalledTimes(1);
  });
  it('treats resolved merge/autoMerge responses with merged:false or autoMergeEnabled:false as failed', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 501
          ? makeMergeInfo(501, { headSha: HEAD_1 })
          : makeMergeInfo(502, {
              headSha: HEAD_2,
              mergeStateStatus: 'blocked',
              autoMergeAllowed: true,
            }),
      ),
      merge: vi.fn(async (_target, opts) => ({
        merged: false,
        method: opts.method,
        message: 'Pull Request is not mergeable',
      })),
      enableAutoMerge: vi.fn(async (_target, opts) => ({
        autoMergeEnabled: false,
        method: opts.method,
      })),
    });
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(501, HEAD_1), makeTarget(502, HEAD_2)],
      client,
      { allowAutoMergeFallback: true },
    );
    expect(summary.merged).toBe(0);
    expect(summary.autoMerged).toBe(0);
    expect(summary.failed).toBe(2);
    expect(summary.results[0]?.reason).toContain('not mergeable');
    expect(summary.results[1]?.reason).toContain('Auto-Merge was not enabled');
  });
  it('forwards target.repo selector in createWorkspaceBatchMergeClient for getMergeInfo, merge, and enableAutoMerge', async () => {
    const workspaceJsonRequest = vi.fn(async (_ws: string, path: string) => {
      if (path.includes('/merge-info')) {
        return makeMergeInfo(77, { headSha: HEAD_1 });
      }
      if (path.includes('/auto-merge')) {
        return { autoMergeEnabled: true, method: 'squash' };
      }
      return {
        merged: true,
        method: 'squash',
        sha: 'merged-77',
        message: 'Merged',
      };
    });
    const batchClient = createWorkspaceBatchMergeClient({
      workspaceJsonRequest,
    });
    const crossRepoTarget: BatchMergeTarget = {
      prKey: 'github.com/fork/widgets#77',
      prNumber: 77,
      prUrl: 'https://github.com/fork/widgets/pull/77',
      repo: 'fork/widgets',
      workspaceCwd: '/repo',
      expectedHeadSha: HEAD_1,
    };
    await batchClient.getMergeInfo(crossRepoTarget);
    await batchClient.merge(crossRepoTarget, {
      method: 'squash',
      expectedHeadSha: HEAD_1,
    });
    await batchClient.enableAutoMerge(crossRepoTarget, {
      method: 'squash',
      expectedHeadSha: HEAD_1,
    });
    const ws = encodeURIComponent('/repo');
    const route = {
      info: 'GET /workspaces/:workspace/github/prs/:number/merge-info',
      merge: 'POST /workspaces/:workspace/github/prs/:number/merge',
      auto: 'POST /workspaces/:workspace/github/prs/:number/auto-merge',
    };
    const body = {
      method: 'squash',
      expectedHeadSha: HEAD_1,
      repo: 'fork/widgets',
    };
    // GHES target preserves non-github.com host from prKey even when target.repo is owner/repo.
    await batchClient.getMergeInfo({
      prKey: 'ghe.example/fork/widgets#78',
      prNumber: 78,
      prUrl: 'https://ghe.example/fork/widgets/pull/78',
      repo: 'fork/widgets',
      workspaceCwd: '/repo',
      expectedHeadSha: HEAD_1,
    });
    expect(workspaceJsonRequest).toHaveBeenNthCalledWith(
      4,
      ws,
      '/github/prs/78/merge-info?repo=ghe.example%2Ffork%2Fwidgets',
      route.info,
      expect.objectContaining({ mode: 'rest' }),
    );
    expect(workspaceJsonRequest.mock.calls as unknown[]).toEqual([
      [
        ws,
        '/github/prs/77/merge-info?repo=fork%2Fwidgets',
        route.info,
        expect.objectContaining({ mode: 'rest' }),
      ],
      [
        ws,
        '/github/prs/77/merge?repo=fork%2Fwidgets',
        route.merge,
        expect.objectContaining({ method: 'POST', body }),
      ],
      [
        ws,
        '/github/prs/77/auto-merge?repo=fork%2Fwidgets',
        route.auto,
        expect.objectContaining({ method: 'POST', body }),
      ],
      [
        ws,
        '/github/prs/78/merge-info?repo=ghe.example%2Ffork%2Fwidgets',
        route.info,
        expect.objectContaining({ mode: 'rest' }),
      ],
    ]);
  });
  it('refuses Auto-Merge fallback when repo disallows it or merge error is non-fallback-eligible', async () => {
    // Include overlap messages containing both an eligible keyword (405/blocked/protected branch/not mergeable)
    // and an excluded reason so exclusion branches are load-bearing.
    const nonEligibleErrors = [
      '405 Merge conflict on protected branch',
      'blocked: Head branch was modified since review',
      'protected branch: Expected head SHA mismatch',
      'not mergeable: Pull request is still draft',
      '405 blocked: Pull request is not open',
      '500 Internal server error',
    ];
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 600) {
          return makeMergeInfo(600, {
            headSha: HEAD_1,
            mergeStateStatus: 'blocked',
            autoMergeAllowed: false,
          });
        }
        return makeMergeInfo(target.prNumber, {
          headSha: HEAD_1,
          mergeStateStatus: 'clean',
          autoMergeAllowed: true,
        });
      }),
      merge: vi.fn(async (target) => {
        const msg = nonEligibleErrors[target.prNumber - 601]!;
        throw new Error(msg);
      }),
    });
    const targets = [
      makeTarget(600, HEAD_1),
      ...nonEligibleErrors.map((_, i) => makeTarget(601 + i, HEAD_1)),
    ];
    const summary = await runWatchFleetBatchMerge(targets, client, {
      allowAutoMergeFallback: true,
    });
    expect(summary.failed).toBe(targets.length);
    expect(summary.autoMerged).toBe(0);
    expect(client.enableAutoMerge).not.toHaveBeenCalled();
    expect(summary.results[0]?.reason).toContain('does not allow Auto-Merge');
  });
  it('enables Auto-Merge fallback for a blocked-only merge error message', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async () =>
        makeMergeInfo(620, {
          headSha: HEAD_1,
          mergeStateStatus: 'clean',
          autoMergeAllowed: true,
        }),
      ),
      merge: vi.fn(async () => {
        throw new Error('Merge is currently blocked');
      }),
      enableAutoMerge: vi.fn(async (_target, opts) => ({
        autoMergeEnabled: true,
        method: opts.method,
      })),
    });
    const summary = await runWatchFleetBatchMerge(
      [makeTarget(620, HEAD_1)],
      client,
      { method: 'squash', allowAutoMergeFallback: true },
    );
    expect(summary.autoMerged).toBe(1);
    expect(summary.failed).toBe(0);
    expect(client.enableAutoMerge).toHaveBeenCalledTimes(1);
  });
  it('fails closed when expected SHA is missing or mergeability/state fields are absent, and allows clean/has_hooks only', async () => {
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 701) {
          return makeMergeInfo(701, { mergeable: undefined });
        }
        if (target.prNumber === 702) {
          return makeMergeInfo(702, { mergeStateStatus: undefined });
        }
        return makeMergeInfo(target.prNumber, {
          mergeStateStatus: 'has_hooks',
        });
      }),
      merge: vi.fn(async (_target, opts) => ({
        merged: true,
        method: opts.method,
        message: 'Merged',
      })),
    });
    const noShaTarget = makeTarget(700);
    const summary = await runWatchFleetBatchMerge(
      [
        noShaTarget,
        makeTarget(701, HEAD_1),
        makeTarget(702, HEAD_1),
        makeTarget(703, HEAD_1),
      ],
      client,
    );
    expect(client.getMergeInfo).toHaveBeenCalledTimes(3);
    expect(summary.results[0]?.status).toBe('failed');
    expect(summary.results[0]?.reason).toContain('refresh');
    expect(summary.results[1]?.reason).toContain('Mergeability is unavailable');
    expect(summary.results[2]?.reason).toContain('Merge state is unavailable');
    expect(summary.results[3]?.status).toBe('merged');
    expect(client.merge).toHaveBeenCalledTimes(1);
  });
  it('re-checks live blocking reasons before direct merge and Auto-Merge writes', async () => {
    let directCalls = 0;
    const directClient = makeClient({
      getMergeInfo: vi.fn(async () => makeMergeInfo(711)),
      merge: vi.fn(),
    });
    const directSummary = await runWatchFleetBatchMerge(
      [makeTarget(711, HEAD_1)],
      directClient,
      {
        resolveBlockingReason: () =>
          ++directCalls === 1
            ? undefined
            : 'Sandboxed verification failed for the current HEAD',
      },
    );
    expect(directClient.getMergeInfo).toHaveBeenCalledTimes(1);
    expect(directClient.merge).not.toHaveBeenCalled();
    expect(directSummary.results[0]?.status).toBe('failed');
    expect(directSummary.results[0]?.reason).toContain('verification');
    let autoCalls = 0;
    const autoClient = makeClient({
      getMergeInfo: vi.fn(async () =>
        makeMergeInfo(712, { mergeStateStatus: 'blocked' }),
      ),
      merge: vi.fn(),
    });
    const autoSummary = await runWatchFleetBatchMerge(
      [makeTarget(712, HEAD_1)],
      autoClient,
      {
        allowAutoMergeFallback: true,
        resolveBlockingReason: () =>
          ++autoCalls === 1
            ? undefined
            : 'Sandboxed verification failed for the current HEAD',
      },
    );
    expect(autoClient.enableAutoMerge).not.toHaveBeenCalled();
    expect(autoSummary.results[0]?.reason).toContain('verification');
    const blockedAtStart = makeClient({
      getMergeInfo: vi.fn(),
      merge: vi.fn(),
    });
    const startSummary = await runWatchFleetBatchMerge(
      [makeTarget(713, HEAD_1)],
      blockedAtStart,
      {
        resolveBlockingReason: () =>
          'PR is no longer ready to merge (needs_human)',
      },
    );
    expect(blockedAtStart.getMergeInfo).not.toHaveBeenCalled();
    expect(startSummary.results[0]?.reason).toContain('no longer ready');
  });
  it('orders collision-free PRs first by default in selectBatchMergeTargets and preserves order when disabled', () => {
    const collidingGroup = {
      groupKey: 'g1',
      prKeys: ['github.com/acme/widgets#801', 'github.com/acme/widgets#802'],
      sharedFiles: ['src/shared.ts'],
      activePrKey: null,
    };
    const colliding = makeFleetPr({
      prKey: 'github.com/acme/widgets#801',
      prNumber: 801,
      prUrl: 'https://github.com/acme/widgets/pull/801',
      collisionGroup: collidingGroup,
    });
    const safe = makeFleetPr({
      prKey: 'github.com/acme/widgets#803',
      prNumber: 803,
      prUrl: 'https://github.com/acme/widgets/pull/803',
    });

    const ordered = selectBatchMergeTargets([colliding, safe]);
    expect(ordered.map((t) => t.prNumber)).toEqual([803, 801]);
    expect(ordered[0]?.collision).toBeUndefined();
    expect(ordered[1]?.collision).toEqual({
      collisionGroupId:
        'github.com/acme/widgets#801,github.com/acme/widgets#802',
      collisionSize: 2,
      sharedFiles: ['src/shared.ts'],
      sharedFileCount: 1,
      siblingPrKeys: ['github.com/acme/widgets#802'],
    });

    const preserved = selectBatchMergeTargets([colliding, safe], {
      collisionSafeFirst: false,
    });
    expect(preserved.map((t) => t.prNumber)).toEqual([801, 803]);
    expect(preserved[0]?.collision?.collisionSize).toBe(2);
  });
  it('attributes subsequent same-group conflict or stale failures to the merged sibling via affectedByMergedPrKey', async () => {
    const groupId =
      'github.com/acme/widgets#901,github.com/acme/widgets#902,github.com/acme/widgets#903,github.com/acme/widgets#904';
    const withCollision = (prNumber: number): BatchMergeTarget => ({
      ...makeTarget(prNumber, HEAD_1),
      collision: {
        collisionGroupId: groupId,
        collisionSize: 4,
        sharedFiles: ['src/core.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [901, 902, 903, 904]
          .filter((n) => n !== prNumber)
          .map((n) => `github.com/acme/widgets#${n}`),
      },
    });
    const unrelatedTarget = makeTarget(905, HEAD_1);

    const client = makeClient({
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 901) return makeMergeInfo(901);
        if (target.prNumber === 902) {
          return makeMergeInfo(902, { mergeable: 'conflicting' });
        }
        if (target.prNumber === 903) {
          return makeMergeInfo(903, { mergeStateStatus: 'clean' });
        }
        if (target.prNumber === 904) {
          return makeMergeInfo(904, { isDraft: true });
        }
        return makeMergeInfo(905, { mergeable: 'conflicting' });
      }),
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 903) {
          throw new Error('405 Pull Request is not mergeable (dirty)');
        }
        return {
          merged: true,
          method: opts.method,
          sha: `merged-${target.prNumber}`,
          message: 'Merged',
        };
      }),
    });

    const summary = await runWatchFleetBatchMerge(
      [
        withCollision(901),
        withCollision(902),
        withCollision(903),
        withCollision(904),
        unrelatedTarget,
      ],
      client,
    );

    expect(summary.results[0]?.status).toBe('merged');
    expect(summary.results[1]?.affectedByMergedPrKey).toBe(
      'github.com/acme/widgets#901',
    );
    expect(summary.results[2]?.affectedByMergedPrKey).toBe(
      'github.com/acme/widgets#901',
    );
    // Draft failure in same group and conflict on unrelated PR must not be misattributed.
    expect(summary.results[3]?.affectedByMergedPrKey).toBeUndefined();
    expect(summary.results[4]?.affectedByMergedPrKey).toBeUndefined();

    // Branch-protection 405 error in same group is not a collision conflict.
    const protClient = makeClient({
      getMergeInfo: vi.fn(async (target) => makeMergeInfo(target.prNumber)),
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 902) {
          throw new Error(
            '405 Required status check has not succeeded (protected branch)',
          );
        }
        return {
          merged: true,
          method: opts.method,
          sha: `merged-${target.prNumber}`,
          message: 'Merged',
        };
      }),
    });
    const protSummary = await runWatchFleetBatchMerge(
      [withCollision(901), withCollision(902)],
      protClient,
    );
    expect(protSummary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });
  it('does not attribute unknown mergeability state to an earlier merged sibling', async () => {
    const withCollision = (prNumber: number): BatchMergeTarget => ({
      ...makeTarget(prNumber, HEAD_1),
      collision: {
        collisionGroupId:
          'github.com/acme/widgets#910,github.com/acme/widgets#911',
        collisionSize: 2,
        sharedFiles: ['src/core.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [910, 911]
          .filter((n) => n !== prNumber)
          .map((n) => `github.com/acme/widgets#${n}`),
      },
    });
    const client = makeClient({
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 911
          ? makeMergeInfo(911, {
              mergeable: 'unknown',
              mergeStateStatus: 'unknown',
            })
          : makeMergeInfo(target.prNumber),
      ),
      merge: vi.fn(async (target, opts) => ({
        merged: true,
        method: opts.method,
        sha: `merged-${target.prNumber}`,
        message: 'Merged',
      })),
    });
    const summary = await runWatchFleetBatchMerge(
      [withCollision(910), withCollision(911)],
      client,
    );
    expect(summary.results[0]?.status).toBe('merged');
    expect(summary.results[1]?.status).toBe('failed');
    expect(summary.results[1]?.reason).toContain('still being calculated');
    expect(summary.results[1]?.affectedByMergedPrKey).toBeUndefined();
  });
  it.each([
    // Head moved under us: a lost head-update race, not a sibling conflict.
    [
      'gh: Head branch was modified. Review and try the merge again. (HTTP 409)',
      undefined,
    ],
    ['Head branch was modified.', undefined],
    [
      'The pull request head commit changed; refresh and retry. (HTTP 409)',
      undefined,
    ],
    // Base moved or the merge genuinely conflicts: still attributable.
    [
      'gh: Base branch was modified. Review and try the merge again. (HTTP 409)',
      'github.com/acme/widgets#920',
    ],
    [
      'Pull Request has merge conflicts (HTTP 409)',
      'github.com/acme/widgets#920',
    ],
    // Collateral tokens in prose must not prove a sibling collision.
    [
      'gh: Repository rule violations found: Commits must have verified signatures. (HTTP 409)',
      undefined,
    ],
    [
      'gh: Could not resolve to a PullRequest with the number of 409. (HTTP 404)',
      undefined,
    ],
    [
      "gh: Repository with the name 'acme/dirty-ptr' is not accessible",
      undefined,
    ],
  ] as Array<[string, string | undefined]>)(
    'attributes 409 rejection by conflict semantics: %s',
    async (reason, expectedCause) => {
      const withCollision = (prNumber: number): BatchMergeTarget => ({
        ...makeTarget(prNumber, HEAD_1),
        collision: {
          collisionGroupId:
            'github.com/acme/widgets#920,github.com/acme/widgets#921',
          collisionSize: 2,
          sharedFiles: ['src/core.ts'],
          sharedFileCount: 1,
          siblingPrKeys: [920, 921]
            .filter((n) => n !== prNumber)
            .map((n) => `github.com/acme/widgets#${n}`),
        },
      });
      const client = makeClient({
        getMergeInfo: vi.fn(async (target) => makeMergeInfo(target.prNumber)),
        merge: vi.fn(async (target, opts) => {
          if (target.prNumber === 921) throw new Error(reason);
          return {
            merged: true,
            method: opts.method,
            sha: `merged-${target.prNumber}`,
            message: 'Merged',
          };
        }),
      });
      const summary = await runWatchFleetBatchMerge(
        [withCollision(920), withCollision(921)],
        client,
      );
      expect(summary.results[0]?.status).toBe('merged');
      expect(summary.results[1]?.status).toBe('failed');
      expect(summary.results[1]?.affectedByMergedPrKey).toBe(expectedCause);
    },
  );
});
