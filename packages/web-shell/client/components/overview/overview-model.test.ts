// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import {
  buildOverviewDisplayRows,
  countOverviewFilters,
  deriveSessionCards,
  deriveSessionPrSummary,
  getSessionIdentity,
  getStackMemberLabel,
  isCancellableCard,
  isSessionLive,
  isStackBlockingCard,
  matchesOverviewFilter,
  readGroupByParentPreference,
  readOverviewGroupingPreference,
  STATUS_FILTERS,
  writeGroupByParentPreference,
  writeOverviewGroupingPreference,
} from './overview-model';

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-a',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...extra,
  };
}

function makeStatus(
  id: string,
  extra: Partial<DaemonStatusReportSession> = {},
): DaemonStatusReportSession {
  return {
    sessionId: id,
    workspaceCwd: '/ws-a',
    createdAt: '2026-12-14T09:00:00.000Z',
    clientCount: 0,
    subscriberCount: 0,
    attachCount: 0,
    pendingPromptCount: 0,
    pendingPermissionCount: 0,
    hasActivePrompt: false,
    lastEventId: 0,
    eventRingCount: 0,
    eventRingBytes: 0,
    eventRingEvictedEvents: 0,
    eventRingEvictedBytes: 0,
    availableCommandsSnapshotBytes: 0,
    ...extra,
  };
}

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

describe('overview-model status & priority derivation', () => {
  it('ranks needsApproval -> askUserQuestion -> error -> running -> idle and preserves background flag', () => {
    const sessions: DaemonSessionSummary[] = [
      makeSession('s-idle', {
        displayName: 'Idle',
        updatedAt: '2026-12-14T12:00:00.000Z',
      }),
      makeSession('s-bg-idle', {
        displayName: 'Background idle',
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
        updatedAt: '2026-12-14T11:00:00.000Z',
      }),
      makeSession('s-run', {
        displayName: 'Running',
        hasActivePrompt: true,
        pendingPromptCount: 3,
      }),
      makeSession('s-err', {
        displayName: 'Errored',
        hasTurnError: true,
      }),
      makeSession('s-question', {
        displayName: 'Question',
        isWaitingForUserQuestion: true,
      }),
      makeSession('s-approval', {
        displayName: 'Approval',
        isWaitingForPermission: true,
      }),
    ];

    const cards = deriveSessionCards(sessions, undefined);
    expect(cards.map((c) => [c.sessionId, c.status])).toEqual([
      ['s-approval', 'needsApproval'],
      ['s-question', 'askUserQuestion'],
      ['s-err', 'error'],
      ['s-run', 'running'],
      ['s-idle', 'idle'],
      ['s-bg-idle', 'idle'],
    ]);

    const bgCard = cards.find((c) => c.sessionId === 's-bg-idle')!;
    expect(bgCard.hasRunningBackgroundTasks).toBe(true);
    expect(bgCard.isLive).toBe(true);

    const runningCard = cards.find((c) => c.sessionId === 's-run')!;
    expect(runningCard.pendingPromptCount).toBe(3);
    expect(isCancellableCard(runningCard)).toBe(true);

    const errorCard = cards.find((c) => c.sessionId === 's-err')!;
    expect(isCancellableCard(errorCard)).toBe(false);
  });

  it('lets a fresh status report upgrade a stale persisted hasActivePrompt:false', () => {
    // The persisted catalog projection pins an explicit `false`, so a nullish
    // fallback would strand the card at idle and disable Stop mid-turn.
    const stale = makeSession('stale-running', {
      displayName: 'Stale running',
      hasActivePrompt: false,
      clientCount: 0,
    });
    const [card] = deriveSessionCards([stale], undefined, [
      makeStatus('stale-running', { hasActivePrompt: true }),
    ]);
    expect(card!.hasActivePrompt).toBe(true);
    expect(card!.status).toBe('running');
    expect(isCancellableCard(card!)).toBe(true);

    // Both sources false stays idle; a catalog-only true still runs.
    const [quiet] = deriveSessionCards([stale], undefined, [
      makeStatus('stale-running', { hasActivePrompt: false }),
    ]);
    expect(quiet!.status).toBe('idle');
    const [catalogRunning] = deriveSessionCards(
      [{ ...stale, hasActivePrompt: true }],
      undefined,
      [makeStatus('stale-running', { hasActivePrompt: false })],
    );
    expect(catalogRunning!.status).toBe('running');
  });

  it('falls back to statusSession pendingPromptCount and detects live detached sessions', () => {
    const detachedLive = makeSession('detached', {
      clientCount: 0,
      activeWorkState: 'idle',
    });
    const coldDisk = makeSession('cold', {
      clientCount: 0,
    });
    const statusBacked = makeSession('status-backed', {
      clientCount: 0,
    });

    expect(isSessionLive(detachedLive)).toBe(true);
    expect(isSessionLive(coldDisk)).toBe(false);
    expect(
      isSessionLive(
        statusBacked,
        makeStatus('status-backed', { pendingPromptCount: 2 }),
      ),
    ).toBe(true);

    const cards = deriveSessionCards(
      [detachedLive, coldDisk, statusBacked],
      undefined,
      [makeStatus('status-backed', { pendingPromptCount: 2 })],
    );
    expect(cards.find((c) => c.sessionId === 'status-backed')).toMatchObject({
      pendingPromptCount: 2,
      hasActivePrompt: false,
    });
    expect(cards.find((c) => c.sessionId === 'cold')).toMatchObject({
      isLive: false,
      hasActivePrompt: undefined,
    });
    expect(cards.find((c) => c.sessionId === 'detached')?.isLive).toBe(true);
  });
});

