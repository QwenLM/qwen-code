/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMAND_PALETTE_STORAGE_KEY,
  HALF_LIFE_MS,
  MAX_FRECENCY_ENTRIES,
  MAX_PINNED_ITEMS,
  clearPaletteStore,
  computeFrecencyScore,
  getPaletteFrecencyScore,
  isPalettePinned,
  readPaletteStore,
  recordPaletteUsage,
  togglePalettePin,
  useCommandPaletteStore,
} from './command-palette-frecency';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('command-palette-frecency', () => {
  beforeEach(() => {
    clearPaletteStore();
  });

  afterEach(() => {
    clearPaletteStore();
  });

  it('computes half-life time decay and guards invalid or future timestamps', () => {
    const t0 = 1_700_000_000_000;
    expect(computeFrecencyScore(undefined, t0)).toBe(0);
    expect(computeFrecencyScore({ count: 0, lastUsed: t0 }, t0)).toBe(0);
    expect(computeFrecencyScore({ count: -2, lastUsed: t0 }, t0)).toBe(0);
    expect(computeFrecencyScore({ count: Number.NaN, lastUsed: t0 }, t0)).toBe(
      0,
    );

    expect(computeFrecencyScore({ count: 4, lastUsed: t0 }, t0)).toBeCloseTo(
      4,
      6,
    );
    expect(
      computeFrecencyScore({ count: 4, lastUsed: t0 }, t0 + HALF_LIFE_MS),
    ).toBeCloseTo(2, 6);
    expect(
      computeFrecencyScore({ count: 4, lastUsed: t0 }, t0 + HALF_LIFE_MS * 2),
    ).toBeCloseTo(1, 6);
    // Future timestamp (clock skew) clamps age to 0 instead of amplifying score.
    expect(
      computeFrecencyScore({ count: 4, lastUsed: t0 + 60_000 }, t0),
    ).toBeCloseTo(4, 6);
  });

  it('records usage counts, updates timestamps, and decays scores over time', () => {
    const storage = createMemoryStorage();
    const t0 = 1_700_000_000_000;

    recordPaletteUsage('action:new-session', t0, storage);
    recordPaletteUsage('action:new-session', t0 + 1000, storage);
    recordPaletteUsage('setting:ui.theme', t0 + HALF_LIFE_MS, storage);

    const snapshot = readPaletteStore(storage);
    expect(snapshot.frecency['action:new-session']).toEqual({
      count: 2,
      lastUsed: t0 + 1000,
    });
    expect(snapshot.frecency['setting:ui.theme']).toEqual({
      count: 1,
      lastUsed: t0 + HALF_LIFE_MS,
    });

    const atNow = t0 + HALF_LIFE_MS;
    // 2 uses decayed over ~1 half-life (~1.0) vs 1 fresh use (1.0)
    expect(
      getPaletteFrecencyScore('action:new-session', snapshot, atNow),
    ).toBeCloseTo(1, 2);
    expect(
      getPaletteFrecencyScore('setting:ui.theme', snapshot, atNow),
    ).toBeCloseTo(1, 6);
  });

  it('pins and unpins items with most-recent-first ordering and caps length', () => {
    const storage = createMemoryStorage();

    const pinA = togglePalettePin('command:review', storage);
    expect(pinA.pinned).toBe(true);
    expect(isPalettePinned('command:review', pinA.snapshot)).toBe(true);

    const pinB = togglePalettePin('setting:ui.theme', storage);
    expect(pinB.snapshot.pinnedIds).toEqual([
      'setting:ui.theme',
      'command:review',
    ]);

    const unpinA = togglePalettePin('command:review', storage);
    expect(unpinA.pinned).toBe(false);
    expect(unpinA.snapshot.pinnedIds).toEqual(['setting:ui.theme']);

    for (let i = 0; i < MAX_PINNED_ITEMS + 5; i += 1) {
      togglePalettePin(`action:item-${i}`, storage);
    }
    const finalSnapshot = readPaletteStore(storage);
    expect(finalSnapshot.pinnedIds).toHaveLength(MAX_PINNED_ITEMS);
    expect(finalSnapshot.pinnedIds[0]).toBe(
      `action:item-${MAX_PINNED_ITEMS + 4}`,
    );
  });

  it('prunes lowest-frecency entries above MAX_FRECENCY_ENTRIES while retaining pinned entries', () => {
    const storage = createMemoryStorage();
    const base = 1_700_000_000_000;

    togglePalettePin('action:pinned-old', storage);
    recordPaletteUsage('action:pinned-old', base - HALF_LIFE_MS * 10, storage);

    for (let i = 0; i < MAX_FRECENCY_ENTRIES + 10; i += 1) {
      recordPaletteUsage(`action:entry-${i}`, base + i * 1000, storage);
    }

    const snapshot = readPaletteStore(storage);
    expect(Object.keys(snapshot.frecency)).toHaveLength(MAX_FRECENCY_ENTRIES);
    expect(snapshot.frecency['action:pinned-old']).toBeDefined();
    expect(
      snapshot.frecency[`action:entry-${MAX_FRECENCY_ENTRIES + 9}`],
    ).toBeDefined();
  });

  it('handles corrupt JSON, throwing storage, null storage, and prototype-pollution keys gracefully', () => {
    expect(readPaletteStore(null).pinnedIds).toEqual([]);
    expect(() =>
      recordPaletteUsage('action:a', Date.now(), null),
    ).not.toThrow();

    const throwingStorage: Storage = {
      length: 0,
      clear: () => {
        throw new Error('blocked');
      },
      getItem: () => {
        throw new Error('SecurityError');
      },
      key: () => null,
      removeItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };

    expect(readPaletteStore(throwingStorage).pinnedIds).toEqual([]);
    expect(() =>
      recordPaletteUsage('action:a', Date.now(), throwingStorage),
    ).not.toThrow();
    expect(() => togglePalettePin('action:a', throwingStorage)).not.toThrow();
    expect(() => clearPaletteStore(throwingStorage)).not.toThrow();

    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem(COMMAND_PALETTE_STORAGE_KEY, '{not-valid-json');
    expect(readPaletteStore(corruptStorage).pinnedIds).toEqual([]);

    corruptStorage.setItem(
      COMMAND_PALETTE_STORAGE_KEY,
      `{
        "version": 1,
        "frecency": {
          "__proto__": { "count": 99, "lastUsed": 1000 },
          "constructor": { "count": 99, "lastUsed": 1000 },
          "prototype": { "count": 99, "lastUsed": 1000 },
          "setting:valid": { "count": 3, "lastUsed": 1000 },
          "setting:bad": { "count": -1, "lastUsed": 1000 }
        },
        "pinnedIds": [
          "__proto__",
          "constructor",
          "setting:valid",
          "setting:valid",
          123
        ]
      }`,
    );
    const rawPayload = JSON.parse(
      corruptStorage.getItem(COMMAND_PALETTE_STORAGE_KEY)!,
    );
    expect(
      Object.prototype.hasOwnProperty.call(rawPayload.frecency, '__proto__'),
    ).toBe(true);
    const sanitized = readPaletteStore(corruptStorage);
    expect(Object.keys(sanitized.frecency)).toEqual(['setting:valid']);
    expect(sanitized.pinnedIds).toEqual(['setting:valid']);
    expect(togglePalettePin('__proto__', corruptStorage).pinned).toBe(false);
    expect(
      Object.keys(
        recordPaletteUsage('constructor', 2000, corruptStorage).frecency,
      ),
    ).toEqual(['setting:valid']);
  });

  it('syncs useCommandPaletteStore across local mutations and cross-tab storage events', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root: Root = createRoot(container);
    let latest!: ReturnType<typeof useCommandPaletteStore>;

    function Probe() {
      latest = useCommandPaletteStore();
      return null;
    }

    await act(async () => root.render(createElement(Probe)));
    expect(latest.snapshot.pinnedIds).toEqual([]);

    await act(async () => {
      latest.recordUsage('action:open-skills');
      latest.togglePin('action:open-skills');
    });
    expect(latest.snapshot.pinnedIds).toEqual(['action:open-skills']);
    expect(latest.snapshot.frecency['action:open-skills']?.count).toBe(1);

    // Simulate another tab updating localStorage directly.
    window.localStorage.setItem(
      COMMAND_PALETTE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        frecency: { 'command:review': { count: 5, lastUsed: Date.now() } },
        pinnedIds: ['command:review'],
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: COMMAND_PALETTE_STORAGE_KEY }),
      );
    });
    expect(latest.snapshot.pinnedIds).toEqual(['command:review']);
    expect(latest.snapshot.frecency['command:review']?.count).toBe(5);

    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
});
