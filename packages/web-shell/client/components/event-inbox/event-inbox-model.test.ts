/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonStatusReportIssue } from '@qwen-code/sdk/daemon';
import type { SessionCard } from '../overview/overview-model';
import {
  acknowledgeSessionPrEventInEventInbox,
  applyAckToEngineState,
  clampInboxSplitRatio,
  compareEventInboxItems,
  countEventInboxFilters,
  countEventInboxTabs,
  createInitialEventInboxEngineState,
  DEFAULT_INBOX_SPLIT_RATIO,
  makeEventInboxId,
  matchesEventInboxFilter,
  matchesSearchQuery,
  matchesWorkspaceScope,
  MAX_INBOX_SPLIT_RATIO,
  MAX_RESOLVED_EVENTS,
  MIN_INBOX_SPLIT_RATIO,
  pruneInboxAckMap,
  readInboxAckMap,
  reconcileEventInbox,
  resolveInboxNavigation,
  resolveNextEventExcludingEntity,
  selectTabItems,
  writeInboxAckMap,
  type EventInboxAckMap,
} from './event-inbox-model';
function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'sess-1',
    label: 'Session One',
    status: 'idle',
    updatedAt: '2026-12-14T10:00:00.000Z',
    isCurrent: false,
    workspaceCwd: '/repo/alpha',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}
