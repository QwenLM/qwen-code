// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { getTranslator } from '../../i18n';
import {
  getSessionIdentity,
  type SessionCard,
} from '../overview/overview-model';
import {
  deriveEventInboxAttention,
  deriveEventInboxAttentionCount,
} from './event-inbox-attention';
import {
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  makeEventInboxId,
  reconcileEventInbox,
  reprojectEventInboxState,
  selectTabItems,
  writeInboxAckMap,
} from './event-inbox-model';
import {
  MAX_SNOOZE_ENTRIES,
  SNOOZE_STORAGE_KEY,
  buildSnoozePresets,
  formatSnoozeRemaining,
  formatSnoozeTargetTime,
  parseCustomSnoozeInput,
  pruneExpiredStoredSnoozes,
  readInboxSnoozeMap,
  writeInboxSnoozeMap,
  type EventInboxSnoozeMap,
} from './event-inbox-snooze';

function ensureTestStorage() {
  if (typeof window.localStorage?.getItem === 'function') return;
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
}

function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'sess-1',
    label: 'Alpha Session',
    status: 'error',
    updatedAt: '2026-12-22T09:00:00.000Z',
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

beforeAll(() => {
  ensureTestStorage();
});

beforeEach(() => {
  window.localStorage.clear();
  writeInboxAckMap({});
  writeInboxSnoozeMap({});
});

afterEach(() => {
  window.localStorage.clear();
  writeInboxAckMap({});
  writeInboxSnoozeMap({});
});