describe('overview-model PR summary & filters', () => {
  it('prioritizes conflict > failingCi > changesRequested > unresolvedThreads > behind > mergeBlocked > mergeReady > pendingCi', () => {
    const conflict = deriveSessionPrSummary('s1', [
      makePr(10, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          checks: 'failing',
          failingChecksTotal: 2,
          mergeable: 'conflicting',
          reviewDecision: 'changes_requested',
        },
      }),
    ]);
    expect(conflict.hasPrNeedsAction).toBe(true);
    expect(conflict.prSummary?.kind).toBe('conflict');

    const failingCi = deriveSessionPrSummary('s2', [
      makePr(11, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          checks: 'failing',
          failingChecksTotal: 3,
          reviewDecision: 'changes_requested',
        },
      }),
    ]);
    expect(failingCi.hasPrNeedsAction).toBe(true);
    expect(failingCi.prSummary).toMatchObject({
      kind: 'failingCi',
      count: 3,
    });

    const changesRequested = deriveSessionPrSummary('s3', [
      makePr(12, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          reviewDecision: 'changes_requested',
          unresolvedReviewThreads: 2,
        },
      }),
    ]);
    expect(changesRequested.hasPrNeedsAction).toBe(true);
    expect(changesRequested.prSummary?.kind).toBe('changesRequested');

    const unresolved = deriveSessionPrSummary('s4', [
      makePr(13, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          unresolvedReviewThreads: 4,
          mergeStateStatus: 'behind',
        },
      }),
    ]);
    expect(unresolved.hasPrNeedsAction).toBe(true);
    expect(unresolved.prSummary).toMatchObject({
      kind: 'unresolvedThreads',
      count: 4,
    });

    const behind = deriveSessionPrSummary('s5', [
      makePr(14, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          mergeStateStatus: 'behind',
        },
      }),
    ]);
    expect(behind.hasPrNeedsAction).toBe(true);
    expect(behind.prSummary?.kind).toBe('behind');

    const ready = deriveSessionPrSummary('s6', [
      makePr(15, {
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          commentsObservedAt: '2026-12-14T10:00:00Z',
          mergeStateStatus: 'clean',
          unresolvedReviewThreads: 0,
        },
      }),
    ]);
    expect(ready.hasPrNeedsAction).toBe(false);
    expect(ready.prSummary?.kind).toBe('mergeReady');
  });

  it('classifies merged-only sessions as prMerged without false-matching sessions with a follow-up open PR', () => {
    const mergedOnly = deriveSessionPrSummary('s-merged', [
      makePr(20, { state: 'closed' }),
      makePr(21, { state: 'merged' }),
    ]);
    expect(mergedOnly.hasPrMergedPendingCleanup).toBe(true);
    expect(mergedOnly.hasPrNeedsAction).toBe(false);
    expect(mergedOnly.prSummary).toMatchObject({
      kind: 'merged',
      prNumber: 21,
      mergedPendingCleanup: true,
    });

    const mergedWithOpenFollowup = deriveSessionPrSummary('s-followup', [
      makePr(21, { state: 'merged' }),
      makePr(22, {
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00Z',
          checks: 'failing',
        },
      }),
    ]);
    expect(mergedWithOpenFollowup.hasPrMergedPendingCleanup).toBe(false);
    expect(mergedWithOpenFollowup.hasPrNeedsAction).toBe(true);
    expect(mergedWithOpenFollowup.prSummary?.kind).toBe('failingCi');
  });

  it('matches all triage filter chips accurately', () => {
    const cards = deriveSessionCards(
      [
        makeSession('err', { hasTurnError: true }),
        makeSession('bg', { hasRunningBackgroundTasks: true }),
        makeSession('pr-bad', {
          prs: [
            makePr(30, {
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                checks: 'failing',
              },
            }),
          ],
        }),
        makeSession('pr-done', {
          prs: [makePr(31, { state: 'merged' })],
        }),
        makeSession('plain-idle'),
      ],
      undefined,
    );

    const byFilter = (filter: Parameters<typeof matchesOverviewFilter>[1]) =>
      cards
        .filter((c) => matchesOverviewFilter(c, filter))
        .map((c) => c.sessionId);

    expect(byFilter('attention')).toEqual(['err']);
    expect(byFilter('error')).toEqual(['err']);
    expect(byFilter('background')).toEqual(['bg']);
    expect(byFilter('prAttention')).toEqual(['pr-bad']);
    expect(byFilter('prMerged')).toEqual(['pr-done']);
    expect(byFilter('idle')).toEqual(['bg', 'pr-bad', 'pr-done', 'plain-idle']);

    const counts = countOverviewFilters(cards);
    for (const filter of STATUS_FILTERS) {
      expect(counts[filter]).toBe(byFilter(filter).length);
    }
  });
});

