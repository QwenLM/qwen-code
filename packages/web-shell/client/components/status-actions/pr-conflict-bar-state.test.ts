// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  clearPrConflictResolving,
  createPrConflictOptimisticState,
  DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS,
  formatPrConflictBarSummary,
  isPrConflictResolving,
  markPrConflictResolving,
  nextPrConflictOptimisticExpiry,
  prConflictResolvingLabel,
  reconcilePrConflictOptimisticState,
  usePrConflictOptimisticState,
  type PrConflictOptimisticSnapshot,
  type UsePrConflictOptimisticStateResult,
} from './pr-conflict-bar-state';

describe('formatPrConflictBarSummary', () => {
  it('returns undefined when summary is absent or has no positive signal', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      expect(formatPrConflictBarSummary(undefined, language)).toBeUndefined();
      expect(formatPrConflictBarSummary({}, language)).toBeUndefined();
      expect(
        formatPrConflictBarSummary(
          {
            conflictingFileCount: 0,
            truncated: true,
            behindCount: 0,
            shallowUnrelatedHistories: false,
          },
          language,
        ),
      ).toBeUndefined();
      expect(
        formatPrConflictBarSummary(
          {
            conflictingFileCount: -3,
            behindCount: Number.NaN,
          },
          language,
        ),
      ).toBeUndefined();
    }
  });

  it('formats compact single-line summaries across all supported languages', () => {
    expect(
      formatPrConflictBarSummary(
        { conflictingFileCount: 1, behindCount: 12 },
        'en',
      ),
    ).toBe('1 file · 12 behind');
    expect(
      formatPrConflictBarSummary(
        {
          conflictingFileCount: 2,
          behindCount: 404,
          shallowUnrelatedHistories: true,
        },
        'en',
      ),
    ).toBe('2 files · 404 behind · shallow');
    expect(
      formatPrConflictBarSummary(
        { conflictingFileCount: 20, truncated: true },
        'en',
      ),
    ).toBe('20+ files');

    expect(
      formatPrConflictBarSummary(
        {
          conflictingFileCount: 2,
          behindCount: 404,
          shallowUnrelatedHistories: true,
        },
        'zh-CN',
      ),
    ).toBe('2 文件 · 落后 404 · 浅克隆');
    expect(
      formatPrConflictBarSummary(
        { conflictingFileCount: 15, truncated: true },
        'zh-CN',
      ),
    ).toBe('15+ 文件');

    const zhTwFull = formatPrConflictBarSummary(
      {
        conflictingFileCount: 2,
        behindCount: 404,
        shallowUnrelatedHistories: true,
      },
      'zh-TW',
    );
    expect(zhTwFull).toBe('2 檔案 · 落後 404 · 淺複製');
    expect(zhTwFull).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    expect(prConflictResolvingLabel('zh-TW')).not.toMatch(
      SIMPLIFIED_ONLY_GLYPHS,
    );

    expect(formatPrConflictBarSummary({ conflictingFileCount: 1 }, 'ru')).toBe(
      '1 файл',
    );
    expect(formatPrConflictBarSummary({ conflictingFileCount: 2 }, 'ru')).toBe(
      '2 файла',
    );
    expect(formatPrConflictBarSummary({ conflictingFileCount: 11 }, 'ru')).toBe(
      '11 файлов',
    );
    expect(
      formatPrConflictBarSummary(
        {
          conflictingFileCount: 20,
          truncated: true,
          behindCount: 9,
          shallowUnrelatedHistories: true,
        },
        'ru',
      ),
    ).toBe('20+ файлов · отстаёт на 9 · неполный клон');

    expect(
      formatPrConflictBarSummary(
        {
          conflictingFileCount: 2,
          behindCount: 5,
          shallowUnrelatedHistories: true,
        },
        'ar',
      ),
    ).toBe('ملفان · متأخر 5 · استنساخ سطحي');
    expect(formatPrConflictBarSummary({ conflictingFileCount: 1 }, 'ar')).toBe(
      'ملف واحد',
    );
    expect(formatPrConflictBarSummary({ conflictingFileCount: 3 }, 'ar')).toBe(
      '3 ملفات',
    );
    expect(
      formatPrConflictBarSummary(
        { conflictingFileCount: 12, truncated: true },
        'ar',
      ),
    ).toBe('12+ ملف');

    expect(
      formatPrConflictBarSummary(
        {
          conflictingFileCount: 2,
          behindCount: 5,
          shallowUnrelatedHistories: true,
        },
        'ja',
      ),
    ).toBe('2 ファイル · 5 コミット遅れ · 浅いクローン');
  });

  it('defines non-empty resolving labels for every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      expect(prConflictResolvingLabel(language).trim()).not.toBe('');
    }
  });
});

