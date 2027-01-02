/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { subSessionSummaryKey } from '../panels/sub-session-fleet-model';
import type { SessionCard } from './overview-model';
import {
  buildSubSessionFollowUpRequest,
  buildSubSessionRows,
  collectActiveSubSessionParentKeys,
  collectSubSessionTaskLookupPlan,
  countSubSessionFilters,
  filterSubSessionRowsBySearch,
  filteredSubSessionRows,
  getSubSessionFollowUpAvailability,
  groupSubSessionRows,
  matchesSubSessionFilter,
  type SubSessionFollowUpPolicy,
  type SubSessionParentTaskSnapshot,
} from './sub-sessions-overview-model';

function makeCard(
  overrides: Partial<SessionCard> & { sessionId: string; workspaceCwd: string },
): SessionCard {
  return {
    label: overrides.sessionId,
    status: 'idle',
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

let taskCounter = 0;
function makeTask(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> & {
    sessionId: string;
    workspaceCwd: string;
  },
): DaemonSessionSubSessionTaskStatus {
  taskCounter += 1;
  return {
    kind: 'session',
    id: `task-${taskCounter}`,
    label: overrides.label ?? overrides.sessionId,
    status: 'running',
    startTime: 1000,
    runtimeMs: 100,
    byPerson: true,
    ...overrides,
  };
}

function readySnapshot(
  tasks: readonly DaemonSessionSubSessionTaskStatus[],
): SubSessionParentTaskSnapshot {
  return { state: 'ready', tasks, updatedAt: 1 };
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const FOLLOW_UP_POLICY: SubSessionFollowUpPolicy = {
  sendSupported: true,
  sendDaemonSupported: true,
  connected: true,
  callerSessionId: 'caller-session',
  callerWorkspaceCwd: '/ws/a',
};

describe('sub-sessions-overview-model lookup plan', () => {
  it('prioritizes parents referenced by catalog children and bounds discovery by budget', () => {
    const cards = [
      makeCard({ sessionId: 'parent-a', workspaceCwd: '/ws/a' }),
      makeCard({ sessionId: 'parent-b', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'parent-idle',
        workspaceCwd: '/ws/a',
        isLive: false,
      }),
      makeCard({ sessionId: 'parent-live', workspaceCwd: '/ws/a' }),
      makeCard({
        sessionId: 'child-a',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-a',
      }),
      makeCard({
        sessionId: 'child-b',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-b',
      }),
    ];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET, 2);
    expect(plan.referencedParentCount).toBe(2);
    expect(plan.parents.map((parent) => parent.sessionId).sort()).toEqual([
      'parent-a',
      'parent-b',
    ]);
    expect(plan.budgetExcludedParentKeys.size).toBe(0);
    expect(plan.skippedDiscoveryCount).toBe(1);

    const tight = collectSubSessionTaskLookupPlan(cards, EMPTY_SET, 1);
    expect(tight.parents).toHaveLength(1);
    expect(tight.budgetExcludedParentKeys.size).toBe(1);
    expect(tight.skippedDiscoveryCount).toBe(1);

    const discovery = collectSubSessionTaskLookupPlan(
      [
        makeCard({ sessionId: 'parent-a', workspaceCwd: '/ws/a' }),
        makeCard({ sessionId: 'parent-b', workspaceCwd: '/ws/a' }),
        makeCard({
          sessionId: 'child-a',
          workspaceCwd: '/ws/a',
          parentSessionId: 'parent-a',
        }),
      ],
      EMPTY_SET,
      2,
    );
    expect(discovery.parents.map((parent) => parent.sessionId)).toEqual([
      'parent-a',
      'parent-b',
    ]);
  });

  it('marks parent ids that exist in multiple workspaces as ambiguous', () => {
    const cards = [
      makeCard({ sessionId: 'shared-parent', workspaceCwd: '/ws/a' }),
      makeCard({ sessionId: 'shared-parent', workspaceCwd: '/ws/b' }),
      makeCard({
        sessionId: 'child',
        workspaceCwd: '/ws/a',
        parentSessionId: 'shared-parent',
      }),
    ];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET, 10);
    expect(plan.ambiguousParentSessionIds.has('shared-parent')).toBe(true);
    expect(plan.parents).toEqual([]);
    expect(collectActiveSubSessionParentKeys(cards, EMPTY_SET).size).toBe(0);
  });

  it('skips excluded workspaces for discovery and active keys', () => {
    const cards = [
      makeCard({ sessionId: 'parent-a', workspaceCwd: '/ws/a' }),
      makeCard({ sessionId: 'parent-b', workspaceCwd: '/ws/b' }),
      makeCard({
        sessionId: 'child-a',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-a',
        status: 'running',
      }),
    ];
    const plan = collectSubSessionTaskLookupPlan(cards, new Set(['/ws/b']), 10);
    expect(plan.parents.map((parent) => parent.sessionId).sort()).toEqual([
      'parent-a',
    ]);
    expect([
      ...collectActiveSubSessionParentKeys(cards, new Set(['/ws/b'])),
    ]).toEqual([expect.stringContaining('parent-a')]);
  });
  it('limits lookup plans and active keys to the locked workspace', () => {
    const cards = [
      makeCard({ sessionId: 'parent-a', workspaceCwd: '/ws/a' }),
      makeCard({ sessionId: 'parent-b', workspaceCwd: '/ws/b' }),
      makeCard({
        sessionId: 'child-a',
        workspaceCwd: '/ws/a',
        parentSessionId: 'parent-a',
        status: 'running',
      }),
      makeCard({
        sessionId: 'child-b',
        workspaceCwd: '/ws/b',
        parentSessionId: 'parent-b',
        status: 'running',
      }),
    ];
    const plan = collectSubSessionTaskLookupPlan(
      cards,
      EMPTY_SET,
      undefined,
      '/ws/a',
    );
    expect(plan.parents.map((parent) => parent.sessionId)).toEqual([
      'parent-a',
    ]);
    expect([
      ...collectActiveSubSessionParentKeys(cards, EMPTY_SET, '/ws/a'),
    ]).toEqual([expect.stringContaining('parent-a')]);
  });
});

describe('sub-sessions-overview-model rows, isolation and grouping', () => {
  it('filters cross-workspace cards, local tasks and remote rows when locked to one workspace', () => {
    const parent = makeCard({
      sessionId: 'parent-a',
      workspaceCwd: '/ws/a',
      label: 'Parent A',
    });
    const crossCard = makeCard({
      sessionId: 'child-b',
      workspaceCwd: '/ws/b',
      label: 'Child B',
      parentSessionId: 'parent-a',
    });
    const cards = [parent, crossCard];
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0parent-a`,
        readySnapshot([
          makeTask({
            sessionId: 'child-a',
            workspaceCwd: '/ws/a',
            status: 'running',
          }),
          makeTask({
            sessionId: 'child-b',
            workspaceCwd: '/ws/b',
            status: 'running',
          }),
          makeTask({
            sessionId: 'remote-b',
            workspaceCwd: '/ws/b',
            label: 'Remote B',
            daemonLink: 'devbox',
            status: 'running',
          }),
        ]),
      ],
    ]);
    const plan = collectSubSessionTaskLookupPlan(
      cards,
      EMPTY_SET,
      undefined,
      '/ws/a',
    );
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      lockedWorkspaceCwd: '/ws/a',
      snapshots,
      unsupported: false,
      plan,
    });
    expect(rows.map((row) => row.sessionId)).toEqual(['child-a']);
  });

  it('groups multiple parents across isolated workspaces and matches tasks by workspace identity', () => {
    const parentA1 = makeCard({
      sessionId: 'p-a1',
      workspaceCwd: '/ws/a',
      label: 'Parent A1',
    });
    const parentA2 = makeCard({
      sessionId: 'p-a2',
      workspaceCwd: '/ws/a',
      label: 'Parent A2',
    });
    const parentB = makeCard({
      sessionId: 'p-b',
      workspaceCwd: '/ws/b',
      label: 'Parent B',
    });
    const childA1 = makeCard({
      sessionId: 'child-1',
      workspaceCwd: '/ws/a',
      label: 'Child A1',
      parentSessionId: 'p-a1',
      status: 'running',
    });
    const childA2 = makeCard({
      sessionId: 'child-2',
      workspaceCwd: '/ws/a',
      label: 'Child A2',
      parentSessionId: 'p-a2',
      status: 'idle',
    });
    const childB = makeCard({
      sessionId: 'child-3',
      workspaceCwd: '/ws/b',
      label: 'Child B',
      parentSessionId: 'p-b',
      status: 'idle',
    });
    const cards = [parentA1, parentA2, parentB, childA1, childA2, childB];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p-a1`,
        readySnapshot([
          makeTask({
            sessionId: 'child-1',
            workspaceCwd: '/ws/a',
            status: 'completed',
          }),
        ]),
      ],
      [
        `${'/ws/a'}\0p-a2`,
        readySnapshot([
          makeTask({
            sessionId: 'child-2',
            workspaceCwd: '/ws/a',
            status: 'failed',
          }),
        ]),
      ],
      [
        `${'/ws/b'}\0p-b`,
        readySnapshot([
          makeTask({
            sessionId: 'child-3',
            workspaceCwd: '/ws/b',
            status: 'running',
            waitingForInput: true,
          }),
        ]),
      ],
    ]);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots,
      unsupported: false,
      plan,
    });
    expect(rows).toHaveLength(3);

    const groups = groupSubSessionRows(rows);
    expect(groups.map((group) => group.workspaceCwd)).toEqual([
      '/ws/a',
      '/ws/b',
    ]);
    const workspaceA = groups[0]!;
    expect(workspaceA.parentGroups).toHaveLength(2);
    expect(
      workspaceA.parentGroups.map((group) => group.parent.sessionId),
    ).toEqual(['p-a2', 'p-a1']);
    expect(workspaceA.parentGroups[0]!.rows.map((row) => row.label)).toEqual([
      'Child A2',
    ]);
    const workspaceB = groups[1]!;
    expect(workspaceB.parentGroups[0]!.rows[0]!.task.kind).toBe('waiting');
    expect(workspaceB.parentGroups[0]!.parent.workspaceCwd).toBe('/ws/b');
    expect(workspaceB.parentGroups[0]!.rows[0]!.workspaceCwd).toBe('/ws/b');
  });

  it('isolates same session ids in different workspaces and resolves cross-workspace parents uniquely', () => {
    const parentA = makeCard({ sessionId: 'p-a', workspaceCwd: '/ws/a' });
    const parentB = makeCard({ sessionId: 'p-b', workspaceCwd: '/ws/b' });
    const childA = makeCard({
      sessionId: 'shared-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p-a',
    });
    const childB = makeCard({
      sessionId: 'shared-child',
      workspaceCwd: '/ws/b',
      parentSessionId: 'p-b',
    });
    const crossWorkspaceChild = makeCard({
      sessionId: 'cross-child',
      workspaceCwd: '/ws/b',
      parentSessionId: 'p-a',
      label: 'Cross child',
    });
    const cards = [parentA, parentB, childA, childB, crossWorkspaceChild];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p-a`,
        readySnapshot([
          makeTask({
            sessionId: 'shared-child',
            workspaceCwd: '/ws/a',
            status: 'completed',
          }),
        ]),
      ],
      [
        `${'/ws/b'}\0p-b`,
        readySnapshot([
          makeTask({
            sessionId: 'shared-child',
            workspaceCwd: '/ws/b',
            status: 'failed',
          }),
        ]),
      ],
    ]);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots,
      unsupported: false,
      plan,
    });
    const rowA = rows.find(
      (row) => row.sessionId === 'shared-child' && row.workspaceCwd === '/ws/a',
    )!;
    const rowB = rows.find(
      (row) => row.sessionId === 'shared-child' && row.workspaceCwd === '/ws/b',
    )!;
    expect(rowA.task.kind).toBe('completed');
    expect(rowA.parent.sessionId).toBe('p-a');
    expect(rowB.task.kind).toBe('failed');
    expect(rowB.parent.sessionId).toBe('p-b');

    const crossRow = rows.find((row) => row.sessionId === 'cross-child')!;
    expect(crossRow.parent.kind).toBe('known');
    expect(crossRow.parent.workspaceCwd).toBe('/ws/a');
    expect(crossRow.workspaceCwd).toBe('/ws/b');
    expect(crossRow.task.kind).toBe('unknown');
    expect(crossRow.task.unknownReason).toBe('not-recorded');
  });

  it('uses task-record parent attribution for task-only and remote rows', () => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const plan = collectSubSessionTaskLookupPlan([parent], EMPTY_SET);
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p1`,
        readySnapshot([
          makeTask({
            sessionId: 'local-only',
            workspaceCwd: '/ws/b',
            label: 'Local task-only',
            status: 'completed',
          }),
          makeTask({
            sessionId: 'remote-child',
            workspaceCwd: '/remote/ws',
            label: 'Remote child',
            daemonLink: 'devbox',
            workspaceId: 'workspace-1',
            workspaceGeneration: 'gen-1',
            status: 'running',
          }),
        ]),
      ],
    ]);
    const rows = buildSubSessionRows({
      cards: [parent],
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots,
      unsupported: false,
      plan,
    });
    expect(rows).toHaveLength(2);
    const localRow = rows.find((row) => row.sessionId === 'local-only')!;
    expect(localRow.card).toBeUndefined();
    expect(localRow.parent.kind).toBe('known');
    expect(localRow.parent.sessionId).toBe('p1');
    expect(localRow.task.kind).toBe('completed');
    expect(localRow.sessionStatus).toBe('unknown');

    const remoteRow = rows.find((row) => row.sessionId === 'remote-child')!;
    expect(remoteRow.daemonLink).toBe('devbox');
    expect(remoteRow.workspaceId).toBe('workspace-1');
    expect(remoteRow.workspaceGeneration).toBe('gen-1');
    expect(remoteRow.sessionStatus).toBe('unknown');
    expect(remoteRow.task.kind).toBe('running');

    const groups = groupSubSessionRows(rows);
    expect(groups.map((group) => group.key)).toEqual([
      'local\0/ws/b',
      'remote\0devbox\0/remote/ws',
    ]);
  });

  it('keeps session activity separate from task delivery status and reports unknown explicitly', () => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const activeChild = makeCard({
      sessionId: 'active-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      status: 'running',
      hasActivePrompt: true,
    });
    const idleChild = makeCard({
      sessionId: 'idle-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      status: 'idle',
    });
    const plan = collectSubSessionTaskLookupPlan(
      [parent, activeChild, idleChild],
      EMPTY_SET,
    );

    const emptySnapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [`${'/ws/a'}\0p1`, readySnapshot([])],
    ]);
    const rows = buildSubSessionRows({
      cards: [parent, activeChild, idleChild],
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: emptySnapshots,
      unsupported: false,
      plan,
    });
    const activeRow = rows.find((row) => row.sessionId === 'active-child')!;
    expect(activeRow.sessionStatus).toBe('running');
    expect(activeRow.task.kind).toBe('unknown');
    expect(activeRow.task.unknownReason).toBe('not-recorded');
    expect(matchesSubSessionFilter(activeRow, 'running')).toBe(true);
    expect(matchesSubSessionFilter(activeRow, 'error')).toBe(false);

    const idleRow = rows.find((row) => row.sessionId === 'idle-child')!;
    expect(idleRow.task.kind).toBe('unknown');
    expect(matchesSubSessionFilter(idleRow, 'running')).toBe(false);

    const completedRows = buildSubSessionRows({
      cards: [parent, activeChild, idleChild],
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map([
        [
          `${'/ws/a'}\0p1`,
          readySnapshot([
            makeTask({
              sessionId: 'idle-child',
              workspaceCwd: '/ws/a',
              status: 'completed',
            }),
          ]),
        ],
      ]),
      unsupported: false,
      plan,
    });
    const completedIdle = completedRows.find(
      (row) => row.sessionId === 'idle-child',
    )!;
    expect(completedIdle.task.kind).toBe('completed');
    expect(matchesSubSessionFilter(completedIdle, 'running')).toBe(false);
    expect(countSubSessionFilters(completedRows)).toMatchObject({
      all: 2,
      running: 1,
      error: 0,
    });
  });

  it('derives unknown reasons for unsupported, loading, error, budget, ambiguous and missing parents', () => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const child = makeCard({
      sessionId: 'child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
    });
    const ambiguousParentA = makeCard({
      sessionId: 'dup-parent',
      workspaceCwd: '/ws/a',
    });
    const ambiguousParentB = makeCard({
      sessionId: 'dup-parent',
      workspaceCwd: '/ws/b',
    });
    const ambiguousChild = makeCard({
      sessionId: 'ambiguous-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'dup-parent',
    });
    const missingChild = makeCard({
      sessionId: 'missing-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'gone-parent',
    });
    const cards = [
      parent,
      child,
      ambiguousParentA,
      ambiguousParentB,
      ambiguousChild,
      missingChild,
    ];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const baseRow = (
      snapshots: ReadonlyMap<string, SubSessionParentTaskSnapshot>,
      unsupported: boolean,
    ) =>
      buildSubSessionRows({
        cards,
        excludedWorkspaceCwds: EMPTY_SET,
        snapshots,
        unsupported,
        plan,
      }).find((row) => row.sessionId === 'child')!;

    expect(baseRow(new Map(), true).task).toMatchObject({
      kind: 'unknown',
      unknownReason: 'unsupported',
    });
    expect(baseRow(new Map(), false).task).toMatchObject({
      kind: 'unknown',
      unknownReason: 'loading',
    });
    expect(
      baseRow(
        new Map([['/ws/a\0p1', { state: 'error', error: 'boom' }]]),
        false,
      ).task,
    ).toMatchObject({ kind: 'unknown', unknownReason: 'unavailable' });
    expect(
      baseRow(new Map([['/ws/a\0p1', { state: 'loading' }]]), false).task,
    ).toMatchObject({ kind: 'unknown', unknownReason: 'loading' });
    expect(
      baseRow(
        new Map([
          [
            '/ws/a\0p1',
            {
              state: 'loading',
              tasks: [makeTask({ sessionId: 'other', workspaceCwd: '/ws/a' })],
            },
          ],
        ]),
        false,
      ).task,
    ).toMatchObject({ kind: 'unknown', unknownReason: 'loading' });

    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map(),
      unsupported: false,
      plan,
    });
    const ambiguousRow = rows.find(
      (row) => row.sessionId === 'ambiguous-child',
    )!;
    expect(ambiguousRow.parent.kind).toBe('ambiguous');
    expect(ambiguousRow.task.unknownReason).toBe('ambiguous-parent');
    const missingRow = rows.find((row) => row.sessionId === 'missing-child')!;
    expect(missingRow.parent.kind).toBe('missing');
    expect(missingRow.task.unknownReason).toBe('unavailable');
  });

  it('surfaces budget-excluded parent rows as unknown and handles lost contact as unknown', () => {
    const parentA = makeCard({ sessionId: 'p-a', workspaceCwd: '/ws/a' });
    const parentB = makeCard({ sessionId: 'p-b', workspaceCwd: '/ws/a' });
    const childA = makeCard({
      sessionId: 'child-a',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p-a',
    });
    const childB = makeCard({
      sessionId: 'child-b',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p-b',
    });
    const cards = [parentA, parentB, childA, childB];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET, 1);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map(),
      unsupported: false,
      plan,
    });
    const reasonRows = rows.filter((row) => row.task.kind === 'unknown');
    expect(reasonRows.some((row) => row.task.unknownReason === 'budget')).toBe(
      true,
    );

    const lost = makeTask({
      sessionId: 'child-b',
      workspaceCwd: '/ws/a',
      status: 'failed',
      lostContact: true,
    });
    const lostPlan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET, 10);
    const lostRows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map([[`${'/ws/a'}\0p-b`, readySnapshot([lost])]]),
      unsupported: false,
      plan: lostPlan,
    });
    const lostRow = lostRows.find((row) => row.sessionId === 'child-b')!;
    expect(lostRow.task.kind).toBe('unknown');
    expect(lostRow.task.unknownReason).toBe('contact-lost');
    expect(matchesSubSessionFilter(lostRow, 'error')).toBe(true);
  });

  it('reconciles failed and lost-contact overview rows with live recovery summaries', () => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const child = makeCard({
      sessionId: 'child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
    });
    const cards = [parent, child];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p1`,
        readySnapshot([
          makeTask({
            sessionId: 'child',
            workspaceCwd: '/ws/a',
            status: 'failed',
            startTime: 1000,
            endTime: 2000,
          }),
        ]),
      ],
    ]);
    const summaryFor = (
      extra: Partial<DaemonSessionSummary>,
    ): ReadonlyMap<string, DaemonSessionSummary> =>
      new Map([
        [
          subSessionSummaryKey('child', '/ws/a'),
          {
            sessionId: 'child',
            workspaceCwd: '/ws/a',
            ...extra,
          },
        ],
      ]);
    const rowWith = (summaries: ReadonlyMap<string, DaemonSessionSummary>) =>
      buildSubSessionRows({
        cards,
        excludedWorkspaceCwds: EMPTY_SET,
        snapshots,
        unsupported: false,
        plan,
        catalogSummaries: summaries,
      }).find((row) => row.sessionId === 'child')!;

    const recoveredCompleted = rowWith(
      summaryFor({
        hasActivePrompt: false,
        hasTurnError: false,
        recencyAt: new Date(3000).toISOString(),
      }),
    );
    expect(recoveredCompleted.task.kind).toBe('completed');
    expect(matchesSubSessionFilter(recoveredCompleted, 'error')).toBe(false);

    const recoveredRunning = rowWith(
      summaryFor({ hasActivePrompt: true, hasTurnError: false }),
    );
    expect(recoveredRunning.task.kind).toBe('running');
    expect(matchesSubSessionFilter(recoveredRunning, 'error')).toBe(false);

    const lostSnapshot = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p1`,
        readySnapshot([
          makeTask({
            sessionId: 'child',
            workspaceCwd: '/ws/a',
            status: 'failed',
            lostContact: true,
            startTime: 1000,
            endTime: 2000,
          }),
        ]),
      ],
    ]);
    const recoveredLost = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: lostSnapshot,
      unsupported: false,
      plan,
      catalogSummaries: summaryFor({
        hasActivePrompt: false,
        hasTurnError: false,
        recencyAt: new Date(3000).toISOString(),
      }),
    }).find((row) => row.sessionId === 'child')!;
    expect(recoveredLost.task.kind).toBe('completed');
    expect(matchesSubSessionFilter(recoveredLost, 'error')).toBe(false);
  });

  it('keeps interrupted distinct and preserves degraded tracking on running tasks', () => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const tracked = makeCard({
      sessionId: 'tracked-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      status: 'running',
      hasActivePrompt: true,
    });
    const reconnecting = makeCard({
      sessionId: 'reconnect-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      status: 'running',
      hasActivePrompt: true,
    });
    const interrupted = makeCard({
      sessionId: 'interrupted-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      status: 'idle',
    });
    const cards = [parent, tracked, reconnecting, interrupted];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map([
        [
          '/ws/a\0p1',
          readySnapshot([
            makeTask({
              sessionId: 'tracked-child',
              workspaceCwd: '/ws/a',
              status: 'running',
              trackingStatus: 'no-progress',
            }),
            makeTask({
              sessionId: 'reconnect-child',
              workspaceCwd: '/ws/a',
              status: 'running',
              trackingStatus: 'lost-contact',
            }),
            makeTask({
              sessionId: 'interrupted-child',
              workspaceCwd: '/ws/a',
              status: 'interrupted',
            }),
          ]),
        ],
      ]),
      unsupported: false,
      plan,
    });

    const trackedRow = rows.find((row) => row.sessionId === 'tracked-child')!;
    expect(trackedRow.task.kind).toBe('running');
    expect(trackedRow.task.task?.trackingStatus).toBe('no-progress');
    const reconnectingRow = rows.find(
      (row) => row.sessionId === 'reconnect-child',
    )!;
    expect(reconnectingRow.task.kind).toBe('running');
    expect(reconnectingRow.task.task?.trackingStatus).toBe('lost-contact');
    const interruptedRow = rows.find(
      (row) => row.sessionId === 'interrupted-child',
    )!;
    expect(interruptedRow.task.kind).toBe('interrupted');
    expect(interruptedRow.task.task?.status).toBe('interrupted');
    expect(matchesSubSessionFilter(interruptedRow, 'error')).toBe(true);
    expect(countSubSessionFilters(rows)).toMatchObject({
      all: 3,
      running: 2,
      error: 1,
    });
  });

  it('applies triage filters, PR filters, search, and deterministic ordering', () => {
    const parent = makeCard({
      sessionId: 'p1',
      workspaceCwd: '/ws/a',
      label: 'Parent One',
    });
    const waiting = makeCard({
      sessionId: 'waiting-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      label: 'Waiting child',
      status: 'needsApproval',
      gitBranch: 'feature/wait',
    });
    const failed = makeCard({
      sessionId: 'failed-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      label: 'Failed child',
      status: 'idle',
      hasPrNeedsAction: true,
      hasPrMergedPendingCleanup: false,
    });
    const completed = makeCard({
      sessionId: 'completed-child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      label: 'Completed child',
      status: 'idle',
      hasPrMergedPendingCleanup: true,
    });
    const cards = [parent, waiting, failed, completed];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const snapshots = new Map<string, SubSessionParentTaskSnapshot>([
      [
        `${'/ws/a'}\0p1`,
        readySnapshot([
          makeTask({
            sessionId: 'failed-child',
            workspaceCwd: '/ws/a',
            status: 'failed',
          }),
          makeTask({
            sessionId: 'completed-child',
            workspaceCwd: '/ws/a',
            status: 'completed',
          }),
        ]),
      ],
    ]);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots,
      unsupported: false,
      plan,
    });
    const counts = countSubSessionFilters(rows);
    expect(counts).toEqual({
      all: 3,
      running: 0,
      waiting: 1,
      error: 1,
      prAttention: 1,
      prMerged: 1,
    });
    expect(
      filteredSubSessionRows(rows, 'waiting').map((row) => row.sessionId),
    ).toEqual(['waiting-child']);
    expect(
      filteredSubSessionRows(rows, 'error').map((row) => row.sessionId),
    ).toEqual(['failed-child']);
    expect(
      filteredSubSessionRows(rows, 'prMerged').map((row) => row.sessionId),
    ).toEqual(['completed-child']);
    expect(
      filterSubSessionRowsBySearch(rows, 'feature/wait').map(
        (row) => row.sessionId,
      ),
    ).toEqual(['waiting-child']);
    expect(
      filterSubSessionRowsBySearch(rows, 'Parent One').map(
        (row) => row.sessionId,
      ),
    ).toHaveLength(3);

    const groups = groupSubSessionRows(rows);
    expect(groups[0]!.parentGroups[0]!.rows.map((row) => row.label)).toEqual([
      'Waiting child',
      'Failed child',
      'Completed child',
    ]);
  });
});

