/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const STORAGE_KEY = 'qwen.webShell.prSuggestionDismiss.v1';
const MAX_ENTRIES = 200;

interface DismissRecord {
  fingerprint: string;
  updatedAt: number;
}

const listeners = new Set<() => void>();
let version = 0;
let memoryStore: Record<string, DismissRecord> = {};
let storageBroken = false;
let cachedStore: Record<string, DismissRecord> | null = null;
let cachedVersion = -1;

function notify(): void {
  version += 1;
  if (cachedStore !== null) cachedVersion = version;
  for (const listener of listeners) listener();
}

function invalidateCache(): void {
  cachedStore = null;
  cachedVersion = -1;
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('storage', (event: Event) => {
    const key = (event as { key?: string | null }).key;
    if (key === null || key === undefined || key === STORAGE_KEY) {
      invalidateCache();
      notify();
    }
  });
}

function parseStore(raw: string | null): Record<string, DismissRecord> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const result: Record<string, DismissRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (value === null || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      if (
        typeof record['fingerprint'] === 'string' &&
        record['fingerprint'].length > 0
      ) {
        result[key] = {
          fingerprint: record['fingerprint'],
          updatedAt:
            typeof record['updatedAt'] === 'number' &&
            Number.isFinite(record['updatedAt'])
              ? record['updatedAt']
              : 0,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function readStore(): Record<string, DismissRecord> {
  if (cachedStore !== null && cachedVersion === version) {
    return cachedStore;
  }
  if (storageBroken) {
    cachedStore = { ...memoryStore };
    cachedVersion = version;
    return cachedStore;
  }
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.getItem !== 'function') {
      cachedStore = { ...memoryStore };
      cachedVersion = version;
      return cachedStore;
    }
    const parsed = parseStore(storage.getItem(STORAGE_KEY));
    cachedStore = parsed;
    cachedVersion = version;
    return cachedStore;
  } catch {
    cachedStore = { ...memoryStore };
    cachedVersion = version;
    return cachedStore;
  }
}

function evictOverflow(
  store: Record<string, DismissRecord>,
): Record<string, DismissRecord> {
  const entries = Object.entries(store);
  if (entries.length <= MAX_ENTRIES) return store;
  return Object.fromEntries(
    entries
      .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, MAX_ENTRIES),
  );
}

function writeStore(store: Record<string, DismissRecord>): void {
  let merged = store;
  if (!storageBroken) {
    try {
      const storage = globalThis.localStorage;
      if (storage && typeof storage.getItem === 'function') {
        const onDisk = parseStore(storage.getItem(STORAGE_KEY));
        if (Object.keys(onDisk).length > 0) {
          const combined: Record<string, DismissRecord> = { ...onDisk };
          for (const [key, local] of Object.entries(store)) {
            const disk = combined[key];
            combined[key] =
              disk && disk.updatedAt > local.updatedAt ? disk : local;
          }
          merged = combined;
        }
      }
    } catch {
      // Ignore read failures before attempting the write below.
    }
  }
  const bounded = evictOverflow(merged);
  memoryStore = { ...bounded };
  cachedStore = { ...bounded };
  cachedVersion = version;
  if (storageBroken) return;
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.setItem !== 'function') return;
    storage.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    storageBroken = true;
    cachedStore = { ...memoryStore };
    cachedVersion = version;
  }
}

export function subscribePrSuggestionDismiss(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPrSuggestionDismissVersion(): number {
  return version;
}

export function isPrSuggestionDismissed(
  owner: string,
  fingerprint: string,
): boolean {
  const record = readStore()[owner];
  return record?.fingerprint === fingerprint;
}

export function dismissPrSuggestion(owner: string, fingerprint: string): void {
  const next = {
    ...readStore(),
    [owner]: { fingerprint, updatedAt: Date.now() },
  };
  writeStore(next);
  notify();
}

export function resetPrSuggestionDismissForTests(): void {
  memoryStore = {};
  storageBroken = false;
  invalidateCache();
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.removeItem === 'function') {
      storage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage in tests.
  }
  notify();
}