describe('overview-model parent/child grouping', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('folds children under same-workspace parent, aggregates child anomalies, promotes urgent groups, and isolates workspaces', () => {
    const cards = deriveSessionCards(
      [
        makeSession('quiet-root', {
          workspaceCwd: '/ws-a',
          updatedAt: '2026-12-14T12:00:00Z',
        }),
        makeSession('parent-1', {
          workspaceCwd: '/ws-a',
          updatedAt: '2026-12-14T09:00:00Z',
        }),
        makeSession('child-err', {
          workspaceCwd: '/ws-a',
          parentSessionId: 'parent-1',
          hasTurnError: true,
          updatedAt: '2026-12-14T09:05:00Z',
        }),
        makeSession('child-run', {
          workspaceCwd: '/ws-a',
          parentSessionId: 'parent-1',
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
          prs: [
            makePr(99, {
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                reviewDecision: 'changes_requested',
              },
            }),
          ],
          updatedAt: '2026-12-14T09:10:00Z',
        }),
        // Same parentSessionId in a DIFFERENT workspace must NOT group under /ws-a's parent-1.
        makeSession('other-ws-child', {
          workspaceCwd: '/ws-b',
          parentSessionId: 'parent-1',
          updatedAt: '2026-12-14T08:00:00Z',
        }),
      ],
      undefined,
    );

    const collapsed = buildOverviewDisplayRows(cards, {
      groupByParent: true,
      expandedParentIds: new Set(),
    });

    // parent-1 floats ahead of quiet-root because its child errored.
    expect(collapsed.map((r) => r.card.sessionId)).toEqual([
      'parent-1',
      'quiet-root',
      'other-ws-child',
    ]);
    expect(collapsed[0]!.isGroupParent).toBe(true);
    expect(collapsed[0]!.isExpanded).toBe(false);
    expect(collapsed[0]!.childAggregate).toEqual({
      total: 2,
      attention: 0,
      error: 1,
      running: 1,
      background: 1,
      prAttention: 1,
      queued: 0,
      merged: 0,
      mergeReady: 0,
      blocked: 2,
      downstreamAffected: 0,
    });
    expect(collapsed[2]!.isOrphanChild).toBe(true);

    const parentIdentity = getSessionIdentity(collapsed[0]!.card);
    const expanded = buildOverviewDisplayRows(cards, {
      groupByParent: true,
      expandedParentIds: new Set([parentIdentity]),
    });
    expect(expanded.map((r) => [r.card.sessionId, r.depth])).toEqual([
      ['parent-1', 0],
      ['child-err', 1],
      ['child-run', 1],
      ['quiet-root', 0],
      ['other-ws-child', 0],
    ]);

    // Time sorting keeps expanded children directly beneath their parent.
    const sortedAsc = buildOverviewDisplayRows(cards, {
      groupByParent: true,
      expandedParentIds: new Set([parentIdentity]),
      sortByTime: 'asc',
    });
    expect(sortedAsc.map((r) => [r.card.sessionId, r.depth])).toEqual([
      ['other-ws-child', 0],
      ['parent-1', 0],
      ['child-err', 1],
      ['child-run', 1],
      ['quiet-root', 0],
    ]);
  });

  it('guards against cyclic parent chains and persists group preference', () => {
    const cyclic = deriveSessionCards(
      [
        makeSession('a', { parentSessionId: 'b' }),
        makeSession('b', { parentSessionId: 'a' }),
      ],
      undefined,
    );
    const rows = buildOverviewDisplayRows(cyclic, {
      groupByParent: true,
      expandedParentIds: new Set(cyclic.map(getSessionIdentity)),
    });
    expect(rows.map((r) => r.card.sessionId).sort()).toEqual(['a', 'b']);

    expect(readGroupByParentPreference()).toBe(false);
    writeGroupByParentPreference(true);
    expect(readGroupByParentPreference()).toBe(true);
    writeGroupByParentPreference(false);
    expect(readGroupByParentPreference()).toBe(false);
  });

  it('sorts flat display rows deterministically by updatedAt without mutating input cards', () => {
    const cards = deriveSessionCards(
      [
        makeSession('missing-a', {
          updatedAt: undefined,
          createdAt: undefined,
          hasTurnError: true,
        }),
        makeSession('missing-b', {
          updatedAt: undefined,
          createdAt: undefined,
        }),
        makeSession('oldest', {
          updatedAt: '2026-12-14T08:00:00.000Z',
        }),
        makeSession('tied-urgent', {
          updatedAt: '2026-12-14T10:00:00.000Z',
          isWaitingForPermission: true,
        }),
        makeSession('tied-idle', {
          updatedAt: '2026-12-14T10:00:00.000Z',
        }),
        makeSession('newest', {
          updatedAt: '2026-12-14T12:00:00.000Z',
        }),
      ],
      undefined,
    );
    const originalOrder = cards.map((card) => card.sessionId);

    const defaultFlat = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(defaultFlat.map((row) => row.card.sessionId)).toEqual(originalOrder);

    const ascFlat = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      expandedParentIds: new Set(),
      sortByTime: 'asc',
    });
    expect(ascFlat.map((row) => row.card.sessionId)).toEqual([
      'missing-a',
      'missing-b',
      'oldest',
      'tied-urgent',
      'tied-idle',
      'newest',
    ]);

    const descFlat = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      expandedParentIds: new Set(),
      sortByTime: 'desc',
    });
    expect(descFlat.map((row) => row.card.sessionId)).toEqual([
      'newest',
      'tied-urgent',
      'tied-idle',
      'oldest',
      'missing-a',
      'missing-b',
    ]);

    // Caller's input array remains untouched.
    expect(cards.map((card) => card.sessionId)).toEqual(originalOrder);
  });
});

