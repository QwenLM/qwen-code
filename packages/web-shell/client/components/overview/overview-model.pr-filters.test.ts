// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../../i18n';
import {
  countOverviewPrSubFilters,
  deriveSessionCards,
  deriveSessionPrSummary,
  hasAnyOpenPr,
  matchesOverviewFilter,
  matchesOverviewFilters,
  matchesOverviewPrSubFilter,
  PR_SUB_FILTERS,
  type OverviewPrSubFilter,
  type SessionCard,
} from './overview-model';
import { formatPrSummaryLabel } from './OverviewProgressBadges';

function makePr(
  number: number,
  extra: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
    ...extra,
  };
}

function makeCard(
  id: string,
  prs: DaemonSessionPrInfo[] | undefined,
  extra: Partial<DaemonSessionSummary> = {},
): SessionCard {
  return deriveSessionCards(
    [
      {
        sessionId: id,
        workspaceCwd: '/ws-a',
        updatedAt: '2026-12-22T10:00:00.000Z',
        ...(prs ? { prs } : {}),
        ...extra,
      },
    ],
    undefined,
  )[0]!;
}

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const OBS_TIME = '2026-12-22T09:50:00.000Z';

describe('overview-model failingVerification & PR sub-filters', () => {
  it('ranks failingVerification between failingCi and changesRequested and marks needsAction', () => {
    const failingCiWins = deriveSessionPrSummary('s-ci', [
      makePr(101, {
        activity: {
          observedAt: OBS_TIME,
          headSha: HEAD_SHA,
          checks: 'failing',
          failingChecks: ['unit'],
          verification: {
            status: 'failed',
            headSha: HEAD_SHA,
            updatedAt: OBS_TIME,
          },
          reviewDecision: 'changes_requested',
        },
      }),
    ]);
    expect(failingCiWins.prSummary?.kind).toBe('failingCi');
    expect(failingCiWins.hasPrNeedsAction).toBe(true);

    const verifyBeatsChanges = deriveSessionPrSummary('s-verify', [
      makePr(102, {
        activity: {
          observedAt: OBS_TIME,
          headSha: HEAD_SHA,
          checks: 'passing',
          verification: {
            status: 'failed',
            headSha: HEAD_SHA,
            updatedAt: OBS_TIME,
          },
          reviewDecision: 'changes_requested',
        },
      }),
    ]);
    expect(verifyBeatsChanges.prSummary).toMatchObject({
      kind: 'failingVerification',
      prNumber: 102,
      needsAction: true,
      mergedPendingCleanup: false,
    });
    expect(verifyBeatsChanges.hasPrNeedsAction).toBe(true);

    // Verification failure on a stale headSha must not trigger failingVerification.
    const staleVerify = deriveSessionPrSummary('s-stale', [
      makePr(103, {
        activity: {
          observedAt: OBS_TIME,
          commentsObservedAt: OBS_TIME,
          headSha: HEAD_SHA,
          checks: 'passing',
          mergeStateStatus: 'clean',
          unresolvedReviewThreads: 0,
          verification: {
            status: 'failed',
            headSha: '1111111222222233333333444444445555555566',
            updatedAt: OBS_TIME,
          },
        },
      }),
    ]);
    expect(staleVerify.prSummary?.kind).toBe('mergeReady');
    expect(staleVerify.hasPrNeedsAction).toBe(false);

    // Labels exist in all locales via formatPrSummaryLabel.
    const tEn = getTranslator('en');
    const tZh = getTranslator('zh-CN');
    expect(formatPrSummaryLabel(verifyBeatsChanges.prSummary!, tEn)).toBe(
      'Verification failed',
    );
    expect(formatPrSummaryLabel(verifyBeatsChanges.prSummary!, tZh)).toBe(
      '验证失败',
    );
  });

  it('matches all active signals on a multi-signal PR card, not only primary prSummary.kind', () => {
    const multiBlocker = makeCard('s-multi', [
      makePr(201, {
        activity: {
          observedAt: OBS_TIME,
          headSha: HEAD_SHA,
          mergeable: 'conflicting',
          checks: 'failing',
          verification: {
            status: 'failed',
            headSha: HEAD_SHA,
            updatedAt: OBS_TIME,
          },
          unresolvedReviewThreads: 2,
        },
      }),
    ]);

    expect(multiBlocker.prSummary?.kind).toBe('conflict');
    expect(matchesOverviewFilter(multiBlocker, 'prAttention')).toBe(true);
    expect(matchesOverviewPrSubFilter(multiBlocker, 'conflict')).toBe(true);
    expect(matchesOverviewPrSubFilter(multiBlocker, 'failingCi')).toBe(true);
    expect(
      matchesOverviewPrSubFilter(multiBlocker, 'failingVerification'),
    ).toBe(true);
    expect(matchesOverviewPrSubFilter(multiBlocker, 'review')).toBe(true);
    expect(matchesOverviewPrSubFilter(multiBlocker, 'mergeReady')).toBe(false);
  });

  it.each<{
    label: string;
    card: SessionCard;
    expected: Record<OverviewPrSubFilter, boolean>;
  }>([
    {
      label: 'changesRequested matches review only',
      card: makeCard('s-cr', [
        makePr(301, {
          activity: {
            observedAt: OBS_TIME,
            headSha: HEAD_SHA,
            reviewDecision: 'changes_requested',
          },
        }),
      ]),
      expected: {
        all: true,
        conflict: false,
        failingCi: false,
        failingVerification: false,
        review: true,
        mergeReady: false,
      },
    },
    {
      label:
        'clean + failingVerification is blocked and excluded from mergeReady',
      card: makeCard('s-clean-fail-verify', [
        makePr(302, {
          activity: {
            observedAt: OBS_TIME,
            commentsObservedAt: OBS_TIME,
            headSha: HEAD_SHA,
            checks: 'passing',
            mergeStateStatus: 'clean',
            unresolvedReviewThreads: 0,
            verification: {
              status: 'failed',
              headSha: HEAD_SHA,
              updatedAt: OBS_TIME,
            },
          },
        }),
      ]),
      expected: {
        all: true,
        conflict: false,
        failingCi: false,
        failingVerification: true,
        review: false,
        mergeReady: false,
      },
    },
    {
      label: 'clean without blockers matches mergeReady only',
      card: makeCard('s-ready', [
        makePr(303, {
          activity: {
            observedAt: OBS_TIME,
            commentsObservedAt: OBS_TIME,
            headSha: HEAD_SHA,
            checks: 'passing',
            mergeStateStatus: 'clean',
            unresolvedReviewThreads: 0,
          },
        }),
      ]),
      expected: {
        all: true,
        conflict: false,
        failingCi: false,
        failingVerification: false,
        review: false,
        mergeReady: true,
      },
    },
    {
      label: 'merged PR does not match any open PR sub-filter',
      card: makeCard('s-merged', [makePr(304, { state: 'merged' })]),
      expected: {
        all: true,
        conflict: false,
        failingCi: false,
        failingVerification: false,
        review: false,
        mergeReady: false,
      },
    },
  ])('$label', ({ card, expected }) => {
    for (const sub of PR_SUB_FILTERS) {
      expect(matchesOverviewPrSubFilter(card, sub)).toBe(expected[sub]);
    }
  });

  it('keeps counts aligned with matchesOverviewFilters including mergeReady under prAttention', () => {
    const cards = [
      makeCard('c-conflict-ci', [
        makePr(401, {
          activity: {
            observedAt: OBS_TIME,
            headSha: HEAD_SHA,
            mergeable: 'conflicting',
            checks: 'failing',
          },
        }),
      ]),
      makeCard('c-verify', [
        makePr(402, {
          activity: {
            observedAt: OBS_TIME,
            headSha: HEAD_SHA,
            verification: {
              status: 'failed',
              headSha: HEAD_SHA,
              updatedAt: OBS_TIME,
            },
          },
        }),
      ]),
      makeCard('c-ready', [
        makePr(403, {
          activity: {
            observedAt: OBS_TIME,
            commentsObservedAt: OBS_TIME,
            headSha: HEAD_SHA,
            checks: 'passing',
            mergeStateStatus: 'clean',
            unresolvedReviewThreads: 0,
          },
        }),
      ]),
      makeCard('c-no-pr', undefined),
    ];

    expect(cards.filter(hasAnyOpenPr).map((c) => c.sessionId)).toEqual([
      'c-conflict-ci',
      'c-verify',
      'c-ready',
    ]);

    const prAttentionCounts = countOverviewPrSubFilters(cards, 'prAttention');
    expect(prAttentionCounts).toEqual({
      all: 2,
      conflict: 1,
      failingCi: 1,
      failingVerification: 1,
      review: 0,
      mergeReady: 1,
    });
    for (const sub of PR_SUB_FILTERS) {
      const matched = cards.filter((card) =>
        matchesOverviewFilters(card, 'prAttention', sub),
      );
      expect(matched.length).toBe(prAttentionCounts[sub]);
    }
  });
});