describe('event-inbox-model', () => {
  it('synthesizes baseline P0/P1/P2 events sorted by severity and kind priority', () => {
    const cards: SessionCard[] = [
      makeCard({
        sessionId: 'idle-live',
        label: 'Idle Resident',
        status: 'idle',
        isLive: true,
      }),
      makeCard({
        sessionId: 'pr-merged',
        label: 'Merged PR Task',
        hasPrMergedPendingCleanup: true,
        prSummary: {
          kind: 'merged',
          prNumber: 20447,
          needsAction: false,
          mergedPendingCleanup: true,
        },
      }),
      makeCard({
        sessionId: 'pr-fail',
        label: 'Failing PR Task',
        hasPrNeedsAction: true,
        prSummary: {
          kind: 'failingCi',
          prNumber: 20433,
          count: 2,
          needsAction: true,
          mergedPendingCleanup: false,
        },
      }),
      makeCard({
        sessionId: 'child-err',
        label: 'Worker Child',
        parentSessionId: 'pr-fail',
        status: 'error',
      }),
      makeCard({
        sessionId: 'perm-1',
        label: 'Approval Needed',
        status: 'needsApproval',
        hasActivePrompt: true,
      }),
      makeCard({
        sessionId: 'q-1',
        label: 'Question Needed',
        status: 'askUserQuestion',
        hasActivePrompt: true,
      }),
    ];
    const issues: DaemonStatusReportIssue[] = [
      {
        code: 'channel_restore_failed',
        severity: 'error',
        message: 'GitHub rate limit exceeded',
        section: 'channels',
      },
    ];

    const state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards,
      daemonIssues: issues,
      ackMap: {},
      now: 1_700_000_000_000,
    });

    const inbox = selectTabItems(state, 'inbox');
    expect(inbox.map((item) => item.kind)).toEqual([
      'permission_requested',
      'question_asked',
      'sub_session_failed',
      'daemon_issue',
      'pr_attention',
      'pr_merged_cleanup',
    ]);
    expect(inbox[2]?.parentLabel).toBe('Failing PR Task');
    expect(inbox[0]?.ackable).toBe(false);
    expect(inbox[1]?.ackable).toBe(false);
    expect(inbox[2]?.ackable).toBe(true);

    // Idle resident belongs to "All activity", keeping default Inbox focused.
    const all = selectTabItems(state, 'all');
    expect(all.some((item) => item.kind === 'session_idle_resident')).toBe(
      true,
    );
    expect(inbox.some((item) => item.kind === 'session_idle_resident')).toBe(
      false,
    );
  });

  it('captures live running -> idle transitions as turn_completed and sub_session_completed with observed duration', () => {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 25_000;

    const parentRunning = makeCard({
      sessionId: 'parent-1',
      label: 'Main Refactor',
      status: 'running',
      hasActivePrompt: true,
    });
    const childRunning = makeCard({
      sessionId: 'child-1',
      label: 'Subagent Slice',
      parentSessionId: 'parent-1',
      status: 'running',
      hasActivePrompt: true,
    });

    const initial = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [parentRunning, childRunning],
      ackMap: {},
      now: t0,
    });
    expect(selectTabItems(initial, 'inbox')).toHaveLength(0);

    const settled = reconcileEventInbox(initial, {
      cards: [
        { ...parentRunning, status: 'idle', hasActivePrompt: false },
        { ...childRunning, status: 'idle', hasActivePrompt: false },
      ],
      ackMap: {},
      now: t1,
    });

    const inbox = selectTabItems(settled, 'inbox');
    expect(inbox.map((item) => item.kind)).toEqual([
      'sub_session_completed',
      'turn_completed',
    ]);
    expect(inbox[0]?.durationMs).toBe(25_000);
    expect(inbox[0]?.isLiveEdge).toBe(true);
    expect(inbox[0]?.parentLabel).toBe('Main Refactor');
    expect(inbox[1]?.durationMs).toBe(25_000);
    expect(inbox.map((item) => item.occurrences)).toEqual([1, 1]);
    // Settling ambient background_running items must not flood Resolved history.
    expect(settled.resolvedItems).toHaveLength(0);

    // Resuming the session clears the completion event into auto-resolved history.
    const resumed = reconcileEventInbox(settled, {
      cards: [
        { ...parentRunning, status: 'running', hasActivePrompt: true },
        { ...childRunning, status: 'idle', hasActivePrompt: false },
      ],
      ackMap: {},
      now: t1 + 5_000,
    });
    expect(selectTabItems(resumed, 'inbox').map((i) => i.kind)).toEqual([
      'sub_session_completed',
    ]);
    expect(resumed.resolvedItems[0]?.item.kind).toBe('turn_completed');
    expect(resumed.resolvedItems[0]?.reason).toBe('auto_resolved');
  });

  it('auto-resolves cleared approvals and caps resolved history at MAX_RESOLVED_EVENTS', () => {
    const t0 = 1_700_000_000_000;
    const blocking = makeCard({
      sessionId: 'perm-x',
      status: 'needsApproval',
      hasActivePrompt: true,
    });
    let state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [blocking],
      ackMap: {},
      now: t0,
    });
    expect(selectTabItems(state, 'inbox').map((i) => i.kind)).toEqual([
      'permission_requested',
    ]);

    state = reconcileEventInbox(state, {
      cards: [{ ...blocking, status: 'running', hasActivePrompt: true }],
      ackMap: {},
      now: t0 + 1_000,
    });
    expect(selectTabItems(state, 'inbox')).toHaveLength(0);
    expect(state.resolvedItems).toHaveLength(1);
    expect(state.resolvedItems[0]?.item.kind).toBe('permission_requested');
    expect(state.resolvedItems[0]?.reason).toBe('auto_resolved');

    // Fill past MAX_RESOLVED_EVENTS to verify bounded ring behavior.
    const bulkCards = Array.from({ length: MAX_RESOLVED_EVENTS + 25 }, (_, i) =>
      makeCard({
        sessionId: `err-${i}`,
        status: 'error',
      }),
    );
    state = reconcileEventInbox(state, {
      cards: bulkCards,
      ackMap: {},
      now: t0 + 2_000,
    });
    state = reconcileEventInbox(state, {
      cards: [],
      ackMap: {},
      now: t0 + 3_000,
    });
    expect(state.resolvedItems.length).toBe(200);
    expect(MAX_RESOLVED_EVENTS).toBe(200);
  });

  it('drops stale resolved history when the same event becomes active again', () => {
    const t0 = 1_700_000_000_000;
    const blocking = makeCard({
      sessionId: 'perm-return',
      status: 'needsApproval',
      hasActivePrompt: true,
    });
    let state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [blocking],
      ackMap: {},
      now: t0,
    });
    state = reconcileEventInbox(state, {
      cards: [{ ...blocking, status: 'running', hasActivePrompt: true }],
      ackMap: {},
      now: t0 + 1_000,
    });
    const resolvedId = state.resolvedItems[0]?.item.id;
    expect(resolvedId).toBeDefined();
    state = reconcileEventInbox(state, {
      cards: [blocking],
      ackMap: {},
      now: t0 + 2_000,
    });
    expect(selectTabItems(state, 'inbox')).toHaveLength(1);
    expect(
      state.resolvedItems.some((entry) => entry.item.id === resolvedId),
    ).toBe(false);
  });

  it('keeps acked items quiet while fingerprint is unchanged and wakes them up on new PR signal transitions', () => {
    const t0 = 1_700_000_000_000;
    const prCard = makeCard({
      sessionId: 'pr-1',
      label: 'PR Watch',
      hasPrNeedsAction: true,
      prSummary: {
        kind: 'behind',
        prNumber: 20500,
        needsAction: true,
        mergedPendingCleanup: false,
      },
    });
    const state1 = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [prCard],
      ackMap: {},
      now: t0,
    });
    const prItem = selectTabItems(state1, 'inbox')[0]!;
    const { nextState: stateAfterAck, ackPatch } = applyAckToEngineState(
      state1,
      [prItem],
      t0 + 500,
    );
    const ackMap: EventInboxAckMap = { ...ackPatch };
    expect(selectTabItems(stateAfterAck, 'inbox')).toHaveLength(0);

    // Same PR signal stays quiet on subsequent refresh.
    const state2 = reconcileEventInbox(stateAfterAck, {
      cards: [prCard],
      ackMap,
      now: t0 + 5_000,
    });
    expect(selectTabItems(state2, 'inbox')).toHaveLength(0);

    // PR transitions from behind -> failingCi: new fingerprint wakes it up with previousPrSignal.
    const state3 = reconcileEventInbox(state2, {
      cards: [
        {
          ...prCard,
          prSummary: {
            kind: 'failingCi',
            prNumber: 20500,
            count: 3,
            needsAction: true,
            mergedPendingCleanup: false,
          },
        },
      ],
      ackMap,
      now: t0 + 10_000,
    });
    const woken = selectTabItems(state3, 'inbox');
    expect(woken).toHaveLength(1);
    expect(woken[0]?.previousPrSignal).toBe('behind');
    expect(woken[0]?.isLiveEdge).toBe(true);
    expect(woken[0]?.occurrences).toBe(2);
  });

  it('does not allow acknowledging non-ackable blocking approvals or questions', () => {
    const state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [
        makeCard({
          sessionId: 'perm-lock',
          status: 'needsApproval',
          hasActivePrompt: true,
        }),
      ],
      ackMap: {},
      now: 1_700_000_000_000,
    });
    const item = selectTabItems(state, 'inbox')[0]!;
    const { nextState, ackPatch } = applyAckToEngineState(
      state,
      [item],
      1_700_000_001_000,
    );
    expect(Object.keys(ackPatch)).toHaveLength(0);
    expect(selectTabItems(nextState, 'inbox')).toHaveLength(1);
  });

  it('filters by category, workspace scope, search query, and resolves queue navigation', () => {
    const state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [
        makeCard({
          sessionId: 'ws-a',
          label: 'Alpha Fix',
          workspaceCwd: '/repo/alpha',
          gitBranch: 'fix/alpha-race',
          status: 'error',
        }),
        makeCard({
          sessionId: 'st-1',
          label: 'Standalone Chat',
          workspaceCwd: '',
          sourceType: 'standalone',
          status: 'needsApproval',
          hasActivePrompt: true,
        }),
      ],
      ackMap: {},
      now: 1_700_000_000_000,
    });
    const items = selectTabItems(state, 'inbox');
    expect(countEventInboxTabs(state)).toEqual({
      inbox: 2,
      all: 2,
      resolved: 0,
    });
    expect(countEventInboxFilters(items)).toMatchObject({
      all: 2,
      blocking: 2,
      error: 1,
      pr: 0,
    });
    expect(
      items.filter((i) => matchesEventInboxFilter(i, 'error')),
    ).toHaveLength(1);
    expect(
      items.filter((i) => matchesWorkspaceScope(i, '__standalone__')),
    ).toHaveLength(1);
    expect(
      items.filter((i) => matchesSearchQuery(i, 'alpha-race')),
    ).toHaveLength(1);

    const nav0 = resolveInboxNavigation(items, items[0]!.id);
    expect(nav0).toEqual({
      index: 0,
      total: 2,
      previousId: undefined,
      nextId: items[1]!.id,
    });
    const nav1 = resolveInboxNavigation(items, items[1]!.id);
    expect(nav1).toEqual({
      index: 1,
      total: 2,
      previousId: items[0]!.id,
      nextId: undefined,
    });
  });

  it('clamps split ratios within the inbox bounds', () => {
    expect(clampInboxSplitRatio(Number.NaN)).toBe(DEFAULT_INBOX_SPLIT_RATIO);
    expect(clampInboxSplitRatio(0.1)).toBe(MIN_INBOX_SPLIT_RATIO);
    expect(clampInboxSplitRatio(0.9)).toBe(MAX_INBOX_SPLIT_RATIO);
    expect(clampInboxSplitRatio(0.45)).toBe(0.45);
  });

  it('does not stamp baseline items as live edges after an initial loading pass, but marks genuine transitions', () => {
    const historicalIso = '2026-12-14T08:00:00.000Z';
    const historicalMs = Date.parse(historicalIso);
    const now = Date.parse('2026-12-14T10:00:00.000Z');

    // Pass 1: cold loading state (catalog & status not arrived yet).
    const loadingState = reconcileEventInbox(
      createInitialEventInboxEngineState(),
      {
        cards: [],
        daemonIssues: [],
        ackMap: {},
        now,
        cardsLoaded: false,
        issuesLoaded: false,
      },
    );
    expect(loadingState.cardsInitialized).toBe(false);
    expect(loadingState.issuesInitialized).toBe(false);

    // Pass 2: baseline sessions & pre-existing daemon issue arrive.
    const hydrated = reconcileEventInbox(loadingState, {
      cards: [
        makeCard({
          sessionId: 'perm-base',
          status: 'needsApproval',
          hasActivePrompt: true,
          updatedAt: historicalIso,
        }),
        makeCard({
          sessionId: 'idle-soon-err',
          status: 'idle',
          updatedAt: historicalIso,
        }),
      ],
      daemonIssues: [
        {
          code: 'channel_restore_failed',
          severity: 'error',
          message: 'Rate limit',
          section: 'channels',
        },
      ],
      ackMap: {},
      now: now + 500,
      cardsLoaded: true,
      issuesLoaded: true,
    });
    const baseItems = selectTabItems(hydrated, 'inbox');
    expect(baseItems).toHaveLength(2);
    expect(baseItems.every((item) => item.isLiveEdge === false)).toBe(true);
    expect(
      baseItems.find((i) => i.kind === 'permission_requested')?.occurredAt,
    ).toBe(historicalMs);

    // Pass 3: genuine live transitions fire isLiveEdge=true with current now.
    const liveTime = now + 10_000;
    const transitioned = reconcileEventInbox(hydrated, {
      cards: [
        makeCard({
          sessionId: 'perm-base',
          status: 'needsApproval',
          hasActivePrompt: true,
          updatedAt: historicalIso,
        }),
        makeCard({
          sessionId: 'idle-soon-err',
          status: 'error',
          updatedAt: historicalIso,
        }),
      ],
      daemonIssues: [
        {
          code: 'channel_restore_failed',
          severity: 'error',
          message: 'Rate limit',
          section: 'channels',
        },
        {
          code: 'disk_low',
          severity: 'warning',
          message: 'Disk low',
          section: 'disk',
        },
      ],
      ackMap: {},
      now: liveTime,
      cardsLoaded: true,
      issuesLoaded: true,
    });
    const nextItems = selectTabItems(transitioned, 'inbox');
    const liveErr = nextItems.find((i) => i.kind === 'turn_errored');
    const liveDisk = nextItems.find((i) => i.daemonIssue?.code === 'disk_low');
    expect(liveErr?.isLiveEdge).toBe(true);
    expect(liveErr?.occurredAt).toBe(liveTime);
    expect(liveDisk?.isLiveEdge).toBe(true);
    expect(liveDisk?.occurredAt).toBe(liveTime);
  });

  it('skips sibling events of the same session when resolving the next selection after archive', () => {
    const items = [
      { id: 'ws:/repo\0s1\0turn_errored', entityKey: 'ws:/repo\0s1' },
      { id: 'ws:/repo\0s1\0pr_attention', entityKey: 'ws:/repo\0s1' },
      { id: 'ws:/repo\0s2\0pr_attention', entityKey: 'ws:/repo\0s2' },
    ];
    expect(
      resolveNextEventExcludingEntity(
        items,
        'ws:/repo\0s1\0turn_errored',
        'ws:/repo\0s1',
      ),
    ).toBe('ws:/repo\0s2\0pr_attention');
    expect(
      resolveNextEventExcludingEntity(
        items.slice(0, 2),
        'ws:/repo\0s1\0turn_errored',
        'ws:/repo\0s1',
      ),
    ).toBeUndefined();
  });

  it('skips auto-resolving already-acked events, wakes acked PRs on failing-check count changes, prefers live edges in ordering, and prunes ack maps to 500', () => {
    const t0 = 1_700_000_000_000;
    const prCard = makeCard({
      sessionId: 'pr-count',
      hasPrNeedsAction: true,
      prSummary: {
        kind: 'failingCi',
        prNumber: 20619,
        count: 1,
        needsAction: true,
        mergedPendingCleanup: false,
      },
    });
    const s1 = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [prCard],
      ackMap: {},
      now: t0,
    });
    const item1 = selectTabItems(s1, 'inbox')[0]!;
    const { nextState: ackedState, ackPatch } = applyAckToEngineState(
      s1,
      [item1],
      t0 + 100,
    );
    expect(ackedState.resolvedItems).toHaveLength(1);

    // Clearing an already-acked event must NOT append a duplicate auto_resolved entry (m03).
    const clearedAfterAck = reconcileEventInbox(ackedState, {
      cards: [],
      ackMap: ackPatch,
      now: t0 + 200,
    });
    expect(clearedAfterAck.resolvedItems).toHaveLength(1);
    expect(clearedAfterAck.resolvedItems[0]?.reason).toBe('acked');

    // Increasing failing check count from 1 -> 3 changes the fingerprint and wakes the acked PR card (m12).
    const countChanged = reconcileEventInbox(ackedState, {
      cards: [
        {
          ...prCard,
          prSummary: { ...prCard.prSummary!, count: 3 },
        },
      ],
      ackMap: ackPatch,
      now: t0 + 300,
    });
    expect(selectTabItems(countChanged, 'inbox')).toHaveLength(1);

    // Within same severity & kind, live-edge items sort ahead of non-edge baseline items even with older timestamp (m05).
    const baselineTs = '2026-12-14T12:00:00.000Z';
    const orderInit = reconcileEventInbox(
      createInitialEventInboxEngineState(),
      {
        cards: [
          makeCard({
            sessionId: 'base-err',
            status: 'error',
            updatedAt: baselineTs,
          }),
          makeCard({
            sessionId: 'edge-err',
            status: 'idle',
            updatedAt: '2026-12-14T09:00:00.000Z',
          }),
        ],
        ackMap: {},
        now: Date.parse('2026-12-14T10:00:00.000Z'),
      },
    );
    const orderEdge = reconcileEventInbox(orderInit, {
      cards: [
        makeCard({
          sessionId: 'base-err',
          status: 'error',
          updatedAt: baselineTs,
        }),
        makeCard({
          sessionId: 'edge-err',
          status: 'error',
          updatedAt: '2026-12-14T09:00:00.000Z',
        }),
      ],
      ackMap: {},
      now: Date.parse('2026-12-14T10:05:00.000Z'),
    });
    expect(
      selectTabItems(orderEdge, 'inbox').map((i) => i.card?.sessionId),
    ).toEqual(['edge-err', 'base-err']);

    // pruneInboxAckMap keeps the 500 newest entries (m07).
    const oversized: EventInboxAckMap = {};
    for (let i = 0; i < 540; i += 1) {
      oversized[`k-${i}`] = { fingerprint: `fp-${i}`, ackedAt: i };
    }
    const pruned = pruneInboxAckMap(oversized);
    expect(Object.keys(pruned)).toHaveLength(500);
    expect(pruned['k-539']).toBeDefined();
    expect(pruned['k-0']).toBeUndefined();
  });

  it('skips __proto__ entries from persisted ack data without polluting prototypes', () => {
    const storage = new Map([
      [
        'qwen-web-shell-event-inbox-acks-v1',
        '{"__proto__":{"fingerprint":"evil","ackedAt":1},"valid":{"fingerprint":"ok","ackedAt":2}}',
      ],
    ]);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    });
    try {
      const ackMap = readInboxAckMap();
      expect(Object.keys(ackMap)).toEqual(['valid']);
      expect(Object.prototype.hasOwnProperty.call(ackMap, '__proto__')).toBe(
        false,
      );
      expect(Object.getPrototypeOf(ackMap)).toBe(Object.prototype);
      expect(ackMap['valid']).toEqual({ fingerprint: 'ok', ackedAt: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tracks main_ci_guard alerts, scopes them by workspace, filters under error/pr/ops, and auto-resolves on recovery', () => {
    const t0 = 1_700_000_000_000;
    const s0 = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [],
      ciGuardAlerts: [
        {
          workspaceCwd: '/repo/alpha',
          repoLabel: 'acme/alpha',
          branch: 'main',
          sig12: 'deadbeef1234',
          reason: 'Unit tests failed on main',
          prNumber: 91,
          prUrl: 'https://github.com/acme/alpha/pull/91',
        },
      ],
      ackMap: {},
      now: t0,
    });
    expect(s0.activeItems).toHaveLength(1);
    const alertItem = s0.activeItems[0]!;
    expect(alertItem.kind).toBe('main_ci_guard');
    expect(matchesEventInboxFilter(alertItem, 'error')).toBe(true);
    expect(matchesEventInboxFilter(alertItem, 'pr')).toBe(true);
    expect(matchesEventInboxFilter(alertItem, 'ops')).toBe(true);
    expect(matchesWorkspaceScope(alertItem, '/repo/alpha')).toBe(true);
    expect(matchesWorkspaceScope(alertItem, '/repo/beta')).toBe(false);
    expect(matchesSearchQuery(alertItem, 'acme/alpha')).toBe(true);
    expect(matchesSearchQuery(alertItem, 'deadbeef1234')).toBe(true);
    expect(matchesSearchQuery(alertItem, 'unit tests failed')).toBe(true);
    expect(matchesSearchQuery(alertItem, '#91')).toBe(true);

    // Branch recovers -> alert auto-resolves into resolvedItems.
    const s1 = reconcileEventInbox(s0, {
      cards: [],
      ciGuardAlerts: [],
      ackMap: {},
      now: t0 + 60_000,
    });
    expect(s1.activeItems).toHaveLength(0);
    expect(s1.resolvedItems[0]?.item.kind).toBe('main_ci_guard');
    expect(s1.resolvedItems[0]?.reason).toBe('auto_resolved');
  });
  it('ranks pr_ready_to_merge ahead of pr_merged_cleanup in both reconcileEventInbox and compareEventInboxItems', () => {
    const cards: SessionCard[] = [
      makeCard({
        sessionId: 'merged-newer',
        label: 'Merged PR Newer',
        updatedAt: '2026-12-14T11:00:00.000Z',
        hasPrMergedPendingCleanup: true,
        prSummary: {
          kind: 'merged',
          prNumber: 20901,
          needsAction: false,
          mergedPendingCleanup: true,
        },
      }),
      makeCard({
        sessionId: 'ready-older',
        label: 'Ready To Merge Older',
        updatedAt: '2026-12-14T09:00:00.000Z',
        prSummary: {
          kind: 'mergeReady',
          prNumber: 20902,
          needsAction: false,
          mergedPendingCleanup: false,
        },
      }),
    ];
    const state = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards,
      ackMap: {},
      now: Date.parse('2026-12-14T12:00:00.000Z'),
    });
    const inbox = selectTabItems(state, 'inbox');
    expect(inbox.map((item) => item.kind)).toEqual([
      'pr_ready_to_merge',
      'pr_merged_cleanup',
    ]);
    expect(inbox[0]?.severity).toBe('p1');
    expect(inbox[1]?.severity).toBe('p2');
    // KIND_RANK alone also keeps pr_ready_to_merge ahead even under equal severity.
    const sameSevReady = { ...inbox[0]!, severity: 'p2' as const };
    const sameSevMerged = { ...inbox[1]!, severity: 'p2' as const };
    expect(compareEventInboxItems(sameSevReady, sameSevMerged)).toBeLessThan(0);
    expect(compareEventInboxItems(sameSevMerged, sameSevReady)).toBeGreaterThan(
      0,
    );
  });

  it('includes headSha in pr_attention fingerprint and wakes back up when a new commit fails CI again', () => {
    writeInboxAckMap({});
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const prUrl = 'https://github.com/org/repo/pull/77';

    const sessionOnA = {
      sessionId: 'ci-session',
      workspaceCwd: '/repo',
      prs: [
        {
          number: 77,
          url: prUrl,
          state: 'open' as const,
          activity: {
            headSha: shaA,
            observedAt: '2026-12-25T10:00:00.000Z',
            checks: 'failing' as const,
            failingChecksTotal: 1,
          },
        },
      ],
    };

    // Unrelated PR URL must not acknowledge PR #77.
    expect(
      acknowledgeSessionPrEventInEventInbox(sessionOnA, {
        prUrl: 'https://github.com/org/repo/pull/999',
        now: 1000,
      }),
    ).toBe(false);
    expect(readInboxAckMap()).toEqual({});

    expect(
      acknowledgeSessionPrEventInEventInbox(sessionOnA, {
        prUrl,
        now: 1000,
      }),
    ).toBe(true);
    // Repeat call for the same fingerprint is a no-op.
    expect(
      acknowledgeSessionPrEventInEventInbox(sessionOnA, {
        prUrl,
        now: 2000,
      }),
    ).toBe(false);

    const ackMap = readInboxAckMap();
    const id = makeEventInboxId('/repo\0ci-session', 'pr_attention');
    expect(ackMap[id]?.fingerprint).toBe(
      `pr:github.com/org/repo#77:failingCi:1:${shaA}`,
    );

    const cardOnA = makeCard({
      sessionId: 'ci-session',
      workspaceCwd: '/repo',
      hasPrNeedsAction: true,
      prSummary: {
        kind: 'failingCi',
        prNumber: 77,
        prUrl,
        headSha: shaA,
        count: 1,
        needsAction: true,
        mergedPendingCleanup: false,
      },
    });
    const resolvedOnA = reconcileEventInbox(
      createInitialEventInboxEngineState(),
      { cards: [cardOnA], ackMap, now: 1500 },
    );
    expect(selectTabItems(resolvedOnA, 'inbox')).toEqual([]);
    expect(selectTabItems(resolvedOnA, 'resolved')).toHaveLength(1);

    // New commit shaB failing 1 check wakes pr_attention back into Inbox.
    const cardOnB = makeCard({
      ...cardOnA,
      prSummary: { ...cardOnA.prSummary!, headSha: shaB },
    });
    const wokenOnB = reconcileEventInbox(resolvedOnA, {
      cards: [cardOnB],
      ackMap,
      now: 2500,
    });
    const inboxOnB = selectTabItems(wokenOnB, 'inbox');
    expect(inboxOnB).toHaveLength(1);
    expect(inboxOnB[0]?.fingerprint).toBe(
      `pr:github.com/org/repo#77:failingCi:1:${shaB}`,
    );
    writeInboxAckMap({});
  });
});
