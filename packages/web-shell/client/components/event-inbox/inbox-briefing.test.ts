// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveInboxDecisionScope } from './event-inbox-attention';
import {
  BRIEFING_WATERMARK_STORAGE_KEY,
  MAX_BRIEFING_SCOPES,
  MAX_BRIEFING_SEEN_KEYS,
  computeInboxBriefing,
  readBriefingWatermark,
  writeBriefingWatermark,
} from './inbox-briefing';

function makeCase(
  id: string,
  overrides: Partial<DaemonInboxCase> = {},
): DaemonInboxCase {
  return {
    id,
    workspaceId: 'ws-alpha',
    correlationKey: `corr-${id}`,
    title: `Case ${id}`,
    summary: `Summary for ${id}`,
    eventRefs: [{ id: `ev-${id}`, version: 'v1' }],
    policyIds: [],
    state: 'awaiting_user',
    revision: 1,
    attempts: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('inbox-briefing', () => {
  it('stays quiet on first visit without a watermark and never fabricates unverified counts', () => {
    const items = [makeCase('c1'), makeCase('c2')];
    const briefing = computeInboxBriefing(items, undefined, {
      manualCount: 3,
    });

    expect(briefing).toEqual({
      newCases: [],
      manualCount: 3,
      hasChanges: false,
    });
    expect('activeCount' in briefing).toBe(false);
    expect(Object.keys(briefing).sort()).toEqual([
      'hasChanges',
      'manualCount',
      'newCases',
    ]);
  });

  it('computes newly arrived awaiting_user cases since the last watermark and ignores other states', () => {
    const scope = resolveInboxDecisionScope([
      { id: 'ws-alpha', trusted: true },
      { id: 'ws-untrusted', trusted: false },
    ]);
    const initial = [
      makeCase('old-1', { updatedAt: 1_000 }),
      makeCase('running-1', { state: 'running', updatedAt: 1_500 }),
    ];

    const baseline = writeBriefingWatermark(scope, initial, 2_000);
    expect(baseline).toEqual({
      seenAt: 2_000,
      seenCaseKeys: [JSON.stringify(['ws-alpha', 'old-1'])],
    });
    expect(readBriefingWatermark(scope)).toEqual(baseline);

    expect(computeInboxBriefing(initial, baseline)).toEqual({
      newCases: [],
      manualCount: 0,
      hasChanges: false,
    });

    const nextItems = [
      ...initial,
      makeCase('new-older', { createdAt: 1_900, updatedAt: 1_900 }),
      makeCase('new-newer', { createdAt: 2_500, updatedAt: 3_000 }),
      makeCase('done-1', { state: 'completed', updatedAt: 4_000 }),
      makeCase('cancelled-1', { state: 'cancelled', updatedAt: 4_100 }),
      makeCase('deferred-1', { state: 'deferred', updatedAt: 4_200 }),
    ];

    const briefing = computeInboxBriefing(nextItems, baseline, {
      activeCount: 2,
      manualCount: 1,
    });

    expect(briefing.hasChanges).toBe(true);
    expect(briefing.newCases.map((item) => item.id)).toEqual([
      'new-newer',
      'new-older',
    ]);
    expect(briefing.activeCount).toBe(2);
    expect(briefing.manualCount).toBe(1);
  });

  it('records an empty baseline so arrivals after an empty first visit surface as new', () => {
    const scope = resolveInboxDecisionScope([
      { id: 'ws-alpha', trusted: true },
    ]);
    const baseline = writeBriefingWatermark(scope, [], 1_000);
    expect(baseline).toEqual({ seenAt: 1_000, seenCaseKeys: [] });

    const arrival = makeCase('fresh-1', { updatedAt: 2_000 });
    const briefing = computeInboxBriefing(
      [arrival],
      readBriefingWatermark(scope),
    );
    expect(briefing.hasChanges).toBe(true);
    expect(briefing.newCases).toEqual([arrival]);
  });

  it('deduplicates repeated cases by latest revision before checking awaiting_user', () => {
    const scope = '["ws-alpha"]';
    const baseline = writeBriefingWatermark(scope, [], 1_000);
    const items = [
      makeCase('c1', { revision: 1, state: 'awaiting_user', updatedAt: 2_000 }),
      makeCase('c1', { revision: 2, state: 'running', updatedAt: 2_500 }),
      makeCase('c2', { revision: 1, state: 'awaiting_user', updatedAt: 2_100 }),
      makeCase('c2', {
        revision: 3,
        state: 'awaiting_user',
        title: 'Latest c2',
        updatedAt: 2_600,
      }),
    ];

    const briefing = computeInboxBriefing(items, baseline);
    expect(briefing.hasChanges).toBe(true);
    expect(briefing.newCases).toHaveLength(1);
    expect(briefing.newCases[0]?.title).toBe('Latest c2');
  });

  it('keeps hasChanges false when only activeCount or manualCount are nonzero without new awaiting cases', () => {
    const scope = '["ws-alpha"]';
    const existing = [makeCase('c1')];
    const baseline = writeBriefingWatermark(scope, existing, 1_000);

    const briefing = computeInboxBriefing(existing, baseline, {
      activeCount: 4,
      manualCount: 5,
    });
    expect(briefing).toEqual({
      newCases: [],
      activeCount: 4,
      manualCount: 5,
      hasChanges: false,
    });
  });

  it('normalizes negative, fractional, and non-finite meta counts safely', () => {
    const baseline = writeBriefingWatermark('["ws-alpha"]', [], 1_000);
    const items = [makeCase('c1')];

    expect(
      computeInboxBriefing(items, baseline, {
        activeCount: Number.NaN,
        manualCount: -3,
      }),
    ).toEqual({
      newCases: items,
      manualCount: 0,
      hasChanges: true,
    });

    expect(
      computeInboxBriefing(items, baseline, {
        activeCount: 2.9,
        manualCount: 1.7,
      }),
    ).toEqual({
      newCases: items,
      activeCount: 2,
      manualCount: 1,
      hasChanges: true,
    });
  });

  it('isolates watermarks by trusted scope and uses only the dedicated storage key', () => {
    const scopeA = resolveInboxDecisionScope([{ id: 'ws-a', trusted: true }]);
    const scopeB = resolveInboxDecisionScope([
      { id: 'ws-a', trusted: true },
      { id: 'ws-b', trusted: true },
    ]);

    window.localStorage.setItem('qwen-web-shell-event-inbox-acks-v1', 'keep');

    writeBriefingWatermark(
      scopeA,
      [makeCase('a1', { workspaceId: 'ws-a' })],
      1,
    );
    writeBriefingWatermark(
      scopeB,
      [makeCase('b1', { workspaceId: 'ws-b' })],
      2,
    );

    expect(readBriefingWatermark(scopeA)?.seenCaseKeys).toEqual([
      JSON.stringify(['ws-a', 'a1']),
    ]);
    expect(readBriefingWatermark(scopeB)?.seenCaseKeys).toEqual([
      JSON.stringify(['ws-b', 'b1']),
    ]);
    expect(readBriefingWatermark(undefined)).toBeUndefined();
    expect(readBriefingWatermark('')).toBeUndefined();
    expect(
      writeBriefingWatermark(undefined, [makeCase('x')], 3),
    ).toBeUndefined();
    expect(
      window.localStorage.getItem('qwen-web-shell-event-inbox-acks-v1'),
    ).toBe('keep');
    expect(
      window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY),
    ).toBeTruthy();
  });

  it('blocks prototype pollution keys and ignores malformed or hostile storage payloads', () => {
    expect(
      writeBriefingWatermark('__proto__', [makeCase('c1')], 1_000),
    ).toBeUndefined();
    expect(
      writeBriefingWatermark('constructor', [makeCase('c1')], 1_000),
    ).toBeUndefined();
    expect(
      writeBriefingWatermark('prototype', [makeCase('c1')], 1_000),
    ).toBeUndefined();
    expect(readBriefingWatermark('__proto__')).toBeUndefined();
    expect(readBriefingWatermark('constructor')).toBeUndefined();
    expect(readBriefingWatermark('toString')).toBeUndefined();

    for (const payload of [
      '{not-json',
      'null',
      '[]',
      '{"__proto__":{"polluted":true}}',
      '{"version":2,"entries":[]}',
      '{"version":1,"entries":[{"scope":"__proto__","seenAt":1,"seenCaseKeys":["a"]},{"scope":"ok","seenAt":-1,"seenCaseKeys":[]},{"scope":"ok2","seenAt":1,"seenCaseKeys":"bad"}]}',
    ]) {
      window.localStorage.setItem(BRIEFING_WATERMARK_STORAGE_KEY, payload);
      expect(readBriefingWatermark('__proto__')).toBeUndefined();
      expect(readBriefingWatermark('ok')).toBeUndefined();
      expect(readBriefingWatermark('ok2')).toBeUndefined();
      expect(
        (Object.prototype as Record<string, unknown>)['polluted'],
      ).toBeUndefined();
    }

    // Valid trusted scope whose workspace id literally contains "__proto__" still works.
    const literalProtoWorkspaceScope = resolveInboxDecisionScope([
      { id: '__proto__', trusted: true },
    ]);
    writeBriefingWatermark(literalProtoWorkspaceScope, [makeCase('p1')], 1_000);
    expect(readBriefingWatermark(literalProtoWorkspaceScope)).toEqual({
      seenAt: 1_000,
      seenCaseKeys: [JSON.stringify(['ws-alpha', 'p1'])],
    });
  });

  it('enforces scope and seen-key capacity caps without resurfacing evicted older cases', () => {
    for (let i = 0; i < MAX_BRIEFING_SCOPES + 6; i++) {
      writeBriefingWatermark(`["ws-${i}"]`, [], 1_000 + i);
    }
    expect(readBriefingWatermark('["ws-0"]')).toBeUndefined();
    expect(readBriefingWatermark('["ws-5"]')).toBeUndefined();
    expect(readBriefingWatermark('["ws-6"]')?.seenAt).toBe(1_006);
    expect(
      readBriefingWatermark(`["ws-${MAX_BRIEFING_SCOPES + 5}"]`)?.seenAt,
    ).toBe(1_000 + MAX_BRIEFING_SCOPES + 5);

    const overflowScope = '["ws-big"]';
    const manyCases = Array.from(
      { length: MAX_BRIEFING_SEEN_KEYS + 15 },
      (_, index) =>
        makeCase(`case-${index}`, {
          createdAt: 100 + index,
          updatedAt: 100 + index,
        }),
    );
    const seenAt = 10_000;
    const watermark = writeBriefingWatermark(overflowScope, manyCases, seenAt);
    expect(watermark?.seenCaseKeys).toHaveLength(MAX_BRIEFING_SEEN_KEYS);
    expect(watermark?.truncated).toBe(true);

    // Re-evaluating the same 515 old cases must stay quiet despite eviction of the oldest 15.
    expect(computeInboxBriefing(manyCases, watermark).hasChanges).toBe(false);

    // A genuinely newer arrival after seenAt still surfaces.
    const newer = makeCase('brand-new', {
      createdAt: seenAt + 1,
      updatedAt: seenAt + 1,
    });
    const briefing = computeInboxBriefing([...manyCases, newer], watermark);
    expect(briefing.hasChanges).toBe(true);
    expect(briefing.newCases).toEqual([newer]);

    // Clock skew: evicted older cases with daemon timestamps ahead of browser seenAt
    // still stay suppressed because cutoffAt tracks the evicted boundary.
    const skewedCases = Array.from(
      { length: MAX_BRIEFING_SEEN_KEYS + 10 },
      (_, index) =>
        makeCase(`skew-${index}`, {
          createdAt: 20_000 + index,
          updatedAt: 20_000 + index,
        }),
    );
    const skewedWatermark = writeBriefingWatermark(
      '["ws-skew"]',
      skewedCases,
      19_000,
    );
    expect(skewedWatermark?.seenAt).toBe(19_000);
    expect(skewedWatermark?.truncated).toBe(true);
    expect(computeInboxBriefing(skewedCases, skewedWatermark).hasChanges).toBe(
      false,
    );
    const skewedNew = makeCase('skew-new', {
      createdAt: 25_000,
      updatedAt: 25_000,
    });
    expect(
      computeInboxBriefing([...skewedCases, skewedNew], skewedWatermark)
        .newCases,
    ).toEqual([skewedNew]);
  });

  it('bounds truncated eviction by daemon timestamps so a leading browser clock never hides new cases', () => {
    const oldCases = Array.from(
      { length: MAX_BRIEFING_SEEN_KEYS },
      (_, index) =>
        makeCase(`old-${index}`, {
          createdAt: 1_000 + index,
          updatedAt: 1_000 + index,
        }),
    );
    const browserSeenAt = 62_000;
    const exactCap = writeBriefingWatermark(
      '["ws-clock-cap"]',
      oldCases,
      browserSeenAt,
    );
    expect(exactCap?.truncated).toBeUndefined();
    const arrival = makeCase('after-away', {
      createdAt: 3_000,
      updatedAt: 3_000,
    });
    expect(
      computeInboxBriefing([...oldCases, arrival], exactCap).newCases,
    ).toEqual([arrival]);

    // One evicted record: the cutoff must come from its daemon timestamps
    // (1000), never from the browser's ahead-of-daemon seenAt (62000).
    const overflowCases = Array.from(
      { length: MAX_BRIEFING_SEEN_KEYS + 1 },
      (_, index) =>
        makeCase(`over-${index}`, {
          createdAt: 1_000 + index,
          updatedAt: 1_000 + index,
        }),
    );
    const overCap = writeBriefingWatermark(
      '["ws-clock-over"]',
      overflowCases,
      browserSeenAt,
    );
    expect(overCap?.truncated).toBe(true);
    expect(overCap?.cutoffAt).toBe(1_000);
    // The evicted old case stays suppressed and the newer arrival surfaces.
    const briefing = computeInboxBriefing([...overflowCases, arrival], overCap);
    expect(briefing.newCases).toEqual([arrival]);
    expect(briefing.newCases.map((item) => item.id)).not.toContain('over-0');
  });

  it('retains the most recently written scope under equal timestamps and separates identical case ids across workspaces', () => {
    for (let i = 0; i < MAX_BRIEFING_SCOPES + 4; i++) {
      writeBriefingWatermark(`["same-ts-${i}"]`, [], 5_000);
    }
    expect(readBriefingWatermark('["same-ts-0"]')).toBeUndefined();
    expect(
      readBriefingWatermark(`["same-ts-${MAX_BRIEFING_SCOPES + 3}"]`)?.seenAt,
    ).toBe(5_000);

    const sharedScope = '["ws-a","ws-b"]';
    const wsACase = makeCase('shared-id', { workspaceId: 'ws-a' });
    const wsBCase = makeCase('shared-id', { workspaceId: 'ws-b' });
    const watermark = writeBriefingWatermark(sharedScope, [wsACase], 1_000);
    const briefing = computeInboxBriefing([wsACase, wsBCase], watermark);
    expect(briefing.hasChanges).toBe(true);
    expect(briefing.newCases).toEqual([wsBCase]);
  });

  it('falls back to Date.now() when now is omitted or invalid and survives inaccessible localStorage getter', () => {
    const scope = '["ws-now"]';
    const written = writeBriefingWatermark(scope, [], Number.NaN);
    expect(written?.seenAt).toBeGreaterThan(0);

    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    try {
      const mem = writeBriefingWatermark(
        '["ws-getter-err"]',
        [makeCase('m1')],
        7_000,
      );
      expect(mem?.seenAt).toBe(7_000);
      expect(readBriefingWatermark('["ws-getter-err"]')).toEqual(mem);
    } finally {
      if (descriptor) {
        Object.defineProperty(window, 'localStorage', descriptor);
      }
    }
  });

  it('degrades to an isolated in-memory fallback when localStorage rejects writes and recovers later', () => {
    const scope = '["ws-fallback"]';
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });

    const first = writeBriefingWatermark(scope, [makeCase('c1')], 1_000);
    expect(first).toEqual({
      seenAt: 1_000,
      seenCaseKeys: [JSON.stringify(['ws-alpha', 'c1'])],
    });

    const readBack = readBriefingWatermark(scope);
    expect(readBack).toEqual(first);
    // Mutating the returned copy must not corrupt the fallback store.
    readBack?.seenCaseKeys.push('tampered');
    expect(readBriefingWatermark(scope)?.seenCaseKeys).toEqual([
      JSON.stringify(['ws-alpha', 'c1']),
    ]);

    // When localStorage becomes writable again, persistence resumes and clears fallback.
    setItemSpy.mockRestore();
    const second = writeBriefingWatermark(
      scope,
      [makeCase('c1'), makeCase('c2')],
      2_000,
    );
    expect(second?.seenAt).toBe(2_000);
    expect(readBriefingWatermark(scope)?.seenCaseKeys).toHaveLength(2);
    expect(
      window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY),
    ).toContain('ws-fallback');
  });

  it('returns undefined safely when localStorage.getItem throws without prior fallback', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    expect(readBriefingWatermark('["ws-blocked"]')).toBeUndefined();
  });
});