describe('PrConflictOptimisticState', () => {
  const baseNow = Date.parse('2026-12-22T07:20:00Z');
  const observedAt = '2026-12-22T07:18:30Z';

  it('tracks resolving per (sessionId, prNumber, observedAt) and clears on observedAt advance, conflict clear, TTL, or manual clear', () => {
    let state = createPrConflictOptimisticState();
    const snap: PrConflictOptimisticSnapshot = {
      sessionId: 's1',
      prNumber: 21894,
      observedAt,
      hasConflict: true,
    };

    state = markPrConflictResolving(
      state,
      { sessionId: 's1', prNumber: 21894, observedAt },
      { now: baseNow },
    );
    expect(isPrConflictResolving(state, snap, baseNow + 1000)).toBe(true);
    expect(
      isPrConflictResolving(state, { ...snap, prNumber: 999 }, baseNow + 1000),
    ).toBe(false);
    expect(nextPrConflictOptimisticExpiry(state)).toBe(
      baseNow + DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS,
    );

    // Equivalent timestamp in another timezone or older out-of-order snapshot does not clear early.
    expect(
      isPrConflictResolving(
        state,
        { ...snap, observedAt: '2026-12-22T15:18:30+08:00' },
        baseNow + 2000,
      ),
    ).toBe(true);
    expect(
      isPrConflictResolving(
        state,
        { ...snap, observedAt: '2026-12-22T07:18:00Z' },
        baseNow + 2000,
      ),
    ).toBe(true);

    // Advancing observedAt clears resolving immediately.
    const refreshedSnap = { ...snap, observedAt: '2026-12-22T07:21:00Z' };
    expect(isPrConflictResolving(state, refreshedSnap, baseNow + 3000)).toBe(
      false,
    );
    const afterRefresh = reconcilePrConflictOptimisticState(
      state,
      refreshedSnap,
      baseNow + 3000,
    );
    expect(afterRefresh.size).toBe(0);

    // Conflict disappearing clears resolving immediately.
    const clearedConflictSnap = { ...snap, hasConflict: false };
    expect(
      isPrConflictResolving(state, clearedConflictSnap, baseNow + 3000),
    ).toBe(false);
    expect(
      reconcilePrConflictOptimisticState(
        state,
        clearedConflictSnap,
        baseNow + 3000,
      ).size,
    ).toBe(0);

    // TTL expiration clears resolving automatically.
    const expiredAt = baseNow + DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS;
    expect(isPrConflictResolving(state, snap, expiredAt)).toBe(false);
    expect(
      reconcilePrConflictOptimisticState(state, undefined, expiredAt).size,
    ).toBe(0);

    // Manual clear removes only the target entry and is idempotent.
    const cleared = clearPrConflictResolving(state, {
      sessionId: 's1',
      prNumber: 21894,
    });
    expect(cleared.size).toBe(0);
    expect(
      clearPrConflictResolving(cleared, { sessionId: 's1', prNumber: 21894 }),
    ).toBe(cleared);
  });

  it('ignores invalid targets and non-positive TTLs', () => {
    const empty = createPrConflictOptimisticState();
    expect(
      markPrConflictResolving(
        empty,
        { sessionId: ' ', prNumber: 1, observedAt },
        { now: baseNow },
      ),
    ).toBe(empty);
    expect(
      markPrConflictResolving(
        empty,
        { sessionId: 's1', prNumber: 0, observedAt },
        { now: baseNow },
      ),
    ).toBe(empty);
    expect(
      markPrConflictResolving(
        empty,
        { sessionId: 's1', prNumber: 1, observedAt },
        { now: baseNow, ttlMs: 0 },
      ),
    ).toBe(empty);
  });
});

describe('usePrConflictOptimisticState', () => {
  it('clears optimistic resolving on observedAt advance, conflict disappearance, manual clear, and TTL expiry', () => {
    const baseNow = Date.parse('2026-12-22T07:20:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(baseNow);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let latest!: UsePrConflictOptimisticStateResult;

    function Probe({
      snapshot,
      ttlMs,
    }: {
      snapshot?: PrConflictOptimisticSnapshot;
      ttlMs?: number;
    }) {
      latest = usePrConflictOptimisticState({ snapshot, ttlMs });
      return null;
    }

    const baseSnap: PrConflictOptimisticSnapshot = {
      sessionId: 's1',
      prNumber: 21894,
      observedAt: '2026-12-22T07:18:30Z',
      hasConflict: true,
    };

    try {
      act(() =>
        root.render(
          createElement(Probe, { snapshot: baseSnap, ttlMs: 60_000 }),
        ),
      );
      expect(latest.resolving).toBe(false);

      act(() =>
        latest.markResolving({
          sessionId: 's1',
          prNumber: 21894,
          observedAt: '2026-12-22T07:18:30Z',
        }),
      );
      expect(latest.resolving).toBe(true);
      expect(latest.isResolving(baseSnap)).toBe(true);

      // TTL expiry clears automatically.
      act(() => vi.advanceTimersByTime(60_000));
      expect(latest.resolving).toBe(false);
      expect(latest.state.size).toBe(0);

      // Marking again and advancing observedAt reconciles & clears.
      act(() =>
        latest.markResolving({
          sessionId: 's1',
          prNumber: 21894,
          observedAt: '2026-12-22T07:18:30Z',
        }),
      );
      expect(latest.resolving).toBe(true);

      act(() =>
        root.render(
          createElement(Probe, {
            snapshot: { ...baseSnap, observedAt: '2026-12-22T07:22:00Z' },
            ttlMs: 60_000,
          }),
        ),
      );
      expect(latest.resolving).toBe(false);
      expect(latest.state.size).toBe(0);

      // Marking again and clearing manually resets immediately.
      act(() =>
        latest.markResolving({
          sessionId: 's1',
          prNumber: 21894,
          observedAt: '2026-12-22T07:22:00Z',
        }),
      );
      expect(latest.resolving).toBe(true);
      act(() => latest.clearResolving({ sessionId: 's1', prNumber: 21894 }));
      expect(latest.resolving).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });
});