describe('overview-model stack derivation', () => {
  it.each(['parent', 'child'])(
    'omits PR edges when the %s ID also belongs to another workspace',
    (id) => {
      const upstream = makePr(3, { source: 'create' });
      const parent = makeSession('parent', { prs: [upstream] });
      const child = makeSession('child', {
        prs: [
          makePr(2, {
            source: 'create',
            dependsOnPrs: [{ number: 3, url: upstream.url }],
          }),
        ],
      });
      const unrelated = makeSession(id, {
        workspaceCwd: '/ws-b',
        hasTurnError: true,
      });
      const local = deriveSessionCards([child, parent], undefined);
      expect(
        local.find((c) => c.sessionId === 'child')?.stack?.stackChain,
      ).toEqual(['parent', 'child']);
      for (const rows of [
        [child, parent, unrelated],
        [unrelated, parent, child],
      ]) {
        const cards = deriveSessionCards(rows, undefined);
        expect(cards).toHaveLength(3);
        for (const card of cards) {
          expect(card.stack).toBeUndefined();
          expect(card.stackImpact).toBeUndefined();
        }
      }
    },
  );

  it('excludes ambiguous owners and non-delivery branch evidence without dropping cards', () => {
    const cards = deriveSessionCards(
      [
        makeSession('base', {
          prs: [makePr(1, { headRefName: 'feature', role: 'fix' })],
        }),
        makeSession('review', {
          prs: [makePr(2, { baseRefName: 'feature', role: 'review' })],
        }),
        makeSession('verify', {
          prs: [makePr(3, { headRefName: 'verified', role: 'verify' })],
        }),
        makeSession('child', { prs: [makePr(4, { baseRefName: 'verified' })] }),
        makeSession('same', { workspaceCwd: '/ws-b' }),
        makeSession('same', { dependsOnSessionIds: ['base'] }),
        makeSession('fix', {
          prs: [makePr(5, { baseRefName: 'feature', role: 'fix' })],
        }),
      ],
      undefined,
    );
    expect(cards).toHaveLength(7);
    expect(
      cards
        .filter((card) => card.stack)
        .map((card) => card.sessionId)
        .sort(),
    ).toEqual(['base', 'fix']);
  });

  it('attaches stack order and membership derived from stacked PR bases', () => {
    const cards = deriveSessionCards(
      [
        makeSession('base', {
          prs: [
            makePr(701, {
              headRefName: 'feat/base',
              baseRefName: 'main',
            }),
          ],
        }),
        makeSession('middle', {
          prs: [
            makePr(702, {
              headRefName: 'feat/middle',
              baseRefName: 'feat/base',
            }),
          ],
        }),
        makeSession('top', {
          prs: [
            makePr(703, {
              headRefName: 'feat/top',
              baseRefName: 'feat/middle',
            }),
          ],
        }),
        makeSession('solo'),
      ],
      undefined,
    );

    const byId = new Map(cards.map((card) => [card.sessionId, card]));
    expect(byId.get('base')?.stack).toMatchObject({
      stackPosition: 1,
      stackSize: 3,
      stackChain: ['base', 'middle', 'top'],
      upstreamSessionIds: [],
      downstreamSessionIds: ['middle'],
    });
    expect(byId.get('middle')?.stack).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
      upstreamSessionIds: ['base'],
      downstreamSessionIds: ['top'],
    });
    expect(byId.get('top')?.stack).toMatchObject({
      stackPosition: 3,
      stackSize: 3,
      upstreamSessionIds: ['middle'],
      downstreamSessionIds: [],
    });
    expect(byId.get('solo')?.stack).toBeUndefined();
  });

  it('attaches stacks derived from worktree bases and explicit dependencies', () => {
    const cards = deriveSessionCards(
      [
        makeSession('wt-parent', {
          worktree: {
            slug: 'wt-parent',
            path: '/tmp/wt-parent',
            branch: 'feat/wt-parent',
          },
        }),
        makeSession('wt-child', {
          worktree: {
            slug: 'wt-child',
            path: '/tmp/wt-child',
            branch: 'feat/wt-child',
            baseBranch: 'feat/wt-parent',
          },
        }),
        makeSession('dep-parent'),
        makeSession('dep-child', { dependsOnSessionIds: ['dep-parent'] }),
      ],
      undefined,
    );

    const byId = new Map(cards.map((card) => [card.sessionId, card]));
    expect(byId.get('wt-child')?.stack).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['wt-parent'],
    });
    expect(byId.get('dep-child')?.stack).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['dep-parent'],
    });
  });
});

