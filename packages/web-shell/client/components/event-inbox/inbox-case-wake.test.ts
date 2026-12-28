// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveEventInboxAttention } from './event-inbox-attention';
import { ACK_STORAGE_KEY } from './event-inbox-model';
import {
  CASE_WAKE_STORAGE_KEY,
  INBOX_CASE_WAKES_CHANGED_EVENT,
  MAX_CASE_WAKE_ENTRIES,
  MAX_CUSTOM_WAKE_HORIZON_MS,
  caseWakeKey,
  clearCaseWake,
  clearResolvedCaseWakes,
  computeTomorrowMorning,
  evaluateCaseWake,
  getCaseEventVersions,
  isCaseAtLeastAsNew,
  isValidCustomWakeTime,
  partitionSnoozedCases,
  readCaseWakeMap,
  setCaseWake,
  useCaseWakeMap,
  type CaseWakeEntry,
} from './inbox-case-wake';

function makeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
  return {
    id: 'case-1',
    correlationKey: 'pr-1',
    workspaceId: 'ws-alpha',
    sessionId: 'session-1',
    policyIds: ['policy-1'],
    state: 'awaiting_user',
    title: 'Fix CI failure',
    summary: 'Unit test failed on main branch',
    revision: 3,
    attempts: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    eventRefs: [
      { id: 'event-a', version: 'v1' },
      { id: 'event-b', version: 'v2' },
    ],
    ...overrides,
  };
}

function resetWakeStorage() {
  window.localStorage.clear();
  window.dispatchEvent(
    new StorageEvent('storage', { key: CASE_WAKE_STORAGE_KEY }),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetWakeStorage();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetWakeStorage();
});

