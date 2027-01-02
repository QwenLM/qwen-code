/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type Sample = {
  executionId: string;
  at: number;
  receivedAt: number;
  success: boolean;
  ttftMs?: number;
};
const samples = new Map<string, Sample[]>();
const seenIds = new Map<string, Set<string>>();
const windowMs = 30 * 60_000;
const maxSeenIdsPerKey = 100;
const maxAliases = 128;
const listeners = new Set<() => void>();
const aliasListeners = new Set<() => void>();
const aliasPrefix = 'qwen.modelAlias.v1.';
let aliasStorageBound = false;

function pruneAliases(keep: string) {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (
      key !== null &&
      key !== keep &&
      key.startsWith(aliasPrefix) &&
      /^[a-f0-9]{64}$/.test(key.slice(aliasPrefix.length))
    ) {
      keys.push(key);
    }
  }
  const excess = keys.length - (maxAliases - 1);
  for (const key of keys.slice(0, Math.max(0, excess))) {
    localStorage.removeItem(key);
  }
}

function notifyAliases() {
  for (const listener of aliasListeners) listener();
  for (const listener of listeners) listener();
}

function aliasStorageHandler(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(aliasPrefix)) {
    notifyAliases();
  }
}

function syncAliasStorage() {
  if (typeof window === 'undefined') return;
  const needed = aliasListeners.size > 0 || listeners.size > 0;
  if (needed && !aliasStorageBound) {
    window.addEventListener('storage', aliasStorageHandler);
    aliasStorageBound = true;
  } else if (!needed && aliasStorageBound) {
    window.removeEventListener('storage', aliasStorageHandler);
    aliasStorageBound = false;
  }
}

export function subscribeChannels(listener: () => void) {
  listeners.add(listener);
  syncAliasStorage();
  return () => {
    listeners.delete(listener);
    syncAliasStorage();
  };
}
export function notifyChannels() {
  for (const listener of listeners) listener();
}
export function subscribeChannelAliases(listener: () => void) {
  aliasListeners.add(listener);
  syncAliasStorage();
  return () => {
    aliasListeners.delete(listener);
    syncAliasStorage();
  };
}

export function validChannelKey(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    ? value
    : undefined;
}

export function channelKeyIf(value: unknown, enabled: boolean) {
  return enabled ? validChannelKey(value) : undefined;
}

export function channelAliasFor(key: string | undefined) {
  const valid = validChannelKey(key);
  if (!valid) return '';
  try {
    return localStorage.getItem(`${aliasPrefix}${valid}`)?.slice(0, 32) ?? '';
  } catch {
    return '';
  }
}

export function withChannelAliasSearch(
  searchText: string,
  channelKey: string | undefined,
) {
  const alias = channelAliasFor(channelKey);
  return alias ? `${searchText}\n${alias}` : searchText;
}

export function writeChannelAlias(
  key: string,
  value: string | undefined,
): boolean {
  const valid = validChannelKey(key);
  if (!valid) return false;
  try {
    const storageKey = `${aliasPrefix}${valid}`;
    if (value) {
      localStorage.setItem(storageKey, value);
      pruneAliases(storageKey);
    } else localStorage.removeItem(storageKey);
  } catch {
    return false;
  }
  notifyAliases();
  return true;
}

export function recordChannelSample(raw: Record<string, unknown> | undefined) {
  if (!raw) return;
  const { executionId, at, success, ttftMs } = raw;
  const key = validChannelKey(raw['channelKey']);
  if (
    !key ||
    typeof executionId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(executionId) ||
    typeof success !== 'boolean' ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at)
  )
    return;
  const recent = samples.get(key) ?? [];
  const seen = seenIds.get(key) ?? new Set<string>();
  if (seen.has(executionId)) return;
  seen.add(executionId);
  if (seen.size > maxSeenIdsPerKey) seen.delete(seen.values().next().value!);
  seenIds.delete(key);
  seenIds.set(key, seen);
  const timing =
    success &&
    typeof ttftMs === 'number' &&
    Number.isSafeInteger(ttftMs) &&
    ttftMs >= 0
      ? ttftMs
      : undefined;
  samples.delete(key);
  samples.set(
    key,
    [
      {
        executionId,
        at,
        receivedAt: Date.now(),
        success,
        ...(timing !== undefined ? { ttftMs: timing } : {}),
      },
      ...recent,
    ].slice(0, 20),
  );
  if (samples.size > 128) {
    const oldest = samples.keys().next().value!;
    samples.delete(oldest);
    seenIds.delete(oldest);
  }
  notifyChannels();
}

export function channelHealth(key: string) {
  const cutoff = Date.now() - windowMs;
  const recent = (samples.get(key) ?? []).filter((s) => s.receivedAt > cutoff);
  const count = recent.length;
  if (count < 3) return { count };
  const successes = recent.filter((s) => s.success);
  const timings = successes.flatMap((s) => s.ttftMs ?? []);
  return {
    count,
    rate: Math.round((100 * successes.length) / count),
    ms: timings.length
      ? Math.round(timings.reduce((a, b) => a + b, 0) / timings.length)
      : undefined,
  };
}
