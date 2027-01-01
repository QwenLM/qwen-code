/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  indexAutofixPrWatches,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import {
  classifyOpenPrFleet,
  type WatchFleetPrActivityInput,
} from './watch-fleet-model';
import type { AutofixFleetAuditEntry } from './watch-fleet-audit';
import {
  WATCH_FLEET_TRIAGE_ORDER,
  compareWatchFleetTriagePriority,
  getWatchFleetTriagePriority,
  type WatchFleetTriageInput,
} from './watch-fleet-priority';

function makeWatchEntry(
  over: Partial<DaemonAutofixPrWatch> = {},
): IndexedAutofixPrWatch {
  const watch: DaemonAutofixPrWatch = {
    pr: 42,
    repo: 'acme/widgets',
    host: 'github.com',
    url: 'https://github.com/acme/widgets/pull/42',
    headRefName: 'fix/ci',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'sess-1',
    preparedAt: null,
    lastCheck: '2026-12-15T00:00:00Z',
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
    ...over,
  };
  const lists = new Map([['', { available: true, watches: [watch] }]]);
  const indexed = indexAutofixPrWatches(lists, new Map([['', '/repo']]));
  return [...indexed.values()][0]!;
}

describe('watch fleet triage priority', () => {
  it('orders priorities as requested, keeping terminal states last', () => {
    expect(WATCH_FLEET_TRIAGE_ORDER).toEqual([
      'approved_blocked',
      'needs_human',
      'watch_abnormal',
      'pr_problem',
      'executing',
      'waiting',
      'healthy',
      'terminal',
    ]);
  });

  it('flags approved PRs with a known remaining blocker', () => {
    for (const activity of [
      { reviewDecision: 'APPROVED', checks: 'failing' },
      { reviewDecision: 'approved', checks: 'pending' },
      {
        reviewDecision: 'approved',
        unresolvedReviewThreads: 1,
      },
      { reviewDecision: 'approved', mergeable: 'conflicting' },
      { reviewDecision: 'approved', mergeStateStatus: 'blocked' },
      { reviewDecision: 'approved', mergeStateStatus: 'BEHIND' },
      { reviewDecision: 'approved', mergeStateStatus: 'unstable' },
      { reviewDecision: 'approved', mergeStateStatus: 'draft' },
      { reviewDecision: 'approved', isDraft: true },
    ] satisfies WatchFleetPrActivityInput[]) {
      expect(getWatchFleetTriagePriority({ activity })).toBe(
        'approved_blocked',
      );
    }

    // Approval without a known blocker, or unknown/missing fields, stays healthy.
    expect(
      getWatchFleetTriagePriority({
        activity: {
          reviewDecision: 'approved',
          checks: 'passing',
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          unresolvedReviewThreads: 0,
        },
      }),
    ).toBe('healthy');
    expect(
      getWatchFleetTriagePriority({
        activity: { reviewDecision: 'approved' },
      }),
    ).toBe('healthy');
    expect(
      getWatchFleetTriagePriority({
        activity: {
          reviewDecision: 'approved',
          mergeable: 'unknown',
          mergeStateStatus: 'unknown',
          checks: 'none',
        },
      }),
    ).toBe('healthy');

    // Without an approved review, a failing PR is a PR problem, not approved_blocked.
    expect(
      getWatchFleetTriagePriority({ activity: { checks: 'failing' } }),
    ).toBe('pr_problem');
  });

  it('splits explicit human work, watch anomalies, and PR problems into their own tiers', () => {
    expect(getWatchFleetTriagePriority({ needsHumanCount: 1 })).toBe(
      'needs_human',
    );
    expect(getWatchFleetTriagePriority({ bucket: 'needs_human' })).toBe(
      'needs_human',
    );
    expect(
      getWatchFleetTriagePriority({
        fleetItem: {
          state: 'blocked',
          needsHuman: true,
          needsHumanCount: 1,
        },
      }),
    ).toBe('needs_human');
    expect(
      getWatchFleetTriagePriority({
        watchEntry: makeWatchEntry({
          fix: { attempt: '1', startedAt: null, fresh: false },
        }),
      }),
    ).toBe('needs_human');

    expect(getWatchFleetTriagePriority({ fleetState: 'blocked' })).toBe(
      'watch_abnormal',
    );
    expect(getWatchFleetTriagePriority({ fleetState: 'failed' })).toBe(
      'watch_abnormal',
    );
    expect(
      getWatchFleetTriagePriority({
        watchEntry: { phase: 'idle', needsHumanCount: 0 },
      }),
    ).toBe('watch_abnormal');
    expect(
      getWatchFleetTriagePriority({
        watchEntry: { phase: 'unscheduled', needsHumanCount: 0 },
      }),
    ).toBe('watch_abnormal');
    // No watch at all is not a watch anomaly.
    expect(getWatchFleetTriagePriority({ bucket: 'unwatched' })).toBe(
      'healthy',
    );

    for (const input of [
      { hasConflict: true },
      { activity: { checks: 'failing' } },
      { activity: { reviewDecision: 'changes_requested' } },
      { activity: { mergeable: 'conflicting' } },
      { activity: { mergeStateStatus: 'dirty' } },
    ] satisfies WatchFleetTriageInput[]) {
      expect(getWatchFleetTriagePriority(input)).toBe('pr_problem');
    }
    // Pending checks, unknown mergeability, and review_required are not failures.
    expect(
      getWatchFleetTriagePriority({
        activity: {
          checks: 'pending',
          reviewDecision: 'review_required',
          mergeable: 'unknown',
          mergeStateStatus: 'unknown',
        },
      }),
    ).toBe('healthy');

    // Explicit human work and watch anomalies outrank PR problems.
    expect(
      getWatchFleetTriagePriority({
        activity: { checks: 'failing' },
        needsHumanCount: 1,
      }),
    ).toBe('needs_human');
    expect(
      getWatchFleetTriagePriority({
        activity: { checks: 'failing' },
        fleetState: 'failed',
      }),
    ).toBe('watch_abnormal');
  });

  it('treats an applicable audit needs_human as human work and ignores stale audit entries', () => {
    const headSha = 'a'.repeat(40);
    const auditEntry = {
      prKey: 'github.com/acme/widgets#42',
      sessionId: 'audit-session',
      workspaceCwd: '/repo',
      phase: 'needs_human',
      targetHeadSha: headSha,
      openEndedCleanRounds: 0,
      requiredCleanRounds: 1,
      totalRounds: 0,
      maxAuditRounds: 1,
      adversarialPassed: false,
      updatedAt: '2026-12-15T00:00:00Z',
    } satisfies AutofixFleetAuditEntry;
    expect(getWatchFleetTriagePriority({ auditEntry, headSha })).toBe(
      'needs_human',
    );
    expect(
      getWatchFleetTriagePriority({
        auditEntry,
        headSha: 'b'.repeat(40),
      }),
    ).toBe('healthy');
    expect(
      getWatchFleetTriagePriority({
        auditEntry,
        activity: { headSha: 'b'.repeat(40) },
      }),
    ).toBe('healthy');
    expect(
      compareWatchFleetTriagePriority(
        { auditEntry, headSha },
        { fleetState: 'failed' },
      ),
    ).toBeLessThan(0);
  });

  it('classifies executing, waiting, healthy, and terminal states', () => {
    expect(getWatchFleetTriagePriority({ bucket: 'fixing' })).toBe('executing');
    expect(getWatchFleetTriagePriority({ bucket: 'auditing' })).toBe(
      'executing',
    );
    expect(getWatchFleetTriagePriority({ fleetState: 'running' })).toBe(
      'executing',
    );
    expect(
      getWatchFleetTriagePriority({
        watchEntry: { phase: 'fixing', needsHumanCount: 0 },
      }),
    ).toBe('executing');

    expect(getWatchFleetTriagePriority({ bucket: 'queued' })).toBe('waiting');
    expect(getWatchFleetTriagePriority({ isQueued: true })).toBe('waiting');
    expect(getWatchFleetTriagePriority({ pendingStart: true })).toBe('waiting');
    expect(getWatchFleetTriagePriority({ fleetState: 'queued' })).toBe(
      'waiting',
    );

    expect(getWatchFleetTriagePriority({ bucket: 'ready_to_merge' })).toBe(
      'healthy',
    );
    expect(
      getWatchFleetTriagePriority({
        watchEntry: { phase: 'watching', needsHumanCount: 0 },
      }),
    ).toBe('healthy');

    // Terminal states stay last even when their activity still looks actionable.
    for (const input of [
      { prState: 'merged' },
      { prState: 'closed' },
      {
        prState: 'MERGED',
        activity: { reviewDecision: 'approved', checks: 'failing' },
      },
      {
        watchEntry: { phase: 'ended', needsHumanCount: 0 },
        needsHumanCount: 2,
      },
      {
        watchEntry: { phase: 'merged', needsHumanCount: 0 },
        hasConflict: true,
      },
      { fleetState: 'ended' },
    ] satisfies WatchFleetTriageInput[]) {
      expect(getWatchFleetTriagePriority(input)).toBe('terminal');
    }
  });

  it('sorts by tier with a stable comparator', () => {
    const items: Array<WatchFleetTriageInput & { id: string }> = [
      { id: 'terminal', watchEntry: { phase: 'ended', needsHumanCount: 0 } },
      { id: 'healthy-b', bucket: 'watching' },
      {
        id: 'approved',
        activity: { reviewDecision: 'approved', checks: 'failing' },
      },
      { id: 'healthy-a', bucket: 'ready_to_merge' },
      { id: 'executing', bucket: 'fixing' },
      { id: 'human', needsHumanCount: 1 },
      { id: 'waiting', pendingStart: true },
      { id: 'problem', activity: { checks: 'failing' } },
      { id: 'abnormal', fleetState: 'failed' },
    ];
    const sorted = [...items].sort(compareWatchFleetTriagePriority);
    expect(sorted.map((item) => item.id)).toEqual([
      'approved',
      'human',
      'abnormal',
      'problem',
      'executing',
      'waiting',
      'healthy-b',
      'healthy-a',
      'terminal',
    ]);
    expect(
      compareWatchFleetTriagePriority(
        { bucket: 'watching' },
        { bucket: 'ready_to_merge' },
      ),
    ).toBe(0);
  });

  it('accepts classified fleet items from the three live sources', () => {
    const classified = classifyOpenPrFleet(
      [
        {
          prNumber: 1,
          prUrl: 'https://github.com/acme/widgets/pull/1',
          prState: 'open',
          activity: {
            reviewDecision: 'approved',
            checks: 'failing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
        {
          prNumber: 2,
          prUrl: 'https://github.com/acme/widgets/pull/2',
          prState: 'open',
          fleetItem: { prKey: 'github.com/acme/widgets#2', state: 'running' },
        },
        {
          prNumber: 3,
          prUrl: 'https://github.com/acme/widgets/pull/3',
          prState: 'open',
          watchEntry: makeWatchEntry({
            pr: 3,
            url: 'https://github.com/acme/widgets/pull/3',
            ended: { at: '2026-12-15T00:00:00Z', reason: 'cleanup' },
          }),
        },
      ],
      true,
    );
    expect(
      [...classified]
        .sort((a, b) => a.prNumber - b.prNumber)
        .map((item) => [item.prNumber, getWatchFleetTriagePriority(item)]),
    ).toEqual([
      [1, 'approved_blocked'],
      [2, 'executing'],
      [3, 'terminal'],
    ]);

    const sorted = [...classified].sort(compareWatchFleetTriagePriority);
    expect(sorted.map((item) => item.prNumber)).toEqual([1, 2, 3]);
  });
});
