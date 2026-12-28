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
  DEFAULT_WATCH_FLEET_PREFERENCES,
  WATCH_FLEET_PREFS_STORAGE_KEY,
  classifyOpenPrFleet,
  classifyPrDecisionBucket,
  indexFleetItemsByPrKey,
  loadWatchFleetPreferences,
  matchesWatchFleetFilter,
  parseAutofixPrFleetSnapshot,
  saveWatchFleetPreferences,
  selectBatchWatchTargets,
  summarizeWatchFleetBuckets,
} from './watch-fleet-model';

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

describe('watch health', () => {
  it.each([
    'initializing',
    'watching',
    'fixing',
    'degraded',
    'stalled',
    'needs_human',
    'paused',
    'completed',
    undefined,
  ] as const)('does not batch restart a scheduled watch (%s)', (health) => {
    const watchEntry = makeWatchEntry({ health, checkedRecently: false });
    const items = classifyOpenPrFleet(
      [
        {
          prUrl: watchEntry.watch.url,
          prNumber: 42,
          watchEntry,
          prState: 'open',
        },
      ],
      true,
    );
    expect(items).toHaveLength(1);
    expect(selectBatchWatchTargets(items)).toEqual([]);
    if (health && items.length) expect(items[0]?.isAutonomous).toBe(false);
  });

  it('prefers the derived fixing phase when paused health reports a fresh fix', () => {
    const watchEntry = makeWatchEntry({
      health: 'paused',
      fix: { attempt: 'a1', startedAt: '2026-12-15T00:00:00Z', fresh: true },
    });
    expect(watchEntry.phase).toBe('fixing');
    const [item] = classifyOpenPrFleet([
      {
        prUrl: watchEntry.watch.url,
        prNumber: 42,
        watchEntry,
        prState: 'open',
      },
    ]);
    expect(item?.bucket).toBe('fixing');
    expect(item?.isActivelyWatched).toBe(true);
  });
});

describe('Strict watch readiness', () => {
  const watchEntry = makeWatchEntry({ strict: true });
  const activity = {
    reviewDecision: 'approved',
    checks: 'passing',
    mergeable: 'mergeable',
    unresolvedReviewThreads: 0,
  };
  const clean = {
    phase: 'clean',
    sessionId: 'sess-1',
    strict: true,
    auditedHeadSha: watchEntry.watch.headSha,
    realEnv: { status: 'passed', evidence: 'Chromium 12/12' },
  };
  const snapshot = (entry: unknown) =>
    parseAutofixPrFleetSnapshot({
      v: 1,
      items: [],
      auditStates: { 'github.com/acme/widgets#42': entry },
    })?.auditStates?.['github.com/acme/widgets#42'];
  const classify = (entry: unknown, changes = {}) =>
    classifyPrDecisionBucket({
      watchEntry,
      activity: { ...activity, ...changes },
      auditEntry: snapshot(entry),
    });
  it('requires strict proof for this HEAD and retains conflicting clone heads', () => {
    const strictWatch = makeWatchEntry({
      strict: true,
      headSha: 'b'.repeat(40),
    }).watch;
    const lists = new Map([
      ['a', { available: true, watches: [makeWatchEntry().watch] }],
      ['b', { available: true, watches: [strictWatch] }],
    ]);
    const cloneDirs = new Map([
      ['a', '/a'],
      ['b', '/b'],
    ]);
    const [entry] = indexAutofixPrWatches(lists, cloneDirs).values();
    expect(entry).toMatchObject({
      strictInOtherClone: true,
      cloneHeadMismatch: true,
    });
    expect(
      classifyPrDecisionBucket({
        watchEntry: entry,
        activity,
        auditEntry: snapshot(clean),
      }),
    ).not.toBe('ready_to_merge');

    expect(
      classify({
        ...clean,
        realEnv: { status: 'not_applicable', evidence: 'Documentation only' },
      }),
    ).toBe('ready_to_merge');
    expect(classify(clean)).toBe('ready_to_merge');
    expect(
      classify({ ...clean, auditedHeadSha: 'old' }, { headSha: 'old' }),
    ).not.toBe('ready_to_merge');
    expect(classify(clean, { headSha: '' })).not.toBe('ready_to_merge');
    expect(classify({ ...clean, phase: 'real_verification' })).toBe('auditing');
    for (const entry of [
      undefined,
      { ...clean, strict: false },
      { ...clean, phase: 'error' },
      {
        ...clean,
        auditedHeadSha: undefined,
        targetHeadSha: watchEntry.watch.headSha,
      },
      { ...clean, auditedHeadSha: 'stale' },
      { ...clean, realEnv: undefined },
      { ...clean, realEnv: { status: 'passed', evidence: '  ' } },
      ...['failed', 'blocked', 'inconclusive', 'invalid'].map((status) => ({
        ...clean,
        realEnv: { status, evidence: 'note' },
      })),
    ])
      expect(classify(entry)).not.toBe('ready_to_merge');
    for (const change of [{ headSha: 'new' }, { checks: 'failing' }])
      expect(classify(clean, change)).not.toBe('ready_to_merge');
  });
});

