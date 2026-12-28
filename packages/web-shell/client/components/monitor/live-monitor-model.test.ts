/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import {
  deriveLiveMonitorCards,
  deriveLiveMonitorStatus,
  derivePrQuickSignal,
  deriveQueuedPromptCount,
  filterLiveMonitorCards,
  groupLiveMonitorByLineage,
  groupLiveMonitorByWorkspace,
  selectTopSplitSessionIds,
  summarizeLiveMonitorCounts,
  toggleSplitSelection,
} from './live-monitor-model';

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/work/qwen-code',
    displayName: `Session ${id}`,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

describe('live-monitor-model', () => {
  it('ranks status in strict attention-first order', () => {
    expect(
      deriveLiveMonitorStatus({
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
        hasTurnError: true,
        hasActivePrompt: true,
      }),
    ).toBe('needsApproval');
    expect(
      deriveLiveMonitorStatus({
        isWaitingForUserQuestion: true,
        hasTurnError: true,
        hasActivePrompt: true,
      }),
    ).toBe('askUserQuestion');
    expect(
      deriveLiveMonitorStatus({
        hasTurnError: true,
        hasActivePrompt: true,
      }),
    ).toBe('error');
    expect(
      deriveLiveMonitorStatus({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
      }),
    ).toBe('running');
    expect(
      deriveLiveMonitorStatus({
        activeWorkState: 'active',
      }),
    ).toBe('running');
    expect(
      deriveLiveMonitorStatus({
        hasRunningBackgroundTasks: true,
      }),
    ).toBe('background');
    expect(deriveLiveMonitorStatus({ pendingPromptCount: 1 })).toBe('running');
    expect(deriveLiveMonitorStatus({ turnError: { message: 'boom' } })).toBe(
      'error',
    );
    expect(deriveLiveMonitorStatus({ backgroundTurn: true })).toBe(
      'background',
    );
    expect(deriveLiveMonitorStatus({})).toBe('idle');
  });

  it('offers turn stop only when a foreground turn is cancelable', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('bg-approval', {
          isWaitingForPermission: true,
          hasRunningBackgroundTasks: true,
          hasActivePrompt: true,
          backgroundTurn: {
            kind: 'peer',
            taskId: 'message',
            turnId: 't',
            startedAt: 1,
          },
          pendingPromptCount: 0,
        }),
        makeSession('fg-approval', {
          isWaitingForPermission: true,
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
        }),
        makeSession('queued-only', {
          hasActivePrompt: false,
          pendingPromptCount: 1,
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );
    expect(
      cards.find((card) => card.sessionId === 'bg-approval'),
    ).toMatchObject({
      status: 'needsApproval',
      canCancel: false,
      hasBackgroundTasks: true,
    });
    expect(
      cards.find((card) => card.sessionId === 'fg-approval'),
    ).toMatchObject({ status: 'needsApproval', canCancel: true });
    expect(
      cards.find((card) => card.sessionId === 'queued-only'),
    ).toMatchObject({ status: 'running', canCancel: true });
  });

  it('counts and filters live tasks independently of the turn status', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('mixed', {
          hasActivePrompt: true,
          hasRunningBackgroundTasks: true,
        }),
        makeSession('waiting', {
          isWaitingForPermission: true,
          hasRunningBackgroundTasks: true,
        }),
        makeSession('only', {
          hasRunningBackgroundTasks: true,
          hasActivePrompt: false,
          pendingPromptCount: 0,
          activeWorkState: 'active',
        }),
        makeSession('turn', {
          backgroundTurn: {
            kind: 'peer',
            taskId: 'message',
            turnId: 't',
            startedAt: 1,
          },
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );
    expect(summarizeLiveMonitorCounts(cards)).toMatchObject({
      background: 3,
      running: 1,
    });
    expect(cards.find((card) => card.sessionId === 'only')).toMatchObject({
      status: 'background',
      canCancel: false,
    });
    const filtered = filterLiveMonitorCards(cards, {
      viewMode: 'background',
      includeIdle: true,
      searchQuery: '',
    });
    expect(filtered.map((card) => card.sessionId)).toEqual([
      'waiting',
      'mixed',
      'only',
    ]);
  });

  it('computes queued prompt count without double-counting the active turn', () => {
    expect(
      deriveQueuedPromptCount({ hasActivePrompt: true, pendingPromptCount: 3 }),
    ).toBe(2);
    expect(
      deriveQueuedPromptCount({ hasActivePrompt: true, pendingPromptCount: 1 }),
    ).toBe(0);
    expect(
      deriveQueuedPromptCount({
        hasActivePrompt: false,
        pendingPromptCount: 2,
      }),
    ).toBe(2);
    expect(deriveQueuedPromptCount({})).toBe(0);
  });

  it('extracts concise PR quick signals prioritizing the latest open PR', () => {
    const signal = derivePrQuickSignal([
      {
        number: 101,
        url: 'https://github.com/QwenLM/qwen-code/pull/101',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00.000Z',
          checks: 'failing',
          failingChecksTotal: 2,
          reviewDecision: 'changes_requested',
          mergeable: 'conflicting',
          unresolvedReviewThreads: 3,
        },
      },
      {
        number: 100,
        url: 'https://github.com/QwenLM/qwen-code/pull/100',
        state: 'merged',
      },
    ]);
    expect(signal).toMatchObject({
      number: 101,
      severity: 'danger',
      hasFailingCi: true,
      failingChecksCount: 2,
      hasConflict: true,
      changesRequested: true,
      unresolvedThreads: 3,
    });

    const approved = derivePrQuickSignal([
      {
        number: 202,
        url: 'https://github.com/QwenLM/qwen-code/pull/202',
        state: 'open',
        activity: {
          observedAt: '2026-12-14T10:00:00.000Z',
          checks: 'passing',
          reviewDecision: 'approved',
        },
      },
    ]);
    expect(approved).toMatchObject({
      number: 202,
      severity: 'success',
      approved: true,
      hasFailingCi: false,
    });

    expect(
      derivePrQuickSignal([
        {
          number: 303,
          url: 'https://github.com/QwenLM/qwen-code/pull/303',
          state: 'open',
          source: 'review',
          activity: {
            observedAt: '2026-12-14T10:00:00.000Z',
            checks: 'failing',
            failingChecksTotal: 4,
          },
        },
      ]),
    ).toBeUndefined();

    const mixed = derivePrQuickSignal([
      {
        number: 304,
        url: 'https://github.com/QwenLM/qwen-code/pull/304',
        state: 'open',
        source: 'review',
        activity: {
          observedAt: '2026-12-14T10:00:00.000Z',
          checks: 'failing',
          failingChecksTotal: 2,
        },
      },
      {
        number: 305,
        url: 'https://github.com/QwenLM/qwen-code/pull/305',
        state: 'open',
        source: 'create',
        activity: {
          observedAt: '2026-12-14T10:00:00.000Z',
          checks: 'passing',
          reviewDecision: 'approved',
        },
      },
    ]);
    expect(mixed).toMatchObject({ number: 305, severity: 'success' });
  });

  it('promotes a running card with a failing-CI PR into attention and ahead of clean peers', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('run-clean', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:30:00.000Z',
        }),
        makeSession('run-pr-red', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T09:00:00.000Z',
          prs: [
            {
              number: 77,
              url: 'https://github.com/QwenLM/qwen-code/pull/77',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T10:00:00.000Z',
                checks: 'failing',
                failingChecksTotal: 1,
              },
            },
          ],
        }),
        makeSession('run-reviewed-only', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T11:00:00.000Z',
          prs: [
            {
              number: 78,
              url: 'https://github.com/QwenLM/qwen-code/pull/78',
              state: 'open',
              source: 'review',
              activity: {
                observedAt: '2026-12-14T10:00:00.000Z',
                checks: 'failing',
                failingChecksTotal: 3,
              },
            },
          ],
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );

    expect(cards.map((c) => c.sessionId)).toEqual([
      'run-pr-red',
      'run-reviewed-only',
      'run-clean',
    ]);
    expect(
      cards.find((c) => c.sessionId === 'run-pr-red')?.prSignal,
    ).toMatchObject({ number: 77, severity: 'danger' });
    expect(
      cards.find((c) => c.sessionId === 'run-reviewed-only')?.prSignal,
    ).toBeUndefined();
    expect(summarizeLiveMonitorCounts(cards).attention).toBe(1);
  });

  it('orders running cards by recency descending and breaks timestamp ties by sessionId', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('run-old', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:10:00.000Z',
        }),
        makeSession('run-tie-b', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:30:00.000Z',
        }),
        makeSession('run-new', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:50:00.000Z',
        }),
        makeSession('run-tie-a', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:30:00.000Z',
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );
    expect(cards.map((c) => c.sessionId)).toEqual([
      'run-new',
      'run-tie-a',
      'run-tie-b',
      'run-old',
    ]);
  });

  it('derives, merges standalone sessions, skips archived, and orders attention-first across 18 concurrent sessions', () => {
    const sessions: DaemonSessionSummary[] = [
      makeSession('idle-1', { updatedAt: '2026-12-14T11:00:00.000Z' }),
      makeSession('archived-1', {
        isArchived: true,
        hasActivePrompt: true,
      }),
      makeSession('bg-1', {
        hasRunningBackgroundTasks: true,
        updatedAt: '2026-12-14T10:30:00.000Z',
      }),
      makeSession('run-old', {
        hasActivePrompt: true,
        pendingPromptCount: 3,
        updatedAt: '2026-12-14T10:10:00.000Z',
      }),
      makeSession('run-new', {
        hasActivePrompt: true,
        updatedAt: '2026-12-14T10:50:00.000Z',
      }),
      makeSession('err-1', {
        hasTurnError: true,
        turnError: { message: 'Rate limited' },
      }),
      makeSession('ask-1', { isWaitingForUserQuestion: true }),
      makeSession('perm-1', { isWaitingForPermission: true }),
      ...Array.from({ length: 12 }, (_, idx) =>
        makeSession(`batch-${idx}`, {
          workspaceCwd: idx % 2 === 0 ? '/work/repo-a' : '/work/repo-b',
          hasActivePrompt: true,
          updatedAt: `2026-12-14T10:${String(20 + idx).padStart(2, '0')}:00.000Z`,
        }),
      ),
    ];
    const standalone: DaemonStandaloneSessionSummary[] = [
      {
        sessionId: 'solo-1',
        displayName: 'Quick scratchpad',
        hasActivePrompt: true,
        updatedAt: '2026-12-14T10:55:00.000Z',
      },
    ];

    const cards = deriveLiveMonitorCards(sessions, {
      standaloneSessions: standalone,
      workspaces: [
        { cwd: '/work/qwen-code', displayName: 'qwen-code' },
        { cwd: '/work/repo-a', displayName: 'repo-a' },
        { cwd: '/work/repo-b', displayName: 'repo-b' },
      ],
      standaloneLabel: 'Standalone',
      currentSessionId: 'solo-1',
      currentIsStandalone: true,
    });

    expect(cards.find((c) => c.sessionId === 'archived-1')).toBeUndefined();
    expect(cards.slice(0, 4).map((c) => c.sessionId)).toEqual([
      'perm-1',
      'ask-1',
      'err-1',
      'solo-1',
    ]);
    expect(cards.find((c) => c.sessionId === 'run-old')?.queuedCount).toBe(2);
    expect(cards.find((c) => c.sessionId === 'solo-1')?.isCurrent).toBe(true);
    expect(cards.find((c) => c.sessionId === 'solo-1')?.workspaceLabel).toBe(
      'Standalone',
    );

    const counts = summarizeLiveMonitorCounts(cards);
    expect(counts.active).toBe(19);
    expect(counts.attention).toBe(3);
    expect(counts.error).toBe(1);
    expect(counts.idle).toBe(1);

    const deduped = deriveLiveMonitorCards(
      [makeSession('dup-1', { hasActivePrompt: true })],
      {
        standaloneSessions: [
          {
            sessionId: 'dup-1',
            displayName: 'Colliding standalone',
            hasActivePrompt: true,
          },
          {
            sessionId: 'solo-archived',
            displayName: 'Archived standalone',
            isArchived: true,
            hasActivePrompt: true,
          },
        ],
        standaloneLabel: 'Standalone',
      },
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({
      sessionId: 'dup-1',
      isStandalone: false,
    });

    const activeOnly = filterLiveMonitorCards(cards, {
      viewMode: 'active',
      includeIdle: false,
      searchQuery: '',
    });
    expect(activeOnly).toHaveLength(19);

    const attentionOnly = filterLiveMonitorCards(cards, {
      viewMode: 'attention',
      includeIdle: false,
      searchQuery: '',
    });
    expect(attentionOnly.map((c) => c.sessionId)).toEqual([
      'perm-1',
      'ask-1',
      'err-1',
    ]);
  });

  it('groups by workspace prioritizing attention count then active count', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('a1', {
          workspaceCwd: '/work/alpha',
          hasActivePrompt: true,
        }),
        makeSession('a2', {
          workspaceCwd: '/work/alpha',
          hasActivePrompt: true,
        }),
        makeSession('b1', {
          workspaceCwd: '/work/beta',
          isWaitingForPermission: true,
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );

    const groups = groupLiveMonitorByWorkspace(cards);
    expect(groups.map((g) => g.label)).toEqual(['beta', 'alpha']);
    expect(groups[0]?.attentionCount).toBe(1);
    expect(groups[1]?.activeCount).toBe(2);
  });

  it('clusters parent-child families even when the parent is idle and defends against cycles', () => {
    const cards = deriveLiveMonitorCards(
      [
        makeSession('parent-1', {
          displayName: 'Coordinator',
          updatedAt: '2026-12-14T09:00:00.000Z',
        }),
        makeSession('child-1', {
          parentSessionId: 'parent-1',
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:10:00.000Z',
        }),
        makeSession('child-2', {
          parentSessionId: 'parent-1',
          isWaitingForPermission: true,
          updatedAt: '2026-12-14T10:12:00.000Z',
        }),
        makeSession('child-done', {
          parentSessionId: 'parent-1',
          updatedAt: '2026-12-14T09:50:00.000Z',
        }),
        makeSession('solo-run', {
          hasActivePrompt: true,
          updatedAt: '2026-12-14T10:15:00.000Z',
        }),
        // Cyclic guard case
        makeSession('cyc-a', {
          parentSessionId: 'cyc-b',
          hasActivePrompt: true,
        }),
        makeSession('cyc-b', {
          parentSessionId: 'cyc-a',
          hasActivePrompt: true,
        }),
      ],
      { standaloneLabel: 'Standalone' },
    );
    const allById = new Map(cards.map((c) => [c.sessionId, c] as const));
    const visible = filterLiveMonitorCards(cards, {
      viewMode: 'lineage',
      includeIdle: false,
      searchQuery: '',
    });

    const grouped = groupLiveMonitorByLineage(visible, allById);
    const parentCluster = grouped.clusters.find((c) => c.rootId === 'parent-1');
    expect(parentCluster).toBeDefined();
    expect(parentCluster?.parentCard?.sessionId).toBe('parent-1');
    expect(parentCluster?.children.map((c) => c.sessionId)).toEqual([
      'child-2',
      'child-1',
      'child-done',
    ]);
    expect(parentCluster?.activeCount).toBe(2);
    expect(parentCluster?.totalCount).toBe(4);
    expect(parentCluster?.attentionCount).toBe(1);
    expect(grouped.independent.map((c) => c.sessionId)).toEqual(['solo-run']);

    const cycleClusters = grouped.clusters.filter(
      (cluster) =>
        cluster.children.some((child) =>
          ['cyc-a', 'cyc-b'].includes(child.sessionId),
        ) || ['cyc-a', 'cyc-b'].includes(cluster.rootId),
    );
    expect(cycleClusters).toHaveLength(1);
    expect(cycleClusters[0]?.rootId).toBe('cyc-a');
    expect(cycleClusters[0]?.totalCount).toBe(2);
    const cycleMembers = [
      ...(cycleClusters[0]?.parentCard
        ? [cycleClusters[0].parentCard.sessionId]
        : []),
      ...(cycleClusters[0]?.children.map((child) => child.sessionId) ?? []),
    ].sort();
    expect(cycleMembers).toEqual(['cyc-a', 'cyc-b']);

    const focused = groupLiveMonitorByLineage(visible, allById, 'parent-1');
    expect(focused.clusters.map((c) => c.rootId)).toEqual(['parent-1']);
    expect(focused.independent).toEqual([]);

    const staleFocus = groupLiveMonitorByLineage(visible, allById, 'gone-root');
    const coveredIds = new Set([
      ...staleFocus.clusters.flatMap((cluster) => [
        ...(cluster.parentCard ? [cluster.parentCard.sessionId] : []),
        ...cluster.children.map((child) => child.sessionId),
      ]),
      ...staleFocus.independent.map((c) => c.sessionId),
    ]);
    for (const card of visible) {
      expect(coveredIds.has(card.sessionId)).toBe(true);
    }
  });

  it('caps split selection and top-split picks at MAX_SPLIT_PANES', () => {
    let selected: string[] = [];
    for (let i = 0; i < MAX_SPLIT_PANES + 3; i += 1) {
      selected = toggleSplitSelection(selected, `s-${i}`);
    }
    expect(selected).toHaveLength(MAX_SPLIT_PANES);
    expect(selected).toEqual(['s-0', 's-1', 's-2', 's-3', 's-4', 's-5']);

    selected = toggleSplitSelection(selected, 's-2');
    expect(selected).toEqual(['s-0', 's-1', 's-3', 's-4', 's-5']);

    const cards = deriveLiveMonitorCards(
      Array.from({ length: 10 }, (_, idx) =>
        makeSession(`k-${idx}`, { hasActivePrompt: true }),
      ),
      {
        standaloneSessions: [
          {
            sessionId: 'solo-top',
            displayName: 'Standalone top',
            isWaitingForPermission: true,
            updatedAt: '2026-12-14T12:00:00.000Z',
          },
        ],
        standaloneLabel: 'Standalone',
      },
    );
    const topIds = selectTopSplitSessionIds(cards);
    expect(topIds).toHaveLength(MAX_SPLIT_PANES);
    expect(topIds).not.toContain('solo-top');
  });
});