describe('sub-sessions-overview-model follow-up policy', () => {
  const buildRow = (
    cardOverrides: Partial<SessionCard>,
    taskOverrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
  ) => {
    const parent = makeCard({ sessionId: 'p1', workspaceCwd: '/ws/a' });
    const child = makeCard({
      sessionId: 'child',
      workspaceCwd: '/ws/a',
      parentSessionId: 'p1',
      ...cardOverrides,
    });
    const cards = [parent, child];
    const plan = collectSubSessionTaskLookupPlan(cards, EMPTY_SET);
    const rows = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: EMPTY_SET,
      snapshots: new Map([
        [
          `${'/ws/a'}\0p1`,
          readySnapshot([
            makeTask({
              sessionId: child.sessionId,
              workspaceCwd: child.workspaceCwd,
              ...taskOverrides,
            }),
          ]),
        ],
      ]),
      unsupported: false,
      plan,
    });
    const targetSessionId = taskOverrides.sessionId ?? child.sessionId;
    return rows.find((row) => row.sessionId === targetSessionId)!;
  };

  it('builds local and cross-workspace follow-up requests', () => {
    const sameWorkspace = buildRow({});
    expect(
      buildSubSessionFollowUpRequest(sameWorkspace, FOLLOW_UP_POLICY, 'next'),
    ).toEqual({ prompt: 'next', targetSessionId: 'child' });

    const crossWorkspace = buildRow({ workspaceCwd: '/ws/b' });
    expect(
      buildSubSessionFollowUpRequest(crossWorkspace, FOLLOW_UP_POLICY, 'next'),
    ).toEqual({
      prompt: 'next',
      targetSessionId: 'child',
      workspace: '/ws/b',
    });

    const remote = buildRow(
      {},
      {
        sessionId: 'remote-child',
        workspaceCwd: '/remote/ws',
        daemonLink: 'devbox',
        workspaceId: 'w1',
        workspaceGeneration: 'g1',
      },
    );
    expect(
      buildSubSessionFollowUpRequest(
        remote,
        { ...FOLLOW_UP_POLICY, callerSessionId: 'p1' },
        'next',
      ),
    ).toEqual({
      prompt: 'next',
      daemon: 'devbox',
      workspace: '/remote/ws',
      targetSessionId: 'remote-child',
    });
  });

  it('blocks follow-up when capability, caller, lock, self, or linked checks fail', () => {
    const local = buildRow({});
    expect(
      getSubSessionFollowUpAvailability(local, {
        ...FOLLOW_UP_POLICY,
        sendSupported: false,
      }),
    ).toEqual({ available: false, reason: 'capability-missing' });
    expect(
      getSubSessionFollowUpAvailability(local, {
        ...FOLLOW_UP_POLICY,
        connected: false,
      }),
    ).toEqual({ available: false, reason: 'no-caller-session' });
    expect(
      getSubSessionFollowUpAvailability(local, {
        ...FOLLOW_UP_POLICY,
        callerSessionId: 'child',
      }),
    ).toEqual({ available: false, reason: 'self-target' });

    const crossWorkspace = buildRow({ workspaceCwd: '/ws/b' });
    expect(
      getSubSessionFollowUpAvailability(crossWorkspace, {
        ...FOLLOW_UP_POLICY,
        lockedWorkspaceCwd: '/ws/a',
      }),
    ).toEqual({ available: false, reason: 'workspace-locked' });

    const remote = buildRow(
      {},
      {
        sessionId: 'remote-child',
        workspaceCwd: '/remote/ws',
        daemonLink: 'devbox',
      },
    );
    expect(
      getSubSessionFollowUpAvailability(remote, {
        ...FOLLOW_UP_POLICY,
        sendDaemonSupported: false,
      }),
    ).toEqual({ available: false, reason: 'linked-capability-missing' });
    expect(
      getSubSessionFollowUpAvailability(remote, {
        ...FOLLOW_UP_POLICY,
        lockedWorkspaceCwd: '/ws/a',
      }),
    ).toEqual({ available: false, reason: 'workspace-locked' });
    expect(
      buildSubSessionFollowUpRequest(remote, FOLLOW_UP_POLICY, '   '),
    ).toBeUndefined();
    expect(
      getSubSessionFollowUpAvailability(remote, {
        ...FOLLOW_UP_POLICY,
        callerSessionId: 'p1',
      }),
    ).toEqual({ available: true });
    expect(getSubSessionFollowUpAvailability(remote, FOLLOW_UP_POLICY)).toEqual(
      { available: false, reason: 'remote-unavailable' },
    );
  });
});