describe('event-inbox-snooze helpers & persistence', () => {
  it('computes strictly increasing presets across morning, afternoon, evening, and Sunday', () => {
    const wedMorning = new Date(2026, 11, 23, 9, 30, 0, 0);
    const morningPresets = buildSnoozePresets(wedMorning);
    expect(morningPresets.map((p) => p.id)).toEqual([
      'in_1_hour',
      'later_today',
      'tomorrow_morning',
      'next_monday',
    ]);
    expect(morningPresets[1]!.until.getHours()).toBe(14);
    expect(morningPresets[2]!.until.getDate()).toBe(24);
    expect(morningPresets[2]!.until.getHours()).toBe(9);
    expect(morningPresets[3]!.until.getDay()).toBe(1);
    for (let i = 1; i < morningPresets.length; i += 1) {
      expect(morningPresets[i]!.until.getTime()).toBeGreaterThan(
        morningPresets[i - 1]!.until.getTime(),
      );
    }

    const wedAfternoon = buildSnoozePresets(
      new Date(2026, 11, 23, 15, 0, 0, 0),
    );
    expect(
      wedAfternoon.find((p) => p.id === 'later_today')!.until.getHours(),
    ).toBe(18);

    const wedEvening = buildSnoozePresets(new Date(2026, 11, 23, 18, 0, 0, 0));
    expect(
      wedEvening.find((p) => p.id === 'later_today')!.until.getHours(),
    ).toBe(21);

    // Late night on Sunday: omits later_today, and next_monday skips tomorrow's Monday (+8 days).
    const sunLate = new Date(2026, 11, 20, 21, 30, 0, 0);
    const sundayPresets = buildSnoozePresets(sunLate);
    expect(sundayPresets.map((p) => p.id)).toEqual([
      'in_1_hour',
      'tomorrow_morning',
      'next_monday',
    ]);
    expect(sundayPresets[1]!.until.getDate()).toBe(21);
    expect(sundayPresets[2]!.until.getDate()).toBe(28);
    expect(sundayPresets[2]!.until.getDay()).toBe(1);
  });

  it('validates custom datetime-local input boundaries', () => {
    const now = new Date(2026, 11, 22, 10, 0, 0, 0);
    expect(parseCustomSnoozeInput('2026-12-22T11:30', now)).toEqual({
      ok: true,
      until: new Date(2026, 11, 22, 11, 30, 0, 0),
    });
    expect(parseCustomSnoozeInput('2026-12-22T09:59', now)).toEqual({
      ok: false,
      reason: 'past',
    });
    expect(parseCustomSnoozeInput('2028-02-01T09:00', now)).toEqual({
      ok: false,
      reason: 'too_far',
    });
    expect(parseCustomSnoozeInput('2026-02-31T09:00', now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(parseCustomSnoozeInput('not-a-date', now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('persists snoozes, prunes expired/malformed entries, rejects malformed JSON/prototype payloads, caps size, and falls back to memory on storage error', () => {
    const now = 1_700_000_000_000;
    window.localStorage.setItem(SNOOZE_STORAGE_KEY, '{"truncated":');
    expect(readInboxSnoozeMap(now)).toEqual({});
    window.localStorage.setItem(SNOOZE_STORAGE_KEY, '[]');
    expect(readInboxSnoozeMap(now)).toEqual({});
    window.localStorage.setItem(
      SNOOZE_STORAGE_KEY,
      `{"__proto__":{"snoozeUntil":${now + 60_000},"snoozedAt":${now}}}`,
    );
    const protoParsed = readInboxSnoozeMap(now);
    expect(protoParsed).toEqual({});
    expect(Object.getPrototypeOf(protoParsed)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).snoozeUntil).toBeUndefined();

    window.localStorage.setItem(
      SNOOZE_STORAGE_KEY,
      JSON.stringify({
        expired: { snoozeUntil: now - 10, snoozedAt: now - 1000 },
        valid: { snoozeUntil: now + 60_000, snoozedAt: now },
        malformed: { snoozeUntil: 'bad' },
      }),
    );
    expect(readInboxSnoozeMap(now)).toEqual({
      valid: { snoozeUntil: now + 60_000, snoozedAt: now },
    });
    expect(pruneExpiredStoredSnoozes(now)).toBe(true);
    expect(pruneExpiredStoredSnoozes(now)).toBe(false);

    const overflow: EventInboxSnoozeMap = {};
    for (let i = 0; i < MAX_SNOOZE_ENTRIES + 20; i += 1) {
      overflow[`item-${i}`] = {
        snoozeUntil: now + 60_000 + i,
        snoozedAt: now + i,
      };
    }
    writeInboxSnoozeMap(overflow, now);
    expect(Object.keys(readInboxSnoozeMap(now))).toHaveLength(
      MAX_SNOOZE_ENTRIES,
    );

    const storageProto = Object.getPrototypeOf(window.localStorage) as Storage;
    const setItemTarget = Object.prototype.hasOwnProperty.call(
      window.localStorage,
      'setItem',
    )
      ? window.localStorage
      : storageProto;
    const setItemSpy = vi
      .spyOn(setItemTarget, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
    try {
      writeInboxSnoozeMap(
        { fallback: { snoozeUntil: now + 120_000, snoozedAt: now } },
        now,
      );
      expect(Object.keys(readInboxSnoozeMap(now))).toEqual(['fallback']);
      expect(pruneExpiredStoredSnoozes(now + 120_001)).toBe(true);
      expect(readInboxSnoozeMap(now + 120_001)).toEqual({});
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('formats wake times and remaining durations cleanly', () => {
    const t = getTranslator('en');
    const now = new Date(2026, 11, 22, 10, 0, 0, 0).getTime();
    expect(formatSnoozeRemaining(now + 20_000, now, t)).toBe('<1m left');
    expect(formatSnoozeRemaining(now + 25 * 60_000, now, t)).toBe('25m left');
    expect(formatSnoozeRemaining(now + 3 * 3_600_000, now, t)).toBe('3h left');
    expect(formatSnoozeRemaining(now + 2 * 86_400_000, now, t)).toBe('2d left');
    expect(
      formatSnoozeTargetTime(
        new Date(2026, 11, 22, 14, 0).getTime(),
        now,
        'en',
      ),
    ).toBe('2:00 PM');
    expect(
      formatSnoozeTargetTime(
        new Date(2026, 11, 24, 14, 0).getTime(),
        now,
        'en',
      ),
    ).toBe('Thu 2:00 PM');
    expect(
      formatSnoozeTargetTime(
        new Date(2026, 11, 31, 10, 0).getTime(),
        now,
        'en',
      ),
    ).toBe('Dec 31, 10:00 AM');
    expect(
      formatSnoozeTargetTime(new Date(2027, 0, 1, 10, 0).getTime(), now, 'en'),
    ).toBe('Jan 1, 2027, 10:00 AM');
  });
});

describe('event-inbox snooze model & attention follow-ups', () => {
  it('uses permission precedence for dual permission+question sessions when snoozing the only card', () => {
    const now = 1_700_000_000_000;
    const dual = {
      sessionId: 'dual-1',
      workspaceCwd: '/repo/alpha',
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
    };
    const permissionId = makeEventInboxId(
      getSessionIdentity(dual),
      'permission_requested',
    );
    const snoozeMap: EventInboxSnoozeMap = {
      [permissionId]: { snoozeUntil: now + 60_000, snoozedAt: now },
    };

    expect(
      deriveEventInboxAttentionCount({
        sessions: [dual],
        ackMap: {},
        snoozeMap,
        now,
      }),
    ).toBe(0);
    expect(
      deriveEventInboxAttention({
        sessions: [dual],
        ackMap: {},
        snoozeMap,
        now,
      }).eventIds,
    ).toEqual(new Set());
    expect(
      deriveEventInboxAttentionCount({
        sessions: [dual],
        ackMap: {},
        snoozeMap,
        now: now + 60_000,
      }),
    ).toBe(1);
  });

  it('ignores an orphaned snooze entry when the same session errors again with a new fingerprint', () => {
    const now = 1_700_000_000_000;
    const firstCard = makeCard({ sessionId: 's' });
    const initial = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [firstCard],
      ackMap: {},
      now,
    });
    const item = initial.activeItems[0]!;
    const snoozeMap: EventInboxSnoozeMap = {
      [item.id]: {
        snoozeUntil: now + 24 * 60 * 60 * 1000,
        snoozedAt: now,
        fingerprint: item.fingerprint,
      },
    };
    const snoozed = reconcileEventInbox(initial, {
      cards: [firstCard],
      ackMap: {},
      snoozeMap,
      now,
    });
    expect(snoozed.snoozedItems).toHaveLength(1);

    const recovered = reconcileEventInbox(snoozed, {
      cards: [
        makeCard({
          sessionId: 's',
          status: 'idle',
          isLive: false,
          updatedAt: '2026-12-22T09:10:00.000Z',
        }),
      ],
      ackMap: {},
      snoozeMap,
      now: now + 10 * 60_000,
    });
    expect(recovered.snoozedItems).toHaveLength(0);

    const fresh = reconcileEventInbox(recovered, {
      cards: [
        makeCard({
          sessionId: 's',
          updatedAt: '2026-12-22T11:00:00.000Z',
        }),
      ],
      ackMap: {},
      snoozeMap,
      now: now + 2 * 60 * 60_000,
    });
    expect(fresh.activeItems.map((entry) => entry.id)).toEqual([item.id]);
    expect(fresh.activeItems[0]!.fingerprint).not.toBe(item.fingerprint);
    expect(fresh.snoozedItems).toHaveLength(0);
    expect(selectTabItems(fresh, 'inbox').map((entry) => entry.id)).toEqual([
      item.id,
    ]);
  });

  it('resolves acked items over an overlapping future snooze', () => {
    const now = 1_700_000_000_000;
    const card = makeCard({ sessionId: 'overlap' });
    const initial = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [card],
      ackMap: {},
      now,
    });
    const item = initial.activeItems[0]!;
    const snoozeMap: EventInboxSnoozeMap = {
      [item.id]: {
        snoozeUntil: now + 24 * 60 * 60 * 1000,
        snoozedAt: now,
        fingerprint: item.fingerprint,
      },
    };
    const snoozed = reprojectEventInboxState(initial, {}, snoozeMap, now);
    expect(snoozed.snoozedItems).toHaveLength(1);

    const { nextState, ackPatch } = applyAckToEngineState(
      snoozed,
      [item],
      now + 1_000,
    );
    const reprojected = reprojectEventInboxState(
      nextState,
      ackPatch,
      snoozeMap,
      now + 1_000,
    );
    expect(reprojected.activeItems).toHaveLength(0);
    expect(reprojected.snoozedItems).toHaveLength(0);
    expect(reprojected.resolvedItems[0]?.item.id).toBe(item.id);
    expect(reprojected.resolvedItems[0]?.reason).toBe('acked');
  });
});