describe('inbox-case-wake storage, safety, and evaluation', () => {
  it('uses isolated storage key, event name, and collision-free caseWakeKey', () => {
    expect(CASE_WAKE_STORAGE_KEY).toBe('qwen-web-shell-inbox-case-wakes-v1');
    expect(CASE_WAKE_STORAGE_KEY).not.toBe(ACK_STORAGE_KEY);
    expect(INBOX_CASE_WAKES_CHANGED_EVENT).toBe(
      'qwen:inbox-case-wakes-changed',
    );
    expect(caseWakeKey('a:b', 'c')).not.toBe(caseWakeKey('a', 'b:c'));
    expect(caseWakeKey('ws-1', 'case-1')).toBe('["ws-1","case-1"]');
  });

  it('persists, clones, and clears entries while emitting change events', () => {
    const item = makeCase();
    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, listener);
    try {
      const saved = setCaseWake(item, { kind: 'until', until: 50_000 }, 10_000);
      expect(saved).toEqual({
        workspaceId: 'ws-alpha',
        caseId: 'case-1',
        revision: 3,
        createdAt: 10_000,
        condition: { kind: 'until', until: 50_000 },
        eventVersions: getCaseEventVersions(item),
      });
      expect(events).toHaveLength(1);

      const map = readCaseWakeMap();
      const key = caseWakeKey(item.workspaceId, item.id);
      expect(map[key]).toEqual(saved);

      // Mutating the returned copy must not leak into stored state.
      map[key]!.revision = 999;
      map[key]!.eventVersions?.push('tampered');
      expect(readCaseWakeMap()[key]?.revision).toBe(3);
      expect(readCaseWakeMap()[key]?.eventVersions).toEqual(
        getCaseEventVersions(item),
      );

      // Clearing a nonexistent key is a silent no-op.
      clearCaseWake('ws-alpha', 'nonexistent');
      expect(events).toHaveLength(1);

      clearCaseWake(item.workspaceId, item.id);
      expect(events).toHaveLength(2);
      expect(readCaseWakeMap()).toEqual({});
      expect(window.localStorage.getItem(CASE_WAKE_STORAGE_KEY)).toBeNull();

      // Single-argument key overload also clears cleanly.
      setCaseWake(item, { kind: 'until', until: 60_000 }, 11_000);
      clearCaseWake(key);
      expect(readCaseWakeMap()).toEqual({});
    } finally {
      window.removeEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, listener);
    }
  });

  it('rejects non-awaiting cases (including backend deferred) and invalid conditions in setCaseWake', () => {
    const deferred = makeCase({ state: 'deferred' });
    const running = makeCase({ state: 'running' });
    expect(
      setCaseWake(deferred, { kind: 'until', until: 99_999 }, 1_000),
    ).toBeUndefined();
    expect(
      setCaseWake(running, { kind: 'until', until: 99_999 }, 1_000),
    ).toBeUndefined();
    expect(
      setCaseWake(makeCase(), { kind: 'until', until: Number.NaN }, 1_000),
    ).toBeUndefined();
    expect(
      setCaseWake(
        makeCase(),
        { kind: 'session_idle', sessionId: '  ', workspaceId: 'ws-alpha' },
        1_000,
      ),
    ).toBeUndefined();
    expect(
      setCaseWake(
        makeCase(),
        {
          kind: 'session_idle',
          sessionId: 'session-1',
          workspaceId: 'ws-other',
        },
        1_000,
      ),
    ).toBeUndefined();
    expect(readCaseWakeMap()).toEqual({});
  });

  it('guards against prototype pollution and malformed persisted JSON', () => {
    const validKey = caseWakeKey('ws-alpha', 'case-1');
    const validEntry = {
      workspaceId: 'ws-alpha',
      caseId: 'case-1',
      revision: 3,
      createdAt: 1_000,
      condition: { kind: 'until', until: 50_000 },
    };
    window.localStorage.setItem(
      CASE_WAKE_STORAGE_KEY,
      `{` +
        `"__proto__":${JSON.stringify({ ...validEntry, polluted: true })},` +
        `"constructor":${JSON.stringify(validEntry)},` +
        `"prototype":${JSON.stringify(validEntry)},` +
        `"mismatched-key":${JSON.stringify(validEntry)},` +
        `${JSON.stringify(caseWakeKey('ws-alpha', 'bad-until'))}:{"workspaceId":"ws-alpha","caseId":"bad-until","revision":1,"createdAt":1,"condition":{"kind":"until","until":null}},` +
        `${JSON.stringify(caseWakeKey('ws-alpha', 'bad-kind'))}:{"workspaceId":"ws-alpha","caseId":"bad-kind","revision":1,"createdAt":1,"condition":{"kind":"bogus"}},` +
        `${JSON.stringify(validKey)}:${JSON.stringify(validEntry)}` +
        `}`,
    );

    const parsed = readCaseWakeMap();
    expect(Object.keys(parsed)).toEqual([validKey]);
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(
      false,
    );
    expect(Object.prototype.hasOwnProperty.call(parsed, 'constructor')).toBe(
      false,
    );
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    // Non-object and invalid JSON safely return empty map.
    window.localStorage.setItem(CASE_WAKE_STORAGE_KEY, 'not-json{');
    expect(readCaseWakeMap()).toEqual({});
    window.localStorage.setItem(CASE_WAKE_STORAGE_KEY, '[1,2,3]');
    expect(readCaseWakeMap()).toEqual({});
  });

  it('enforces capacity cap on both writes (including same-ms bursts) and tampered reads', () => {
    const total = MAX_CASE_WAKE_ENTRIES + 15;
    for (let i = 0; i < total; i += 1) {
      setCaseWake(
        makeCase({ id: `case-${i}` }),
        { kind: 'until', until: 100_000 },
        1_000 + i,
      );
    }
    const map = readCaseWakeMap();
    expect(Object.keys(map)).toHaveLength(MAX_CASE_WAKE_ENTRIES);
    expect(map[caseWakeKey('ws-alpha', 'case-0')]).toBeUndefined();
    expect(map[caseWakeKey('ws-alpha', `case-${total - 1}`)]).toBeDefined();

    // Same-millisecond burst must keep the newest inserted entries rather than dropping them.
    resetWakeStorage();
    for (let i = 0; i < MAX_CASE_WAKE_ENTRIES + 5; i += 1) {
      setCaseWake(
        makeCase({ id: `burst-${i}` }),
        { kind: 'until', until: 100_000 },
        5_000,
      );
    }
    const burstMap = readCaseWakeMap();
    expect(Object.keys(burstMap)).toHaveLength(MAX_CASE_WAKE_ENTRIES);
    expect(burstMap[caseWakeKey('ws-alpha', 'burst-0')]).toBeUndefined();
    expect(
      burstMap[caseWakeKey('ws-alpha', `burst-${MAX_CASE_WAKE_ENTRIES + 4}`)],
    ).toBeDefined();

    // Oversized payload injected directly into localStorage is also pruned on read.
    const rawOversized: Record<string, CaseWakeEntry> = {};
    for (let i = 0; i < MAX_CASE_WAKE_ENTRIES + 20; i += 1) {
      const key = caseWakeKey('ws-alpha', `raw-${i}`);
      rawOversized[key] = {
        workspaceId: 'ws-alpha',
        caseId: `raw-${i}`,
        revision: 1,
        createdAt: 10 + i,
        condition: { kind: 'until', until: 100_000 },
      };
    }
    window.localStorage.setItem(
      CASE_WAKE_STORAGE_KEY,
      JSON.stringify(rawOversized),
    );
    const prunedOnRead = readCaseWakeMap();
    expect(Object.keys(prunedOnRead)).toHaveLength(MAX_CASE_WAKE_ENTRIES);
    expect(prunedOnRead[caseWakeKey('ws-alpha', 'raw-0')]).toBeUndefined();
    expect(
      prunedOnRead[
        caseWakeKey('ws-alpha', `raw-${MAX_CASE_WAKE_ENTRIES + 19}`)
      ],
    ).toBeDefined();
  });

  it('degrades safely to memory when localStorage rejects writes or reads and recovers later', () => {
    const item = makeCase();
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });

    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, listener);
    try {
      const saved = setCaseWake(item, { kind: 'until', until: 80_000 }, 20_000);
      expect(saved).toBeDefined();
      expect(events).toHaveLength(1);
      expect(readCaseWakeMap()[caseWakeKey(item.workspaceId, item.id)]).toEqual(
        saved,
      );

      // Even if getItem and removeItem also throw, memory fallback continues working.
      const getItemSpy = vi
        .spyOn(Storage.prototype, 'getItem')
        .mockImplementation(() => {
          throw new DOMException('Denied', 'SecurityError');
        });
      const removeItemSpy = vi
        .spyOn(Storage.prototype, 'removeItem')
        .mockImplementation(() => {
          throw new DOMException('Denied', 'SecurityError');
        });
      expect(readCaseWakeMap()[caseWakeKey(item.workspaceId, item.id)]).toEqual(
        saved,
      );
      clearCaseWake(item.workspaceId, item.id);
      expect(readCaseWakeMap()).toEqual({});
      expect(events).toHaveLength(2);
      getItemSpy.mockRestore();
      removeItemSpy.mockRestore();

      // Recovery once localStorage becomes writable again.
      setItemSpy.mockRestore();
      const updated = setCaseWake(
        item,
        { kind: 'until', until: 90_000 },
        21_000,
      );
      expect(updated?.condition).toEqual({ kind: 'until', until: 90_000 });
      expect(window.localStorage.getItem(CASE_WAKE_STORAGE_KEY)).toContain(
        '90000',
      );
    } finally {
      window.removeEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, listener);
    }
  });

  it('evaluates until, session_idle, and case_updated conditions and wakes early on every safety boundary', () => {
    const item = makeCase();
    const key = caseWakeKey(item.workspaceId, item.id);

    // 1. Timed wake: snoozed before until, awake at exact boundary and after.
    const untilEntry = setCaseWake(
      item,
      { kind: 'until', until: 50_000 },
      10_000,
    )!;
    expect(evaluateCaseWake(item, untilEntry, { now: 49_999 })).toEqual({
      awake: false,
    });
    expect(evaluateCaseWake(item, untilEntry, { now: 50_000 })).toEqual({
      awake: true,
      reason: 'until_reached',
    });
    expect(evaluateCaseWake(item, untilEntry, { now: 50_001 })).toEqual({
      awake: true,
      reason: 'until_reached',
    });

    // Early wake on revision change even while until is far in the future.
    expect(
      evaluateCaseWake({ ...item, revision: 4 }, untilEntry, { now: 12_000 }),
    ).toEqual({ awake: true, reason: 'revision_changed' });

    // Early wake on eventVersions change even for an `until` wake.
    expect(
      evaluateCaseWake(
        {
          ...item,
          eventRefs: [
            { id: 'event-a', version: 'v1' },
            { id: 'event-b', version: 'v3' },
          ],
        },
        untilEntry,
        { now: 12_000 },
      ),
    ).toEqual({ awake: true, reason: 'event_versions_changed' });

    // Early wake on any state !== awaiting_user (including backend deferred).
    for (const state of [
      'pending',
      'analyzing',
      'ready',
      'dispatching',
      'running',
      'verifying',
      'completed',
      'deferred',
      'cancelled',
    ] as const) {
      expect(
        evaluateCaseWake({ ...item, state }, untilEntry, { now: 12_000 }),
      ).toEqual({ awake: true, reason: 'state_changed' });
    }

    // 2. Session-idle wake: snoozed ONLY while session is positively busy.
    const idleEntry = setCaseWake(
      item,
      {
        kind: 'session_idle',
        sessionId: 'session-1',
        workspaceId: 'ws-alpha',
      },
      10_000,
    )!;
    expect(
      evaluateCaseWake(item, idleEntry, {
        getSessionStatus: () => 'busy',
      }),
    ).toEqual({ awake: false });
    expect(
      evaluateCaseWake(item, idleEntry, {
        isSessionBusy: () => true,
      }),
    ).toEqual({ awake: false });
    expect(
      evaluateCaseWake(item, idleEntry, {
        getSessionStatus: () => 'idle',
      }),
    ).toEqual({ awake: true, reason: 'session_idle' });
    expect(
      evaluateCaseWake(item, idleEntry, {
        getSessionStatus: () => 'missing',
      }),
    ).toEqual({ awake: true, reason: 'session_missing' });
    expect(
      evaluateCaseWake(item, idleEntry, {
        isSessionBusy: () => false,
      }),
    ).toEqual({ awake: true, reason: 'session_idle' });
    expect(
      evaluateCaseWake(item, idleEntry, {
        getSessionStatus: () => undefined,
      }),
    ).toEqual({ awake: true, reason: 'session_unknown' });
    // Missing context lookup fails open (wakes safely) without discarding the reminder.
    expect(evaluateCaseWake(item, idleEntry, {})).toEqual({
      awake: true,
      reason: 'session_unknown',
    });
    // Disappeared or changed sessionId on the case wakes immediately.
    expect(
      evaluateCaseWake({ ...item, sessionId: undefined }, idleEntry, {
        getSessionStatus: () => 'busy',
      }),
    ).toEqual({ awake: true, reason: 'session_missing' });
    expect(
      evaluateCaseWake({ ...item, sessionId: 'session-2' }, idleEntry, {
        getSessionStatus: () => 'busy',
      }),
    ).toEqual({ awake: true, reason: 'session_missing' });

    // 3. Case-updated wake: order-insensitive eventRefs match stays snoozed;
    // updatedAt or eventVersions changes wake immediately.
    const updateEntry = setCaseWake(
      item,
      {
        kind: 'case_updated',
        updatedAt: item.updatedAt,
        eventVersions: getCaseEventVersions(item),
      },
      10_000,
    )!;
    expect(
      evaluateCaseWake(
        { ...item, eventRefs: [...item.eventRefs].reverse() },
        updateEntry,
        { now: 20_000 },
      ),
    ).toEqual({ awake: false });
    expect(
      evaluateCaseWake({ ...item, updatedAt: item.updatedAt + 1 }, updateEntry),
    ).toEqual({ awake: true, reason: 'case_updated' });
    expect(
      evaluateCaseWake(
        {
          ...item,
          eventRefs: [...item.eventRefs, { id: 'event-c', version: 'v1' }],
        },
        updateEntry,
      ),
    ).toEqual({ awake: true, reason: 'event_versions_changed' });
    expect(readCaseWakeMap()[key]?.condition.kind).toBe('case_updated');
  });

  it('partitions cases accurately, keeps backend defer independent, and never suppresses manual alerts', () => {
    const activeCase = makeCase({ id: 'case-active' });
    const snoozedCase = makeCase({ id: 'case-snoozed' });
    const wokenRevisionCase = makeCase({ id: 'case-woken', revision: 4 });
    const backendDeferredCase = makeCase({
      id: 'case-deferred',
      state: 'deferred',
    });

    setCaseWake(snoozedCase, { kind: 'until', until: 50_000 }, 10_000);
    setCaseWake(
      makeCase({ id: 'case-woken', revision: 3 }),
      { kind: 'until', until: 50_000 },
      10_000,
    );
    // Simulate a pre-existing wake entry for a case that later transitioned to backend deferred.
    setCaseWake(
      makeCase({ id: 'case-deferred', state: 'awaiting_user' }),
      { kind: 'until', until: 50_000 },
      10_000,
    );

    const wakeMap = readCaseWakeMap();
    const { active, snoozed } = partitionSnoozedCases(
      [activeCase, snoozedCase, wokenRevisionCase, backendDeferredCase],
      wakeMap,
      { now: 20_000 },
    );

    expect(active.map((c) => c.id)).toEqual([
      'case-active',
      'case-woken',
      'case-deferred',
    ]);
    expect(snoozed.map((entry) => entry.item.id)).toEqual(['case-snoozed']);

    // Manual blocking alerts (permissions, questions, unacked errors, daemon issues, PR watch)
    // remain completely unaffected by case wakes.
    const manualAttention = deriveEventInboxAttention({
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/repo/a',
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
        },
        {
          sessionId: 'session-2',
          workspaceCwd: '/repo/a',
          isWaitingForPermission: false,
          isWaitingForUserQuestion: true,
        },
        {
          sessionId: 'session-3',
          workspaceCwd: '/repo/a',
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          hasTurnError: true,
          updatedAt: '2026-12-22T00:00:00Z',
        },
      ],
      daemonIssues: [
        {
          code: 'disk_low',
          severity: 'error',
          message: 'Disk low',
        },
      ],
      prWatchNeedsHumanCount: 2,
      ackMap: {},
    });
    expect(manualAttention.count).toBe(6);
    expect(window.localStorage.getItem(ACK_STORAGE_KEY)).toBeNull();
  });

  it('dedupes duplicate case revisions across pages before partitioning', () => {
    const newest = makeCase({ id: 'dup', revision: 3, title: 'Newest' });
    const older = makeCase({ id: 'dup', revision: 2, title: 'Older' });
    setCaseWake(newest, { kind: 'until', until: 50_000 }, 10_000);
    const wakeMap = readCaseWakeMap();

    for (const items of [
      [newest, older],
      [older, newest],
    ]) {
      const partitioned = partitionSnoozedCases(items, wakeMap, {
        now: 20_000,
      });
      expect(partitioned.active).toEqual([]);
      expect(
        partitioned.snoozed.map(({ item }) => [item.revision, item.title]),
      ).toEqual([[3, 'Newest']]);
    }
  });

  it('dedupes same-revision rows by newest updatedAt and event versions', () => {
    const olderRow = makeCase({
      id: 'dup-same',
      revision: 3,
      updatedAt: 2_000,
      title: 'Old row',
      eventRefs: [{ id: 'event-a', version: 'v1' }],
    });
    const newerRow = makeCase({
      id: 'dup-same',
      revision: 3,
      updatedAt: 5_000,
      title: 'New row',
      eventRefs: [{ id: 'event-a', version: 'v2' }],
    });
    setCaseWake(
      newerRow,
      {
        kind: 'case_updated',
        updatedAt: newerRow.updatedAt,
        eventVersions: getCaseEventVersions(newerRow),
      },
      10_000,
    );
    const wakeMap = readCaseWakeMap();

    for (const items of [
      [olderRow, newerRow],
      [newerRow, olderRow],
    ]) {
      const partitioned = partitionSnoozedCases(items, wakeMap);
      expect(partitioned.active).toEqual([]);
      expect(partitioned.snoozed).toHaveLength(1);
      expect(partitioned.snoozed[0]!.item.title).toBe('New row');
      expect(partitioned.resolvedWakes).toEqual([]);
    }
  });

  it('uses updatedAt when same-revision event versions are equal', () => {
    const eventRefs = [{ id: 'event-a', version: 'v1' }];
    const olderRow = makeCase({
      id: 'dup-updated',
      revision: 3,
      updatedAt: 2_000,
      title: 'Old time',
      eventRefs,
    });
    const newerRow = makeCase({
      id: 'dup-updated',
      revision: 3,
      updatedAt: 5_000,
      title: 'New time',
      eventRefs,
    });
    expect(isCaseAtLeastAsNew(newerRow, olderRow)).toBe(true);
    expect(isCaseAtLeastAsNew(olderRow, newerRow)).toBe(false);
    setCaseWake(
      newerRow,
      {
        kind: 'case_updated',
        updatedAt: newerRow.updatedAt,
        eventVersions: getCaseEventVersions(newerRow),
      },
      10_000,
    );
    const wakeMap = readCaseWakeMap();
    for (const items of [
      [olderRow, newerRow],
      [newerRow, olderRow],
    ]) {
      const partitioned = partitionSnoozedCases(items, wakeMap);
      expect(partitioned.active).toEqual([]);
      expect(partitioned.snoozed).toHaveLength(1);
      expect(partitioned.snoozed[0]!.item.title).toBe('New time');
      expect(partitioned.resolvedWakes).toEqual([]);
    }
  });

  it('keeps a reminder from a newer detail while an older snapshot catches up', () => {
    const oldItem = makeCase({
      id: 'catchup',
      revision: 3,
      updatedAt: 2_000,
    });
    const newItem = makeCase({
      id: 'catchup',
      revision: 4,
      updatedAt: 3_000,
    });
    const entry = setCaseWake(
      newItem,
      { kind: 'until', until: 50_000 },
      10_000,
    )!;
    const key = caseWakeKey(oldItem.workspaceId, oldItem.id);
    const partition = (item: DaemonInboxCase) =>
      partitionSnoozedCases([item], { [key]: entry }, { now: 20_000 });

    expect(partition(oldItem)).toMatchObject({
      active: [],
      resolvedWakes: [],
    });
    expect(partition(oldItem).snoozed).toHaveLength(1);
    expect(partition(newItem)).toMatchObject({
      active: [],
      resolvedWakes: [],
    });
    expect(partition(newItem).snoozed).toHaveLength(1);
  });

  it('still evaluates local time and the recorded idle session against an older snapshot row', () => {
    const oldRow = makeCase({
      id: 'stale-row',
      revision: 6,
      updatedAt: 2_000,
      sessionId: 'old-session',
    });
    const newRow = makeCase({
      id: 'stale-row',
      revision: 7,
      updatedAt: 4_000,
      sessionId: 'target-session',
    });
    const key = caseWakeKey(oldRow.workspaceId, oldRow.id);
    const untilEntry = setCaseWake(
      newRow,
      { kind: 'until', until: 50_000 },
      10_000,
    )!;
    expect(evaluateCaseWake(oldRow, untilEntry, { now: 49_999 })).toEqual({
      awake: false,
    });
    expect(evaluateCaseWake(oldRow, untilEntry, { now: 50_000 })).toEqual({
      awake: true,
      reason: 'until_reached',
    });
    const expired = partitionSnoozedCases(
      [oldRow],
      { [key]: untilEntry },
      { now: 50_000 },
    );
    expect(expired.active).toEqual([oldRow]);
    expect(expired.resolvedWakes).toHaveLength(1);

    const sessionEntry = setCaseWake(
      newRow,
      {
        kind: 'session_idle',
        sessionId: newRow.sessionId!,
        workspaceId: newRow.workspaceId,
      },
      10_000,
    )!;
    const seen: string[] = [];
    const idle = evaluateCaseWake(oldRow, sessionEntry, {
      getSessionStatus: (workspaceId, sessionId) => {
        seen.push(`${workspaceId}:${sessionId}`);
        return 'idle';
      },
    });
    expect(seen).toEqual([`${newRow.workspaceId}:${newRow.sessionId}`]);
    expect(idle).toEqual({ awake: true, reason: 'session_idle' });
    expect(
      evaluateCaseWake(oldRow, sessionEntry, {
        getSessionStatus: () => 'busy',
      }),
    ).toEqual({ awake: false });
    const idleWake = partitionSnoozedCases(
      [oldRow],
      { [key]: sessionEntry },
      {
        getSessionStatus: () => 'idle',
      },
    );
    expect(idleWake.active).toEqual([oldRow]);
    expect(idleWake.resolvedWakes).toHaveLength(1);
  });

  it('does not let an older same-revision row clear a next-update reminder', () => {
    const oldRow = makeCase({
      id: 'updated-row',
      revision: 7,
      updatedAt: 7_000,
      eventRefs: [{ id: 'event', version: 'v1' }],
    });
    const newRow = makeCase({
      id: 'updated-row',
      revision: 7,
      updatedAt: 8_000,
      eventRefs: [{ id: 'event', version: 'v2' }],
    });
    const key = caseWakeKey(oldRow.workspaceId, oldRow.id);
    const entry = setCaseWake(
      newRow,
      {
        kind: 'case_updated',
        updatedAt: 8_000,
        eventVersions: getCaseEventVersions(newRow),
      },
      10_000,
    )!;
    expect(evaluateCaseWake(oldRow, entry)).toEqual({ awake: false });
    const partitioned = partitionSnoozedCases(
      [oldRow],
      { [key]: entry },
      { now: 20_000 },
    );
    expect(partitioned.active).toEqual([]);
    expect(partitioned.snoozed).toHaveLength(1);
    expect(partitioned.resolvedWakes).toEqual([]);

    const newerRow = makeCase({
      id: 'updated-row',
      revision: 7,
      updatedAt: 9_000,
      eventRefs: [{ id: 'event', version: 'v3' }],
    });
    expect(evaluateCaseWake(newerRow, entry)).toEqual({
      awake: true,
      reason: 'case_updated',
    });
  });

  it('clears a confirmed session-idle reminder once without deleting a replaced reminder', () => {
    const item = makeCase({ id: 'idle-case' });
    const key = caseWakeKey(item.workspaceId, item.id);
    setCaseWake(
      item,
      {
        kind: 'session_idle',
        sessionId: item.sessionId!,
        workspaceId: item.workspaceId,
      },
      10_000,
    );
    const wakeMap = readCaseWakeMap();

    // Unknown/unloaded session data wakes fail-open but keeps the reminder.
    const unknown = partitionSnoozedCases([item], wakeMap, {
      getSessionStatus: () => 'unknown',
    });
    expect(unknown.active).toEqual([item]);
    expect(unknown.resolvedWakes).toEqual([]);

    const idle = partitionSnoozedCases([item], wakeMap, {
      getSessionStatus: () => 'idle',
    });
    expect(idle.active).toEqual([item]);
    expect(idle.resolvedWakes).toHaveLength(1);

    // A newly set replacement with the same condition must survive old candidates.
    const replacement = setCaseWake(
      item,
      {
        kind: 'session_idle',
        sessionId: item.sessionId!,
        workspaceId: item.workspaceId,
      },
      20_000,
    )!;
    clearResolvedCaseWakes(idle.resolvedWakes);
    expect(readCaseWakeMap()[key]).toEqual(replacement);

    // Clearing the current entry keeps the case active when the session is busy again.
    const current = partitionSnoozedCases([item], readCaseWakeMap(), {
      getSessionStatus: () => 'idle',
    });
    clearResolvedCaseWakes(current.resolvedWakes);
    expect(readCaseWakeMap()[key]).toBeUndefined();
    expect(
      partitionSnoozedCases([item], readCaseWakeMap(), {
        getSessionStatus: () => 'busy',
      }).active,
    ).toEqual([item]);
  });

  it('clears a session-idle reminder confirmed missing so a later busy session cannot re-hide it', () => {
    const item = makeCase({ id: 'missing-case' });
    const key = caseWakeKey(item.workspaceId, item.id);
    setCaseWake(
      item,
      {
        kind: 'session_idle',
        sessionId: item.sessionId!,
        workspaceId: item.workspaceId,
      },
      10_000,
    );
    const missing = partitionSnoozedCases([item], readCaseWakeMap(), {
      getSessionStatus: () => 'missing',
    });
    expect(missing.active).toEqual([item]);
    expect(missing.resolvedWakes).toHaveLength(1);
    clearResolvedCaseWakes(missing.resolvedWakes);
    expect(readCaseWakeMap()[key]).toBeUndefined();
    expect(
      partitionSnoozedCases([item], readCaseWakeMap(), {
        getSessionStatus: () => 'busy',
      }).active,
    ).toEqual([item]);
  });

  it('useCaseWakeMap reacts to same-tab writes, cross-tab storage events, and timed wake expiry', () => {
    vi.useFakeTimers();
    const baseTime = new Date(2026, 11, 22, 10, 0, 0, 0).getTime();
    vi.setSystemTime(baseTime);

    const itemA = makeCase({ id: 'case-a' });
    const itemB = makeCase({ id: 'case-b' });
    const { result } = renderHook(() => useCaseWakeMap());
    expect(result.current).toEqual({});

    // Same-tab write triggers immediate update.
    act(() => {
      setCaseWake(itemA, { kind: 'until', until: baseTime + 60_000 }, baseTime);
    });
    expect(
      partitionSnoozedCases([itemA], result.current, { now: Date.now() })
        .snoozed,
    ).toHaveLength(1);

    // Timed wake auto-ticks right at `until`, updating snapshot reference so downstream memos wake.
    const snapshotBeforeExpiry = result.current;
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current).not.toBe(snapshotBeforeExpiry);
    expect(
      partitionSnoozedCases([itemA], result.current, { now: Date.now() })
        .active,
    ).toHaveLength(1);

    // 30-day reminder exceeds 32-bit signed setTimeout limit (~24.85d) and must not wake early.
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    const thirtyDaysLater = Date.now() + MAX_CUSTOM_WAKE_HORIZON_MS;
    act(() => {
      setCaseWake(itemB, { kind: 'until', until: thirtyDaysLater }, Date.now());
    });
    expect(
      setTimeoutSpy.mock.calls.some((call) => call[1] === 2_147_483_647),
    ).toBe(true);
    setTimeoutSpy.mockRestore();
    act(() => {
      vi.advanceTimersByTime(25 * 24 * 60 * 60 * 1000);
    });
    expect(
      partitionSnoozedCases([itemB], result.current, { now: Date.now() })
        .snoozed,
    ).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
    });
    expect(
      partitionSnoozedCases([itemB], result.current, { now: Date.now() })
        .active,
    ).toHaveLength(1);

    // Cross-tab storage event refreshes only for our storage key or clear(null).
    const snapshotBeforeUnrelated = result.current;
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'unrelated-key' }),
      );
    });
    expect(result.current).toBe(snapshotBeforeUnrelated);

    act(() => {
      window.localStorage.removeItem(CASE_WAKE_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent('storage', { key: CASE_WAKE_STORAGE_KEY }),
      );
    });
    expect(result.current).toEqual({});
  });

  it('computes tomorrow morning and validates custom future horizon bounds', () => {
    const evening = new Date(2026, 11, 31, 22, 15, 30, 0).getTime();
    const morning = new Date(computeTomorrowMorning(evening));
    expect(morning.getFullYear()).toBe(2027);
    expect(morning.getMonth()).toBe(0);
    expect(morning.getDate()).toBe(1);
    expect(morning.getHours()).toBe(9);
    expect(morning.getMinutes()).toBe(0);
    expect(morning.getSeconds()).toBe(0);

    expect(isValidCustomWakeTime(evening, evening)).toBe(false);
    expect(isValidCustomWakeTime(evening - 1, evening)).toBe(false);
    expect(isValidCustomWakeTime(evening + 1, evening)).toBe(true);
    expect(
      isValidCustomWakeTime(evening + MAX_CUSTOM_WAKE_HORIZON_MS, evening),
    ).toBe(true);
    expect(
      isValidCustomWakeTime(evening + MAX_CUSTOM_WAKE_HORIZON_MS + 1, evening),
    ).toBe(false);
    expect(isValidCustomWakeTime(Number.NaN, evening)).toBe(false);
  });
});
