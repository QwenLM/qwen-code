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
  findMergedCollisionCause,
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
    // No overflow: bare labels without a (+0) suffix.
    expect(formatCollisionSharedFilesPreview(['src/a.ts', 'src/b.ts'])).toBe(
      'a.ts, b.ts',
    );
    expect(formatCollisionSharedFilesPreview(['src/a.ts', 'src/b.ts'], 2)).toBe(
      'a.ts, b.ts',
    );
    // Duplicate basenames keep one extra trailing segment for disambiguation.
    expect(
      formatCollisionSharedFilesPreview([
        'packages/a/index.ts',
        'packages/b/index.ts',
        'packages/c/index.ts',
      ]),
    ).toBe('a/index.ts, b/index.ts, c/index.ts');
    // Backslash and trailing-slash paths normalize before basename extraction.
    expect(
      formatCollisionSharedFilesPreview(['packages\\a.ts/', 'src/b.ts///']),
    ).toBe('a.ts, b.ts');
  });

  it('orders same-size collision groups by total shared-file count even when previews are sliced', () => {
    const groupMore = makeGroup(
      'more',
      [401, 402],
      ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
    );
    const groupFewer = makeGroup(
      'fewer',
      [411, 412],
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
    );
    const moreItem = makeFleetPr(401, { collisionGroup: groupMore });
    const fewerItem = makeFleetPr(411, { collisionGroup: groupFewer });
    const moreInfo = extractBatchMergeCollisionInfo(moreItem)!;
    const fewerInfo = extractBatchMergeCollisionInfo(fewerItem)!;
    expect(moreInfo.sharedFiles).toHaveLength(3);
    expect(fewerInfo.sharedFiles).toHaveLength(3);
    expect(moreInfo.sharedFileCount).toBe(5);
    expect(fewerInfo.sharedFileCount).toBe(4);

    const ordered = annotateAndOrderBatchMergeTargets([moreItem, fewerItem]);
    expect(ordered.map((entry) => entry.item.prNumber)).toEqual([411, 401]);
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

    expect(summary.affectedSiblings).toEqual([
      {
        prKey: prKey(12),
        prNumber: 12,
        repo: 'acme/widgets',
        sharedFiles: ['src/core.ts', 'src/index.ts'],
        sharedFileCount: 2,
      },
      {
        prKey: prKey(13),
        prNumber: 13,
        repo: 'acme/widgets',
        sharedFiles: ['src/core.ts', 'src/index.ts'],
        sharedFileCount: 2,
      },
    ]);
  });

  it('sorts affected siblings numerically regardless of discovery order', () => {
    const group = makeGroup('numeric', [98, 99, 100], ['src/shared.ts']);
    const pr98 = makeFleetPr(98, { collisionGroup: group });
    const pr99 = makeFleetPr(99, { collisionGroup: group });
    const pr100 = makeFleetPr(100, { collisionGroup: group });
    const summary = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(pr98),
          status: 'merged',
          method: 'squash',
        },
      ],
      [pr98, pr100, pr99],
    );
    expect(summary.affectedSiblings.map((s) => s.prNumber)).toEqual([99, 100]);
  });

  it('discovers failed siblings only through the failed-results loop and cause links', () => {
    const groupId = `${prKey(950)},${prKey(951)}`;
    const merged = makeFleetPr(950, {
      collisionGroup: makeGroup('g-merged', [950, 993], ['src/a.ts']),
    });
    const failedByLink = makeFleetPr(951, {
      collisionGroup: makeGroup('g-failed', [950, 951], ['src/b.ts']),
    });
    const failedWithCause = makeFleetPr(952, {
      collisionGroup: makeGroup('g-cause', [950, 952], ['src/c.ts']),
    });
    const mergedTarget: BatchMergeTarget = {
      ...makeTargetFromItem(merged),
      collision: {
        collisionGroupId: groupId,
        collisionSize: 2,
        sharedFiles: ['src/a.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [prKey(993)],
      },
    };
    const summary = findPostMergeAffectedSiblings(
      [
        { target: mergedTarget, status: 'merged', method: 'squash' },
        {
          target: {
            ...makeTargetFromItem(failedByLink),
            collision: {
              collisionGroupId: groupId,
              collisionSize: 2,
              sharedFiles: ['src/b.ts'],
              sharedFileCount: 1,
              siblingPrKeys: [prKey(950)],
            },
          },
          status: 'failed',
          reason: 'PR has merge conflicts',
        },
        {
          target: makeTargetFromItem(failedWithCause),
          status: 'failed',
          reason: 'Merge failed',
          affectedByMergedPrKey: prKey(950),
        },
      ],
      [],
    );
    expect(summary.affectedSiblings).toEqual([
      {
        prKey: prKey(951),
        prNumber: 951,
        repo: 'acme/widgets',
        sharedFiles: ['src/b.ts'],
        sharedFileCount: 1,
      },
      {
        prKey: prKey(952),
        prNumber: 952,
        repo: 'acme/widgets',
        sharedFiles: ['src/c.ts'],
        sharedFileCount: 1,
      },
    ]);
  });

  it('carries the total shared-file count when only a sliced preview is available', () => {
    const merged = makeFleetPr(960, {
      collisionGroup: makeGroup(
        'g-count',
        [960, 961],
        ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      ),
    });
    const failed = makeFleetPr(961, {
      collisionGroup: makeGroup(
        'g-count',
        [960, 961],
        ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      ),
    });
    const summary = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(merged),
          status: 'merged',
          method: 'squash',
        },
        {
          target: {
            ...makeTargetFromItem(failed),
            collision: {
              collisionGroupId: `${prKey(960)},${prKey(961)}`,
              collisionSize: 2,
              sharedFiles: ['a.ts', 'b.ts', 'c.ts'],
              sharedFileCount: 5,
              siblingPrKeys: [prKey(960)],
            },
          },
          status: 'failed',
          reason: 'PR has merge conflicts',
          affectedByMergedPrKey: prKey(960),
        },
      ],
      [],
    );
    expect(summary.affectedSiblings).toEqual([
      {
        prKey: prKey(961),
        prNumber: 961,
        repo: 'acme/widgets',
        sharedFiles: ['a.ts', 'b.ts', 'c.ts'],
        sharedFileCount: 5,
      },
    ]);
    expect(
      formatCollisionSharedFilesPreview(
        summary.affectedSiblings[0]!.sharedFiles,
        summary.affectedSiblings[0]!.sharedFileCount,
      ),
    ).toBe('a.ts, b.ts, c.ts (+2)');
  });

  it('does not use files from a new group that excludes the merged PR', () => {
    const original = makeGroup('before', [31, 32, 33], ['original.ts']);
    const changed = makeGroup('after', [32, 33, 34], ['unrelated.ts']);
    const { affectedSiblings } = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(
            makeFleetPr(31, { collisionGroup: original }),
          ),
          status: 'merged',
        },
        {
          target: makeTargetFromItem(
            makeFleetPr(32, { collisionGroup: original }),
          ),
          status: 'failed',
        },
      ],
      [32, 33, 34].map((n) => makeFleetPr(n, { collisionGroup: changed })),
    );
    expect(
      affectedSiblings.map((sibling) => [
        sibling.prNumber,
        sibling.sharedFiles,
      ]),
    ).toEqual([
      [32, ['original.ts']],
      [33, ['original.ts']],
    ]);
  });

  it('falls back to merged collision files when an open group has no shared files', () => {
    const merged = makeFleetPr(965, {
      collisionGroup: makeGroup(
        'g-empty',
        [965, 966],
        ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      ),
    });
    const sibling = makeFleetPr(966, {
      collisionGroup: makeGroup('g-empty', [965, 966], []),
    });
    const summary = findPostMergeAffectedSiblings(
      [
        {
          target: makeTargetFromItem(merged),
          status: 'merged',
          method: 'squash',
        },
      ],
      [merged, sibling],
    );
    expect(summary.affectedSiblings).toEqual([
      {
        prKey: prKey(966),
        prNumber: 966,
        repo: 'acme/widgets',
        sharedFiles: ['a.ts', 'b.ts', 'c.ts'],
        sharedFileCount: 4,
      },
    ]);
  });

  it('excludes closed-PR failures only by structured failureKind, not reason wording', () => {
    const group = makeGroup('g-closed', [970, 971], ['src/a.ts']);
    const pr970 = makeFleetPr(970, { collisionGroup: group });
    const pr971 = makeFleetPr(971, { collisionGroup: group });
    const mergedResult: BatchMergeItemResult = {
      target: makeTargetFromItem(pr970),
      status: 'merged',
      method: 'squash',
    };
    const structuredClosed = findPostMergeAffectedSiblings(
      [
        mergedResult,
        {
          target: makeTargetFromItem(pr971),
          status: 'failed',
          reason: 'custom wording',
          failureKind: 'pr_closed',
          affectedByMergedPrKey: prKey(970),
        },
      ],
      [pr970, pr971],
    );
    expect(structuredClosed.affectedSiblings).toEqual([]);

    // A reworded reason without the structured marker is still listed.
    const rewordedReason = findPostMergeAffectedSiblings(
      [
        mergedResult,
        {
          target: makeTargetFromItem(pr971),
          status: 'failed',
          reason: 'PR is no longer open (closed)',
          affectedByMergedPrKey: prKey(970),
        },
      ],
      [pr970, pr971],
    );
    expect(rewordedReason.affectedSiblings.map((s) => s.prNumber)).toEqual([
      971,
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
    expect(autoOnly).toEqual({ affectedSiblings: [] });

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
        sharedFiles: ['src/shared.ts'],
        sharedFileCount: 1,
      }),
    ]);
  });

  describe('findMergedCollisionCause', () => {
    const linkedTarget = (prNumber: number): BatchMergeTarget => ({
      ...makeTargetFromItem(makeFleetPr(prNumber)),
      collision: {
        collisionGroupId: `${prKey(980)},${prKey(prNumber)}`,
        collisionSize: 2,
        sharedFiles: ['src/core.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [prKey(980)],
      },
    });
    const mergedSibling = (prNumber: number): BatchMergeTarget => ({
      ...makeTargetFromItem(makeFleetPr(prNumber)),
      collision: {
        collisionGroupId: `${prKey(980)},${prKey(981)}`,
        collisionSize: 2,
        sharedFiles: ['src/core.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [prKey(981)],
      },
    });

    it('returns undefined when no sibling merged or when prose carries only a bare 409 token', () => {
      const target = linkedTarget(981);
      expect(
        findMergedCollisionCause(target, [], 'merge conflict'),
      ).toBeUndefined();
      expect(
        findMergedCollisionCause(
          target,
          [mergedSibling(980)],
          'gh: Could not resolve to a PullRequest with the number of 409. (HTTP 404)',
        ),
      ).toBeUndefined();
      expect(
        findMergedCollisionCause(
          target,
          [mergedSibling(980)],
          'Merge failed: 409',
        ),
      ).toBeUndefined();
      expect(
        findMergedCollisionCause(
          target,
          [mergedSibling(980)],
          "gh: Repository with the name 'acme/dirty-ptr' is not accessible",
        ),
      ).toBeUndefined();
    });

    it('attributes the latest merged linked sibling when multiple siblings merged', () => {
      const target = linkedTarget(981);
      expect(
        findMergedCollisionCause(
          target,
          [
            mergedSibling(980),
            { ...mergedSibling(980), prKey: prKey(979), prNumber: 979 },
          ],
          'Pull Request has merge conflicts',
        ),
      ).toBe(prKey(979));
    });

    it('links a target without collision metadata to a merged sibling list', () => {
      const bareTarget = makeTargetFromItem(makeFleetPr(981));
      const mergedWithSiblings: BatchMergeTarget = {
        ...makeTargetFromItem(makeFleetPr(980)),
        collision: {
          collisionGroupId: `${prKey(980)},${prKey(981)}`,
          collisionSize: 2,
          sharedFiles: ['src/core.ts'],
          sharedFileCount: 1,
          siblingPrKeys: [prKey(981)],
        },
      };
      expect(
        findMergedCollisionCause(
          bareTarget,
          [mergedWithSiblings],
          'Pull Request has merge conflicts',
        ),
      ).toBe(prKey(980));

      const targetWithSiblings = linkedTarget(981);
      const bareMerged = makeTargetFromItem(makeFleetPr(980));
      expect(
        findMergedCollisionCause(
          targetWithSiblings,
          [bareMerged],
          'Pull Request has merge conflicts',
        ),
      ).toBe(prKey(980));
    });
  });
});