describe('overview-model stack grouping', () => {
  it('folds a stack under its bottom member with a stack-wide aggregate and chain order', () => {
    const cards = deriveSessionCards(
      [
        makeSession('solo', {
          displayName: 'Solo',
          updatedAt: '2026-12-14T12:00:00Z',
        }),
        makeSession('a2', {
          hasTurnError: true,
          updatedAt: '2026-12-14T10:05:00Z',
          prs: [
            makePr(802, {
              headRefName: 'feat/a2',
              baseRefName: 'feat/a1',
            }),
          ],
        }),
        makeSession('a1', {
          updatedAt: '2026-12-14T10:00:00Z',
          prs: [
            makePr(801, {
              headRefName: 'feat/a1',
              baseRefName: 'main',
            }),
          ],
        }),
        makeSession('a3', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:10:00Z',
          prs: [
            makePr(803, {
              headRefName: 'feat/a3',
              baseRefName: 'feat/a2',
            }),
          ],
        }),
      ],
      undefined,
    );

    const collapsed = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      groupByStack: true,
      expandedParentIds: new Set(),
    });
    expect(collapsed.map((row) => row.card.sessionId)).toEqual(['a1', 'solo']);
    expect(collapsed[0]).toMatchObject({
      isGroupParent: true,
      groupKind: 'stack',
      depth: 0,
      isExpanded: false,
      childAggregate: {
        total: 3,
        attention: 0,
        error: 1,
        running: 1,
        background: 0,
        prAttention: 0,
        downstreamAffected: 1,
      },
    });
    expect(collapsed[0]!.groupMembers?.map((card) => card.sessionId)).toEqual([
      'a1',
      'a2',
      'a3',
    ]);

    const expanded = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      groupByStack: true,
      expandedParentIds: new Set([getSessionIdentity(collapsed[0]!.card)]),
    });
    expect(expanded.map((row) => [row.card.sessionId, row.depth])).toEqual([
      ['a1', 0],
      ['a2', 1],
      ['a3', 1],
      ['solo', 0],
    ]);

    // Filtering away the bottom member re-roots the group at the first visible
    // member, while a single visible member stays an ungrouped row.
    const partial = buildOverviewDisplayRows(
      cards.filter((card) => card.sessionId !== 'a1'),
      {
        groupByParent: false,
        groupByStack: true,
        expandedParentIds: new Set(),
      },
    );
    expect(partial[0]!.card.sessionId).toBe('a2');
    expect(partial[0]!.isGroupParent).toBe(true);
    expect(partial[0]!.childAggregate?.total).toBe(2);

    const single = buildOverviewDisplayRows(
      cards.filter((card) => card.sessionId === 'a2'),
      {
        groupByParent: false,
        groupByStack: true,
        expandedParentIds: new Set(),
      },
    );
    expect(single[0]).toMatchObject({
      card: { sessionId: 'a2' },
      isGroupParent: false,
    });
    expect(single[0]!.groupKind).toBeUndefined();
  });

  it('aggregates merge progress, queued prompts, and deduplicated blockers for stack and parent groups', () => {
    const mergedPr = makePr(901, {
      state: 'merged',
      headRefName: 'feat/a1',
      baseRefName: 'main',
    });
    const readyPr = makePr(902, {
      headRefName: 'feat/a2',
      baseRefName: 'feat/a1',
      activity: {
        observedAt: '2026-12-14T10:00:00Z',
        commentsObservedAt: '2026-12-14T10:00:00Z',
        mergeStateStatus: 'clean',
        unresolvedReviewThreads: 0,
      },
    });
    const failingPr = makePr(903, {
      headRefName: 'feat/a3',
      baseRefName: 'feat/a2',
      activity: {
        observedAt: '2026-12-14T10:00:00Z',
        checks: 'failing',
        failingChecksTotal: 1,
      },
    });
    const stackCards = deriveSessionCards(
      [
        makeSession('a1', { prs: [mergedPr] }),
        makeSession('a2', { prs: [readyPr] }),
        makeSession('a3', { prs: [failingPr], pendingPromptCount: 2 }),
      ],
      undefined,
    );
    const stackRows = buildOverviewDisplayRows(stackCards, {
      groupByParent: false,
      groupByStack: true,
      expandedParentIds: new Set(),
    });
    expect(stackRows[0]!.childAggregate).toEqual({
      total: 3,
      attention: 0,
      error: 0,
      running: 0,
      background: 0,
      prAttention: 1,
      queued: 2,
      merged: 1,
      mergeReady: 1,
      blocked: 1,
      downstreamAffected: 0,
    });

    const parentCards = deriveSessionCards(
      [
        makeSession('parent'),
        makeSession('child-wait', {
          parentSessionId: 'parent',
          isWaitingForPermission: true,
        }),
        makeSession('child-blocked', {
          parentSessionId: 'parent',
          hasTurnError: true,
          prs: [
            makePr(904, {
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                checks: 'failing',
              },
            }),
          ],
        }),
      ],
      undefined,
    );
    const parentRows = buildOverviewDisplayRows(parentCards, {
      groupByParent: true,
      expandedParentIds: new Set(),
    });
    // child-blocked is both an error and a PR alert, but counts once as blocked.
    expect(parentRows[0]!.childAggregate).toMatchObject({
      total: 2,
      attention: 1,
      error: 1,
      prAttention: 1,
      blocked: 2,
      downstreamAffected: 0,
    });
  });

  it('derives upstream wait counts, downstream impact, and treats merged members as unblocked', () => {
    const cards = deriveSessionCards(
      [
        makeSession('base', {
          prs: [
            makePr(1001, {
              headRefName: 'f1',
              baseRefName: 'main',
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                checks: 'failing',
              },
            }),
          ],
        }),
        makeSession('mid', {
          prs: [makePr(1002, { headRefName: 'f2', baseRefName: 'f1' })],
        }),
        makeSession('top', {
          hasTurnError: true,
          prs: [makePr(1003, { headRefName: 'f3', baseRefName: 'f2' })],
        }),
        makeSession('tip', {
          prs: [makePr(1004, { headRefName: 'f4', baseRefName: 'f3' })],
        }),
      ],
      undefined,
    );
    const byId = new Map(cards.map((card) => [card.sessionId, card]));
    expect(isStackBlockingCard(byId.get('base')!)).toBe(true);
    expect(byId.get('base')?.stackImpact).toEqual({
      blockedUpstreamCount: 0,
      downstreamCount: 3,
    });
    expect(byId.get('mid')?.stackImpact).toEqual({
      blockedUpstreamCount: 1,
      downstreamCount: 2,
    });
    expect(byId.get('top')?.stackImpact).toEqual({
      blockedUpstreamCount: 1,
      downstreamCount: 1,
    });
    expect(byId.get('tip')?.stackImpact).toEqual({
      blockedUpstreamCount: 2,
      downstreamCount: 0,
    });
    const rows = buildOverviewDisplayRows(cards, {
      groupByParent: false,
      groupByStack: true,
      expandedParentIds: new Set(),
    });
    expect(rows[0]!.card.sessionId).toBe('base');
    expect(rows[0]!.childAggregate).toMatchObject({
      blocked: 2,
      downstreamAffected: 3,
    });

    const mergedCards = deriveSessionCards(
      [
        makeSession('m-base', {
          hasTurnError: true,
          prs: [
            makePr(1011, {
              state: 'merged',
              headRefName: 'g1',
              baseRefName: 'main',
            }),
          ],
        }),
        makeSession('m-tip', {
          prs: [makePr(1012, { headRefName: 'g2', baseRefName: 'g1' })],
        }),
      ],
      undefined,
    );
    const mergedById = new Map(
      mergedCards.map((card) => [card.sessionId, card]),
    );
    expect(isStackBlockingCard(mergedById.get('m-base')!)).toBe(false);
    expect(mergedById.get('m-tip')?.stackImpact).toEqual({
      blockedUpstreamCount: 0,
      downstreamCount: 0,
    });

    const partiallyMergedCards = deriveSessionCards(
      [
        makeSession('p-base', {
          prs: [
            makePr(1021, {
              headRefName: 'h1',
              baseRefName: 'main',
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                checks: 'failing',
              },
            }),
          ],
        }),
        makeSession('p-mid', {
          prs: [makePr(1022, { headRefName: 'h2', baseRefName: 'h1' })],
        }),
        makeSession('p-top', {
          prs: [
            makePr(1023, {
              state: 'merged',
              headRefName: 'h3',
              baseRefName: 'h2',
            }),
          ],
        }),
      ],
      undefined,
    );
    const partiallyMergedById = new Map(
      partiallyMergedCards.map((card) => [card.sessionId, card]),
    );
    expect(partiallyMergedById.get('p-base')?.stackImpact).toEqual({
      blockedUpstreamCount: 0,
      downstreamCount: 1,
    });
  });

  it('keeps parallel branch siblings out of each other’s stack impact', () => {
    const sessions = [
      makeSession('base', {
        prs: [
          makePr(1101, {
            headRefName: 'f1',
            baseRefName: 'main',
            activity: {
              observedAt: '2026-12-14T10:00:00Z',
              checks: 'failing',
            },
          }),
        ],
      }),
      makeSession('branch-a', {
        prs: [makePr(1102, { headRefName: 'fa', baseRefName: 'f1' })],
      }),
      makeSession('branch-b', {
        prs: [makePr(1103, { headRefName: 'fb', baseRefName: 'f1' })],
      }),
    ];
    for (const ordered of [sessions, [...sessions].reverse()]) {
      const cards = deriveSessionCards(ordered, undefined);
      const byId = new Map(cards.map((card) => [card.sessionId, card]));
      expect(byId.get('base')?.stackImpact).toEqual({
        blockedUpstreamCount: 0,
        downstreamCount: 2,
      });
      expect(byId.get('branch-a')?.stackImpact).toEqual({
        blockedUpstreamCount: 1,
        downstreamCount: 0,
      });
      expect(byId.get('branch-b')?.stackImpact).toEqual({
        blockedUpstreamCount: 1,
        downstreamCount: 0,
      });
    }

    const explicitCards = deriveSessionCards(
      [
        makeSession('dep-base', {
          prs: [
            makePr(1111, {
              headRefName: 'g1',
              baseRefName: 'main',
              activity: {
                observedAt: '2026-12-14T10:00:00Z',
                checks: 'failing',
              },
            }),
          ],
        }),
        makeSession('dep-a', { dependsOnSessionIds: ['dep-base'] }),
        makeSession('dep-b', { dependsOnSessionIds: ['dep-base'] }),
      ],
      undefined,
    );
    const explicitById = new Map(
      explicitCards.map((card) => [card.sessionId, card]),
    );
    expect(explicitById.get('dep-a')?.stackImpact).toEqual({
      blockedUpstreamCount: 1,
      downstreamCount: 0,
    });
    expect(explicitById.get('dep-b')?.stackImpact).toEqual({
      blockedUpstreamCount: 1,
      downstreamCount: 0,
    });
  });

  it('labels stack members with the latest non-review PR', () => {
    const card = deriveSessionCards(
      [
        makeSession('s', {
          displayName: 'Session',
          prs: [
            makePr(71),
            makePr(72),
            makePr(73, { source: 'review' }),
            makePr(74, { role: 'review' }),
            makePr(75, { role: 'verify' }),
          ],
        }),
      ],
      undefined,
    )[0]!;
    expect(getStackMemberLabel(card, 's')).toBe('#72');
    expect(getStackMemberLabel(card, 's', makePr(71))).toBe('#71');
    const reviewOnly = deriveSessionCards(
      [
        makeSession('r', {
          displayName: 'Review',
          prs: [makePr(74, { source: 'review' })],
        }),
      ],
      undefined,
    )[0]!;
    expect(getStackMemberLabel(reviewOnly, 'r')).toBe('Review');
    expect(
      getStackMemberLabel(
        { ...card, prs: [makePr(77, { role: 'verify' })] },
        's',
      ),
    ).toBe('Session');
    expect(getStackMemberLabel(undefined, 'abcdef123456')).toBe('abcdef12');
  });

  it('persists flat, parent, and stack grouping in the legacy preference key', () => {
    window.localStorage.clear();
    expect(readOverviewGroupingPreference()).toBe('flat');
    writeOverviewGroupingPreference('parent');
    expect(readOverviewGroupingPreference()).toBe('parent');
    expect(readGroupByParentPreference()).toBe(true);
    writeOverviewGroupingPreference('stack');
    expect(readOverviewGroupingPreference()).toBe('stack');
    expect(readGroupByParentPreference()).toBe(false);
    expect(
      window.localStorage.getItem(
        'qwen-web-shell-session-overview-group-by-parent',
      ),
    ).toBe('stack');
    writeOverviewGroupingPreference('flat');
    expect(readOverviewGroupingPreference()).toBe('flat');
  });
});
