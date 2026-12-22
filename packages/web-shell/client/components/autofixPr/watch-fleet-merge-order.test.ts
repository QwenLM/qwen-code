/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  BatchMergeItemResult,
  BatchMergeTarget,
} from './watch-fleet-batch-merge';
import {
  annotateAndOrderBatchMergeTargets,
  extractBatchMergeCollisionInfo,
  findPostMergeAffectedSiblings,
  formatCollisionSharedFilesPreview,
  orderBatchMergeTargets,
} from './watch-fleet-merge-order';
import type {
  AutofixFleetCollisionGroupSummary,
  ClassifiedFleetPr,
} from './watch-fleet-model';

const HEAD_SHA = '1111111111111111111111111111111111111111';

function prKey(num: number): string {
  return `github.com/acme/widgets#${num}`;
}

function makeFleetPr(
  prNumber: number,
  overrides: Partial<ClassifiedFleetPr> = {},
): ClassifiedFleetPr {
  return {
    prKey: prKey(prNumber),
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    repo: 'acme/widgets',
    title: `PR #${prNumber}`,
    workspaceCwd: '/repo',
    canStart: true,
    headSha: HEAD_SHA,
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

function makeGroup(
  groupKey: string,
  prNumbers: number[],
  sharedFiles: string[],
): AutofixFleetCollisionGroupSummary {
  return {
    groupKey,
    prKeys: prNumbers.map(prKey),
    sharedFiles,
    activePrKey: null,
  };
}

function makeTargetFromItem(item: ClassifiedFleetPr): BatchMergeTarget {
  const collision = extractBatchMergeCollisionInfo(item);
  return {
    prKey: item.prKey,
    prNumber: item.prNumber,
    prUrl: item.prUrl,
    repo: item.repo,
    title: item.title,
    workspaceCwd: item.workspaceCwd ?? '/repo',
    expectedHeadSha: item.headSha,
    ...(collision ? { collision } : {}),
  };
}

describe('watch-fleet-merge-order', () => {
  it('extracts normalized collision metadata and ignores single-PR groups', () => {
    const noGroup = makeFleetPr(10);
    expect(extractBatchMergeCollisionInfo(noGroup)).toBeUndefined();

    const soloGroup = makeFleetPr(11, {
      collisionGroup: makeGroup('solo', [11], ['src/only.ts']),
    });
    expect(extractBatchMergeCollisionInfo(soloGroup)).toBeUndefined();

    const a = makeFleetPr(20, {
      collisionGroup: {
        groupKey: 'g1',
        prKeys: [
          'GITHUB.COM/ACME/WIDGETS#22',
          'github.com/acme/widgets#20',
          'github.com/acme/widgets#21',
        ],
        sharedFiles: [
          'src/a.ts',
          'src/b.ts',
          'src/a.ts',
          'src/c.ts',
          'src/d.ts',
        ],
        activePrKey: null,
      },
    });
    const b = makeFleetPr(21, {
      collisionGroup: makeGroup(
        'different-raw-key',
        [20, 21, 22],
        ['src/a.ts'],
      ),
    });

    const infoA = extractBatchMergeCollisionInfo(a);
    const infoB = extractBatchMergeCollisionInfo(b);
    expect(infoA).toEqual({
      collisionGroupId: `${prKey(20)},${prKey(21)},${prKey(22)}`,
      collisionSize: 3,
      sharedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      sharedFileCount: 4,
      siblingPrKeys: [prKey(21), prKey(22)],
    });
    expect(infoB?.collisionGroupId).toBe(infoA?.collisionGroupId);
    expect(infoB?.siblingPrKeys).toEqual([prKey(20), prKey(22)]);
    expect(
      formatCollisionSharedFilesPreview(
        infoA!.sharedFiles,
        infoA!.sharedFileCount,
      ),
    ).toBe('a.ts, b.ts, c.ts (+1)');
    expect(formatCollisionSharedFilesPreview([])).toBe('');
  });

  it('orders collision-free PRs first, then smaller groups, fewer shared files, and preserves original order stably', () => {
    const g3Heavy = makeGroup(
      'g3-heavy',
      [301, 302, 303],
      ['a.ts', 'b.ts', 'c.ts'],
    );
    const g2ManyFiles = makeGroup('g2-many', [201, 202], ['x.ts', 'y.ts']);
    const g2FewFiles = makeGroup('g2-few', [211, 212], ['z.ts']);

    const input = [
      makeFleetPr(301, { collisionGroup: g3Heavy }),
      makeFleetPr(201, { collisionGroup: g2ManyFiles }),
      makeFleetPr(102),
      makeFleetPr(211, { collisionGroup: g2FewFiles }),
      makeFleetPr(302, { collisionGroup: g3Heavy }),
      makeFleetPr(101),
      makeFleetPr(212, { collisionGroup: g2FewFiles }),
    ];

    const smart = annotateAndOrderBatchMergeTargets(input);
    expect(smart.map((entry) => entry.item.prNumber)).toEqual([
      102, 101, 211, 212, 201, 301, 302,
    ]);
    expect(smart[0]?.collision).toBeUndefined();
    expect(smart[2]?.collision?.collisionSize).toBe(2);

    // Turning off collisionSafeFirst keeps original order while still attaching collision metadata.
    const original = annotateAndOrderBatchMergeTargets(input, {
      collisionSafeFirst: false,
    });
    expect(original.map((entry) => entry.item.prNumber)).toEqual([
      301, 201, 102, 211, 302, 101, 212,
    ]);
    expect(original[0]?.collision?.collisionSize).toBe(3);
    expect(original[2]?.collision).toBeUndefined();

    // Direct target reordering matches annotateAndOrderBatchMergeTargets.
    const targets = input.map(makeTargetFromItem);
    expect(
      orderBatchMergeTargets(targets, { collisionSafeFirst: true }).map(
        (t) => t.prNumber,
      ),
    ).toEqual([102, 101, 211, 212, 201, 301, 302]);
    expect(
      orderBatchMergeTargets(targets, { collisionSafeFirst: false }).map(
        (t) => t.prNumber,
      ),
    ).toEqual([301, 201, 102, 211, 302, 101, 212]);
  });

  it('finds deduplicated open siblings affected by merged PRs across checked/failed and unchecked items', () => {
    const groupA = makeGroup(
      'group-a',
      [10, 11, 12, 13, 14],
      ['src/core.ts', 'src/index.ts'],
    );
    const pr10 = makeFleetPr(10, { collisionGroup: groupA });
    const pr11 = makeFleetPr(11, { collisionGroup: groupA });
    const pr12 = makeFleetPr(12, { collisionGroup: groupA });
    const pr13 = makeFleetPr(13, {
      collisionGroup: groupA,
      bucket: 'watching',
    });
    const pr14Closed = makeFleetPr(14, {
      collisionGroup: groupA,
      watchEntry: {
        phase: 'closed',
        needsHumanCount: 0,
        watch: {
          prKey: prKey(14),
          prNumber: 14,
          prUrl: 'https://github.com/acme/widgets/pull/14',
          phase: 'closed',
        },
      } as ClassifiedFleetPr['watchEntry'],
    });
    const pr99Unrelated = makeFleetPr(99);

    const results: BatchMergeItemResult[] = [
      { target: makeTargetFromItem(pr10), status: 'merged', method: 'squash' },
      { target: makeTargetFromItem(pr11), status: 'merged', method: 'squash' },
      {
        target: makeTargetFromItem(pr12),
        status: 'failed',
        reason: 'PR has merge conflicts',
        affectedByMergedPrKey: pr10.prKey,
      },
      {
        target: makeTargetFromItem(pr99Unrelated),
        status: 'merged',
        method: 'squash',
      },
    ];

    const summary = findPostMergeAffectedSiblings(results, [
      pr10,
      pr11,
      pr12,
      pr13,
      pr14Closed,
      pr99Unrelated,
    ]);

    expect(summary.mergedPrNumbers).toEqual([10, 11, 99]);
    expect(summary.affectedSiblings).toEqual([
      {
        prKey: prKey(12),
        prNumber: 12,
        repo: 'acme/widgets',
        title: 'PR #12',
        workspaceCwd: '/repo',
        triggeredByPrNumbers: [10, 11],
        sharedFiles: ['src/core.ts', 'src/index.ts'],
        batchStatus: 'failed',
      },
      {
        prKey: prKey(13),
        prNumber: 13,
        repo: 'acme/widgets',
        title: 'PR #13',
        workspaceCwd: '/repo',
        triggeredByPrNumbers: [10, 11],
        sharedFiles: ['src/core.ts', 'src/index.ts'],
      },
    ]);
  });

  it('returns empty cascade when nothing actually merged and reverse-matches open siblings even if merged target lacked collision metadata', () => {
    const group = makeGroup('g', [50, 51], ['src/shared.ts']);
    const pr50 = makeFleetPr(50);
    const pr51 = makeFleetPr(51, { collisionGroup: group, bucket: 'watching' });

    const autoOnly = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(pr50),
          status: 'auto_merged',
          method: 'squash',
        },
      ],
      [pr50, pr51],
    );
    expect(autoOnly).toEqual({ mergedPrNumbers: [], affectedSiblings: [] });

    const mergedWithoutMetadata = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(pr50),
          status: 'merged',
          method: 'squash',
        },
      ],
      [pr50, pr51],
    );
    expect(mergedWithoutMetadata.affectedSiblings).toEqual([
      expect.objectContaining({
        prKey: prKey(51),
        prNumber: 51,
        triggeredByPrNumbers: [50],
        sharedFiles: ['src/shared.ts'],
      }),
    ]);
  });
});
