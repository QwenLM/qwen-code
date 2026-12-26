/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { createSharedSessionReaper } from './shared-session-reaper.js';
import {
  createIdleSessionReaper,
  DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
  getIdleEvictionLastActiveAt,
  hasInFlightPromptActivity,
  hasLocalIdleEvictionBlocker,
  parseMaxSessions,
  resolveEffectiveIdleEvictionMinIdleMs,
  selectOldestIdleEvictionCandidate,
  type IdleEvictionCandidateSnapshot,
  type IdleEvictionLocalState,
} from './idle-session-eviction.js';

describe('idle-session-eviction helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('validates maxSessions bounds and unlimited forms', () => {
    expect(parseMaxSessions(undefined, 32)).toBe(32);
    expect(parseMaxSessions(0, 32)).toBe(Infinity);
    expect(parseMaxSessions(Infinity, 32)).toBe(Infinity);
    expect(parseMaxSessions(8, 32)).toBe(8);
    expect(() => parseMaxSessions(NaN, 32)).toThrow(/maxSessions: NaN/);
    expect(() => parseMaxSessions(-1, 32)).toThrow(/maxSessions: -1/);
    // A fractional cap would silently admit ceil(cap) sessions, drifting from
    // the settings entry point, which already requires an integer.
    expect(() => parseMaxSessions(2.5, 32)).toThrow(/maxSessions: 2\.5/);
  });

  it('caps effective min idle threshold when sessionIdleTimeoutMs is shorter than 60s', () => {
    expect(resolveEffectiveIdleEvictionMinIdleMs(30 * 60_000)).toBe(
      DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
    );
    expect(resolveEffectiveIdleEvictionMinIdleMs(0)).toBe(
      DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
    );
    expect(resolveEffectiveIdleEvictionMinIdleMs(15_000)).toBe(15_000);
  });

  it('selects the oldest eligible idle candidate by max(createdAt, sessionLastSeenAt, lastSubscriberLeftAt, lastTurnEndedAtMs)', () => {
    const base = 1_700_000_000_000;
    const now = base + 300_000;
    const candidates: IdleEvictionCandidateSnapshot[] = [
      {
        sessionId: 's-refreshed-heartbeat',
        createdAt: new Date(base).toISOString(),
        sessionLastSeenAt: base + 200_000,
      },
      {
        sessionId: 's-refreshed-sub',
        createdAt: new Date(base + 1_000).toISOString(),
        lastSubscriberLeftAt: base + 220_000,
      },
      {
        sessionId: 's-refreshed-turn',
        createdAt: new Date(base + 2_000).toISOString(),
        lastTurnEndedAtMs: base + 250_000, // only 50s idle < 60s
      },
      {
        sessionId: 's-oldest-idle',
        createdAt: new Date(base + 5_000).toISOString(),
        sessionLastSeenAt: base + 50_000,
      },
      {
        sessionId: 's-corrupt-created',
        createdAt: 'not-a-date',
      },
    ];

    expect(getIdleEvictionLastActiveAt(candidates[4]!)).toBeUndefined();

    const selected = selectOldestIdleEvictionCandidate(candidates, {
      now,
      minIdleMs: DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
      isEligible: () => true,
    });
    expect(selected?.sessionId).toBe('s-oldest-idle');

    // Excluding s-oldest-idle falls through to s-refreshed-heartbeat (200s < 220s).
    const next = selectOldestIdleEvictionCandidate(candidates, {
      now,
      minIdleMs: DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
      isEligible: () => true,
      attemptedIds: new Set(['s-oldest-idle']),
    });
    expect(next?.sessionId).toBe('s-refreshed-heartbeat');

    // Boundary: 59,999ms idle is protected, 60,000ms idle is eligible.
    expect(
      selectOldestIdleEvictionCandidate([candidates[2]!], {
        now: base + 250_000 + 59_999,
        minIdleMs: 60_000,
        isEligible: () => true,
      }),
    ).toBeUndefined();
    expect(
      selectOldestIdleEvictionCandidate([candidates[2]!], {
        now: base + 250_000 + 60_000,
        minIdleMs: 60_000,
        isEligible: () => true,
      })?.sessionId,
    ).toBe('s-refreshed-turn');
  });

  it('tracks attachment time separately from a heartbeat observation', () => {
    const createdAt = Date.parse('2026-01-01T00:00:00.000Z');
    const attachedAt = createdAt + 120_000;
    expect(
      getIdleEvictionLastActiveAt({
        sessionId: 'warm-reattached',
        createdAt: new Date(createdAt).toISOString(),
        lastClientAttachedAt: attachedAt,
      }),
    ).toBe(attachedAt);
  });

  it('reaper shares the selector activity definition and never reaps an unparseable createdAt', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const now = Date.now();
    const reaped: string[] = [];
    const entries = new Map<string, IdleEvictionCandidateSnapshot>([
      // Unparseable createdAt and no heartbeat: NaN idle must not bypass the
      // threshold guard.
      ['bad-created', { sessionId: 'bad-created', createdAt: 'not-a-date' }],
      // Stale heartbeat but a recent turn: the selector counts the turn, so
      // the TTL path must not reap it either.
      [
        'recent-turn',
        {
          sessionId: 'recent-turn',
          createdAt: new Date(now - 600_000).toISOString(),
          sessionLastSeenAt: now - 600_000,
          lastTurnEndedAtMs: now - 1_000,
        },
      ],
      [
        'genuinely-idle',
        {
          sessionId: 'genuinely-idle',
          createdAt: new Date(now - 600_000).toISOString(),
        },
      ],
    ]);
    const reaper = createIdleSessionReaper({
      sessionReapIntervalMs: 1_000,
      sessionIdleTimeoutMs: 60_000,
      isStopped: () => false,
      getEntries: () => entries,
      isAutoCloseCandidate: () => true,
      onReap: (entry) => {
        reaped.push(entry.sessionId);
        entries.delete(entry.sessionId);
      },
      writeLog: () => {},
    });
    reaper.start();
    vi.advanceTimersByTime(5_000);
    reaper.stop();
    expect(reaped).toEqual(['genuinely-idle']);
  });

  it('keeps the default timer idempotent and makes the shared timer session-driven', () => {
    vi.useFakeTimers();
    const entries = new Map<string, IdleEvictionCandidateSnapshot>();
    const deps = {
      sessionReapIntervalMs: 500,
      sessionIdleTimeoutMs: 5_000,
      isStopped: () => false,
      getEntries: () => entries,
      isAutoCloseCandidate: () => true,
      onReap: () => {},
      writeLog: () => {},
    };
    const plain = createIdleSessionReaper(deps);
    plain.start();
    plain.start();
    expect(vi.getTimerCount()).toBe(1);

    const shared = createSharedSessionReaper({
      writeLine: () => {},
    });
    const lazy = createIdleSessionReaper({
      ...deps,
      sharedSessionReaper: shared,
    });
    lazy.start();
    expect(shared.activeCount).toBe(0);
    expect(vi.getTimerCount()).toBe(1);

    entries.set('idle', {
      sessionId: 'idle',
      createdAt: new Date(0).toISOString(),
    });
    lazy.start();
    expect(shared.activeCount).toBe(1);
    expect(vi.getTimerCount()).toBe(2);

    lazy.stop();
    expect(shared.activeCount).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    lazy.start();
    expect(vi.getTimerCount()).toBe(1);

    plain.stop();
    shared.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats each in-flight prompt activity clause as active on its own', () => {
    const quiet = {
      promptActive: false,
      goalTurnActive: false,
      backgroundTurn: undefined,
      deferredRestoreAskUserQuestionPrompts: new Map<string, string>(),
    };
    expect(hasInFlightPromptActivity(quiet)).toBe(false);
    expect(hasInFlightPromptActivity({ ...quiet, promptActive: true })).toBe(
      true,
    );
    expect(hasInFlightPromptActivity({ ...quiet, goalTurnActive: true })).toBe(
      true,
    );
    expect(hasInFlightPromptActivity({ ...quiet, backgroundTurn: {} })).toBe(
      true,
    );
    expect(
      hasInFlightPromptActivity({
        ...quiet,
        deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
      }),
    ).toBe(true);
  });
});

