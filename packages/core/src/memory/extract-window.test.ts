/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  EXTRACT_STABLE_WINDOW_ENV,
  hashCuratedEntry,
  isStableExtractionWindowEnabled,
  resolveExtractWindow,
} from './extract-window.js';
import type {
  AutoMemoryExtractCursor,
  AutoMemoryExtractWindowCursor,
} from './types.js';

function turn(role: 'user' | 'model', text: string): Content {
  return { role, parts: [{ text }] };
}

/** Alternating user/model turns ending with a model turn, like a settled one. */
function conversation(count: number, prefix = 'turn'): Content[] {
  const history: Content[] = [];
  for (let i = 0; i < count; i++) {
    history.push(turn(i % 2 === 0 ? 'user' : 'model', `${prefix}-${i}`));
  }
  if (history.length > 0 && history[history.length - 1].role === 'user') {
    history.push(turn('model', `${prefix}-ack`));
  }
  return history;
}

/** One session's pin, as a run persists it under the cursor's `windows`. */
function windowPin(
  history: Content[],
  start: number,
  overrides: Partial<AutoMemoryExtractWindowCursor> = {},
): AutoMemoryExtractWindowCursor {
  return {
    epoch: 1,
    windowStartCurated: start,
    coveredCurated: history.length,
    windowHeadHash: hashCuratedEntry(history[start]),
    windowEpochId: 'token:0',
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

/** The cursor a previous stable-window run leaves behind for `history`. */
function windowCursor(
  history: Content[],
  overrides: Partial<AutoMemoryExtractWindowCursor> = {},
  sessionId = 'session-1',
): AutoMemoryExtractCursor {
  return {
    sessionId,
    processedOffset: history.length,
    updatedAt: new Date(0).toISOString(),
    windows: {
      [sessionId]: windowPin(
        history,
        Math.max(0, history.length - 40),
        overrides,
      ),
    },
  };
}

/** The pin `sessionId` owns in a cursor; fails loudly if the test lost it. */
function pinOf(
  cursor: AutoMemoryExtractCursor,
  sessionId = 'session-1',
): AutoMemoryExtractWindowCursor {
  const pin = cursor.windows?.[sessionId];
  if (!pin) throw new Error(`missing window pin for ${sessionId}`);
  return pin;
}

describe('isStableExtractionWindowEnabled', () => {
  it('is off by default and for unknown values', () => {
    expect(isStableExtractionWindowEnabled({})).toBe(false);
    expect(
      isStableExtractionWindowEnabled({ [EXTRACT_STABLE_WINDOW_ENV]: '0' }),
    ).toBe(false);
    expect(
      isStableExtractionWindowEnabled({ [EXTRACT_STABLE_WINDOW_ENV]: 'off' }),
    ).toBe(false);
    expect(
      isStableExtractionWindowEnabled({ [EXTRACT_STABLE_WINDOW_ENV]: 'no' }),
    ).toBe(false);
  });

  it('accepts the documented opt-in spellings, trimmed and case-insensitive', () => {
    for (const raw of ['1', 'true', 'TRUE', 'on', 'YES', ' yes ']) {
      expect(
        isStableExtractionWindowEnabled({ [EXTRACT_STABLE_WINDOW_ENV]: raw }),
      ).toBe(true);
    }
  });
});

describe('hashCuratedEntry', () => {
  it('is stable for the same entry and differs when its text changes', () => {
    const entry = turn('user', 'I prefer pnpm.');
    expect(hashCuratedEntry(entry)).toBe(hashCuratedEntry({ ...entry }));
    expect(hashCuratedEntry(entry)).not.toBe(
      hashCuratedEntry(turn('user', 'I prefer npm.')),
    );
  });

  it('does not hash inline media payload bytes', () => {
    const base = {
      role: 'user' as const,
      parts: [
        {
          inlineData: { mimeType: 'image/png', data: 'AAAA' },
        },
      ],
    };
    const sameLength = {
      ...base,
      parts: [{ inlineData: { mimeType: 'image/png', data: 'BBBB' } }],
    };
    expect(hashCuratedEntry(base)).toBe(hashCuratedEntry(sameLength));
  });
});

describe('resolveExtractWindow', () => {
  it('starts a fresh epoch at the last-40 tail when no window was persisted', () => {
    const history = conversation(80);
    const resolved = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-1',
      previous: {
        sessionId: 'session-1',
        updatedAt: new Date(0).toISOString(),
      },
    });
    expect(resolved.epoch).toBe(1);
    expect(resolved.windowStartCurated).toBe(40);
    expect(resolved.coveredCurated).toBe(40);
    expect(resolved.rebaseReason).toBe('new_epoch');
    expect(resolved.windowHeadHash).toBe(hashCuratedEntry(history[40]));
  });

  it('seeds a new epoch at the last-40 tail regardless of entry size', () => {
    // No size-based seeding: the last 40 curated entries are the fallback even
    // when that suffix is large, because bounding growth is a compaction
    // policy decision (#15493).
    const history = conversation(80).map((entry, index) => ({
      ...entry,
      parts: [{ text: `${index}`.padEnd(4000, 'x') }],
    }));
    const resolved = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-1',
      previous: {
        sessionId: 'session-1',
        updatedAt: new Date(0).toISOString(),
      },
    });
    expect(resolved.rebaseReason).toBe('new_epoch');
    expect(resolved.windowStartCurated).toBe(40);
  });

  it('keeps the start index when the history only appended', () => {
    const first = conversation(60);
    const previous = windowCursor(first);
    const pin = pinOf(previous);
    const appended = [...first, turn('user', 'next'), turn('model', 'ok')];
    const resolved = resolveExtractWindow({
      curatedHistory: appended,
      sessionId: 'session-1',
      previous,
      epochId: 'token:0',
    });
    expect(resolved.rebaseReason).toBeUndefined();
    expect(resolved.epoch).toBe(pin.epoch);
    expect(resolved.windowStartCurated).toBe(pin.windowStartCurated);
    expect(resolved.coveredCurated).toBe(first.length);
  });

  it('rebases when a history-rewriting boundary changed the epoch identity', () => {
    const first = conversation(60);
    const previous = windowCursor(first);
    const pin = pinOf(previous);
    const appended = [...first, turn('user', 'next'), turn('model', 'ok')];
    const resolved = resolveExtractWindow({
      curatedHistory: appended,
      sessionId: 'session-1',
      previous,
      epochId: 'token:1',
    });
    expect(resolved.rebaseReason).toBe('epoch_id_changed');
    expect(resolved.epoch).toBe(pin.epoch + 1);
    // Seed stays at or before the covered index: the appended turns are in.
    expect(resolved.windowStartCurated).toBeLessThanOrEqual(pin.coveredCurated);
  });

  it('rebases on a session change instead of reusing another session cursor', () => {
    const history = conversation(60);
    const previous = windowCursor(history);
    const resolved = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-2',
      previous,
      epochId: 'token:0',
    });
    expect(resolved.rebaseReason).toBe('new_session');
    // Epoch counters are per session: a session with no pin of its own starts
    // its own sequence instead of inheriting the other session's top level.
    expect(resolved.epoch).toBe(1);
    expect(resolved.windowStartCurated).toBe(Math.max(0, history.length - 40));
  });

  it('rebases when the history shrank below the pinned start', () => {
    const first = conversation(60);
    const previous = windowCursor(first);
    const pin = pinOf(previous);
    const compacted = conversation(20, 'compacted');
    const resolved = resolveExtractWindow({
      curatedHistory: compacted,
      sessionId: 'session-1',
      previous,
      epochId: 'token:0',
    });
    expect(resolved.rebaseReason).toBe('history_shrank');
    expect(resolved.epoch).toBe(pin.epoch + 1);
    expect(resolved.windowStartCurated).toBe(0);
  });

  it('rebases when the entry at the pinned start was rewritten', () => {
    const first = conversation(60);
    const previous = windowCursor(first);
    const pin = pinOf(previous);
    const rewritten = first.map((entry, index) =>
      index === pin.windowStartCurated
        ? turn('user', 'compaction summary')
        : entry,
    );
    const resolved = resolveExtractWindow({
      curatedHistory: rewritten,
      sessionId: 'session-1',
      previous,
      epochId: 'token:0',
    });
    expect(resolved.rebaseReason).toBe('head_changed');
    expect(resolved.epoch).toBe(pin.epoch + 1);
  });

  it('seeds a rebased epoch no later than the first unextracted entry', () => {
    // Only the first three entries were ever covered; 47 are unextracted.
    const history = conversation(50);
    const previous = windowCursor(history, {
      windowStartCurated: 0,
      coveredCurated: 3,
      windowHeadHash: hashCuratedEntry(history[0]),
    });
    const resolved = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-1',
      previous,
      epochId: 'token:1',
    });
    expect(resolved.rebaseReason).toBe('epoch_id_changed');
    expect(resolved.coveredCurated).toBeLessThanOrEqual(3);
    expect(resolved.windowStartCurated).toBeLessThanOrEqual(3);
  });

  it('never re-slices a large window to a newer tail: no size-driven rebase', () => {
    // #15493 keeps growth bounding as the session-compaction policy's
    // decision. A tool-heavy window that is far larger than any model budget
    // must keep its pinned start across appended turns instead of sliding.
    const huge = conversation(60).map((entry, index) => ({
      ...entry,
      parts: [{ text: `${index}`.padEnd(4000, 'x') }],
    }));
    const previous = windowCursor(huge, {
      windowStartCurated: 0,
      coveredCurated: huge.length,
      windowHeadHash: hashCuratedEntry(huge[0]),
    });
    const appended = [
      ...huge,
      turn('user', 'more'),
      turn('model', 'more back'),
    ];
    const resolved = resolveExtractWindow({
      curatedHistory: appended,
      sessionId: 'session-1',
      previous,
      epochId: 'token:0',
    });
    expect(resolved.rebaseReason).toBeUndefined();
    expect(resolved.epoch).toBe(pinOf(previous).epoch);
    expect(resolved.windowStartCurated).toBe(0);
  });

  it('treats a pre-experiment cursor with only session/offset as a fresh epoch', () => {
    const history = conversation(12);
    const resolved = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-1',
      previous: {
        sessionId: 'session-1',
        processedOffset: 4,
        updatedAt: new Date(0).toISOString(),
      },
    });
    expect(resolved.rebaseReason).toBe('new_epoch');
    expect(resolved.epoch).toBe(1);
    expect(resolved.windowStartCurated).toBe(0);
  });

  it("reuses one session's pin after another session wrote the same cursor", () => {
    const historyA = conversation(60);
    const historyB = conversation(60, 'b');
    const established: AutoMemoryExtractCursor = {
      sessionId: 'session-1',
      updatedAt: new Date(0).toISOString(),
      windows: { 'session-1': windowPin(historyA, 2) },
    };

    // Session B has no pin yet, so its run rebases to its own tail and adds
    // its own map entry without touching session A's.
    const bResolved = resolveExtractWindow({
      curatedHistory: historyB,
      sessionId: 'session-2',
      previous: established,
      epochId: 'token:0',
    });
    expect(bResolved.rebaseReason).toBe('new_session');
    const afterB: AutoMemoryExtractCursor = {
      sessionId: 'session-2',
      updatedAt: new Date(0).toISOString(),
      windows: {
        ...established.windows,
        'session-2': {
          epoch: bResolved.epoch,
          windowStartCurated: bResolved.windowStartCurated,
          coveredCurated: bResolved.coveredCurated,
          windowHeadHash: bResolved.windowHeadHash,
          windowEpochId: 'token:0',
          updatedAt: new Date(0).toISOString(),
        },
      },
    };

    // B's run must not rebase A: A's pin is still the one A wrote.
    const aResolved = resolveExtractWindow({
      curatedHistory: historyA,
      sessionId: 'session-1',
      previous: afterB,
      epochId: 'token:0',
    });
    expect(aResolved.rebaseReason).toBeUndefined();
    expect(aResolved.windowStartCurated).toBe(2);
    expect(aResolved.epoch).toBe(1);
    expect(aResolved.coveredCurated).toBe(historyA.length);
  });

  it('starts a fresh epoch for a pre-experiment cursor, then reuses the written pin', () => {
    const history = conversation(80);
    const first = resolveExtractWindow({
      curatedHistory: history,
      sessionId: 'session-1',
      previous: {
        sessionId: 'session-1',
        processedOffset: 2,
        updatedAt: new Date(0).toISOString(),
      },
      epochId: 'token:0',
    });
    expect(first.rebaseReason).toBe('new_epoch');
    // `conversation(80)` ends on a model turn, so the tail starts at 40.
    expect(first.windowStartCurated).toBe(40);

    // What the run's write leaves behind: this session's pin in `windows`.
    const pin: AutoMemoryExtractWindowCursor = {
      epoch: first.epoch,
      windowStartCurated: first.windowStartCurated,
      coveredCurated: first.coveredCurated,
      windowHeadHash: first.windowHeadHash,
      windowEpochId: 'token:0',
      updatedAt: new Date(0).toISOString(),
    };
    const second = resolveExtractWindow({
      curatedHistory: [
        ...history,
        turn('user', 'another'),
        turn('model', 'ok'),
      ],
      sessionId: 'session-1',
      previous: {
        sessionId: 'session-1',
        updatedAt: pin.updatedAt,
        windows: { 'session-1': pin },
      },
      epochId: 'token:0',
    });
    expect(second.rebaseReason).toBeUndefined();
    expect(second.epoch).toBe(pin.epoch);
    expect(second.windowStartCurated).toBe(pin.windowStartCurated);
    expect(second.coveredCurated).toBe(pin.coveredCurated);
  });

  it('never mutates the persisted pins it reads', () => {
    const history = conversation(80);
    const previous: AutoMemoryExtractCursor = {
      sessionId: 'session-2',
      updatedAt: new Date(0).toISOString(),
      windows: {
        'session-1': windowPin(history, 3),
        'session-2': windowPin(history, 10, { epoch: 2 }),
      },
    };
    const snapshot = structuredClone(previous);

    for (const sessionId of ['session-1', 'session-2', 'session-3']) {
      resolveExtractWindow({
        curatedHistory: history,
        sessionId,
        previous,
        epochId: 'token:0',
      });
    }

    expect(previous).toEqual(snapshot);
    expect(previous.windows?.['session-1']).toEqual(windowPin(history, 3));
  });
});