describe('watch-fleet-model preferences persistence', () => {
  it('defaults to auto mode without auditOnStart and round-trips through storage', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(loadWatchFleetPreferences(storage)).toEqual(
      DEFAULT_WATCH_FLEET_PREFERENCES,
    );

    saveWatchFleetPreferences({ mode: 'ask', auditOnStart: true }, storage);
    expect(store.get(WATCH_FLEET_PREFS_STORAGE_KEY)).toBe(
      JSON.stringify({ mode: 'ask', auditOnStart: true }),
    );
    expect(loadWatchFleetPreferences(storage)).toEqual({
      mode: 'ask',
      auditOnStart: true,
    });
  });

  it('recovers gracefully from malformed JSON or throwing storage', () => {
    expect(
      loadWatchFleetPreferences({
        getItem: () => '{invalid-json',
      }),
    ).toEqual(DEFAULT_WATCH_FLEET_PREFERENCES);

    expect(
      loadWatchFleetPreferences({
        getItem: () => {
          throw new Error('SecurityError');
        },
      }),
    ).toEqual(DEFAULT_WATCH_FLEET_PREFERENCES);

    expect(() =>
      saveWatchFleetPreferences(
        { mode: 'auto', auditOnStart: false },
        {
          setItem: () => {
            throw new Error('QuotaExceededError');
          },
        },
      ),
    ).not.toThrow();
  });
});