describe('idle eviction local eligibility clauses', () => {
  function entry(
    overrides: Partial<IdleEvictionLocalState> = {},
  ): IdleEvictionLocalState {
    return {
      sessionId: 'idle-candidate',
      promptActive: false,
      pendingPermissionIds: new Set(),
      pendingInteractions: new Set(),
      midTurnMessageQueue: [],
      attachments: { hasInFlightWork: () => false },
      ...overrides,
    };
  }

  it('accepts a fully idle candidate', () => {
    expect(hasLocalIdleEvictionBlocker(entry(), new Map())).toBe(false);
  });

  it.each([
    ['a running prompt', { promptActive: true }],
    ['a goal turn', { goalTurnActive: true }],
    ['a dispatched branch source', { branchSourceCapacityHoldCount: 1 }],
    [
      'a parked deferred restore prompt',
      { deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]) },
    ],
    ['background tasks', { hasRunningBackgroundTasks: true }],
    [
      'pending permission requests',
      { pendingPermissionIds: new Set(['perm']) },
    ],
    ['pending interactions', { pendingInteractions: new Set(['question']) }],
    ['queued mid-turn input', { midTurnMessageQueue: ['queued'] }],
    [
      'in-flight attachment work',
      { attachments: { hasInFlightWork: () => true } },
    ],
  ])('blocks with %s', (_name, override) => {
    expect(hasLocalIdleEvictionBlocker(entry(override), new Map())).toBe(true);
  });

  it('blocks a session tracked for retirement', () => {
    expect(
      hasLocalIdleEvictionBlocker(entry(), new Map([['idle-candidate', true]])),
    ).toBe(true);
  });

  it('lets the idle-TTL path look past a parked deferred restore prompt, but no other blocker', () => {
    const parked = entry({
      deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
    });
    expect(hasLocalIdleEvictionBlocker(parked, new Map())).toBe(true);
    expect(
      hasLocalIdleEvictionBlocker(parked, new Map(), {
        ignoreParkedDeferredRestore: true,
      }),
    ).toBe(false);
    expect(
      hasLocalIdleEvictionBlocker(
        entry({
          deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
          promptActive: true,
        }),
        new Map(),
        { ignoreParkedDeferredRestore: true },
      ),
    ).toBe(true);
    expect(
      hasLocalIdleEvictionBlocker(parked, new Map([['idle-candidate', true]]), {
        ignoreParkedDeferredRestore: true,
      }),
    ).toBe(true);
  });

  it('lets orphaned active-work children bypass hasRunningBackgroundTasks without bypassing other blockers', () => {
    const runningTasks = entry({ hasRunningBackgroundTasks: true });
    expect(hasLocalIdleEvictionBlocker(runningTasks, new Map())).toBe(true);
    expect(
      hasLocalIdleEvictionBlocker(runningTasks, new Map(), {
        ignoreRunningBackgroundTasks: true,
      }),
    ).toBe(false);
    expect(
      hasLocalIdleEvictionBlocker(
        entry({ hasRunningBackgroundTasks: true, promptActive: true }),
        new Map(),
        { ignoreRunningBackgroundTasks: true },
      ),
    ).toBe(true);
  });
});
