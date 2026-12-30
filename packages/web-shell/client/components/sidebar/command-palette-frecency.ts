/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';

export const COMMAND_PALETTE_STORAGE_KEY =
  'qwen-web-shell:command-palette-frecency:v1';
export const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_FRECENCY_ENTRIES = 120;
export const MAX_PINNED_ITEMS = 24;

const STORE_UPDATE_EVENT = 'qwen-web-shell:command-palette-store-updated';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface FrecencyEntry {
  count: number;
  lastUsed: number;
}

export interface CommandPaletteStoreSnapshot {
  version: 1;
  frecency: Record<string, FrecencyEntry>;
  pinnedIds: string[];
}

function emptySnapshot(): CommandPaletteStoreSnapshot {
  return {
    version: 1,
    frecency: Object.create(null) as Record<string, FrecencyEntry>,
    pinnedIds: [],
  };
}

function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && !FORBIDDEN_KEYS.has(id);
}

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function computeFrecencyScore(
  entry: FrecencyEntry | undefined,
  now = Date.now(),
): number {
  if (
    !entry ||
    !Number.isFinite(entry.count) ||
    entry.count <= 0 ||
    !Number.isFinite(entry.lastUsed)
  ) {
    return 0;
  }
  const age = Math.max(0, now - entry.lastUsed);
  const decay = Math.pow(0.5, age / HALF_LIFE_MS);
  return entry.count * decay;
}

export function readPaletteStore(
  storage?: Storage | null,
): CommandPaletteStoreSnapshot {
  const target = resolveStorage(storage);
  if (!target) return emptySnapshot();
  try {
    const raw = target.getItem(COMMAND_PALETTE_STORAGE_KEY);
    if (!raw) return emptySnapshot();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptySnapshot();
    }
    const record = parsed as Record<string, unknown>;
    const frecency = Object.create(null) as Record<string, FrecencyEntry>;
    const rawFrecency = record['frecency'];
    if (
      rawFrecency &&
      typeof rawFrecency === 'object' &&
      !Array.isArray(rawFrecency)
    ) {
      for (const [key, value] of Object.entries(
        rawFrecency as Record<string, unknown>,
      )) {
        if (!isSafeId(key) || !value || typeof value !== 'object') continue;
        const candidate = value as Record<string, unknown>;
        const count = candidate['count'];
        const lastUsed = candidate['lastUsed'];
        if (
          typeof count === 'number' &&
          Number.isFinite(count) &&
          count > 0 &&
          typeof lastUsed === 'number' &&
          Number.isFinite(lastUsed)
        ) {
          frecency[key] = { count, lastUsed };
        }
      }
    }
    const pinnedIds: string[] = [];
    const seenPins = new Set<string>();
    const rawPins = record['pinnedIds'];
    if (Array.isArray(rawPins)) {
      for (const id of rawPins) {
        if (!isSafeId(id) || seenPins.has(id)) continue;
        seenPins.add(id);
        pinnedIds.push(id);
        if (pinnedIds.length >= MAX_PINNED_ITEMS) break;
      }
    }
    return { version: 1, frecency, pinnedIds };
  } catch {
    return emptySnapshot();
  }
}

function writePaletteStore(
  snapshot: CommandPaletteStoreSnapshot,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(
      COMMAND_PALETTE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        frecency: snapshot.frecency,
        pinnedIds: snapshot.pinnedIds,
      }),
    );
  } catch {
    // Ignore storage quota or private-mode failures.
  }
  if (storage === undefined && typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new Event(STORE_UPDATE_EVENT));
    } catch {
      // Ignore event dispatch failures in constrained environments.
    }
  }
}