describe('parseAutofixPrFleetSnapshot', () => {
  it('parses valid Slice 3 fleet snapshots and indexes items by canonical PR key', () => {
    const parsed = parseAutofixPrFleetSnapshot({
      paused: false,
      running: 2,
      maxConcurrent: 4,
      queued: 1,
      updatedAt: '2026-12-15T01:00:00Z',
      items: [
        {
          prUrl: 'https://github.com/Acme/Widgets/pull/101/files',
          prNumber: 101,
          state: 'fixing',
          autonomous: true,
          sessionId: 'sess-101',
        },
        {
          repo: 'acme/widgets',
          pr: 102,
          status: 'queued',
          queuePosition: 1,
          mode: 'ask',
        },
        {
          prUrl: 'https://github.com/acme/widgets/pull/103',
          state: 'blocked',
          needsHuman: true,
          reason: 'Merge conflict requires manual resolution',
        },
      ],
    });

    expect(parsed).toEqual({
      paused: false,
      running: 2,
      maxConcurrent: 4,
      queued: 1,
      updatedAt: '2026-12-15T01:00:00Z',
      items: [
        {
          prKey: 'github.com/acme/widgets#101',
          prNumber: 101,
          prUrl: 'https://github.com/Acme/Widgets/pull/101',
          state: 'fixing',
          autonomous: true,
          sessionId: 'sess-101',
        },
        {
          prKey: 'github.com/acme/widgets#102',
          prNumber: 102,
          repo: 'acme/widgets',
          state: 'queued',
          queuePosition: 1,
          autonomous: false,
        },
        {
          prKey: 'github.com/acme/widgets#103',
          prNumber: 103,
          prUrl: 'https://github.com/acme/widgets/pull/103',
          state: 'blocked',
          needsHuman: true,
          reason: 'Merge conflict requires manual resolution',
        },
      ],
    });

    const indexed = indexFleetItemsByPrKey(parsed);
    expect(indexed.get('github.com/acme/widgets#102')?.queuePosition).toBe(1);
    expect(indexed.get('github.com/acme/widgets#103')?.needsHuman).toBe(true);
  });

  it('normalizes the real Slice 3 gate snapshot shape', () => {
    const parsed = parseAutofixPrFleetSnapshot({
      v: 1,
      paused: true,
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
      running: [
        {
          prKey: 'github.com/Acme/Widgets#9',
          sessionId: 'sess-9',
          workspaceCwd: '/ws',
          startedAt: '2026-12-15T01:00:00Z',
        },
      ],
      queued: [
        {
          prKey: 'github.com/acme/widgets#10',
          sessionId: 'sess-10',
          workspaceCwd: '/ws',
          enqueuedAt: '2026-12-15T01:00:01Z',
          reason: 'ci_failure',
        },
        {
          prKey: 'github.com/acme/widgets#11',
          sessionId: 'sess-11',
          workspaceCwd: '/ws',
          enqueuedAt: '2026-12-15T01:00:02Z',
          reason: 'merge_conflict',
        },
      ],
    });
    expect(parsed).toEqual({
      paused: true,
      running: 1,
      maxConcurrent: 2,
      queued: 2,
      items: [
        {
          prKey: 'github.com/acme/widgets#9',
          prNumber: 9,
          prUrl: 'https://github.com/Acme/Widgets/pull/9',
          sessionId: 'sess-9',
          workspaceCwd: '/ws',
          state: 'running',
        },
        {
          prKey: 'github.com/acme/widgets#10',
          prNumber: 10,
          prUrl: 'https://github.com/acme/widgets/pull/10',
          sessionId: 'sess-10',
          workspaceCwd: '/ws',
          state: 'queued',
          queuePosition: 1,
          reason: 'ci_failure',
        },
        {
          prKey: 'github.com/acme/widgets#11',
          prNumber: 11,
          prUrl: 'https://github.com/acme/widgets/pull/11',
          sessionId: 'sess-11',
          workspaceCwd: '/ws',
          state: 'queued',
          queuePosition: 2,
          reason: 'merge_conflict',
        },
      ],
    });
  });

  it('rejects unrelated or non-object payloads cleanly', () => {
    expect(parseAutofixPrFleetSnapshot(null)).toBeNull();
    expect(parseAutofixPrFleetSnapshot('<html>404</html>')).toBeNull();
    expect(parseAutofixPrFleetSnapshot({})).toBeNull();
    expect(parseAutofixPrFleetSnapshot({ error: 'Not found' })).toBeNull();
    expect(parseAutofixPrFleetSnapshot({ ok: true, paused: true })).toBeNull();
    expect(parseAutofixPrFleetSnapshot({ paused: true })).toBeNull();
  });
});

