/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';

export const BRIEFING_WATERMARK_STORAGE_KEY =
  'qwen-web-shell-inbox-briefing-watermark-v1';
export const MAX_BRIEFING_SCOPES = 32;
export const MAX_BRIEFING_SEEN_KEYS = 500;

const MAX_SCOPE_KEY_LENGTH = 32_768;
const MAX_CASE_KEY_LENGTH = 2_048;
const STORAGE_VERSION = 1;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface InboxBriefingWatermark {
  seenAt: number;
  seenCaseKeys: string[];
  truncated?: boolean;
  cutoffAt?: number;
}

export interface InboxBriefingMeta {
  activeCount?: number;
  manualCount?: number;
}

export interface InboxBriefing {
  newCases: DaemonInboxCase[];
  activeCount?: number;
  manualCount: number;
  hasChanges: boolean;
}

interface StoredWatermarkEntry {
  scope: string;
  seenAt: number;
  seenCaseKeys: string[];
  truncated?: boolean;
  cutoffAt?: number;
}

interface StoredWatermarkPayload {
  version: typeof STORAGE_VERSION;
  entries: StoredWatermarkEntry[];
}

interface MemoryFallbackState {
  entries: Map<string, InboxBriefingWatermark>;
  storageRef: Storage | undefined;
  baseRaw: string | null | undefined;
}

let memoryFallback: MemoryFallbackState | null = null;

function isValidScope(scope: string | undefined): scope is string {
  return (
    typeof scope === 'string' &&
    scope.length > 0 &&
    scope.length <= MAX_SCOPE_KEY_LENGTH &&
    !FORBIDDEN_KEYS.has(scope)
  );
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeNonNegativeInt(
  value: number | undefined,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.trunc(value));
}

function briefingCaseKey(
  item: Pick<DaemonInboxCase, 'workspaceId' | 'id'>,
): string {
  return JSON.stringify([item.workspaceId, item.id]);
}

function cloneWatermark(
  watermark: InboxBriefingWatermark,
): InboxBriefingWatermark {
  const copy: InboxBriefingWatermark = {
    seenAt: watermark.seenAt,
    seenCaseKeys: [...watermark.seenCaseKeys],
  };
  if (watermark.truncated) {
    copy.truncated = true;
    if (isValidTimestamp(watermark.cutoffAt)) {
      copy.cutoffAt = watermark.cutoffAt;
    }
  }
  return copy;
}

function getLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function safeReadRaw(storage: Storage | undefined): {
  ok: boolean;
  raw: string | null;
} {
  if (!storage) return { ok: false, raw: null };
  try {
    return { ok: true, raw: storage.getItem(BRIEFING_WATERMARK_STORAGE_KEY) };
  } catch {
    return { ok: false, raw: null };
  }
}

function sanitizeSeenCaseKeys(rawKeys: unknown): {
  keys: string[];
  truncated: boolean;
} | null {
  if (!Array.isArray(rawKeys)) return null;
  const deduped = new Set<string>();
  let truncated = false;
  for (const key of rawKeys) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > MAX_CASE_KEY_LENGTH
    ) {
      continue;
    }
    if (deduped.size >= MAX_BRIEFING_SEEN_KEYS) {
      if (!deduped.has(key)) {
        truncated = true;
        break;
      }
      continue;
    }
    deduped.add(key);
  }
  return { keys: [...deduped], truncated };
}

function pruneScopeEntries(
  entries: Map<string, InboxBriefingWatermark>,
  preferredScope?: string,
): Map<string, InboxBriefingWatermark> {
  if (entries.size <= MAX_BRIEFING_SCOPES) return entries;
  const ranked = [...entries.entries()].map(([scope, watermark], index) => ({
    scope,
    watermark,
    index,
  }));
  ranked.sort((a, b) => {
    if (b.watermark.seenAt !== a.watermark.seenAt) {
      return b.watermark.seenAt - a.watermark.seenAt;
    }
    if (a.scope === preferredScope) return -1;
    if (b.scope === preferredScope) return 1;
    return b.index - a.index;
  });
  const pruned = new Map<string, InboxBriefingWatermark>();
  for (const item of ranked.slice(0, MAX_BRIEFING_SCOPES)) {
    pruned.set(item.scope, item.watermark);
  }
  return pruned;
}

function parseWatermarkStore(
  raw: string | null,
): Map<string, InboxBriefingWatermark> {
  const result = new Map<string, InboxBriefingWatermark>();
  if (!raw) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return result;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record['version'] !== STORAGE_VERSION ||
    !Array.isArray(record['entries'])
  ) {
    return result;
  }
  for (const entry of record['entries']) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    const scope = candidate['scope'];
    const seenAt = candidate['seenAt'];
    if (typeof scope !== 'string' || !isValidScope(scope)) continue;
    if (!isValidTimestamp(seenAt)) continue;
    const sanitized = sanitizeSeenCaseKeys(candidate['seenCaseKeys']);
    if (!sanitized) continue;
    const truncated = candidate['truncated'] === true || sanitized.truncated;
    const cutoffAt = candidate['cutoffAt'];
    const entryValue: InboxBriefingWatermark = {
      seenAt,
      seenCaseKeys: sanitized.keys,
    };
    if (truncated) {
      entryValue.truncated = true;
      if (isValidTimestamp(cutoffAt)) {
        entryValue.cutoffAt = cutoffAt;
      }
    }
    result.set(scope, entryValue);
  }
  return pruneScopeEntries(result);
}