function pruneFrecencyEntries(
  frecency: Record<string, FrecencyEntry>,
  pinnedSet: ReadonlySet<string>,
  now: number,
): Record<string, FrecencyEntry> {
  const keys = Object.keys(frecency);
  if (keys.length <= MAX_FRECENCY_ENTRIES) return frecency;
  const sorted = keys.sort((a, b) => {
    const pinDiff = Number(pinnedSet.has(b)) - Number(pinnedSet.has(a));
    if (pinDiff !== 0) return pinDiff;
    const scoreDiff =
      computeFrecencyScore(frecency[b], now) -
      computeFrecencyScore(frecency[a], now);
    if (scoreDiff !== 0) return scoreDiff;
    return (frecency[b]?.lastUsed ?? 0) - (frecency[a]?.lastUsed ?? 0);
  });
  const pruned = Object.create(null) as Record<string, FrecencyEntry>;
  for (const key of sorted.slice(0, MAX_FRECENCY_ENTRIES)) {
    pruned[key] = frecency[key]!;
  }
  return pruned;
}

export function recordPaletteUsage(
  id: string,
  now = Date.now(),
  storage?: Storage | null,
): CommandPaletteStoreSnapshot {
  const snapshot = readPaletteStore(storage);
  if (!isSafeId(id)) return snapshot;
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const prev = snapshot.frecency[id];
  const nextFrecency = Object.assign(
    Object.create(null) as Record<string, FrecencyEntry>,
    snapshot.frecency,
    {
      [id]: {
        count: (prev?.count ?? 0) + 1,
        lastUsed: safeNow,
      },
    },
  );
  const pinnedSet = new Set(snapshot.pinnedIds);
  const next: CommandPaletteStoreSnapshot = {
    version: 1,
    frecency: pruneFrecencyEntries(nextFrecency, pinnedSet, safeNow),
    pinnedIds: snapshot.pinnedIds,
  };
  writePaletteStore(next, storage);
  return next;
}

export function togglePalettePin(
  id: string,
  storage?: Storage | null,
): { pinned: boolean; snapshot: CommandPaletteStoreSnapshot } {
  const snapshot = readPaletteStore(storage);
  if (!isSafeId(id)) return { pinned: false, snapshot };
  const exists = snapshot.pinnedIds.includes(id);
  const pinnedIds = exists
    ? snapshot.pinnedIds.filter((item) => item !== id)
    : [id, ...snapshot.pinnedIds].slice(0, MAX_PINNED_ITEMS);
  const next: CommandPaletteStoreSnapshot = {
    version: 1,
    frecency: snapshot.frecency,
    pinnedIds,
  };
  writePaletteStore(next, storage);
  return { pinned: !exists, snapshot: next };
}

export function isPalettePinned(
  id: string,
  snapshot: CommandPaletteStoreSnapshot,
): boolean {
  return isSafeId(id) && snapshot.pinnedIds.includes(id);
}

export function getPaletteFrecencyScore(
  id: string,
  snapshot: CommandPaletteStoreSnapshot,
  now = Date.now(),
): number {
  if (!isSafeId(id)) return 0;
  return computeFrecencyScore(snapshot.frecency[id], now);
}

export function clearPaletteStore(storage?: Storage | null): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.removeItem(COMMAND_PALETTE_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
  if (storage === undefined && typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new Event(STORE_UPDATE_EVENT));
    } catch {
      // Ignore event dispatch failures.
    }
  }
}

export function useCommandPaletteStore(enabled = true) {
  const [snapshot, setSnapshot] = useState<CommandPaletteStoreSnapshot>(() =>
    enabled ? readPaletteStore() : emptySnapshot(),
  );

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    setSnapshot(readPaletteStore());
    const sync = () => setSnapshot(readPaletteStore());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === COMMAND_PALETTE_STORAGE_KEY) {
        sync();
      }
    };
    window.addEventListener(STORE_UPDATE_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(STORE_UPDATE_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [enabled]);

  const recordUsage = useCallback((id: string) => {
    setSnapshot(recordPaletteUsage(id));
  }, []);

  const togglePin = useCallback((id: string) => {
    const result = togglePalettePin(id);
    setSnapshot(result.snapshot);
    return result.pinned;
  }, []);

  return { snapshot, recordUsage, togglePin };
}