describe('classifyPrDecisionBucket & classifyOpenPrFleet', () => {
  it('classifies Ready to Merge only when every merge-readiness gate holds (case-insensitive)', () => {
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt: '2026-12-15T00:00:00Z',
          isDraft: false,
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('ready_to_merge');

    // Lowercase daemon enum form also qualifies, even while actively watching.
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt: '2026-12-15T00:00:00Z',
          reviewDecision: 'approved',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'MERGEABLE',
        },
        watchEntry: makeWatchEntry(),
      }),
    ).toBe('ready_to_merge');

    // Missing or disqualifying gates never mark ready_to_merge.
    expect(
      classifyPrDecisionBucket({
        activity: {
          isDraft: true,
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');

    expect(
      classifyPrDecisionBucket({
        activity: {
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          unresolvedReviewThreadsTruncated: true,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');

    expect(
      classifyPrDecisionBucket({
        activity: {
          reviewDecision: 'APPROVED',
          checks: 'pending',
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');

    expect(
      classifyPrDecisionBucket({
        activity: {
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 1,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');
  });

  it('requires a clean mergeStateStatus when the wire provides one', () => {
    const baseActivity = {
      observedAt: '2026-12-15T00:00:00Z',
      reviewDecision: 'approved' as const,
      checks: 'passing' as const,
      unresolvedReviewThreads: 0,
      mergeable: 'mergeable' as const,
    };
    for (const mergeStateStatus of ['clean', 'has_hooks', 'CLEAN']) {
      expect(
        classifyPrDecisionBucket({
          activity: { ...baseActivity, mergeStateStatus },
        }),
      ).toBe('ready_to_merge');
    }
    for (const mergeStateStatus of ['behind', 'blocked', 'dirty', 'unstable']) {
      expect(
        classifyPrDecisionBucket({
          activity: { ...baseActivity, mergeStateStatus },
        }),
      ).not.toBe('ready_to_merge');
    }
  });

  it('treats wire-omitted unresolvedReviewThreads as zero only with a fresh commentsObservedAt', () => {
    const observedAt = '2026-12-15T00:00:00Z';
    // Wire shape: a zero thread count is omitted; a fresh comment observation
    // certifies none are unresolved.
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          isDraft: false,
          reviewDecision: 'approved',
          checks: 'passing',
          mergeable: 'mergeable',
        },
      }),
    ).toBe('ready_to_merge');

    // Without any fresh comment observation, absence stays conservative.
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt,
          isDraft: false,
          reviewDecision: 'approved',
          checks: 'passing',
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');

    // Stale comment observation is not fresh.
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt,
          commentsObservedAt: '2026-12-14T23:59:00Z',
          isDraft: false,
          reviewDecision: 'approved',
          checks: 'passing',
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');

    // A non-zero unresolved thread count disqualifies even with fresh comments.
    expect(
      classifyPrDecisionBucket({
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          isDraft: false,
          reviewDecision: 'approved',
          checks: 'passing',
          unresolvedReviewThreads: 2,
          mergeable: 'mergeable',
        },
      }),
    ).toBe('unwatched');
  });

  it('prioritizes needs_human over ready_to_merge, fixing, and watching', () => {
    // Conflict overrides approved + passing.
    expect(
      classifyPrDecisionBucket({
        activity: {
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'conflicting',
        },
      }),
    ).toBe('needs_human');

    // Pending needsHuman on watch overrides fixing.
    expect(
      classifyPrDecisionBucket({
        watchEntry: makeWatchEntry({
          fix: { attempt: '1', startedAt: null, fresh: true },
          needsHuman: [
            { sha: 'a', at: '2026-12-15T00:00:00Z', text: 'Pick A/B' },
          ],
        }),
      }),
    ).toBe('needs_human');

    // Fleet blocked or failed lands in needs_human.
    expect(
      classifyPrDecisionBucket({
        fleetItem: {
          prKey: 'github.com/acme/widgets#42',
          state: 'failed',
        },
      }),
    ).toBe('needs_human');

    // Actively fixing takes precedence over ready_to_merge so mid-push PRs aren't merged.
    expect(
      classifyPrDecisionBucket({
        activity: {
          reviewDecision: 'approved',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
        },
        watchEntry: makeWatchEntry({
          fix: { attempt: '1', startedAt: null, fresh: true },
        }),
      }),
    ).toBe('fixing');

    // Queued via fleet or local pending start lands in queued.
    expect(
      classifyPrDecisionBucket({
        fleetItem: { prKey: 'github.com/acme/widgets#42', state: 'queued' },
      }),
    ).toBe('queued');
    expect(classifyPrDecisionBucket({ pendingStart: true })).toBe('queued');
  });

  it('orders fleet items by decision priority, summarizes counts, and selects batch targets accurately', () => {
    const fleet = classifyOpenPrFleet(
      [
        {
          prNumber: 10,
          prUrl: 'https://github.com/acme/widgets/pull/10',
          prState: 'merged',
        },
        {
          prNumber: 11,
          prUrl: 'https://github.com/acme/widgets/pull/11',
          prState: 'open',
          workspaceCwd: '/repo',
        },
        {
          prNumber: 12,
          prUrl: 'https://github.com/acme/widgets/pull/12',
          prState: 'open',
          workspaceCwd: '/repo',
          activity: {
            reviewDecision: 'APPROVED',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
        {
          prNumber: 13,
          prUrl: 'https://github.com/acme/widgets/pull/13',
          prState: 'open',
          workspaceCwd: '/repo',
          watchEntry: makeWatchEntry({
            pr: 13,
            url: 'https://github.com/acme/widgets/pull/13',
          }),
        },
        {
          prNumber: 14,
          prUrl: 'https://github.com/acme/widgets/pull/14',
          prState: 'open',
          workspaceCwd: '/repo',
          fleetItem: {
            prKey: 'github.com/acme/widgets#14',
            state: 'queued',
            queuePosition: 2,
          },
        },
        {
          prNumber: 15,
          prUrl: 'https://github.com/acme/widgets/pull/15',
          prState: 'open',
          workspaceCwd: '/repo',
          fleetItem: {
            prKey: 'github.com/acme/widgets#15',
            state: 'blocked',
            needsHuman: true,
          },
        },
        {
          prNumber: 16,
          prUrl: 'https://github.com/acme/widgets/pull/16',
          prState: 'open',
          workspaceCwd: '/untrusted',
          canStart: false,
        },
      ],
      true,
    );

    expect(fleet.map((item) => [item.prNumber, item.bucket])).toEqual([
      [15, 'needs_human'],
      [12, 'ready_to_merge'],
      [14, 'queued'],
      [13, 'watching'],
      [16, 'unwatched'],
      [11, 'unwatched'],
    ]);

    expect(summarizeWatchFleetBuckets(fleet)).toEqual({
      all: 6,
      readyToMerge: 1,
      needsHuman: 1,
      auditing: 0,
      active: 2,
      fixing: 0,
      queued: 1,
      watching: 1,
      unwatched: 2,
    });

    expect(matchesWatchFleetFilter('fixing', 'active')).toBe(true);
    expect(matchesWatchFleetFilter('auditing', 'auditing')).toBe(true);
    expect(matchesWatchFleetFilter('auditing', 'active')).toBe(true);
    expect(matchesWatchFleetFilter('queued', 'active')).toBe(true);
    expect(matchesWatchFleetFilter('watching', 'active')).toBe(true);
    expect(matchesWatchFleetFilter('ready_to_merge', 'active')).toBe(false);

    // Batch targets exclude watched (#13), queued (#14), and non-startable (#16).
    const targets = selectBatchWatchTargets(fleet);
    expect(targets.map((item) => item.prNumber)).toEqual([15, 12, 11]);
  });

  it('maps non-active health watches to attention without marking them unwatched and preserves ready_to_merge', () => {
    const pausedReady = makeWatchEntry({
      health: 'paused',
      checkedRecently: false,
    });
    const stalled = makeWatchEntry({
      health: 'stalled',
      checkedRecently: false,
      pr: 43,
      url: 'https://github.com/acme/widgets/pull/43',
    });
    const fleet = classifyOpenPrFleet(
      [
        {
          prNumber: 42,
          prUrl: pausedReady.watch.url,
          prState: 'open',
          watchEntry: pausedReady,
          fleetItem: {
            prKey: 'github.com/acme/widgets#42',
            prNumber: 42,
            state: 'paused',
            autonomous: true,
          },
          activity: {
            reviewDecision: 'approved',
            checks: 'passing',
            mergeable: 'mergeable',
            unresolvedReviewThreads: 0,
            isDraft: false,
          },
        },
        {
          prNumber: 43,
          prUrl: stalled.watch.url,
          prState: 'open',
          watchEntry: stalled,
          fleetItem: {
            prKey: 'github.com/acme/widgets#43',
            prNumber: 43,
            state: 'watching',
          },
        },
      ],
      true,
    );
    expect(fleet.find((i) => i.prNumber === 42)).toMatchObject({
      bucket: 'ready_to_merge',
      isActivelyWatched: false,
    });
    expect(fleet.find((i) => i.prNumber === 43)).toMatchObject({
      bucket: 'needs_human',
      isActivelyWatched: false,
    });
    expect(summarizeWatchFleetBuckets(fleet)).toMatchObject({
      all: 2,
      readyToMerge: 1,
      needsHuman: 1,
      unwatched: 0,
    });
    expect(matchesWatchFleetFilter('needs_human', 'needs_human')).toBe(true);
    expect(matchesWatchFleetFilter('needs_human', 'unwatched')).toBe(false);
  });

  it('parses optional Slice 7 audit extensions backward-compatibly and guards ready_to_merge by headSha', () => {
    const parsed = parseAutofixPrFleetSnapshot({
      v: 1,
      paused: false,
      maxConcurrentRounds: 3,
      centralDriverEnabled: true,
      running: [],
      queued: [],
      auditing: [
        {
          prKey: 'github.com/acme/widgets#20',
          prNumber: 20,
          prUrl: 'https://github.com/acme/widgets/pull/20',
          sessionId: 'sess-20',
          workspaceCwd: '/repo',
          phase: 'open_ended',
          targetHeadSha: 'sha-20',
          openEndedCleanRounds: 1,
          requiredCleanRounds: 2,
          totalRounds: 2,
          maxAuditRounds: 6,
          adversarialPassed: false,
          auditSessionId: 'audit-20',
          modelServiceId: 'deepseek-v4.1-flash-1217',
          reasoningEffort: 'max',
          updatedAt: '2026-12-15T01:00:00Z',
        },
      ],
      auditStates: {
        'github.com/acme/widgets#21': {
          prKey: 'github.com/acme/widgets#21',
          sessionId: 'sess-21',
          workspaceCwd: '/repo',
          phase: 'findings_dispatched',
          targetHeadSha: 'sha-21',
          openEndedCleanRounds: 0,
          requiredCleanRounds: 2,
          totalRounds: 1,
          maxAuditRounds: 6,
          adversarialPassed: false,
          updatedAt: '2026-12-15T01:01:00Z',
        },
      },
      collisionGroups: [
        {
          groupKey: 'g1',
          prKeys: ['github.com/acme/widgets#20', 'github.com/acme/widgets#21'],
          sharedFiles: ['src/index.ts'],
          activePrKey: 'github.com/acme/widgets#20',
        },
      ],
    });
    expect(parsed?.auditing).toHaveLength(1);
    expect(parsed?.auditStates?.['github.com/acme/widgets#21']?.phase).toBe(
      'findings_dispatched',
    );
    expect(parsed?.collisionGroups).toHaveLength(1);

    const readyActivity = {
      reviewDecision: 'approved',
      checks: 'passing',
      unresolvedReviewThreads: 0,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      isDraft: false,
    };

    // Active open_ended audit -> auditing bucket, NOT ready_to_merge, excluded from batch targets.
    const fleet = classifyOpenPrFleet([
      {
        prNumber: 20,
        prUrl: 'https://github.com/acme/widgets/pull/20',
        prState: 'open',
        headSha: 'sha-20',
        activity: readyActivity,
        auditEntry: parsed!.auditing![0],
      },
      {
        // findings_dispatched on matching headSha -> conservatively NOT ready_to_merge.
        prNumber: 21,
        prUrl: 'https://github.com/acme/widgets/pull/21',
        prState: 'open',
        headSha: 'sha-21',
        activity: readyActivity,
        auditEntry: parsed!.auditStates!['github.com/acme/widgets#21'],
      },
      {
        // findings_dispatched on STALE headSha -> does not block new headSha.
        prNumber: 22,
        prUrl: 'https://github.com/acme/widgets/pull/22',
        prState: 'open',
        headSha: 'sha-22-new',
        activity: readyActivity,
        auditEntry: {
          ...parsed!.auditStates!['github.com/acme/widgets#21']!,
          prKey: 'github.com/acme/widgets#22',
          targetHeadSha: 'sha-22-old',
        },
      },
      {
        // needs_human audit on matching headSha -> needs_human, NOT ready_to_merge.
        prNumber: 23,
        prUrl: 'https://github.com/acme/widgets/pull/23',
        prState: 'open',
        headSha: 'sha-23',
        activity: readyActivity,
        auditEntry: {
          ...parsed!.auditStates!['github.com/acme/widgets#21']!,
          prKey: 'github.com/acme/widgets#23',
          phase: 'needs_human',
          targetHeadSha: 'sha-23',
        },
      },
      {
        // clean audit on matching headSha -> allowed into ready_to_merge.
        prNumber: 24,
        prUrl: 'https://github.com/acme/widgets/pull/24',
        prState: 'open',
        headSha: 'sha-24',
        activity: readyActivity,
        auditEntry: {
          ...parsed!.auditStates!['github.com/acme/widgets#21']!,
          prKey: 'github.com/acme/widgets#24',
          phase: 'clean',
          auditedHeadSha: 'sha-24',
          targetHeadSha: 'sha-24',
        },
      },
    ]);

    expect(fleet.map((item) => [item.prNumber, item.bucket])).toEqual([
      [23, 'needs_human'],
      [24, 'ready_to_merge'],
      [22, 'ready_to_merge'],
      [20, 'auditing'],
      [21, 'watching'],
    ]);
    expect(summarizeWatchFleetBuckets(fleet)).toEqual({
      all: 5,
      readyToMerge: 2,
      needsHuman: 1,
      auditing: 1,
      active: 2,
      fixing: 0,
      queued: 0,
      watching: 1,
      unwatched: 0,
    });
    expect(
      selectBatchWatchTargets(fleet).map((item) => item.prNumber),
    ).not.toContain(20);
  });

  it('classifies matching-head verification failure as needs_human and conservatively blocks ready_to_merge on non-passed verification', () => {
    const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const ready = {
      observedAt: '2026-12-19T00:00:00Z',
      headSha: HEAD,
      isDraft: false,
      reviewDecision: 'approved',
      checks: 'passing',
      unresolvedReviewThreads: 0,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
    };
    const withVerify = (
      status: 'failed' | 'running' | 'inconclusive' | 'incomplete' | 'passed',
      headSha = HEAD,
    ) => ({
      ...ready,
      verification: { status, headSha, updatedAt: '2026-12-19T00:01:00Z' },
    });

    // Matching-head verification failure → needs_human, never ready_to_merge.
    expect(
      classifyPrDecisionBucket({ activity: withVerify('failed', 'A1B2C3D') }),
    ).toBe('needs_human');

    // Non-passed current-head statuses conservatively block ready_to_merge.
    for (const status of ['running', 'inconclusive', 'incomplete'] as const) {
      expect(
        classifyPrDecisionBucket({ activity: withVerify(status) }),
      ).not.toBe('ready_to_merge');
    }

    // Passed current-head and stale-head failures do not block ready_to_merge.
    expect(classifyPrDecisionBucket({ activity: withVerify('passed') })).toBe(
      'ready_to_merge',
    );
    expect(
      classifyPrDecisionBucket({
        activity: withVerify('failed', 'b'.repeat(40)),
      }),
    ).toBe('ready_to_merge');

    // classifyOpenPrFleet exposes hasFailingVerification accurately.
    const [item] = classifyOpenPrFleet([
      {
        prNumber: 901,
        prUrl: 'https://github.com/acme/widgets/pull/901',
        prState: 'open',
        workspaceCwd: '/repo',
        activity: withVerify('failed', 'a1b2c3d'),
      },
    ]);
    expect(item?.bucket).toBe('needs_human');
    expect(item?.hasFailingVerification).toBe(true);
  });
});