function readWatermarkStore(): Map<string, InboxBriefingWatermark> {
  const storage = getLocalStorage();
  const read = safeReadRaw(storage);
  if (memoryFallback) {
    if (!read.ok) {
      return new Map(
        [...memoryFallback.entries].map(([k, v]) => [k, cloneWatermark(v)]),
      );
    }
    if (
      memoryFallback.storageRef === storage &&
      read.raw === memoryFallback.baseRaw
    ) {
      return new Map(
        [...memoryFallback.entries].map(([k, v]) => [k, cloneWatermark(v)]),
      );
    }
    memoryFallback = null;
  }
  return read.ok ? parseWatermarkStore(read.raw) : new Map();
}

function latestAwaitingCases(
  items: readonly DaemonInboxCase[],
): DaemonInboxCase[] {
  const latest = new Map<string, DaemonInboxCase>();
  for (const item of items) {
    const key = briefingCaseKey(item);
    const previous = latest.get(key);
    if (
      !previous ||
      item.revision > previous.revision ||
      (item.revision === previous.revision &&
        item.updatedAt > previous.updatedAt)
    ) {
      latest.set(key, item);
    }
  }
  const awaiting: DaemonInboxCase[] = [];
  for (const item of latest.values()) {
    if (item.state === 'awaiting_user') awaiting.push(item);
  }
  awaiting.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (a.workspaceId !== b.workspaceId) {
      return a.workspaceId < b.workspaceId ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return awaiting;
}

export function readBriefingWatermark(
  scope: string | undefined,
): InboxBriefingWatermark | undefined {
  if (!isValidScope(scope)) return undefined;
  const entry = readWatermarkStore().get(scope);
  return entry ? cloneWatermark(entry) : undefined;
}

export function writeBriefingWatermark(
  scope: string | undefined,
  items: readonly DaemonInboxCase[],
  now?: number,
): InboxBriefingWatermark | undefined {
  if (!isValidScope(scope)) return undefined;
  const seenAt = isValidTimestamp(now) ? now : Date.now();
  const awaiting = latestAwaitingCases(items);
  const truncated = awaiting.length > MAX_BRIEFING_SEEN_KEYS;
  const seenCaseKeys = awaiting
    .slice(0, MAX_BRIEFING_SEEN_KEYS)
    .map((item) => briefingCaseKey(item));
  const nextWatermark: InboxBriefingWatermark = { seenAt, seenCaseKeys };
  if (truncated) {
    let cutoffAt = seenAt;
    for (const evicted of awaiting.slice(MAX_BRIEFING_SEEN_KEYS)) {
      cutoffAt = Math.max(cutoffAt, evicted.updatedAt, evicted.createdAt);
    }
    nextWatermark.truncated = true;
    nextWatermark.cutoffAt = cutoffAt;
  }

  const store = readWatermarkStore();
  store.delete(scope);
  store.set(scope, nextWatermark);
  const pruned = pruneScopeEntries(store, scope);

  const payload: StoredWatermarkPayload = {
    version: STORAGE_VERSION,
    entries: [...pruned.entries()].map(([entryScope, entry]) => ({
      scope: entryScope,
      ...cloneWatermark(entry),
    })),
  };

  const storage = getLocalStorage();
  if (storage) {
    try {
      storage.setItem(BRIEFING_WATERMARK_STORAGE_KEY, JSON.stringify(payload));
      memoryFallback = null;
      return cloneWatermark(nextWatermark);
    } catch {
      // localStorage can reject writes in private or quota-exhausted hosts.
    }
  }
  const base = safeReadRaw(storage);
  memoryFallback = {
    entries: pruned,
    storageRef: storage,
    baseRaw: base.ok ? base.raw : undefined,
  };
  return cloneWatermark(nextWatermark);
}

export function computeInboxBriefing(
  items: readonly DaemonInboxCase[],
  watermark: InboxBriefingWatermark | undefined,
  meta?: InboxBriefingMeta,
): InboxBriefing {
  const activeCount = normalizeNonNegativeInt(meta?.activeCount);
  const manualCount = normalizeNonNegativeInt(meta?.manualCount) ?? 0;

  if (!watermark) {
    return activeCount !== undefined
      ? { newCases: [], activeCount, manualCount, hasChanges: false }
      : { newCases: [], manualCount, hasChanges: false };
  }

  const awaiting = latestAwaitingCases(items);
  const seenSet = new Set(watermark.seenCaseKeys);
  const truncatedCutoff = watermark.truncated
    ? Math.max(
        watermark.seenAt,
        isValidTimestamp(watermark.cutoffAt) ? watermark.cutoffAt : 0,
      )
    : 0;
  const newCases = awaiting.filter((item) => {
    const key = briefingCaseKey(item);
    if (seenSet.has(key)) return false;
    // When seenCaseKeys hit the storage cap, rely on the cutoff timestamp so
    // evicted older cases do not resurface even under browser/daemon clock skew.
    if (watermark.truncated) {
      return Math.max(item.updatedAt, item.createdAt) > truncatedCutoff;
    }
    return true;
  });

  const hasChanges = newCases.length > 0;
  return activeCount !== undefined
    ? { newCases, activeCount, manualCount, hasChanges }
    : { newCases, manualCount, hasChanges };
}
